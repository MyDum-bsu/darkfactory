import { execFile } from 'node:child_process';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { safeText, sha256Hex, stableStringify } from './json-stable.mjs';

const execFileAsync = promisify(execFile);
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_DIRECTORY_ENTRIES = 500;
const MAX_SYMBOLS = 1000;
const MAX_SURFACE = 500;

function fail(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  throw error;
}

function sdkError(message) {
  fail('ecosystem_herdr_sdk_invalid', message);
}

function normalizeLine(line) {
  return safeText(line, 240);
}

export function extractApiSymbols(declarationText) {
  if (typeof declarationText !== 'string' || declarationText.length > MAX_FILE_BYTES) sdkError('herdr.d.ts is missing or too large');
  const symbols = {};
  const startPattern = /^export\s+(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(function|class|interface|type|const|let|var|namespace|enum)\s+([A-Za-z_$][\w$]*)\s*(.*)$/;
  const braceDelta = value => (value.match(/\{/g) ?? []).length - (value.match(/\}/g) ?? []).length;
  const lines = declarationText.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const firstLine = lines[index].trim();
    const start = firstLine.match(startPattern);
    if (!start) continue;
    if (Object.keys(symbols).length >= MAX_SYMBOLS) sdkError('herdr.d.ts exports exceed the bounded symbol surface');
    const parts = [firstLine];
    const objectLike = ['class', 'interface', 'namespace', 'enum'].includes(start[1]);
    if (objectLike) {
      let balance = braceDelta(firstLine);
      while (balance > 0) {
        index += 1;
        if (index >= lines.length || parts.length > 100) sdkError(`export ${start[2]} is unterminated`);
        parts.push(lines[index].trim());
        balance += braceDelta(lines[index]);
      }
    } else {
      while (!parts.join('\n').includes(';')) {
        index += 1;
        if (index >= lines.length || parts.length > 100) sdkError(`export ${start[2]} is unterminated`);
        parts.push(lines[index].trim());
      }
    }
    const declaration = parts.join(' ').replace(/\s+/g, ' ').trim();
    const match = declaration.match(startPattern);
    if (!match) sdkError(`export ${start[2]} could not be normalized`);
    const [, kind, name, rest] = match;
    const signature = `${kind} ${name} ${rest}`.replace(/[;\s]+$/, '').replace(/\s+\(/g, '(');
    symbols[name] = symbols[name] ? `${symbols[name]}\n${normalizeLine(signature)}` : normalizeLine(signature);
  }
  return symbols;
}

export function extractCliSurface(helpText) {
  if (typeof helpText !== 'string' || helpText.length > MAX_FILE_BYTES) sdkError('hc --help output is missing or too large');
  const surface = {};
  for (const raw of helpText.split('\n')) {
    const line = normalizeLine(raw);
    const indent = (raw.match(/^[ \t]*/) ?? [''])[0].length;
    if (!line || /^usage\b/i.test(line) || indent === 0 || indent > 8) continue;
    const first = line.split(/\s+/, 1)[0];
    if (/^[a-z][a-z0-9-]*$/.test(first) && !line.startsWith('-')) surface[`command:${first}`] ||= line;
    for (const rawToken of line.split(/\s+/)) {
      const token = rawToken.replace(/^[([{]+/, '').replace(/[)\]},:;]+$/, '');
      if (!/^--[a-z0-9][a-z0-9-]*$/.test(token)) continue;
      if (Object.keys(surface).length >= MAX_SURFACE) sdkError('hc --help surface exceeds the bounded command surface');
      surface[`option:${token}`] ||= line;
    }
  }
  return surface;
}

function insideRoot(root, path) {
  const rel = relative(root, path);
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return;
  sdkError('snapshot path escapes the configured SDK root');
}

async function readRegular(path, fs) {
  const info = await fs.lstat(path);
  if (info.isSymbolicLink()) sdkError('snapshot inputs must not be symbolic links');
  if (!info.isFile()) sdkError('snapshot input must be a regular file');
  if (info.size > MAX_FILE_BYTES) sdkError('snapshot file exceeds 1 MiB');
  const content = await fs.readFile(path, 'utf8');
  return { content, size: info.size };
}

async function snapshotOne(root, relPath, fs) {
  const full = resolve(root, relPath);
  insideRoot(root, full);
  const info = await fs.lstat(full);
  if (info.isSymbolicLink()) sdkError('snapshot inputs must not be symbolic links');
  if (info.isFile()) {
    const { content, size } = await readRegular(full, fs);
    return { kind: 'file', sha256: sha256Hex(content), size, content };
  }
  if (!info.isDirectory()) sdkError('snapshot input must be a file or directory');
  const entries = {};
  let count = 0;
  const walk = async (directory, prefix) => {
    const names = (await fs.readdir(directory)).sort();
    for (const name of names) {
      count += 1;
      if (count > MAX_DIRECTORY_ENTRIES) sdkError('snapshot directory exceeds 500 entries');
      const child = join(directory, name);
      const childRel = prefix ? `${prefix}/${name}` : name;
      insideRoot(root, child);
      const childInfo = await fs.lstat(child);
      if (childInfo.isSymbolicLink()) sdkError('snapshot inputs must not be symbolic links');
      if (childInfo.isDirectory()) await walk(child, childRel);
      else if (childInfo.isFile()) {
        const { content, size } = await readRegular(child, fs);
        entries[childRel] = { sha256: sha256Hex(content), size };
      }
    }
  };
  await walk(full, '');
  return { kind: 'directory', entries, sha256: sha256Hex(stableStringify(entries)), entryCount: count };
}

async function defaultRunner(command, args) {
  try {
    const result = await execFileAsync(command, args, { timeout: 10_000, maxBuffer: MAX_FILE_BYTES, windowsHide: true });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    return { code: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout ?? '', stderr: error.stderr ?? error.message };
  }
}

function resolveRoot(source, deps) {
  const root = source.root ?? deps.env?.[source.root_env] ?? process.env[source.root_env];
  if (typeof root !== 'string' || !isAbsolute(root)) sdkError('Herdr SDK root is not configured as an explicit absolute path');
  return resolve(root);
}

function parseVersion(text) {
  const match = String(text ?? '').match(/\b\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?\b/);
  return match ? match[0] : null;
}

async function runProbe(runner, command, args) {
  const result = await runner(command, args);
  if (!result || result.code !== 0) sdkError(`${command} ${args.join(' ')} probe failed`);
  return String(result.stdout ?? '');
}

export async function captureHerdrSnapshot(source, deps = {}) {
  if (!source || source.type !== 'local_sdk_diff' || !Array.isArray(source.files)) sdkError('invalid local_sdk_diff source');
  const root = resolveRoot(source, deps);
  const fs = { lstat, readFile, readdir, ...(deps.fs ?? {}) };
  const runner = deps.runner ?? defaultRunner;
  const files = {};
  let declarationText = '';
  for (const relPath of source.files) {
    const snapshot = await snapshotOne(root, relPath, fs);
    if (relPath === 'herdr.d.ts') {
      if (snapshot.kind !== 'file') sdkError('herdr.d.ts must be a regular file');
      declarationText = snapshot.content;
    }
    const { content, ...stored } = snapshot;
    files[relPath] = stored;
  }
  const versionText = await runProbe(runner, source.cli.command, source.cli.version_args);
  const helpText = await runProbe(runner, source.cli.command, source.cli.help_args);
  const snapshot = {
    schema: 'herdr-local-sdk-snapshot.v1',
    files,
    apiSymbols: extractApiSymbols(declarationText),
    cli: {
      version: parseVersion(versionText),
      versionSha256: sha256Hex(versionText),
      helpSha256: sha256Hex(helpText),
      surface: extractCliSurface(helpText),
    },
  };
  return Object.freeze({ ...snapshot, snapshotSha256: sha256Hex(stableStringify(snapshot)) });
}

function diffSurface(before = {}, after = {}) {
  const added = [];
  const changed = [];
  const removed = [];
  for (const [name, value] of Object.entries(after)) {
    if (!(name in before)) added.push({ name, after: value });
    else if (before[name] !== value) changed.push({ name, before: before[name], after: value });
  }
  for (const name of Object.keys(before)) {
    if (!(name in after)) removed.push({ name, before: before[name] });
  }
  return { added, changed, removed };
}

export function diffHerdrSnapshots(before, after) {
  if (!before || !after) sdkError('both snapshots are required for a diff');
  const fileNames = new Set([...Object.keys(before.files ?? {}), ...Object.keys(after.files ?? {})]);
  const files = { added: [], changed: [], removed: [] };
  for (const name of [...fileNames].sort()) {
    const oldFile = before.files?.[name];
    const newFile = after.files?.[name];
    if (!oldFile) files.added.push(name);
    else if (!newFile) files.removed.push(name);
    else if (oldFile.sha256 !== newFile.sha256 || oldFile.kind !== newFile.kind) files.changed.push(name);
  }
  const versionBefore = before.cli?.version ?? null;
  const versionAfter = after.cli?.version ?? null;
  const cliTextChanged = before.cli?.versionSha256 !== after.cli?.versionSha256 ||
    before.cli?.helpSha256 !== after.cli?.helpSha256;
  const diff = {
    snapshot: { before: before.snapshotSha256, after: after.snapshotSha256 },
    files,
    apiSymbols: diffSurface(before.apiSymbols ?? {}, after.apiSymbols ?? {}),
    cliSurface: diffSurface(before.cli?.surface ?? {}, after.cli?.surface ?? {}),
    cliText: cliTextChanged ? {
      versionSha256: { before: before.cli?.versionSha256 ?? null, after: after.cli?.versionSha256 ?? null },
      helpSha256: { before: before.cli?.helpSha256 ?? null, after: after.cli?.helpSha256 ?? null },
    } : null,
    version: versionBefore === versionAfter ? null : { before: versionBefore, after: versionAfter },
  };
  diff.hasDelta = Boolean(files.added.length || files.changed.length || files.removed.length ||
    diff.apiSymbols.added.length || diff.apiSymbols.changed.length || diff.apiSymbols.removed.length ||
    diff.cliSurface.added.length || diff.cliSurface.changed.length || diff.cliSurface.removed.length ||
    diff.version || cliTextChanged);
  return diff;
}

function capRows(rows, limit = 50) {
  return rows.slice(0, limit);
}

function rowCounts(groups) {
  return Object.fromEntries(Object.entries(groups).map(([key, rows]) => [key, rows.length]));
}

function boundedDiff(diff) {
  const groups = {
    files: diff.files,
    apiSymbols: diff.apiSymbols,
    cliSurface: diff.cliSurface,
  };
  return {
    snapshot: diff.snapshot,
    files: {
      added: capRows(diff.files.added), changed: capRows(diff.files.changed), removed: capRows(diff.files.removed),
    },
    apiSymbols: {
      added: capRows(diff.apiSymbols.added), changed: capRows(diff.apiSymbols.changed), removed: capRows(diff.apiSymbols.removed),
    },
    cliSurface: {
      added: capRows(diff.cliSurface.added), changed: capRows(diff.cliSurface.changed), removed: capRows(diff.cliSurface.removed),
    },
    totals: {
      files: rowCounts(groups.files),
      apiSymbols: rowCounts(groups.apiSymbols),
      cliSurface: rowCounts(groups.cliSurface),
    },
    truncated: Object.values(groups).some(group => Object.values(group).some(rows => rows.length > 50)),
    cliText: diff.cliText,
    version: diff.version,
  };
}

export function createHerdrDiffEvent(source, before, after, collectedAt = new Date().toISOString()) {
  if (!before || !after) return null;
  const diff = diffHerdrSnapshots(before, after);
  if (!diff.hasDelta) return null;
  const data = boundedDiff(diff);
  const releaseKey = `sdk-${after.snapshotSha256.slice(0, 16)}`;
  const title = 'Herdr local SDK surface changed';
  const counts = [
    `${diff.apiSymbols.added.length} added API`,
    `${diff.apiSymbols.changed.length} changed API`,
    `${diff.files.changed.length + diff.files.added.length + diff.files.removed.length} file`,
  ];
  const content = {
    schema: 'df-ecosystem-event.v1',
    trustBoundary: 'DATA_ONLY',
    executable: false,
    sourceId: source.id,
    sourceType: source.type,
    component: source.component,
    releaseKey,
    title,
    summary: safeText(`Herdr SDK delta: ${counts.join(', ')}.`, 240),
    data,
  };
  return Object.freeze({ ...content, contentSha256: sha256Hex(stableStringify(content)), collectedAt });
}
