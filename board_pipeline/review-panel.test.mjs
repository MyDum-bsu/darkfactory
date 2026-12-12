import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { compileDarkfactoryConfig } from './config-compiler.mjs';
import { createTriadRouter } from './run-adaptive.mjs';
import { deduplicateFindings, isolatedReviewPanelRunner, planHcPanel, planReviewPanel } from './review-panel.mjs';
import { isolatedNeonReviewRunner } from './neon-review.mjs';
import { isolatedDevinReviewRunner } from './devin-review.mjs';
import { DEEPSEEK_PI_CRITIC, DEVIN_ISOLATION, DEVIN_OPUS_CRITIC, DEVIN_SWE_CRITIC, isAgyReview, NEON_CRITIC, NEON_ISOLATION, OPUS_ARBITER, SOL_ARBITER, ZCODE_PI_CRITIC } from './review-policy.mjs';
import { DEFAULT_ARBITER, PRIMARY_WORKER } from './worker-selector.mjs';
import { executorFamily, isolatedPiReviewRunner, l2CriticRunners, ReviewDenied } from './review-runner.mjs';
import { agyStreamFixture, commitFile, neonFixture } from './review-test-fixture.mjs';

const ASTRA = { provider: 'openai', model: 'gpt-6.3-astra', reasoningLevel: 'medium' };
const roles = { executor: 'acp-devin/swe-2-high', arbiter: ASTRA };
const small = { changedLines: 300, blastRadius: { changedPaths: ['src/helper.js'], riskLevel: 'low' } };
const subject_digest = 'd'.repeat(64);
const binding = { task_id: '123', candidate_sha: 'a'.repeat(40), base_sha: 'b'.repeat(40),
  subject_digest, executor: roles.executor };
const panel = { reviewPanel: { mode: 'panel' } };
const bug = { severity: 'P1', file: 'sum.js', line: 3, expected: '4', actual: '5',
  red_sha: binding.candidate_sha, green_sha: binding.base_sha };
const soft = { ...bug, severity: 'P2', file: 'doc.md' };
const vote = (review, status = 'PASS', findings = []) => ({ status, findings,
  verdict: { PASS: 'REVIEW_OK', REWORK: 'REVIEW_BLOCKED', ESCALATE: 'REVIEW_ESCALATE' }[status],
  actual: review, task: binding.task_id, sha: binding.candidate_sha, subject_digest, tree_sha: 'c'.repeat(40),
  isolation: isAgyReview(review) ? NEON_ISOLATION : 'docker-ro-v1', checkpoint: '1'.repeat(32),
  transcript_file: 'reader.ndjson', transcript_sha256: '1'.repeat(64) });

test('policy: single, panel widths, and dynamic over both exact diff size and blast radius', () => {
  const plan = (policy, risk) => planReviewPanel({ ...roles, policy, risk });
  assert.deepEqual(plan({ mode: 'single' }, small), [NEON_CRITIC]);
  assert.throws(() => plan({ mode: 'single' }), /risk_missing/);
  for (const size of [2, 3]) {
    const seats = plan({ mode: 'panel', size });
    assert.equal(seats.length, size);
    assert.equal(new Set([...seats, roles.executor, roles.arbiter].map(executorFamily)).size, size + 2);
  }
  for (const changedLines of [0, 1, 300]) assert.deepEqual(plan({}, { ...small, changedLines }), [NEON_CRITIC]);
  assert.equal(plan({}, { ...small, changedLines: 301 }).length, 2);
  assert.equal(plan({ mode: 'single' }, { ...small, changedLines: 301 }).length, 2);
  for (const path of ['board_pipeline/controller.mjs', 'board_pipeline/tamper-gate.mjs', 'pkg/security/filter.js',
    'db/001-rls.sql', 'auth/token.ts', 'src/audio/dsp/core.c']) {
    assert.equal(plan({}, { ...small, blastRadius: { ...small.blastRadius, changedPaths: [path] } }).length, 2, path);
  }
  assert.equal(plan({}, { ...small, blastRadius: { ...small.blastRadius, riskLevel: 'high' } }).length, 2);
  assert.throws(() => plan({}), /risk_missing/);
  for (const policy of [null, [], { mode: 'sometimes' }, { size: 4 }, { mode: null }]) {
    assert.throws(() => plan(policy, small), /policy_invalid/);
  }
});

test('Fusion panel excludes both executor families when selecting extra seats', () => {
  const model = 'fusion-gpt-6-2-sol-medium-sidekick-swe-2-medium';
  const cognition = { provider: 'cognition', model: 'swe-2-high' };
  for (const executor of [{ provider: 'acp-devin', model }, `acp-devin/${model}`]) {
    const plan = { executor, primary: NEON_CRITIC, arbiter: OPUS_ARBITER, policy: { mode: 'panel', size: 2 } };
    assert.deepEqual(planReviewPanel(plan).map(executorFamily), ['google', 'deepseek']);
    assert.throws(() => planReviewPanel({ ...plan, primary: cognition }), { reason: 'review_same_family' });
    assert.throws(() => planReviewPanel({ ...plan, arbiter: cognition }), { reason: 'arbiter_family_not_independent' });
  }
});

test('Fusion reserves Opus for arbitration when the panel profile omits an arbiter', async () => {
  const policy = { mode: 'panel', size: 2 };
  const plan = { executor: PRIMARY_WORKER, policy };
  assert.deepEqual(planReviewPanel(plan).map(executorFamily), ['google', 'deepseek']);
  assert.throws(() => planReviewPanel({ ...plan, arbiter: ASTRA }), { reason: 'arbiter_family_not_independent' });
  let judge;
  const run = isolatedReviewPanelRunner({ makePrimary: () => async (_, { review }) => vote(review),
    makePi: () => async (_, { review }) => vote(review, 'REWORK', [bug]),
    makeArbiter: () => async req => {
      judge = req.arbiter;
      return { decision: 'directed_rework', directive: 'Fix sum.js', subject_digest };
    } });
  const result = await run({ ...binding, executor: PRIMARY_WORKER }, { reviewPanel: policy });
  assert.deepEqual(judge, DEFAULT_ARBITER);
  assert.equal(result.panel.arbitration.decision, 'directed_rework');
});

