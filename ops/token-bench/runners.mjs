// Load the actual controller and provider adapters from each revision.
// Only process/network boundaries are replaced. No provider CLI or credential
// store participates. Never execute a command from a fixture or model.
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sha } from './fixtures.mjs';

export async function loadFactory(root) {
  const load = name => import(pathToFileURL(join(root, 'board_pipeline', name + '.mjs')));
  const modules = await Promise.all(['run-isolated', 'run-transport', 'intake-prompt', 'model-prompt-profiles',
    'blast-radius', 'code-context', 'review-policy', 'review-runner', 'devin-review', 'review-test-fixture',
    'mandatory-proof', 'mutation-gate'].map(load));
  const registry = await (await load('role-registry')).loadRoleRegistry(root);
  return Object.assign({ registry }, ...modules);
}

const [hard, soft] = (await readFile(new URL('./conventions.md', import.meta.url), 'utf8')).split('## Preferences');
// Replay the same role against each revision's own pinned, historical registry.
// This adapter only renders offline fixtures. It cannot launch a provider.
function replayAstra(api) {
  const pin = api.APPROVED_DEVIN_CRITICS.find(item => /^gpt-\d+-\d+-astra-high$/.test(item.model));
  assert.ok(pin, 'missing Astra replay pin');
  return { provider: 'acp-devin', model: pin.model };
}
const reviewSpec = 'Verify the card, the changed behavior and the independent regression cases against the exact revision.';
const operatorBrief = 'Make the smallest complete change within the approved file scope. Keep the existing interface.';
export const skills = [
  'Operator-selected review skill (logika):',
  'Trace each requirement to one concrete branch and one example. Examine a hostile input, equality at each boundary, missing data and retries after a partial result.',
  'For a state transition, name the previous state, the event and its owner. Check ordering when two events have the same timestamp. Test whether a duplicate can turn rejection into success.',
  'Separate the correctness of the output from whether this caller may publish it. Check the earliest point where an invalid record becomes visible. Explain the failing input without private data.',
  'For a negative verdict cite a reachable counterexample and the smallest observable consequence. Do not require unrelated refactors, speculative controls or additional product behavior.',
].join('\n');

