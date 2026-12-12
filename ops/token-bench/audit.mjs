// Private, read-only retention audit. Emit a fixed schema of numeric
// aggregates. Never print a path, provider string, text, digest or ID.
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { measure } from './replay.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const lines = data => data.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
const numeric = n => Number.isFinite(n) && n >= 0;
const sum = values => values.filter(numeric).reduce((a, b) => a + b, 0);
function stats(values) {
  const a = values.filter(numeric).sort((x, y) => x - y);
  const q = p => a[Math.floor(a.length * p)];
  return a.length ? { n: a.length, sum: sum(a), p50: q(.5), p95: q(.95), max: a.at(-1) } : { n: 0 };
}
const by = (keys, fn) => Object.fromEntries(keys.map(key => [key, fn(key)]));
const columns = (rows, keys) => by(keys, key => stats(rows.map(r => r[key])));

function readRegular(path, original) {
  if (original.size > 32 * 1024 * 1024) throw new Error('artifact_limit');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.dev !== original.dev || st.ino !== original.ino ||
        st.size !== original.size || st.mtimeMs !== original.mtimeMs) throw new Error('artifact_changed');
    const bytes = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, bytes, offset, st.size - offset, null);
      if (!n) throw new Error('artifact_short_read');
      offset += n;
    }
    if (fstatSync(fd).mtimeMs !== st.mtimeMs) throw new Error('artifact_changed');
    return bytes;
  } finally { closeSync(fd); }
}

const full = /(?:^|\/)diff\.patch$/;
const round = /(?:^|\/)round\.(?:patch|diff)$/;
const pack = /(?:^|\/)review(?:-\d+)?\.pack$/;
const inventory = /(?:^|\/)files\.json$/;
const fields = ['bytes', 'tokens', 'turns', 'history', 'reads', 'repeatedPaths', 'fullReads', 'roundReads',
  'inventoryReads', 'packReads', 'rechecks', 'bothPatches', 'observationBytes', 'observations', 'full', 'round',
  'pack', 'source', 'search', 'inventory', 'other', 'input', 'cached', 'output',
  'packedSeat', 'distinctParts', 'readsAbovePlan', 'turnsAbovePlan'];

function transcript(data, ndjson) {
  const row = {};
  let provider, paths, request;
  const count = (key, value) => { if (numeric(value)) row[key] = (row[key] ?? 0) + value; };
  function observation(tool, path, content) {
    const { bytes, tokens } = measure(typeof content === 'string' ? content : JSON.stringify(content ?? ''));
    count('observationBytes', bytes);
    count('observations', tokens);
    count(tool === 'grep' ? 'search' : tool !== 'read' ? 'other' :
      full.test(path) ? 'full' : round.test(path) ? 'round' : pack.test(path) ? 'pack' :
        inventory.test(path) ? 'inventory' : 'source', tokens);
  }
  function turn() {
    count('turns', 1);
    if (request) count('history', request.tokens + (row.observations ?? 0));
  }
  if (ndjson) {
    provider = 'pi';
    paths = [];
    const calls = new Map();
    for (const e of lines(data)) {
      if (e.type === 'tool_execution_start' && e.toolName === 'read') paths.push(e.args?.path);
      if (e.type !== 'message_end') continue;
      const m = e.message;
      const text = typeof m.content === 'string' ? m.content : m.content.map(c => c.text ?? '').join('');
      if (m.role === 'user') request = { ...measure(text), rechecks: Number(text.includes('Diff-scoped re-review')) };
      if (m.role === 'assistant') {
        turn();
        count('input', m.usage?.input);
        count('output', m.usage?.output);
        count('cached', m.usage?.cacheRead);
        count('cached', m.usage?.cacheWrite);
        for (const c of m.content) if (c.type === 'toolCall') calls.set(c.id, c);
      }
      if (m.role === 'toolResult') {
        const call = calls.get(m.toolCallId);
        observation(call?.name, call?.arguments?.path, text);
      }
    }
  } else {
    const j = JSON.parse(data);
    paths = j.reads.map(x => x?.path ?? x);
    provider = j.export ? 'devin' : 'agy';
    if (j.export) {
      const doc = JSON.parse(j.export);
      const text = doc.steps.find(s => s.source === 'user')?.message;
      if (typeof text === 'string' && digest(text) === j.requestSha256) {
        request = { ...measure(text), rechecks: Number(text.includes('Diff-scoped re-review')) };
      }
      count('input', doc.final_metrics?.total_prompt_tokens);
      count('output', doc.final_metrics?.total_completion_tokens);
      count('cached', doc.final_metrics?.total_cached_tokens);
      for (const s of doc.steps) {
        if (s.source !== 'agent') continue;
        turn();
        for (const o of s.observation?.results ?? []) {
          const call = s.tool_calls?.find(c => c.tool_call_id === o.source_call_id);
          observation(call?.function_name, call?.arguments?.file_path, o.content);
        }
      }
    }
  }
  paths = paths.filter(p => typeof p === 'string');
  // HC records snapshot-relative verified reads. Pi records attempted
  // /review/... paths. Candidate files with these names are never packets.
  const packetPath = ndjson ? /^\/review\/review(?:-[1-8])?\.pack$/ : /^review(?:-[1-8])?\.pack$/;
  const parts = paths.filter(p => packetPath.test(p));
  const n = re => paths.filter(p => re.test(p)).length;
  row.packedSeat = Number(parts.length > 0);
  if (row.packedSeat) {
    row.distinctParts = new Set(parts).size;
    row.readsAbovePlan = paths.length - row.distinctParts;
    // Replay charges one turn per part plus one for the verdict. Parallel
    // calls can cancel out extra reads. AGY has no comparable turn counter.
    if (numeric(row.turns)) row.turnsAbovePlan = Math.max(0, row.turns - row.distinctParts - 1);
  }
  return { provider, ...row, ...request, reads: paths.length, repeatedPaths: paths.length - new Set(paths).size,
    fullReads: n(full), roundReads: n(round), packReads: parts.length, inventoryReads: n(inventory),
    bothPatches: Number(Boolean(request?.rechecks && n(full) && n(round))) };
}

