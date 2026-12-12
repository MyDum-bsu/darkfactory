// Deterministic, bounded code-context map builder for worker intake prompts.
// Pure-ESM, zero external dependencies, never executes candidate code, never
// follows symlinks, and rejects path traversal outside repoRoot.

import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, posix } from 'node:path';
import { extractImports } from './blast-radius.mjs';

const SKIP_DIRS = new Set([
  '.git', 'node_modules', '__pycache__', '.venv', 'dist', 'build', 'out',
  '.pytest_cache', '.mypy_cache', '.ruff_cache',
]);
const JS_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);
const PY_EXT = '.py';
const DEFAULT_MAX_FILES = 20;
const DEFAULT_MAX_CHARS = 4000;
const MAX_SCAN_FILES = 2000;
const MAX_READ_BYTES = 512 * 1024;
const BINARY_PROBE_BYTES = 8192;
const MAX_ITEMS_PER_LIST = 30;

const JS_MASK_RE = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|((?:^|[=(:,\[!&|?{};\r\n]|\b(?:return|case|throw))[ \t]*)\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\r\n])*\]|[^/\\\r\n])+\/[dgimsuvy]*|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|`(?:\\[\s\S]|[^`\\])*`/g;
const PY_MASK_RE = /#[^\r\n]*|('''|""")[\s\S]*?\1|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/g;
const PY_FROM_IMPORT_RE = /(?:^|[;:])[ \t]*from[ \t]+([\w.]+)[ \t]+import\b[ \t]*(\([^)]*\)|[\w.]+(?:[ \t]+as[ \t]+\w+)?(?:[ \t]*,[ \t]*[\w.]+(?:[ \t]+as[ \t]+\w+)?)*)/gm;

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

function isCodeFile(relPath) {
  const ext = posix.extname(relPath);
  return ext === PY_EXT || JS_EXTS.has(ext);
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

function indexCodeFiles(canonicalRoot) {
  const files = new Set();
  function walk(rel) {
    if (files.size >= MAX_SCAN_FILES) return;
    const full = rel ? join(canonicalRoot, rel) : canonicalRoot;
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      return;
    }
    if (stat.isSymbolicLink()) return;
    if (stat.isFile()) {
      if (isCodeFile(rel)) files.add(rel);
      return;
    }
    if (!stat.isDirectory()) return;
    if (rel && SKIP_DIRS.has(posix.basename(rel))) return;
    let entries;
    try {
      entries = readdirSync(full).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      walk(rel ? posix.join(rel, name) : name);
      if (files.size >= MAX_SCAN_FILES) break;
    }
  }
  walk('');
  return files;
}

function readTextSafe(canonicalRoot, relPath) {
  const full = join(canonicalRoot, relPath);
  let stat;
  try {
    stat = lstatSync(full);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > MAX_READ_BYTES) return null;
  let buf;
  try {
    buf = readFileSync(full);
  } catch {
    return null;
  }
  const probeLen = Math.min(buf.length, BINARY_PROBE_BYTES);
  if (buf.subarray(0, probeLen).includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return null;
  }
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

function resolveJsImport(importer, spec, files) {
  const base = posix.join(posix.dirname(importer), spec);
  const direct = spec.endsWith('/') || spec === '.' || spec === '..'
    ? []
    : ['', '.mjs', '.js', '.cjs', '.ts', '.tsx', '.jsx'].map(ext => base + ext);
  const indexed = ['index.mjs', 'index.js', 'index.cjs', 'index.ts'].map(idx => posix.join(base, idx));
  return [...direct, ...indexed].find(path => files.has(path)) ?? null;
}

function resolvePyImport(importer, spec, files) {
  const dots = spec.match(/^\.+/)?.[0].length ?? 0;
  const dir = dots > 0 ? posix.join(posix.dirname(importer), '../'.repeat(dots - 1)) : '.';
  const base = posix.join(dir, spec.slice(dots).replaceAll('.', '/'));
  return [posix.join(base, '__init__.py'), `${base}.py`].find(path => files.has(path)) ?? null;
}

function extractPyFromSubmodules(source) {
  const code = maskPyLiterals(source).replace(/\\\r?\n/g, ' ');
  const specs = [];
  for (const [, base, clause] of code.matchAll(PY_FROM_IMPORT_RE)) {
    const prefix = base.endsWith('.') ? base : `${base}.`;
    for (const item of clause.replace(/[()]/g, '').split(',')) {
      const name = item.trim().split(/\s+/)[0];
      if (name) specs.push(`${prefix}${name}`);
    }
  }
  return specs;
}

function resolveLocalImports(source, relPath, files) {
  const isPy = posix.extname(relPath) === PY_EXT;
  const specs = isPy
    ? [...extractImports(source, relPath), ...extractPyFromSubmodules(source)]
    : extractImports(source, relPath);
  const targets = new Set();
  for (const spec of specs) {
    const resolved = isPy ? resolvePyImport(relPath, spec, files) : resolveJsImport(relPath, spec, files);
    if (resolved && resolved !== relPath) targets.add(resolved);
  }
  return [...targets].sort();
}

function buildDependencyGraph(canonicalRoot, candidateFiles) {
  const sources = new Map();
  for (const relPath of candidateFiles) {
    const source = readTextSafe(canonicalRoot, relPath);
    if (source !== null) sources.set(relPath, source);
  }
  const readableFiles = new Set(sources.keys());
  const importsByFile = new Map();
  const importersByFile = new Map();
  for (const [relPath, source] of sources) {
    const imports = resolveLocalImports(source, relPath, readableFiles);
    importsByFile.set(relPath, imports);
    for (const dep of imports) {
      if (!importersByFile.has(dep)) importersByFile.set(dep, new Set());
      importersByFile.get(dep).add(relPath);
    }
  }
  return { sources, readableFiles, importsByFile, importersByFile };
}

function sanitizeLabel(text) {
  return text.replace(/[^\x20-\x7e]/g, '?');
}

function formatList(items) {
  if (items.length <= MAX_ITEMS_PER_LIST) return items.map(sanitizeLabel).join(', ');
  const shown = items.slice(0, MAX_ITEMS_PER_LIST).map(sanitizeLabel).join(', ');
  return `${shown}, +${items.length - MAX_ITEMS_PER_LIST}`;
}

function formatEntry(relPath, source, imports, importedBy) {
  const exports = posix.extname(relPath) === PY_EXT
    ? extractPyExports(source)
    : extractJsExports(source);
  return `- ${sanitizeLabel(relPath)}: exports=[${formatList(exports)}] imports=[${formatList(imports)}] importedBy=[${formatList(importedBy)}]`;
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

  const candidateFiles = indexCodeFiles(canonicalRoot);
  const { sources, readableFiles, importsByFile, importersByFile } = buildDependencyGraph(canonicalRoot, candidateFiles);
  const seedFiles = [...readableFiles].filter(file => matchesAllowed(file, allowedEntries)).sort();
  if (seedFiles.length === 0) return emptyResult();

  // Seed rows already name every direct importer and dependency. Listing
  // every neighbor's own exports and edges expands the view to two hops.
  const ordered = compact ? seedFiles : orderedTargetAndNeighbors(seedFiles, importsByFile, importersByFile);
  const lines = [];
  const filesIncluded = [];
  let usedChars = 0;
  let truncated = false;

  for (const relPath of ordered) {
    if (filesIncluded.length >= maxFiles) {
      truncated = true;
      break;
    }
    const line = formatEntry(
      relPath,
      sources.get(relPath),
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
