import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';

const gate = new URL('./mutation-gate.mjs', import.meta.url);
const source = ['// true is just documentation', 'const text = "true";', 'const untouched = true;',
  'export default [true, false, true, false, true];'].join('\n');
const files = [{ path: 'values.mjs', source, hunks: [[1, 2], [4, 1]] }];

test('mutation: only changed code tokens count; four of five killed is sufficient', async () => {
  assert.ok(existsSync(gate), 'the diff-scoped mutation check must be available');
  const { evaluateMutationGate } = await import(gate);
  for (let kills = 0; kills <= 5; kills++) {
    const runs = [];
    const report = await evaluateMutationGate({ files, riskLevel: 'high' }, async ({ mutant }) => {
      if (!mutant) return { exit: 0, passed: 1 };
      assert.equal(source.slice(mutant.start, mutant.end), mutant.original);
      assert.equal(mutant.line, 4);
      assert.ok(!runs.includes(mutant.start));
      runs.push(mutant.start);
      return runs.length <= kills ? { exit: 1, assertionFailure: true } : { exit: 0, passed: 1 };
    });
    assert.equal(report.total, 5); assert.equal(report.killed, kills);
    assert.equal(report.ok, kills >= 4);
  }
});

test('mutation: no baseline, no mutants or a runner failure cannot yield a passing kill rate', async () => {
  assert.ok(existsSync(gate), 'mutation checks must distinguish infrastructure failures');
  const { evaluateMutationGate } = await import(gate);
  const subject = { files, riskLevel: 'high' };
  await assert.rejects(evaluateMutationGate(subject, async () => ({ exit: 1, assertionFailure: true })), /baseline/);
  await assert.rejects(evaluateMutationGate(subject, async ({ mutant }) => mutant ? { exit: 137 } : { exit: 0, passed: 1 }), /mutation_run/);
  assert.equal((await evaluateMutationGate({ ...subject, files: [{ ...files[0], hunks: [[1, 1]] }] }, assert.fail)).ok, false);
  const low = await evaluateMutationGate({ ...subject, riskLevel: 'low' }, assert.fail);
  assert.equal(low.ok, true); assert.equal(low.killRate, null);
});
