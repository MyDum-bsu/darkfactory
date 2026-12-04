import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

export const WATCHLIST_SCHEMA = 'df-ecosystem-watchlist.v1';
export const COMPONENTS = Object.freeze([
  'herdr-core', 'bb', 'orca', 'pi', 'agy', 'devin', 'eve', 'mcp-sdk', 'lean4', 'tla-plus',
  'node', 'hex', 'tailscale', 'landlock', 'telegram-bot-api',
]);
export const SOURCE_TYPES = Object.freeze(['github_release', 'feed_url', 'second_brain_query', 'local_sdk_diff']);

const COMPONENT_SET = new Set(COMPONENTS);
const SOURCE_TYPE_SET = new Set(SOURCE_TYPES);
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ENV_PATTERN = /^[A-Z][A-Z0-9_]{2,64}$/;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const COMMON_KEYS = ['id', 'type', 'component'];

function invalid(message) {
  const error = new Error(`ecosystem_watchlist_invalid: ${message}`);
  error.code = 'ecosystem_watchlist_invalid';
  throw error;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value, field, max = 500) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || CONTROL_PATTERN.test(value)) {
    invalid(`${field} must be a non-empty bounded string`);
  }
  return value.trim();
}

function exactKeys(record, allowed, field) {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) invalid(`unknown source key ${field}.${key}`);
  }
}

function parseIpv4(host) {
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some(part => !/^\d{1,3}$/.test(part))) return null;
  const values = parts.map(part => Number(part));
  if (values.some(part => part > 255)) return null;
  return values;
}

function nonPublicIpv4(parts) {
  const [a, b] = parts;
  const checks = [
    a === 0,
    a === 10,
    a === 127,
    a === 169 && b === 254,
    a === 172 && b >= 16 && b <= 31,
    a === 192 && b === 168,
    a === 100 && b >= 64 && b <= 127,
    a === 192 && b === 0,
    a === 192 && b === 88 && parts[2] === 99,
    a === 198 && (b === 18 || b === 19),
    a === 198 && b === 51 && parts[2] === 100,
    a === 203 && b === 0 && parts[2] === 113,
    a >= 224,
  ];
  return checks.some(Boolean);
}

function parseIpv6(host) {
  const value = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (!/^[0-9a-f:.]+$/.test(value)) return null;
  const pieces = value.split('::');
  if (pieces.length > 2) return null;
  const parseGroup = part => {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    return Number.parseInt(part, 16);
  };
  const expandSide = side => {
    if (!side) return [];
    const raw = side.split(':');
    const out = [];
    for (const part of raw) {
      if (part.includes('.')) {
        const ipv4 = parseIpv4(part);
        if (!ipv4) return null;
        out.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        const parsed = parseGroup(part);
        if (parsed === null) return null;
        out.push(parsed);
      }
    }
    return out;
  };
  const head = expandSide(pieces[0]);
  const tail = pieces.length === 2 ? expandSide(pieces[1]) : [];
  if (!head || !tail) return null;
  if (pieces.length === 1) return head.length === 8 ? head : null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...Array(missing).fill(0), ...tail];
}

function nonPublicIpv6(parts) {
  const zeroes = count => parts.slice(0, count).every(part => part === 0);
  if (parts.every(part => part === 0)) return true;
  if (zeroes(7) && parts[7] === 1) return true;
  if (zeroes(5) && parts[5] === 0xffff) {
    return nonPublicIpv4([(parts[6] >> 8) & 0xff, parts[6] & 0xff, (parts[7] >> 8) & 0xff, parts[7] & 0xff]);
  }
  if ((parts[0] & 0xfe00) === 0xfc00) return true;
  if ((parts[0] & 0xffc0) === 0xfe80) return true;
  if ((parts[0] & 0xff00) === 0xff00) return true;
  if (parts[0] === 0x2001 && parts[1] === 0x0db8) return true;
  if (parts[0] === 0x0064 && parts[1] === 0xff9b) return true;
  return false;
}

function unsafeHostname(hostname) {
  const host = hostname.replace(/\.$/, '').toLowerCase();
  if (/^\[.*\]$/.test(host)) {
    const ipv6 = parseIpv6(host);
    return ipv6 === null || nonPublicIpv6(ipv6);
  }
  const ipv4 = parseIpv4(host);
  if (ipv4) return nonPublicIpv4(ipv4);
  if (['localhost', 'metadata', 'instance-data', 'metadata.google.internal'].includes(host)) return true;
  return ['.localhost', '.local', '.internal', '.lan', '.home.arpa'].some(suffix => host.endsWith(suffix));
}

export function assertRemoteHttpUrl(value, field = 'url') {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048 || CONTROL_PATTERN.test(value)) {
    invalid(`${field} must be a bounded URL string`);
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    invalid(`${field} must be a valid URL`);
  }
  if (parsed.protocol !== 'https:') invalid(`${field} must use HTTPS`);
  if (parsed.username || parsed.password) invalid(`${field} must not contain credentials`);
  if (parsed.hash) invalid(`${field} must not contain a fragment`);
  if (parsed.port && parsed.port !== '443') invalid(`${field} must use the default HTTPS port`);
  if (unsafeHostname(parsed.hostname)) invalid(`${field} targets a local, private, link-local, or metadata address`);
  return parsed.href;
}

