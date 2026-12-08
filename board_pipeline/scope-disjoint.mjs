// Fail-closed POSIX scope disjointness and deterministic greedy batch selector.
// Pure ESM, zero dependencies, pure ASCII English.

export const DEFAULT_HOT_CORE_PATHS = Object.freeze([
  'board_pipeline/controller.mjs',
  'board_pipeline/dispatcher.mjs',
  'board_pipeline/run-isolated.mjs',
  'board_pipeline/acceptance.mjs',
  'board_pipeline/merge-queue.mjs',
  'package.json',
  'package-lock.json',
]);

// Reject NUL/C0/DEL/C1 control chars, Unicode line separators, tilde, backslash,
// and glob wildcard characters.
const FORBIDDEN_CHARS_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029~\\*?[\]{}]/;
const DRIVE_LETTER_RE = /^[A-Za-z]:/;
const SCOPE_KEYS = Object.freeze(['allowed_paths', 'allowedPaths', 'scope']);

export function normalizeScopePattern(raw) {
  if (typeof raw !== 'string') return null;
  if (FORBIDDEN_CHARS_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/') || DRIVE_LETTER_RE.test(trimmed) || trimmed.includes('//')) {
    return null;
  }
  const segments = trimmed.split('/');
  if (segments.some(segment => segment === '.' || segment === '..')) {
    return null;
  }
  return trimmed;
}

function parseScope(scope) {
  let rawEntries;
  if (typeof scope === 'string') {
    rawEntries = scope.split(',');
  } else if (Array.isArray(scope)) {
    rawEntries = scope;
  } else {
    return null;
  }
  if (rawEntries.length === 0) return null;
  const normalized = new Set();
  for (const raw of rawEntries) {
    const entry = normalizeScopePattern(raw);
    if (entry === null) return null;
    normalized.add(entry);
  }
  return [...normalized];
}

function parseHotCore(hotCorePaths) {
  if (Array.isArray(hotCorePaths) && hotCorePaths.length === 0) return [];
  return parseScope(hotCorePaths);
}

function stripTrailingSlash(entry) {
  return entry.endsWith('/') ? entry.slice(0, -1) : entry;
}

function entriesOverlap(entryA, entryB) {
  const baseA = stripTrailingSlash(entryA);
  const baseB = stripTrailingSlash(entryB);
  return baseA === baseB || baseB.startsWith(`${baseA}/`) || baseA.startsWith(`${baseB}/`);
}

function pairsOverlap(entriesA, entriesB) {
  for (const a of entriesA) {
    for (const b of entriesB) {
      if (entriesOverlap(a, b)) return true;
    }
  }
  return false;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function scopesOverlap(scopeA, scopeB) {
  const entriesA = parseScope(scopeA);
  const entriesB = parseScope(scopeB);
  if (entriesA === null || entriesB === null) return true;
  return pairsOverlap(entriesA, entriesB);
}

export function touchesHotCore(scope, hotCorePaths = DEFAULT_HOT_CORE_PATHS) {
  const entries = parseScope(scope);
  const hot = parseHotCore(hotCorePaths);
  if (entries === null || hot === null) return true;
  return pairsOverlap(entries, hot);
}

export function areScopesDisjoint(scopeA, scopeB, options = {}) {
  if (!isPlainObject(options)) return false;
  const hotCorePaths = options.hotCorePaths === undefined ? DEFAULT_HOT_CORE_PATHS : options.hotCorePaths;
  const entriesA = parseScope(scopeA);
  const entriesB = parseScope(scopeB);
  const hot = parseHotCore(hotCorePaths);
  if (entriesA === null || entriesB === null || hot === null) return false;
  if (pairsOverlap(entriesA, hot) || pairsOverlap(entriesB, hot)) return false;
  return !pairsOverlap(entriesA, entriesB);
}

function readOwnKey(obj, keys) {
  for (const key of keys) {
    if (Object.hasOwn(obj, key)) return obj[key];
  }
  return undefined;
}

function extractScope(item) {
  if (typeof item === 'string' || Array.isArray(item)) return item;
  if (!isPlainObject(item)) return null;
  const direct = readOwnKey(item, SCOPE_KEYS);
  if (direct !== undefined) return direct;
  if (Object.hasOwn(item, 'labels') && isPlainObject(item.labels)) {
    return readOwnKey(item.labels, SCOPE_KEYS);
  }
  return null;
}

function parseActiveSlots(activeSlots, hot) {
  const occupied = [];
  for (const slot of activeSlots) {
    const entries = parseScope(extractScope(slot));
    if (entries === null || pairsOverlap(entries, hot)) return null;
    occupied.push(entries);
  }
  return occupied;
}

function resolveBatchConfig(options) {
  if (!isPlainObject(options)) return null;
  const maxPerRepo = options.maxPerRepo === undefined ? 1 : options.maxPerRepo;
  const limit = Number.isSafeInteger(maxPerRepo) && maxPerRepo >= 2 ? maxPerRepo : 1;
  const hotCorePaths = options.hotCorePaths === undefined ? DEFAULT_HOT_CORE_PATHS : options.hotCorePaths;
  const hot = parseHotCore(hotCorePaths);
  return { limit, hot };
}

export function selectDisjointBatch(candidates, activeSlots = [], options = {}) {
  if (!Array.isArray(candidates) || !Array.isArray(activeSlots)) return [];
  const config = resolveBatchConfig(options);
  if (config === null || candidates.length === 0) return [];
  if (config.limit === 1 || config.hot === null) {
    return activeSlots.length === 0 ? [candidates[0]] : [];
  }

  const occupied = parseActiveSlots(activeSlots, config.hot);
  if (occupied === null) return [];

  const selected = [];
  for (const candidate of candidates) {
    if (occupied.length >= config.limit) break;
    const entries = parseScope(extractScope(candidate));
    const exclusive = entries === null || pairsOverlap(entries, config.hot);
    if (exclusive) {
      if (occupied.length === 0) return [candidate];
      continue;
    }
    if (occupied.some(slotEntries => pairsOverlap(entries, slotEntries))) continue;
    selected.push(candidate);
    occupied.push(entries);
  }
  return selected;
}
