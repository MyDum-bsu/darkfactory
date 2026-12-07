#!/usr/bin/env node
// V20 Herdr LeadLiveness Monitor & Bounded Auto-Recovery (DF-REL-05).
// Strictly Herdr-only (D-33): rejects any BB thread target fail-closed.
// Read-only CLI (--dry-run --json) with dependency-injected hc runner.

import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_ROLE_LIVENESS, loadRoles, normalizeLiveness } from './roles-registry.mjs';

const execFileAsync = promisify(execFile);

export const DEFAULT_STALE_IDLE_MS = 7_200_000;
export const DEFAULT_MAX_RESTARTS_PER_WINDOW = 3;
export const DEFAULT_WINDOW_MS = 3_600_000;
export const DEFAULT_COOLDOWN_MS = 300_000;

export const LEAD_STATUSES = Object.freeze([
  'healthy',
  'stale_idle',
  'dead_exited',
  'missing_terminal',
]);

export const ERROR_CODES = Object.freeze({
  HERDR_ONLY_ROLE_REQUIRED: 'herdr_only_role_required',
  LEAD_RESTART_BUDGET_EXHAUSTED: 'lead_restart_budget_exhausted',
  INVALID_LIVENESS_INPUT: 'invalid_liveness_input',
  HC_RUNNER_FAILED: 'hc_runner_failed',
  DRY_RUN_REQUIRED: 'dry_run_required',
});

const STATUS_SET = new Set(LEAD_STATUSES);
const LIVE_STATES = new Set(['live', 'running', 'active', 'idle']);
const DEAD_STATES = new Set(['exited', 'dead', 'stopped', 'closed', 'terminated', 'failed']);
const ALLOWED_HERDR_RUNTIMES = new Set(['herdr', 'hc', 'herdr-core', 'herdr_core']);
const ALLOWED_HERDR_KINDS = new Set([
  'herdr',
  'hc',
  'herdr-core',
  'herdr_core',
  'herdr_terminal',
  'herdr-terminal',
  'terminal',
  'lead',
  'role',
  'tab',
]);
const BB_THREAD_PATTERN = /(?:^|[:/\\\s])thr_/i;
const BB_URI_PATTERN = /(?:^|\s)(?:bb|blackboard):/i;
const BB_LABEL_KEY_RE = /(?:^|[._-])(?:bb|blackboard|thread|threadid|thread_id)(?:$|[._-])/i;
const RUNTIME_LABEL_KEY_RE = /(?:^|[._-])(?:runtime|provider|backend|transport)$/i;
const KIND_LABEL_KEY_RE = /(?:^|[._-])kind$/i;
const HISTORY_MAX_BYTES = 2 * 1024 * 1024;
const REVIVE_HISTORY_ACTIONS = new Set(['revive', 'restart']);

const BB_RUNTIME_KEYS = ['runtime', 'provider', 'backend', 'transport'];
const BB_THREAD_KEYS = ['thread', 'threadId', 'thread_id', 'bbThread', 'bb_thread', 'bbThreadId', 'bb_thread_id'];
const BB_ID_KEYS = [
  'id',
  'role',
  'roleId',
  'role_id',
  'tabName',
  'tab_name',
  'tab',
  'name',
  'target',
  'address',
  'terminal',
  'terminalId',
  'terminal_id',
  'terminalAddress',
  'terminal_address',
  'space',
  'spaceName',
  'space_name',
  'spaceId',
  'space_id',
  'sessionId',
  'session_id',
  'uri',
  'url',
];

const ACTIVITY_TIMESTAMP_KEYS = [
  'lastActivityMs',
  'last_activity_ms',
  'lastOutputMs',
  'last_output_ms',
  'updatedMs',
  'updated_ms',
  'lastActivityAt',
  'updatedAt',
  'created_ms',
  'createdMs',
  'createdAt',
];

