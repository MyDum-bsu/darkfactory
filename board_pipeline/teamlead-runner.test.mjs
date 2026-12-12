import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { applyRoleRoutingOverride, canonicalPolicyDigest, invariantPolicyDigest, policyDigestFor } from './config-compiler.mjs';
import { operatorReviewSetup } from './review-setup.mjs';
import { createDispatcher } from './dispatcher.mjs';
import { resolveIntakeMode } from './field-mode.mjs';
import { teamleadIntakePrompt } from './intake-prompt.mjs';
import { queueModeSpecInputs } from './run-transport.mjs';
import { writerProofPlan } from './blast-radius.mjs';
import { watchProjectRequests } from './teamlead-runner.mjs';
import { aggregateTelemetry, formatTelemetryReport } from './telemetry.mjs';
import { openUnifiedLedger } from './unified-ledger.mjs';
import { buildReviewInstruction } from './review-policy.mjs';

const quote = '  Сохранить API.\r\nDo not deploy.  \n';
const request = { verbatim_request_id: '51', verbatim_owner_quote: quote };
const binding = { task_id: '52', candidate_sha: 'a'.repeat(40) };

test('L2 checks the exact owner words in both full and diff-scoped review', () => {
  for (const round of [1, 2]) {
    const prompt = buildReviewInstruction({ binding, card: request, round, prompt: 'Lead summary' });
    assert.ok(prompt.includes('Verbatim Owner Request'));
    assert.ok(prompt.includes(quote));
    assert.match(prompt, /verbatim_request_id: 51/);
    assert.ok(!buildReviewInstruction({ binding, round, prompt: 'legacy' }).includes('Verbatim Owner Request'));
    assert.throws(() => buildReviewInstruction({ binding, card: { verbatim_request_id: '51' } }), /verbatim_request_invalid/);
  }
});

const posted = message => ({ type: 'message.posted', message });
const owner = { id: '51', channel: 'demo/requests', re: null, by: { actor: 'owner' }, labels: {}, text: quote };
const split = { ...owner, id: '60', by: { actor: 'arbiter' }, text: 'Separate compatibility checks.',
  labels: { decision: 'SPLIT', verbatim_request_id: owner.id } };
const invariant = { property: 'Preserve API', domain: 'valid inputs', oracle: 'unchanged output', tests: ['tests/api'] };
const plan = { cards: [
  { key: 'build', invariant, text: 'Implement API', allowed_paths: 'src/api', needs: [] },
  { key: 'check', invariant, text: 'Check compatibility', allowed_paths: 'tests/api', needs: ['build'] },
] };

