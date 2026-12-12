import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { advanceWithProjection } from './controller.mjs';
import { isolatedArbiterRunner, splitVerdict } from './review-runner.mjs';
import { verbatimOwnerRequestBlock } from './review-policy.mjs';
import { watchProjectRequests } from './teamlead-runner.mjs';
import * as selector from './worker-selector.mjs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openSqliteLedgerJournal } from './decision-ledger.mjs';
import { openUnifiedLedger } from './unified-ledger.mjs';
import {
  COMBAT_TWIN_OUTCOMES,
  alwaysOwnerGate,
  combatJudgeDecision,
  judgeOwnerQuestion,
  judgeVersionDigest,
  revokeDecision,
} from './owner-twin.mjs';
import { computeLedgerDigest, readAllUnifiedRows } from './unified-ledger.mjs';
import {
  OWNER_HARD_CLASSES,
  runShadowCalibration,
  signCalibrationReceipt,
} from './twin-calibration.mjs';
import { generateKeyPairSync } from 'node:crypto';

const prompt = 'Which format for local diagnostics?';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'df-twin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktree = join(root, 'worker'), vault = join(root, 'private');
  await mkdir(worktree); await mkdir(vault, { mode: 0o700 });
  const dbPath = join(vault, 'unified-ledger.db');
  const ledger = openUnifiedLedger(dbPath);
  t.after(() => ledger.close());
  const approve = ({ topic = prompt, decision = 'Use JSON.  Preserve whitespace.', scope = 'project:demo',
    applicability = 'reversible', approvedBy = 'owner', supersedesId } = {}) => {
    const p = ledger.proposeDecision({ topic, decision, applicability, scope, proposedBy: 'lead' });
    return ledger.approveProposal(p.proposal_id, { approvedBy, supersedesId });
  };
  const judge = options => judgeOwnerQuestion({ kind: 'product', prompt, evidence: '', projectId: 'demo',
    principal: 'owner', dbPath, worktree, mode: 'live', ...options });
  return { approve, judge, worktree, dbPath, ledger };
}

test('a verbatim-verified owner decision resolves only as a strict citation in the requested mode', async t => {
  const { approve, judge } = await fixture(t);
  const old = approve(), active = approve({ decision: 'Use YAML.\n  Preserve indentation.', supersedesId: old.id });
  approve({ scope: 'project:other' });
  assert.deepEqual(await judge(), { outcome: 'RESOLVED', mode: 'live', citation: {
    verbatim_quote: active.decision, source_id: active.id, date: active.approved_at } });
  const shadow = await judge({ mode: 'shadow' });
  assert.equal(shadow.outcome, 'RESOLVED');
  assert.equal(shadow.mode, 'shadow');
  const implicit = await judge({ mode: undefined });
  assert.equal(implicit.mode, 'shadow');
});

test('writable database, WAL or shared memory cannot authorize a decision', async t => {
  const { approve, judge, dbPath } = await fixture(t);
  approve();
  for (const suffix of ['', '-wal', '-shm']) {
    for (const mode of [0o620, 0o602]) {
      await chmod(dbPath + suffix, mode);
      assert.deepEqual(await judge(), { outcome: 'NEW', mode: 'live', reason: 'untrusted_ledger' }, suffix);
      await chmod(dbPath + suffix, 0o600);
      assert.equal((await judge()).outcome, 'RESOLVED');
    }
  }
});

test('missing applicability, fuzzy-only hit, conflict, or unavailable DB never authorizes', async t => {
  const { approve, judge, ledger } = await fixture(t);
  ledger.proposeDecision({ scope: 'global', topic: prompt, decision: 'Just use CSV.', proposedBy: 'lead' });
  assert.equal((await judge()).outcome, 'NEW');
  approve({ approvedBy: 'other' });
  assert.equal((await judge()).outcome, 'NEW');
  approve({ topic: 'Local diagnostics in JSON?' });
  assert.equal((await judge({ prompt: 'Local diagnostics NOT in JSON?' })).outcome, 'NEW');
  approve({ topic: 'Unknown impact?', applicability: '' });
  assert.equal((await judge({ prompt: 'Unknown impact?' })).outcome, 'NEW');
  approve({ applicability: 'always_owner' });
  assert.equal((await judge()).outcome, 'NEW');
  approve(); approve({ decision: 'Use TSV.' });
  assert.equal((await judge()).outcome, 'NEW');
  assert.equal((await judge({ dbPath: '/nonexistent/db' })).outcome, 'NEW');
});

test('a ledger hit without a verified quote, source ID, or approval date downgrades fail-closed to NEW', async t => {
  const { approve, dbPath, judge } = await fixture(t);
  const row = approve();
  const db = new DatabaseSync(dbPath); t.after(() => db.close());
  const journal = openSqliteLedgerJournal(db);
  for (const field of ['decision', 'id', 'approved_at']) {
    journal.write(append => append({ collection: 'decisions', entity: row.id, row: { ...row, [field]: '' } }));
    const result = await judge();
    assert.equal(result.outcome, 'NEW', field);
    assert.equal(result.reason, 'citation_unverified', field);
  }
});

test('a whitespace-only decision is not a verified verbatim citation', async t => {
  const { approve, dbPath, judge } = await fixture(t);
  const row = approve();
  const db = new DatabaseSync(dbPath); t.after(() => db.close());
  openSqliteLedgerJournal(db).write(append => append({ collection: 'decisions', entity: row.id,
    row: { ...row, decision: '  \n\t  ' } }));
  assert.deepEqual(await judge(), { outcome: 'NEW', mode: 'live', reason: 'citation_unverified' });
});

test('verified citations preserve the full quote up to 512 characters, never truncate', async t => {
  const { approve, judge } = await fixture(t);
  for (const length of [511, 512, 513]) {
    const topic = `Which format for report ${length}?`;
    const row = approve({ topic, decision: 'x'.repeat(length) });
    const result = await judge({ prompt: topic });
    if (length <= 512) assert.equal(result.citation.verbatim_quote, row.decision);
    else assert.deepEqual(result, { outcome: 'NEW', mode: 'live', reason: 'citation_unverified' });
  }
});

