// Process-local scan of one tree. Do not persist it as proof or reuse it across revisions.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { join, posix } from 'node:path';

const SKIP = new Set(['.git', '.board', '.audit-inputs', 'node_modules', '__pycache__', '.venv', 'dist', 'build', 'out',
  '.pytest_cache', '.mypy_cache', '.ruff_cache']);
const JS = new Set(['.mjs', '.js', '.cjs', '.ts', '.mts', '.cts', '.tsx', '.jsx']);

// Tokenize literals as units, so comment markers inside strings (and examples of
// imports inside ordinary strings/templates) cannot become import declarations.
function jsImports(source, emit, references = false) {
  const lexer = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|[\w$]+|[^\s]/g;
  const tokens = (source.match(lexer) ?? []).filter(t => !t.startsWith('//') && !t.startsWith('/*'));
  const isName = t => t != null && /^[\w$]+$/.test(t);
  function emitLiteral(t) {
    if (t && /^["']\.{1,2}(?:\/|["']$)/.test(t)) emit(t.slice(1, -1));
  }
  for (let i = 0; i < tokens.length; i++) {
    const keyword = tokens[i];
    if (tokens[i - 1] === '.') continue;
    let j = i + 1;
    if ((keyword === 'require' || (references && keyword === 'import')) &&
        tokens[j] === '(' && tokens[j + 2] === ')') {
      emitLiteral(tokens[j + 1]);
    } else if (references && keyword === 'new' && tokens[j] === 'URL' && tokens[j + 1] === '(' &&
        tokens.slice(j + 3, j + 10).join('') === ',import.meta.url)') {
      emitLiteral(tokens[j + 2]);
    } else if (keyword === 'import' || keyword === 'export') {
      if (keyword === 'import') emitLiteral(tokens[j]); // side-effect import
      if (tokens[j] === 'type' && tokens[j + 1] !== 'from') j++;
      if (keyword === 'import' && isName(tokens[j])) {
        j++;
        if (tokens[j] === ',') j++;
      }
      if (tokens[j] === '*') {
        j++;
        if (tokens[j] === 'as' && isName(tokens[j + 1])) j += 2;
      } else if (tokens[j] === '{') {
        j++;
        while (isName(tokens[j]) || tokens[j] === ',' || /^["']/.test(tokens[j])) j++;
        if (tokens[j] !== '}') continue;
        j++;
      }
      if (tokens[j] === 'from') emitLiteral(tokens[j + 1]);
    }
  }
}

function pyImports(source, emit) {
  // Mask comments and strings, including multiline docstrings, before matching
  // statements. Preserve newlines so an unrelated line cannot extend an import.
  const code = source.replace(/#[^\r\n]*|('''|""")[\s\S]*?\1|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/g,
    s => s.replace(/[^\r\n]/g, ' ')).replace(/\\\r?\n/g, ' ');
  const statements = /(?:^|[;:])[ \t]*(?:from[ \t]+([\w.]+)[ \t]+)?import\b[ \t]*(\([^)]*\)|[\w.]+(?:[ \t]+as[ \t]+\w+)?(?:[ \t]*,[ \t]*[\w.]+(?:[ \t]+as[ \t]+\w+)?)*|\*)/gm;
  for (const [, base, clause] of code.matchAll(statements)) {
    for (const item of clause.replace(/[()]/g, '').split(',')) {
      const name = item.trim().split(/\s+/)[0];
      if (name) emit(base ?? name, base && name !== '*' ? name : undefined);
    }
  }
}

function visitImports(source, relPath, emit, references = false) {
  const ext = posix.extname(relPath);
  if (ext === '.py') pyImports(source, emit);
  else if (JS.has(ext)) jsImports(source, emit, references);
}

// Literal references include lazy imports and file URLs used by CLI guards.
// The public static-import view retains its narrower ESM/CommonJS contract.
export function moduleReferences(source) {
  const refs = new Set();
  jsImports(source, spec => refs.add(spec), true);
  return [...refs];
}

/** Raw module specifiers, in first-appearance order (no filesystem lookup). */
export function extractImports(source, relPath) {
  const specs = new Set();
  visitImports(source, relPath, spec => specs.add(spec));
  return [...specs];
}

function jsTarget(importer, spec, files) {
  const base = posix.join(posix.dirname(importer), spec);
  const candidates = spec.endsWith('/') || spec === '.' || spec === '..' ? []
    : ['', '.mjs', '.js', '.cjs', '.ts', '.mts', '.cts', '.tsx', '.jsx'].map(suffix => base + suffix);
  return [...candidates, posix.join(base, 'index.mjs'), posix.join(base, 'index.js'),
    posix.join(base, 'index.cjs'), posix.join(base, 'index.ts')]
    .find(path => files.has(path));
}

function pyTarget(importer, spec, files) {
  const dots = spec.match(/^\.+/)?.[0].length ?? 0;
  const dir = dots ? posix.join(posix.dirname(importer), '../'.repeat(dots - 1)) : '.';
  const base = posix.join(dir, spec.slice(dots).replaceAll('.', '/'));
  return [posix.join(base, '__init__.py'), base + '.py'].find(path => files.has(path));
}

// One resolver for blast analysis, intake maps and review navigation.
// A script may be invoked from its package directory. Include both Python
// roots when they resolve, so ambiguity never removes an affected test.
export function resolveLocalImports(source, importer, files) {
  const targets = new Set();
  const link = target => { if (target && target !== importer) targets.add(target); };
  visitImports(source, importer, (spec, member) => {
    if (!importer.endsWith('.py')) return link(jsTarget(importer, spec, files));
    const names = member ? [spec, spec + (spec.endsWith('.') ? '' : '.') + member] : [spec];
    for (const name of names) {
      link(pyTarget(importer, name, files));
      if (!name.startsWith('.')) link(pyTarget(importer, '.' + name, files));
    }
  }, true);
  return [...targets].sort();
}


const MAX_FILE = 512 * 1024;
const MAX_BYTES = 64 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });

// A source can change between discovery and reading. Never follow a final
// symlink, block on a pipe, or allocate according to an unbounded file size.
function readSource(path, expected) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== expected.size || stat.dev !== expected.dev || stat.ino !== expected.ino) return null;
    const buf = Buffer.allocUnsafe(expected.size + 1);
    let used = 0;
    while (used < buf.length) {
      const n = readSync(fd, buf, used, buf.length - used, null);
      if (!n) break;
      used += n;
    }
    if (used !== expected.size || buf.subarray(0, used).includes(0)) return null;
    return decoder.decode(buf.subarray(0, used));
  } finally { closeSync(fd); }
}