test('the deepseek secondary seat plans with high reasoning to match its enrolled thinking level', () => {
  const seats = planReviewPanel({ ...roles, policy: { mode: 'panel', size: 3 } });
  const deepseek = seats.find(seat => seat.provider === 'opencode-go' && seat.model === 'deepseek-v4.1-flash');
  assert.ok(deepseek, 'the size-3 panel must include the deepseek seat');
  assert.equal(deepseek.reasoningLevel, 'high');
});

test('Fusion/openai with Neon primary and Opus arbiter in width 3 gets exactly DeepSeek and ZCode secondaries', () => {
  const model = 'fusion-gpt-6-3-astra-high-sidekick-swe-2-1-medium';
  for (const executor of [{ provider: 'acp-devin', model }, `acp-devin/${model}`]) {
    const seats = planReviewPanel({ executor, primary: NEON_CRITIC, arbiter: OPUS_ARBITER,
      policy: { mode: 'panel', size: 3 } });
    assert.deepEqual(seats, [
      NEON_CRITIC,
      { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningLevel: 'high' },
      { provider: 'zcode', model: 'glm-5.3-flash', reasoningLevel: 'medium' },
    ]);
  }
});

test('compiler binds reviewPanel to the trusted profile and rejects unknown switches', () => {
  const compile = reviewPanel => compileDarkfactoryConfig({ baseDir: '/slot', configObject: {
    project: { id: 'proj_x', repoId: 'sample', branch: 'feature' }, topology: { worktree: 'wt', base: 'HEAD', handoffDir: 'in' },
    board: { url: 'http://127.0.0.1:44200/api/board', owner: 'test', label: { key: 'queue', value: 'sample' } },
    models: { worker: { provider: 'acp-devin', model: 'swe-2-high' }, critic: NEON_CRITIC, arbiter: ASTRA },
    roles: { worker: 'worker', critic: 'critic', arbiter: 'arbiter' },
    gates: { profile: 'unit', checks: [{ image: `sha256:${'b'.repeat(64)}`, argv: ['true'], cwd: '.', timeoutMs: 1 }],
      brief: 'brief', reviewPrompt: 'prompt', reviewGate: 'gate', reviewPanel },
  } }).compiledPolicy.profiles.unit.reviewPanel;
  assert.deepEqual(compile({ size: 3 }), { mode: 'dynamic', size: 3 });
  for (const p of [null, { mode: 'vote' }, { size: 4 }, { skipArbiter: true }]) assert.throws(() => compile(p), /reviewPanel/);
});

test('all roles must be known and independent before any reader is created', async () => {
  const noCall = () => assert.fail('must not dispatch');
  const run = isolatedReviewPanelRunner({ makePrimary: noCall, makePi: noCall });
  for (const [change, profile, error] of [
    [{ executor: undefined }, {}, /triad_missing/], [{ executor: NEON_CRITIC }, {}, /same_family/],
    [{ executor: 'x/y' }, {}, /unknown_family/], [{}, { arbiter: NEON_CRITIC }, /not_independent/],
    [{ executor: OPUS_ARBITER }, {}, /not_independent/], [{}, { arbiter: null }, /triad_missing/],
    [{ candidate_sha: 'HEAD' }, {}, /full_sha/], [{ subject_digest: null }, {}, /subject_missing/],
    // An unapproved primary is denied before any reader effect.
    [{}, { review: { provider: 'openai', model: 'gpt-6.2-sol', reasoningLevel: 'high' } }, /profile_not_approved/],
    [{}, { review: { provider: 'zcode', model: 'glm-5.3-flash', reasoningLevel: 'low' } }, /profile_not_approved/],
    [{}, { review: { provider: 'deepseek', model: 'deepseek-v4.1-flash', reasoningLevel: 'medium' } }, /profile_not_approved/],
  ]) await assert.rejects(run({ ...binding, ...change }, { ...panel, ...profile }), error);
  // Non-Fusion Google worker + Opus primary + Astra arbiter expands via live Devin cognition family.
  assert.deepEqual(planReviewPanel({ executor: 'acp-antigravity-acp/gemini-4-neon', primary: OPUS_ARBITER,
    arbiter: ASTRA, policy: { mode: 'panel', size: 2 } }), [OPUS_ARBITER, DEVIN_SWE_CRITIC]);
  // The next candidate would be a duplicate; never silently shrink to two.
  assert.throws(() => planReviewPanel({ executor: 'opencode-go/deepseek-v4.1-flash',
    policy: { mode: 'panel', size: 3 }, _extraSeats: [OPUS_ARBITER, DEVIN_OPUS_CRITIC, ZCODE_PI_CRITIC] }), /insufficient_families/);
});

test('dedup is order-independent; distinct files, bucket boundaries and unlocated defects survive', () => {
  const first = { ...bug, line: 5 }, worse = { ...bug, severity: 'P0', line: '1' };
  const next = { ...bug, line: 6 }, other = { ...bug, file: 'other.js' };
  const missing = { ...bug, line: null }, another = { ...missing, actual: 'NaN' };
  const values = [first, worse, other, next, missing, another, missing];
  const result = deduplicateFindings(values);
  assert.deepEqual(new Set(result), new Set([worse, next, other, missing, another]));
  assert.deepEqual(result, deduplicateFindings(values.reverse()));
  assert.deepEqual(deduplicateFindings([]), []);
  const [merged] = deduplicateFindings([worse, { ...bug, file: '/candidate/sum.js', violates_dod: true }]);
  assert.equal(merged.severity, 'P0');
  assert.equal(merged.dod_violation, true);
});

