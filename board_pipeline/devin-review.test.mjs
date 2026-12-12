import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { commitFile, neonFixture } from './review-test-fixture.mjs';
import { ReviewDenied } from './review-runner.mjs';

const MODULE_PATH = fileURLToPath(new URL('./devin-review.mjs', import.meta.url));

async function loadDevinReview() {
  assert.equal(existsSync(MODULE_PATH), true, 'board_pipeline/devin-review.mjs must exist');
  return import('./devin-review.mjs');
}

const subject_digest = 'a'.repeat(64);
const devinOpus = { provider: 'devin', model: 'claude-opus-5-5-high', reasoningLevel: 'high' };
const devinAstra = { provider: 'devin', model: 'gpt-6-3-astra-high', reasoningLevel: 'high' };
const passVerdict = {
  verdict: 'PASS',
  subject_digest,
  summary: 'Matches the specification.',
  findings: [],
  checked_invariants: ['arithmetic'],
};

function makeAtif({ model = 'claude-opus-5-5-high', generationModel, steps, finalMetrics,
  sessionId = 'devin-sess-1', schemaVersion = 'ATIF-v1.7', agentName = 'devin' } = {}) {
  return JSON.stringify({
    schema_version: schemaVersion,
    session_id: sessionId,
    agent: { name: agentName, version: '3000.14.30821' },
    steps: steps ?? [
      {
        source: 'agent',
        model_name: model,
        ...(generationModel !== undefined ? { extra: { generation_model: generationModel } } : {}),
        tool_calls: [{ tool_call_id: 'c1', function_name: 'read', arguments: { file_path: 'diff.patch' } }],
        observation: { results: [{ source_call_id: 'c1', content: '+export const sum = ...' }] },
      },
      {
        source: 'agent',
        model_name: model,
        ...(generationModel !== undefined ? { extra: { generation_model: generationModel } } : {}),
        message: JSON.stringify(passVerdict),
      },
    ],
    ...(finalMetrics !== undefined ? { final_metrics: finalMetrics } : {
      final_metrics: { total_prompt_tokens: 120, total_completion_tokens: 40, total_cached_tokens: 20 },
    }),
  });
}

test('devin-review exports catalog, isolation, egress, and timeout resolver', async () => {
  const mod = await loadDevinReview();
  assert.equal(mod.DEVIN_ISOLATION, 'docker-ro-pack+host-devin-landlock-ro-v1');
  assert.deepEqual([...mod.DEVIN_EGRESS], ['server.codeium.com:443', 'api.devin.ai:443']);
  assert.equal(mod.APPROVED_DEVIN_CRITICS.length, 13);
  assert.deepEqual(mod.resolveDevinTimeouts({ env: {} }), { idleTimeoutMs: 180_000, maxWallMs: 1_800_000 });
  assert.deepEqual(mod.resolveDevinTimeouts({ timeoutMs: 5_000, env: {} }), { idleTimeoutMs: 5_000, maxWallMs: 5_000 });
  assert.deepEqual(
    mod.resolveDevinTimeouts({ env: { DF_DEVIN_IDLE_TIMEOUT_MS: '60000', DF_DEVIN_MAX_WALL_MS: '600000' } }),
    { idleTimeoutMs: 60_000, maxWallMs: 600_000 },
  );
  assert.throws(() => mod.resolveDevinTimeouts({ idleTimeoutMs: 0 }), { reason: 'devin_timeout_config_invalid' });
});

