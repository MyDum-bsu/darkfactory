#!/usr/bin/env node
// df-recall — owner recall over the local darkfactory knowledge base.
// Weighted Reciprocal Rank Fusion (k=60) across four read-only layers:
//   1. unified owner decision ledger (strongest weight)
//   2. memory topic notes (markdown)
//   3. project memory entries (pitfalls/invariants/…)
//   4. session archive FTS (weakest weight)
// Every layer is fail-open: an absent, unreadable or corrupt layer file yields
// an empty layer, never an error. No network is used and secret-shaped strings
// are redacted before anything is emitted.

import { constants } from 'node:fs';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openSessionArchive } from '../board_pipeline/session-archive.mjs';
import { readActiveUnifiedRows } from '../board_pipeline/unified-ledger.mjs';

const USAGE = 'usage: node ops/df-recall.mjs --query TEXT [--project REPO_ID] [--top 8] [--json]';
const ALLOWED_OPTIONS = new Set(['query', 'project', 'top', 'json']);
const BOOLEAN_OPTIONS = new Set(['json']);

const WORD = /[\p{L}\p{N}_]+/gu;
const MAX_QUERY_TOKENS = 32;
const MAX_TEXT_CHARS = 240;
const RRF_K = 60;
const DEFAULT_TOP = 8;
const MAX_TOP = 100;
const LAYER_ORDER = Object.freeze(['ledger', 'topics', 'memory', 'archive']);
const LAYER_WEIGHTS = Object.freeze({ ledger: 2.0, topics: 1.5, memory: 1.5, archive: 1.0 });
const PROJECT_ID = /^[a-z0-9_-]+$/i;

// High-confidence secret shapes only — recall output must never carry them.
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bAIza[0-9A-Za-z_-]{10,}\b/g,
  /\bghp_[A-Za-z0-9]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\bya29\.[0-9A-Za-z_-]{10,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[^]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
];

export function redactSecrets(text) {
  let out = String(text ?? '');
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '[redacted]');
  return out;
}