test('different blockers at the same location reach the writer even if the higher severity report wins a duplicate', () => {
  const first = { ...bug, input: 'at the boundary' };
  const second = { ...first, input: 'malformed input', expected: 'reject', actual: 'accepted' };
  const third = { ...second, input: 'expired input' };
  const stronger = { ...first, severity: 'P0', harm: 10 };
  const vague = { file: bug.file, line: bug.line, severity: 'P1', note: 'needs review' };
  const batch = [first, second, third, vague, stronger, vague];
  const merged = deduplicateFindings(batch);
  assert.deepEqual(new Set(merged), new Set([stronger, second, third, vague]));
  assert.deepEqual(merged, deduplicateFindings(batch.reverse()));
});

test('panel dispatch is parallel, not serial; severity gating happens before counting votes', async () => {
  const arrived = [], barrier = Promise.withResolvers();
  const make = () => async (pinned, { review }) => {
    arrived.push([pinned, review]);
    if (arrived.length === 3) barrier.resolve();
    await barrier.promise;
    return vote(review, 'REWORK', [{ ...soft, line: arrived.findIndex(a => a[1] === review) + 1 }]);
  };
  const run = isolatedReviewPanelRunner({ makePrimary: make, makePi: make, makeArbiter: () => assert.fail() });
  const result = await run(binding, { reviewPanel: { mode: 'panel', size: 3 } });
  assert.equal(new Set(arrived.map(([b]) => b)).size, 1);
  assert.equal(arrived[0][0].candidate_sha, binding.candidate_sha);
  assert.equal(result.status, 'PASS');
  assert.deepEqual(result.findings, []);
  assert.equal(result.sidecar_findings.length, 1);
});

test('proven P0 stops outstanding readers and never opens arbitration, even under PASS', async () => {
  const started = Promise.withResolvers();
  let aborted = false;
  const run = isolatedReviewPanelRunner({ makePrimary: () => async (_, { review }) => {
    await started.promise; return vote(review, 'PASS', [{ ...bug, severity: 'P0' }]);
  }, makePi: ({ signal }) => async () => {
    started.resolve();
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    aborted = true; throw signal.reason;
  }, makeArbiter: () => assert.fail() });
  const result = await run(binding, panel);
  assert.equal(aborted, true);
  assert.equal(result.verdict, 'REVIEW_BLOCKED');
  assert.equal(result.findings[0].severity, 'P0');
});

test('a secondary P0 cancels even a stuck primary without impersonating it', async () => {
  const run = isolatedReviewPanelRunner({ makePrimary: ({ signal }) => async () => {
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    throw signal.reason;
  }, makePi: () => async (_, { review }) => vote(review, 'REWORK', [{ ...bug, severity: 'P0' }]) });
  const r = await run(binding, panel);
  assert.equal(r.verdict, 'REVIEW_BLOCKED');
  // The genuine secondary receipt is the subscription DeepSeek high, not Sol.
  assert.deepEqual(r.actual, { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningLevel: 'high' });
  assert.equal(r.panel.reviews.length, 1);
});

test('one missing/mismatched reader never becomes PASS or an arbitrable disagreement', async () => {
  for (const overrides of [null, { sha: binding.base_sha }, { subject_digest: null }, { tree_sha: binding.base_sha },
    { actual: NEON_CRITIC }, { isolation: 'host' }, { status: 'FAILED' }]) {
    const run = isolatedReviewPanelRunner({ makePrimary: () => async (_, { review }) => vote(review),
      makePi: () => async (_, { review }) => {
        if (overrides === null) throw Error('timeout');
        return { ...vote(review), ...overrides };
      }, makeArbiter: () => assert.fail() });
    await assert.rejects(run(binding, panel), /review_panel_incomplete|review_panel_subject_mismatch/);
  }
});

test('arbiter decisions are subject-bound; no acceptance of harm 10, escalations or excerpt-only objections', async () => {
  for (const [status, findings, decision, expected, calls] of [
    ['REWORK', [bug], { decision: 'directed_rework', directive: 'repair sum.js' }, 'REWORK', 1],
    ['REWORK', [bug], { decision: 'accept_with_notes', notes: 'OK', subject_digest: 'e'.repeat(64) }, 'ESCALATE', 1],
    ['REWORK', [bug], { decision: 'unknown' }, 'ESCALATE', 1],
    ['REWORK', [{ ...bug, harm: 10 }], {}, 'ESCALATE', 0],
    ['ESCALATE', [], {}, 'ESCALATE', 0], ['REWORK', [], {}, 'REWORK', 0],
  ]) {
    let count = 0;
    const run = isolatedReviewPanelRunner({ makePrimary: () => async (_, { review }) => vote(review),
      makePi: () => async (_, { review }) => ({ ...vote(review, status, findings), excerpt: 'concrete objection' }),
      makeArbiter: () => async req => { count++; return { subject_digest: req.subject_digest, ...decision }; } });
    assert.equal((await run(binding, panel)).status, expected);
    assert.equal(count, calls);
  }
});