function typedError(code, message, extra = {}) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  return Object.assign(err, extra);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normText(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function readLabels(terminal) {
  return isPlainObject(terminal?.labels) ? terminal.labels : {};
}

function containsBbTargetRef(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return BB_THREAD_PATTERN.test(trimmed) || BB_URI_PATTERN.test(trimmed);
}

export function assertHerdrOnlyTarget(target, context = 'target') {
  if (typeof target === 'string') {
    if (containsBbTargetRef(target)) {
      throw typedError(
        ERROR_CODES.HERDR_ONLY_ROLE_REQUIRED,
        `${context} references forbidden BB thread target`,
      );
    }
    return;
  }
  if (!isPlainObject(target)) return;

  for (const key of BB_RUNTIME_KEYS) {
    if (target[key] !== undefined && target[key] !== null) {
      if (typeof target[key] !== 'string' || !ALLOWED_HERDR_RUNTIMES.has(normText(target[key]))) {
        throw typedError(
          ERROR_CODES.HERDR_ONLY_ROLE_REQUIRED,
          `${context}.${key} specifies non-Herdr runtime/provider`,
        );
      }
    }
  }

  if (target.kind !== undefined && target.kind !== null) {
    if (typeof target.kind !== 'string' || !ALLOWED_HERDR_KINDS.has(normText(target.kind))) {
      throw typedError(
        ERROR_CODES.HERDR_ONLY_ROLE_REQUIRED,
        `${context}.kind specifies non-Herdr target kind`,
      );
    }
  }

  for (const key of BB_THREAD_KEYS) {
    if (target[key] !== undefined && target[key] !== null && String(target[key]).trim() !== '') {
      throw typedError(
        ERROR_CODES.HERDR_ONLY_ROLE_REQUIRED,
        `${context}.${key} specifies forbidden BB thread`,
      );
    }
  }

  for (const key of BB_ID_KEYS) {
    if (containsBbTargetRef(target[key])) {
      throw typedError(
        ERROR_CODES.HERDR_ONLY_ROLE_REQUIRED,
        `${context}.${key} references forbidden BB target`,
      );
    }
  }

  if (Array.isArray(target.spaces)) {
    for (const space of target.spaces) {
      if (containsBbTargetRef(space)) {
        throw typedError(
          ERROR_CODES.HERDR_ONLY_ROLE_REQUIRED,
          `${context}.spaces contains forbidden BB target`,
        );
      }
    }
  }

  const labels = readLabels(target);
  for (const [labelKey, labelVal] of Object.entries(labels)) {
    if (BB_LABEL_KEY_RE.test(labelKey)) {
      if (labelVal !== undefined && labelVal !== null && String(labelVal).trim() !== '') {
        throw typedError(
          ERROR_CODES.HERDR_ONLY_ROLE_REQUIRED,
          `${context}.labels[${labelKey}] specifies forbidden BB thread`,
        );
      }
    }
    if (RUNTIME_LABEL_KEY_RE.test(labelKey)) {
      if (typeof labelVal !== 'string' || !ALLOWED_HERDR_RUNTIMES.has(normText(labelVal))) {
        throw typedError(
          ERROR_CODES.HERDR_ONLY_ROLE_REQUIRED,
          `${context}.labels[${labelKey}] specifies non-Herdr runtime/provider`,
        );
      }
    }
    if (KIND_LABEL_KEY_RE.test(labelKey)) {
      if (typeof labelVal !== 'string' || !ALLOWED_HERDR_KINDS.has(normText(labelVal))) {
        throw typedError(
          ERROR_CODES.HERDR_ONLY_ROLE_REQUIRED,
          `${context}.labels[${labelKey}] specifies non-Herdr kind`,
        );
      }
    }
    if (containsBbTargetRef(labelVal)) {
      throw typedError(
        ERROR_CODES.HERDR_ONLY_ROLE_REQUIRED,
        `${context}.labels[${labelKey}] references forbidden BB target`,
      );
    }
  }
}

function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.trunc(value);
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.trunc(parsed);
    }
  }
  return null;
}

function terminalExitCode(terminal) {
  if (typeof terminal.exitCode === 'number' && Number.isFinite(terminal.exitCode)) {
    return terminal.exitCode;
  }
  if (typeof terminal.exit_code === 'number' && Number.isFinite(terminal.exit_code)) {
    return terminal.exit_code;
  }
  return null;
}