async function fixture(t, channel = 'writers') {
  const root = await mkdtemp(join(tmpdir(), 'df-managed-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo_dir = join(root, 'repo'), vault = join(root, 'private'), storeDir = join(vault, 'memory');
  await mkdir(repo_dir); await mkdir(storeDir, { recursive: true, mode: 0o700 });
  const docsPath = join(root, 'docs.json');
  await writeFile(docsPath, JSON.stringify({ 'herdr-app': { value: { spaces: [
    { name: 'Demo', folder: repo_dir, id: 'sp-demo' }, { name: 'Other', folder: root, id: 'sp-other' },
  ] } } }));
  const sqlitePath = join(vault, 'ledger.db');
  const ledger = openUnifiedLedger(sqlitePath);
  for (const [scope, decision] of [['project:demo', 'Preserve API'], ['project:other', 'Unrelated decision']]) {
    const p = ledger.proposeDecision({ scope, topic: 'API', decision, proposedBy: 'lead' });
    ledger.approveProposal(p.proposal_id, { approvedBy: 'owner' });
  }
  ledger.close();
  const killSwitch = join(root, 'switch');
  await writeFile(killSwitch, 'run\n', { mode: 0o600 });
  const policyData = { intake_mode: 'managed_dispatcher', channel, boardUrl: 'http://127.0.0.1:12345/api/board',
    pilot: { killSwitch }, teamlead: { owner_actor: 'owner', arbiter_actor: 'arbiter' }, route: { repoId: 'demo',
      checkProfile: 'checks', finish: 'verified' }, policyDigest: 'b'.repeat(64), label: { key: 'queue', value: 'dev' },
    decisionLedger: { sqlitePath }, projectMemory: { storeDir } };
  const project = { repo_id: 'demo', repo_dir, channel, state: vault, herdr_space_name: 'Demo', policy: join(root, 'policy'),
    policyData, bytes: JSON.stringify(policyData) };
  await writeFile(project.policy, project.bytes);
  const batches = new Map(), launches = [], prompts = [];
  async function run(events, { result = plan, original = owner, adjust = x => x } = {}) {
    const stop = new AbortController();
    let sent = false;
    await watchProjectRequests(project, { docsPath, signal: stop.signal, execFile: async (command, argv) => {
      launches.push([command, argv]);
      prompts.push(await readFile(argv.at(-1).slice(1), 'utf8'));
      const transcript = await adjust([{ type: 'message_end', message: { role: 'assistant',
        provider: argv[argv.indexOf('--provider') + 1], model: argv[argv.indexOf('--model') + 1],
        content: [{ type: 'text', text: JSON.stringify(result) }], stopReason: 'stop',
        usage: { input: 101, output: 17, cacheRead: 34, cacheWrite: 2 } } }, { type: 'agent_settled', aborted: false }]);
      await writeFile(argv[argv.indexOf('pi') - 1], transcript.map(v => JSON.stringify(v)).join('\n'));
      return { stdout: '' };
    }, fetchImpl: async (url, init) => {
      const { pathname, searchParams } = new URL(url);
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers['x-board-can'], `demo/requests=read;${channel}=read,post,label`);
      if (pathname.endsWith('/events')) {
        assert.equal(searchParams.get('channel'), 'demo/requests');
        assert.equal(searchParams.get('after'), sent ? '70' : '0');
        if (sent) { stop.abort(); return Response.json({ events: [], cursor: '70' }); }
        sent = true; return Response.json({ events, cursor: '70' });
      }
      if (pathname.includes('/tasks/batch/')) {
        const batch = batches.get(pathname.split('/').at(-1));
        return batch ? Response.json({ tasks: batch.tasks.map(() => ({ channel: batch.channel })) }) :
          Response.json({ error: { code: 'batch_not_found' } }, { status: 404 });
      }
      if (pathname.endsWith('/messages/51')) return Response.json({ message: original });
      assert.equal(pathname, '/api/board/tasks/batch');
      assert.equal(init.method, 'POST');
      const batch = JSON.parse(init.body);
      assert.ok(!batches.has(batch.id)); batches.set(batch.id, batch);
      return Response.json({ tasks: batch.tasks.map(() => ({ channel: batch.channel })) });
    } });
  }
  return { project, run, batches, launches, prompts };
}

test('managed Board event → project-bound tool-less hc → atomic DAG → digest-verified L2 spec', async t => {
  const { project, run, batches, launches, prompts } = await fixture(t);
  await run([posted(owner), posted(owner)]);
  await run([posted(owner)]); // feed replay after restart
  assert.equal(launches.length, 1); assert.equal(batches.size, 1);
  const [[command, args]] = launches;
  assert.equal(command, 'hc'); assert.equal(args[0], 'run');
  assert.equal(args[args.indexOf('--cwd') + 1], project.repo_dir);
  assert.ok(args.includes('herdr.space=sp-demo'));
  assert.ok(args.includes('darkfactory.role=intake'));
  assert.ok(args.includes('herdr.tab=Intake'));
  assert.ok(args.includes('OSC7577_TOKEN'));
  assert.equal(args.includes('--keep'), false);
  assert.equal(args.includes('/bin/sh'), false);
  assert.match(args[args.indexOf('pi') - 2], /herdr-intake\.mjs$/);
  assert.deepEqual(args.slice(args.indexOf('pi'), -1), ['pi', '--print', '--mode', 'json', '--provider', 'google', '--model', 'gemini-4-neon',
    '--no-session', '--no-tools', '--no-mcp', '--no-extensions', '--no-skills', '--no-context-files', '--no-prompt-templates', '--no-approve', '--']);
  assert.ok(!args.join(' ').includes(quote));
  assert.ok(prompts[0].includes(quote)); assert.match(prompts[0], /Project memory \(read-only, slice digest/);
  assert.match(prompts[0], /Preserve API/); assert.doesNotMatch(prompts[0], /Unrelated decision/);
  const [batch] = batches.values();
  assert.equal(batch.channel, 'writers');
  assert.deepEqual(batch.tasks.map(c => c.needs), [[], [{ key: 'build' }]]);
  for (const card of batch.tasks) {
    assert.equal(card.labels.verbatim_request_id, '51');
    assert.equal(card.labels.spec_digest, createHash('sha256').update(card.text).digest('hex'));
    // Production queue transport has only text + spec_digest, not a request object.
    const { reviewSpec, workerBrief } = queueModeSpecInputs({ route: {}, attempt: { specText: card.text, spec_digest: card.labels.spec_digest },
      operatorBrief: 'implement', reviewSpec: 'verify' });
    assert.equal(writerProofPlan(workerBrief, { changedPaths: [], affectedTests: [] }).property, invariant.property);
    for (const round of [1, 2]) {
      assert.ok(buildReviewInstruction({ binding, prompt: reviewSpec, round }).includes(quote));
      assert.ok(buildReviewInstruction({ binding, card, prompt: 'Lead summary only', round }).includes(quote));
      const labeled = { ...binding, labels: card.labels };
      assert.equal(buildReviewInstruction({ binding: labeled, prompt: reviewSpec, round }).split(quote).length, 2);
      assert.throws(() => buildReviewInstruction({ binding: labeled, prompt: 'Lead summary only', round }), /verbatim_request_invalid/);
    }
  }
});

test('unrelated events are inert; authenticated SPLIT resolves the owner root, not the arbiter paraphrase', async t => {
  const { run, batches, launches, prompts } = await fixture(t);
  await run([{ type: 'task.completed', message: owner }, posted({ ...owner, re: '1' }), posted({ ...owner, text: ' \n' }),
    posted({ ...owner, channel: 'other/requests' }), posted({ ...split, by: { actor: 'writer' } }),
    posted({ ...split, labels: {} })]);
  assert.equal(launches.length, 0);
  await assert.rejects(run([posted(split)], { original: { ...owner, channel: 'other/requests' } }), /verbatim_request_invalid/);
  assert.equal(launches.length, 0);
  await run([posted({ ...split, re: owner.id, labels: { decision: 'SPLIT' } })]);
  assert.ok(prompts[0].includes(split.text));
  for (const card of [...batches.values()][0].tasks) {
    assert.equal(card.labels.verbatim_request_id, owner.id); assert.ok(card.text.includes(quote));
    assert.ok(!card.text.includes(split.text));
  }
});

test('hierarchical task channel uses the fleet channel grammar for both grants', async t => {
  const { project, run, batches } = await fixture(t, 'optimization/tracker');
  await run([posted(owner)]);
  assert.equal([...batches.values()][0].channel, 'optimization/tracker');
  project.channel = project.policyData.channel = 'bad//path';
  await assert.rejects(run([]), /invalid_board_channel/);
  project.channel = project.policyData.channel = 'writers';
  project.repo_id = project.policyData.route.repoId = 'bad:repo';
  await assert.rejects(run([]), /invalid_board_channel/);
});

test('wrong Herdr Space is refused before hc; invalid model plans cannot publish', async t => {
  const { run, project, launches, batches } = await fixture(t);
  project.herdrSpaceId = 'sp-other';
  await assert.rejects(run([posted(owner)]), /herdr_space_mismatch/);
  assert.equal(launches.length, 0); assert.equal(batches.size, 0);
  delete project.herdrSpaceId;
  for (const result of [null, { cards: [] }, { cards: [{ ...plan.cards[0], needs: ['build'] }] },
    { cards: [{ ...plan.cards[0], labels: { repo_id: 'other' } }] }]) {
    await assert.rejects(run([posted(owner)], { result }), /teamlead_plan_invalid/);
  }
  await assert.rejects(run([posted({ ...owner, labels: { allowed_paths: 'src/' } })]), /teamlead_scope_invalid/);
  assert.equal(batches.size, 0);
});

test('teamlead prompt injects the bounded repository code-context map and D-103 atomic guidance', async t => {
  const { project, run, prompts } = await fixture(t);
  await writeFile(join(project.repo_dir, 'alpha.mjs'), 'export function alpha() { return 1; }\n');
  await writeFile(join(project.repo_dir, 'beta.mjs'), 'import { alpha } from "./alpha.mjs";\nexport const beta = alpha;\n');
  await run([posted(owner)]);
  assert.match(prompts[0], /Repository code-context map \(read-only\):\n- alpha\.mjs: exports=\[alpha\]/);
  assert.match(prompts[0], /- beta\.mjs: exports=\[beta\] imports=\[alpha\.mjs\]/);
  assert.match(prompts[0], /small and atomic/);
  assert.match(prompts[0], /exact test file paths/);
});

test('repositories without code files add no code-context block to the teamlead prompt', async t => {
  const { run, prompts } = await fixture(t);
  await run([posted(owner)]);
  assert.ok(!prompts[0].includes('Repository code-context map'));
});

const piTail = (provider, model) => ['pi', '--print', '--mode', 'json', '--provider', provider, '--model', model,
  '--no-session', '--no-tools', '--no-mcp', '--no-extensions', '--no-skills', '--no-context-files',
  '--no-prompt-templates', '--no-approve', '--'];

test('teamlead provider and model come from policy and keep the exact google/gemini defaults', async t => {
  {
    const { project, run, launches } = await fixture(t);
    project.policyData.teamlead.provider = 'google-ai-ultra';
    project.policyData.teamlead.model = 'gemini-4-carbon';
    await run([posted(owner)]);
    assert.equal(launches.length, 1);
    assert.deepEqual(launches[0][1].slice(launches[0][1].indexOf('pi'), -1), piTail('google-ai-ultra', 'gemini-4-carbon'));
  }
  {
    const { run, launches } = await fixture(t);
    await run([posted(owner)]);
    assert.deepEqual(launches[0][1].slice(launches[0][1].indexOf('pi'), -1), piTail('google', 'gemini-4-neon'));
  }
});

test('invalid teamlead provider or model fails closed before any hc launch', async t => {
  for (const patch of [{ model: 'bad model' }, { model: '' }, { model: 42 }, { model: null },
    { provider: 'has space' }, { provider: '' }, { provider: null }, { provider: 'opencode-go' },
    { provider: 'anthropic', model: 'claude-opus-5' }, { model: 'claude-sonnet-5-5-high' },
    { model: 'gpt-6.2-sol' }, { model: 'claude-opus-5-5-medium' }]) {
    const { project, run, launches, batches } = await fixture(t);
    Object.assign(project.policyData.teamlead, patch);
    await assert.rejects(run([posted(owner)]), /teamlead_model_invalid/);
    assert.equal(launches.length, 0);
    assert.equal(batches.size, 0);
  }
});

test('policy_digest resolves from resolvedPolicyDigest or operator files and fails closed otherwise', async t => {
  {
    const { project, run, batches } = await fixture(t);
    delete project.policyData.policyDigest;
    project.policyData.resolvedPolicyDigest = 'c'.repeat(64);
    await run([posted(owner)]);
    for (const card of [...batches.values()][0].tasks) assert.equal(card.labels.policy_digest, 'c'.repeat(64));
  }
  {
    const { project, run, launches } = await fixture(t);
    delete project.policyData.policyDigest;
    project.policyData.resolvedPolicyDigest = 'not-hex';
    await assert.rejects(run([posted(owner)]), /teamlead_policy_invalid/);
    assert.equal(launches.length, 0);
  }
  {
    // An explicit null pin is supplied, not omitted: it never permits fallback.
    const { project, run, launches } = await fixture(t);
    project.policyData.policyDigest = null;
    project.policyData.resolvedPolicyDigest = 'c'.repeat(64);
    await assert.rejects(run([posted(owner)]), /teamlead_policy_invalid/);
    assert.equal(launches.length, 0);
  }
  {
    // A malformed resolvedPolicyDigest is not valid 64-hex, so it is simply not
    // used: resolution falls through to the valid operator files.
    const { project, run, batches } = await fixture(t);
    delete project.policyData.policyDigest;
    project.policyData.resolvedPolicyDigest = 'not-hex';
    const dir = dirname(project.repo_dir);
    const brief = join(dir, 'op-brief.md'), reviewPrompt = join(dir, 'op-review.md'), reviewGate = join(dir, 'op-gate.md');
    await writeFile(brief, 'Implement the request.\n');
    await writeFile(reviewPrompt, 'Verify the result.\n');
    await writeFile(reviewGate, 'Gate the merge.\n');
    await writeFile(join(dir, 'routes.json'), '{"routes":[]}\n');
    Object.assign(project.policyData, { brief, reviewPrompt, reviewGate });
    await run([posted(owner)]);
    const expected = policyDigestFor({ policy: project.policyData, brief: Buffer.from('Implement the request.\n'),
      reviewPrompt: Buffer.from('Verify the result.\n'), reviewGate: Buffer.from('Gate the merge.\n'),
      routes: { routes: [] } }).primary;
    for (const card of [...batches.values()][0].tasks) assert.equal(card.labels.policy_digest, expected);
  }
  {
    const { project, run, launches } = await fixture(t);
    delete project.policyData.policyDigest;
    await assert.rejects(run([posted(owner)]), /teamlead_policy_invalid/);
    assert.equal(launches.length, 0);
  }
  {
    const { project, run, launches } = await fixture(t);
    project.policyData.policyDigest = 'Z'.repeat(64);
    await assert.rejects(run([posted(owner)]), /teamlead_policy_invalid/);
    assert.equal(launches.length, 0);
  }
  {
    const { project, run, batches } = await fixture(t);
    delete project.policyData.policyDigest;
    const dir = dirname(project.repo_dir);
    const brief = join(dir, 'op-brief.md'), reviewPrompt = join(dir, 'op-review.md'), reviewGate = join(dir, 'op-gate.md');
    await writeFile(brief, 'Implement the request.\n');
    await writeFile(reviewPrompt, 'Verify the result.\n');
    await writeFile(reviewGate, 'Gate the merge.\n');
    await writeFile(join(dir, 'routes.json'), '{"routes":[]}\n');
    Object.assign(project.policyData, { brief, reviewPrompt, reviewGate });
    await run([posted(owner)]);
    const expected = policyDigestFor({ policy: project.policyData, brief: Buffer.from('Implement the request.\n'),
      reviewPrompt: Buffer.from('Verify the result.\n'), reviewGate: Buffer.from('Gate the merge.\n'),
      routes: { routes: [] } }).primary;
    assert.match(expected, /^[0-9a-f]{64}$/);
    for (const card of [...batches.values()][0].tasks) assert.equal(card.labels.policy_digest, expected);
  }
  {
    // The canonical digest always binds routes.json beside the review gate;
    // silently substituting empty routes would mint a digest no controller shares.
    const { project, run, launches } = await fixture(t);
    delete project.policyData.policyDigest;
    const dir = dirname(project.repo_dir);
    const brief = join(dir, 'op-brief.md'), reviewPrompt = join(dir, 'op-review.md'), reviewGate = join(dir, 'op-gate.md');
    await writeFile(brief, 'Implement the request.\n');
    await writeFile(reviewPrompt, 'Verify the result.\n');
    await writeFile(reviewGate, 'Gate the merge.\n');
    Object.assign(project.policyData, { brief, reviewPrompt, reviewGate });
    await assert.rejects(run([posted(owner)]), /teamlead_policy_invalid/);
    assert.equal(launches.length, 0);
  }
  {
    const { project, run, launches } = await fixture(t);
    delete project.policyData.policyDigest;
    const dir = dirname(project.repo_dir);
    const brief = join(dir, 'op-brief.md'), reviewPrompt = join(dir, 'op-review.md'), reviewGate = join(dir, 'op-gate.md');
    await writeFile(brief, 'Implement the request.\n');
    await writeFile(reviewPrompt, 'Verify the result.\n');
    await writeFile(reviewGate, 'Gate the merge.\n');
    await writeFile(join(dir, 'routes.json'), '{corrupt\n');
    Object.assign(project.policyData, { brief, reviewPrompt, reviewGate });
    await assert.rejects(run([posted(owner)]), /teamlead_policy_invalid/);
    assert.equal(launches.length, 0);
  }
  {
    const { project, run, launches } = await fixture(t);
    delete project.policyData.policyDigest;
    const dir = dirname(project.repo_dir);
    Object.assign(project.policyData, { brief: join(dir, 'missing-brief'), reviewPrompt: join(dir, 'missing-prompt'),
      reviewGate: join(dir, 'missing-gate') });
    await assert.rejects(run([posted(owner)]), /teamlead_policy_invalid/);
    assert.equal(launches.length, 0);
  }
});

test('policy_digest precedence: explicit pin beats resolvedPolicyDigest, resolvedPolicyDigest beats operator files', async t => {
  {
    const { project, run, batches } = await fixture(t);
    project.policyData.resolvedPolicyDigest = 'c'.repeat(64);
    await run([posted(owner)]);
    for (const card of [...batches.values()][0].tasks) assert.equal(card.labels.policy_digest, 'b'.repeat(64));
  }
  {
    // Missing review files prove no fallback digest was computed. The brief
    // remains a separate input to the mandatory writer contract check.
    const { project, run, batches } = await fixture(t);
    delete project.policyData.policyDigest;
    project.policyData.resolvedPolicyDigest = 'c'.repeat(64);
    const dir = dirname(project.repo_dir);
    const brief = join(dir, 'brief');
    await writeFile(brief, 'Keep the API stable.');
    Object.assign(project.policyData, { brief, reviewPrompt: join(dir, 'missing-prompt'),
      reviewGate: join(dir, 'missing-gate') });
    await run([posted(owner)]);
    for (const card of [...batches.values()][0].tasks) assert.equal(card.labels.policy_digest, 'c'.repeat(64));
  }
  {
    // An explicit invalid pin fails closed even when every fallback is available.
    const { project, run, launches } = await fixture(t);
    project.policyData.policyDigest = 'Z'.repeat(64);
    project.policyData.resolvedPolicyDigest = 'c'.repeat(64);
    await assert.rejects(run([posted(owner)]), /teamlead_policy_invalid/);
    assert.equal(launches.length, 0);
  }
});

test('operator-file resolution follows the policy digest version: v2 pins the role-decoupled invariant digest', async t => {
  const { project, run, batches } = await fixture(t);
  delete project.policyData.policyDigest;
  project.policyData.policyDigestVersion = 'v2';
  const dir = dirname(project.repo_dir);
  const brief = join(dir, 'op-brief.md'), reviewPrompt = join(dir, 'op-review.md'), reviewGate = join(dir, 'op-gate.md');
  await writeFile(brief, 'Implement the request.\n');
  await writeFile(reviewPrompt, 'Verify the result.\n');
  await writeFile(reviewGate, 'Gate the merge.\n');
  await writeFile(join(dir, 'routes.json'), '{"routes":[]}\n');
  Object.assign(project.policyData, { brief, reviewPrompt, reviewGate });
  await run([posted(owner)]);
  const inputs = { policy: project.policyData, brief: Buffer.from('Implement the request.\n'),
    reviewPrompt: Buffer.from('Verify the result.\n'), reviewGate: Buffer.from('Gate the merge.\n'), routes: { routes: [] } };
  const v2 = invariantPolicyDigest(inputs);
  assert.notEqual(v2, canonicalPolicyDigest(inputs));
  assert.equal(policyDigestFor(inputs).primary, v2);
  for (const card of [...batches.values()][0].tasks) assert.equal(card.labels.policy_digest, v2);
});

test('teamleadIntakePrompt code-context block appears only for non-blank text and never alters the baseline', () => {
  const slice = { digest: 'b'.repeat(64), ids: [], text: '' };
  const base = { requestBlock: 'Request.', splitContext: undefined, fence: undefined, memory: slice, decisions: slice };
  const baseline = teamleadIntakePrompt(base);
  for (const blank of [undefined, null, '', '  \n\t ']) {
    assert.equal(teamleadIntakePrompt({ ...base, codeContext: blank }), baseline);
  }
  const withMap = teamleadIntakePrompt({ ...base, codeContext: '  - a.mjs: exports=[a] imports=[] importedBy=[]\n' });
  assert.ok(withMap.includes('Repository code-context map (read-only):\n- a.mjs: exports=[a] imports=[] importedBy=[]'));
  assert.ok(!withMap.includes('  - a.mjs'));
  for (const prompt of [baseline, withMap]) {
    assert.match(prompt, /small and atomic/);
    assert.match(prompt, /exact test file paths/);
  }
});

test('direct_lead default does not subscribe; fleet starts one feed for each managed project and drains it', async () => {
  assert.equal(resolveIntakeMode(), 'direct_lead');
  for (const intake_mode of ['', null, 'manage']) assert.throws(() => resolveIntakeMode({ intake_mode }), /intake_mode_invalid/);
  await watchProjectRequests({ policyData: {} }, { fetchImpl: assert.fail, execFile: assert.fail });
  const starts = [], stops = [];
  const d = createDispatcher({ projects: [{ repo_id: 'one' }, { repo_id: 'two', policyData: { intake_mode: 'managed_dispatcher' } }],
    poll: () => false, launch: assert.fail, resources: () => ({ availableMemoryBytes: 0, cpuCount: 2 }),
    watchRequests: (p, { signal }) => new Promise(resolve => {
      starts.push(p.repo_id); signal.addEventListener('abort', () => { stops.push(p.repo_id); resolve(); }, { once: true });
    }) });
  await d.tick(); await d.tick(); await d.drain();
  assert.deepEqual(starts, ['two']); assert.deepEqual(stops, ['two']);
});

test('managed cards are admissible by the writer without duplicating the pinned brief contract', async t => {
  const { project, run, prompts, batches } = await fixture(t);
  const brief = 'Implement this.\r\n```invariant-spec\r\n' + JSON.stringify(invariant) + '\r\n```\r\n';
  project.policyData.brief = join(dirname(project.repo_dir), 'op-brief');
  await writeFile(project.policyData.brief, brief);
  const result = { cards: plan.cards.map(({ invariant, ...card }) => card) };
  await run([posted(owner)], { result });
  assert.ok(prompts[0].includes('already contains the invariant'));
  for (const task of [...batches.values()][0].tasks) {
    assert.ok(!task.text.includes('invariant-spec'));
    const { workerBrief } = queueModeSpecInputs({ route: {}, operatorBrief: brief,
      attempt: { specText: task.text, spec_digest: task.labels.spec_digest }, reviewSpec: 'verify' });
    assert.equal(writerProofPlan(workerBrief, { changedPaths: [], affectedTests: [] }).oracle, invariant.oracle);
  }
});

test('a missing, malformed or duplicate proof blocks the entire DAG before Board publication', async t => {
  for (const issue of [{ invariant: undefined }, { invariant: { ...invariant, tests: [] } },
    { invariant: { ...invariant, extra: 'unexpected' } },
    { text: 'Extra\n```invariant-spec\n' + JSON.stringify(invariant) + '\n```' }]) {
    const { run, batches, prompts } = await fixture(t);
    const result = { cards: [plan.cards[0], { ...plan.cards[1], ...issue }] };
    await assert.rejects(run([posted(owner)], { result }), /teamlead_invariant_invalid/);
    assert.equal(batches.size, 0);
    assert.match(prompts[0], /"invariant":\{"property":/);
  }
});

test('an invalid pinned brief is rejected even with an enrolled digest and never billed', async t => {
  for (const source of [null, '```invariant-spec\n{}\n```']) {
    const { project, run, launches, batches } = await fixture(t);
    project.policyData.brief = join(dirname(project.repo_dir), 'op-brief');
    if (source) await writeFile(project.policyData.brief, source);
    await assert.rejects(run([posted(owner)]), /teamlead_(?:policy|invariant)_invalid/);
    assert.equal(launches.length, 0);
    assert.equal(batches.size, 0);
  }
});

test('managed intake charges a replayed two-card batch once and exposes no request or plan in telemetry', async t => {
  const { project, run, prompts } = await fixture(t);
  await run([posted(owner)]);
  await run([posted(owner)]);
  const record = await readFile(join(project.state, 'intake.jsonl'), 'utf8');
  assert.doesNotMatch(record, /Implement API|Do not deploy|Preserve API|worker_thread_id/);
  const lines = record.trim().split('\n');
  const aggregate = aggregateTelemetry(lines);
  assert.equal(lines.length, 1);
  assert.equal(aggregate.attempts, 0);
  assert.equal(aggregate.intake.calls, 1);
  assert.equal(aggregate.intake.completed, 1);
  assert.deepEqual(aggregate.intake.prepared.lead, { count: 1, bytes: Buffer.byteLength(prompts[0]) });
  const [row] = aggregate.intake.usage_by_source;
  assert.equal(row.role, 'lead');
  assert.equal(row.output, 17);
  assert.equal(row.logical_input, 137);
  assert.match(formatTelemetryReport(aggregate), /lead google\/gemini-4-neon pi_stream logical-in=137/);
  assert.equal(aggregateTelemetry(lines, { task: '51' }).intake, undefined);
  assert.equal(aggregateTelemetry(lines, { open: false }).intake, undefined);
});

test('unattested or tool-enabled Pi lead responses never publish or supply trusted usage', async t => {
  for (const [change, reason] of [
    [events => { events[0].message.model = 'other'; }, /teamlead_model_mismatch/],
    [events => { events[0].message.provider = 'other'; }, /teamlead_model_mismatch/],
    [events => { events[1].aborted = true; }, /teamlead_output_invalid/],
    [events => { events.pop(); }, /teamlead_output_invalid/],
    [events => { events[0].toolsAdded = ['read']; }, /teamlead_tools_forbidden/],
    [events => { events.unshift({ type: 'tool_execution_start' }); }, /teamlead_tools_forbidden/],
    [events => { events[0].message.content.push({ type: 'toolCall' }); }, /teamlead_tools_forbidden/],
  ]) {
    const { project, run, batches } = await fixture(t);
    await assert.rejects(run([posted(owner)], { adjust(events) { change(events); return events; } }), reason);
    assert.equal(batches.size, 0);
    const entry = JSON.parse(await readFile(join(project.state, 'intake.jsonl'), 'utf8'));
    assert.equal(entry.completed, false);
    assert.equal(entry.usage_by_source[0].missing, 1);
  }
});

async function managedEnrollment(t, routing = false) {
  const ctx = await fixture(t);
  const { project } = ctx;
  const p = project.policyData;
  const root = dirname(project.repo_dir);
  const file = async (name, body) => {
    const path = join(root, name);
    await writeFile(path, body);
    return path;
  };
  delete p.policyDigest;
  project.worktree = join(root, 'worker');
  await mkdir(project.worktree);
  await file('routes.json', '{"routes":[]}');
  Object.assign(p, {
    brief: await file('brief', 'Public contract'), reviewPrompt: await file('prompt', 'Review this'),
    reviewGate: await file('gate', '{}'), bb: { provider: 'acp-devin', model: 'swe-2-high' },
    profiles: { checks: {
      review: { provider: 'devin', model: 'gpt-6-3-astra-high', reasoningLevel: 'high', skills: ['logika'] },
      reviewPanel: { preferredSecondarySeats: [{ provider: 'google', model: 'gemini-4-neon', reasoningLevel: 'medium' }] },
    } },
    arbiter: { provider: 'devin', model: 'claude-opus-5-5-high', reasoningLevel: 'high' },
    reviewSkillFiles: { humanizer: await file('other', 'Reserve'), logika: await file('selected', 'Primary') },
  });
  const override = { worker: { provider: 'acp-devin', model: 'swe-2-1-high' } };
  if (routing) p.roleRoutingPath = await file('routing', JSON.stringify(override));
  project.bytes = JSON.stringify(p);
  await writeFile(project.policy, project.bytes);
  const policy = routing ? applyRoleRoutingOverride(p, override) : p;
  const reviewSetup = await operatorReviewSetup(policy);
  const inputs = { policy, reviewSetup, brief: Buffer.from('Public contract'), reviewPrompt: Buffer.from('Review this'),
    reviewGate: Buffer.from('{}'), routes: { routes: [] }, skills: [Buffer.from('Primary'), Buffer.from('Reserve')] };
  return { ...ctx, inputs };
}

test('managed HC cards use the same selected and reserve skill bytes and effective roles as the queue', async t => {
  for (const routing of [false, true]) {
    const { inputs, run, batches } = await managedEnrollment(t, routing);
    const expected = policyDigestFor(inputs);
    assert.equal(expected.version, routing ? 'v2' : 'v1');
    assert.notEqual(expected.primary, policyDigestFor({ ...inputs, skills: [] }).primary);
    await run([posted(owner)]);
    for (const card of [...batches.values()][0].tasks) assert.equal(card.labels.policy_digest, expected.primary);
  }
});

test('an in-flight policy reload, routing override or changed review file cannot publish a stale managed DAG', async t => {
  for (const scenario of ['policy', 'routing', 'routes', 'prompt', 'primary', 'reserve']) {
    const { project, run, batches, launches } = await managedEnrollment(t, true);
    const p = project.policyData;
    const changed = { routing: p.roleRoutingPath, routes: join(dirname(p.reviewGate), 'routes.json'),
      prompt: p.reviewPrompt, primary: p.reviewSkillFiles.logika, reserve: p.reviewSkillFiles.humanizer };
    await assert.rejects(run([posted(owner)], { async adjust(events) {
      if (scenario === 'policy') {
        project.policyData = { ...p, policyDigestVersion: 'v2' };
        project.bytes = JSON.stringify(project.policyData);
        await writeFile(project.policy, project.bytes);
      } else await writeFile(changed[scenario], 'changed');
      return events;
    } }), /fleet_policy_changed/);
    assert.equal(launches.length, 1);
    assert.equal(batches.size, 0);
  }
});

test('managed HC refuses a stale supplied digest, in-tree skills and missing seats before spending', async t => {
  for (const scenario of ['skill', 'digest', 'panel']) {
    const { project, run, batches, launches } = await managedEnrollment(t);
    const p = project.policyData;
    if (scenario === 'skill') {
      p.reviewSkillFiles.humanizer = join(project.worktree, 'untrusted');
      await writeFile(p.reviewSkillFiles.humanizer, 'untrusted');
    } else if (scenario === 'digest') p.resolvedPolicyDigest = 'd'.repeat(64);
    else delete p.profiles.checks.reviewPanel;
    project.bytes = JSON.stringify(p);
    await writeFile(project.policy, project.bytes);
    await assert.rejects(run([posted(owner)]), /teamlead_policy_invalid/);
    assert.equal(launches.length, 0);
    assert.equal(batches.size, 0);
  }
});