function validateRemoteUrl(source) {
  const url = assertRemoteHttpUrl(source.url, `source ${source.id}.url`);
  const parsed = new URL(url);
  if (source.type === 'github_release') {
    const pathPattern = /^\/repos\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/releases$/;
    if (parsed.hostname !== 'api.github.com' || parsed.search || !pathPattern.test(parsed.pathname)) {
      invalid(`source ${source.id}.url must be a closed GitHub release endpoint`);
    }
  }
  return url;
}

function validateEnvOrPath(source, envKey, pathKey) {
  const hasEnv = source[envKey] !== undefined;
  const hasPath = source[pathKey] !== undefined;
  if (hasEnv === hasPath) invalid(`source ${source.id} must contain exactly one of ${envKey} or ${pathKey}`);
  if (hasEnv) {
    if (!ENV_PATTERN.test(source[envKey])) invalid(`source ${source.id}.${envKey} must be a valid environment variable name`);
  } else {
    text(source[pathKey], `source ${source.id}.${pathKey}`, 1000);
    if (!isAbsolute(source[pathKey])) invalid(`source ${source.id}.${pathKey} must be absolute`);
  }
}

function validateSecondBrain(source) {
  exactKeys(source, [...COMMON_KEYS, 'query', 'limit', 'archive_path', 'archive_path_env'], source.id ?? '<unknown>');
  validateEnvOrPath(source, 'archive_path_env', 'archive_path');
  const limit = source.limit ?? 5;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) invalid(`source ${source.id}.limit must be in 1..20`);
  return { ...source, query: text(source.query, `source ${source.id}.query`, 500), limit };
}

function validateRelativePath(value, field) {
  const path = text(value, field, 300);
  if (isAbsolute(path) || path.includes('\\') || path.split('/').some(part => !part || part === '.' || part === '..')) {
    invalid(`${field} must be a clean relative path inside the SDK root`);
  }
  return path;
}

function validateLocalSdk(source) {
  exactKeys(source, [...COMMON_KEYS, 'root', 'root_env', 'files', 'cli'], source.id ?? '<unknown>');
  validateEnvOrPath(source, 'root_env', 'root');
  if (!Array.isArray(source.files) || source.files.length === 0 || source.files.length > 20) {
    invalid(`source ${source.id}.files must be a non-empty bounded array`);
  }
  const files = source.files.map((file, index) => validateRelativePath(file, `source ${source.id}.files[${index}]`));
  if (new Set(files).size !== files.length) invalid(`source ${source.id}.files contains duplicates`);
  if (!isRecord(source.cli)) invalid(`source ${source.id}.cli must be an object`);
  exactKeys(source.cli, ['command', 'version_args', 'help_args'], `${source.id}.cli`);
  if (source.cli.command !== 'hc') invalid(`source ${source.id}.cli.command must be hc`);
  if (JSON.stringify(source.cli.version_args) !== JSON.stringify(['--version']) ||
      JSON.stringify(source.cli.help_args) !== JSON.stringify(['--help'])) {
    invalid(`source ${source.id}.cli arguments must be the pinned Herdr probes`);
  }
  return { ...source, files, cli: { command: 'hc', version_args: ['--version'], help_args: ['--help'] } };
}

export function validateWatchlist(raw) {
  if (!isRecord(raw)) invalid('watchlist must be an object');
  for (const key of Object.keys(raw)) {
    if (!['schema', 'sources'].includes(key)) invalid(`unknown top-level key ${key}`);
  }
  if (raw.schema !== WATCHLIST_SCHEMA) invalid(`schema must be ${WATCHLIST_SCHEMA}`);
  if (!Array.isArray(raw.sources) || raw.sources.length === 0 || raw.sources.length > 100) {
    invalid('sources must be a non-empty bounded array');
  }
  const seen = new Set();
  const sources = raw.sources.map((input, index) => {
    if (!isRecord(input)) invalid(`sources[${index}] must be an object`);
    const source = { ...input };
    if (!ID_PATTERN.test(source.id ?? '')) invalid(`sources[${index}].source id must be lowercase kebab-case`);
    if (!SOURCE_TYPE_SET.has(source.type)) invalid(`source ${source.id}.type is an unknown source type`);
    if (!COMPONENT_SET.has(source.component)) invalid(`source ${source.id}.component is an unknown component`);
    if (seen.has(source.id)) invalid(`duplicate source id ${source.id}`);
    seen.add(source.id);
    if (source.type === 'github_release' || source.type === 'feed_url') {
      exactKeys(source, [...COMMON_KEYS, 'url'], source.id);
      return { ...source, url: validateRemoteUrl(source) };
    }
    if (source.type === 'second_brain_query') return validateSecondBrain(source);
    return validateLocalSdk(source);
  });
  return Object.freeze({ schema: WATCHLIST_SCHEMA, sources: Object.freeze(sources.map(source => Object.freeze(source))) });
}

export async function loadWatchlist(path, deps = {}) {
  const reader = deps.readFile ?? readFile;
  const file = path instanceof URL ? fileURLToPath(path) : path;
  if (typeof file !== 'string' || !file.trim()) invalid('path must be a non-empty string');
  let parsed;
  try {
    parsed = parse(await reader(file, 'utf8'), { uniqueKeys: true, maxAliasCount: 0 });
  } catch (error) {
    invalid(`unable to parse YAML: ${error.message}`);
  }
  return validateWatchlist(parsed);
}