function summaries(rows) {
  const subset = selected => ({ rows: selected.length, done: selected.filter(r => r.outcome === 'done').length,
    elapsed: stats(selected.map(r => r.phases_ms?.total)), criticInput: stats(selected.map(r => r.tokens?.critic?.input)) });
  const phases = ['spawn', 'worker', 'l1_local', 'l1_proof', 'tamper', 'l3_visual', 'l2_critic', 'arbiter', 'total'];
  const outcomes = ['done', 'hold', 'uncertain', 'lease_lost', 'working'];
  const sources = ['agy_stream', 'devin_export', 'pi_stream'];
  const critics = rows.map(r => r.tokens?.critic).filter(v => numeric(v?.input));
  const rawCriticBySource = by([...sources, 'other'], source => {
    const calls = critics.filter(v => source === 'other' ? !sources.includes(v.source) : v.source === source);
    return { ...columns(calls, ['input', 'output', 'cached']),
      cachedAboveInput: calls.filter(v => numeric(v.cached) && v.cached > v.input).length };
  });
  return { ...subset(rows), rawCriticBySource, attempts: new Set(rows.map(r => r.attempt_id).filter(Boolean)).size,
    cards: new Set(rows.filter(r => r.repo_id && r.task_id).map(r => JSON.stringify([r.repo_id, r.task_id]))).size,
    partial: rows.filter(r => r.partial).length,
    outcomes: by(outcomes, k => rows.filter(r => r.outcome === k).length),
    phases: by(phases, k => stats(rows.map(r => r.phases_ms?.[k]))),
    reworks: sum(rows.map(r => r.rounds?.rework)),
    gates: by(['l2', 'tamper', 'l1', 'scope_fence'], k => sum(rows.map(r => r.rounds?.gates?.[k]))),
    cleanRound: subset(rows.filter(r => r.rounds?.rework === 0)),
    withRework: subset(rows.filter(r => r.rounds?.rework > 0)),
    raw: by(['worker', 'critic', 'arbiter'], k => columns(rows.map(r => r.tokens?.[k] ?? {}), ['input', 'output', 'cached'])),
    measured: by(['worker', 'critic', 'arbiter'], role => {
      const samples = rows.flatMap(r => r.usage_by_source ?? []).filter(s => s?.role === role);
      return { samples: sum(samples.map(s => s.samples)), missing: sum(samples.map(s => s.missing)),
        logicalInput: stats(samples.map(s => s.logical_input)) };
    }) };
}

// The first evidence item is the passing baseline. The rest are appended
// as executions finish, unlike results[] which is in planned mutant order.
// Only exit 0 proves survival here. Do not infer a kill from a nonzero exit.
// Reconcile against the gate's totals and exclude incomplete or censored runs.
function redSchedule(proofs) {
  const out = { runs: 0, excluded: 0, planned: 0, serial: 0, plusOne: 0, plusThree: 0 };
  for (const { mutation: m } of proofs) {
    if (m?.ok !== false || !m.total) continue;
    const { total, evidence } = m;
    if (!Number.isSafeInteger(total) || total < 1 || !Number.isSafeInteger(m.killed) ||
        !Array.isArray(evidence) || evidence.length !== total + 1 || evidence[0]?.exit !== 0 ||
        (m.executed != null && m.executed !== total)) { out.excluded++; continue; }
    let survivors = 0, stop = 0;
    for (let i = 1; i <= total; i++) {
      if (evidence[i]?.exit === 0) survivors++;
      if (!stop && 5 * survivors > total) stop = i;
    }
    if (!stop || survivors !== total - m.killed || evidence.some(e => !e || typeof e !== 'object')) {
      out.excluded++;
      continue;
    }
    out.runs++;
    out.planned += total;
    out.serial += total - stop;
    out.plusOne += Math.max(0, total - stop - 1);
    out.plusThree += Math.max(0, total - stop - 3);
  }
  return out;
}