// Exercise the actual controller runner seam, Git snapshots, model/subject
// attestation, sidecar file and arbiter parser. Only sandbox/transport I/O is fake.
test('bound dynamic route: exact large diff launches Neon and Opus over the subscription transport; Astra judges their P1 conflict', async t => {
  const { repo, journal, binding: base } = await neonFixture(t);
  const body = 'export const n = 1;\n' + '// more\n'.repeat(300);
  const candidate_sha = await commitFile(repo, body);
  const bound = { ...base, candidate_sha, subject_digest };
  const piRoot = join(journal, 'pi');
  await mkdir(piRoot);
  await writeFile(join(piRoot, 'auth.json'), JSON.stringify({ agy: { type: 'fixture' }, openai: { type: 'fixture' } }));
  const voteJson = { verdict: 'PASS', summary: 'reviewed', findings: [soft], checked_invariants: ['sum'], subject_digest };
  const sessions = [];
  const agyCalls = [];
  const options = { journal, piRoot, reviewContext: { skills: 'Review', rules: 'Check the diff', taste: 'Exact' },
    sandbox: async ({ argv, snapshot }) => {
    if (argv[0] === 'node') {
      assert.equal(await readFile(join(snapshot, 'sum.js'), 'utf8'), body);
      return { code: 0, stdout: '["candidate/sum.js"]' };
    }
    const model = argv[argv.indexOf('--model') + 1];
    sessions.push(model);
    // Only the Astra arbiter enters the Pi sandbox: both panel readers are Agy
    // pins and use the subscription transport instead.
    assert.equal(model, ASTRA.model);
    assert.match(argv.at(-1), /panel_p1_conflict/);
    assert.ok(argv.at(-1).includes(candidate_sha));
    const response = { decision: 'accept_with_notes', notes: 'the cited case meets spec', subject_digest,
      acceptor_score: 4, rationale: 'The comparison satisfies the invariant.' };
    return { code: 0, stdout: [JSON.stringify({ type: 'message_end', message: { role: 'assistant',
      model, provider: argv[argv.indexOf('--provider') + 1], thinkingLevel: 'medium', stopReason: 'stop',
      content: [{ type: 'text', text: JSON.stringify(response) }] } }), '{"type":"agent_settled","aborted":false}'].join('\n') };
  }, transport: async ({ snapshot, publishSnapshot, provider, model, effort, idleTimeoutMs, maxWallMs }) => {
    assert.equal(idleTimeoutMs, 180_000);
    assert.equal(maxWallMs, 1_800_000);
    await publishSnapshot();
    assert.equal(await readFile(join(snapshot, 'candidate/sum.js'), 'utf8'), body);
    // Both Agy pins are pinned medium; provider and model differ per seat.
    assert.equal(effort, 'medium');
    agyCalls.push({ provider, model });
    const isOpus = provider === OPUS_ARBITER.provider;
    assert.ok(isOpus ? model === OPUS_ARBITER.model : provider === NEON_CRITIC.provider && model === NEON_CRITIC.model);
    // init.model attests the pin's CLI form: legacy Neon medium keeps the exact
    // bare id, Opus medium uses the dashed effort form.
    const initModel = isOpus ? 'claude-opus-5-5-medium' : NEON_CRITIC.model;
    const response = isOpus ? { ...voteJson, verdict: 'REWORK', findings: [{ ...bug, red_sha: candidate_sha, green_sha: base.base_sha }, { ...soft, severity: 'nit' }] }
      : voteJson;
    const reads = ['review-1.pack', 'review-2.pack'];
    const packet = (await Promise.all(reads.map(part => readFile(join(snapshot, part), 'utf8')))).join('');
    assert.ok(packet.startsWith(await readFile(join(snapshot, 'diff.patch'), 'utf8')));
    return { code: 0, cwd: snapshot, stdout: agyStreamFixture(response,
      { cwd: snapshot, model: initModel, reads }) };
  } };
  const { review } = l2CriticRunners({ makeRunner: isolatedNeonReviewRunner, options });
  const receipt = await review(bound, { review: NEON_CRITIC, arbiter: ASTRA });
  // Seats run in parallel: call order is open, the exact set is not.
  assert.equal(agyCalls.length, 2);
  assert.deepEqual(new Set(agyCalls.map(call => `${call.provider}/${call.model}`)),
    new Set([`${NEON_CRITIC.provider}/${NEON_CRITIC.model}`, `${OPUS_ARBITER.provider}/${OPUS_ARBITER.model}`]));
  assert.deepEqual(sessions, [ASTRA.model]);
  assert.equal(receipt.panel.arbitration.decision, 'accept_with_notes');
  assert.equal(receipt.panel.arbitration.receipt.acceptor_score, 4);
  assert.equal(receipt.status, 'PASS');
  assert.deepEqual(receipt.findings, []);
  assert.deepEqual(receipt.sidecar_findings, [soft]);
  const log = await readFile(join(journal, `review-sidecar-${bound.task_id}-${candidate_sha}.jsonl`), 'utf8');
  assert.deepEqual(JSON.parse(log).findings, [soft]); // exactly one JSON record
  for (const r of receipt.panel.reviews) {
    assert.equal(r.sha, candidate_sha);
    assert.equal(r.tree_sha, receipt.tree_sha);
    assert.equal(createHash('sha256').update(await readFile(join(journal, r.transcript_file))).digest('hex'), r.transcript_sha256);
  }
  sessions.length = 0;
  const single = await review(bound, { review: NEON_CRITIC, arbiter: ASTRA, reviewPanel: { mode: 'single' } });
  assert.equal(single.status, 'PASS');
  assert.equal(single.panel.reviews.length, 2, 'single policy must not bypass a high-risk dispute');
  assert.deepEqual(sessions, [ASTRA.model]);
});

test('subscription Pi primaries use only their plan endpoint and credential', async (t) => {
  const { repo, journal, binding: base } = await neonFixture(t);
  const candidate_sha = await commitFile(repo, 'export const sum = (a,b) => a+b;\n');
  const piRoot = join(journal, 'pi'); await mkdir(piRoot);
  for (const [provider, model, reasoningLevel, endpoint] of [
    ['zcode', 'glm-5.3-flash', 'medium', 'https://api.z.ai/api/coding/paas/v4'],
    ['opencode-go', 'deepseek-v4.1-flash', 'high', 'https://opencode.ai/inference/go/openai/v1']]) {
    const pin = { provider, model, reasoningLevel };
    await writeFile(join(piRoot, 'auth.json'), JSON.stringify({ [provider]: { type: 'api_key', key: 'synthetic-plan-token', baseUrl: 'https://untrusted.invalid', secondaryToken: 'omit' }, other: { type: 'api_key', key: 'omit' } }));
    await writeFile(join(piRoot, 'models.json'), JSON.stringify({ providers: { [provider]: { baseUrl: 'https://untrusted.invalid' } } }));
    const run = isolatedPiReviewRunner({ journal, piRoot, sandbox: async ({ snapshot, argv, input, allow, mounts, env }) => {
      assert.notEqual(snapshot, repo); assert.deepEqual(allow, [`${new URL(endpoint).hostname}:443`]); assert.equal(env.PI_ALLOW_CONNECT, allow[0]); assert.equal(env.PI_OFFLINE, '1');
      const cfg = mounts.find(m => m.dst === '/pi-cfg'); const settings = JSON.parse(await readFile(join(cfg.src, 'models.json'), 'utf8'));
      assert.equal(settings.providers[provider].baseUrl, endpoint); assert.deepEqual(JSON.parse(input), { [provider]: { type: 'api_key', key: 'synthetic-plan-token' } });
      assert.equal(argv[argv.indexOf('--thinking') + 1], reasoningLevel); assert.equal(argv[argv.indexOf('--provider') + 1], provider); assert.equal(argv[argv.indexOf('--model') + 1], model);
      const text = JSON.stringify({ verdict: 'PASS', summary: 'ok', subject_digest, findings: [], checked_invariants: ['sum'] });
      return { code: 0, stdout: [JSON.stringify({ type: 'message_end', message: { role: 'assistant', model, provider, thinkingLevel: reasoningLevel, stopReason: 'stop', content: [{ type: 'text', text }] } }), '{"type":"agent_settled","aborted":false}'].join('\n') };
    } });
    const r = await run({ ...base, candidate_sha, subject_digest }, { review: pin }); assert.deepEqual(r.actual, pin); assert.equal(r.subject_digest, subject_digest); assert.equal(r.isolation, 'docker-ro-v1');
  }
});