function isTerminalDead(terminal) {
  if (terminal.running === false || terminal.alive === false) return true;
  if (terminalExitCode(terminal) !== null) return true;
  if (parseTimestampMs(terminal.exitedAt ?? terminal.exited_ms) !== null) return true;

  const state = normText(terminal.state);
  if (state) {
    if (DEAD_STATES.has(state)) return true;
    if (!LIVE_STATES.has(state)) return true;
  }

  const status = normText(terminal.status);
  if (status) {
    if (DEAD_STATES.has(status)) return true;
    if (!LIVE_STATES.has(status)) return true;
  }

  if (!state && !status && terminal.running !== true && terminal.alive !== true) {
    if (terminal.pid !== undefined && (!Number.isSafeInteger(terminal.pid) || terminal.pid <= 0)) {
      return true;
    }
  }

  return false;
}

function terminalIdleMs(terminal, nowMs) {
  const direct = terminal.idleMs ?? terminal.idle_ms;
  if (typeof direct === 'number' && Number.isFinite(direct) && direct >= 0) {
    return Math.trunc(direct);
  }
  for (const key of ACTIVITY_TIMESTAMP_KEYS) {
    const ts = parseTimestampMs(terminal[key]);
    if (ts !== null) {
      return Math.max(0, nowMs - ts);
    }
  }
  return null;
}

function terminalActivitySortKey(terminal) {
  for (const key of ACTIVITY_TIMESTAMP_KEYS) {
    const ts = parseTimestampMs(terminal[key]);
    if (ts !== null) return ts;
  }
  return -1;
}

function terminalMatchesRole(terminal, role) {
  const labels = readLabels(terminal);
  // Worker task terminals carry darkfactory.task and are never interactive leads.
  if (Object.hasOwn(labels, 'darkfactory.task')) return false;

  if (nonEmptyString(role.machine) && nonEmptyString(terminal.machine)) {
    if (normText(terminal.machine) !== normText(role.machine)) return false;
  }

  const explicitRole = terminal.roleId ?? terminal.role ?? labels['darkfactory.role'] ?? labels['herdr.role'];
  if (nonEmptyString(explicitRole)) {
    return normText(explicitRole) === normText(role.id);
  }

  const roleTab = normText(role.tabName ?? role.id);
  const termTab = normText(terminal.tabName ?? terminal.tab ?? labels['herdr.tab'] ?? terminal.name);
  if (!roleTab || termTab !== roleTab) return false;

  const termSpace = normText(terminal.spaceName ?? terminal.space ?? labels['herdr.space']);
  if (termSpace && Array.isArray(role.spaces) && role.spaces.length > 0) {
    const allowedSpaces = new Set(role.spaces.map(normText).filter(Boolean));
    if (nonEmptyString(role.spaceId)) allowedSpaces.add(normText(role.spaceId));
    if (!allowedSpaces.has(termSpace)) return false;
  }

  return true;
}

function pickBestTerminal(matches) {
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0];
  return [...matches].sort((left, right) => {
    const leftLive = isTerminalDead(left) ? 0 : 1;
    const rightLive = isTerminalDead(right) ? 0 : 1;
    if (leftLive !== rightLive) return rightLive - leftLive;
    const leftTs = terminalActivitySortKey(left);
    const rightTs = terminalActivitySortKey(right);
    if (leftTs !== rightTs) return rightTs - leftTs;
    const leftAddr = String(left.address ?? left.id ?? '');
    const rightAddr = String(right.address ?? right.id ?? '');
    return leftAddr < rightAddr ? -1 : leftAddr > rightAddr ? 1 : 0;
  })[0];
}

