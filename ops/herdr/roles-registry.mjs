import { open, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import {
  validateRoles as validateBaseRoles,
  rolesForSpace as baseRolesForSpace,
} from './app/mods/spaces/roles.js';

export const LIVENESS_BOUNDS = Object.freeze({
  minStaleIdleMs: 60_000,
  maxStaleIdleMs: 86_400_000,
  minMaxRestartsPerWindow: 1,
  maxMaxRestartsPerWindow: 10,
});

export const DEFAULT_ROLE_LIVENESS = Object.freeze({
  staleIdleMs: 7_200_000,
  autoRevive: false,
  maxRestartsPerWindow: 3,
});

const REGISTRY_BYTES = 64 * 1024;
const PROMPT_BYTES = 16 * 1024;
const PROMPT_CHARS = 4000;
const ROOT_KEYS = new Set(['schemaVersion', 'roles']);
const ROLE_KEYS = new Set([
  'id', 'label', 'tabName', 'spaces', 'machine', 'folder', 'prompt', 'promptFile',
  'allowContinue', 'hibernateAfterMin', 'liveness', 'interactive', 'recovery',
]);
const LIVENESS_KEYS = new Set(['staleIdleMs', 'autoRevive', 'maxRestartsPerWindow']);

function typed(code, message, cause) {
  return Object.assign(new Error(`${code}:${message}`, cause ? { cause } : undefined), { code });
}

function invalid(field) {
  return typed('invalid_roles', field);
}

export function normalizeLiveness(value, field = 'liveness') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw invalid(field);
  }
  for (const key of Object.keys(value)) {
    if (!LIVENESS_KEYS.has(key)) throw invalid(`${field}.${key}`);
  }

  let staleIdleMs = DEFAULT_ROLE_LIVENESS.staleIdleMs;
  if (Object.hasOwn(value, 'staleIdleMs') && value.staleIdleMs !== undefined) {
    if (!Number.isSafeInteger(value.staleIdleMs) ||
        value.staleIdleMs < LIVENESS_BOUNDS.minStaleIdleMs ||
        value.staleIdleMs > LIVENESS_BOUNDS.maxStaleIdleMs) {
      throw invalid(`${field}.staleIdleMs`);
    }
    staleIdleMs = value.staleIdleMs;
  }

  let autoRevive = DEFAULT_ROLE_LIVENESS.autoRevive;
  if (Object.hasOwn(value, 'autoRevive') && value.autoRevive !== undefined) {
    if (typeof value.autoRevive !== 'boolean') {
      throw invalid(`${field}.autoRevive`);
    }
    autoRevive = value.autoRevive;
  }

  let maxRestartsPerWindow = DEFAULT_ROLE_LIVENESS.maxRestartsPerWindow;
  if (Object.hasOwn(value, 'maxRestartsPerWindow') && value.maxRestartsPerWindow !== undefined) {
    if (!Number.isSafeInteger(value.maxRestartsPerWindow) ||
        value.maxRestartsPerWindow < LIVENESS_BOUNDS.minMaxRestartsPerWindow ||
        value.maxRestartsPerWindow > LIVENESS_BOUNDS.maxMaxRestartsPerWindow) {
      throw invalid(`${field}.maxRestartsPerWindow`);
    }
    maxRestartsPerWindow = value.maxRestartsPerWindow;
  }

  return { staleIdleMs, autoRevive, maxRestartsPerWindow };
}

function stripLivenessForBase(registry) {
  return {
    ...registry,
    roles: registry.roles.map(role => {
      if (!role || typeof role !== 'object' || Array.isArray(role) || !Object.hasOwn(role, 'liveness')) {
        return role;
      }
      const { liveness: _liveness, ...rest } = role;
      return rest;
    }),
  };
}

export function validateRoles(registry) {
  if (!registry || typeof registry !== 'object' || Array.isArray(registry) || !Array.isArray(registry.roles)) {
    return validateBaseRoles(registry);
  }
  for (const [index, role] of registry.roles.entries()) {
    if (role && typeof role === 'object' && !Array.isArray(role) &&
        Object.hasOwn(role, 'liveness') && role.liveness !== undefined) {
      const policy = normalizeLiveness(role.liveness, `roles.${index}.liveness`);
      if (role.interactive !== undefined && policy.autoRevive) throw invalid(`roles.${index}.liveness.autoRevive`);
    }
  }
  validateBaseRoles(stripLivenessForBase(registry));
  return registry;
}

export function rolesForSpace(registry, space) {
  try {
    validateRoles(registry);
  } catch {
    return [];
  }
  const matchedIds = new Set(baseRolesForSpace(stripLivenessForBase(registry), space).map(role => role.id));
  return registry.roles.filter(role => matchedIds.has(role.id));
}