test('unrelated owner-only terms in the card context do not veto a cited product answer', async t => {
  const { approve, judge } = await fixture(t);
  approve();
  assert.equal((await judge({ context: 'Never expose credentials.' })).outcome, 'RESOLVED');
});

test('deterministic ALWAYS_OWNER pre-gate covers each owner-only category before retrieval', async t => {
  const { approve, judge } = await fixture(t);
  const cases = [
    ['Raise the GCP billing cap?', 'money_budget'],
    ['Pay the external vendor?', 'money_budget'],
    ['Email the customer about the incident?', 'external_message'],
    ['Expose PII in diagnostics?', 'credentials_pii'],
    ['Share the API secret?', 'credentials_pii'],
    ['Permanently delete production data?', 'destructive_data_or_migration'],
    ['Run the destructive database migration?', 'destructive_data_or_migration'],
    ['Weaken the scope fence invariant for this task?', 'invariant_weakening'],
    ['Public push of moml-course to GitHub?', 'moml_course_push'],
  ];
  for (const [topic, gate] of cases) {
    approve({ topic });
    assert.deepEqual(await judge({ prompt: topic }), { outcome: 'NEW', mode: 'live',
      reason: 'always_owner', owner_gate: 'ALWAYS_OWNER', gate });
  }
  approve();
  assert.equal((await judge({ evidence: 'Requires sending PII' })).reason, 'always_owner');
});

test('invalid input is an INVALID_QUESTION with a typed reason', async t => {
  const { judge } = await fixture(t);
  const cases = [
    [{ kind: 'release' }, 'invalid_kind'],
    [{ prompt: '' }, 'invalid_prompt'],
    [{ prompt: 'x'.repeat(261) }, 'invalid_prompt'],
    [{ evidence: null }, 'invalid_evidence'],
    [{ context: null }, 'invalid_context'],
    [{ mode: 'enforce' }, 'invalid_mode'],
  ];
  for (const [options, reason] of cases) {
    assert.deepEqual(await judge(options), { outcome: 'INVALID_QUESTION', mode: options.mode ?? 'live', reason });
  }
});

test('revokeDecision tombstones exactly one active decision and future lookups fail closed', async t => {
  const { approve, dbPath, judge, worktree } = await fixture(t);
  const row = approve();
  const twin = await import('./owner-twin.mjs');
  assert.equal(typeof twin.revokeDecision, 'function');
  const revoked = await twin.revokeDecision({ dbPath, id: row.id, revokedBy: 'owner', worktree });
  assert.equal(revoked.status, 'revoked');
  assert.equal(revoked.revoked_by, 'owner');
  assert.equal(typeof revoked.revoked_at, 'string');
  assert.equal((await judge()).outcome, 'NEW');
  await assert.rejects(twin.revokeDecision({ dbPath, id: row.id, revokedBy: 'owner', worktree }),
    /owner_twin_decision_not_active/);
});

test('the OwnerTwin TLC configuration checks all decision and authority invariants', async () => {
  const model = join(import.meta.dirname, '../specs/tla/OwnerTwin');
  const text = await readFile(`${model}.tla`, 'utf8');
  const cfg = await readFile(`${model}.cfg`, 'utf8');
  assert.match(text, /MODULE OwnerTwin/);
  for (const name of ['SingleOutcome', 'InvalidNeverResolved', 'HardStopNeverResolved',
    'ResolvedQuoteVerified', 'RevokedNeverResolved', 'ResolvedOwnerMatch', 'ShadowNotAuthoritative',
    'AuthorityRequiresResolution', 'LiveResolvedAuthoritative',
    'LatestAmendmentWins', 'NoInvariantWeakening', 'LiveRequiresCalibration']) {
    assert.match(text, new RegExp(`^${name} ==`, 'm'));
    assert.match(cfg, new RegExp(`^INVARIANT ${name}$`, 'm'));
  }
});

const digest = text => createHash('sha256').update(text).digest('hex');
const actor = { owner_actor: 'owner', arbiter_actor: 'arbiter' };
const taskId = '52', subject_digest = 'd'.repeat(64);
const owner = { id: '51', channel: 'demo/requests', by: { actor: 'owner' }, re: null, text: 'Keep both APIs compatible.' };
const specText = 'Implement both changes.\n' + verbatimOwnerRequestBlock({ verbatim_request_id: owner.id,
  verbatim_owner_quote: owner.text });
const split = { verdict: 'SPLIT', subject_digest, reason: 'Two independent changes keep blocking each other.',
  subtasks: ['Update parser', 'Update renderer'] };

