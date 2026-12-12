import test from 'node:test';
import assert from 'node:assert/strict';
import { ASTRA_MODEL, configurationUpdate, createAstraSession, registerAstraResponses } from './astra-responses.mjs';
import { formatArbiterPrompt, formatReviewPrompt, formatWorkerPrompt, resolveModelFamily } from './model-prompt-profiles.mjs';
import { buildExecutorCommand } from './worker-runtime.mjs';
import { l2CriticSpec } from './review-runner.mjs';
import { buildReviewInstruction } from './review-policy.mjs';

const context = { model: { id: ASTRA_MODEL, api: 'openai-responses' } };
const request = (effort, ...input) => ({ model: ASTRA_MODEL, reasoning: { effort, summary: 'auto' },
  input: [{ role: 'developer', content: 'pinned' }, { role: 'user', content: 'test' }, ...input] });
const reply = { role: 'assistant', content: 'checked' };
const rework = { role: 'user', content: 'verify failing case' };

test('routine Astra defaults to medium, only Responses with matching model flows through the hook', () => {
  const spec = { provider: 'pi', model: 'openai/' + ASTRA_MODEL };
  const built = buildExecutorCommand(spec, { prompt: 'x' });
  assert.equal(built.argv[built.argv.indexOf('--thinking') + 1], 'medium');
  assert.equal(l2CriticSpec(spec).reasoningLevel, 'medium');
  assert.equal(l2CriticSpec({ ...spec, reasoningLevel: 'persistent' }), null);
  assert.throws(() => buildExecutorCommand({ ...spec, effort: 'persistent' }, { prompt: 'x' }), /invalid_effort/);
  const hooks = {};
  registerAstraResponses({ on: (k, v) => { hooks[k] = v; } }, { positional: true, deny: code => { throw Error(code); } });
  const run = (payload, ctx = context) => hooks.before_provider_request({ payload }, ctx);
  assert.equal(run(request()).reasoning.effort, 'medium');
  assert.throws(() => run(request(), { model: { ...context.model, api: 'openai-completions' } }), /responses_required/);
  assert.throws(() => run({ ...request(), messages: [] }), /responses_required/);
  assert.throws(() => run({ ...request(), model: 'unknown' }), /responses_required/);
  assert.equal(run({}, { model: { id: 'other' } }), undefined);
  const command = { toolCallId: 'one' };
  hooks.tool_execution_start(command);
  assert.throws(() => run(request('high', reply, rework)), /not_drained/);
  hooks.tool_execution_end(command);
  assert.deepEqual(run(request('high', reply, rework)).input.at(-1), configurationUpdate('high'));
  hooks.session_start();
  assert.equal(run(request('high')).reasoning.effort, 'high');
});

test('positional effort preserves prior input, handles retries, later tools and a second change', () => {
  const send = createAstraSession({ positional: true });
  const before = send(request('medium'));
  const next = request('high', reply, rework);
  const after = send(next);
  assert.deepEqual(before.reasoning, after.reasoning);
  assert.deepEqual(after.input.slice(0, before.input.length), before.input);
  assert.deepEqual(after.input.at(-1), { type: 'configuration_update', reasoning: { effort: 'high' } });
  assert.deepEqual(send(next), after);
  assert.equal(next.input.length, 4);
  const last = send(request('medium', reply, rework, reply, rework));
  assert.deepEqual(last.input.slice(0, after.input.length), after.input);
  assert.deepEqual(last.input.at(-1), configurationUpdate('medium'));
  const fork = { ...request('medium'), input: [{ role: 'user', content: 'compacted' }] };
  assert.deepEqual(send(fork), fork);
});

test('capability required for synthesized updates. Never double-insert native updates or mix persistent with effort', () => {
  const send = createAstraSession();
  send(request('medium'));
  assert.throws(() => send(request('high', reply)), /unavailable/);
  const native = request('medium', reply, configurationUpdate('high'), rework);
  assert.deepEqual(send(native), native);
  const persistent = { ...request(), reasoning: { experimental: { persistent: { deadline: '24h' } } }, tools: [{ type: 'clock' }] };
  assert.throws(() => createAstraSession()(persistent), /persistent_conflict/);
  const long = () => createAstraSession({ allowPersistent: true });
  const persistentSession = long();
  assert.deepEqual(persistentSession(persistent), persistent);
  assert.throws(() => persistentSession(request('medium')), /persistent_conflict/);
  for (const changes of [{ tools: [] }, { reasoning: { ...persistent.reasoning, effort: 'medium' } },
    { reasoning: { experimental: { persistent: { deadline: '1h' } } } }, { input: [configurationUpdate('medium')] }]) {
    assert.throws(() => long()({ ...persistent, ...changes }), /persistent_conflict/);
  }
});

test('OpenAI role prompts require fresh evidence after compaction and maintain critical scope and output contracts', () => {
  const options = { family: 'openai', spec: 'exact card', rules: 'read only', guidance: 'decision', diffContext: 'change' };
  const seat = { provider: 'openai', model: ASTRA_MODEL };
  assert.equal(resolveModelFamily({ provider: 'devin', model: 'fusion-gpt-6-3-astra-medium-sidekick-swe-2-1-medium' }), 'openai');
  const worker = formatWorkerPrompt({ ...options, basePrompt: 'contract', scopeFenceBlock: 'fence' });
  assert.match(worker, /Do not launch another factory/);
  const prompt = reviewContext => buildReviewInstruction({ binding: { task_id: '1' }, seat, reviewContext });
  for (const text of [worker, formatReviewPrompt(options), formatArbiterPrompt(options), prompt(), prompt({})]) {
    assert.equal(text.match(/After any context compaction/g)?.length, 1);
    assert.match(text, /NEVER guess missing history/);
    assert.match(text, /Re-read from disk/);
    assert.match(text, /git SHAs/);
  }
});
