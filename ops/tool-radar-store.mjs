// The updater and standalone CLI share a serialized, replayable journal.
// Each event compares successful observations, never a missing-probe tombstone.
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, realpath, rename, rm } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { compareVersions, fleetTools, minorAlert, minorLag, parseSemver, withQueueLock } from './tool-inventory.mjs';

const source = 'DF-TOOL-RADAR-01';
const kinds = ['commands', 'flags', 'methods', 'schemas', 'features', 'docs'];
const invalid = () => { throw Error('tool_radar_invalid_state'); };
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validTool = value => fleetTools.some(t => t.name === value);
const validVersion = value => value === null || typeof value === 'string' && value.length <= 64 &&
  value === value.trim() && parseSemver(value) !== null;

export function isoTime(value) {
  const iso = (value instanceof Date ? value : new Date(value)).toISOString();
  if (!(value instanceof Date) && value !== iso) invalid();
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(iso)) invalid();
  return iso;
}

function checkSnapshot(snapshot) {
  if (snapshot?.schema !== 'df.tool-snapshot.v1' || snapshot.language !== 'en' || !object(snapshot.tools)) invalid();
  isoTime(snapshot.observedAt);
  for (const [tool, item] of Object.entries(snapshot.tools)) {
    if (!validTool(tool) || item?.tool !== tool || !validVersion(item.installed) || !validVersion(item.latest) ||
        !object(item.probes) || !Array.isArray(item.unavailable) ||
        item.unavailable.some(key => !/^(?:version|runtime_version|latest|help(?: [a-z]+){0,2}|openrpc|schemas|docs|features)$/.test(key))) invalid();
    for (const [scope, parts] of Object.entries(item.probes)) {
      if (!/^(?:help(?: [a-z]+){0,2}|openrpc|schemas|docs|features)$/.test(scope) || !object(parts)) invalid();
      for (const [kind, entries] of Object.entries(parts)) {
        if (!kinds.includes(kind) || !object(entries)) invalid();
        for (const [key, value] of Object.entries(entries)) {
          if (!/^[A-Za-z0-9_.@/ -]{1,320}$/.test(key) || key.startsWith('/') || key.includes('..')) invalid();
          if (kind === 'features') {
            if (!object(value) || typeof value.enabled !== 'boolean' || Object.keys(value).length !== 2 ||
                !['stable', 'experimental', 'under development', 'beta', 'deprecated', 'removed'].includes(value.stage)) invalid();
          } else if (value !== null && (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value))) invalid();
        }
      }
    }
  }
}

function surfaces(probes, kind) {
  return Object.assign(Object.create(null), ...Object.keys(probes).sort().map(k => probes[k][kind]));
}

function observed(previous, row) {
  // Carry forward a failed sub-probe, unless root help itself confirms
  // removal of that command. Keep the failure visible in unavailable.
  const probes = { ...previous?.probes, ...row.probes };
  const root = row.probes.help?.commands;
  if (root) for (const key of Object.keys(probes)) {
    if (!key.startsWith('help ') || row.probes[key]) continue;
    const path = key.slice(5);
    if (Object.hasOwn(previous?.probes?.help?.commands ?? {}, path) && !Object.hasOwn(root, path)) delete probes[key];
  }
  return { ...row, installed: row.installed ?? previous?.installed ?? null,
    latest: row.latest ?? previous?.latest ?? null, probes };
}

export function diffTool(previous, current) {
  const { tool, installed, latest } = current;
  const added = {}, removed = {}, changed = {};
  if (previous) for (const kind of kinds) {
    const a = surfaces(previous.probes, kind), b = surfaces(current.probes, kind);
    const before = Object.keys(a).sort(), after = Object.keys(b).sort();
    const plus = after.filter(key => !Object.hasOwn(a, key));
    const minus = before.filter(key => !Object.hasOwn(b, key));
    const edits = before.filter(key => Object.hasOwn(b, key) && JSON.stringify(a[key]) !== JSON.stringify(b[key]))
      .map(id => ({ id, before: a[id], after: b[id] }));
    if (plus.length) added[kind] = plus;
    if (minus.length) removed[kind] = minus;
    if (edits.length) changed[kind] = edits;
  }
  const updated = previous?.installed != null && installed !== previous.installed;
  const available = compareVersions(latest, installed) &&
    (previous?.latest !== latest || previous?.installed !== installed);
  if (!updated && !available && ![added, removed, changed].some(x => Object.keys(x).length)) return null;
  return { tool, previous: previous?.installed ?? null, current: installed, latest, minorLag: minorLag(installed, latest),
    alert: minorAlert(tool, installed, latest)?.type ?? (available ? 'upgrade_available' : null),
    breaking: [removed, changed].some(x => Object.keys(x).some(key => key !== 'docs')),
    added, removed, changed };
}

