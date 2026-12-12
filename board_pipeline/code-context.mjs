// Deterministic, bounded code-context map builder for worker intake prompts.
// Pure-ESM, zero external dependencies, never executes candidate code, never
// follows symlinks, and rejects path traversal outside repoRoot.

import { realpathSync } from 'node:fs';
import { isAbsolute, posix } from 'node:path';
import { blastRadiusFromIndex } from './blast-radius.mjs';
import { buildSourceIndex } from './source-index.mjs';

const DEFAULT_MAX_FILES = 20;
const DEFAULT_MAX_CHARS = 4000;
const MAX_ITEMS_PER_LIST = 30;

const JS_MASK_RE = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|((?:^|[=(:,\[!&|?{};\r\n]|\b(?:return|case|throw))[ \t]*)\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\r\n])*\]|[^/\\\r\n])+\/[dgimsuvy]*|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|`(?:\\[\s\S]|[^`\\])*`/g;
const PY_MASK_RE = /#[^\r\n]*|('''|""")[\s\S]*?\1|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/g;

const JS_EXPORT_DECL_RE = /\bexport\s+(?:default\s+)?(?:(?:async\s+)?function\s*\*?|(?:abstract\s+)?class|const|let|var|type|interface|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
const JS_EXPORT_LIST_RE = /\bexport\s+(?:type\s+)?\{([^}]+)\}/g;
const JS_EXPORT_NS_RE = /\bexport\s+\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\b/g;
const CJS_EXPORT_PROP_RE = /\b(?:module\.)?exports\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=/g;
const CJS_EXPORT_OBJ_RE = /\bmodule\.exports\s*=\s*\{([^}]+)\}/g;
const PY_EXPORT_RE = /^(?:(?:async[ \t]+)?def[ \t]+([A-Za-z][A-Za-z0-9_]*)[ \t]*\(|class[ \t]+([A-Za-z][A-Za-z0-9_]*)\b|([A-Z][A-Z0-9_]*)[ \t]*(?::[^=\n]+)?=(?!=))/gm;

const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function fail(code, detail) {
  const err = new Error(detail ? `${code}: ${detail}` : code);
  err.code = code;
  return err;
}

function emptyResult(truncated = false) {
  return Object.freeze({ summary: '', filesIncluded: Object.freeze([]), truncated });
}

function normalizeAllowedEntry(raw) {
  if (typeof raw !== 'string') throw fail('code_context_allowed_paths_invalid');
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const slashed = trimmed.replaceAll('\\', '/');
  if (trimmed.includes('\0') || isAbsolute(trimmed) || slashed.startsWith('/') ||
      /^[A-Za-z]:/.test(slashed) || slashed.split('/').includes('..')) {
    throw fail('code_context_path_traversal', trimmed);
  }
  const isDir = slashed.endsWith('/');
  const normalized = posix.normalize(slashed).replace(/\/+$/, '');
  if (normalized === '.') return '';
  return isDir ? `${normalized}/` : normalized;
}

function matchesAllowed(relPath, entries) {
  return entries.some(entry => {
    if (entry === '') return true;
    if (entry.endsWith('/')) return relPath.startsWith(entry);
    return relPath === entry || relPath.startsWith(`${entry}/`);
  });
}

function maskJsLiterals(source) {
  return source.replace(JS_MASK_RE, (match, prefix = '') =>
    `${prefix}${match.slice(prefix.length).replace(/[^\r\n]/g, ' ')}`);
}

function maskPyLiterals(source) {
  return source.replace(PY_MASK_RE, match => match.replace(/[^\r\n]/g, ' '));
}

function extractJsExports(source) {
  const code = maskJsLiterals(source);
  const names = new Set();
  for (const re of [JS_EXPORT_DECL_RE, JS_EXPORT_NS_RE, CJS_EXPORT_PROP_RE]) {
    for (const match of code.matchAll(re)) names.add(match[1]);
  }
  for (const match of code.matchAll(JS_EXPORT_LIST_RE)) {
    for (const item of match[1].split(',')) {
      const cleaned = item.trim().replace(/^type\s+/, '');
      const parts = cleaned.split(/\s+as\s+/);
      const exported = (parts.length > 1 ? parts[1] : parts[0]).trim();
      if (IDENT_RE.test(exported)) names.add(exported);
    }
  }
  for (const match of code.matchAll(CJS_EXPORT_OBJ_RE)) {
    for (const item of match[1].split(',')) {
      const key = item.trim().split(/\s*:/)[0].trim();
      if (IDENT_RE.test(key)) names.add(key);
    }
  }
  return [...names].sort();
}

function extractPyExports(source) {
  const code = maskPyLiterals(source);
  const names = new Set();
  for (const match of code.matchAll(PY_EXPORT_RE)) {
    names.add(match[1] ?? match[2] ?? match[3]);
  }
  return [...names].sort();
}

function sanitizeLabel(text) {
  return text.replace(/[^\x20-\x7e]/g, '?');
}

function formatList(items) {
  if (items.length <= MAX_ITEMS_PER_LIST) return items.map(sanitizeLabel).join(', ');
  const shown = items.slice(0, MAX_ITEMS_PER_LIST).map(sanitizeLabel).join(', ');
  return `${shown}, +${items.length - MAX_ITEMS_PER_LIST}`;
}

function describe(relPath, source) {
  return formatList(posix.extname(relPath) === '.py' ? extractPyExports(source) : extractJsExports(source));
}

function formatEntry(relPath, exports, imports, importedBy) {
  return `- ${sanitizeLabel(relPath)}: exports=[${exports}] imports=[${formatList(imports)}] importedBy=[${formatList(importedBy)}]`;
}

function orderedTargetAndNeighbors(seedFiles, importsByFile, importersByFile) {
  const seedSet = new Set(seedFiles);
  const neighbors = new Set();
  for (const relPath of seedFiles) {
    for (const dep of importsByFile.get(relPath) ?? []) {
      if (!seedSet.has(dep)) neighbors.add(dep);
    }
    for (const caller of importersByFile.get(relPath) ?? []) {
      if (!seedSet.has(caller)) neighbors.add(caller);
    }
  }
  return [...seedFiles, ...[...neighbors].sort()];
}

export function buildCodeContextMap({
  repoRoot,
  allowedPaths,
  compact = false,
  maxFiles = DEFAULT_MAX_FILES,
  maxChars = DEFAULT_MAX_CHARS,
} = {}) {
  if (typeof repoRoot !== 'string' || !repoRoot.trim() || repoRoot.includes('\0')) {
    throw fail('code_context_root_invalid');
  }
  if (!Number.isSafeInteger(maxFiles) || maxFiles < 0) {
    throw new RangeError('maxFiles must be a non-negative integer');
  }
  if (!Number.isSafeInteger(maxChars) || maxChars < 0) {
    throw new RangeError('maxChars must be a non-negative integer');
  }
  if (allowedPaths === undefined || allowedPaths === null) return emptyResult();
  if (!Array.isArray(allowedPaths)) throw fail('code_context_allowed_paths_invalid');
  const allowedEntries = allowedPaths.map(normalizeAllowedEntry).filter(entry => entry !== null);
  if (allowedEntries.length === 0) return emptyResult();

  let canonicalRoot;
  try {
    canonicalRoot = realpathSync(repoRoot);
  } catch {
    return emptyResult();
  }

  const index = buildSourceIndex(canonicalRoot, { describe: (path, source) =>
    !compact || matchesAllowed(path, allowedEntries) ? describe(path, source) : undefined });
  return renderContext(index, allowedEntries, compact, maxFiles, maxChars);
}

// Intake alone can share a single immutable read between the writer plan and
// the navigation hint. L1 and L2 independently bind the committed candidate.
export function buildIntakeContext({ repoRoot, allowedPaths }) {
  const seeds = (allowedPaths ?? []).map(normalizeAllowedEntry).filter(entry => entry !== null);
  const index = buildSourceIndex(realpathSync(repoRoot), { describe: (path, source) =>
    matchesAllowed(path, seeds) ? describe(path, source) : undefined });
  return {
    blastRadius: blastRadiusFromIndex(index, allowedPaths ?? []),
    map: renderContext(index, seeds, true, DEFAULT_MAX_FILES, DEFAULT_MAX_CHARS),
  };
}

function renderContext(index, allowedEntries, compact, maxFiles, maxChars) {
  const { descriptions, importsByFile, importersByFile } = index;
  const seedFiles = [...importsByFile.keys()].filter(file => matchesAllowed(file, allowedEntries)).sort();
  if (seedFiles.length === 0) return emptyResult(index.truncated);

  // Seed rows already name every direct importer and dependency. Listing
  // every neighbor's own exports and edges expands the view to two hops.
  const ordered = compact ? seedFiles : orderedTargetAndNeighbors(seedFiles, importsByFile, importersByFile);
  const lines = [];
  const filesIncluded = [];
  let usedChars = 0;
  let truncated = index.truncated;

  for (const relPath of ordered) {
    if (filesIncluded.length >= maxFiles) {
      truncated = true;
      break;
    }
    const line = formatEntry(
      relPath,
      descriptions.get(relPath),
      importsByFile.get(relPath) ?? [],
      [...(importersByFile.get(relPath) ?? [])].sort(),
    );
    const needed = lines.length === 0 ? line.length : line.length + 1;
    if (usedChars + needed > maxChars) {
      truncated = true;
      break;
    }
    lines.push(line);
    filesIncluded.push(relPath);
    usedChars += needed;
  }

  return Object.freeze({
    summary: lines.join('\n'),
    filesIncluded: Object.freeze(filesIncluded),
    truncated,
  });
}
