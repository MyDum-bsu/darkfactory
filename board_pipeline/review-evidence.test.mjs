import assert from 'node:assert/strict';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { isolatedNeonReviewRunner } from './neon-review.mjs';
import { isolatedPiReviewRunner, piReadActivePatch } from './review-runner.mjs';
import { focusIndex, reviewPages } from './review-focus.mjs';
import { verifiedPatchRead, writeReviewEvidence } from './review-evidence.mjs';
import { buildReviewInstruction, NEON_CRITIC, SEVERITY_RUBRIC } from './review-policy.mjs';
import { agyStreamFixture, commitFile, neonFixture } from './review-test-fixture.mjs';

const reviewContext = { skills: 'Exact skill pin', taste: 'Exact taste pin', rules: 'Memory pin' };
const subject_digest = 'a'.repeat(64);
const verdict = { verdict: 'PASS', findings: [], checked_invariants: ['sum'], summary: 'ok', subject_digest };
const body = n => `export function sum(a, b) {
  const left = Number(a);
  const right = Number(b);
  const value = left + right;
  if (!Number.isFinite(left)) throw new Error('left');
  if (!Number.isFinite(right)) throw new Error('right');
  return value + ${n};
}
`;
const pin = { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningLevel: 'high' };
const start = { type: 'tool_execution_start', toolCallId: 'call1', toolName: 'read', args: { path: '/review/review.pack' } };
const end = { type: 'tool_execution_end', toolCallId: 'call1', toolName: 'read', isError: false,
  result: { content: [{ type: 'text', text: 'diff --git a/sum.js b/sum.js' }] } };

async function recheck(t) {
  const { repo, journal, binding, profile } = await neonFixture(t, { 'sum.js': body(2) });
  const prior_sha = await commitFile(repo, body(1));
  const candidate_sha = await commitFile(repo, body(0));
  return { repo, journal, profile, binding: { ...binding, candidate_sha, prior_sha, subject_digest, review_round: 2,
    prior_findings: [{ file: 'sum.js', line: 7, input: '2,2', expected: '4', actual: '5', severity: 'P1' }] } };
}

test('one family contract per seat, common stable prefix, complete pin and blocker evidence', async t => {
  const { binding } = await recheck(t);
  const context = { ...reviewContext, scope: { expanded: ['additional.js'] } };
  const options = { binding, reviewContext: context, prompt: 'Pinned specification', seat: NEON_CRITIC,
    evidence: { active: 'round.patch', preferred: 'review.pack', bytes: 1024 }, transport: 'agy' };
  const first = buildReviewInstruction(options);
  for (const field of [SEVERITY_RUBRIC, ...Object.values(reviewContext), options.prompt, subject_digest,
    binding.candidate_sha, binding.base_sha, 'sum.js:7', 'additional.js', '2,2', '<json_output_contract>']) {
    assert.equal(first.split(field).length, 2, field);
  }
  assert.ok(first.endsWith('</json_output_contract>'));
  assert.doesNotMatch(first, /anonymous|blind-panel|0–10/);
  const other = buildReviewInstruction({ ...options, prompt: 'Other specification',
    binding: { ...binding, task_id: '2', candidate_sha: 'e'.repeat(40) } });
  assert.equal(first.split(options.prompt)[0], other.split('Other specification')[0]);
  const second = buildReviewInstruction({ ...options, seat: pin, transport: 'pi' });
  assert.ok(second.includes('# Output Contract'));
  assert.doesNotMatch(second, /<json_output_contract>/);
});

test('AGY recheck mounts an unabridged delta plus indexed context and rejects a base-only read', async t => {
  const { journal, profile, binding } = await recheck(t);
  let path = 'diff.patch';
  const review = isolatedNeonReviewRunner({ journal, reviewContext, prompt: 'Check the sum.',
    sandbox: async () => ({ code: 0, stdout: '["candidate/sum.js"]' }),
    transport: async ({ prompt, snapshot, publishSnapshot }) => {
      await publishSnapshot();
      const full = await readFile(join(snapshot, 'diff.patch'), 'utf8');
      const delta = await readFile(join(snapshot, 'round.patch'), 'utf8');
      const pack = await readFile(join(snapshot, 'review.pack'), 'utf8');
      assert.match(full, /-  return value \+ 2/);
      assert.match(delta, /-  return value \+ 1/);
      assert.ok(pack.startsWith(delta));
      assert.match(pack, /sum\.js:1-8/);
      assert.match(pack, /const left = Number/);
      assert.equal(pack.split('return value + 0').length, 2);
      assert.match(prompt, /Read review\.pack completely/);
      assert.doesNotMatch(prompt, /return value|export function/);
      return { code: 0, cwd: snapshot, stdout: agyStreamFixture(verdict, { cwd: snapshot, reads: [path] }) };
    } });
  await assert.rejects(review(binding, profile), { reason: 'agy_diff_unread' });
  path = 'review.pack';
  assert.equal((await review(binding, profile)).status, 'PASS');
});

