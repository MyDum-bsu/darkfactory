import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { SEED_PROFILE } from './model-scorecard.mjs';
import { fileURLToPath } from 'node:url';
import { assertPolicyModelMatrix, isApprovedModel, isL2RunnableEntry } from './model-registry.mjs';
import { retiredModelViolation } from './model-retirement.mjs';
import { APPROVED_AGY_CRITICS, APPROVED_DEVIN_CRITICS, defaultReviewRoles, isLegacyPiReview } from './review-policy.mjs';
import { executorFamily, l2CriticSpec, runnerReviewSpec } from './review-runner.mjs';
import { isApprovedWorker } from './run-adaptive.mjs';
import { normalizeExecutor } from './worker-runtime.mjs';
import { DEFAULT_ARBITER, DEFAULT_CRITIC, selectEscalationReviewer, selectWorker } from './worker-selector.mjs';
import { parseRoleSpec } from '../ops/fleet-switch-role.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
// Independent of production checks. Scan new files as well as today's list of
// registries, shell scripts, nested presets, live probes and templates. Only
// offline tests can contain negative fixtures. Exempt exact historical lines
// so adding a launch target in the same file still fails the build.
const pin = /(?:gpt[-_ ]6[._-]2[-_ ]astra|astra[-_ ]?6[._-]?2(?![a-z0-9])|claude[-_ ]sonnet(?![a-z0-9])|gemini[-_ ]4[-_ ]argon)/i;

const historical = new Map([
  ['ops/df-explain.mjs', ["const HISTORICAL_OPENAI = ['gpt-6.2-astra'];"]],
  ['board_pipeline/telemetry.mjs', [
    "'claude-sonnet': Object.freeze({ input: 3, output: 15, cached_input: 0.3 }),",
    "[/^claude-sonnet(?:-|$)/, 'claude-sonnet'],",
  ]],
  ['ops/herdr/app/mods/df-status/main.js', ['.replace(/^claude-sonnet-/i, "sonnet-")']],
]);

test('no retired model in runnable code, live tests, catalogs or policy templates', () => {
  const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  }).split('\0').filter(Boolean);
  const seen = new Set(), violations = [];
  for (const file of files) {
    if (/^(\.audit-inputs|\.board|node_modules)\//.test(file) ||
        (/\.(test|spec)\.[cm]?[jt]s$/.test(file) && !file.includes('.live.')) ||
        (/\.(md|png|jpe?g|gif|svg|woff2?|pdf|ico)$/i.test(file) && !file.startsWith('.darkfactory/'))) continue;
    const path = join(root, file);
    if (!lstatSync(path).isFile()) continue;
    seen.add(file);
    const content = readFileSync(path, 'utf8');
    content.split('\n').forEach((line, index) => {
      if (historical.get(file)?.includes(line.trim())) return;
      if (pin.test(line)) violations.push(file + ':' + (index + 1));
    });
  }
  for (const path of ['board_pipeline/review-policy.mjs', 'board_pipeline/agy-stream.cjs',
    'board_pipeline/review-runner.live.test.mjs', 'ops/local/models-catalog.example.yaml',
    'ops/fleet-switch-role.mjs', 'ops/token-bench/runners.mjs']) assert.ok(seen.has(path), path);
  assert.deepEqual(violations, [], 'Retired model pin(s) at ' + violations.join(', '));
});

test('retirement applies to explicit overrides, nested aliases, old Fusion pins and external catalogs', () => {
  for (const [provider, model] of [['openai', 'gpt-6.2-astra'], ['pi', 'openai/GPT-6.2-ASTRA'],
    ['devin', 'gpt-6-2-astra-medium'], ['acp-devin', 'fusion-gpt-6-2-astra-high-sidekick-swe-2-1-medium'],
    ['agy', 'claude-sonnet-5.5'], ['devin', 'claude-sonnet-5-5-high'], ['google', 'gemini-4-argon'],
    ['pi', 'google/gemini-4-argon-medium'], ['openai', 'astra62'], ['openai', 'GPT_6_2_ASTRA'],
    ['devin', 'claude-sonnet'], ['devin', 'claude_sonnet_5'], ['agy', 'gemini_4_argon']]) {
    const spec = { provider, model, reasoningLevel: 'medium' };
    assert.match(model, pin);
    assert.equal(retiredModelViolation(spec), 'model_retired');
    assert.equal(isApprovedWorker(spec), false);
    assert.throws(() => normalizeExecutor(spec), /model_retired/);
    assert.equal(isApprovedModel(spec, { catalog: { models: [{ ...spec, status: 'active' }] } }), false);
    assert.equal(isL2RunnableEntry(spec), false);
    assert.equal(executorFamily(spec), null);
    assert.equal(runnerReviewSpec(spec), null);
    assert.equal(l2CriticSpec(spec), null);
    assert.equal(isLegacyPiReview(spec), false);
    for (const role of ['worker', 'critic', 'arbiter']) {
      assert.throws(() => parseRoleSpec(provider + '/' + model, role), /model_retired/);
    }
  }
});