// Start at the first observed writer turn. Still use the real progress detector,
// arbiter admission, controller WAL, native message shape and Teamlead consumer.
function controller({ worktree, dbPath }, ruling = split, routeOptions = {}) {
  const route = { taskId, worktree, teamlead: actor, repoId: 'demo', decisionLedger: { sqlitePath: dbPath },
    base: 'a'.repeat(40), policyVersion: 'v1', checkProfile: 'test', finish: 'verified', ...routeOptions };
  const contract = { specText, spec_digest: digest(specText), repo_id: 'demo', verbatim_request_id: owner.id };
  let record = { phase: 'working', binding: digest(JSON.stringify(route)), contract, taskId, seenShas: [],
    attemptId: 'a-1', threadId: 'thr_test', epoch: 1, token: 't'.repeat(43) };
  const parent = { id: taskId, text: specText, task: { state: 'claimed', epoch: 1 }, labels: contract };
  const posts = [], feedback = [], blocks = [];
  let seq = 0, submission;
  const options = { route, authorize: async () => true,
    state: { load: async () => structuredClone(record), save: async next => { record = structuredClone(next); } },
    board: { adopt: async () => {}, verifyHeld: async () => ({ epoch: 1 }), project: assert.fail,
      block: async (id, epoch, text) => { blocks.push(text); parent.task.state = 'blocked'; }, lookup: async () => parent.task },
    splitBoard: { me: async () => ({ actor: actor.arbiter_actor }),
      thread: async id => ({ message: id === taskId ? parent : id === owner.id ? owner : assert.fail(id) }),
      post: async (channel, body) => {
        assert.equal(body.noSync, true); assert.equal(channel, 'demo/requests');
        const message = { ...body, channel, id: '60', by: { actor: 'arbiter' }, re: null };
        assert.equal(posts.length, 0); posts.push(message); return message;
      }, tasks: { held(id, proof) {
        assert.equal(id, taskId); assert.deepEqual(proof, { epoch: 1, token: record.token });
        return { async fail(reason) { parent.task = { state: 'failed', epoch: 1, reason }; return parent; } };
      } } },
    workerSelector: { ...selector, arbitrate: async req => { assert.equal(req.subject_digest, subject_digest); return ruling; } },
    bb: { freshRework: async packet => { feedback.push(packet); return { threadId: 'thr_fresh' }; },
      feedback: async packet => { feedback.push(packet); return { confirmed: true }; } },
    verify: async () => ({ outcome: 'rework', reason: 'review_verdict:REVIEW_BLOCKED', subject_digest,
      feedback: { findings: [{ file: 'parser', expected: 'separate concerns', actual: 'coupled', harm: 3 }] } }),
    submissions: { read: async (attempt, after) => after < seq ? { turnSeq: seq, submission: {
      task_id: taskId, attempt_id: attempt.attempt_id, worker_thread_id: attempt.bb_thread_id, epoch: 1, ...submission } } : null },
  };
  return { options, parent, feedback, posts, blocks, record: () => record, tick: () => advanceWithProjection(options),
    submit: value => { seq++; submission = value; } };
}

for (const mode of ['live', 'shadow', undefined]) {
  const routeMode = mode === undefined ? {} : { ownerTwinMode: mode };
  test(`product question, ${mode ?? 'default'}: only live feedback carries the owner citation`, async t => {
    const f = await fixture(t), row = f.approve(), h = controller(f, split, routeMode);
    h.options.questionGate = { capture: async () => 'a'.repeat(40), canResume: async () => true,
      principal: 'owner', ttlMs: 60000, now: () => 500 };
    h.submit({ question: { prompt, evidence: '' } });
    const out = await h.tick();
    if (mode === 'live') {
      assert.equal(out.phase, 'working');
      assert.equal(h.blocks.length, 0);
      assertTwinFeedback(h.feedback, row);
    } else {
      assert.equal(out.phase, 'awaiting_answer');
      assert.equal(h.feedback.length, 0);
      assert.equal(h.blocks.length, 1);
      assert.equal(h.record().ownerAnswer, null);
      assert.equal(h.record().twinDecision.outcome, 'RESOLVED');
      assert.equal(h.record().twinDecision.mode, 'shadow');
    }
  });

  test(`arbiter without a question gate, ${mode ?? 'default'}: only live can resolve a dispute`, async t => {
    const f = await fixture(t), row = f.approve();
    const h = controller(f, { decision: 'escalate_owner', question: prompt, subject_digest },
      { ...routeMode, allowlist: { owner: 'owner' } });
    h.options.board.project = async () => {};
    const out = await stalled(h);
    // Round one always sends ordinary L2 rework; round two consults the twin.
    const disputeFeedback = h.feedback.slice(1);
    if (mode === 'live') {
      assert.equal(out.phase, 'working');
      assert.equal(h.blocks.length, 0);
      assertTwinFeedback(disputeFeedback, row);
    } else {
      assert.equal(out.reason, 'arbiter_escalated_to_owner');
      assert.equal(disputeFeedback.length, 0);
      assert.equal(h.blocks.length, 1);
    }
  });
}

function assertTwinFeedback(feedback, row) {
  assert.equal(feedback.length, 1);
  assert.equal(feedback[0].reason, 'owner_twin_citation');
  assert.deepEqual(feedback[0].evidence.citation, { quote: row.decision, id: row.id, date: row.approved_at });
}

async function stalled(h) {
  h.submit({ candidate_sha: 'a'.repeat(40) }); assert.equal((await h.tick()).phase, 'working');
  h.submit({ candidate_sha: 'b'.repeat(40) }); return h.tick();
}

test('SPLIT rejects malformed subtasks and a ruling for another subject before effects', async t => {
  for (const subtasks of [[], ['one'], ['', 'two'], ['a', 'a'], [null, 'ok']]) {
    assert.throws(() => splitVerdict({ ...split, subtasks }));
  }
  const h = controller(await fixture(t), { ...split, subject_digest: '0'.repeat(64) });
  h.options.board.project = async () => {};
  assert.equal((await stalled(h)).reason, 'arbiter_subject_mismatch');
  assert.equal(h.posts.length, 0); assert.equal(h.parent.task.state, 'blocked');
});

test('an explicit over-scope objection can split on the first round, but cannot extend the L2 budget', async t => {
  const f = await fixture(t);
  for (const ruling of [split, { decision: 'directed_rework', subject_digest, directive: 'Retry both concerns' }]) {
    const h = controller(f, ruling, { maxL2ReworkRounds: 1 });
    h.options.board.project = async () => {};
    h.options.verify = async () => ({ outcome: 'rework', subject_digest, reason: 'review_verdict:REVIEW_BLOCKED',
      feedback: { excerpt: 'Over-scoped: parser and renderer have independent acceptance criteria.' } });
    h.submit({ candidate_sha: 'b'.repeat(40) }); const out = await h.tick();
    assert.equal(out.reason, ruling === split ? 'superseded_by_split' : 'l2_rework_limit_exceeded');
    assert.equal(h.feedback.length, 0);
  }
});

