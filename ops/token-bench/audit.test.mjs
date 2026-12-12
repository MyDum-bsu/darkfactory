import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { audit } from './audit.mjs';
import { measure } from './replay.mjs';

test('read-only retention audit checks evidence hashes, bounded time, replay, missing data and privacy', t => {
  const root = mkdtempSync(join(tmpdir(), 'retention-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'daemon-state-fleet-private');
  mkdirSync(dir);
  const write = (name, data) => writeFileSync(join(dir, name), data);
  const hash = text => createHash('sha256').update(text).digest('hex');
  const jsonl = rows => rows.map(r => JSON.stringify(r)).join('\n');
  const request = 'private user text', output = 'private response';
  const summary = { kind: 'attempt_summary', ended_at: '2026-01-01T00:00:00Z', task_id: 'private',
    attempt_id: 'private attempt', outcome: 'done', phases_ms: { total: 8 }, rounds: { rework: 1, gates: { l2: 1 } },
    usage_by_source: [{ role: 'worker', samples: 1, missing: 0, logical_input: 42 }] };
  write('telemetry.jsonl.1', jsonl([summary]));
  write('telemetry.jsonl', jsonl([{ ...summary, ended_at: '2099-01-01T00:00:00Z' }]));
  write('worker-a.md', request);
  write('feedback-a.md', output);
  const transcript = JSON.stringify({ requestSha256: hash(request), reads: ['review-1.pack', 'review-1.pack'],
    export: JSON.stringify({ steps: [
      { source: 'user', message: request },
      { source: 'agent', tool_calls: [{ tool_call_id: 'c', function_name: 'read', arguments: { file_path: 'review-1.pack' } }],
        observation: { results: [{ source_call_id: 'c', content: output }] } },
      { source: 'agent' },
    ] }) });
  write('review-1.json', transcript);
  write('review-2.json', JSON.stringify({ reads: [{ name: 'read_file', path: 'diff.patch' }] }));
  write('review-3.ndjson', jsonl([
    { type: 'message_end', message: { role: 'user', content: [{ text: request }] } },
    { type: 'message_end', message: { role: 'assistant', usage: { input: 21, cacheRead: 8, cacheWrite: 1 }, content: [] } },
  ]));
  const review = id => ({ transcript_file: 'review-' + id + '.json', transcript_sha256: hash(transcript) });
  write('run-1.jsonl', jsonl([{ kind: 'run' }, { kind: 'result', phase: 'review',
    detail: { panel: { reviews: [review(1), review(2), review(4)] } } },
  { kind: 'result', phase: 'proof', detail: { plan: { suite: 'affected' }, mutation: { total: 8, killed: 5, ok: false } } }]));
  symlinkSync(join(dir, 'worker-a.md'), join(dir, 'worker-leak.md'));
  symlinkSync(dir, join(root, 'daemon-state-fleet-link'));
  write('review-bad.json', request);
  const options = { root, since: '2026-01-01T00:00:00Z', until: '2099-01-01T00:00:00Z' };
  const result = audit(options);
  assert.deepEqual(result, audit(options));
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.deepEqual([result.directories, result.skipped, result.matched, result.missing, result.mismatch], [1, 2, 1, 1, 1]);
  assert.equal(result.workers.tokens.n, 1);
  assert.equal(result.summaries.rows, 1);
  assert.equal(result.summaries.gates.l2, 1);
  assert.equal(result.summaries.measured.worker.logicalInput.sum, 42);
  assert.equal(result.reviews.devin.history.sum, measure(request).tokens * 2 + measure(output).tokens);
  assert.equal(result.reviews.devin.pack.sum, measure(output).tokens);
  assert.equal(result.reviews.devin.repeatedPaths.sum, 1);
  assert.equal(result.reviews.devin.packedSeat.sum, 1);
  assert.equal(result.reviews.devin.readsAbovePlan.sum, 1);
  assert.equal(result.reviews.devin.turnsAbovePlan.sum, 0);
  assert.equal(result.reviews.pi.packedSeat.sum, 0);
  assert.deepEqual(result.reviews.pi.readsAbovePlan, { n: 0 });
  assert.equal(result.reviews.pi.cached.sum, 9);
  assert.equal(result.reviews.agy.fullReads.sum, 1);
  assert.deepEqual(result.reviews.agy.tokens, { n: 0 });
  assert.equal(result.proof.mutants.sum, 8);
  assert.equal(result.proof.mutation.fail, 1);
  assert.throws(() => audit({ ...options, until: options.since }), /time_range/);
});

test('packet adoption separates surplus reads from serial turns without guessing AGY turns', t => {
  const root = mkdtempSync(join(tmpdir(), 'packet-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'daemon-state-fleet-canary');
  mkdirSync(dir);
  const paths = ['review-1.pack', 'review-2.pack', 'candidate/review-3.pack', 'diff.patch', 'review-1.pack'];
  const reads = paths.map(path => ({ type: 'tool_execution_start', toolName: 'read', args: { path: '/review/' + path } }));
  const turn = { type: 'message_end', message: { role: 'assistant', content: [] } };
  writeFileSync(join(dir, 'review-pi.ndjson'), [...reads, ...Array(5).fill(turn)].map(e => JSON.stringify(e)).join('\n'));
  writeFileSync(join(dir, 'review-agy.json'), JSON.stringify({ reads: paths.map(path => ({ path })) }));
  writeFileSync(join(dir, 'review-other.json'), JSON.stringify({ reads: ['candidate/review.pack'] }));
  const { pi, agy } = audit({ root, until: '2099-01-01T00:00:00Z' }).reviews;
  for (const provider of [pi, agy]) {
    assert.equal(provider.packedSeat.sum, 1);
    assert.equal(provider.distinctParts.sum, 2);
    assert.equal(provider.readsAbovePlan.sum, 3);
    assert.equal(provider.packReads.sum, 3);
  }
  assert.equal(pi.turnsAbovePlan.sum, 2);
  assert.deepEqual(agy.turnsAbovePlan, { n: 0 });
});

test('the private cut replays completion order, excludes partial runs and never exports source labels', t => {
  const root = mkdtempSync(join(tmpdir(), 'audit-red-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'daemon-state-fleet-slot');
  mkdirSync(dir);
  const write = (name, rows) => writeFileSync(join(dir, name), rows.map(r => JSON.stringify(r)).join('\n'));
  const row = (repo_id, source) => ({ kind: 'attempt_summary', ended_at: '2026-01-01T00:00:00Z',
    repo_id, task_id: '1', tokens: { critic: { source, input: 10, output: 1, cached: 25 } } });
  write('telemetry.jsonl', [row('one', 'pi_stream'), row('two', 'private-provider'), row('two', 'pi_stream')]);
  // The threshold can still pass at 2/10 survivors. The third survivor
  // finishes fourth. The first item is always the unmutated baseline.
  const mutation = { ok: false, total: 10, killed: 7,
    evidence: [0, 0, 0, 1, 0, 1, 1, 137, 1, 1, 1].map(exit => ({ exit })) };
  const cases = [mutation, { ...mutation, executed: 7 }, { ...mutation, killed: 6 },
    { ...mutation, evidence: mutation.evidence.slice(1) }, { ...mutation, ok: true }, { ok: false, total: 0 }];
  for (const [i, value] of cases.entries()) {
    write('run-' + i + '.jsonl', [{ kind: 'run' },
      { kind: 'result', phase: 'proof', detail: { plan: { high: true }, mutation: value } }]);
  }
  const result = audit({ root, until: '2099-01-01T00:00:00Z' });
  assert.deepEqual(result.proof.redSchedule,
    { runs: 1, excluded: 3, planned: 10, serial: 6, plusOne: 5, plusThree: 3 });
  assert.equal(result.summaries.cards, 2);
  assert.equal(result.summaries.rawCriticBySource.pi_stream.cachedAboveInput, 2);
  assert.equal(result.summaries.rawCriticBySource.pi_stream.input.sum, 20);
  assert.equal(result.summaries.rawCriticBySource.other.cached.sum, 25);
  assert.doesNotMatch(JSON.stringify(result), /private-provider/);
});
