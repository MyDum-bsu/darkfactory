// Iva-Loop v0: one local observation pass, no controller/Board client. Without
// explicit destinations nothing is written. A cursor belongs to one observer.
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, readdir, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { parseDocument } from 'yaml';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const logs = ['daemon.jsonl', 'events.ndjson', 'telemetry.jsonl'];
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

export function normalizeErrorMessage(msg) {
  return String(msg ?? '')
    .replace(/\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)?\b/gi, '<time>')
    .replace(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi, '<id>')
    .replace(/\b((?:attempt|task|request|thread|trace|run)[_-]?id)(\s*[:=#]\s*|\s+)([\w.-]+|<id>)/gi, '$1$2<id>')
    .replace(/\b(attempt|task|request|thread|trace|run)(\s*[:=#]\s*|[-_](?!id\b)|\s+(?=\d))([\w.-]+|<id>)/gi, '$1$2<id>')
    .replace(/\b(?:0x[\da-f]+|[\da-f]{7,64})\b/gi, '<hex>')
    .replace(/(\.[cm]?[jt]sx?|\.py|\.go|\.rs):\d+(?::\d+)?\b/gi, '$1:<line>')
    .replace(/\bline\s+\d+(?::\d+)?\b/gi, 'line <line>')
    .replace(/\s+/g, ' ').trim();
}

export function fingerprintObservation({ source, code, module, message }) {
  return createHash('sha256').update([source, code, module, normalizeErrorMessage(message)].join('|')).digest('hex');
}

// Specific causes precede wrappers (a board 503 is not a provider outage;
// a tick_error with a TypeError stack is not a bug if fetch timed out).
const outage = /\b(?:429|5\d\d|5xx|quota exhausted|rate limit\w*|timed? out|timeout|unavailable)\b/i;
const network = /\b(?:econnreset|econnrefused|etimedout|eai again|enotfound|network|fetch failed|socket hang up|bad gateway)\b/i;
const rules = [
  ['host_resource', s => /\b(disk (?:budget (?:blocked|degraded)|blocked)|enospc|ram low|oom(?: killed)?|out of memory)\b/i.test(s)],
  ['infra_preemption', s => /\b(?:spot preempt\w*|lease lost|(?:pane|worker turn finished) .*?(?:without|no|missing) (?:a |new )?handoff)\b/i.test(s)],
  ['agent_misbehavior', s => /\b(tamper gate failed|scope fence violation|loop abort\w*|loop detected)\b/i.test(s)],
  ['board_transient', s => /\bboard\b/i.test(s) && (outage.test(s) || network.test(s) || /\b(?:transient|408)\b/i.test(s))],
  ['provider_outage', s => outage.test(s)],
  ['factory_bug', (s, obs) => !network.test(s) && (/\bcontroller exception\b/i.test(s) ||
    (/\btick error\b/i.test(s) && (Boolean(obs.stack) || /\b(?:TypeError|ReferenceError)\b|\bat \S+ \(/.test(s))))],
];

const structuredCauses = [
  ['review_harness_bug', /^(?:agy_[\w]+|review_error:[\w.:-]+|review_panel_incomplete|review_tool_use_forbidden)$/],
  ['worker_runtime_bug', /^(?:worker_working_timeout|worker_launch_outcome_unknown|herdr_\w+|acp_devin)$/],
  ['task_gate_failure', /^(?:local_checks_failed|scope_fence_violation|tamper_\w+)$/],
  ['policy_sync', /^(?:policy_digest_mismatch|operator_inputs_changed)$/],
];

const typedClass = token => typeof token === 'string' ? structuredCauses.find(([, rule]) => rule.test(token))?.[0] : undefined;

export function classifyObservation(obs) {
  // Typed causes outrank wrapper prose. Free-text tamper/scope observations
  // retain their existing agent_misbehavior classification.
  for (const token of [obs.reason, obs.code, obs.event]) {
    const category = typedClass(token);
    if (category) return category;
  }
  const text = [obs.source, obs.module, obs.code, obs.event, obs.phase, obs.reason, obs.status,
    normalizeErrorMessage(obs.message), normalizeErrorMessage(obs.stack)]
    .filter(v => v != null).join(' ').replace(/[_-]/g, ' ');
  const legacy = rules.find(([, matches]) => matches(text, obs))?.[0];
  return legacy === 'agent_misbehavior' ? legacy : typedClass(obs.message) ?? legacy ?? 'unknown';
}

const shapeEnums = {
  stage: ['parse', 'envelope', 'init', 'step_update', 'result'], eventType: ['init', 'step_update', 'result', 'unknown'],
  stepType: ['tool', 'agent_response', 'checkpoint', 'user_input', 'system_message', 'error_message', 'unknown'],
  stepState: ['ACTIVE', 'DONE', 'FAILED', 'CANCELLED', 'PENDING', 'unknown'],
};
const schemaNames = new Set(['event', 'init', 'result', 'step_update', 'conversation_id', 'step_index', 'state', 'step_type',
  'text_delta', 'duration_seconds', 'usage', 'tool_name', 'tool_info', 'model', 'cwd', 'tools', 'permission_mode', 'agent',
  'json_schema', 'status', 'response', 'num_turns', 'error', 'finished_reason', 'structured_output']);

// A journal can contain arbitrary objects (including secret-looking field names).
// Project again at each boundary; never trust a producer's "sanitized" label.
export function sanitizedFailureShape(diagnostic, detail) {
  const shape = {};
  for (const [k, values] of Object.entries(shapeEnums)) if (values.includes(diagnostic?.[k])) shape[k] = diagnostic[k];
  if (Number.isSafeInteger(diagnostic?.lineBytes) && diagnostic.lineBytes >= 0) shape.lineBytes = diagnostic.lineBytes;
  if (Array.isArray(diagnostic?.unexpectedKeys)) {
    shape.unexpectedKeys = [...new Set(diagnostic.unexpectedKeys.map(k => schemaNames.has(k) ? k : 'unknown'))].sort();
  }
  const code = detail?.causeCode ?? diagnostic?.causeCode;
  if (['herdr_space_not_found', 'hc_timeout', 'ENOENT', 'ETIMEDOUT', 'EACCES', 'TypeError', 'Error'].includes(code)) shape.causeCode = code;
  return shape;
}

const verifiedOutcomes = new Set(['done', 'verified']);
const blockedOutcomes = new Set(['blocked', 'hold', 'uncertain', 'lease_lost']);

function observation(row, log) {
  const detail = row.detail ?? {};
  const reason = row.reason ?? detail.reason ?? detail.diagnostic?.reason ?? row.diagnostic?.reason;
  const code = row.code ?? detail.code ?? reason ?? row.event ?? row.kind ?? row.outcome ?? '';
  const obs = {
    source: row.source ?? log.split('.')[0], module: row.module ?? detail.module ?? row.role ?? '', code,
    message: row.message ?? detail.message ?? row.error?.message ?? (typeof row.error === 'string' ? row.error : reason) ?? '',
    reason, event: row.event ?? row.kind, phase: row.phase ?? detail.phase ?? row.outcome,
    stack: row.stack ?? detail.stack ?? row.error?.stack, status: row.status ?? detail.status ?? row.statusCode,
  };
  const classification = classifyObservation(obs);
  if (classification === 'unknown' && !row.error &&
      !blockedOutcomes.has(row.outcome ?? row.phase ?? detail.phase) &&
      !/error|fail|blocked|exception|abort/i.test([row.level, row.event, row.kind, code, obs.message].join(' '))) return null;
  return { ...obs, classification };
}

function collect(state, row, log, ref) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return;
  const attempt = row.attempt_id ?? row.attemptId ?? row.detail?.attempt_id;
  if (log === 'telemetry.jsonl' && row.kind === 'attempt_summary') {
    // Repeated or open-then-closed summaries describe one attempt, not two.
    const key = attempt ?? JSON.stringify(ref);
    const summary = { attempt_id: key, outcome: row.outcome, open: row.open === true, rounds: { rework: row.rounds?.rework ?? 0 } };
    if (!summary.open || state.telemetry[key]?.open !== false) state.telemetry[key] = summary;
    if (summary.open || verifiedOutcomes.has(summary.outcome)) return;
  }
  const obs = observation(row, log);
  if (!obs) return;
  const fp = fingerprintObservation(obs);
  const item = state.groups[fp] ??= {
    fp, source: obs.source, code: obs.code, module: obs.module, message: normalizeErrorMessage(obs.message), class: obs.classification,
    occurrences: 0, attempts: [], firstSeen: null, lastSeen: null, evidence: [],
  };
  const shape = sanitizedFailureShape(row.diagnostic ?? row.detail?.diagnostic, row.detail);
  if (Object.keys(shape).length) item.diagnostic = shape;
  if (log === 'telemetry.jsonl' && row.kind === 'attempt_summary' && row.open === false &&
      ['blocked', 'hold', 'lease_lost'].includes(row.outcome) && (row.reason == null || row.reason === item.code) &&
      typeof row.task_id === 'string' && /^\d{1,20}$/.test(row.task_id) && Number.isSafeInteger(row.epoch) && row.epoch >= 1 &&
      typeof attempt === 'string' && /^[\w:-]{1,128}$/.test(attempt)) {
    // The fleet-wide count is not proof that any particular task is blocked.
    const refs = item.blockedAttempts ??= [];
    if (!refs.some(r => r.task_id === row.task_id && r.epoch === row.epoch && r.attempt_id === attempt)) {
      refs.push({ task_id: row.task_id, epoch: row.epoch, attempt_id: attempt });
    }
  }
  item.occurrences++;
  if (attempt != null && !item.attempts.includes(attempt)) item.attempts.push(attempt);
  const time = new Date(row.ts ?? row.timestamp ?? row.ended_at ?? NaN);
  if (Number.isFinite(time.getTime())) {
    const iso = time.toISOString();
    if (!item.firstSeen || iso < item.firstSeen) item.firstSeen = iso;
    if (!item.lastSeen || iso > item.lastSeen) item.lastSeen = iso;
  }
  if (item.evidence.length < 20) item.evidence.push(ref);
}

// Writers use both daemon.1.jsonl / events.1.ndjson and telemetry.jsonl.1.
function generation(name, log) {
  if (name === log) return 0;
  const [stem, ext] = log.split('.');
  const m = name.match(/^(\w+)\.(\d+)\.(\w+)$/);
  if (m && m[1] === stem && m[3] === ext) return +m[2];
  if (name.startsWith(log + '.') && /^\d+$/.test(name.slice(log.length + 1))) return +name.slice(log.length + 1);
  return -1;
}

async function optional(action) {
  try { return await action(); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function readLines(handle, start, size, visit) {
  let offset = start;
  let pending = [];
  if (start < size) {
    for await (const chunk of handle.createReadStream({ start, end: size - 1, autoClose: false })) {
      let begin = 0;
      for (let nl; (nl = chunk.indexOf(10, begin)) !== -1; begin = nl + 1) {
        pending.push(chunk.subarray(begin, nl));
        const line = pending.length === 1 ? pending[0] : Buffer.concat(pending);
        let row;
        try { row = JSON.parse(line.toString('utf8')); } catch { /* skip a malformed complete line */ }
        if (row) visit(row, offset);
        offset += line.length + 1;
        pending = [];
      }
      if (begin < chunk.length) pending.push(chunk.subarray(begin));
    }
  }
  return offset; // leave an unterminated (possibly split UTF-8) line for the next pass
}

async function scanLog(dir, log, state) {
  const path = join(dir, log);
  const previous = state.files[path] ?? {};
  const pinned = new Map();
  const names = new Map();
  // Pin the active inode before discovering its predecessors: a concurrent
  // rename can then expose it twice, but cannot change what its fd reads.
  async function pin(name) {
    const handle = await optional(() => open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK));
    if (!handle) return;
    try {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile()) throw new Error(`Not a regular log: ${name}`);
      const ino = String(stat.ino);
      names.set(name, ino);
      if (!pinned.has(ino)) {
        pinned.set(ino, { handle, name, size: Number(stat.size) });
        return;
      }
    } catch (error) { await handle.close(); throw error; }
    await handle.close();
  }
  try {
    await pin(log);
    const rotations = (await readdir(dir)).filter(n => generation(n, log) > 0)
      .sort((a, b) => generation(a, log) - generation(b, log));
    for (const name of rotations) await pin(name);
    // If the directory changed while opening the chain, don't checkpoint a
    // mixed set (it could omit a generation already visited on the last pass).
    const now = (await readdir(dir)).filter(n => generation(n, log) >= 0);
    const unchanged = now.length === names.size && (await Promise.all(now.map(async name => {
      const stat = await optional(() => lstat(join(dir, name), { bigint: true }));
      return stat && String(stat.ino) === names.get(name);
    }))).every(Boolean);
    if (!unchanged) throw new Error(`Rotation in progress: retry observing ${path}`);
    if (previous[log] && !pinned.has(previous[log].ino)) throw new Error(`Rotation gap: previous inode of ${path} is no longer retained`);
    const byInode = new Map(Object.entries(previous).map(([name, entry]) => [entry.ino, { ...entry, generation: generation(name, log) }]));
    const current = {};
    for (const [ino, { handle, name, size }] of [...pinned].reverse()) {
      // Rotation only moves an inode toward an older generation. A retired
      // inode number reused for the new active log is a fresh stream.
      const prior = byInode.get(ino);
      const start = prior && prior.generation <= generation(name, log) ? prior.offset : 0;
      if (!Number.isSafeInteger(start) || start < 0 || start > size) throw new Error(`Invalid offset or truncated log: ${path}`);
      const offset = await readLines(handle, start, size, (row, byte) => collect(state, row, log, { path, ino, offset: byte }));
      current[name] = { ino, offset };
    }
    state.files[path] = current;
  } finally { await Promise.all([...pinned.values()].map(({ handle }) => handle.close())); }
}

async function destination(path) {
  if (path == null) return null;
  const name = basename(path);
  if (logs.some(log => generation(name, log) >= 0)) throw new Error(`Refusing journal destination: ${path}`);
  const full = join(await realpath(dirname(resolve(path))), name);
  const stat = await optional(() => lstat(full));
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error(`Unsafe destination: ${path}`);
  return full;
}

async function atomicWrite(path, content) {
  const temp = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temp, 'wx', 0o600);
  try {
    try { await handle.writeFile(content); } finally { await handle.close(); }
    await rename(temp, path);
  } finally { await optional(() => unlink(temp)); }
}

// Accept a vb task-list snapshot (thread summaries) or flattened task rows.
// Prefer the time of blocking/last update; creation is the fallback when the
// Board has no state-change clock. Missing or invalid dates are not evidence.
export function detectStaleBoardTasks(tasks, { nowMs, blockedMaxAgeHours = 72, activePolicyDigests = null }) {
  if (!Number.isFinite(nowMs) || !Number.isFinite(blockedMaxAgeHours) || blockedMaxAgeHours < 0) {
    throw new Error('Invalid stale-task clock or age limit');
  }
  const active = activePolicyDigests === null ? null : new Set(activePolicyDigests);
  const findings = [];
  for (const row of tasks) {
    const root = row.message ?? row;
    const task = root.task ?? root;
    const task_id = root.id ?? task.task_id;
    if (task.state === 'blocked') {
      const at = task.blocked?.at ?? task.blocked_at ?? task.blockedAt ?? root.updated_at ?? root.updatedAt ??
        row.last?.createdAt ?? root.editedAt ?? root.createdAt ?? root.created_at;
      const since = typeof at === 'number' ? at : Date.parse(at);
      if (nowMs - since > blockedMaxAgeHours * 3_600_000) findings.push({ task_id, code: 'stale_blocked' });
    } else if (task.state === 'ready' && active !== null) {
      const digest = root.labels?.policy_digest;
      if (!digest || !active.has(digest)) findings.push({ task_id, code: 'policy_digest_drift_ready' });
    }
  }
  return findings;
}

async function fleetStateDirs(path) {
  const doc = parseDocument(await readFile(path, 'utf8'), { uniqueKeys: true });
  if (doc.errors.length || doc.warnings.length) throw new Error('fleet_yaml_invalid');
  const projects = doc.toJS({ maxAliasCount: 0 })?.projects;
  if (!Array.isArray(projects)) throw new Error('fleet_projects_invalid');
  const dirs = [];
  for (const p of projects) {
    if (!p || typeof p !== 'object' || [p.enabled, p.active].some(v => v !== undefined && typeof v !== 'boolean')) {
      throw new Error('fleet_project_invalid');
    }
    if (p.enabled === false || p.active === false) continue;
    if (typeof p.state !== 'string' || !isAbsolute(p.state) || await realpath(p.state) !== resolve(p.state)) {
      throw new Error('fleet_state_path_invalid');
    }
    dirs.push(p.state);
  }
  return dirs;
}

export async function scanStateDirs({ stateDirs = [], fleetConfig, cursorPath, outPath, boardTasks, nowMs = Date.now(),
  blockedMaxAgeHours, activePolicyDigests }) {
  const cursor = await destination(cursorPath);
  const out = await destination(outPath);
  if (fleetConfig !== undefined) {
    if ([cursor, out].includes(await realpath(fleetConfig))) throw new Error('Fleet config must be read-only');
    stateDirs = [...stateDirs, ...await fleetStateDirs(fleetConfig)];
  }
  if (!stateDirs.length) throw new Error('At least one state directory is required');
  if (cursor && cursor === out) throw new Error('Cursor and incident destinations must differ');
  const saved = cursor && await optional(() => readFile(cursor, 'utf8'));
  const state = saved == null ? { version: 1, files: {}, groups: {}, telemetry: {} } : JSON.parse(saved);
  if (state.version !== 1) throw new Error('Unsupported sentinel cursor version');
  state.telemetry = Object.assign(Object.create(null), state.telemetry);
  for (const dir of [...new Set(await Promise.all(stateDirs.map(d => realpath(d))))].sort()) {
    for (const log of logs) await scanLog(dir, log, state);
  }
  const incidents = Object.values(state.groups).map(({ attempts, ...item }) => ({ ...item,
    // Cursors created by v0 can already contain groups for these typed codes.
    class: typedClass(item.code) ?? item.class,
    distinctAttempts: attempts.length }))
    .sort((a, b) => compare(a.fp, b.fp));
  // Queue alerts describe the current snapshot, not cumulative log events.
  if (boardTasks !== undefined) {
    for (const { task_id, code } of detectStaleBoardTasks(boardTasks, { nowMs, blockedMaxAgeHours, activePolicyDigests })) {
      const obs = { source: 'board', module: 'queue', message: `#${task_id}`, code };
      incidents.push({ ...obs, fp: fingerprintObservation(obs), class: 'queue_hygiene', occurrences: 1,
        distinctAttempts: 0, firstSeen: null, lastSeen: null, evidence: [{ task_id }] });
    }
  }
  // Publish a snapshot, not deltas. If interrupted between renames, replay
  // from the old checkpoint replaces the snapshot rather than appending twice.
  if (out) await atomicWrite(out, incidents.map(i => JSON.stringify(i) + '\n').join(''));
  if (cursor) await atomicWrite(cursor, JSON.stringify(state) + '\n');
  return { telemetry: Object.values(state.telemetry), incidents };
}

export function buildHealthDigest({ telemetry, incidents }) {
  let verified = 0, blocked = 0, firstPass = 0;
  const reworks = [];
  for (const row of telemetry) {
    if (row.open) continue;
    const rework = row.rounds?.rework ?? 0;
    if (verifiedOutcomes.has(row.outcome)) { verified++; if (rework === 0) firstPass++; }
    else if (blockedOutcomes.has(row.outcome)) blocked++;
    else continue;
    reworks.push(rework);
  }
  reworks.sort((a, b) => a - b);
  const n = reworks.length;
  const byClass = {};
  for (const item of incidents) byClass[item.class] = (byClass[item.class] ?? 0) + item.occurrences;
  const topFingerprints = incidents.filter(i => i.occurrences > 1)
    .sort((a, b) => b.occurrences - a.occurrences || compare(a.fp, b.fp)).slice(0, 5)
    .map(({ fp, occurrences }) => ({ fp, occurrences }));
  return { verified, blocked, firstPassRate: n ? firstPass / n : null,
    medianRework: n ? (reworks[(n - 1) >> 1] + reworks[n >> 1]) / 2 : null, byClass, topFingerprints };
}

export function formatHealthDigest(d) {
  return ['Factory State of Health', `Attempts: ${d.verified} verified, ${d.blocked} blocked`,
    `First-pass rate: ${d.firstPassRate == null ? 'n/a' : (100 * d.firstPassRate).toFixed(1) + '%'}`,
    `Median rework: ${d.medianRework ?? 'n/a'}`,
    'Incident occurrences: ' + (Object.keys(d.byClass).sort().map(k => `${k}=${d.byClass[k]}`).join(', ') || 'none'),
    'Top recurring fingerprints: ' + (d.topFingerprints.map(i => `${i.fp} (${i.occurrences})`).join(', ') || 'none')].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { values: v } = parseArgs({ options: { observe: { type: 'boolean' }, 'state-dir': { type: 'string', multiple: true },
      'fleet-config': { type: 'string' }, 'board-tasks': { type: 'string' }, 'active-policy-digest': { type: 'string', multiple: true },
      'blocked-max-age-hours': { type: 'string' }, cursor: { type: 'string' }, out: { type: 'string' }, digest: { type: 'boolean' }, json: { type: 'boolean' } } });
    if (!v.observe || !(v['state-dir']?.length || v['fleet-config'])) throw new Error('Usage: --observe (--state-dir <dir> | --fleet-config <yaml>) [--cursor <file>] [--out <file>] [--board-tasks <vb-json-file> [--active-policy-digest HEX ...] [--blocked-max-age-hours N]] [--digest] [--json]');
    let boardTasks;
    if (v['board-tasks'] !== undefined) {
      const path = await realpath(v['board-tasks']);
      if ([await destination(v.cursor), await destination(v.out)].includes(path)) throw new Error('Board snapshot must be read-only');
      const page = JSON.parse(await readFile(path, 'utf8'));
      boardTasks = Array.isArray(page) ? page : page?.tasks;
      if (!Array.isArray(boardTasks)) throw new Error('Invalid Board task snapshot');
    }
    const result = await scanStateDirs({ stateDirs: v['state-dir'], fleetConfig: v['fleet-config'], cursorPath: v.cursor, outPath: v.out, boardTasks,
      blockedMaxAgeHours: v['blocked-max-age-hours'] === undefined ? undefined : Number(v['blocked-max-age-hours']),
      activePolicyDigests: v['active-policy-digest'] });
    if (v.digest) {
      const digest = buildHealthDigest(result);
      console.log(v.json ? JSON.stringify(digest) : formatHealthDigest(digest));
    } else if (v.json) console.log(JSON.stringify(result));
    else for (const incident of result.incidents) console.log(JSON.stringify(incident));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