test('Pi binds a unique completed read to the actual round, including after severity gating', async t => {
  const { journal, binding } = await recheck(t);
  const evidence = { active: 'round.diff', preferred: 'review.pack' };
  for (const events of [[end], [start], [start, start, end], [start, end, end], [end, start],
    [start, { ...end, isError: true }], [start, { ...end, result: {} }],
    [{ ...start, args: { path: '/review/diff.patch' } }, end],
    [{ ...start, args: { path: '/candidate/review.pack' } }, end]]) {
    assert.equal(piReadActivePatch(events, evidence), false);
  }
  const piRoot = join(journal, 'pi');
  await mkdir(piRoot);
  await writeFile(join(piRoot, 'auth.json'), JSON.stringify({ [pin.provider]: { type: 'api_key', key: 'fixture' } }));
  let calls = [], launches = 0, mutate = false;
  const review = isolatedPiReviewRunner({ journal, piRoot, reviewContext, prompt: 'Check arithmetic',
    sandbox: async ({ argv, mounts }) => {
      launches++;
      assert.match(argv.at(-1), /Read \/review\/review\.pack completely/);
      for (const name of ['diff.patch', 'round.diff', 'review.pack']) assert.ok(mounts.some(m => m.dst === '/review/' + name));
      if (mutate) {
        const file = mounts.find(m => m.dst === '/review/review.pack').src;
        const { chmod } = await import('node:fs/promises');
        await chmod(file, 0o600);
        await writeFile(file, 'different');
      }
      const text = JSON.stringify({ ...verdict, verdict: 'REWORK', findings: [
        { severity: 'P2', file: 'doc', expected: 'x', actual: 'y' }] });
      const result = { type: 'message_end', message: { role: 'assistant', provider: pin.provider, model: pin.model,
        thinkingLevel: pin.reasoningLevel, stopReason: 'stop', content: [{ type: 'text', text }] } };
      return { code: 0, stdout: [...calls, result, { type: 'agent_settled', aborted: false }].map(e => JSON.stringify(e)).join('\n') };
    } });
  const run = (input = binding) => review(input, { review: pin });
  await assert.rejects(run({ ...binding, base_sha: undefined }), { reason: 'review_requires_full_sha' });
  await assert.rejects(run({ ...binding, base_sha: 'f'.repeat(40) }), { reason: 'review_diff_failed:git' });
  assert.equal(launches, 0);
  await assert.rejects(run(), { reason: 'pi_diff_unread' });
  calls = [start, end];
  assert.equal((await run()).status, 'PASS');
  mutate = true;
  await assert.rejects(run(), { reason: 'snapshot_mutated' });
});

test('unparseable and large changes lose only the index, never a byte of patch evidence', async t => {
  for (const text of ['export ???\n', 'x'.repeat(150000) + 'TRAILER\n']) {
    const { repo, journal, binding } = await neonFixture(t);
    const candidate_sha = await commitFile(repo, text);
    const result = await writeReviewEvidence({ ...binding, candidate_sha }, journal, repo);
    assert.equal(result.preferred, 'diff.patch');
    assert.ok((await readFile(join(journal, result.preferred), 'utf8')).includes(text));
  }
});

test('read plan partitions exact UTF-8 lines within the page bounds, including a final unterminated line', () => {
  const text = 'a'.repeat(16384 - 1) + '\n' + ('µ'.repeat(53) + '\r\n').repeat(320) + 'end';
  const lines = text.match(/[^\n]*\n|[^\n]+$/g);
  const pages = reviewPages(Buffer.from(text));
  assert.ok(pages.length > 2);
  assert.equal(pages.map(([a, b]) => {
    const part = lines.slice(a - 1, b).join('');
    assert.ok(b - a < 300);
    assert.ok(Buffer.byteLength(part) <= 16384);
    return part;
  }).join(''), text);
  assert.deepEqual(reviewPages(Buffer.from('x\n'.repeat(301))), [[1, 300], [301, 301]]);
  assert.equal(reviewPages(Buffer.from('x\n'.repeat(2600))).length, 9);
  assert.equal(reviewPages(Buffer.from('x\n'.repeat(9600))).length, 32);
  for (const other of ['x'.repeat(16385), '\0', 'x\n'.repeat(9601), '']) {
    assert.deepEqual(reviewPages(Buffer.from(other)), []);
  }
});

test('a real recheck pack includes a supported import, a single direct caller, and no unrelated source', async t => {
  const imports = "import { normalize } from './contract.js';\n";
  const call = source => `import { sum } from './sum.js';\nexport function ${source}(pair) {\n  return sum(...pair);\n}`;
  const { repo, binding, journal } = await neonFixture(t, { 'sum.js': imports + body(2),
    'contract.js': 'export function normalize(n) { return Math.trunc(n); }',
    'a.js': call('first'), 'b.js': call('second'), 'unrelated.js': 'export const OMIT = 1;' });
  const prior_sha = await commitFile(repo, imports + body(1));
  const candidate_sha = await commitFile(repo, imports + body(0));
  const ev = await writeReviewEvidence({ ...binding, candidate_sha, prior_sha, review_round: 2 }, journal, repo);
  const pack = await readFile(join(journal, ev.preferred), 'utf8');
  assert.match(pack, /Import contract\.js\nexport function normalize/);
  assert.match(pack, /Caller a\.js:2-4\nexport function first/);
  assert.doesNotMatch(pack, /second|OMIT/);
  assert.ok(pack.startsWith(await readFile(join(journal, ev.active), 'utf8')));
});