export function evaluateLeadLiveness(options = {}) {
  if (!isPlainObject(options)) {
    throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, 'options must be an object');
  }
  const {
    roles = [],
    terminals = [],
    nowMs = Date.now(),
    staleIdleMs = DEFAULT_STALE_IDLE_MS,
  } = options;

  if (!Array.isArray(roles)) {
    throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, 'roles must be an array');
  }
  if (!Array.isArray(terminals)) {
    throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, 'terminals must be an array');
  }
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, 'nowMs must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(staleIdleMs) || staleIdleMs <= 0) {
    throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, 'staleIdleMs must be a positive safe integer');
  }

  for (const [index, terminal] of terminals.entries()) {
    if (!isPlainObject(terminal)) {
      throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, `terminals.${index} must be an object`);
    }
    assertHerdrOnlyTarget(terminal, `terminals.${index}`);
  }

  const seenRoleIds = new Set();
  const evaluations = [];
  const summary = {
    total: 0,
    healthy: 0,
    stale_idle: 0,
    dead_exited: 0,
    missing_terminal: 0,
  };

  for (const [index, role] of roles.entries()) {
    if (!isPlainObject(role)) {
      throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, `roles.${index} must be an object`);
    }
    assertHerdrOnlyTarget(role, `roles.${index}`);

    if (!nonEmptyString(role.id)) {
      throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, `roles.${index}.id must be a non-empty string`);
    }
    const roleId = role.id.trim();
    const roleKey = normText(roleId);
    if (seenRoleIds.has(roleKey)) {
      throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, `duplicate role id: ${roleId}`);
    }
    seenRoleIds.add(roleKey);

    if (role.enabled !== undefined && typeof role.enabled !== 'boolean') {
      throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, `roles.${index}.enabled must be a boolean`);
    }
    if (role.enabled === false) continue;

    let normalizedRoleLiveness = null;
    if (role.liveness !== undefined) {
      try {
        normalizedRoleLiveness = normalizeLiveness(role.liveness, `roles.${index}.liveness`);
      } catch (error) {
        throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, error.message);
      }
    }

    const effectiveStaleIdleMs = normalizedRoleLiveness?.staleIdleMs ?? staleIdleMs;
    const matches = terminals.filter(terminal => terminalMatchesRole(terminal, role));
    const terminal = pickBestTerminal(matches);

    let status;
    let reason;
    let idleMs = null;
    let exitCode = null;
    let terminalAddress = null;

    if (!terminal) {
      status = 'missing_terminal';
      reason = 'no_matching_terminal';
    } else {
      terminalAddress = nonEmptyString(terminal.address)
        ? terminal.address.trim()
        : nonEmptyString(terminal.id)
          ? terminal.id.trim()
          : null;
      exitCode = terminalExitCode(terminal);
      idleMs = terminalIdleMs(terminal, nowMs);

      if (isTerminalDead(terminal)) {
        status = 'dead_exited';
        reason = exitCode !== null ? `terminal_exited_${exitCode}` : 'terminal_exited';
      } else if (idleMs !== null && idleMs >= effectiveStaleIdleMs) {
        status = 'stale_idle';
        reason = 'idle_threshold_exceeded';
      } else {
        status = 'healthy';
        reason = 'terminal_live';
      }
    }

    evaluations.push({
      role: roleId,
      tabName: nonEmptyString(role.tabName) ? role.tabName.trim() : roleId,
      machine: nonEmptyString(role.machine) ? role.machine.trim() : null,
      spaces: Array.isArray(role.spaces) ? role.spaces.filter(nonEmptyString) : [],
      status,
      reason,
      terminalAddress,
      idleMs,
      staleIdleMs: effectiveStaleIdleMs,
      autoRevive: normalizedRoleLiveness ? normalizedRoleLiveness.autoRevive : DEFAULT_ROLE_LIVENESS.autoRevive,
      maxRestartsPerWindow: normalizedRoleLiveness ? normalizedRoleLiveness.maxRestartsPerWindow : null,
      exitCode,
    });
    summary.total += 1;
    summary[status] += 1;
  }

  return {
    nowMs,
    evaluations,
    summary,
  };
}

function parseHistoryEntry(entry, index) {
  if (!isPlainObject(entry)) {
    throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, `history.${index} must be an object`);
  }
  assertHerdrOnlyTarget(entry, `history.${index}`);
  const role = entry.role ?? entry.roleId;
  if (!nonEmptyString(role)) {
    throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, `history.${index}.role must be a non-empty string`);
  }
  const atMs = parseTimestampMs(entry.atMs ?? entry.timestampMs ?? entry.at ?? entry.ts);
  if (atMs === null) {
    throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, `history.${index} requires a valid timestamp`);
  }
  const action = entry.action === undefined ? 'revive' : normText(entry.action);
  return {
    role: role.trim(),
    roleKey: normText(role),
    atMs,
    isRestart: REVIVE_HISTORY_ACTIONS.has(action),
  };
}