export async function intake(api, p, before, ordinal) {
  const agy = { provider: 'acp-antigravity-acp', model: api.NEON_CRITIC.model, reasoningLevel: 'high' };
  const astra = replayAstra(api);
  const executor = Object.hasOwn(p.panels[0], 'pi') ? agy : astra;
  const owner = { verbatim_request_id: 'request-' + ordinal, verbatim_owner_quote: p.goal };
  const quote = api.verbatimOwnerRequestBlock(owner);
  const invariant = { property: p.goal, domain: 'Finite nonnegative ticks, nonmatching keys and duplicate records',
    oracle: `At equality and on mismatched ${p.key} reject the record, independently of order.`, tests: [p.test] };
  const cardText = [
    'Outcome', p.goal, p.threat,
    `The predicate ${p.code} is called by all adapters, including the replay path. Preserve its two-argument signature.`,
    `Match ${p.key} exactly. Compare ${p.bound} against ${p.clock} using integer ticks. Refer to ${p.dependency} for validation.`,
    'Inputs are already normalized. No clock conversion, extra I/O, persistence or new endpoint is in scope.',
    'Decision table',
    `Given ${p.key} = 42 and ${p.clock} = 5000, the same ${p.noun} has the following outcomes:`,
    ...[-1, 0, 1].map(n => `- ${p.bound} = ${5000 + n}: ${(p.comparison === '>' ? n > 0 : n < 0) ? 'include' : 'reject'}`),
    `If ${p.key} differs, reject all three. Invalid times cannot be rescued by a matching key.`,
    'A previously eligible record may be replayed in the next batch. Refer to the new context on each call.',
    'One record may be processed in multiple scopes. There is no implicit default scope or key.',
    'Failure analysis',
    'An off-by-one error is visible to the caller even when all ordinary records are handled correctly.',
    'A malformed context, missing record or a mismatched key must be rejected before the caller can add the record.',
    'The reference instant may be zero. Exact equality rejects even when both inputs pass validation.',
    'Trace a positive and a negative example from the first adapter through the shared validator and back.',
    'Report open questions if the approved files cannot implement this rule. Do not patch the adapters or the shared validator.',
    'Accepted decisions',
    'Keep the existing caller contract. A rejected row has no externally visible effect. Never mutate caller-owned state or change unrelated files.',
    'Acceptance',
    'Verify equal, adjacent, missing and invalid ticks, duplicate rows, differing keys and normal processing. Check a representative caller. A retried call must agree with the original decision.',
    'Run the focused test file in the existing offline profile. Show the exact failing boundary and the expected and actual result. Keep previously green cases and all independent gates.',
    `Only these paths are approved: ${p.allowedPaths.join(', ')}. No release or live data operations.`,
  ].join('\n');
  const inline = [cardText, '```invariant-spec', JSON.stringify(invariant), '```'].join('\n');
  const specText = [quote, inline].join('\n');
  // One rendered card in each revision's wire format. The controller attaches
  // the verbatim quote separately. Only v2 has a structured invariant field.
  const card = JSON.stringify({ cards: [{ key: 'step1', text: before ? inline : cardText,
    allowed_paths: p.allowedPaths.join(','), needs: [], ...(before ? {} : { invariant }) }] });
  const attempt = { repo_id: p.repo, task_id: String(100 + ordinal), attempt_id: 'replay-' + ordinal, epoch: 3,
    bb_thread_id: 'df-replay-abcdef0123', base_sha: p.base, specText, spec_digest: sha(specText), executor };
  const taste = api.reviewTasteBlock({ hard, soft });
  const items = [
    { section: 'invariants', text: 'Time comes from the caller. A local clock lookup introduces nondeterminism.' },
    { section: 'pitfalls', text: 'Boolean and null values may coerce to zero. Validate before comparison.' },
  ].map((item, i) => ({ ...item, id: 'item-' + i, source_card: '100', verified_sha: p.base }));
  const memory = { projectId: p.repo, items, ids: items.map(i => i.id), text: items.map(i => i.text).join('\n'),
    digest: sha(JSON.stringify(items)) };
  const rules = api.projectMemoryPromptBlock(memory);
  const route = { repoId: p.repo };
  const project = await api.workerProjectInputs({ tree: p.tree, base: p.base, registry: api.registry,
    allowedPaths: p.allowedPaths, ownerSkills: {} });
  const specs = api.queueModeSpecInputs({ attempt, operatorBrief, reviewSpec, route });
  const { blastRadius, map } = before ? {
    blastRadius: api.analyzeBlastRadius({ repoRoot: p.tree, changedPaths: p.allowedPaths }),
    map: api.buildCodeContextMap({ repoRoot: p.tree, allowedPaths: p.allowedPaths }),
  } : api.buildIntakeContext({ repoRoot: p.tree, allowedPaths: p.allowedPaths });
  const writerPlan = api.writerProofPlan(specs.workerBrief, blastRadius);
  const lead = api.teamleadIntakePrompt({ requestBlock: quote, fence: JSON.stringify(p.allowedPaths), memory,
    decisions: { ids: ['format'], text: 'Keep the predicate pure and the existing caller interface.', digest: sha('format') },
    codeContext: api.buildCodeContextMap({ repoRoot: p.tree, allowedPaths: p.allowedPaths,
      compact: !before, maxFiles: 30, maxChars: 6000 }).summary });
  const handoffPath = '/inbox/' + attempt.attempt_id + '/submission.json';
  const handoff = { task_id: attempt.task_id, attempt_id: attempt.attempt_id, epoch: attempt.epoch,
    worker_thread_id: attempt.bb_thread_id, candidate_sha: '<full Git SHA>' };
  const common = { executor, tree: '/candidate', handoffPath, handoff, runtime: 'hc', allowedPaths: p.allowedPaths };
  const pinned = { ...common, attempt, operatorBrief, reviewSpec, route,
    currentLessons: async () => [{ category: 'missed_edge_case' }, { category: 'missing_evidence' }],
    activeProjectMemory: async () => memory,
    projectContext: [taste, project.projectContext, before && `Pre-execution invariant and test plan: ${JSON.stringify(writerPlan)}`]
      .filter(Boolean).join('\n\n'), skillBlock: project.skillBlock,
    writerPlan: before ? undefined : writerPlan };
  const render = seat => api.attemptWorkerPrompt({ ...pinned, executor: seat, attempt: { ...attempt, executor: seat },
    blastRadius, codeContextMap: map.summary + (!before && map.truncated ? '\n(partial index)' : '') });
  const worker = await render(executor);
  // Counterfactual prefixes use all three cards with each writer held fixed.
  // Only the actual assigned worker above enters either token ledger.
  const prefixControl = p.repo === 'darkfactory' ? {
    workerDevin: executor === astra ? worker : await render(astra),
    workerAgy: executor === agy ? worker : await render(agy),
  } : {};
  async function fresh(reason, state, evidence) {
    const freshRework = { reason, sha: state.sha, evidence: before ? evidence : api.reworkEvidence(reason, evidence) };
    const message = before ? api.workerIntakePrompt({ ...common, brief: specs.block ?? specs.workerBrief, freshRework })
      : await api.attemptWorkerPrompt({ ...pinned, freshRework });
    assert.ok(message.includes(state.sha) && message.includes(specText));
    if (!before) assert.ok(message.includes(taste) && message.includes(items[0].text));
    return { message, context: state.current };
  }
  for (const text of [specText, ...p.allowedPaths, handoffPath, JSON.stringify(handoff), taste, items[0].text]) {
    assert.ok(worker.includes(text), 'worker missing pinned input: ' + text.slice(0, 32));
  }
  const primary = api.DEVIN_SWE_CRITIC;
  // These two v1 wiring expressions are private to execute() at ad6235f3.
  // The panel itself appends its station rubric and the candidate binding.
  const prompt = before ? api.formatReviewPrompt({ family: api.resolveModelFamily(primary),
    spec: [specs.reviewSpec, skills].join('\n\n'),
    diffContext: 'The review runner supplies the exact base-to-candidate diff and, for re-review rounds, the incremental previous-candidate-to-current diff as read-only evidence.',
    rules: [rules, taste].join('\n\n') }) : specs.reviewSpec;
  const submission = state => JSON.stringify({ ...handoff, candidate_sha: state.sha });
  return { card, submission, lead, worker, prefixControl, fresh, attempt, owner, prompt, primary,
    reviewContext: before ? undefined : { skills, taste, rules } };
}

