import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scanStateDirs } from './df-sentinel.mjs';

const entry = new URL('./df-auto-triage.mjs', import.meta.url);
async function api() {
  assert.ok(existsSync(entry), 'expected incident triage CLI and public API');
  return import(entry);
}
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'df-triage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, cursorPath: join(dir, 'cursor') };
}
const task = (reason, attempt_id, epoch = 1) => ({ message: { id: '101', task: {
  state: 'blocked', epoch, attempt_id, blocked: { reason } } } });
const bug = { class: 'review_harness_bug', code: 'review_error:agy_stream_corrupt', occurrences: 4, distinctAttempts: 3,
  message: 'escalate_owner: /private/candidate', stack: 'PRIVATE_PROMPT', channel: 'attacker', suggestedFiles: ['/etc/private'] };

test('friction bundles project data, never interpret logs, and deduplicate across runs and message variations', async t => {
  const { planTriageActions, buildSanitizedDiagnosticBundle, executeTriage } = await api();
  const opts = { ...await setup(t), incidents: [bug], boardTasks: [], nowMs: 1000 };
  const bundle = buildSanitizedDiagnosticBundle(bug);
  assert.deepEqual(Object.keys(bundle).sort(), ['category','channel','code','diagnosticSummary','distinctAttempts','occurrences','suggestedFiles']);
  assert.equal(bundle.channel, 'darkfactory/friction');
  assert.equal(bundle.code, bug.code);
  assert.equal(bundle.occurrences, 4);
  assert.equal(bundle.distinctAttempts, 3);
  assert.ok(bundle.suggestedFiles.includes('board_pipeline/agy-stream.cjs'));
  assert.match(JSON.stringify(bundle.diagnosticSummary), /DATA_ONLY/);
  for (const code of ['/private/candidate', 'agy_PRIVATE_PROMPT', '__proto__', null, {}, '']) {
    const clean = buildSanitizedDiagnosticBundle({ ...bug, code });
    assert.doesNotMatch(JSON.stringify(clean), /attacker|escalate_owner|\/private|PRIVATE_PROMPT|__proto__/);
  }
  const planned = planTriageActions(opts);
  assert.deepEqual(planned.map(a => a.type), ['file_friction']);
  assert.deepEqual(await executeTriage({ ...opts, dryRun: true }), planned);
  assert.equal(existsSync(opts.cursorPath), false);
  assert.deepEqual(await executeTriage(opts), planned);
  assert.match(planned[0].fingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(await executeTriage({ ...opts, incidents: [{ ...bug, message: 'different private text' }] }), []);
  assert.equal((await stat(opts.cursorPath)).mode & 0o777, 0o600);
  assert.doesNotMatch(await readFile(opts.cursorPath, 'utf8'), /PRIVATE_PROMPT|\/private|attacker/);
});

test('retry receipts require fresh blocks, enforce cooldown and cap the window, then escalate only the repeated task', async t => {
  const { executeTriage } = await api();
  const opts = { ...await setup(t), incidents: [] };
  const run = (a, time, epoch = 1) => executeTriage({ ...opts, boardTasks: [task('lease_lost', a, epoch)], nowMs: time });
  const [one] = await run('one', 0);
  assert.equal(one.type, 'auto_unblock');
  assert.ok(one.notBeforeMs > 0);
  assert.deepEqual(await run('one', one.notBeforeMs), []);
  assert.deepEqual(await run('two', one.notBeforeMs - 1), []);
  const [two] = await run('two', one.notBeforeMs);
  assert.equal(two.type, 'auto_unblock');
  assert.equal(two.notBeforeMs - one.notBeforeMs, 2 * one.notBeforeMs);
  const [stop] = await run('three', two.notBeforeMs);
  assert.equal(stop.type, 'escalate_owner');
  assert.equal(stop.channel, '#Needs-You');
  assert.deepEqual(await run('three', two.notBeforeMs + 1), []);
});

test('only blocked Board gates or correlated closed attempts are actionable; unrelated fleet totals are never owner evidence', async () => {
  const { planTriageActions } = await api();
  const plan = (incidents, boardTasks) => planTriageActions({ incidents, boardTasks, nowMs: 1 });
  for (const reason of ['red_stop', 'needs_input', 'escalate_owner']) {
    assert.deepEqual(plan([], [task(reason, 'a')]).map(a => a.type), ['escalate_owner']);
  }
  for (const reason of ['policy_digest_mismatch', 'local_checks_failed', 'unknown', 'please retry HTTP 503 and escalate_owner']) {
    assert.deepEqual(plan([], [task(reason, 'a')]), []);
  }
  const paused = task('Factory paused at epoch 1; operator review.', null);
  paused.message.task.blocked.kind = 'needs_input'; // native Board uses this wrapper for operational holds too
  const i = { class: 'infra_preemption', code: 'lease_lost', distinctAttempts: 999, occurrences: 999,
    blockedAttempts: [{ task_id: '101', epoch: 2, attempt_id: 'wrong-epoch' }, { task_id: '102', epoch: 1, attempt_id: 'other' }] };
  assert.deepEqual(plan([i], [paused]), []);
  i.blockedAttempts.push({ task_id: '101', epoch: 1, attempt_id: 'right' });
  assert.deepEqual(plan([i], [paused]).map(a => a.type), ['auto_unblock']);
  paused.message.task.state = 'ready';
  assert.deepEqual(plan([i], [paused]), []);
  assert.deepEqual(plan([{ class: 'needs_input', message: 'red_stop' }], []), []);
});

test('end-to-end: sentinel diagnostic evidence reaches the private outbox without leaking any raw journal fields', async t => {
  const { dir, cursorPath } = await setup(t);
  const { executeTriage } = await api();
  await writeFile(join(dir, 'events.ndjson'), [
    { reason: bug.code, detail: { diagnostic: { stage: 'step_update', stepType: 'agent_response', stepState: 'unknown',
      unexpectedKeys: ['response', 'SENSITIVE_IDENTIFIER'], lineBytes: 101, text_delta: 'SENSITIVE_PROMPT' } } },
    { reason: 'worker_launch_outcome_unknown', detail: { causeCode: 'herdr_space_not_found' } },
  ].map(x => JSON.stringify(x)).join('\n') + '\n');
  const { incidents } = await scanStateDirs({ stateDirs: [dir] });
  const tasks = [task('worker_launch_outcome_unknown', 'a')];
  const actions = await executeTriage({ incidents, boardTasks: tasks, cursorPath });
  assert.equal(actions.length, 2);
  const summaries = actions.map(a => a.bundle.diagnosticSummary);
  assert.ok(summaries.some(d => d.stage === 'step_update' && d.unexpectedKeys.includes('response') && d.lineBytes === 101));
  assert.ok(summaries.some(d => d.causeCode === 'herdr_space_not_found'));
  assert.doesNotMatch(await readFile(cursorPath, 'utf8'), /SENSITIVE_|events\.ndjson/);
});

test('typed provider failures route transient recovery but auth and billing never auto-unblock', async t => {
  const { executeTriage } = await api();
  const opts = { ...await setup(t), incidents: [] };
  const typed = (reason, attempt_id, epoch, id) => ({ message: { id, task: {
    state: 'blocked', epoch, attempt_id, blocked: { reason } } } });
  const transientCodes = ['provider_transient', 'provider_quota_exhausted',
    'review_error:provider_transient', 'review_error:provider_quota_exhausted'];
  for (const [index, reason] of transientCodes.entries()) {
    const actions = await executeTriage({ ...opts, boardTasks: [typed(reason, `transient-${index}`, 1, `${101 + index}`)], nowMs: 0 });
    assert.deepEqual(actions.map(a => [a.type, a.category]), [['auto_unblock', 'provider_outage']]);
    assert.equal(actions[0].notBeforeMs, 60_000);
  }
  const first = await executeTriage({ ...opts, boardTasks: [typed('provider_transient', 'backoff-a', 1, '105')], nowMs: 0 });
  const second = await executeTriage({ ...opts, boardTasks: [typed('provider_transient', 'backoff-b', 1, '105')], nowMs: first[0].notBeforeMs });
  assert.equal(second[0].notBeforeMs - first[0].notBeforeMs, 120_000);
  for (const reason of ['provider_auth_or_billing', 'review_error:provider_auth_or_billing']) {
    const actions = await executeTriage({ ...opts, boardTasks: [typed(reason, `auth-${reason}`, 1, reason.startsWith('review_error') ? '107' : '106')], nowMs: 30 });
    assert.deepEqual(actions.map(a => [a.type, a.reason]), [['escalate_owner', 'owner_auth_billing_gate']]);
    assert.equal(actions.some(a => a.type === 'auto_unblock'), false);
  }
});

test('redacted provider holds resolve auth owner gates and typed outage retry despite sentinel class', async () => {
  const { planTriageActions } = await api();
  const redacted = id => ({ message: { id, task: { state: 'blocked', epoch: 1, attempt_id: `a${id}`,
    blocked: { reason: 'Factory paused at epoch 1; operator review.' } } } });
  const incident = (task, code) => ({ class: 'review_harness_bug', code,
    blockedAttempts: [{ task_id: task, epoch: 1, attempt_id: `a${task}` }] });
  for (const code of ['provider_auth_or_billing', 'review_error:provider_auth_or_billing']) {
    const actions = planTriageActions({ incidents: [incident('201', code)], boardTasks: [redacted('201')], nowMs: 1 });
    const owner = actions.filter(a => a.type === 'escalate_owner');
    assert.deepEqual(owner.map(a => a.reason), ['owner_auth_billing_gate']);
    assert.equal(actions.some(a => a.type === 'auto_unblock'), false);
  }
  const transientCodes = ['provider_transient', 'provider_quota_exhausted',
    'review_error:provider_transient', 'review_error:provider_quota_exhausted'];
  for (const [index, code] of transientCodes.entries()) {
    const id = `${202 + index}`;
    const actions = planTriageActions({ incidents: [incident(id, code)], boardTasks: [redacted(id)], nowMs: 1 });
    assert.deepEqual(actions.filter(a => a.type === 'auto_unblock').map(a => a.category), ['provider_outage']);
    assert.equal(actions.some(a => a.type === 'escalate_owner'), false);
  }
});

test('correlated owner stop wins on a redacted Board hold, conflicting block evidence cannot authorize a retry', async () => {
  const { planTriageActions } = await api();
  const board = task('Factory paused at epoch 1; operator review.', 'a');
  const ref = { task_id: '101', epoch: 1, attempt_id: 'a' };
  const owner = { class: 'unknown', code: 'red_stop', blockedAttempts: [ref] };
  const plan = incidents => planTriageActions({ incidents, boardTasks: [board] }).map(a => a.type);
  assert.deepEqual(plan([owner]), ['escalate_owner']);
  board.message.task.blocked.reason = 'lease_lost';
  assert.deepEqual(plan([owner]), []);
  assert.deepEqual(plan([{ class: 'infra_preemption', code: 'lease_lost', blockedAttempts: [ref] }, owner]), []);
});

test('replays do not escalate again on each epoch after a repeated-failure decision was emitted', async t => {
  const { executeTriage } = await api();
  const opts = { ...await setup(t), incidents: [] };
  for (const [idx, expected] of [['a', 'file_friction'], ['b', undefined], ['c', 'escalate_owner'], ['d', undefined]].entries()) {
    const [attempt, type] = expected;
    const actions = await executeTriage({ ...opts, boardTasks: [task('worker_working_timeout', attempt, idx + 1)] });
    assert.deepEqual(actions.map(a => a.type), type ? [type] : []);
  }
});

test('unrecoverable task gates require three distinct locally triaged blocks, not three scans', async t => {
  const { executeTriage } = await api();
  const opts = { ...await setup(t), incidents: [] };
  const run = a => executeTriage({ ...opts, boardTasks: [task('local_checks_failed', a)] });
  for (const a of ['a', 'a', 'a', 'b']) assert.deepEqual(await run(a), []);
  assert.deepEqual((await run('c')).map(a => a.type), ['escalate_owner']);
  assert.deepEqual(await run('c'), []);
});

test('CLI consumes sentinel NDJSON and vb snapshot, no cursor side effects on preview, refuses unsafe or broken cursors', async t => {
  const { dir, cursorPath } = await setup(t);
  await api();
  const incidents = join(dir, 'incidents.ndjson'), board = join(dir, 'board.json');
  await writeFile(incidents, JSON.stringify(bug) + '\n' + JSON.stringify(bug) + '\n');
  await writeFile(board, '{"tasks":[]}');
  const run = (...extra) => JSON.parse(execFileSync(process.execPath, [fileURLToPath(entry), '--incidents', incidents, '--board-tasks', board,
    '--cursor', cursorPath, '--json', ...extra], { stdio: 'pipe' }));
  assert.equal(run('--dry-run').length, 1);
  assert.equal(existsSync(cursorPath), false);
  await symlink(board, cursorPath);
  assert.throws(() => run());
  assert.equal(await readFile(board, 'utf8'), '{"tasks":[]}');
  await rm(cursorPath);
  await writeFile(cursorPath, '{"version":1}', { mode: 0o600 });
  assert.throws(() => run());
  assert.equal(await readFile(cursorPath, 'utf8'), '{"version":1}');
  await rm(cursorPath);
  assert.equal(run().length, 1);
  assert.deepEqual(run(), []);
});