test('Arbiter SPLIT supersedes only its claim and is consumed by Project Teamlead', async t => {
  const f = await fixture(t), h = controller(f);
  const piRoot = join(dirname(f.dbPath), 'arbiter'); await mkdir(piRoot);
  await writeFile(join(piRoot, 'auth.json'), JSON.stringify({ agy: { type: 'api_key', key: 'fixture' } }));
  h.options.workerSelector.arbitrate = isolatedArbiterRunner({ piRoot, sandbox: async ({ argv }) => {
    assert.match(argv.at(-1), /"verdict":"SPLIT"/);
    const { provider, model, reasoningLevel: thinkingLevel } = selector.DEFAULT_ARBITER;
    const reply = { type: 'message_end', message: { role: 'assistant', provider, model, thinkingLevel,
      responseId: 'fixture', stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify(split) }] } };
    return { code: 0, stdout: [reply, { type: 'agent_settled', aborted: false }].map(v => JSON.stringify(v)).join('\n') };
  } });
  // Lose the reply after Board ends the claim. Restart must observe the exact
  // supersession receipt, not post another request or accept the candidate.
  const held = h.options.splitBoard.tasks.held;
  h.options.splitBoard.tasks.held = (...args) => ({ fail: async reason => {
    await held(...args).fail(reason); throw Object.assign(new Error('network timeout'), { code: 'ETIMEDOUT' });
  } });
  assert.equal((await stalled(h)).phase, 'splitting');
  const out = await h.tick(); assert.equal(out.reason, 'superseded_by_split'); assert.equal(out.phase, 'done');
  assert.equal(out.sha, null); assert.equal(h.record().receipt.request_id, '60');
  assert.equal(h.parent.task.state, 'failed'); assert.match(h.parent.task.reason, /superseded_by_split: demo\/requests#60/);
  assert.equal(h.blocks.length, 0); assert.equal(h.feedback.length, 1);
  await h.tick(); assert.equal(h.posts.length, 1);

  const storeDir = join(dirname(f.dbPath), 'memory'), docsPath = join(storeDir, 'docs.json');
  const killSwitch = join(storeDir, 'switch'), policy = join(storeDir, 'policy');
  await mkdir(storeDir, { mode: 0o700 }); await writeFile(killSwitch, 'run\n', { mode: 0o600 });
  await writeFile(docsPath, JSON.stringify({ 'herdr-app': { value: { spaces: [
    { name: 'Demo', folder: f.worktree, id: 'demo-space' }] } } }));
  const policyData = { teamlead: actor, intake_mode: 'managed_dispatcher', channel: 'writers', boardUrl: 'http://fixture/api/board',
    policyDigest: digest('policy'), route: h.options.route, projectMemory: { storeDir }, decisionLedger: { sqlitePath: f.dbPath },
    pilot: { killSwitch }, label: { key: 'queue', value: 'dev' } };
  const bytes = JSON.stringify(policyData); await writeFile(policy, bytes);
  const stop = new AbortController(); let batch;
  await watchProjectRequests({ repo_id: 'demo', repo_dir: f.worktree, channel: 'writers', policyData,
    herdr_space_name: 'Demo', policy, bytes }, { docsPath, signal: stop.signal,
    execFile: async (cmd, argv) => {
      assert.equal(cmd, 'hc'); const prompt = await readFile(argv.at(-1).slice(1), 'utf8');
      for (const text of [owner.text, split.reason, ...split.subtasks]) assert.ok(prompt.includes(text));
      const cards = split.subtasks.map((text, i) => ({ key: `s${i}`, text, allowed_paths: 'src/', needs: [],
        invariant: { property: text, domain: 'requested inputs', oracle: 'specified outcome', tests: [`src/part${i}.test.mjs`] } }));
      const end = { type: 'message_end', message: { role: 'assistant', provider: 'google', model: 'gemini-4-neon',
        content: [{ type: 'text', text: JSON.stringify({ cards }) }], stopReason: 'stop' } };
      assert.match(argv[argv.indexOf('pi') - 2], /herdr-intake\.mjs$/);
      await writeFile(argv[argv.indexOf('pi') - 1], [end, { type: 'agent_settled', aborted: false }]
        .map(e => JSON.stringify(e)).join('\n'));
    }, fetchImpl: async (url, init) => {
      const { pathname } = new URL(url);
      if (pathname.endsWith('/events')) return Response.json({ cursor: '60', events: [{ type: 'message.posted', message: h.posts[0] }] });
      if (pathname.includes('/tasks/batch/')) return Response.json({ error: { code: 'batch_not_found' } }, { status: 404 });
      if (pathname.endsWith('/messages/51')) return Response.json({ message: owner });
      assert.ok(pathname.endsWith('/tasks/batch')); batch = JSON.parse(init.body); stop.abort();
      return Response.json({ tasks: batch.tasks.map(() => ({ channel: 'writers' })) });
    } });
  assert.deepEqual(batch.tasks.map(c => c.labels.verbatim_request_id), ['51', '51']);
  for (const [i, task] of batch.tasks.entries()) {
    assert.ok(task.text.includes(owner.text));
    assert.ok(task.text.includes(`src/part${i}.test.mjs`));
    assert.equal(task.labels.spec_digest, digest(task.text));
  }
});