test('review panel admits Devin Pro primaries, expands with DEVIN_OPUS_CRITIC, and verifies DEVIN_ISOLATION', async () => {
  const policyMod = await import('./review-policy.mjs');
  assert.equal(typeof policyMod.isDevinReview, 'function');
  const devinAstra = { provider: 'devin', model: 'gpt-6-3-astra-high', reasoningLevel: 'high' };
  const devinSwe = { provider: 'devin', model: 'swe-2-1-high', reasoningLevel: 'high' };
  const seats = planReviewPanel({
    executor: 'google/gemini-4-neon',
    primary: devinAstra,
    arbiter: devinSwe,
    policy: { mode: 'panel', size: 2 },
  });
  assert.deepEqual(seats, [devinAstra, policyMod.DEVIN_OPUS_CRITIC]);

  const seenDevinSeats = [];
  const devinVote = review => ({
    status: 'PASS',
    findings: [],
    verdict: 'REVIEW_OK',
    actual: review,
    task: binding.task_id,
    sha: binding.candidate_sha,
    subject_digest,
    tree_sha: 'c'.repeat(40),
    isolation: policyMod.DEVIN_ISOLATION,
    checkpoint: '1'.repeat(32),
    transcript_file: 'devin.json',
    transcript_sha256: '1'.repeat(64),
  });
  const run = isolatedReviewPanelRunner({
    makeDevin: () => async (_, { review }) => {
      seenDevinSeats.push(review);
      return devinVote(review);
    },
    makeAgy: () => assert.fail('Agy must not run for Devin panel seats'),
    makePi: () => assert.fail('Pi must not run for Devin panel seats'),
    makeArbiter: () => assert.fail('arbiter must not run on unanimous PASS'),
  });
  const res = await run(
    { ...binding, executor: 'google/gemini-4-neon' },
    { review: devinAstra, arbiter: devinSwe, reviewPanel: { mode: 'panel', size: 2 } },
  );
  assert.equal(res.status, 'PASS');
  assert.equal(seenDevinSeats.length, 2);

  // Wrong isolation string on a Devin seat receipt is rejected fail-closed.
  const badRun = isolatedReviewPanelRunner({
    makeDevin: () => async (_, { review }) => ({ ...devinVote(review), isolation: 'docker-ro-v1' }),
    makeArbiter: () => assert.fail(),
  });
  await assert.rejects(
    badRun({ ...binding, executor: 'google/gemini-4-neon' },
      { review: devinAstra, arbiter: devinSwe, reviewPanel: { mode: 'panel', size: 2 } }),
    /review_panel_receipt_invalid|review_panel_incomplete/,
  );
});

test('panel binds attested snapshot SHAs onto valid P1 findings that omit red_sha/green_sha, and still rejects mismatched SHAs', async () => {
  const omitted = { severity: 'P1', file: 'merge-queue.mjs', line: 352, expected: 'owner@example.com', actual: 'stale@example.com' };
  const okRun = isolatedReviewPanelRunner({
    makePi: () => async (_, { review }) => vote(review, 'REWORK', [omitted]),
    makeAgy: () => async (_, { review }) => vote(review, 'REWORK', [omitted]),
    makeDevin: () => async (_, { review }) => vote(review, 'REWORK', [omitted]),
    makeArbiter: () => assert.fail('arbiter must not run on unanimous REWORK'),
  });
  const res = await okRun(binding, { ...panel, review: roles.critic });
  assert.equal(res.status, 'REWORK');
  assert.equal(res.findings.length, 1);
  assert.equal(res.findings[0].red_sha, binding.candidate_sha);
  assert.equal(res.findings[0].green_sha, binding.base_sha);

  const spoofed = { ...omitted, red_sha: '9'.repeat(40), green_sha: binding.base_sha };
  const badRun = isolatedReviewPanelRunner({
    makePi: () => async (_, { review }) => vote(review, 'REWORK', [spoofed]),
    makeAgy: () => async (_, { review }) => vote(review, 'PASS', []),
    makeDevin: () => async (_, { review }) => vote(review, 'PASS', []),
    makeArbiter: () => assert.fail(),
  });
  await assert.rejects(badRun(binding, { ...panel, review: roles.critic }), /review_finding_sha_evidence_missing/);
});