function proposal(event) {
  const { tool, previous, current, latest, minorLag, breaking, alert, id, observedAt } = event;
  const affected = [];
  for (const field of ['removed', 'changed', 'added']) for (const [kind, entries] of Object.entries(event[field])) {
    affected.push(field + ' ' + kind + ' ' + entries.slice(0, 4).map(x => x.id ?? x).join(', '));
  }
  const title = tool + ' ' + (breaking ? 'compatibility review' : alert ? 'upgrade review' : 'capability change');
  const summary = [previous && previous !== current ? previous + ' → ' + current : current,
    alert && 'available ' + latest, minorLag && minorLag + ' minor versions behind', ...affected].filter(Boolean).join('. ');
  return { id: 'tool-' + id, source, kind: 'tool_capability', language: 'en', created_at: observedAt,
    title, summary: summary.slice(0, 640), priority: breaking ? 'high' : 'medium', status: 'proposed',
    action: breaking ? 'Review removed or changed interfaces and run the compatibility suite before rollout.'
      : 'Review the tool delta and qualify the change on an isolated canary.',
    tool, current, latest, alert, evidence: 'tool-deltas.jsonl#' + id };
}

// Preserve other producers and existing triage decisions, including dismissed
// items. Do not guess how to overwrite an unknown envelope.
export function mergeProposals(document, deltas) {
  const key = Array.isArray(document) ? null : ['items', 'proposals', 'actions'].find(k => Array.isArray(document?.[k]));
  if (key === undefined || key && ['items', 'proposals', 'actions'].some(k => k !== key && Array.isArray(document[k]))) invalid();
  const rows = key === null ? document : document[key];
  if (rows.some(x => !object(x))) invalid();
  const ids = new Set(rows.map(row => row.id));
  const result = [...rows];
  for (const delta of deltas) {
    const item = proposal(delta);
    if (!ids.has(item.id)) { ids.add(item.id); result.push(item); }
  }
  return key === null ? result : { ...document, [key]: result };
}

async function read(path, fallback, raw = false) {
  try {
    const st = await lstat(path);
    if (!st.isFile() || st.nlink !== 1 || st.size > 32 * 2 ** 20) invalid();
    const text = await readFile(path, 'utf8');
    return raw ? text : JSON.parse(text);
  } catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

async function atomic(path, value) {
  const tmp = path + '.' + randomUUID();
  const handle = await open(tmp, 'wx', 0o600);
  try {
    try { await handle.writeFile(JSON.stringify(value) + '\n'); await handle.sync(); }
    finally { await handle.close(); }
    await rename(tmp, path);
  } finally { await rm(tmp, { force: true }); }
}

export async function recordSnapshots(dir, snapshots, { dryRun = true } = {}) {
  if (!isAbsolute(dir) || !snapshots.length) invalid();
  snapshots.forEach(checkSnapshot);
  const state = join(dir, 'tool-snapshots.json');
  const log = join(dir, 'tool-deltas.jsonl');
  const proposals = join(dir, 'action-proposals.json');
  const run = async () => {
    if (!dryRun && await realpath(dir) !== resolve(dir)) invalid();
    const prior = await read(state, null);
    if (prior !== null) checkSnapshot(prior);
    const tools = { ...prior?.tools };
    const deltas = [];
    let cursor = prior?.cursor ?? null;
    for (const snapshot of snapshots) {
      for (const tool of Object.keys(snapshot.tools).sort()) {
        const current = observed(tools[tool], snapshot.tools[tool]);
        const delta = diffTool(tools[tool], current);
        tools[tool] = current;
        if (!delta) continue;
        const id = digest([cursor, delta]);
        deltas.push({ schema: 'df.tool-delta.v1', source, id, observedAt: snapshot.observedAt, language: 'en', ...delta });
        cursor = id;
      }
    }
    if (!dryRun) {
      if (deltas.length) {
        const old = await read(proposals, []);
        const next = mergeProposals(old, deltas);
        const history = await read(log, '', true);
        if (history && !history.endsWith('\n')) invalid();
        const seen = new Set(history.split('\n').filter(Boolean).map(row => JSON.parse(row).id));
        const pending = deltas.filter(row => !seen.has(row.id));
        if (pending.length) {
          const fd = await open(log, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
          try { await fd.writeFile(pending.map(row => JSON.stringify(row) + '\n').join('')); await fd.sync(); }
          finally { await fd.close(); }
        }
        await atomic(proposals, next);
      }
      await atomic(state, { ...snapshots.at(-1), cursor, tools });
    }
    return { deltas, proposals: deltas.map(proposal) };
  };
  return dryRun ? run() : withQueueLock(state, run, { canonical: true });
}