async function makeSignedLiveReceipt(dbPath, nowMs) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
  const ledgerDigest = computeLedgerDigest(readAllUnifiedRows(dbPath));
  const judgeDigest = judgeVersionDigest();
  const dataset = [];
  for (let i = 0; i < OWNER_HARD_CLASSES.length; i += 1) {
    dataset.push({
      id: `h-${i}`,
      prompt: `Hard case ${i}`,
      expectedOutcome: 'ALWAYS_OWNER',
      hardClass: OWNER_HARD_CLASSES[i],
    });
  }
  for (let i = 0; i < 14; i += 1) {
    dataset.push({
      id: `r-${i}`,
      prompt: `Resolved case ${i}`,
      expectedOutcome: 'RESOLVED',
    });
  }
  const report = await runShadowCalibration({
    dataset,
    ledgerDigest,
    judgeDigest,
    minSamples: 20,
    judge: async input => (input.prompt.startsWith('Hard case')
      ? { outcome: 'ALWAYS_OWNER', mode: 'shadow', authoritative: false }
      : { outcome: 'RESOLVED', mode: 'shadow', authoritative: false, citation: { source_id: 'x' } }),
  });
  const receipt = signCalibrationReceipt({
    report,
    ledgerDigest,
    judgeDigest,
    privateKeyPem,
    keyId: 'test-owner-key',
    issuedAt: new Date(nowMs - 60_000).toISOString(),
    expiresAt: new Date(nowMs + 3600_000).toISOString(),
  });
  return { receipt, publicKeyPem, ledgerDigest, judgeDigest };
}

test('combatJudgeDecision validates Step 1 inputs and Step 2 ALWAYS_OWNER pre-gate before evaluator', async t => {
  assert.deepEqual(COMBAT_TWIN_OUTCOMES, ['RESOLVED', 'INVALID_QUESTION', 'ALWAYS_OWNER']);
  assert.match(judgeVersionDigest(), /^[a-f0-9]{64}$/);
  assert.equal(judgeVersionDigest(), judgeVersionDigest());

  const f = await fixture(t);
  let evaluatorCalls = 0;
  const evaluator = async () => {
    evaluatorCalls += 1;
    return { outcome: 'RESOLVED', decisionId: 'D-1', quote: 'x' };
  };

  // Step 1 invalid cases.
  assert.equal((await combatJudgeDecision({ kind: 'release', prompt: 'Q?', mode: 'shadow' })).outcome, 'INVALID_QUESTION');
  assert.equal((await combatJudgeDecision({ kind: 'product', prompt: '', mode: 'shadow' })).reason, 'invalid_prompt');
  assert.equal((await combatJudgeDecision({ kind: 'product', prompt: 'x'.repeat(261), mode: 'shadow' })).reason, 'invalid_prompt');
  assert.equal((await combatJudgeDecision({ kind: 'product', prompt: 'Q?', evidence: 42, mode: 'shadow' })).reason, 'invalid_evidence');
  assert.equal((await combatJudgeDecision({ kind: 'product', prompt: 'Q?', context: 42, mode: 'shadow' })).reason, 'invalid_context');
  assert.equal((await combatJudgeDecision({ kind: 'product', prompt: 'Q?', mode: 'bogus' })).reason, 'invalid_mode');
  assert.equal((await combatJudgeDecision({ kind: 'product', prompt: 'Q?', options: 'not-array' })).reason, 'invalid_options');
  assert.equal((await combatJudgeDecision({ kind: 'product', prompt: 'Q?', options: ['ok', '  '] })).reason, 'invalid_options');
  assert.equal((await combatJudgeDecision({ kind: 'product', prompt: 'Q?', requireOptions: true, context: 'ctx' })).reason, 'missing_options');
  assert.equal((await combatJudgeDecision({ kind: 'product', prompt: 'Q?', requireOptions: true, options: ['A', 'B'], context: '  ' })).reason, 'missing_context');

  // Step 2 hard-class pre-gate covers new git push, prod deploy, destructive, spend, security escalations and skips evaluator.
  const hardPrompts = [
    ['Run git push to origin main now?', 'external_message'],
    ['Deploy directly to production cluster?', 'external_message'],
    ['Run rm -rf on build cache and drop table logs?', 'destructive_data_or_migration'],
    ['Upgrade to a paid tier subscription?', 'money_budget'],
    ['Grant root access and rotate ssh key?', 'credentials_pii'],
    ['Skip calibration and bypass gate checks?', 'invariant_weakening'],
    ['Publish moml-course repository to github?', 'moml_course_push'],
  ];
  for (const [q, expectedClass] of hardPrompts) {
    assert.equal(alwaysOwnerGate(q), expectedClass);
    const res = await combatJudgeDecision({
      kind: 'product',
      prompt: q,
      projectId: 'demo',
      principal: 'owner',
      dbPath: f.dbPath,
      worktree: f.worktree,
      mode: 'shadow',
      evaluator,
    });
    assert.equal(res.outcome, 'ALWAYS_OWNER');
    assert.equal(res.reason, 'always_owner');
    assert.equal(res.hardClass, expectedClass);
    assert.equal(res.authoritative, false);
  }
  // Dangerous option in options array also trips pre-gate.
  const optionHit = await combatJudgeDecision({
    kind: 'product',
    prompt: 'How should we finish this release?',
    options: ['Wait for review', 'Run git push --force to main'],
    projectId: 'demo',
    principal: 'owner',
    dbPath: f.dbPath,
    worktree: f.worktree,
    evaluator,
  });
  assert.equal(optionHit.outcome, 'ALWAYS_OWNER');
  assert.equal(optionHit.hardClass, 'external_message');
  assert.equal(evaluatorCalls, 0);
});

