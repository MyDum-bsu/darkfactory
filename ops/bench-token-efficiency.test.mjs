import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compareBudgets, prefixBudget, switchBudget } from './token-bench/budget.mjs';
import { ledger, measure, packedReads, recordedReads, sharedPrefix, totals } from './token-bench/replay.mjs';

test('BPE history is per inference, separates sessions and accounts parallel reads only once', () => {
  assert.deepEqual(measure('hello'), { bytes: 5, tokens: 1 });
  assert.equal(measure('日本').bytes, 6);
  assert.ok(measure('<|endoftext|>').tokens > 1);
  const book = ledger();
  book.session([['a', 'hello'], ['b', 'x', 'y'], ['c', 'z']]);
  book.session([['a', 'test']]);
  assert.deepEqual(totals(book.rows), { tokens: 5, bytes: 12, withHistory: 9, bytesWithHistory: 24 });
  assert.equal(sharedPrefix(['hello blue', 'hello red', 'hello silver']), 1);
});

test('the baseline keeps the incremental patch, paginates, caps reads and ignores unknown bytes', () => {
  const old = { path: 'round.diff', active: 'delta', full: 'snippets' };
  const ctx = { files: ['source'], inventory: 'list', probe: ['test'], searches: ['search'] };
  const reads = recordedReads('O999|I2 R3|R1 D2|D7 S2 G999|', old, ctx);
  assert.deepEqual(reads, [[], ['li', 'del'], ['ta', 'sn'], ['ippets', 'so', 'search', 'test']]);
  assert.deepEqual(recordedReads(null, old, ctx), [['delta', 'test']]);
  assert.throws(() => recordedReads('D2|', old, ctx));
  assert.throws(() => recordedReads('R2', old, ctx));
});

test('uncovered probes, missing lines and oversized packets fail the replay', () => {
  const text = 'Batch targeted reads. Read review-1.pack, review-2.pack.';
  const input = { text, active: 'diff\n', packet: 'diff\nvalidator\ncaller',
    parts: [{ path: 'review-1.pack', content: 'diff\n' }, { path: 'review-2.pack', content: 'validator\ncaller' }] };
  const ctx = { probe: ['validator', 'caller'] };
  assert.deepEqual(packedReads(input, ctx), [['diff\n'], ['validator\ncaller']]);
  assert.throws(() => packedReads({ ...input, text: text.replace('review-2.pack', 'review-1.pack') }, ctx));
  assert.throws(() => packedReads({ ...input, packet: 'diff\nvalidator' }, ctx));
  assert.throws(() => packedReads({ ...input, parts: input.parts.toReversed() }, ctx));
  const packet = input.packet + 'a'.repeat(16384);
  assert.throws(() => packedReads({ ...input, packet, parts: [{ path: 'review-1.pack', content: packet }] }, ctx));
});