test('parseDevinTranscript enforces ATIF-v1.7, model match, tool allowlist, snapshot path confinement, and usage', async t => {
  const mod = await loadDevinReview();
  const snap = await mkdtemp(join(tmpdir(), 'devin-atif-snap-'));
  t.after(() => rm(snap, { recursive: true, force: true }));
  await writeFile(join(snap, 'diff.patch'), '+line\n');
  await mkdir(join(snap, 'candidate'));
  await writeFile(join(snap, 'candidate', 'sum.js'), 'export const x = 1;\n');

  const ok = mod.parseDevinTranscript(makeAtif({ generationModel: 'claude-opus-5-5-high' }), snap,
    { expectedModel: 'claude-opus-5-5-high', mode: 'critic' });
  assert.equal(ok.sessionId, 'devin-sess-1');
  assert.deepEqual(ok.verifiedReads, ['diff.patch']);
  const partial = JSON.parse(makeAtif());
  partial.steps[0].tool_calls[0].arguments.limit = 1;
  assert.deepEqual(mod.parseDevinTranscript(JSON.stringify(partial), snap,
    { expectedModel: 'claude-opus-5-5-high', mode: 'critic' }).verifiedReads, []);
  assert.deepEqual(ok.usage, { input: 120, output: 40, cached: 20 });
  assert.equal(JSON.parse(ok.text).verdict, 'PASS');

  // Missing / oversized / malformed JSON / bad schema / empty agent steps.
  assert.throws(() => mod.parseDevinTranscript(null, snap, { expectedModel: 'claude-opus-5-5-high' }),
    { reason: 'devin_export_missing' });
  assert.throws(() => mod.parseDevinTranscript('not-json', snap, { expectedModel: 'claude-opus-5-5-high' }),
    { reason: 'devin_export_invalid' });
  assert.throws(() => mod.parseDevinTranscript('x'.repeat(8 * 1024 * 1024 + 1), snap,
    { expectedModel: 'claude-opus-5-5-high' }), { reason: 'devin_export_invalid' });
  assert.throws(() => mod.parseDevinTranscript(makeAtif({ schemaVersion: 'ATIF-v1.6' }), snap,
    { expectedModel: 'claude-opus-5-5-high' }), { reason: 'devin_export_invalid' });
  assert.throws(() => mod.parseDevinTranscript(makeAtif({ agentName: 'other' }), snap,
    { expectedModel: 'claude-opus-5-5-high' }), { reason: 'devin_export_invalid' });
  assert.throws(() => mod.parseDevinTranscript(makeAtif({ sessionId: '' }), snap,
    { expectedModel: 'claude-opus-5-5-high' }), { reason: 'devin_export_invalid' });
  assert.throws(() => mod.parseDevinTranscript(makeAtif({ steps: [{ source: 'user', message: 'hi' }] }), snap,
    { expectedModel: 'claude-opus-5-5-high' }), { reason: 'devin_response_missing' });

  // Model mismatch in model_name or extra.generation_model.
  assert.throws(() => mod.parseDevinTranscript(makeAtif({ model: 'swe-2-1-high' }), snap,
    { expectedModel: 'claude-opus-5-5-high', mode: 'critic' }), { reason: 'review_model_mismatch' });
  assert.throws(() => mod.parseDevinTranscript(makeAtif({ generationModel: 'swe-2-1-high' }), snap,
    { expectedModel: 'claude-opus-5-5-high', mode: 'critic' }), { reason: 'review_model_mismatch' });
  assert.throws(() => mod.parseDevinTranscript(makeAtif({ model: 'swe-2-1-high', steps: [{ source: 'agent', model_name: 'swe-2-1-high', message: '{}' }] }), snap,
    { expectedModel: 'claude-opus-5-5-high', mode: 'arbiter' }), { reason: 'arbiter_model_mismatch' });

  // Forbidden tools & path escape attach { tool, keys } diagnostics.
  let forbiddenErr;
  try {
    mod.parseDevinTranscript(makeAtif({
      steps: [{
        source: 'agent',
        model_name: 'claude-opus-5-5-high',
        tool_calls: [{ function_name: 'exec', arguments: { command: 'rm -rf /' } }],
        message: JSON.stringify(passVerdict),
      }],
    }), snap, { expectedModel: 'claude-opus-5-5-high', mode: 'critic' });
  } catch (err) { forbiddenErr = err; }
  assert.ok(forbiddenErr instanceof ReviewDenied);
  assert.equal(forbiddenErr.reason, 'review_tool_use_forbidden');
  assert.deepEqual(forbiddenErr.forbidden, { tool: 'exec', keys: ['command'] });

  // Path escape on allowed read/grep/find_file_by_name is rejected.
  for (const [tool, key, badPath] of [
    ['read', 'file_path', '../etc/passwd'],
    ['grep', 'search_path', '/etc/passwd'],
    ['find_file_by_name', 'directory', '../../outside'],
    ['grep', 'root', '/tmp'],
    ['read', 'path', '~/secret'],
  ]) {
    assert.throws(() => mod.parseDevinTranscript(makeAtif({
      steps: [{
        source: 'agent',
        model_name: 'claude-opus-5-5-high',
        tool_calls: [{ function_name: tool, arguments: { [key]: badPath } }],
        message: JSON.stringify(passVerdict),
      }],
    }), snap, { expectedModel: 'claude-opus-5-5-high', mode: 'critic' }), { reason: 'review_tool_use_forbidden' });
  }

  // Allowed grep and find_file_by_name inside snapshotDir pass, without polluting verifiedReads.
  const withSearch = mod.parseDevinTranscript(makeAtif({
    steps: [
      {
        source: 'agent',
        model_name: 'claude-opus-5-5-high',
        tool_calls: [
          { tool_call_id: 'g1', function_name: 'grep', arguments: { search_path: 'candidate', pattern: 'sum' } },
          { tool_call_id: 'f1', function_name: 'find_file_by_name', arguments: { directory: '.', pattern: '*.js' } },
          { tool_call_id: 'r1', function_name: 'read', arguments: { file_path: join(snap, 'diff.patch') } },
        ],
        observation: {
          results: [
            { source_call_id: 'g1', content: 'candidate/sum.js:1' },
            { source_call_id: 'f1', content: 'candidate/sum.js' },
            { source_call_id: 'r1', content: '+export const sum = (a, b) => a + b;' },
          ],
        },
      },
      { source: 'agent', model_name: 'claude-opus-5-5-high', message: JSON.stringify(passVerdict) },
    ],
    finalMetrics: null,
  }), snap, { expectedModel: 'claude-opus-5-5-high', mode: 'critic' });
  assert.deepEqual(withSearch.verifiedReads, ['diff.patch']);
  assert.equal(withSearch.usage, null);

  // Unobserved, unattributed, mismatched-id, or non-agent reads are NEVER credited in verifiedReads.
  for (const badSteps of [
    // No observation at all.
    [
      {
        source: 'agent',
        model_name: 'claude-opus-5-5-high',
        tool_calls: [{ tool_call_id: 'r1', function_name: 'read', arguments: { file_path: 'diff.patch' } }],
      },
      { source: 'agent', model_name: 'claude-opus-5-5-high', message: JSON.stringify(passVerdict) },
    ],
    // Empty observation results.
    [
      {
        source: 'agent',
        model_name: 'claude-opus-5-5-high',
        tool_calls: [{ tool_call_id: 'r1', function_name: 'read', arguments: { file_path: 'diff.patch' } }],
        observation: { results: [] },
      },
      { source: 'agent', model_name: 'claude-opus-5-5-high', message: JSON.stringify(passVerdict) },
    ],
    // Mismatched source_call_id.
    [
      {
        source: 'agent',
        model_name: 'claude-opus-5-5-high',
        tool_calls: [{ tool_call_id: 'r1', function_name: 'read', arguments: { file_path: 'diff.patch' } }],
        observation: { results: [{ source_call_id: 'other', content: '+diff' }] },
      },
      { source: 'agent', model_name: 'claude-opus-5-5-high', message: JSON.stringify(passVerdict) },
    ],
    // Missing tool_call_id on read call.
    [
      {
        source: 'agent',
        model_name: 'claude-opus-5-5-high',
        tool_calls: [{ function_name: 'read', arguments: { file_path: 'diff.patch' } }],
        observation: { results: [{ source_call_id: 'r1', content: '+diff' }] },
      },
      { source: 'agent', model_name: 'claude-opus-5-5-high', message: JSON.stringify(passVerdict) },
    ],
    // Non-agent step attempting to claim a diff read.
    [
      {
        source: 'user',
        tool_calls: [{ tool_call_id: 'r1', function_name: 'read', arguments: { file_path: 'diff.patch' } }],
        observation: { results: [{ source_call_id: 'r1', content: '+diff' }] },
      },
      { source: 'agent', model_name: 'claude-opus-5-5-high', message: JSON.stringify(passVerdict) },
    ],
    // Pending status with no content (or even with content) is not a completed read.
    [
      {
        source: 'agent',
        model_name: 'claude-opus-5-5-high',
        tool_calls: [{ tool_call_id: 'p1', function_name: 'read', arguments: { file_path: 'diff.patch' } }],
        observation: { results: [{ source_call_id: 'p1', status: 'pending' }] },
      },
      { source: 'agent', model_name: 'claude-opus-5-5-high', message: JSON.stringify(passVerdict) },
    ],
    [
      {
        source: 'agent',
        model_name: 'claude-opus-5-5-high',
        tool_calls: [{ tool_call_id: 'p2', function_name: 'read', arguments: { file_path: 'diff.patch' } }],
        observation: { results: [{ source_call_id: 'p2', status: 'pending', content: '' }] },
      },
      { source: 'agent', model_name: 'claude-opus-5-5-high', message: JSON.stringify(passVerdict) },
    ],
    // Observation with no content payload or failed ok/exit_code is not a completed read.
    [
      {
        source: 'agent',
        model_name: 'claude-opus-5-5-high',
        tool_calls: [{ tool_call_id: 'nc1', function_name: 'read', arguments: { file_path: 'diff.patch' } }],
        observation: { results: [{ source_call_id: 'nc1', status: 'completed' }] },
      },
      { source: 'agent', model_name: 'claude-opus-5-5-high', message: JSON.stringify(passVerdict) },
    ],
    [
      {
        source: 'agent',
        model_name: 'claude-opus-5-5-high',
        tool_calls: [{ tool_call_id: 'ok0', function_name: 'read', arguments: { file_path: 'diff.patch' } }],
        observation: { results: [{ source_call_id: 'ok0', ok: false, content: '+diff' }] },
      },
      { source: 'agent', model_name: 'claude-opus-5-5-high', message: JSON.stringify(passVerdict) },
    ],
    // Duplicate tool_call_id shared between candidate read and diff.patch read is ambiguous and never credited.
    [
      {
        source: 'agent',
        model_name: 'claude-opus-5-5-high',
        tool_calls: [
          { tool_call_id: 'dup1', function_name: 'read', arguments: { file_path: 'candidate/sum.js' } },
          { tool_call_id: 'dup1', function_name: 'read', arguments: { file_path: 'diff.patch' } },
        ],
        observation: { results: [{ source_call_id: 'dup1', content: 'export const sum = ...' }] },
      },
      { source: 'agent', model_name: 'claude-opus-5-5-high', message: JSON.stringify(passVerdict) },
    ],
    // Duplicate tool_call_id reused across separate steps is ambiguous and never credited.
    [
      {
        source: 'agent',
        model_name: 'claude-opus-5-5-high',
        tool_calls: [{ tool_call_id: 'dup2', function_name: 'read', arguments: { file_path: 'candidate/sum.js' } }],
        observation: { results: [{ source_call_id: 'dup2', content: 'export const sum = ...' }] },
      },
      {
        source: 'agent',
        model_name: 'claude-opus-5-5-high',
        tool_calls: [{ tool_call_id: 'dup2', function_name: 'read', arguments: { file_path: 'diff.patch' } }],
        observation: { results: [{ source_call_id: 'dup2', content: '+diff' }] },
      },
      { source: 'agent', model_name: 'claude-opus-5-5-high', message: JSON.stringify(passVerdict) },
    ],
    // Duplicate observation results for the same source_call_id are ambiguous and never credited.
    [
      {
        source: 'agent',
        model_name: 'claude-opus-5-5-high',
        tool_calls: [{ tool_call_id: 'dupObs', function_name: 'read', arguments: { file_path: 'diff.patch' } }],
        observation: {
          results: [
            { source_call_id: 'dupObs', status: 'pending' },
            { source_call_id: 'dupObs', status: 'completed', content: '+diff' },
          ],
        },
      },
      { source: 'agent', model_name: 'claude-opus-5-5-high', message: JSON.stringify(passVerdict) },
    ],
    // Unattributed failure or incomplete status in the same step invalidates the step's read evidence.
    ...[
      { status: 'failed' },
      { status: 'error' },
      { status: 'pending' },
      { ok: false },
      { exit_code: 1 },
      { is_error: true },
    ].map((badUnattributed, idx) => [
      {
        source: 'agent',
        model_name: 'claude-opus-5-5-high',
        tool_calls: [{ tool_call_id: `uerr-${idx}`, function_name: 'read', arguments: { file_path: 'diff.patch' } }],
        observation: {
          results: [
            { source_call_id: `uerr-${idx}`, content: '+diff' },
            badUnattributed,
          ],
        },
      },
      { source: 'agent', model_name: 'claude-opus-5-5-high', message: JSON.stringify(passVerdict) },
    ]),
  ]) {
    const unverified = mod.parseDevinTranscript(makeAtif({ steps: badSteps }), snap,
      { expectedModel: 'claude-opus-5-5-high', mode: 'critic' });
    assert.deepEqual(unverified.verifiedReads, []);
  }

  // Control: explicit completed status with text-part content array and unique ID is credited.
  const structuredObs = mod.parseDevinTranscript(makeAtif({
    steps: [
      {
        source: 'agent',
        model_name: 'claude-opus-5-5-high',
        tool_calls: [{ tool_call_id: 'ok-parts', function_name: 'read', arguments: { file_path: 'diff.patch' } }],
        observation: {
          results: [{
            source_call_id: 'ok-parts',
            status: 'completed',
            content: [{ type: 'text', text: '+export const sum = (a, b) => a + b;' }],
          }],
        },
      },
      { source: 'agent', model_name: 'claude-opus-5-5-high', message: JSON.stringify(passVerdict) },
    ],
  }), snap, { expectedModel: 'claude-opus-5-5-high', mode: 'critic' });
  assert.deepEqual(structuredObs.verifiedReads, ['diff.patch']);

  // Arbiter mode forbids ALL tools, including read.
  assert.throws(() => mod.parseDevinTranscript(makeAtif(), snap,
    { expectedModel: 'claude-opus-5-5-high', mode: 'arbiter' }), { reason: 'arbiter_tool_use_forbidden' });

  // Usage falls back to per-step metrics when final_metrics is absent.
  const stepMetrics = mod.parseDevinTranscript(makeAtif({
    finalMetrics: null,
    steps: [
      { source: 'agent', model_name: 'claude-opus-5-5-high', metrics: { prompt_tokens: 50, completion_tokens: 10, cached_tokens: 5 }, message: 'thinking' },
      { source: 'agent', model_name: 'claude-opus-5-5-high', metrics: { prompt_tokens: 70, completion_tokens: 20, cached_tokens: 15 }, message: JSON.stringify(passVerdict) },
    ],
  }), snap, { expectedModel: 'claude-opus-5-5-high', mode: 'arbiter' });
  assert.deepEqual(stepMetrics.usage, { input: 120, output: 30, cached: 20 });
});