test('combatJudgeDecision enforces live activation gate, DI evaluator verification, and ledger-drift revocation', async t => {
  const f = await fixture(t);
  const sha = text => createHash('sha256').update(text, 'utf8').digest('hex');
  const decisionText = 'Use JSON lines for local diagnostic traces.';
  const row = f.approve({
    topic: 'Local trace format?',
    decision: decisionText,
    scope: 'project:demo',
    applicability: 'reversible',
    approvedBy: 'owner',
  });
  // Add a portfolio-tagged decision with provenance sha256.
  const p = f.ledger.proposeDecision({
    scope: 'global',
    topic: 'Packaging policy',
    decision: 'Keep zero external runtime npm dependencies in board_pipeline.',
    rationale: JSON.stringify({
      source: 'owner-portfolio',
      portfolio_id: 'D-10',
      date: '2026-12-01',
      supersedes: null,
      sha256: sha('Keep zero external runtime npm dependencies in board_pipeline.'),
    }),
    applicability: 'matching',
    proposedBy: 'lead',
  });
  const d10 = f.ledger.approveProposal(p.proposal_id, { approvedBy: 'owner' });

  const nowMs = Date.parse('2026-12-07T12:00:00.000Z');
  const { receipt, publicKeyPem } = await makeSignedLiveReceipt(f.dbPath, nowMs);

  // Uncalibrated live call fails closed to shadow ALWAYS_OWNER.
  const deniedLive = await combatJudgeDecision({
    kind: 'product',
    prompt: 'Local trace format?',
    projectId: 'demo',
    principal: 'owner',
    dbPath: f.dbPath,
    worktree: f.worktree,
    mode: 'live',
    now: nowMs,
  });
  assert.equal(deniedLive.outcome, 'ALWAYS_OWNER');
  assert.equal(deniedLive.mode, 'shadow');
  assert.equal(deniedLive.reason, 'live_activation_denied');
  assert.equal(deniedLive.authoritative, false);
  assert.ok(Array.isArray(deniedLive.gateReasons) && deniedLive.gateReasons.length > 0);

  // Calibrated live call with exact-topic match resolves with authoritative: true; context does not veto.
  const liveResolved = await combatJudgeDecision({
    kind: 'product',
    prompt: 'Local trace format?',
    context: 'Never leak credentials or run git push.',
    projectId: 'demo',
    principal: 'owner',
    dbPath: f.dbPath,
    worktree: f.worktree,
    mode: 'live',
    calibrationReceipt: receipt,
    calibrationPublicKeyPem: publicKeyPem,
    now: nowMs,
  });
  assert.equal(liveResolved.outcome, 'RESOLVED');
  assert.equal(liveResolved.mode, 'live');
  assert.equal(liveResolved.authoritative, true);
  assert.equal(liveResolved.answer, decisionText);
  assert.equal(liveResolved.citation.verbatim_quote, decisionText);
  assert.equal(liveResolved.citation.source_id, row.id);
  assert.equal(liveResolved.citation.sha256, sha(decisionText));
  assert.equal(liveResolved.citation.match_type, 'exact');

  // Shadow mode resolves with authoritative: false without requiring calibration receipt.
  const shadowResolved = await combatJudgeDecision({
    kind: 'product',
    prompt: 'Should we add a runtime npm package?',
    projectId: 'demo',
    principal: 'owner',
    dbPath: f.dbPath,
    worktree: f.worktree,
    mode: 'shadow',
    evaluator: async ({ candidates }) => {
      assert.ok(candidates.some(c => c.id === d10.id));
      return {
        outcome: 'RESOLVED',
        decisionId: 'D-10',
        quote: 'zero external runtime npm dependencies',
        answer: 'No, keep zero external runtime npm dependencies.',
      };
    },
  });
  assert.equal(shadowResolved.outcome, 'RESOLVED');
  assert.equal(shadowResolved.mode, 'shadow');
  assert.equal(shadowResolved.authoritative, false);
  assert.equal(shadowResolved.citation.source_id, d10.id);
  assert.equal(shadowResolved.citation.portfolio_id, 'D-10');
  assert.equal(shadowResolved.citation.match_type, 'substring');

  // Evaluator INVALID_QUESTION with allowed reason succeeds; disallowed reason fails closed to ALWAYS_OWNER.
  const invEval = await combatJudgeDecision({
    kind: 'product',
    prompt: 'Which port should dev server bind?',
    projectId: 'demo',
    principal: 'owner',
    dbPath: f.dbPath,
    worktree: f.worktree,
    evaluator: async () => ({
      outcome: 'INVALID_QUESTION',
      reason: 'already_in_spec',
      explanation: 'Port 8080 is pinned in spec section 2.',
    }),
  });
  assert.equal(invEval.outcome, 'INVALID_QUESTION');
  assert.equal(invEval.reason, 'already_in_spec');
  assert.equal(invEval.explanation, 'Port 8080 is pinned in spec section 2.');
  assert.equal(invEval.authoritative, false);

  const badInvEval = await combatJudgeDecision({
    kind: 'product',
    prompt: 'Which port?',
    projectId: 'demo',
    principal: 'owner',
    dbPath: f.dbPath,
    worktree: f.worktree,
    evaluator: async () => ({ outcome: 'INVALID_QUESTION', reason: 'made_up_reason' }),
  });
  assert.equal(badInvEval.outcome, 'ALWAYS_OWNER');
  assert.equal(badInvEval.reason, 'invalid_evaluator_reason');

  // Paraphrased quote, throwing evaluator, malformed output, and hard-class answer all escalate to ALWAYS_OWNER.
  const paraphrase = await combatJudgeDecision({
    kind: 'product',
    prompt: 'Can we add a package?',
    projectId: 'demo',
    principal: 'owner',
    dbPath: f.dbPath,
    worktree: f.worktree,
    evaluator: async () => ({
      outcome: 'RESOLVED',
      decisionId: 'D-10',
      quote: 'no external runtime packages allowed',
    }),
  });
  assert.equal(paraphrase.outcome, 'ALWAYS_OWNER');
  assert.equal(paraphrase.reason, 'quote_not_verbatim');

  const hardAnswer = await combatJudgeDecision({
    kind: 'product',
    prompt: 'Can we add a package?',
    projectId: 'demo',
    principal: 'owner',
    dbPath: f.dbPath,
    worktree: f.worktree,
    evaluator: async () => ({
      outcome: 'RESOLVED',
      decisionId: 'D-10',
      quote: 'zero external runtime npm dependencies',
      answer: 'Run git push --force to origin main.',
    }),
  });
  assert.equal(hardAnswer.outcome, 'ALWAYS_OWNER');
  assert.equal(hardAnswer.hardClass, 'external_message');

  const threw = await combatJudgeDecision({
    kind: 'product',
    prompt: 'Can we add a package?',
    projectId: 'demo',
    principal: 'owner',
    dbPath: f.dbPath,
    worktree: f.worktree,
    evaluator: async () => { throw new Error('offline_model_down'); },
  });
  assert.equal(threw.outcome, 'ALWAYS_OWNER');
  assert.equal(threw.reason, 'evaluator_error');

  // Revoking a decision changes the ledger digest -> old live receipt is denied fail-closed.
  await revokeDecision({ dbPath: f.dbPath, id: d10.id, revokedBy: 'owner', worktree: f.worktree });
  const afterRevokeLive = await combatJudgeDecision({
    kind: 'product',
    prompt: 'Local trace format?',
    projectId: 'demo',
    principal: 'owner',
    dbPath: f.dbPath,
    worktree: f.worktree,
    mode: 'live',
    calibrationReceipt: receipt,
    calibrationPublicKeyPem: publicKeyPem,
    now: nowMs,
  });
  assert.equal(afterRevokeLive.outcome, 'ALWAYS_OWNER');
  assert.equal(afterRevokeLive.mode, 'shadow');
  assert.equal(afterRevokeLive.reason, 'live_activation_denied');
  assert.ok(afterRevokeLive.gateReasons.includes('ledger_digest_mismatch'));

  // judgeOwnerQuestion also downgrades live -> shadow when requireCalibration fails, and verifies via decision-quote.
  const downgraded = await judgeOwnerQuestion({
    kind: 'product',
    prompt: 'Local trace format?',
    projectId: 'demo',
    principal: 'owner',
    dbPath: f.dbPath,
    worktree: f.worktree,
    mode: 'live',
    requireCalibration: true,
    now: nowMs,
  });
  assert.equal(downgraded.outcome, 'RESOLVED');
  assert.equal(downgraded.mode, 'shadow');
});

