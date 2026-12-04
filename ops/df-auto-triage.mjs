// A local transactional outbox, not a Board capability. --cursor commits fix
// inputs and their dedup keys together; stdout is only a view of new entries.
// Consumers must check the current blocked task/epoch before acting on a retry.
import { createHash, randomUUID } from 'node:crypto';
import { constants as F } from 'node:fs';
import { open, realpath, rename, stat, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { classifyObservation, sanitizedFailureShape } from './df-sentinel.mjs';

const fail = code => { throw new Error(code); };
const digest = (...data) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const count = v => Number.isSafeInteger(v) && v >= 0;
const taskId = v => typeof v === 'string' && /^\d{1,20}$/.test(v);
const attemptId = v => typeof v === 'string' && /^[\w:-]{1,128}$/.test(v);
const epochId = v => Number.isSafeInteger(v) && v >= 1;
const fixes = new Map([
  ['factory_bug', ['board_pipeline/controller.mjs']],
  ['review_harness_bug', ['board_pipeline/agy-stream.cjs', 'board_pipeline/review-runner.mjs']],
  ['worker_runtime_bug', ['board_pipeline/worker-selector.mjs', 'board_pipeline/worker-runtime.mjs']],
]);
const publicCodes = new Set(['agy_stream_corrupt', 'agy_init_unattested', 'agy_timeout', 'agy_idle_timeout',
  'agy_provider_error', 'agy_process_failed', 'review_tool_use_forbidden', 'review_panel_incomplete',
  'worker_launch_outcome_unknown', 'worker_working_timeout', 'acp_devin', 'herdr_space_not_found',
  'hc_timeout', 'ENOENT', 'ETIMEDOUT', 'controller_exception', 'tick_error',
  'provider_transient', 'provider_quota_exhausted', 'provider_auth_or_billing']);
function publicCode(code, fallback) {
  if (publicCodes.has(code)) return code;
  if (typeof code === 'string' && code.startsWith('review_error:') && publicCodes.has(code.slice(13))) return code;
  return fallback;
}

export function buildSanitizedDiagnosticBundle(incident) {
  const category = incident?.class;
  if (!fixes.has(category)) fail('triage_invalid_bug_class');
  // DATA_ONLY: project finite schema vocabulary; never quote message, stack,
  // evidence paths, arbitrary enum-like strings, or a supplied summary/route.
  const code = publicCode(incident.code, category);
  const diagnosticSummary = { fence: 'DATA_ONLY', code, ...sanitizedFailureShape(incident.diagnostic, incident.detail) };
  return { code, category, channel: 'darkfactory/friction', occurrences: count(incident.occurrences) ? incident.occurrences : 1,
    distinctAttempts: count(incident.distinctAttempts) ? incident.distinctAttempts : 0, diagnosticSummary,
    suggestedFiles: [...fixes.get(category)] };
}

const ownerGates = new Set(['needs_input', 'red_stop', 'escalate_owner', 'arbiter_escalated_to_owner']);
const transient = new Map([
  ...['infra_preemption', 'spot_preemption', 'lease_lost', 'worker_turn_finished_without_handoff',
    'worker_turn_finished_without_new_handoff'].map(k => [k, 'infra_preemption']),
  ...['board_transient', 'board_timeout', 'board_fetch_failed'].map(k => [k, 'board_transient']),
  ...['provider_outage', 'rate_limit', 'rate_limited', 'quota_exhausted', 'provider_timeout',
    'provider_transient', 'provider_quota_exhausted'].map(k => [k, 'provider_outage']),
]);
const typedProviderCodes = new Set(['provider_transient', 'provider_quota_exhausted', 'provider_auth_or_billing']);
function providerBaseCode(code) {
  if (typeof code !== 'string' || !code.startsWith('review_error:')) return code;
  const base = code.slice('review_error:'.length);
  return typedProviderCodes.has(base) ? base : code;
}
function transientClass(code) {
  return transient.get(code) ?? transient.get(providerBaseCode(code)) ??
    (typeof code === 'string' && /^board_http_(408|429|5\d\d)$/.test(code) ? 'board_transient' : undefined);
}
const emptyState = () => ({ version: 1, outbox: [], tracked: {} });

const providerCategory = code => transientClass(providerBaseCode(code));
const effectiveCategory = (code, category) => providerCategory(code) ?? category;

function holdEvidence(id, task, refs) {
  const { epoch, blocked } = task;
  let code = blocked?.reason ?? task.reason;
  let attempt = task.attempt_id ?? blocked?.attempt_id;
  let gate = ownerGates.has(code) ? code : null;
  if (['red_stop', 'escalate_owner'].includes(blocked?.kind)) gate = blocked.kind;
  if (blocked?.kind === 'needs_input' && (!code || blocked.question_id || task.question || isQuestion(code, id, epoch))) gate ??= 'needs_input';
  let category;
  const classify = () => {
    const typed = typeof code === 'string' && /^[\w:.-]+$/.test(code) ? code : '';
    if (providerBaseCode(typed) === 'provider_auth_or_billing') gate ??= 'owner_auth_billing_gate';
    category = providerCategory(typed) ?? transientClass(typed) ?? classifyObservation({ code: typed });
  };
  classify();
  const matching = new Map(refs.filter(r => attempt == null || r.attempt === attempt).map(r => [JSON.stringify(r), r]));
  let conflict = matching.size > 1;
  if (matching.size === 1) {
    const [ref] = matching.values();
    // Only the native redacted pause delegates cause resolution to a matching
    // closed receipt. A conflicting receipt can veto, but not authorize, retry.
    if (code === `Factory paused at epoch ${epoch}; operator review.`) {
      code = ref.code;
      category = ref.category;
      if (ownerGates.has(code)) gate ??= code;
      classify();
    }
    if (code === ref.code) attempt ??= ref.attempt;
    conflict = code !== ref.code || effectiveCategory(code, category) !== effectiveCategory(ref.code, ref.category);
  }
  return { code, category, attempt, gate, conflict };
}

function route({ incidents, boardTasks, nowMs }, state) {
  if (!Array.isArray(incidents) || !Array.isArray(boardTasks) || !count(nowMs) || !count(nowMs + 120_000)) fail('triage_invalid_input');
  const actions = [];
  const sent = new Set(state.outbox.map(a => a.fingerprint));
  function enqueue(a) {
    if (sent.has(a.fingerprint)) return;
    sent.add(a.fingerprint);
    actions.push(a);
  }
  // Choose one representative sentinel group per fix. Counts belong to that
  // group; distinct attempts from overlapping log sources must not be summed.
  const bugs = new Map();
  const scoped = new Map();
  function friction(i, fallback = false) {
    const bundle = buildSanitizedDiagnosticBundle(i);
    const fp = digest('file_friction', bundle.category, bundle.code);
    const prev = bugs.get(fp);
    if (fallback && prev) return;
    if (!prev || bundle.occurrences > prev.occurrences || (bundle.occurrences === prev.occurrences &&
      cmp(JSON.stringify(bundle), JSON.stringify(prev)) > 0)) bugs.set(fp, bundle);
  }
  for (const i of incidents) {
    if (!record(i)) fail('triage_invalid_incident');
    if (fixes.has(i.class)) friction(i);
    for (const ref of i.blockedAttempts ?? []) {
      if (!taskId(ref?.task_id) || !epochId(ref.epoch) || !attemptId(ref.attempt_id)) continue;
      const key = `${ref.task_id}:${ref.epoch}`;
      if (!scoped.has(key)) scoped.set(key, []);
      scoped.get(key).push({ attempt: ref.attempt_id, code: i.code, category: i.class });
    }
  }
  const seenTasks = new Set();
  for (const row of boardTasks) {
    const root = row?.message ?? row;
    const task = root?.task ?? root;
    const id = root?.id ?? task?.task_id;
    if (!taskId(id)) continue;
    if (seenTasks.has(id)) fail('triage_duplicate_task');
    seenTasks.add(id);
    const { epoch } = task;
    if (task.state !== 'blocked' || !epochId(epoch)) continue;
    const { code, category, attempt, gate, conflict } = holdEvidence(id, task, scoped.get(`${id}:${epoch}`) ?? []);
    const block = attemptId(attempt) ? digest(id, attempt) : null;
    const history = block ? (state.tracked[id] ??= []) : state.tracked[id];
    if (block && history.length < 3 && !history.includes(block)) history.push(block);
    if (gate || history?.length >= 3) {
      enqueue({ type: 'escalate_owner', channel: '#Needs-You', task_id: id, epoch,
        reason: gate ?? 'repeated_blocked_attempts', fingerprint: gate ? digest('owner', id, epoch) : digest('repeated', id) });
      continue;
    }
    // Once a decision was requested, never issue a retry for the same hold.
    if (sent.has(digest('owner', id, epoch))) continue;
    if (fixes.has(category)) friction({ code, class: category, distinctAttempts: block ? 1 : 0 }, true);
    else if (transientClass(code) && transientClass(code) === category) {
      if (conflict || (attempt != null && !block)) continue;
      const prior = state.outbox.filter(a => a.type === 'auto_unblock' && a.task_id === id && a.epoch === epoch);
      if (prior.length >= 2 || prior.some(a => a.notBeforeMs > nowMs)) continue;
      enqueue({ type: 'auto_unblock', task_id: id, epoch, category, fingerprint: digest('unblock', id, epoch, block),
        notBeforeMs: nowMs + 60_000 * 2 ** prior.length });
    }
  }
  for (const [fingerprint, bundle] of bugs) enqueue({ type: 'file_friction', channel: bundle.channel, fingerprint, bundle });
  actions.sort((a, b) => cmp(a.fingerprint, b.fingerprint));
  state.outbox.push(...actions);
  return actions;
}

function isQuestion(reason, id, epoch) {
  if (typeof reason !== 'string' || !reason.startsWith('{')) return false;
  try {
    const q = JSON.parse(reason);
    return q?.schema === 'darkfactory.question.v1' && q.task_id === id && q.epoch === epoch && typeof q.question_id === 'string';
  } catch { return false; }
}

export function planTriageActions({ incidents, boardTasks, nowMs = 0 }) {
  return route({ incidents, boardTasks, nowMs }, emptyState());
}

const readFlags = F.O_RDONLY | F.O_NOFOLLOW | F.O_NONBLOCK;
const createFlags = F.O_WRONLY | F.O_CREAT | F.O_EXCL | F.O_NOFOLLOW;
async function readRegular(path, privateOnly = false) {
  const h = await open(path, readFlags);
  try {
    const s = await h.stat();
    if (!s.isFile() || (privateOnly && ((s.mode & 0o777) !== 0o600 || s.uid !== process.getuid() || s.nlink !== 1))) fail('triage_unsafe_file');
    return await h.readFile('utf8');
  } finally { await h.close(); }
}
async function loadState(path) {
  let text;
  try { text = await readRegular(path, true); } catch (e) { if (e.code === 'ENOENT') return emptyState(); throw e; }
  const { state, checksum } = JSON.parse(text);
  if (state?.version !== 1 || !Array.isArray(state.outbox) || !record(state.tracked) || checksum !== digest(state)) fail('triage_cursor_invalid');
  return state;
}
async function saveState(path, state) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  const h = await open(tmp, createFlags, 0o600);
  try {
    try { await h.writeFile(JSON.stringify({ state, checksum: digest(state) }) + '\n'); await h.sync(); } finally { await h.close(); }
    await rename(tmp, path);
    const dir = await open(dirname(path), F.O_RDONLY | F.O_DIRECTORY | F.O_NOFOLLOW);
    try { await dir.sync(); } finally { await dir.close(); }
  } finally { await unlink(tmp).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
}

export async function executeTriage({ incidents, boardTasks, nowMs = Date.now(), cursorPath, dryRun = false }) {
  if (typeof dryRun !== 'boolean') fail('triage_invalid_mode');
  if (!cursorPath) {
    if (!dryRun) fail('triage_cursor_required');
    return planTriageActions({ incidents, boardTasks, nowMs });
  }
  const path = resolve(cursorPath);
  const parent = dirname(path), dir = await stat(parent);
  if (await realpath(parent) !== parent || dir.uid !== process.getuid() || (dir.mode & 0o022)) fail('triage_unsafe_cursor_parent');
  const run = async () => {
    const state = await loadState(path), before = digest(state);
    const actions = route({ incidents, boardTasks, nowMs }, state);
    if (!dryRun && digest(state) !== before) await saveState(path, state);
    return actions;
  };
  if (dryRun) return run();
  // A stale lock is an operator recovery condition, never permission to race a writer.
  const lock = await open(`${path}.lock`, createFlags, 0o600);
  try { return await run(); } finally { await lock.close(); await unlink(`${path}.lock`); }
}

function incidentRows(text) {
  if (!text.trim()) return [];
  try { const page = JSON.parse(text); return Array.isArray(page) ? page : page.incidents ?? [page]; }
  catch { return text.trim().split('\n').filter(l => l.trim()).map(l => JSON.parse(l)); }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const { values: v } = parseArgs({ options: { incidents: { type: 'string' }, 'board-tasks': { type: 'string' },
      cursor: { type: 'string' }, 'dry-run': { type: 'boolean' }, json: { type: 'boolean' } } });
    if (!v.incidents || !v['board-tasks']) fail('triage_inputs_required');
    const inputs = await Promise.all([v.incidents, v['board-tasks']].map(p => realpath(p)));
    if (v.cursor && inputs.includes(resolve(v.cursor))) fail('triage_snapshot_read_only');
    const incidents = incidentRows(await readRegular(v.incidents));
    const board = JSON.parse(await readRegular(v['board-tasks']));
    const actions = await executeTriage({ incidents, boardTasks: board.tasks ?? board, cursorPath: v.cursor, dryRun: v['dry-run'] });
    if (v.json) console.log(JSON.stringify(actions));
    else for (const action of actions) console.log(JSON.stringify(action));
  } catch (e) {
    // JSON/YAML parse and filesystem messages may contain private input.
    console.error(/^triage_[a-z_]+$/.test(e.message) ? e.message : 'triage_input_or_cursor_error'); process.exitCode = 1;
  }
}
