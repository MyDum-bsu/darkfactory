// Optional, read-only navigation for authenticated Git patch packets.
// Neither risk classification nor proof selection consumes these hints.
import { isUtf8 } from 'node:buffer';
import { lstat, opendir, readFile, realpath } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { resolveLocalImports } from './blast-radius.mjs';
import { inspectEditedJs } from './crap-gate.mjs';

const FOCUS_LIMIT = 4096;
const PATCH_LIMIT = 96 * 1024;

// Only parse canonical, unquoted target paths in Git's own file headers.
// Unsupported path spellings still appear byte-for-byte in the patch.
function changedWindows(patch) {
  const byFile = new Map();
  let header = false, hunks;
  for (const line of patch.toString('utf8').split('\n')) {
    if (line.startsWith('diff --git ')) { header = true; hunks = null; continue; }
    if (header && line.startsWith('+++ ')) {
      header = false;
      const path = /^\+\+\+ b\/([\w./-]+\.(?:[cm]?[jt]s|py))\t?$/.exec(line)?.[1];
      if (!path || path.split('/').some(s => !s || s === '.' || s === '..')) continue;
      hunks = [];
      byFile.set(path, hunks);
    }
    if (!hunks) continue;
    const range = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (range) hunks.push([Number(range[1]), Number(range[2] ?? 1)]);
  }
  return byFile;
}

// Python indentation is a navigation hint only. No import, eval or execution.
function pythonWindows(lines, hunks) {
  const defs = [];
  for (let i = 0; i < lines.length; i++) {
    const match = /^(\s*)(?:async\s+)?def\s+(\w+)\s*\(/.exec(lines[i]);
    if (match) defs.push({ start: i + 1, indent: match[1].length, name: match[2] });
  }
  return hunks.flatMap(([start, count]) => {
    const fn = defs.findLast(d => d.start <= start + count - 1);
    if (!fn) return [];
    let end = fn.start;
    while (end < lines.length && (!lines[end].trim() || lines[end].search(/\S/) > fn.indent)) end++;
    return end >= start ? [{ ...fn, end }] : [];
  });
}

export async function focusIndex(source, patch) {
  if (patch.length > PATCH_LIMIT || patch.includes(0)) return '';
  const rows = [];
  let bytes = 0, seed;
  const changed = changedWindows(patch);
  for (const [path, hunks] of [...changed].slice(0, 8)) {
    if (!hunks.length || hunks.length > 64) continue;
    const file = join(source, path);
    // A synthetic path in a malicious patch cannot follow a symlink outside.
    if (await realpath(file).catch(() => null) !== file) continue;
    const st = await lstat(file);
    if (!st.isFile() || st.size > 256 * 1024) continue;
    const content = await readFile(file, 'utf8');
    const lines = content.split(/\r?\n/);
    let functions;
    try {
      functions = path.endsWith('.py') ? pythonWindows(lines, hunks)
        : inspectEditedJs({ path, source: content, hunks }).functions;
    } catch (err) {
      if (err?.message !== 'gate_source_unparseable' && err?.message !== 'gate_hunk_invalid') throw err;
      continue;
    }
    if (!seed && functions[0]?.name && !/(?:^|\/)(?:test_|tests\/)|\.(?:test|spec)\./.test(path)) {
      seed = { path, content, name: functions[0].name };
    }
    const printed = new Set();
    for (const { name, start, end } of functions.slice(0, 32)) {
      if (printed.has(start)) continue;
      const window = [`${path}:${start}-${end} ${JSON.stringify(name).slice(0, 96)}`];
      for (let n = start; n <= end && window.length < 14; n++) {
        if (printed.has(n) || hunks.some(([s, len]) => s <= n && n < s + len)) continue;
        if (lines[n - 1]?.trim() && lines[n - 1].length <= 256) window.push(`${n} ${lines[n - 1]}`);
        printed.add(n);
      }
      printed.add(start);
      const row = window.join('\n');
      if (bytes + Buffer.byteLength(row) + 1 > FOCUS_LIMIT) break;
      bytes += Buffer.byteLength(row) + 1;
      rows.push(row);
    }
  }
  if (seed && bytes < FOCUS_LIMIT) {
    const nearby = await adjacentEvidence(source, seed, changed).catch(() => []);
    for (const row of nearby) {
      const size = Buffer.byteLength(row) + 1;
      if (bytes + size <= FOCUS_LIMIT) { rows.push(row); bytes += size; }
    }
  }
  return rows.join('\n');
}

// Include a small imported contract and one enclosing call site. Bound I/O
// independently of the number of files in the repository. Full source stays
// accessible to the reviewer even when a directory or parser is unsupported.
async function adjacentEvidence(root, { path, name, content }, changed) {
  const dir = posix.dirname(path);
  const files = new Set();
  let scanned = 0;
  for await (const entry of await opendir(join(root, dir))) {
    if (++scanned > 256) return [];
    if (entry.isFile() && /^[\w-][\w.-]*\.(?:[cm]?[jt]s|py)$/.test(entry.name)) {
      files.add(posix.join(dir, entry.name));
    }
  }
  const read = async (target, limit) => {
    const file = join(root, target);
    if (await realpath(file) !== file) return '';
    const st = await lstat(file);
    if (!st.isFile() || st.size > limit) return '';
    const bytes = await readFile(file);
    return bytes.includes(0) ? '' : new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  };
  const rows = [];
  const inputs = resolveLocalImports(content, path, files);
  for (const target of inputs.slice(0, 4)) {
    if (changed.has(target)) continue;
    const text = await read(target, 1024);
    if (text) { rows.push(`Import ${target}\n${text}`); break; }
  }
  for (const caller of [...files].sort().slice(0, 16)) {
    if (changed.has(caller) || inputs.includes(caller)) continue;
    const text = await read(caller, 32 * 1024);
    if (!text || !resolveLocalImports(text, caller, files).includes(path)) continue;
    const lines = text.split(/\r?\n/);
    const call = lines.findIndex(line => line.includes(name + '('));
    if (call < 0) continue;
    const hunks = [[call + 1, 1]];
    const [fn] = caller.endsWith('.py') ? pythonWindows(lines, hunks)
      : inspectEditedJs({ path: caller, source: text, hunks }).functions;
    if (fn && fn.end - fn.start < 32) {
      rows.push(`Caller ${caller}:${fn.start}-${fn.end}\n` + lines.slice(fn.start - 1, fn.end).join('\n'));
    }
    break;
  }
  return rows;
}

// The navigation index has a smaller limit than the evidence itself.
// Keep each receipt below the readers' line and byte ceilings.
const MAX_PARTS = 32;
const PART_BYTES = 16 * 1024;
export function reviewPages(packet) {
  if (packet.length > MAX_PARTS * PART_BYTES || packet.includes(0) || !isUtf8(packet)) return [];
  const pages = [];
  let start = 1, bytes = 0, n = 0;
  for (const line of packet.toString('utf8').match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const size = Buffer.byteLength(line);
    if (size > PART_BYTES) return [];
    if (bytes + size > PART_BYTES || n + 1 - start >= 300) {
      pages.push([start, n]);
      if (pages.length >= MAX_PARTS) return [];
      start = n + 1;
      bytes = 0;
    }
    bytes += size;
    n++;
  }
  if (n) pages.push([start, n]);
  return pages;
}