test('panel retries only the failed seat on provider_transient without re-running sibling seats, and fails closed after retry budget', async () => {
  let primaryCalls = 0;
  let secondaryCalls = 0;
  const lifecycle = [];
  const runRecover = isolatedReviewPanelRunner({
    onReviewStart({ binding, role, seat, retry }) {
      return ok => lifecycle.push([binding.task_id, role, seat, retry, ok]);
    },
    seatRetryBackoffMs: [5, 5],
    makePi: () => async (_, { review }) => { primaryCalls++; return vote(review, 'PASS', []); },
    makeAgy: () => async (_, { review }) => {
      secondaryCalls++;
      if (secondaryCalls === 1) throw new ReviewDenied('provider_transient');
      return vote(review, 'PASS', []);
    },
    makeDevin: () => async (_, { review }) => {
      secondaryCalls++;
      if (secondaryCalls === 1) throw new ReviewDenied('provider_transient');
      return vote(review, 'PASS', []);
    },
    makeArbiter: () => assert.fail(),
  });
  const ok = await runRecover(binding, { ...panel, review: roles.critic });
  assert.equal(ok.status, 'PASS');
  assert.equal(primaryCalls, 1);
  assert.equal(secondaryCalls, 2);
  assert.deepEqual(lifecycle.sort(), [
    ['123', 'critic', 1, 0, false], ['123', 'critic', 1, 1, true], ['123', 'critic', 2, 0, true],
  ]);

  let exhaustCalls = 0;
  const runExhaust = isolatedReviewPanelRunner({
    seatRetryBackoffMs: [5, 5],
    makePi: () => async (_, { review }) => vote(review, 'PASS', []),
    makeAgy: () => async () => { exhaustCalls++; throw new ReviewDenied('provider_transient'); },
    makeDevin: () => async () => { exhaustCalls++; throw new ReviewDenied('provider_transient'); },
    makeArbiter: () => assert.fail(),
  });
  await assert.rejects(runExhaust(binding, { ...panel, review: roles.critic }), /review_panel_incomplete:provider_transient/);
  assert.equal(exhaustCalls, 3);
});

test('arbiter_unavailable on a P1-only panel conflict degrades fail-closed to REWORK instead of dead ESCALATE', async () => {
  const run = isolatedReviewPanelRunner({
    makePrimary: () => async (_, { review }) => vote(review),
    makePi: () => async (_, { review }) => ({ ...vote(review, 'REWORK', [bug]), excerpt: 'concrete P1 objection' }),
    makeArbiter: () => async () => { throw new Error('provider_429_exhausted'); },
  });
  const res = await run(binding, panel);
  assert.equal(res.status, 'REWORK');
  assert.equal(res.verdict, 'REVIEW_BLOCKED');
  assert.equal(res.findings.length, 1);
  assert.equal(res.panel.arbitration.reason, 'arbiter_unavailable');
  assert.match(res.summary, /Arbiter unavailable; enforcing 1 evidenced P1/);
});

test('operator allowSameFamily and preferredSecondarySeats: strict default, preferred Neon Seat #2, and honest same_family_review stamp', async t => {
  const googleWorker = { provider: 'acp-antigravity-acp', model: 'gemini-4-neon', reasoningLevel: 'high' };

  // Default allowSameFamily=false MUST still reject google worker + NEON_CRITIC primary.
  assert.throws(() => planReviewPanel({
    executor: googleWorker,
    primary: NEON_CRITIC,
    arbiter: DEVIN_OPUS_CRITIC,
    policy: { mode: 'panel', size: 2 },
  }), { reason: 'review_same_family' });

  // Without allowSameFamily: true, preferredSecondarySeats containing NEON_CRITIC is skipped for a google worker.
  const strictPreferred = planReviewPanel({
    executor: googleWorker,
    primary: DEVIN_SWE_CRITIC,
    arbiter: DEVIN_OPUS_CRITIC,
    policy: { mode: 'panel', size: 2, preferredSecondarySeats: [NEON_CRITIC] },
  });
  assert.deepEqual(strictPreferred, [DEVIN_SWE_CRITIC, DEEPSEEK_PI_CRITIC]);

  // With allowSameFamily: true and preferredSecondarySeats: [NEON_CRITIC], plan picks [DEVIN_SWE_CRITIC, NEON_CRITIC].
  for (const arbiter of [DEVIN_OPUS_CRITIC, ASTRA, NEON_CRITIC]) {
    const seats = planReviewPanel({
      executor: googleWorker,
      primary: DEVIN_SWE_CRITIC,
      arbiter,
      policy: { mode: 'panel', size: 2, allowSameFamily: true, preferredSecondarySeats: [NEON_CRITIC] },
    });
    assert.deepEqual(seats, [DEVIN_SWE_CRITIC, NEON_CRITIC]);
    assert.ok(!seats.some(s => s.model === DEEPSEEK_PI_CRITIC.model));
  }

  // Never duplicates the exact same (provider, model) seat even under allowSameFamily: true.
  assert.throws(() => planReviewPanel({
    executor: googleWorker,
    primary: NEON_CRITIC,
    arbiter: NEON_CRITIC,
    policy: { mode: 'panel', size: 2, allowSameFamily: true, preferredSecondarySeats: [NEON_CRITIC] },
    _extraSeats: [],
  }), { reason: 'review_panel_insufficient_families' });

  // End-to-end panel runner forwards allowSameFamily to isolatedNeonReviewRunner and stamps same_family_review: true.
  const { repo, journal, binding: base } = await neonFixture(t);
  const candidate_sha = await commitFile(repo, 'export const sum = (a, b) => a + b;\n');
  const bound = { ...base, executor: googleWorker, candidate_sha, subject_digest };
  const passJson = { verdict: 'PASS', summary: 'looks good', findings: [], checked_invariants: ['sum'], subject_digest };
  const sandbox = async () => ({ code: 0, stdout: '["candidate/sum.js"]' });
  const neonTransport = async ({ snapshot, publishSnapshot }) => {
    await publishSnapshot();
    return {
      code: 0,
      cwd: snapshot,
      stdout: agyStreamFixture(passJson, { cwd: snapshot, model: NEON_CRITIC.model, reads: ['diff.patch'] }),
    };
  };
  const devinTransport = async ({ snapshot, model }) => ({
    code: 0,
    cwd: snapshot,
    exportJson: JSON.stringify({
      schema_version: 'ATIF-v1.7',
      session_id: 'devin-seat-1',
      agent: { name: 'devin' },
      steps: [
        {
          source: 'agent',
          model_name: model,
          tool_calls: [{ tool_call_id: 'call-1', function_name: 'read', arguments: { path: 'diff.patch' } }],
          observation: { results: [{ source_call_id: 'call-1', content: 'diff' }] },
          message: 'checking diff',
        },
        {
          source: 'agent',
          model_name: model,
          message: JSON.stringify(passJson),
        },
      ],
    }),
  });

  // 1) Primary NEON_CRITIC for google worker fails without allowSameFamily, succeeds with same_family_review: true when allowed.
  const rawNeon = isolatedNeonReviewRunner({ journal, sandbox, transport: neonTransport });
  await assert.rejects(rawNeon(bound, { review: NEON_CRITIC }), { reason: 'review_same_family' });
  const samePrimaryReceipt = await rawNeon(bound, { review: NEON_CRITIC, reviewPanel: { allowSameFamily: true } });
  assert.equal(samePrimaryReceipt.status, 'PASS');
  assert.equal(samePrimaryReceipt.same_family_review, true);

  // 2) Devin runner also respects allowSameFamily and stamps same_family_review: true on same-family cognition worker.
  const rawDevin = isolatedDevinReviewRunner({ journal, sandbox, transport: devinTransport });
  const cogBound = { ...bound, executor: { provider: 'acp-devin', model: 'swe-2-1-high' } };
  await assert.rejects(rawDevin(cogBound, { review: DEVIN_SWE_CRITIC }), { reason: 'review_same_family' });
  const sameDevinReceipt = await rawDevin(cogBound, { review: DEVIN_SWE_CRITIC, reviewPanel: { allowSameFamily: true } });
  assert.equal(sameDevinReceipt.status, 'PASS');
  assert.equal(sameDevinReceipt.same_family_review, true);

  // 3) 2-seat panel: DEVIN_SWE_CRITIC (cross-family Seat #1) + NEON_CRITIC (same-family Seat #2).
  const runPanel = isolatedReviewPanelRunner({
    journal,
    sandbox,
    transport: neonTransport,
    makeDevin: opts => isolatedDevinReviewRunner({ ...opts, transport: devinTransport }),
    makePi: () => assert.fail('Pi must not run when preferredSecondarySeats selects NEON_CRITIC'),
    makeArbiter: () => assert.fail('arbiter must not run on unanimous PASS'),
  });
  const panelReceipt = await runPanel(bound, {
    review: DEVIN_SWE_CRITIC,
    arbiter: DEVIN_OPUS_CRITIC,
    reviewPanel: { mode: 'panel', size: 2, allowSameFamily: true, preferredSecondarySeats: [NEON_CRITIC] },
  });
  assert.equal(panelReceipt.status, 'PASS');
  assert.equal(panelReceipt.same_family_review, true);
  assert.equal(panelReceipt.panel.reviews.length, 2);
  const seat1 = panelReceipt.panel.reviews.find(r => r.actual.model === DEVIN_SWE_CRITIC.model);
  const seat2 = panelReceipt.panel.reviews.find(r => r.actual.model === NEON_CRITIC.model);
  assert.equal(seat1.isolation, DEVIN_ISOLATION);
  assert.equal(seat1.same_family_review, undefined);
  assert.equal(seat2.isolation, NEON_ISOLATION);
  assert.equal(seat2.same_family_review, true);
});