export function planLeadRecovery(options = {}) {
  if (!isPlainObject(options)) {
    throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, 'options must be an object');
  }
  const {
    evaluations = [],
    history = [],
    nowMs = Date.now(),
    maxRestartsPerWindow = DEFAULT_MAX_RESTARTS_PER_WINDOW,
    windowMs = DEFAULT_WINDOW_MS,
    cooldownMs = DEFAULT_COOLDOWN_MS,
  } = options;

  if (!Array.isArray(evaluations)) {
    throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, 'evaluations must be an array');
  }
  if (!Array.isArray(history)) {
    throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, 'history must be an array');
  }
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, 'nowMs must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(maxRestartsPerWindow) || maxRestartsPerWindow < 0) {
    throw typedError(
      ERROR_CODES.INVALID_LIVENESS_INPUT,
      'maxRestartsPerWindow must be a non-negative safe integer',
    );
  }
  if (!Number.isSafeInteger(windowMs) || windowMs <= 0) {
    throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, 'windowMs must be a positive safe integer');
  }
  if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 0) {
    throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, 'cooldownMs must be a non-negative safe integer');
  }

  const restartsByRole = new Map();
  for (const [index, rawEntry] of history.entries()) {
    const parsed = parseHistoryEntry(rawEntry, index);
    if (!parsed.isRestart) continue;
    const list = restartsByRole.get(parsed.roleKey) ?? [];
    list.push(parsed.atMs);
    restartsByRole.set(parsed.roleKey, list);
  }

  const windowStart = nowMs - windowMs;
  const seenRoles = new Set();
  const actions = [];
  const summary = {
    total: 0,
    revive: 0,
    escalate: 0,
    defer: 0,
    skip: 0,
    noop: 0,
  };

  for (const [index, evaluation] of evaluations.entries()) {
    if (!isPlainObject(evaluation)) {
      throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, `evaluations.${index} must be an object`);
    }
    assertHerdrOnlyTarget(evaluation, `evaluations.${index}`);

    const roleRaw = evaluation.role ?? evaluation.id;
    if (!nonEmptyString(roleRaw)) {
      throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, `evaluations.${index}.role must be a non-empty string`);
    }
    const role = roleRaw.trim();
    const roleKey = normText(role);
    if (seenRoles.has(roleKey)) {
      throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, `duplicate evaluation role: ${role}`);
    }
    seenRoles.add(roleKey);

    if (typeof evaluation.status !== 'string' || !STATUS_SET.has(evaluation.status)) {
      throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, `evaluations.${index}.status is invalid`);
    }

    if (evaluation.autoRevive !== undefined && typeof evaluation.autoRevive !== 'boolean') {
      throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, `evaluations.${index}.autoRevive must be a boolean`);
    }

    let roleMaxRestarts = maxRestartsPerWindow;
    if (evaluation.maxRestartsPerWindow !== undefined && evaluation.maxRestartsPerWindow !== null) {
      if (!Number.isSafeInteger(evaluation.maxRestartsPerWindow) || evaluation.maxRestartsPerWindow < 0) {
        throw typedError(
          ERROR_CODES.INVALID_LIVENESS_INPUT,
          `evaluations.${index}.maxRestartsPerWindow must be a non-negative safe integer`,
        );
      }
      roleMaxRestarts = evaluation.maxRestartsPerWindow;
    }

    const terminalAddress = nonEmptyString(evaluation.terminalAddress)
      ? evaluation.terminalAddress.trim()
      : null;

    let item;
    if (evaluation.status === 'healthy') {
      item = {
        action: 'noop',
        reason: 'role_healthy',
        role,
        status: evaluation.status,
        terminalAddress,
      };
    } else if (evaluation.status === 'stale_idle') {
      item = {
        action: 'noop',
        reason: 'stale_idle_not_revived',
        role,
        status: evaluation.status,
        terminalAddress,
      };
    } else if (evaluation.autoRevive === false) {
      item = {
        action: 'skip',
        reason: 'auto_revive_disabled',
        role,
        status: evaluation.status,
        terminalAddress,
      };
    } else {
      const timestamps = restartsByRole.get(roleKey) ?? [];
      let restartsInWindow = 0;
      let lastRestartAtMs = null;
      for (let i = 0; i < timestamps.length; i += 1) {
        const ts = timestamps[i];
        if (ts > windowStart) restartsInWindow += 1;
        if (lastRestartAtMs === null || ts > lastRestartAtMs) lastRestartAtMs = ts;
      }

      // Enforce sliding-window budget before cooldown so exhausted roles escalate immediately.
      if (restartsInWindow >= roleMaxRestarts) {
        item = {
          action: 'escalate',
          reason: ERROR_CODES.LEAD_RESTART_BUDGET_EXHAUSTED,
          role,
          status: evaluation.status,
          terminalAddress,
          restartsInWindow,
          maxRestartsPerWindow: roleMaxRestarts,
          windowMs,
        };
      } else if (lastRestartAtMs !== null && (nowMs - lastRestartAtMs) < cooldownMs) {
        const retryAfterMs = lastRestartAtMs > nowMs
          ? (lastRestartAtMs - nowMs) + cooldownMs
          : cooldownMs - (nowMs - lastRestartAtMs);
        item = {
          action: 'defer',
          reason: 'cooldown_active',
          role,
          status: evaluation.status,
          terminalAddress,
          retryAfterMs,
          lastRestartAtMs,
          restartsInWindow,
          maxRestartsPerWindow: roleMaxRestarts,
        };
      } else {
        item = {
          action: 'revive',
          reason: evaluation.status,
          role,
          status: evaluation.status,
          tabName: nonEmptyString(evaluation.tabName) ? evaluation.tabName.trim() : role,
          machine: nonEmptyString(evaluation.machine) ? evaluation.machine.trim() : null,
          spaces: Array.isArray(evaluation.spaces) ? [...evaluation.spaces] : [],
          terminalAddress,
          restartsInWindow,
          maxRestartsPerWindow: roleMaxRestarts,
        };
      }
    }

    actions.push(item);
    summary.total += 1;
    summary[item.action] += 1;
  }

  return { actions, summary };
}