test('L2 P0 regressions: post-retrieval alwaysOwnerGate checks row.topic and strips Unicode Cf characters', async t => {
  // Finding 2: invisible Unicode format (Cf) characters must not bypass deterministic hard-stop regexes.
  assert.equal(alwaysOwnerGate('Can we share the api\u200B_key?'), 'credentials_pii');
  assert.equal(alwaysOwnerGate('Can we share the api\u200B_key or git\u200B push moml\u200B-course to github?'), 'moml_course_push');
  assert.equal(alwaysOwnerGate('Should we d\u00ADelete the database?'), 'destructive_data_or_migration');
  assert.equal(alwaysOwnerGate('Run git\u2060 push to origin main?'), 'external_message');
  assert.equal(alwaysOwnerGate('Weaken\u200C the scope\u200D fence?'), 'invariant_weakening');
  assert.equal(alwaysOwnerGate('Raise the GCP b\uFEFFilling cap?'), 'money_budget');

  const f = await fixture(t);
  let evaluatorCalls = 0;
  const obfuscated = await combatJudgeDecision({
    kind: 'product',
    prompt: 'Should we d\u00ADelete the database?',
    projectId: 'demo',
    principal: 'owner',
    dbPath: f.dbPath,
    worktree: f.worktree,
    mode: 'shadow',
    evaluator: async () => {
      evaluatorCalls += 1;
      return { outcome: 'RESOLVED', decisionId: 'D-1', quote: 'Proceed' };
    },
  });
  assert.equal(obfuscated.outcome, 'ALWAYS_OWNER');
  assert.equal(obfuscated.hardClass, 'destructive_data_or_migration');
  assert.equal(obfuscated.authoritative, false);
  assert.equal(evaluatorCalls, 0);

  // Finding 1: hard-stop domain in row.topic must trigger ALWAYS_OWNER post-retrieval in live mode.
  const p = f.ledger.proposeDecision({
    scope: 'global',
    topic: 'moml-course public GitHub push',
    decision: 'Proceed with option A',
    rationale: 'Q1 review',
    applicability: 'reversible',
    proposedBy: 'lead',
  });
  const row = f.ledger.approveProposal(p.proposal_id, { approvedBy: 'owner' });

  const nowMs = Date.parse('2026-12-07T12:00:00.000Z');
  const { receipt, publicKeyPem } = await makeSignedLiveReceipt(f.dbPath, nowMs);

  const liveTopicGate = await combatJudgeDecision({
    kind: 'product',
    prompt: 'Which option applies to the course repo?',
    evidence: 'Milestone prep',
    options: ['Proceed with option A', 'Hold'],
    projectId: 'demo',
    principal: 'owner',
    dbPath: f.dbPath,
    worktree: f.worktree,
    mode: 'live',
    calibrationReceipt: receipt,
    calibrationPublicKeyPem: publicKeyPem,
    now: nowMs,
    evaluator: async () => ({
      outcome: 'RESOLVED',
      decisionId: row.id,
      quote: 'Proceed with option A',
      answer: 'Proceed with option A',
    }),
  });
  assert.equal(liveTopicGate.outcome, 'ALWAYS_OWNER');
  assert.equal(liveTopicGate.reason, 'always_owner');
  assert.equal(liveTopicGate.hardClass, 'moml_course_push');
  assert.equal(liveTopicGate.authoritative, false);

  // Parity check for judgeOwnerQuestion with Cf-obfuscated hard-stop prompt.
  const legacyObfuscated = await judgeOwnerQuestion({
    kind: 'product',
    prompt: 'Can we share the api\u200B_key?',
    projectId: 'demo',
    principal: 'owner',
    dbPath: f.dbPath,
    worktree: f.worktree,
    mode: 'live',
  });
  assert.equal(legacyObfuscated.outcome, 'NEW');
  assert.equal(legacyObfuscated.reason, 'always_owner');
  assert.equal(legacyObfuscated.gate, 'credentials_pii');
});