// Redaction happens before truncation so a secret can never survive in a tail.
function cleanText(text, maxLen = MAX_TEXT_CHARS) {
  const collapsed = redactSecrets(text).replace(/\s+/g, ' ').trim();
  return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 1)}…` : collapsed;
}

function tokenize(text) {
  const tokens = [];
  const seen = new Set();
  for (const match of String(text ?? '').toLowerCase().matchAll(WORD)) {
    if (seen.has(match[0])) continue;
    seen.add(match[0]);
    tokens.push(match[0]);
    if (tokens.length >= MAX_QUERY_TOKENS) break;
  }
  return tokens;
}

function tokenOverlap(tokens, text) {
  const words = new Set(String(text ?? '').toLowerCase().match(WORD) ?? []);
  let score = 0;
  for (const token of tokens) if (words.has(token)) score += 1;
  return score;
}

const cmpAsc = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const cmpDescNullable = (a, b) => cmpAsc(b ?? '', a ?? '');

function usageError(message) {
  return new Error(`df_recall_usage: ${message}`);
}

function parseCommandArgs(args) {
  const values = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const body = token.slice(2);
    if (!body) throw usageError('empty option');
    const equals = body.indexOf('=');
    const key = equals === -1 ? body : body.slice(0, equals);
    const inlineValue = equals === -1 ? undefined : body.slice(equals + 1);
    if (!ALLOWED_OPTIONS.has(key)) throw usageError(`unknown option --${key}`);
    if (Object.hasOwn(values, key)) throw usageError(`duplicate option --${key}`);
    if (BOOLEAN_OPTIONS.has(key)) {
      if (inlineValue !== undefined) throw usageError(`option --${key} does not take a value`);
      values[key] = true;
      continue;
    }
    let value = inlineValue;
    if (value === undefined) {
      i += 1;
      value = args[i];
      if (value === undefined || value.startsWith('--')) {
        throw usageError(`option --${key} requires a value`);
      }
    }
    if (value.trim() === '') throw usageError(`option --${key} requires a non-empty value`);
    values[key] = value;
  }
  if (positional.length) throw usageError(`positional arguments are not accepted: ${positional.join(' ')}`);
  return values;
}

// Layer 1: unified owner decision ledger. Newer corrections win ties among
// equal token overlap — the freshest owner guidance is the operative one.
async function ledgerLayer({ path, tokens, project, poolSize }) {
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) return { status: 'absent', hits: [] };
  let rows;
  try {
    rows = readActiveUnifiedRows(path);
  } catch {
    return { status: 'error', hits: [] };
  }
  const relevant = project === undefined
    ? rows
    : rows.filter(row => row.scope === 'global' || row.scope === `project:${project}`);
  const scored = [];
  for (const row of relevant) {
    const score = tokenOverlap(tokens, `${row.topic} ${row.decision} ${row.rationale} ${row.applicability}`);
    if (score > 0) scored.push({ row, score });
  }
  scored.sort((a, b) => b.score - a.score ||
    cmpDescNullable(a.row.created_at, b.row.created_at) ||
    cmpAsc(a.row.id, b.row.id));
  const hits = scored.slice(0, poolSize).map(({ row }) => ({
    layer: 'ledger',
    id: row.id,
    at: row.created_at ?? null,
    project: row.scope.startsWith('project:') ? row.scope.slice('project:'.length) : null,
    text: `${row.topic}: ${row.decision}`,
  }));
  return { status: 'ok', hits };
}

// Stream notes of any size. Keep only the bounded best hits and the current
// entry's token set/snippet until its trailing supersession marker is known.
const topicOrder = (a, b) => b.score - a.score || cmpAsc(a.id, b.id);
async function scoreTopic(file, name, tokens, poolSize) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) return [];
    const best = [];
    let id = name, snippet = '', lineScore = 0, retired = false;
    const matched = new Set();
    const finish = () => {
      if (retired || !matched.size) return;
      best.push({ id, text: snippet, score: matched.size, at: info.mtime.toISOString() });
      best.sort(topicOrder);
      if (best.length > poolSize) best.pop();
    };
    for await (const line of handle.readLines()) {
      const header = /^## (mem-[0-9a-f]{12})$/.exec(line);
      if (header) {
        if (id !== name) finish(); // A structured file's preamble is not an entry.
        id = `${name}#${header[1]}`;
        matched.clear();
        lineScore = 0;
        retired = false;
      } else if (/^- superseded_by:/.test(line)) {
        retired = true;
      } else if (!retired) {
        const words = new Set(line.toLowerCase().match(WORD));
        const overlap = tokens.filter(token => words.has(token));
        for (const token of overlap) matched.add(token);
        if (overlap.length > lineScore) {
          lineScore = overlap.length;
          snippet = cleanText(line);
        }
      }
    }
    finish(); // Also handles legacy notes without any entry headers.
    return best;
  } finally { await handle.close(); }
}

// Layer 2: owner memory topic notes, one markdown file per topic.
async function topicsLayer({ dir, tokens, poolSize }) {
  const entries = await readdir(dir).catch(() => null);
  if (entries === null) return { status: 'absent', hits: [] };
  const scored = [];
  let status = 'ok';
  for (const name of entries.filter(entry => entry.endsWith('.md')).sort()) {
    const file = join(dir, name);
    try { scored.push(...await scoreTopic(file, name, tokens, poolSize)); }
    catch { status = 'error'; }
  }
  scored.sort(topicOrder);
  const hits = scored.slice(0, poolSize).map(({ id, text, at }) => ({ layer: 'topics', id, text, at, project: null }));
  return { status, hits };
}