export async function feedback(api, root, setup, state, finding) {
  const { attempt } = setup;
  const port = { verifyHeld: async () => ({ epoch: attempt.epoch }) };
  const { prepareWorkerFeedback } = api.createWorkerMessages({ inbox: join(root, 'inbox'), root, port });
  const reason = 'review_verdict:REVIEW_BLOCKED';
  const excerpt = `${finding.file}:${finding.line}: expected ${finding.expected}, actual ${finding.actual}`;
  const evidence = { reason, verdict: 'REVIEW_BLOCKED', checkpoint: 'abcdabcd', excerpt, findings: [finding] };
  if (attempt.repo_id === 'personal-intel') return setup.fresh(reason, state, evidence);
  const { messageText } = await prepareWorkerFeedback({ attempt, reason, evidence,
    feedbackId: 'replay-feedback', sha: state.sha });
  assert.ok(messageText.includes(finding.expected));
  // Eliminate only the machine-specific scratch directory prefix.
  return { message: messageText.replaceAll(root + '/inbox/', '/inbox/') };
}

async function inventory(source) {
  const entries = await readdir(source, { recursive: true, withFileTypes: true });
  return entries.filter(e => e.isFile()).map(e =>
    'candidate/' + join(e.parentPath, e.name).slice(source.length + 1)).sort();
}

function atif(model, response, parts = []) {
  const read = parts.map(({ path, content }, i) => ({ source: 'agent', model_name: model,
    tool_calls: [{ tool_call_id: 'read-' + i, function_name: 'read', arguments: { file_path: path } }],
    observation: { results: [{ source_call_id: 'read-' + i, content }] } }));
  return { code: 0, exportJson: JSON.stringify({ schema_version: 'ATIF-v1.7', session_id: 'fixture',
    agent: { name: 'devin' }, steps: [...read, { source: 'agent', model_name: model, message: JSON.stringify(response) }] }) };
}