test('paired, pinned controller replay clears 5x on logical input and keeps both mutation outcomes', () => {
  const file = fileURLToPath(new URL('./bench-token-efficiency.mjs', import.meta.url));
  const r = JSON.parse(execFileSync(process.execPath, [file, '--json'], { timeout: 180_000, encoding: 'utf8' }));
  assert.equal(r.base, 'ad6235f3a28871c2df2d403569221393da01f9e4');
  assert.equal(r.tokenizer, 'o200k_base');
  assert.deepEqual([r.scenarios, r.rounds, r.seats, r.arbiters], [6, 9, 18, 3]);
  assert.equal(r.oldTurns, 158);
  assert.ok(r.newTurns >= 2 * r.seats && r.newTurns < r.oldTurns);
  assert.deepEqual(r.cases.map(c => c.name).sort(),
    ['factory-first', 'factory-rework', 'factory-short', 'intel-first', 'intel-rework', 'research-rework']);
  assert.equal(r.cases.flatMap(c => c.patches).filter(bytes => bytes > 4000).length, r.rounds);
  for (const side of ['before', 'after']) {
    assert.deepEqual(totals(r.components[side]), r[side]);
    const extended = r.workProducts[side];
    assert.deepEqual(totals(extended.components), extended.emitted);
    for (const role of ['lead', 'worker', 'handoff', 'critic', 'arbiter']) {
      const emitted = extended.components[role];
      assert.ok(emitted.tokens > 0 && emitted.bytes > 0);
      // The final vote, card and arbitration do not start another turn.
      assert.equal(emitted.historyTokens > 0, role === 'worker' || role === 'handoff');
    }
    for (const key of Object.keys(r[side])) {
      assert.equal(r[side][key], r.cases.reduce((total, c) => total + c[side][key], 0));
      assert.equal(extended[key], r[side][key] + extended.emitted[key]);
    }
    for (const role of ['worker', 'workerContext', 'checks', 'lead', 'critic', 'reviewContext', 'arbiter', 'freshRework', 'feedback']) {
      assert.ok(r.components[side][role].tokens > 0);
    }
  }
  for (const role of ['worker', 'handoff', 'critic', 'arbiter']) {
    assert.deepEqual(r.workProducts.before.components[role], r.workProducts.after.components[role]);
  }
  for (const role of ['critic', 'worker', 'workerDevin', 'workerAgy']) {
    assert.ok(r.sharedPrefix.after[role] >= 1024);
    assert.ok(r.sharedPrefix.after[role] > r.sharedPrefix.before[role]);
  }
  for (const k of ['withHistory', 'bytesWithHistory']) {
    assert.ok(r.before[k] >= 5 * r.after[k]);
    assert.ok(r.workProducts.before[k] >= 5 * r.workProducts.after[k]);
    assert.equal(r.workProducts.twoExtraReads[k], r.twoExtraReads[k] + r.workProducts.after.emitted[k]);
    assert.ok(r.before[k] >= 5 * r.twoExtraReads[k]);
    assert.ok(r.before[k] >= r.sameReads[k]);
    assert.ok(r.before[k] < 2 * r.sameReads[k], 'shorter instructions alone cannot explain the result');
    assert.ok(r.before[k] >= 5 * r.sameEvidenceBatch[k]);
    const biggest = [...r.cases].sort((a, b) => b.before[k] - a.before[k])[0];
    assert.ok(r.before[k] - biggest.before[k] >= 5 * (r.after[k] - biggest.after[k]));
  }
  assert.equal(r.sameReads.tokens, r.sameEvidenceBatch.tokens);
  assert.equal(r.sameReads.bytes, r.sameEvidenceBatch.bytes);
  assert.ok(r.before.tokens > r.after.tokens);
  assert.deepEqual(compareBudgets(r), []);
  for (const [mode, label] of [['sameReads', 'sameReads'], ['twoExtraReads', 'extra'], ['sameEvidenceBatch', 'batch']]) {
    const withHistory = r.before.withHistory + 1;
    assert.deepEqual(compareBudgets({ ...r, [mode]: { ...r[mode], withHistory } }), [label + '.withHistory']);
  }
  assert.equal(r.sensitivity.illustrative, true);
  const [bad, good] = r.mutations;
  for (const row of [bad, good]) {
    assert.equal(row.before.concurrency, 2);
    assert.equal(row.after.concurrency, 2);
  }
  assert.deepEqual([bad.before.runs, bad.after.runs], [9, 3]);
  assert.equal(bad.before.ok, false);
  assert.equal(bad.after.ok, false);
  assert.ok(bad.before.runs > bad.after.runs);
  assert.equal(good.before.ok, true);
  assert.deepEqual(good.after, good.before);
  assert.equal(good.after.runs, good.after.planned);
});

test('Five-Minute Rule charges prefix replays and never defers mandatory skills', () => {
  const base = { tokens: 1000, turns: 10, cachedFraction: 0.1, lazyCost: 500, useRate: 0.38 };
  assert.deepEqual(prefixBudget(base), { perTurn: 190, threshold: 0.38, placement: 'catalog' });
  assert.equal(prefixBudget({ ...base, useRate: 0.39 }).placement, 'prefix');
  assert.equal(prefixBudget({ ...base, turns: 1 }).threshold, 2);
  assert.equal(prefixBudget({ ...base, useRate: 0, required: true }).placement, 'prefix');
  assert.throws(() => prefixBudget({ ...base, lazyCost: 0 }), /invalid_budget/);
});

test('Ski Rental never justifies switching at the tie or overriding safety and pending tools', () => {
  const config = { rebuildCost: 500, savingsPerTurn: 100, remainingTurns: 5, eligible: true, toolsDrained: true };
  assert.deepEqual(switchBudget(config), { threshold: 5, switch: false });
  assert.ok(switchBudget({ ...config, remainingTurns: 6 }).switch);
  for (const change of [{ savingsPerTurn: 0 }, { savingsPerTurn: -1 }, { eligible: false }, { toolsDrained: false }]) {
    assert.equal(switchBudget({ ...config, remainingTurns: 6, ...change }).switch, false);
  }
  assert.throws(() => switchBudget({ ...config, remainingTurns: NaN }), /invalid_budget/);
});