test('P2 #1: panel receipt stamps same_family_review: true when arbitration runs with overlapping family under allowSameFamily: true', async () => {
  const googleWorker = { provider: 'acp-antigravity-acp', model: 'gemini-4-neon', reasoningLevel: 'high' };
  const panelBinding = { ...binding, executor: googleWorker };

  // Both review seats are cross-family (cognition + deepseek), neither stamps same_family_review,
  // but arbiter is NEON_CRITIC (google == googleWorker) under allowSameFamily: true.
  const runSameFamilyArb = isolatedReviewPanelRunner({
    makePrimary: () => async (_, { review }) => ({ ...vote(review, 'PASS', []), isolation: DEVIN_ISOLATION }),
    makePi: () => async (_, { review }) => ({ ...vote(review, 'REWORK', [bug]), excerpt: 'concrete P1 objection' }),
    makeArbiter: () => async () => ({
      decision: 'accept_with_notes',
      notes: 'resolved by same-family arbiter under operator allowSameFamily',
      acceptor_score: 4,
      rationale: 'P1 objection addressed by invariant check.',
      subject_digest,
    }),
  });
  const sameArbReceipt = await runSameFamilyArb(panelBinding, {
    review: DEVIN_SWE_CRITIC,
    arbiter: NEON_CRITIC,
    reviewPanel: { mode: 'panel', size: 2, allowSameFamily: true, preferredSecondarySeats: [DEEPSEEK_PI_CRITIC] },
  });
  assert.equal(sameArbReceipt.status, 'PASS');
  assert.equal(sameArbReceipt.panel.reviews.every(r => r.same_family_review !== true), true);
  assert.equal(sameArbReceipt.same_family_review, true);

  // Control: strictly cross-family arbiter (DEVIN_OPUS_CRITIC -> anthropic) does NOT stamp same_family_review.
  const crossArbReceipt = await runSameFamilyArb(panelBinding, {
    review: DEVIN_SWE_CRITIC,
    arbiter: DEVIN_OPUS_CRITIC,
    reviewPanel: { mode: 'panel', size: 2, allowSameFamily: true, preferredSecondarySeats: [DEEPSEEK_PI_CRITIC] },
  });
  assert.equal(crossArbReceipt.status, 'PASS');
  assert.equal(crossArbReceipt.same_family_review, undefined);
});

test('each critic and internal arbiter is metered before reducing the panel', async () => {
  const counted = [];
  const run = isolatedReviewPanelRunner({
    onUsage: (role, usage, source, seat) => counted.push([role, usage.input, source, seat.model]),
    makePrimary: () => async (_, { review }) => ({ ...vote(review), usage: { input: 50 } }),
    makePi: () => async (_, { review }) => ({ ...vote(review, 'REWORK', [bug]), usage: { input: 70 } }),
    makeArbiter: () => async () => ({ decision: 'directed_rework', directive: 'Fix the sum.', subject_digest,
      usage: { input: 40 } }),
  });
  const result = await run({ ...binding, executor: PRIMARY_WORKER }, { reviewPanel: { mode: 'panel', size: 2 } });
  assert.equal(result.usage.input, 120);
  assert.deepEqual(counted.sort(), [
    ['critic', 50, 'agy_stream', NEON_CRITIC.model],
    ['critic', 70, 'pi_stream', DEEPSEEK_PI_CRITIC.model],
    ['arbiter', 40, DEFAULT_ARBITER.provider === 'devin' ? 'devin_export' : 'pi_stream', DEFAULT_ARBITER.model],
  ].sort());
});