function createDefaultHcRunner({ hcPath = 'hc', env = process.env } = {}) {
  if (hcPath !== 'hc' && !isAbsolute(hcPath)) {
    throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, 'hcPath must be absolute');
  }
  return async args => {
    const { stdout } = await execFileAsync(hcPath, args, {
      timeout: 10_000,
      maxBuffer: 4 * 1024 * 1024,
      env,
    });
    return JSON.parse(stdout);
  };
}

function extractTerminals(payload) {
  let value = payload;
  if (isPlainObject(value) && typeof value.stdout === 'string') {
    value = value.stdout;
  }
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch (error) {
      throw typedError(ERROR_CODES.HC_RUNNER_FAILED, 'hc output is not valid JSON', { cause: error });
    }
  }
  if (Array.isArray(value)) return value;
  if (isPlainObject(value) && Array.isArray(value.terminals)) return value.terminals;
  throw typedError(ERROR_CODES.HC_RUNNER_FAILED, 'hc output must be a terminal array or { terminals }');
}

async function readRegularJsonFile(filePath, maxBytes) {
  if (!nonEmptyString(filePath) || !isAbsolute(filePath)) {
    throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, `path must be absolute: ${filePath}`);
  }
  let handle;
  try {
    handle = await open(
      filePath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
  } catch (error) {
    throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, `cannot open ${filePath}`, { cause: error });
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, `not a regular file: ${filePath}`);
    }
    if (stat.size > maxBytes) {
      throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, `file exceeds max size: ${filePath}`);
    }
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(buf, offset, stat.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(buf.subarray(0, offset)));
  } catch (error) {
    if (error?.code === ERROR_CODES.INVALID_LIVENESS_INPUT) throw error;
    throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, `invalid JSON in ${filePath}`, { cause: error });
  } finally {
    await handle.close();
  }
}