test('hostDevinTransport verifies enrolled binary/creds, stages RO control and minimal env, and builds verified argv', async t => {
  const mod = await loadDevinReview();
  const dir = await mkdtemp(join(tmpdir(), 'devin-transport-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binary = join(dir, 'devin');
  const creds = join(dir, 'credentials.toml');
  const snapshot = join(dir, 'snapshot');
  await writeFile(binary, '#!/bin/sh\n', { mode: 0o755 });
  await writeFile(creds, 'api_key = "synthetic"\n', { mode: 0o600 });
  await mkdir(snapshot, { mode: 0o500 });
  t.after(() => chmod(snapshot, 0o700).catch(() => {}));

  let observed = null;
  await mod.hostDevinTransport({
    prompt: 'Review diff.patch carefully.',
    snapshot,
    model: 'claude-opus-5-5-high',
    env: {
      DF_DEVIN_BINARY: binary,
      DF_DEVIN_CREDENTIALS_FILE: creds,
      DF_MODEL_PROXY_DIRECT: '1',
      BOARD_TOKEN: 'secret-lease',
      SSH_AUTH_SOCK: '/tmp/ssh.sock',
    },
    launch: async req => {
      const cfg = JSON.parse(await readFile(req.configPath, 'utf8'));
      const stagedPrompt = await readFile(req.promptPath, 'utf8');
      const stagedCredsPath = join(req.env.HOME, '.local', 'share', 'devin', 'credentials.toml');
      const credsMode = (await lstat(stagedCredsPath)).mode & 0o777;
      const controlMode = (await lstat(req.boundary.control)).mode & 0o777;
      const cfgMode = (await lstat(req.configPath)).mode & 0o777;
      const promptMode = (await lstat(req.promptPath)).mode & 0o777;
      observed = { req, cfg, stagedPrompt, credsMode, controlMode, cfgMode, promptMode };
      await writeFile(req.exportPath, makeAtif(), { mode: 0o600 });
      return { code: 0, stdout: '', stderr: '', cwd: req.cwd };
    },
  });

  assert.deepEqual(observed.cfg, { version: 1, shell: { setup_complete: true }, permission_mode: 'auto' });
  assert.equal(observed.stagedPrompt, 'Review diff.patch carefully.');
  assert.equal(observed.credsMode, 0o600);
  assert.equal(observed.controlMode, 0o500);
  assert.equal(observed.cfgMode, 0o400);
  assert.equal(observed.promptMode, 0o400);
  assert.deepEqual(observed.req.argv, [
    '--process-model', 'in-process',
    '--config', observed.req.configPath,
    '--permission-mode', 'auto',
    '--respect-workspace-trust', 'false',
    '--model', 'claude-opus-5-5-high',
    '--verbosity', '0',
    '--export', observed.req.exportPath,
    '--prompt-file', observed.req.promptPath,
    '-p',
  ]);
  assert.equal(observed.req.env.PATH, '/usr/bin:/bin');
  assert.equal(observed.req.env.LANG, 'C.UTF-8');
  assert.equal(observed.req.env.NO_PROXY, '');
  assert.equal(Object.hasOwn(observed.req.env, 'BOARD_TOKEN'), false);
  assert.equal(Object.hasOwn(observed.req.env, 'SSH_AUTH_SOCK'), false);
  assert.ok(observed.req.boundary.proxyPort > 0 && observed.req.boundary.proxyPort !== 44100);
  assert.ok(observed.req.boundary.launcher.endsWith('agy-landlock.py'));

  // Group/world-readable creds fail closed with devin_credentials_not_enrolled.
  await chmod(creds, 0o644);
  await assert.rejects(mod.hostDevinTransport({
    prompt: 'x', snapshot, model: 'claude-opus-5-5-high',
    env: { DF_DEVIN_BINARY: binary, DF_DEVIN_CREDENTIALS_FILE: creds, DF_MODEL_PROXY_DIRECT: '1' },
    launch: async () => assert.fail('must not launch'),
  }), { reason: 'devin_credentials_not_enrolled' });
  await chmod(creds, 0o600);

  // World-writable binary fails closed with devin_binary_not_enrolled.
  await chmod(binary, 0o777);
  await assert.rejects(mod.hostDevinTransport({
    prompt: 'x', snapshot, model: 'claude-opus-5-5-high',
    env: { DF_DEVIN_BINARY: binary, DF_DEVIN_CREDENTIALS_FILE: creds, DF_MODEL_PROXY_DIRECT: '1' },
    launch: async () => assert.fail('must not launch'),
  }), { reason: 'devin_binary_not_enrolled' });
});

test('isolatedDevinReviewRunner stages RO snapshot, checks drift/diff-read/severity-gating, and returns attested receipt', async t => {
  const mod = await loadDevinReview();
  const { repo, journal, binding: base } = await neonFixture(t);
  const candidate_sha = await commitFile(repo, 'export const sum = (a, b) => a + b;\n');
  const binding = { ...base, candidate_sha, subject_digest };
  const profile = { executor: 'acp-devin/swe-2-1-high', review: devinOpus };
  const sandbox = async () => ({ code: 0, stdout: '["candidate/sum.js"]' });

  // Happy path PASS with verified diff.patch read.
  const runner = mod.isolatedDevinReviewRunner({
    journal,
    prompt: 'Check arithmetic specification.',
    sandbox,
    transport: async req => {
      assert.match(req.prompt, /diff\.patch/);
      assert.match(req.prompt, /read/);
      assert.match(req.prompt, /grep/);
      assert.match(req.prompt, /find_file_by_name/);
      assert.match(req.prompt, new RegExp(subject_digest));
      assert.match(await readFile(join(req.snapshot, 'diff.patch'), 'utf8'), /\+export const sum/);
      return { code: 0, cwd: req.snapshot, exportJson: makeAtif() };
    },
  });
  const receipt = await runner(binding, profile);
  assert.equal(receipt.verdict, 'REVIEW_OK');
  assert.equal(receipt.isolation, mod.DEVIN_ISOLATION);
  assert.deepEqual(receipt.actual, devinOpus);
  assert.equal(receipt.snapshot_reads, 1);
  assert.deepEqual(receipt.usage, { input: 120, output: 40, cached: 20 });
  const journalMode = (await lstat(join(journal, receipt.transcript_file))).mode & 0o777;
  assert.equal(journalMode, 0o600);

  // PASS without reading diff.patch fails closed with devin_diff_unread.
  const unreadRunner = mod.isolatedDevinReviewRunner({
    journal,
    sandbox,
    transport: async req => ({
      code: 0,
      cwd: req.snapshot,
      exportJson: makeAtif({
        steps: [
          {
            source: 'agent',
            model_name: 'claude-opus-5-5-high',
            tool_calls: [{ function_name: 'read', arguments: { file_path: 'files.json' } }],
          },
          { source: 'agent', model_name: 'claude-opus-5-5-high', message: JSON.stringify(passVerdict) },
        ],
      }),
    }),
  });
  await assert.rejects(unreadRunner(binding, profile), { reason: 'devin_diff_unread' });

  // Worktree drift during review fails closed in finally.
  const driftRunner = mod.isolatedDevinReviewRunner({
    journal,
    sandbox,
    transport: async req => {
      await writeFile(join(binding.worktree, 'sum.js'), 'mutated during review\n');
      return { code: 0, cwd: req.snapshot, exportJson: makeAtif() };
    },
  });
  await assert.rejects(driftRunner(binding, profile), { reason: 'worktree_drift_during_review' });
});

test('isolatedDevinArbiterRunner runs on empty 0500 dir, enforces zero tools, score rubric, and subject_digest', async t => {
  const mod = await loadDevinReview();
  const journal = await mkdtemp(join(tmpdir(), 'devin-arb-journal-'));
  t.after(() => rm(journal, { recursive: true, force: true }));
  const decision = {
    decision: 'accept_with_notes',
    subject_digest,
    notes: 'Non-blocking nit only.',
    acceptor_score: 5,
    rationale: 'Meets every spec requirement.',
  };

  let snapMode = null;
  const run = mod.isolatedDevinArbiterRunner({
    journal,
    prompt: 'Spec text.',
    transport: async req => {
      snapMode = (await lstat(req.snapshot)).mode & 0o777;
      assert.match(req.prompt, /acceptor_score/);
      assert.match(req.prompt, new RegExp(subject_digest));
      return {
        code: 0,
        cwd: req.snapshot,
        exportJson: makeAtif({
          model: 'gpt-6-3-astra-high',
          steps: [{ source: 'agent', model_name: 'gpt-6-3-astra-high', message: JSON.stringify(decision) }],
        }),
      };
    },
  });
  const out = await run({
    task_id: '88',
    attempt_id: 'att-88',
    subject_digest,
    arbiter: devinAstra,
    trigger: { trigger: 'no_progress', kind: 'stalled_findings_signature' },
    evidence: { findings: [] },
  });
  assert.equal(snapMode, 0o500);
  assert.equal(out.decision, 'accept_with_notes');
  assert.equal(out.acceptor_score, 5);
  assert.deepEqual(out.usage, { input: 120, output: 40, cached: 20 });

  // SPLIT verdict is also supported.
  const splitRun = mod.isolatedDevinArbiterRunner({
    journal,
    transport: async req => ({
      code: 0,
      cwd: req.snapshot,
      exportJson: makeAtif({
        model: 'gpt-6-3-astra-high',
        steps: [{
          source: 'agent',
          model_name: 'gpt-6-3-astra-high',
          message: JSON.stringify({
            verdict: 'SPLIT',
            subject_digest,
            reason: 'Two unrelated concerns.',
            subtasks: ['First bounded change', 'Second bounded change'],
          }),
        }],
      }),
    }),
  });
  const splitOut = await splitRun({ task_id: '89', subject_digest, arbiter: devinAstra });
  assert.equal(splitOut.verdict, 'SPLIT');
  assert.equal(splitOut.subtasks.length, 2);

  // Tool use by arbiter fails closed with arbiter_tool_use_forbidden.
  const toolRun = mod.isolatedDevinArbiterRunner({
    journal,
    transport: async req => ({
      code: 0,
      cwd: req.snapshot,
      exportJson: makeAtif({ model: 'gpt-6-3-astra-high' }),
    }),
  });
  await assert.rejects(toolRun({ task_id: '90', subject_digest, arbiter: devinAstra }),
    { reason: 'arbiter_tool_use_forbidden' });

  // Symlinked exportPath fails closed when read via readDevinExport.
  const expDir = await mkdtemp(join(tmpdir(), 'devin-exp-link-'));
  t.after(() => rm(expDir, { recursive: true, force: true }));
  const realFile = join(expDir, 'real.json');
  const linkFile = join(expDir, 'link.json');
  await writeFile(realFile, makeAtif());
  await symlink(realFile, linkFile);
  await assert.rejects(mod.readDevinExport(linkFile), { reason: 'devin_export_invalid' });
  await assert.rejects(mod.readDevinExport(join(expDir, 'missing.json')), { reason: 'devin_export_missing' });
  await assert.rejects(mod.readDevinExport('relative.json'), { reason: 'devin_export_invalid' });
  await assert.rejects(mod.readDevinExport(expDir), { reason: 'devin_export_invalid' });
  const hugeFile = join(expDir, 'huge.json');
  await writeFile(hugeFile, 'x'.repeat(8 * 1024 * 1024 + 1));
  await assert.rejects(mod.readDevinExport(hugeFile), { reason: 'devin_export_invalid' });
});

test('runDevin enforces timeouts, sandbox-unavailable mapping, provider failure classification and clean exit', async t => {
  const mod = await loadDevinReview();
  const dir = await mkdtemp(join(tmpdir(), 'devin-run-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const launcher = join(dir, 'fake-launcher.py');
  await writeFile(launcher, [
    'import json, sys, time',
    'cfg = json.loads(sys.argv[1])',
    'mode = cfg.get("mode", "ok")',
    'if mode == "ok":',
    '    sys.stdout.write("ready\\n"); sys.exit(0)',
    'if mode == "sandbox":',
    '    sys.stderr.write("agy_snapshot_sandbox_unavailable\\n"); sys.exit(126)',
    'if mode == "auth":',
    '    sys.stderr.write("HTTP 401 unauthorized token\\n"); sys.exit(1)',
    'if mode == "rate":',
    '    sys.stderr.write("HTTP 429 rate limit exceeded Retry-After: 5\\n"); sys.exit(1)',
    'if mode == "quota":',
    '    sys.stderr.write("HTTP 429 quota exhausted for today\\n"); sys.exit(1)',
    'if mode == "sleep":',
    '    time.sleep(5)',
    'sys.stderr.write("unexpected crash\\n"); sys.exit(9)',
  ].join('\n'), { mode: 0o700 });

  const baseCall = (mode, extra = {}) => mod.runDevin({
    binary: '/bin/true',
    cwd: dir,
    env: { PATH: '/usr/bin:/bin' },
    argv: ['--prompt-file', '/dev/null'],
    boundary: { launcher, mode },
    ...extra,
  });

  const ok = await baseCall('ok');
  assert.equal(ok.code, 0);

  const sandboxFail = await baseCall('sandbox');
  assert.equal(sandboxFail.code, 1);
  assert.equal(sandboxFail.reason, 'devin_snapshot_sandbox_unavailable');

  const authFail = await baseCall('auth');
  assert.equal(authFail.code, 1);
  assert.equal(authFail.reason, 'provider_auth_or_billing');

  const rateFail = await baseCall('rate');
  assert.equal(rateFail.code, 1);
  assert.equal(rateFail.reason, 'provider_transient');

  const quotaFail = await baseCall('quota');
  assert.equal(quotaFail.code, 1);
  assert.equal(quotaFail.reason, 'provider_quota_exhausted');

  const crashFail = await baseCall('crash');
  assert.equal(crashFail.code, 1);
  assert.equal(crashFail.reason, 'devin_transport_failed:9');

  const idleOut = await baseCall('sleep', { idleTimeoutMs: 80, maxWallMs: 5000 });
  assert.equal(idleOut.code, 1);
  assert.equal(idleOut.reason, 'devin_idle_timeout');

  const wallOut = await baseCall('sleep', { idleTimeoutMs: 5000, maxWallMs: 80 });
  assert.equal(wallOut.code, 1);
  assert.equal(wallOut.reason, 'devin_timeout');
});

test('devin-review covers round 2+ round.patch, severity gating diff-read enforcement, failed read observation, step metrics fallback, and arbiter errors', async t => {
  const mod = await loadDevinReview();
  const { repo, journal, binding: base } = await neonFixture(t);
  const priorSha = await commitFile(repo, 'export const sum = (a, b) => a + b;\n');
  const round2Sha = await commitFile(repo, 'export const sum = (a, b) => Number(a) + Number(b);\n');
  const fakeSandbox = async () => ({ code: 0, stdout: '["candidate/sum.js"]' });
  const subject_digest = 'd'.repeat(64);
  const devinOpus = { provider: 'devin', model: 'claude-opus-5-5-high', reasoningLevel: 'high' };
  const devinAstra = { provider: 'devin', model: 'gpt-6-3-astra-high', reasoningLevel: 'high' };

  // Large catalog fallback + round 2 prompt formatting in devinBody.
  const manyFiles = Array.from({ length: 400 }, (_, i) => `candidate/dir-${i}/file-${i}.mjs`);
  const body = mod.devinBody({
    task_id: '77',
    candidate_sha: priorSha,
    subject_digest,
    review_round: 2,
    prior_findings: [{ file: 'a.txt', line: 1, expected: 'x', actual: 'y', severity: 'P1' }],
  }, 'Check diff.', manyFiles, { count: 2 });
  assert.match(body, /all 400 paths are in files\.json/);
  assert.match(body, /Diff-scoped re-review round 2/);
  assert.match(body, /2 validated PNG capture/);

  // Failed read observation (is_error: true) is NOT counted in verifiedReads; step metrics fallback works.
  const snapDir = await mkdtemp(join(tmpdir(), 'devin-obs-snap-'));
  t.after(() => rm(snapDir, { recursive: true, force: true }));
  await writeFile(join(snapDir, 'diff.patch'), 'diff');
  const failedReadAtif = JSON.stringify({
    schema_version: 'ATIF-v1.7',
    session_id: 'sess-obs',
    agent: { name: 'devin', version: '3000.14.30821' },
    steps: [
      {
        source: 'agent',
        model_name: 'claude-opus-5-5-high',
        message: 'Reading diff',
        metrics: { prompt_tokens: 50, completion_tokens: 10, cached_tokens: 5 },
        tool_calls: [{ tool_call_id: 'c1', function_name: 'read', arguments: { file_path: 'diff.patch' } }],
        observation: { results: [{ source_call_id: 'c1', is_error: true, content: 'denied' }] },
      },
      {
        source: 'agent',
        model_name: 'claude-opus-5-5-high',
        message: 'Done',
        metrics: { prompt_tokens: 70, completion_tokens: 20 },
      },
    ],
  });
  const obs = mod.parseDevinTranscript(failedReadAtif, snapDir, { expectedModel: 'claude-opus-5-5-high' });
  assert.deepEqual(obs.verifiedReads, []);
  // The second step omits cache counters. Preserve the observed five but
  // keep this session out of any fully measured window.
  assert.deepEqual(obs.usage, { input: 120, output: 30, cached: 5, incomplete: true });

  // Null usage when neither final_metrics nor step metrics are present.
  const noUsage = mod.parseDevinTranscript(JSON.stringify({
    schema_version: 'ATIF-v1.7',
    session_id: 'sess-no-usage',
    agent: { name: 'devin' },
    steps: [{ source: 'agent', model_name: 'claude-opus-5-5-high', message: 'ok' }],
  }), snapDir, { expectedModel: 'claude-opus-5-5-high' });
  assert.equal(noUsage.usage, null);

  // Round 2+ requires valid prior_sha and accepts reading round.patch alone for PASS.
  const round2Runner = mod.isolatedDevinReviewRunner({
    journal,
    prompt: 'Re-review.',
    sandbox: fakeSandbox,
    devinTransport: async req => ({
      code: 0,
      cwd: req.snapshot,
      exportJson: makeAtif({
        model: 'claude-opus-5-5-high',
        steps: [
          {
            source: 'agent',
            model_name: 'claude-opus-5-5-high',
            message: 'Checking round.patch',
            tool_calls: [{ tool_call_id: 'rc1', function_name: 'read', arguments: { file_path: 'round.patch' } }],
            observation: { results: [{ source_call_id: 'rc1', content: '+Number(a) + Number(b)' }] },
          },
          {
            source: 'agent',
            model_name: 'claude-opus-5-5-high',
            message: JSON.stringify({
              verdict: 'PASS',
              summary: 'Round 2 clean.',
              findings: [],
              checked_invariants: ['round.patch'],
              subject_digest,
            }),
          },
        ],
      }),
    }),
  });
  const r2 = await round2Runner(
    {
      ...base,
      task_id: '78',
      prior_sha: priorSha,
      candidate_sha: round2Sha,
      subject_digest,
      review_round: 2,
      executor: { provider: 'acp-devin', model: 'swe-2-1-high' },
    },
    { review: devinOpus },
  );
  assert.equal(r2.verdict, 'REVIEW_OK');
  assert.equal(r2.snapshot_reads, 1);

  // Missing prior_sha on round 2 fails closed with review_round_diff_missing.
  await assert.rejects(
    round2Runner(
      {
        ...base,
        task_id: '78',
        candidate_sha: round2Sha,
        subject_digest,
        review_round: 2,
        executor: { provider: 'acp-devin', model: 'swe-2-1-high' },
      },
      { review: devinOpus },
    ),
    { reason: 'review_round_diff_missing' },
  );

  // P2-only REWORK promoted to PASS by applySeverityGating still requires diff.patch read.
  const promotedUnreadRunner = mod.isolatedDevinReviewRunner({
    journal,
    sandbox: fakeSandbox,
    devinTransport: async req => ({
      code: 0,
      cwd: req.snapshot,
      exportJson: makeAtif({
        model: 'claude-opus-5-5-high',
        steps: [{
          source: 'agent',
          model_name: 'claude-opus-5-5-high',
          message: JSON.stringify({
            verdict: 'REWORK',
            summary: 'Only a minor nit.',
            findings: [{
              file: 'a.txt', line: 1, input: 'x', expected: 'y', actual: 'z',
              frequency: 1, harm: 1, severity: 'P2',
            }],
            checked_invariants: ['style'],
            subject_digest,
          }),
        }],
      }),
    }),
  });
  await assert.rejects(
    promotedUnreadRunner(
      {
        ...base,
        task_id: '79',
        candidate_sha: round2Sha,
        subject_digest,
        executor: { provider: 'acp-devin', model: 'swe-2-1-high' },
      },
      { review: devinOpus },
    ),
    { reason: 'devin_diff_unread' },
  );

  // Unobserved, pending, or duplicate-call-id reads of diff.patch all deny PASS with devin_diff_unread.
  for (const [label, readSteps] of [
    ['unobserved', [
      {
        source: 'agent',
        model_name: 'claude-opus-5-5-high',
        tool_calls: [{ tool_call_id: 'u1', function_name: 'read', arguments: { file_path: 'diff.patch' } }],
      },
    ]],
    ['pending', [
      {
        source: 'agent',
        model_name: 'claude-opus-5-5-high',
        tool_calls: [{ tool_call_id: 'p1', function_name: 'read', arguments: { file_path: 'diff.patch' } }],
        observation: { results: [{ source_call_id: 'p1', status: 'pending' }] },
      },
    ]],
    ['shared-tool-call-id', [
      {
        source: 'agent',
        model_name: 'claude-opus-5-5-high',
        tool_calls: [
          { tool_call_id: 'shared1', function_name: 'read', arguments: { file_path: 'candidate/sum.js' } },
          { tool_call_id: 'shared1', function_name: 'read', arguments: { file_path: 'diff.patch' } },
        ],
        observation: { results: [{ source_call_id: 'shared1', content: 'export const sum = ...' }] },
      },
    ]],
    ['unattributed-status-failed', [
      {
        source: 'agent',
        model_name: 'claude-opus-5-5-high',
        tool_calls: [{ tool_call_id: 'd', function_name: 'read', arguments: { file_path: 'diff.patch' } }],
        observation: {
          results: [
            { source_call_id: 'd', content: '+diff' },
            { status: 'failed' },
          ],
        },
      },
    ]],
  ]) {
    const gatedRunner = mod.isolatedDevinReviewRunner({
      journal,
      sandbox: fakeSandbox,
      devinTransport: async req => ({
        code: 0,
        cwd: req.snapshot,
        exportJson: makeAtif({
          model: 'claude-opus-5-5-high',
          steps: [
            ...readSteps,
            {
              source: 'agent',
              model_name: 'claude-opus-5-5-high',
              message: JSON.stringify({
                verdict: 'PASS',
                summary: `Read case ${label}.`,
                findings: [],
                checked_invariants: ['diff'],
                subject_digest,
              }),
            },
          ],
        }),
      }),
    });
    await assert.rejects(
      gatedRunner(
        {
          ...base,
          task_id: '80',
          candidate_sha: round2Sha,
          subject_digest,
          executor: { provider: 'acp-devin', model: 'swe-2-1-high' },
        },
        { review: devinOpus },
      ),
      { reason: 'devin_diff_unread' },
      `PASS must be denied with devin_diff_unread for ${label}`,
    );
  }

  // Arbiter edge errors: misconfigured, unapproved model, oversized panel evidence, subject mismatch, invalid JSON, transport failure.
  assert.throws(() => mod.isolatedDevinArbiterRunner({ acceptorScore: false }), { reason: 'arbiter_runner_misconfigured' });
  const badArb = mod.isolatedDevinArbiterRunner({
    journal,
    transport: async req => ({
      code: 0,
      cwd: req.snapshot,
      exportJson: makeAtif({
        model: 'gpt-6-3-astra-high',
        steps: [{
          source: 'agent',
          model_name: 'gpt-6-3-astra-high',
          message: JSON.stringify({
            decision: 'accept_with_notes',
            subject_digest: '0'.repeat(64),
            notes: 'wrong digest',
            acceptor_score: 5,
            rationale: 'ok',
          }),
        }],
      }),
    }),
  });
  await assert.rejects(badArb({ task_id: '91', subject_digest, arbiter: { provider: 'devin', model: 'swe-2-1-fake' } }),
    { reason: 'arbiter_profile_not_approved' });
  await assert.rejects(badArb({
    task_id: '91',
    subject_digest,
    arbiter: devinAstra,
    trigger: { kind: 'panel_p1_conflict' },
    evidence: { blob: 'a'.repeat(70 * 1024) },
  }), { reason: 'arbiter_evidence_too_large' });
  await assert.rejects(badArb({ task_id: '91', subject_digest, arbiter: devinAstra }),
    { reason: 'arbiter_subject_mismatch' });

  const badJsonArb = mod.isolatedDevinArbiterRunner({
    journal,
    transport: async req => ({
      code: 0,
      cwd: req.snapshot,
      exportJson: makeAtif({
        model: 'gpt-6-3-astra-high',
        steps: [{ source: 'agent', model_name: 'gpt-6-3-astra-high', message: 'not json at all' }],
      }),
    }),
  });
  await assert.rejects(badJsonArb({ task_id: '92', subject_digest, arbiter: devinAstra }),
    { reason: 'arbiter_response_invalid' });

  const failTransportArb = mod.isolatedDevinArbiterRunner({
    journal,
    transport: async req => ({ code: 1, cwd: req.snapshot, reason: 'provider_quota_exhausted', retryAfterMs: 5000 }),
  });
  await assert.rejects(failTransportArb({ task_id: '93', subject_digest, arbiter: devinAstra }),
    err => err.reason === 'provider_quota_exhausted' && err.retryAfterMs === 5000);
});

test('runDevin resets idle timer when --export file grows silently across turns', async t => {
  const { runDevin } = await loadDevinReview();
  const dir = await mkdtemp(join(tmpdir(), 'devin-export-idle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const exportPath = join(dir, 'session.json');
  const launcher = join(dir, 'launch.py');
  await writeFile(launcher, 'import os,time\nuntil=time.monotonic()+30\nwhile not os.path.exists("done"):\n if time.monotonic()>until: raise SystemExit(1)\n time.sleep(0.01)\n');
  // Advance the real watchdog across four idle deadlines. Wait for each
  // asynchronous export stat instead of racing Python startup on a busy host.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let poll;
  t.mock.method(globalThis, 'setInterval', (fn, ms) => {
    assert.equal(ms, 30);
    poll = fn;
    return { unref() {} };
  });
  const started = Promise.withResolvers();
  const result = runDevin({
    binary: 'synthetic', cwd: dir, env: process.env,
    argv: ['--verbosity', '0', '--export', exportPath, '-p'],
    boundary: { launcher }, idleTimeoutMs: 120, maxWallMs: 5000,
    registerActivity: fn => { if (fn) started.resolve(); },
  });
  try {
    await Promise.race([started.promise, result]);
    for (let i = 1; i <= 5; i++) {
      t.mock.timers.tick(100);
      await writeFile(exportPath, 'turn-' + i + '\n', { flag: 'a' });
      await poll();
    }
  } finally {
    await writeFile(join(dir, 'done'), '');
  }
  assert.equal((await result).code, 0);
});

test('runDevin resets idle timer on proxy network activity even when stdout, stderr, and export remain silent', async t => {
  const mod = await loadDevinReview();
  const dir = await mkdtemp(join(tmpdir(), 'devin-proxy-idle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, 'silent-devin');
  const launcher = join(dir, 'launch.py');
  await writeFile(launcher, 'import os, json, sys\ncfg = json.loads(sys.argv[1])\nos.execv(cfg["binary"], [cfg["binary"], *sys.argv[2:]])\n');
  await writeFile(bin, '#!/bin/sh\nsleep 0.25\nexit 0\n', { mode: 0o755 });
  let pulse = null;
  const beat = setInterval(() => pulse?.(), 40);
  try {
    const res = await mod.runDevin({
      binary: bin,
      cwd: dir,
      env: process.env,
      argv: ['--verbosity', '0', '-p'],
      boundary: { launcher },
      idleTimeoutMs: 110,
      maxWallMs: 5000,
      registerActivity: fn => { pulse = fn; },
    });
    assert.equal(res.code, 0);
  } finally {
    clearInterval(beat);
  }
});

test('idle deadline observes an export before the scheduled poll has completed', async t => {
  const { runDevin } = await loadDevinReview();
  const dir = await mkdtemp(join(tmpdir(), 'export-deadline-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const launcher = join(dir, 'launch.py');
  const file = join(dir, 'session.json');
  await writeFile(launcher, 'pass\n');
  await writeFile(file, '{"steps":[{}]}');
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let detached = false;
  const result = await runDevin({
    binary: 'synthetic', cwd: dir, env: process.env, argv: ['--export', file], boundary: { launcher },
    idleTimeoutMs: 120, maxWallMs: 5000,
    registerActivity(fn) {
      if (fn) t.mock.timers.tick(120);
      else detached = true;
    },
  });
  assert.equal(detached, true);
  assert.equal(result.code, 0);
  t.mock.timers.tick(5000);
});