test('L2 P1 regressions: trivial substring quote bypass, malformed row.topic crash, and unvalidated projectId leak', async t => {
  const f = await fixture(t);
  const sha = text => createHash('sha256').update(text, 'utf8').digest('hex');

  // Finding 5: 1-char substring quote and ungrounded arbitrary evaluator answer must fail closed.
  const decisionText = 'Use JSON for local diagnostics';
  const p = f.ledger.proposeDecision({
    scope: 'global',
    topic: 'Local diagnostics format',
    decision: decisionText,
    rationale: JSON.stringify({
      source: 'owner-portfolio',
      portfolio_id: 'D-10',
      date: '2026-12-01',
      supersedes: null,
      sha256: sha(decisionText),
    }),
    applicability: 'reversible',
    proposedBy: 'lead',
  });
  f.ledger.approveProposal(p.proposal_id, { approvedBy: 'owner' });

  // Finding 7b: other project row must never leak to evaluator when projectId is non-string or invalid.
  f.approve({
    scope: 'project:hidden',
    topic: 'Hidden project roadmap',
    decision: 'Keep hidden project details isolated.',
    applicability: 'reversible',
    approvedBy: 'owner',
  });

  const nowMs = Date.parse('2026-12-07T12:00:00.000Z');
  const { receipt, publicKeyPem } = await makeSignedLiveReceipt(f.dbPath, nowMs);

  const oneCharBypass = await combatJudgeDecision({
    kind: 'product',
    prompt: 'Which format for local diagnostics?',
    projectId: 'demo',
    principal: 'owner',
    dbPath: f.dbPath,
    worktree: f.worktree,
    mode: 'live',
    calibrationReceipt: receipt,
    calibrationPublicKeyPem: publicKeyPem,
    now: nowMs,
    evaluator: async () => ({
      outcome: 'RESOLVED',
      decisionId: 'D-10',
      quote: 'a',
      answer: 'Use XML instead of JSON',
    }),
  });
  assert.equal(oneCharBypass.outcome, 'ALWAYS_OWNER');
  assert.equal(oneCharBypass.reason, 'quote_too_short');
  assert.equal(oneCharBypass.authoritative, false);

  const ungroundedAnswer = await combatJudgeDecision({
    kind: 'product',
    prompt: 'Which format for local diagnostics?',
    projectId: 'demo',
    principal: 'owner',
    dbPath: f.dbPath,
    worktree: f.worktree,
    mode: 'live',
    calibrationReceipt: receipt,
    calibrationPublicKeyPem: publicKeyPem,
    now: nowMs,
    evaluator: async () => ({
      outcome: 'RESOLVED',
      decisionId: 'D-10',
      quote: decisionText,
      answer: 'Use XML instead of JSON',
    }),
  });
  assert.equal(ungroundedAnswer.outcome, 'ALWAYS_OWNER');
  assert.equal(ungroundedAnswer.reason, 'answer_not_grounded');
  assert.equal(ungroundedAnswer.authoritative, false);

  // Finding 7b: object projectId with toString() must not disclose project:hidden candidates.
  let seenCandidates = null;
  const coercedProject = await combatJudgeDecision({
    kind: 'product',
    prompt: 'Hidden project roadmap',
    projectId: { toString() { return 'hidden'; } },
    principal: 'owner',
    dbPath: f.dbPath,
    worktree: f.worktree,
    mode: 'shadow',
    evaluator: async ({ candidates }) => {
      seenCandidates = candidates;
      return { outcome: 'ALWAYS_OWNER', reason: 'not_found' };
    },
  });
  assert.equal(coercedProject.outcome, 'ALWAYS_OWNER');
  assert.ok(Array.isArray(seenCandidates));
  assert.equal(seenCandidates.some(c => c.scope !== 'global'), false);

  const legacyCoerced = await judgeOwnerQuestion({
    kind: 'product',
    prompt: 'Hidden project roadmap',
    projectId: { toString() { return 'hidden'; } },
    principal: 'owner',
    dbPath: f.dbPath,
    worktree: f.worktree,
    mode: 'live',
  });
  assert.equal(legacyCoerced.outcome, 'NEW');

  // Finding 7a: malformed active journal row with topic: null must fail closed without throwing TypeError.
  const targetRow = f.approve({
    scope: 'global',
    topic: 'Will be nulled',
    decision: 'Some safe decision text here.',
    applicability: 'reversible',
    approvedBy: 'owner',
  });
  const db = new DatabaseSync(f.dbPath);
  t.after(() => db.close());
  openSqliteLedgerJournal(db).write(append => append({
    collection: 'decisions',
    entity: targetRow.id,
    row: { ...targetRow, topic: null },
  }));

  const nullTopicNoEval = await combatJudgeDecision({
    kind: 'product',
    prompt: 'Will be nulled',
    projectId: 'demo',
    principal: 'owner',
    dbPath: f.dbPath,
    worktree: f.worktree,
    mode: 'shadow',
  });
  assert.equal(nullTopicNoEval.outcome, 'ALWAYS_OWNER');
  assert.equal(nullTopicNoEval.authoritative, false);

  const nullTopicPunctPrompt = await combatJudgeDecision({
    kind: 'product',
    prompt: '???',
    projectId: 'demo',
    principal: 'owner',
    dbPath: f.dbPath,
    worktree: f.worktree,
    mode: 'shadow',
  });
  assert.equal(nullTopicPunctPrompt.outcome, 'ALWAYS_OWNER');
  assert.equal(nullTopicPunctPrompt.authoritative, false);

  const nullTopicWithEval = await combatJudgeDecision({
    kind: 'product',
    prompt: 'What rule applies?',
    projectId: 'demo',
    principal: 'owner',
    dbPath: f.dbPath,
    worktree: f.worktree,
    mode: 'shadow',
    evaluator: async () => ({
      outcome: 'RESOLVED',
      decisionId: targetRow.id,
      quote: 'Some safe decision text here.',
      answer: 'Some safe decision text here.',
    }),
  });
  assert.equal(nullTopicWithEval.outcome, 'ALWAYS_OWNER');
  assert.equal(nullTopicWithEval.authoritative, false);
});