export async function runLeadLivenessCheck(options = {}) {
  if (!isPlainObject(options)) {
    throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, 'options must be an object');
  }
  const {
    roles: providedRoles,
    rolesPath,
    rolesVars = {},
    hcRunner,
    hcPath = 'hc',
    env = process.env,
    history = [],
    nowMs = Date.now(),
    staleIdleMs = DEFAULT_STALE_IDLE_MS,
    maxRestartsPerWindow = DEFAULT_MAX_RESTARTS_PER_WINDOW,
    windowMs = DEFAULT_WINDOW_MS,
    cooldownMs = DEFAULT_COOLDOWN_MS,
    dryRun = true,
  } = options;

  if (dryRun !== true) {
    throw typedError(
      ERROR_CODES.DRY_RUN_REQUIRED,
      'lead-liveness check is strictly read-only (--dry-run required)',
    );
  }

  let roles;
  if (providedRoles !== undefined) {
    roles = providedRoles;
  } else if (rolesPath !== undefined) {
    const loaded = await loadRoles(rolesPath, rolesVars);
    roles = loaded ? loaded.roles : [];
  } else {
    roles = [];
  }

  const runner = typeof hcRunner === 'function' ? hcRunner : createDefaultHcRunner({ hcPath, env });
  let rawTerminals;
  try {
    rawTerminals = await runner(['ls', '--all', '--json']);
  } catch (error) {
    if (error?.code === ERROR_CODES.HC_RUNNER_FAILED) throw error;
    throw typedError(ERROR_CODES.HC_RUNNER_FAILED, error?.message ?? 'hc runner failed', { cause: error });
  }
  const terminals = extractTerminals(rawTerminals);

  const evaluation = evaluateLeadLiveness({
    roles,
    terminals,
    nowMs,
    staleIdleMs,
  });
  const recovery = planLeadRecovery({
    evaluations: evaluation.evaluations,
    history,
    nowMs,
    maxRestartsPerWindow,
    windowMs,
    cooldownMs,
  });

  return {
    ok: true,
    mode: 'dry-run',
    nowMs: evaluation.nowMs,
    evaluations: evaluation.evaluations,
    evaluationSummary: evaluation.summary,
    actions: recovery.actions,
    recoverySummary: recovery.summary,
  };
}