function proofStats(proofs) {
  const gates = by(['crap', 'mutation'], gate => {
    const runs = proofs.filter(p => typeof p[gate]?.ok === 'boolean');
    return { pass: runs.filter(p => p[gate].ok).length, fail: runs.filter(p => !p[gate].ok).length,
      logRefs: sum(runs.map(p => p[gate].evidence?.length)) };
  });
  return { plans: proofs.length, redSchedule: redSchedule(proofs), high: proofs.filter(p => p.plan.high).length,
    affected: proofs.filter(p => p.plan.suite === 'affected').length,
    full: proofs.filter(p => p.plan.suite === 'full').length, ...gates,
    mutants: stats(proofs.map(p => p.mutation?.total)), killed: stats(proofs.map(p => p.mutation?.killed)),
    evidenceSpanMs: stats(proofs.map(p => p.span)) };
}

export function audit({ root, until, since = '1970-01-01T00:00:00Z' }) {
  const start = Date.parse(since), end = Date.parse(until);
  if (!(start < end) || ![since, until].every(s => /T.*(?:Z|[+-]\d\d:\d\d)$/.test(s))) throw new Error('time_range');
  const within = ms => start <= ms && ms < end;
  const dirs = readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory() && d.name.startsWith('daemon-state-fleet-'));
  if (!dirs.length || resolve(root) !== realpathSync(root)) throw new Error('invalid_root');
  const attempts = [], workers = [], feedback = [], reviews = [], arbiters = [], checks = [], proofs = [];
  let journals = 0, seats = 0, matched = 0, missing = 0, skipped = 0;
  for (const dir of dirs) {
    const path = join(root, dir.name);
    const times = new Map(), transcripts = new Map(), runs = [];
    for (const f of readdirSync(path).sort()) {
      const summary = /^telemetry\.jsonl(?:\.[1-3])?$/.test(f);
      if (f.includes('sidecar') || !(summary || /^(?:worker-|feedback-|review-|arbiter-|checks-|run-)/.test(f))) continue;
      try {
        const name = join(path, f);
        const meta = lstatSync(name);
        if (!meta.isFile() || meta.nlink !== 1) { skipped++; continue; }
        if (summary) {
          const rows = lines(readRegular(name, meta).toString());
          attempts.push(...rows.filter(r => r.kind === 'attempt_summary' && within(Date.parse(r.ended_at ?? r.started_at))));
          continue;
        }
        if (!within(meta.mtimeMs)) continue;
        if (f.startsWith('checks-')) { times.set(f, meta.mtimeMs); checks.push(meta.size); continue; }
        if (!/\.(?:ndjson|json|jsonl|md)$/.test(f)) continue;
        const bytes = readRegular(name, meta), text = bytes.toString();
        if (f.startsWith('worker-')) {
          workers.push({ ...measure(text), fresh: text.includes('Structured rework feedback') });
        } else if (f.startsWith('feedback-')) feedback.push(measure(text));
        else if (f.startsWith('run-')) {
          const log = lines(text);
          if (log.some(e => e.kind === 'run')) runs.push(log);
        } else {
          const arbiter = f.startsWith('arbiter-');
          const result = transcript(text, f.endsWith('.ndjson'));
          (arbiter ? arbiters : reviews).push(result);
          if (!arbiter) transcripts.set(f, digest(bytes));
        }
      } catch { skipped++; }
    }
    journals += runs.length;
    for (const log of runs) {
      const result = phase => log.find(e => e.kind === 'result' && e.phase === phase)?.detail;
      const p = result('proof'), r = result('review');
      if (p?.plan) {
        const stamps = (p.mutation?.evidence ?? []).map(e => times.get(e.file));
        if (stamps.length > 1 && stamps.every(numeric)) p.span = Math.max(...stamps) - Math.min(...stamps);
        proofs.push(p);
      }
      for (const seat of r?.panel?.reviews ?? (r?.transcript_file ? [r] : [])) {
        seats++;
        const hash = transcripts.get(seat.transcript_file);
        if (!hash) missing++;
        else if (hash === seat.transcript_sha256) matched++;
      }
    }
  }
  const messages = rows => columns(rows, ['bytes', 'tokens']);
  return { directories: dirs.length, skipped, summaries: summaries(attempts), workers: messages(workers),
    initial: messages(workers.filter(r => !r.fresh)), fresh: messages(workers.filter(r => r.fresh)),
    feedback: messages(feedback), journals, seats, matched, missing, mismatch: seats - matched - missing,
    reviews: by(['devin', 'pi', 'agy'], k => columns(reviews.filter(r => r.provider === k), fields)),
    arbiters: columns(arbiters, fields), checkBytes: stats(checks), proof: proofStats(proofs) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = by(['root', 'since', 'until'], () => ({ type: 'string' }));
    const result = audit(parseArgs({ options, allowPositionals: false }).values);
    console.log(JSON.stringify(result, null, 2));
    if (result.skipped || result.mismatch) process.exitCode = 2;
  } catch {
    console.error('Read-only audit failed. Supply --root DIR --until ISO-UTC [--since ISO-UTC] for retained fleet journals.');
    process.exitCode = 1;
  }
}