export function buildSourceIndex(root, { maxFiles = 2000, describe } = {}) {
  if (!Number.isSafeInteger(maxFiles) || maxFiles < 0) throw new RangeError('maxFiles must be a non-negative integer');
  const candidates = new Map();
  let visited = 0, remaining = MAX_BYTES, truncated = false;
  function walk(rel) {
    const full = join(root, rel);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      if (rel && SKIP.has(posix.basename(rel))) return;
      for (const name of readdirSync(full).sort()) {
        if (visited >= maxFiles) break;
        walk(posix.join(rel, name));
      }
    } else if (st.isFile()) {
      visited++;
      const ext = posix.extname(rel);
      if (!JS.has(ext) && ext !== '.py') return;
      if (st.size > MAX_FILE || st.size > remaining) { truncated = true; return; }
      candidates.set(rel, st);
      remaining -= st.size;
    }
  }
  if (maxFiles) walk('');
  const importsByFile = new Map(), importersByFile = new Map(), descriptions = new Map();
  for (const [path, st] of candidates) {
    let source;
    try { source = readSource(join(root, path), st); }
    catch { truncated = true; continue; }
    if (source === null) { truncated = true; continue; }
    const imports = resolveLocalImports(source, path, candidates);
    importsByFile.set(path, imports);
    for (const dep of imports) {
      if (!importersByFile.has(dep)) importersByFile.set(dep, new Set());
      importersByFile.get(dep).add(path);
    }
    if (describe) descriptions.set(path, describe(path, source));
  }
  return { descriptions, importsByFile, importersByFile, truncated: truncated || visited >= maxFiles };
}