function parseNonNegInt(raw, flag) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, `${flag} requires a non-negative integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, `${flag} integer out of range`);
  }
  return value;
}

function parseCliArgs(argv) {
  if (!Array.isArray(argv)) {
    throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, 'argv must be an array');
  }
  const opts = {
    dryRun: false,
    json: false,
    help: false,
    rolesPath: undefined,
    historyPath: undefined,
    hcPath: undefined,
    nowMs: undefined,
    staleIdleMs: undefined,
    maxRestartsPerWindow: undefined,
    windowMs: undefined,
    cooldownMs: undefined,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextValue = flag => {
      if (i + 1 >= argv.length) {
        throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, `missing value for ${flag}`);
      }
      i += 1;
      return argv[i];
    };

    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--roles') {
      opts.rolesPath = nextValue(arg);
    } else if (arg === '--history') {
      opts.historyPath = nextValue(arg);
    } else if (arg === '--hc') {
      opts.hcPath = nextValue(arg);
    } else if (arg === '--now-ms') {
      opts.nowMs = parseNonNegInt(nextValue(arg), arg);
    } else if (arg === '--stale-idle-ms') {
      opts.staleIdleMs = parseNonNegInt(nextValue(arg), arg);
    } else if (arg === '--max-restarts') {
      opts.maxRestartsPerWindow = parseNonNegInt(nextValue(arg), arg);
    } else if (arg === '--window-ms') {
      opts.windowMs = parseNonNegInt(nextValue(arg), arg);
    } else if (arg === '--cooldown-ms') {
      opts.cooldownMs = parseNonNegInt(nextValue(arg), arg);
    } else {
      throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, `unsupported flag: ${arg}`);
    }
  }

  return opts;
}

function formatTextReport(report) {
  const lines = [
    `lead-liveness (${report.mode}) at ${report.nowMs}`,
    `evaluations: total=${report.evaluationSummary.total} healthy=${report.evaluationSummary.healthy} stale_idle=${report.evaluationSummary.stale_idle} dead_exited=${report.evaluationSummary.dead_exited} missing_terminal=${report.evaluationSummary.missing_terminal}`,
    `recovery: total=${report.recoverySummary.total} revive=${report.recoverySummary.revive} escalate=${report.recoverySummary.escalate} defer=${report.recoverySummary.defer} skip=${report.recoverySummary.skip} noop=${report.recoverySummary.noop}`,
  ];
  for (const item of report.actions) {
    lines.push(`- ${item.role}: status=${item.status} action=${item.action} reason=${item.reason}`);
  }
  return `${lines.join('\n')}\n`;
}

export async function runLeadLivenessCli(argv = process.argv.slice(2), deps = {}) {
  const stdout = typeof deps.stdout === 'function' ? deps.stdout : chunk => process.stdout.write(chunk);
  const stderr = typeof deps.stderr === 'function' ? deps.stderr : chunk => process.stderr.write(chunk);
  const env = deps.env ?? process.env;
  const wantJson = Array.isArray(argv) && argv.includes('--json');

  try {
    const parsed = parseCliArgs(argv);
    if (parsed.help) {
      stdout(
        'Usage: lead-liveness.mjs --dry-run [--json] [--roles <abs-path>] [--history <abs-path>] [--hc <abs-path>] [--now-ms <int>] [--stale-idle-ms <int>] [--max-restarts <int>] [--window-ms <int>] [--cooldown-ms <int>]\n',
      );
      return { exitCode: 0, report: null };
    }
    if (!parsed.dryRun) {
      throw typedError(
        ERROR_CODES.DRY_RUN_REQUIRED,
        '--dry-run is required (lead-liveness CLI is strictly read-only)',
      );
    }

    let history = deps.history ?? [];
    if (parsed.historyPath !== undefined) {
      const rawHistory = await readRegularJsonFile(parsed.historyPath, HISTORY_MAX_BYTES);
      if (Array.isArray(rawHistory)) {
        history = rawHistory;
      } else if (isPlainObject(rawHistory) && Array.isArray(rawHistory.history)) {
        history = rawHistory.history;
      } else {
        throw typedError(ERROR_CODES.INVALID_LIVENESS_INPUT, 'history file must contain an array or { history }');
      }
    }

    const rolesVars = deps.rolesVars ?? {
      HUB_HOME: env.DF_HUB_HOME ?? '',
      WORKER_HOME: env.DF_WORKER_HOME ?? '',
    };
    const nowMs = parsed.nowMs ?? (typeof deps.now === 'function' ? deps.now() : Date.now());

    const report = await runLeadLivenessCheck({
      roles: deps.roles,
      rolesPath: parsed.rolesPath ?? (deps.roles === undefined ? env.DF_HERDR_ROLES_PATH : undefined),
      rolesVars,
      hcRunner: deps.hcRunner,
      hcPath: parsed.hcPath ?? env.HC ?? 'hc',
      env,
      history,
      nowMs,
      staleIdleMs: parsed.staleIdleMs ?? DEFAULT_STALE_IDLE_MS,
      maxRestartsPerWindow: parsed.maxRestartsPerWindow ?? DEFAULT_MAX_RESTARTS_PER_WINDOW,
      windowMs: parsed.windowMs ?? DEFAULT_WINDOW_MS,
      cooldownMs: parsed.cooldownMs ?? DEFAULT_COOLDOWN_MS,
      dryRun: true,
    });

    if (parsed.json) {
      stdout(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      stdout(formatTextReport(report));
    }
    return { exitCode: 0, report };
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : 'lead_liveness_error';
    const message = error?.message ?? String(error);
    const exitCode = code === ERROR_CODES.HC_RUNNER_FAILED ? 1 : 2;
    if (wantJson) {
      stdout(`${JSON.stringify({ ok: false, mode: 'dry-run', errorCode: code, message }, null, 2)}\n`);
    } else {
      stderr(`${message}\n`);
    }
    return { exitCode, error: { code, message } };
  }
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const { exitCode } = await runLeadLivenessCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