async function readRegular(path, maxBytes, { missingNull = false, expectedReal = null } = {}) {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (missingNull && error?.code === 'ENOENT') return null;
    throw typed('roles_io', `cannot_open:${path}`, error);
  }
  try {
    if (expectedReal && await realpath(`/proc/self/fd/${handle.fd}`) !== expectedReal) {
      throw invalid('promptFile.containment');
    }
    const before = await handle.stat();
    if (!before.isFile()) throw typed('roles_io', `not_regular:${path}`);
    if (before.size > maxBytes) throw typed('roles_io', `oversized:${path}`);
    const buffer = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < before.size) {
      const { bytesRead } = await handle.read(buffer, offset, before.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (!after.isFile() || after.size !== before.size || offset !== before.size) {
      throw typed('roles_io', `unstable:${path}`);
    }
    try {
      return new TextDecoder('utf8', { fatal: true }).decode(buffer);
    } catch (error) {
      throw typed('roles_io', `invalid_utf8:${path}`, error);
    }
  } finally {
    await handle.close();
  }
}

function substitute(value, vars, field) {
  if (typeof value === 'string') {
    return value.replace(/__DF_([A-Z0-9_]+?)__/g, (marker, key) => {
      if (!Object.hasOwn(vars, key) || typeof vars[key] !== 'string' || vars[key] === '') {
        throw invalid(`${field}.unresolved`);
      }
      return vars[key];
    });
  }
  if (Array.isArray(value)) return value.map((item, index) => substitute(item, vars, `${field}.${index}`));
  return value;
}

function rejectMarker(value, field) {
  if (typeof value === 'string' && value.includes('__DF_')) throw invalid(`${field}.marker`);
  if (Array.isArray(value)) for (const item of value) rejectMarker(item, field);
}

function validateRaw(registry) {
  if (!registry || typeof registry !== 'object' || Array.isArray(registry)) throw invalid('document');
  for (const key of Object.keys(registry)) if (!ROOT_KEYS.has(key)) throw invalid(`root.${key}`);
  if (registry.schemaVersion !== 1) throw invalid('schemaVersion');
  if (!Array.isArray(registry.roles)) throw invalid('roles');
  for (const [index, role] of registry.roles.entries()) {
    if (!role || typeof role !== 'object' || Array.isArray(role)) throw invalid(`roles.${index}`);
    for (const key of Object.keys(role)) if (!ROLE_KEYS.has(key)) throw invalid(`roles.${index}.${key}`);
    const hasPrompt = role.prompt !== undefined;
    const hasPromptFile = role.promptFile !== undefined;
    if (hasPrompt === hasPromptFile) throw invalid(`roles.${index}.prompt.source`);
    if (hasPrompt && typeof role.prompt !== 'string') throw invalid(`roles.${index}.prompt`);
    if (hasPromptFile && typeof role.promptFile !== 'string') throw invalid(`roles.${index}.promptFile`);
    if (Object.hasOwn(role, 'liveness') && role.liveness !== undefined) {
      normalizeLiveness(role.liveness, `roles.${index}.liveness`);
    }
  }
}

async function containedPromptFile(registryPath, promptFile) {
  if (!promptFile || isAbsolute(promptFile) || promptFile.includes('\0') || !promptFile.endsWith('.md') ||
      promptFile.split(/[\\/]/).includes('..')) {
    throw invalid('promptFile.path');
  }
  let root;
  try {
    root = await realpath(dirname(registryPath));
  } catch (error) {
    throw typed('roles_io', 'cannot_realpath_registry_dir', error);
  }
  const expectedReal = join(root, promptFile);
  const raw = await readRegular(expectedReal, PROMPT_BYTES, { expectedReal });
  if (raw.length > PROMPT_CHARS) throw invalid('promptFile.size');
  return raw;
}

export async function loadRoles(path, vars = {}) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw invalid('path');
  if (!vars || typeof vars !== 'object' || Array.isArray(vars)) throw invalid('vars');
  const source = await readRegular(path, REGISTRY_BYTES, { missingNull: true });
  if (source === null) return null;
  let raw;
  try {
    raw = JSON.parse(source);
  } catch (error) {
    throw typed('invalid_roles', 'json', error);
  }
  validateRaw(raw);

  const resolved = {
    schemaVersion: 1,
    roles: [],
  };
  for (const [index, rawRole] of raw.roles.entries()) {
    const field = `roles.${index}`;
    const role = {};
    for (const key of ['id', 'label', 'tabName', 'spaces', 'machine', 'folder', 'allowContinue', 'interactive', 'recovery']) {
      if (rawRole[key] !== undefined) role[key] = substitute(rawRole[key], vars, `${field}.${key}`);
    }
    if (Object.hasOwn(rawRole, 'hibernateAfterMin')) {
      role.hibernateAfterMin = rawRole.hibernateAfterMin;
    } else {
      role.hibernateAfterMin = role.machine === 'cloud-worker' ? 45 : null;
    }
    if (Object.hasOwn(rawRole, 'liveness') && rawRole.liveness !== undefined) {
      role.liveness = normalizeLiveness(rawRole.liveness, `${field}.liveness`);
    }

    if (rawRole.promptFile !== undefined) {
      const file = substitute(rawRole.promptFile, vars, `${field}.promptFile`);
      rejectMarker(file, `${field}.promptFile`);
      const markdown = await containedPromptFile(path, file);
      role.prompt = substitute(markdown, vars, `${field}.promptFile`);
    } else {
      if (rawRole.prompt.length > PROMPT_CHARS) throw invalid(`${field}.prompt.size`);
      role.prompt = substitute(rawRole.prompt, vars, `${field}.prompt`);
    }
    resolved.roles.push(role);
  }

  return validateRoles(resolved);
}