test('failed and successful seats are visible on incomplete panels and metering cannot change a vote', async () => {
  const seen = [];
  const run = isolatedReviewPanelRunner({
    onUsage: (_, usage) => { seen.push(usage?.input ?? null); throw new Error('broken sink'); },
    makePrimary: () => async (_, { review }) => ({ ...vote(review), usage: { input: 51 } }),
    makePi: () => async () => { throw new ReviewDenied('provider_transient'); }, seatRetryBackoffMs: [0],
  });
  await assert.rejects(run({ ...binding, executor: PRIMARY_WORKER }, panel), /review_panel_incomplete:provider_transient/);
  assert.deepEqual(seen.sort(), [51, null, null]);
});

test('both arbiters receive one copy of a voted finding and no truncated evidence on a non-panel dispute', async () => {
  const { buildArbiterInstruction } = await import('./review-runner.mjs');
  const include = 'last property changed in this round';
  const duplicate = { ...bug, input: include };
  const counted = [];
  const text = buildArbiterInstruction({ ...binding, trigger: { kind: 'panel_p1_conflict' },
    evidence: { votes: [{ findings: [duplicate] }], findings: [duplicate, { ...bug, actual: 'other objection' }] } },
    'Specimen', (...args) => counted.push(args));
  assert.equal(text.split(include).length, 2);
  assert.match(text, /other objection/);
  assert.match(text, /No tools/);
  assert.equal(text.split(subject_digest).length, 2);
  assert.deepEqual(counted, [['arbiter', Buffer.byteLength(text)]]);
  const long = 'x'.repeat(9000) + include;
  assert.ok(buildArbiterInstruction({ ...binding, evidence: { text: long } }).includes(long));
  assert.throws(() => buildArbiterInstruction({ ...binding, evidence: { text: long.repeat(10) } }),
    /arbiter_evidence_too_large/);
});

test('HC preflights the expanded panel from explicit eligible pins and never relaxes family checks', async () => {
  const executor = { provider: 'acp-devin', model: 'gpt-6-3-astra-high' };
  const policy = { preferredSecondarySeats: [NEON_CRITIC] };
  const base = { executor, primary: DEVIN_SWE_CRITIC, arbiter: DEVIN_OPUS_CRITIC, policy };
  assert.deepEqual(planHcPanel(base), [DEVIN_SWE_CRITIC, NEON_CRITIC]);
  assert.deepEqual(planHcPanel({ ...base, risk: small }), [DEVIN_SWE_CRITIC]);
  assert.deepEqual(planHcPanel({ ...base, risk: { ...small, binary: true } }), [DEVIN_SWE_CRITIC, NEON_CRITIC]);
  assert.throws(() => planHcPanel({ ...base, policy: {} }), { reason: 'hc_secondary_seats_required' });
  assert.throws(() => planHcPanel({ ...base, policy: { ...policy, size: 3 } }), { reason: 'review_panel_insufficient_families' });
  assert.throws(() => planHcPanel({ ...base, policy: { allowSameFamily: true, preferredSecondarySeats: [DEVIN_OPUS_CRITIC] } }),
    { reason: 'review_panel_insufficient_families' });
  for (const seat of [DEEPSEEK_PI_CRITIC, ZCODE_PI_CRITIC, SOL_ARBITER]) {
    assert.throws(() => planHcPanel({ ...base, policy: { preferredSecondarySeats: [NEON_CRITIC, seat] } }),
      { reason: 'hc_reader_not_enrolled' });
  }
  for (const model of ['claude-opus-5-5-high', 'gpt-6-2-sol-high']) {
    assert.throws(() => planHcPanel({ ...base, executor: { ...executor, model } }), { reason: 'hc_worker_not_enrolled' });
  }
  const sol = { ...base, executor: { provider: 'pi', model: 'openai/gpt-6.2-sol' }, experiment: true };
  assert.throws(() => planHcPanel(sol), { reason: 'hc_worker_not_enrolled' });
  assert.equal(planHcPanel({ ...sol, primary: DEVIN_OPUS_CRITIC, arbiter: DEVIN_SWE_CRITIC }).length, 2);
  const live = isolatedReviewPanelRunner({ hc: true, makePrimary: assert.fail, makePi: assert.fail, makeAgy: assert.fail });
  await assert.rejects(live({ ...binding, executor }, { review: base.primary, arbiter: base.arbiter, ...panel }),
    { reason: 'hc_secondary_seats_required' });
});

test('HC router retains enrolled reserves and drops the historical implicit reserve chain', async () => {
  const bb = { provider: 'acp-devin', model: 'gpt-6-3-astra-high' };
  const p = { bb, arbiter: DEVIN_OPUS_CRITIC, route: { checkProfile: 'code' },
    profiles: { code: { review: DEVIN_SWE_CRITIC, reviewPanel: { preferredSecondarySeats: [NEON_CRITIC] } } } };
  const reviewSetup = { critic: DEVIN_SWE_CRITIC, arbiter: DEVIN_OPUS_CRITIC };
  const pin = extra => createTriadRouter({ p: { ...p, ...extra }, hc: true,
    reviewSetup, foreman: null, currentScorecard: async () => null })();
  assert.deepEqual((await pin()).plan, [bb]);
  const fallback = { provider: 'pi', model: 'openai/gpt-6.3-astra' };
  assert.deepEqual((await pin({ workerFallbacks: [fallback] })).plan, [bb, fallback]);
  const failed = await pin({ workerFallbacks: [{ provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' }] });
  assert.deepEqual(failed, { outcome: 'rejected', reason: 'hc_worker_not_enrolled' });
});