// Layer 3: project memory entries flattened across all sections. A document
// pinned to a different project contributes nothing under a project filter.
async function memoryLayer({ path, tokens, project, poolSize }) {
  const raw = await readFile(path, 'utf8').catch(() => null);
  if (raw === null) return { status: 'absent', hits: [] };
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    return { status: 'error', hits: [] };
  }
  if (project !== undefined && typeof doc?.project_id === 'string' && doc.project_id !== project) {
    return { status: 'ok', hits: [] };
  }
  const entries = [];
  const push = entry => {
    if (entry !== null && typeof entry === 'object' && !Array.isArray(entry) && !entry.superseded_by && typeof entry.text === 'string') {
      entries.push(entry);
    }
  };
  if (Array.isArray(doc)) doc.forEach(push);
  else if (doc?.sections !== null && typeof doc?.sections === 'object') {
    for (const value of Object.values(doc.sections)) {
      if (Array.isArray(value)) value.forEach(push);
    }
  }
  const scored = [];
  entries.forEach((entry, index) => {
    const score = tokenOverlap(tokens, entry.text);
    if (score > 0) scored.push({ entry, index, score });
  });
  const idOf = ({ entry, index }) => typeof entry.id === 'string' && entry.id ? entry.id : `memory-${index}`;
  scored.sort((a, b) => b.score - a.score ||
    cmpDescNullable(a.entry.timestamp, b.entry.timestamp) ||
    cmpAsc(idOf(a), idOf(b)));
  const hits = scored.slice(0, poolSize).map(scoredEntry => ({
    layer: 'memory',
    id: idOf(scoredEntry),
    at: typeof scoredEntry.entry.timestamp === 'string' ? scoredEntry.entry.timestamp : null,
    project: typeof doc?.project_id === 'string' ? doc.project_id : null,
    text: scoredEntry.entry.text,
  }));
  return { status: 'ok', hits };
}

// Layer 4: session archive full-text search on a strictly read-only archive.
// 'auto' degrades to pure FTS without an embedder — recall never uses network.
async function archiveLayer({ path, query, project, poolSize, embedder }) {
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) return { status: 'absent', hits: [] };
  let hits;
  try {
    const archive = openSessionArchive(path, { readOnly: true, embedder: embedder ?? null });
    try {
      const input = { query, limit: poolSize, mode: 'auto' };
      if (project !== undefined) input.project = project;
      const rows = await archive.search(input);
      hits = rows.map(row => ({
        layer: 'archive',
        id: `${row.sessionId}#${row.seq}`,
        at: row.createdAt ?? null,
        project: row.project ?? null,
        text: row.snippet,
      }));
    } finally {
      archive.close();
    }
  } catch {
    return { status: 'error', hits: [] };
  }
  return { status: 'ok', hits };
}

// Weighted RRF: score = Σ weight/(k + rankInLayer) per layer. Ties resolve by
// best in-layer rank, then fixed layer order, then id — fully deterministic.
function fuseHits(layerHits, top) {
  const fused = [];
  for (const layer of LAYER_ORDER) {
    for (const [index, hit] of (layerHits[layer] ?? []).entries()) {
      const rankInLayer = index + 1;
      fused.push({ hit, score: LAYER_WEIGHTS[layer] / (RRF_K + rankInLayer), bestRank: rankInLayer });
    }
  }
  fused.sort((a, b) => b.score - a.score ||
    a.bestRank - b.bestRank ||
    LAYER_ORDER.indexOf(a.hit.layer) - LAYER_ORDER.indexOf(b.hit.layer) ||
    cmpAsc(a.hit.id, b.hit.id));
  return fused.slice(0, top).map((entry, index) => ({
    rank: index + 1,
    layer: entry.hit.layer,
    score: Math.round(entry.score * 1e9) / 1e9,
    project: entry.hit.project,
    id: entry.hit.id,
    at: entry.hit.at,
    text: cleanText(entry.hit.text),
  }));
}

function resolvePaths(paths, env) {
  const stateDir = paths.stateDir ?? env?.DF_RECALL_STATE_DIR ?? join(homedir(), '.local/state/darkfactory');
  return {
    ledgerPath: paths.ledgerPath ?? join(stateDir, 'unified-ledger.db'),
    topicsDir: paths.topicsDir ?? join(stateDir, 'memory', 'topics'),
    memoryPath: paths.memoryPath ?? join(stateDir, 'project-memory.json'),
    archivePath: paths.archivePath ?? join(stateDir, 'session-archive.db'),
  };
}