export async function review(api, root, p, input, state, index, prior) {
  const { attempt, primary, prompt, reviewContext } = input;
  const { executor } = attempt;
  const subject_digest = sha([attempt.spec_digest, p.base, state.sha].join('/'));
  const binding = { worktree: p.tree, task_id: attempt.task_id, attempt_id: attempt.attempt_id,
    executor, candidate_sha: state.sha, base_sha: p.base, subject_digest, review_round: index + 1,
    ...(index ? { prior_sha: prior.sha, prior_findings: [prior.finding] } : {}) };
  const pass = { verdict: 'PASS', summary: 'All samples checked.', findings: [], checked_invariants: ['bounds'], subject_digest };
  const finding = { file: p.code, line: state.line, severity: 'P1', input: JSON.stringify(p.example),
    expected: 'Reject at exact equality.', actual: 'The predicate returns true. ' + p.threat,
    frequency: 4, harm: 8, red_sha: state.sha, green_sha: p.base };
  const vote = state.objection ? { ...pass, verdict: 'REWORK', summary: p.threat, findings: [finding] } : pass;
  const packets = {};
  let arbitration, arbitrationReply;
  const capture = async (transport, text, file) => {
    const round = transport === 'pi' ? 'round.diff' : 'round.patch';
    const full = await file('diff.patch');
    const active = index ? await file(round) : full;
    const named = reviewContext ? text.match(/review-\d+\.pack/g) : null;
    const paths = named ?? [reviewContext && text.includes('review.pack') ? 'review.pack' : index ? round : 'diff.patch'];
    const parts = await Promise.all(paths.map(async path => ({ path, content: await file(path) })));
    const path = paths[0];
    const packet = parts.map(part => part.content).join('');
    assert.ok(packet.startsWith(active) && active.includes(state.comparison), 'lossless patch and equality witness');
    for (const part of [subject_digest, input.owner.verbatim_owner_quote, skills, p.goal]) assert.ok(text.includes(part));
    if (index) assert.ok(text.includes(prior.finding.expected), 'unresolved blocker is required');
    if (reviewContext) assert.ok(text.includes(path), 'active packet named by production adapter');
    const reply = transport === 'dev' ? vote : pass;
    packets[transport] = { text, active, full, packet, path, parts, reply: JSON.stringify(reply) };
    return packets[transport];
  };
  const piRoot = join(root, 'pi');
  await mkdir(piRoot, { recursive: true });
  await writeFile(join(piRoot, 'auth.json'), '{"openai":{}}', { mode: 0o600 });
  const options = { journal: root, piRoot, prompt, reviewContext, hc: true, herdr: false,
    sandbox: async ({ snapshot, argv, mounts }) => {
      if (argv[0] === 'node') return { code: 0, stdout: JSON.stringify(await inventory(snapshot)) };
      const arg = key => argv[argv.indexOf(key) + 1];
      const { parts } = await capture('pi', argv.at(-1), name => {
        const mount = mounts.find(m => m.dst === '/review/' + name);
        return readFile(mount.src, 'utf8');
      });
      return { code: 0, stdout: [
        ...parts.flatMap(({ path, content }, i) => {
          const common = { toolCallId: 'read-' + i, toolName: 'read' };
          return [
            { type: 'tool_execution_start', ...common, args: { path: '/review/' + path } },
            { type: 'tool_execution_end', ...common, isError: false, result: { content: [{ type: 'text', text: content }] } },
          ];
        }),
        { type: 'message_end', message: { role: 'assistant', model: arg('--model'), provider: arg('--provider'),
          thinkingLevel: arg('--thinking'), stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify(pass) }] } },
        { type: 'agent_settled', aborted: false },
      ].map(e => JSON.stringify(e)).join('\n') };
    },
    transport: async ({ snapshot, publishSnapshot, prompt: text, model }) => {
      await publishSnapshot();
      const { parts } = await capture('agy', text, name => readFile(join(snapshot, name), 'utf8'));
      return { code: 0, cwd: snapshot, stdout: api.agyStreamFixture(pass, { model, cwd: snapshot, reads: parts.map(part => part.path) }) };
    },
    devinTransport: async ({ prompt: text, snapshot, mode, model }) => {
      if (mode === 'arbiter') {
        assert.ok(text.includes(subject_digest) && text.includes(finding.expected));
        // AGY hashes include a temporary cwd. Substitute equal-width
        // deterministic transcript IDs AFTER subject and transport checks.
        let seat = 0;
        arbitration = text.replace(/"transcript_sha256":"[a-f0-9]{64}"/g,
          () => '"transcript_sha256":"' + sha('fixture-' + seat++) + '"');
        arbitrationReply = { decision: 'directed_rework', subject_digest, directive: finding.expected,
          acceptor_score: 3, rationale: 'The independent equality case contradicts the contract.' };
        return atif(model, arbitrationReply);
      }
      const { parts } = await capture('dev', text, name => readFile(join(snapshot, name), 'utf8'));
      return atif(model, vote, parts);
    } };
  const { review } = api.l2CriticRunners({ makeRunner: api.isolatedDevinReviewRunner, options });
  const second = Object.hasOwn(p.panels[index], 'pi')
    ? { provider: 'openai', model: replayAstra(api).model.replace(/^(gpt-\d+)-(\d+)-astra-high$/, '$1.$2-astra'),
      reasoningLevel: 'medium' } : api.NEON_CRITIC;
  const receipt = await review(binding, { review: primary, executor, arbiter: api.DEVIN_OPUS_CRITIC,
    reviewPanel: { mode: 'panel', size: 2, preferredSecondarySeats: [second] } });
  assert.equal(receipt.status, state.objection ? 'REWORK' : 'PASS');
  assert.equal(Boolean(arbitration), state.objection);
  assert.deepEqual(Object.keys(packets).sort(), Object.keys(p.panels[index]).sort());
  return { packets, arbitration, arbitrationReply, finding, sha: state.sha };
}