test('navigation ignores links and never resolves synthetic paths outside a snapshot', async t => {
  const { repo, journal } = await neonFixture(t, {
    'sum.js': "import { x } from './x.js';\n" + body(1),
  });
  const outside = join(journal, 'outside.js');
  await writeFile(outside, 'export const outsideMarker = 9;');
  await symlink(outside, join(repo, 'x.js'));
  const diff = file => `diff --git a/${file} b/${file}\n+++ b/${file}\n@@ -2,1 +2,1 @@\n`;
  const text = await focusIndex(repo, Buffer.from(diff('sum.js') + diff('x.js') + diff('../outside.js')));
  assert.match(text, /sum.js/);
  assert.doesNotMatch(text, /outsideMarker|Import x\.js/);
});

test('a partial packet, a repeated page and a whole-file alias cannot satisfy a multipart review', async t => {
  const { repo, journal, binding, profile } = await neonFixture(t);
  const candidate_sha = await commitFile(repo, '// µ bytes and a marker\r\n'.repeat(4400) + 'export const done = true;');
  const active = { ...binding, candidate_sha, subject_digest };
  const evidence = await writeReviewEvidence(active, journal, repo, { partition: true });
  assert.ok(evidence.bytes > 100 * 1024);
  assert.ok(evidence.parts.length >= 15);
  const blocks = await Promise.all(evidence.parts.map(name => readFile(join(journal, name))));
  assert.ok(blocks.every(bytes => bytes.length > 0 && bytes.length <= 16 * 1024));
  const original = await readFile(join(journal, 'diff.patch'));
  assert.deepEqual(Buffer.concat(blocks).subarray(0, original.length), original);
  const events = paths => paths.flatMap((path, i) => [
    { ...start, toolCallId: String(i), args: { path: '/review/' + path } },
    { ...end, toolCallId: String(i) }]);
  const partial = [...evidence.parts.slice(0, -1), evidence.parts[0], 'diff.patch'];
  assert.equal(piReadActivePatch(events(partial), evidence), false);
  assert.equal(piReadActivePatch(events(evidence.parts), evidence), true);
  for (const range of [{ offset: 2 }, { limit: 1 }]) {
    const subset = structuredClone(events(evidence.parts));
    Object.assign(subset[0].args, range);
    assert.equal(piReadActivePatch(subset, evidence), false);
  }
  const truncated = structuredClone(events(evidence.parts));
  truncated[1].result.details = { truncation: { truncated: true } };
  assert.equal(piReadActivePatch(truncated, evidence), false);
  let ranged = false;
  let reads = partial;
  const review = isolatedNeonReviewRunner({ journal, reviewContext, prompt: 'Check all files.',
    sandbox: async () => ({ code: 0, stdout: '["candidate/sum.js"]' }),
    transport: async ({ prompt, snapshot, publishSnapshot }) => {
      await publishSnapshot();
      assert.ok(prompt.includes(evidence.parts.join(', ')));
      for (const [i, name] of evidence.parts.entries()) {
        assert.deepEqual(await readFile(join(snapshot, name)), blocks[i]);
      }
      const stream = agyStreamFixture(verdict, { cwd: snapshot, reads });
      return { code: 0, cwd: snapshot, stdout: ranged ? stream.replace('"Path":', '"Limit":1,"Path":') : stream };
    } });
  await assert.rejects(review(active, profile), { reason: 'agy_diff_unread' });
  reads = evidence.parts;
  ranged = true;
  await assert.rejects(review(active, profile), { reason: 'agy_diff_unread' });
  ranged = false;
  assert.equal((await review(active, profile)).status, 'PASS');
  assert.deepEqual(reviewPages(Buffer.from([0xff, 0x0a, 0x61])), []);
});

test('unsupported L2 packets deny a single-file receipt and stop before critic launch', async t => {
  for (const source of ['x'.repeat(16 * 1024 + 1), '// line\n'.repeat(9601)]) {
    const { repo, journal, binding, profile } = await neonFixture(t);
    const candidate_sha = await commitFile(repo, source);
    const active = { ...binding, candidate_sha, subject_digest };
    const raw = await writeReviewEvidence(active, journal, repo);
    assert.equal(verifiedPatchRead(raw, ['diff.patch', 'review.pack']), false);
    let launches = 0;
    const review = isolatedNeonReviewRunner({ journal, reviewContext, prompt: 'Check all files.',
      sandbox: async () => ({ code: 0, stdout: '["candidate/sum.js"]' }),
      transport: async () => { launches++; throw Error('unexpected_critic_launch'); } });
    await assert.rejects(review(active, profile), { reason: 'review_packet_requires_split' });
    assert.equal(launches, 0);
  }
});