async function recallInner({ query, project, top = DEFAULT_TOP, paths = {}, embedder = null, env = process.env } = {}) {
  if (!Number.isSafeInteger(top) || top < 1 || top > MAX_TOP) throw new Error('df_recall_top_invalid');
  const tokens = tokenize(query);
  const resolved = resolvePaths(paths, env);
  if (tokens.length === 0) {
    const skipped = { status: 'skipped', hits: 0 };
    return { hits: [], layers: Object.fromEntries(LAYER_ORDER.map(layer => [layer, { ...skipped }])) };
  }
  const poolSize = Math.max(top * 4, 16);
  const [ledger, topics, memory, archive] = await Promise.all([
    ledgerLayer({ path: resolved.ledgerPath, tokens, project, poolSize }),
    topicsLayer({ dir: resolved.topicsDir, tokens, poolSize }),
    memoryLayer({ path: resolved.memoryPath, tokens, project, poolSize }),
    archiveLayer({ path: resolved.archivePath, query, project, poolSize, embedder }),
  ]);
  const layerResults = { ledger, topics, memory, archive };
  const layerHits = Object.fromEntries(LAYER_ORDER.map(layer => [layer, layerResults[layer].hits]));
  const hits = fuseHits(layerHits, top);
  const layers = Object.fromEntries(LAYER_ORDER.map(layer =>
    [layer, { status: layerResults[layer].status, hits: layerResults[layer].hits.length }]));
  return { hits, layers };
}

export async function recall({ query, project, top = DEFAULT_TOP, paths = {}, embedder = null, env = process.env } = {}) {
  if (typeof query !== 'string') throw new Error('df_recall_query_invalid');
  const tokens = tokenize(query);
  if (tokens.length === 0) return [];
  return (await recallInner({ query, project, top, paths, embedder, env })).hits;
}

function validateInputs(values) {
  if (values.query === undefined) throw usageError('missing --query');
  const input = { query: values.query, top: DEFAULT_TOP };
  if (values.project !== undefined) {
    if (!PROJECT_ID.test(values.project)) throw usageError('--project must be a repo id');
    input.project = values.project;
  }
  if (values.top !== undefined) {
    if (!/^\d+$/.test(values.top)) throw usageError('--top must be a positive integer');
    const top = Number(values.top);
    if (!Number.isSafeInteger(top) || top < 1 || top > MAX_TOP) throw usageError(`--top must be between 1 and ${MAX_TOP}`);
    input.top = top;
  }
  return input;
}

function oneLine(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
}

function humanOutput(hits) {
  if (!hits.length) return 'no matches\n';
  return `${hits.map(hit => [
    hit.rank,
    hit.layer,
    hit.project ?? '-',
    hit.id,
    oneLine(hit.text),
  ].join('\t')).join('\n')}\n`;
}

export async function runRecallCli(argv, { env = process.env, stdout, stderr } = {}) {
  const writeOut = typeof stdout === 'function' ? stdout : text => process.stdout.write(text);
  const writeErr = typeof stderr === 'function' ? stderr : text => process.stderr.write(text);
  try {
    if (!Array.isArray(argv) || argv.some(value => typeof value !== 'string')) {
      throw usageError('argv must be an array of strings');
    }
    if (argv[0] === 'help' || argv[0] === '--help' || argv[0] === '-h') {
      writeOut(`${USAGE}\n`);
      return 0;
    }
    const values = parseCommandArgs(argv);
    const input = validateInputs(values);
    const { hits, layers } = await recallInner({ ...input, env });
    writeOut(values.json
      ? `${JSON.stringify({ query: input.query, project: input.project ?? null, top: input.top, hits, layers }, null, 2)}\n`
      : humanOutput(hits));
    return 0;
  } catch (error) {
    writeErr(`df-recall: ${error.message}\n`);
    return 2;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await runRecallCli(process.argv.slice(2));
}