test('Astra 6.3 is runnable on both transports and all generated policy defaults are clean', () => {
  const critic = { provider: 'openai', model: 'gpt-6.3-astra', reasoningLevel: 'medium' };
  assert.equal(isApprovedWorker({ provider: 'pi', model: 'openai/' + critic.model }), true);
  assert.deepEqual(parseRoleSpec('openai/gpt-6.3-astra', 'critic'), critic);
  assert.equal(isLegacyPiReview(critic), true);
  for (const reasoningLevel of ['medium', 'high', 'xhigh']) {
    const model = 'gpt-6-3-astra-' + reasoningLevel;
    assert.deepEqual(l2CriticSpec({ provider: 'acp-devin', model }), { provider: 'devin', model, reasoningLevel });
    assert.equal(executorFamily({ provider: 'devin', model }), 'openai');
  }
  for (const spec of [...selectWorker(), ...APPROVED_AGY_CRITICS, ...APPROVED_DEVIN_CRITICS,
    ...Object.values(defaultReviewRoles({})), ...Object.values(defaultReviewRoles({ DF_AGY_KEYRING_ITEM: 'fixture' }))]) {
    assert.doesNotMatch(spec.model, pin);
    assert.equal(retiredModelViolation(spec), null);
  }
});

test('Sol cannot be selected by L2 defaults, escalation, routing templates or overrides', () => {
  const sol = /gpt[-_ ]6[._-]2[-_ ]sol/i;
  const clean = value => assert.doesNotMatch(JSON.stringify(value), sol);
  clean([DEFAULT_CRITIC, DEFAULT_ARBITER, APPROVED_AGY_CRITICS, APPROVED_DEVIN_CRITICS,
    defaultReviewRoles({}), defaultReviewRoles({ DF_AGY_KEYRING_ITEM: 'fixture' }),
    SEED_PROFILE.filter(entry => entry.role !== 'worker')]);
  const worker = { provider: 'acp-devin', model: 'swe-2-1-high' };
  for (const critic of [DEFAULT_CRITIC, DEFAULT_ARBITER]) {
    const result = selectEscalationReviewer({ trigger: 'security_gate', triad: { worker, critic } });
    assert.equal(result.outcome, 'fallback');
    clean(result.reviewer);
  }
  const template = name => readFileSync(join(root, 'ops/local', name), 'utf8');
  clean(JSON.parse(template('routes.example.json')).workerPresets.reviewer);
  const catalog = parse(template('models-catalog.example.yaml')).models;
  for (const entry of catalog.filter(m => sol.test(m.id) || sol.test(m.model))) {
    assert.ok(!entry.capabilities.includes('review'));
    assert.equal(entry.status, 'disabled');
    assert.equal(entry.until, undefined);
  }
  for (const { candidates } of Object.values(parse(template('routing-policy.example.yaml')).modes)) {
    for (const id of [...candidates.reviewer, ...candidates.arbiter, ...candidates.ux_critic]) {
      clean([id, catalog.find(m => m.id === id)?.model]);
    }
  }
  for (const spec of [{ provider: 'openai', model: 'gpt-6.2-sol' },
    { provider: 'pi', model: 'openai/GPT-6.2-SOL' }, { provider: 'devin', model: 'gpt-6-2-sol-high' }]) {
    assert.equal(isL2RunnableEntry(spec), false);
    assert.throws(() => assertPolicyModelMatrix({ policy: { arbiter: spec } }), /model_not_approved:arbiter/);
    assert.equal(runnerReviewSpec(spec), null);
    for (const role of ['critic', 'arbiter']) {
      assert.throws(() => parseRoleSpec(JSON.stringify(spec), role), /sol_reviewer_forbidden/);
    }
  }
});
