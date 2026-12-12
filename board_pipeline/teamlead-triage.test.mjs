import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLeadTriagePrompt, buildMilestoneRollup, classifyHoldForLeadTriage,
  parseLeadTriageDecision } from './teamlead-triage.mjs';

const digest = 'a'.repeat(64);
const memory = { digest, ids: ['m1'], text: 'Memory line one.' };
const decisions = { digest, ids: ['d1'], text: 'D-17 English internals.' };

test('offline triage never authorizes replay after lease loss, ambiguities or infrastructure failures', () => {
  for (const input of [
    { outcome: 'lease_lost' },
    { outcome: 'lease_lost', reason: 'scope_fence_violation' },
    { reason: 'worker_launch_outcome_unknown' },
    { outcome: 'uncertain', reason: 'http_503' },
    { phase: 'uncertain', reason: 'scope_fence_violation' },
    { reason: 'verify_interrupted' },
    { reason: 'completed_sha_not_confirmed' },
    { reason: 'spot_preemption' },
    { reason: 'http_429' },
  ]) {
    assert.deepEqual(classifyHoldForLeadTriage(input),
      { kind: 'reconcile_controller', retryable: false, code: 'teamlead_hold_reconcile_controller' }, JSON.stringify(input));
  }
  for (const input of [
    { reason: 'transient_recovery_exhausted' },
    { reason: 'worker_idle_timeout' },
    { reason: 'local_error:spawn failed' },
    { reason: 'board_http_503' },
    { reason: 'transient_recovery_stop_unproved' },
    { reason: 'transient_recovery_not_authorized' },
    { reason: 'SPOT_VM_RECLAIMED' },
    { reason: 'Board_HTTP_500' },
    { reason: 'TRANSIENT_RECOVERY_LOCK_LOST' },
  ]) {
    assert.deepEqual(classifyHoldForLeadTriage(input),
      { kind: 'escalate_cto_owner', retryable: false, code: 'teamlead_hold_escalate_cto_owner' }, JSON.stringify(input));
  }
});

test('classifyHoldForLeadTriage routes technical gate failures to technical_auto_triage', () => {
  for (const reason of [
    'scope_fence_violation',
    'scope_expansion_request',
    'mutation_budget_exceeded',
    'mandatory_proof_error:missing_receipt',
    'l2_rework_limit_exceeded',
    'crap_gate_failed',
    'mutation_gate_failed',
    'SCOPE_FENCE_VIOLATION',
    'Mutation_Gate_Failed',
  ]) {
    assert.deepEqual(classifyHoldForLeadTriage({ reason }),
      { kind: 'technical_auto_triage', retryable: false, code: 'teamlead_hold_technical_auto_triage' }, reason);
  }
});

test('classifyHoldForLeadTriage fails closed to escalate_cto_owner on unknown or sensitive holds', () => {
  for (const input of [
    undefined,
    {},
    { reason: 'tamper_detected' },
    { reason: 'secret_leak' },
    { reason: 'owner_approval_required' },
    { reason: 'product_fork_needs_owner' },
    { reason: 'some_totally_unknown_reason' },
    { reason: '' },
    { reason: 42 },
    { reason: null },
    { outcome: 'held', detail: 'no reason at all' },
  ]) {
    assert.deepEqual(classifyHoldForLeadTriage(input),
      { kind: 'escalate_cto_owner', retryable: false, code: 'teamlead_hold_escalate_cto_owner' }, JSON.stringify(input));
  }
});

test('buildLeadTriagePrompt renders read-only triage contract with memory and decision blocks', () => {
  const prompt = buildLeadTriagePrompt({
    card: { id: 'card-1', text: 'Implement the thing' },
    holdReceipt: { reason: 'scope_fence_violation', evidence: 'diff touched ops/' },
    codeContext: 'board_pipeline/teamlead-triage.mjs',
    memory,
    decisions,
  });
  assert.match(prompt, /Project memory \(read-only, slice digest/);
  assert.match(prompt, /Accepted owner decisions \(read-only, slice digest/);
  assert.match(prompt, /Memory line one\./);
  assert.match(prompt, /D-17 English internals\./);
  assert.match(prompt, /split_cards/);
  assert.match(prompt, /expand_scope_requeue/);
  assert.match(prompt, /escalate_cto/);
  assert.match(prompt, /read-only/i);
  assert.match(prompt, /ONLY/i);
  assert.match(prompt, /scope_fence_violation/);
  assert.match(prompt, /Code context/);
  // Pure-English instructions: no non-Latin letters anywhere in the prompt.
  assert.equal(/(?=\p{Letter})\P{Script=Latin}/u.test(prompt), false);
});

test('buildLeadTriagePrompt escapes untrusted non-ASCII card data instead of dropping it', () => {
  const prompt = buildLeadTriagePrompt({
    card: { id: 'card-2', text: 'Привет raw text' },
    holdReceipt: { reason: 'x' },
    memory,
    decisions,
  });
  assert.equal(prompt.includes('Привет'), false);
  assert.match(prompt, /\\u041f/);
});

test('buildLeadTriagePrompt rejects invalid slices and oversized input fail-closed', () => {
  const base = { card: { id: 'c' }, holdReceipt: { reason: 'x' }, memory, decisions };
  assert.throws(() => buildLeadTriagePrompt({ ...base, memory: { ids: [] } }));
  assert.throws(() => buildLeadTriagePrompt({ ...base, decisions: { digest: 'nope', ids: [] } }));
  assert.throws(() => buildLeadTriagePrompt({ ...base, memory: undefined }));
  assert.throws(() => buildLeadTriagePrompt({ ...base, card: null }));
  assert.throws(() => buildLeadTriagePrompt({ ...base, holdReceipt: 'x' }));
  assert.throws(() => buildLeadTriagePrompt({ ...base, card: { id: 'c', text: 'x'.repeat(20_000) } }));
  assert.throws(() => buildLeadTriagePrompt({ ...base, codeContext: 42 }));
});

test('parseLeadTriageDecision accepts a valid split_cards decision as JSON string or object', () => {
  const decision = {
    action: 'split_cards',
    cards: [
      { key: 'step1', text: 'Implement the parser.', needs: [], allowed_paths: 'src/a.mjs,src/a.test.mjs' },
      { key: 'step2', text: 'Wire the parser.', needs: ['step1'], allowed_paths: 'src/b.mjs' },
    ],
  };
  for (const raw of [JSON.stringify(decision), decision]) {
    const parsed = parseLeadTriageDecision(raw, { ceilingFence: 'src/' });
    assert.equal(parsed.action, 'split_cards');
    assert.equal(parsed.cards.length, 2);
    assert.deepEqual(parsed.cards[0], { key: 'step1', text: 'Implement the parser.', needs: [],
      allowed_paths: 'src/a.mjs,src/a.test.mjs' });
    assert.deepEqual(parsed.cards[1].needs, ['step1']);
  }
});

test('parseLeadTriageDecision rejects split cards without their own allowed_paths even when a ceiling exists', () => {
  // The ceiling bounds the request; it is never the requested scope itself.
  const wrap = cards => ({ action: 'split_cards', cards });
  for (const card of [
    { key: 'only', text: 'Do one thing.', needs: [] },
    { key: 'only', text: 'Do one thing.', needs: [], allowed_paths: null },
    { key: 'only', text: 'Do one thing.', needs: [], allowed_paths: undefined },
    { key: 'only', text: 'Do one thing.', needs: [], allowed_paths: ['src/'] },
  ]) {
    assert.throws(() => parseLeadTriageDecision(wrap([card]), { ceilingFence: ['src/', 'ops/x.mjs'] }),
      /teamlead_triage_invalid/, JSON.stringify(card));
    assert.throws(() => parseLeadTriageDecision(wrap([card])), /teamlead_triage_invalid/, JSON.stringify(card));
  }
});

test('parseLeadTriageDecision treats ceiling array elements as literal entries, never CSV-joined', () => {
  const wrap = cards => JSON.stringify({ action: 'split_cards', cards });
  const card = { key: 'a', text: 'Fine.', needs: [], allowed_paths: 'docs/' };
  // In scope-fence semantics the single array element 'reports,docs/' is one
  // literal directory entry; it does not contain or grant 'docs/'.
  assert.throws(() => parseLeadTriageDecision(wrap([card]), { ceilingFence: ['reports,docs/'] }),
    /teamlead_triage_scope_invalid/);
  // Two separate array elements are two separate grants.
  const two = parseLeadTriageDecision(wrap([card]), { ceilingFence: ['reports/', 'docs/'] });
  assert.equal(two.cards[0].allowed_paths, 'docs/');
  const expand = { action: 'expand_scope_requeue', allowed_paths: 'docs/', note: 'Update docs.' };
  assert.throws(() => parseLeadTriageDecision(expand, { ceilingFence: ['reports,docs/'] }),
    /teamlead_triage_scope_invalid/);
  assert.equal(parseLeadTriageDecision(expand, { ceilingFence: ['reports/', 'docs/'] }).allowed_paths, 'docs/');
});

test('parseLeadTriageDecision rejects non-string card keys even when they stringify into the key pattern', () => {
  const wrap = cards => JSON.stringify({ action: 'split_cards', cards });
  for (const cards of [
    [{ key: 1, text: 'A real card.', needs: [], allowed_paths: 'src/' }],
    [{ key: ['a'], text: 'A real card.', needs: [], allowed_paths: 'src/' }],
    [{ key: true, text: 'A real card.', needs: [], allowed_paths: 'src/' }],
    [{ key: 1, text: 'A real card.', needs: [], allowed_paths: 'src/' },
      { key: '1', text: 'Another real card.', needs: [], allowed_paths: 'src/' }],
    [{ key: ['a'], text: 'A real card.', needs: [], allowed_paths: 'src/' },
      { key: ['a'], text: 'Another real card.', needs: [], allowed_paths: 'src/' }],
  ]) {
    assert.throws(() => parseLeadTriageDecision(wrap(cards), { ceilingFence: 'src/' }),
      /teamlead_triage_invalid/, JSON.stringify(cards));
  }
});

test('parseLeadTriageDecision rejects malformed input, unknown keys and invalid actions fail-closed', () => {
  const bad = [
    '',
    'not json',
    '[{"action":"split_cards"}]',
    'null',
    JSON.stringify({ action: 'split_cards', cards: [], extra: 1 }),
    JSON.stringify({ action: 'do_whatever' }),
    JSON.stringify({ action: 'split_cards' }),
    JSON.stringify({ action: 'split_cards', cards: 'x' }),
    JSON.stringify({ action: 'split_cards', cards: [] }),
    JSON.stringify({ cards: [] }),
  ];
  for (const raw of bad) {
    assert.throws(() => parseLeadTriageDecision(raw), /teamlead_triage_invalid/, JSON.stringify(raw));
  }
  for (const raw of [null, undefined, 42, []]) {
    assert.throws(() => parseLeadTriageDecision(raw), /teamlead_triage_invalid/);
  }
});

test('parseLeadTriageDecision enforces unique keys, topological needs and English card text', () => {
  const card = { key: 'a', text: 'Fine text.', needs: [], allowed_paths: 'src/' };
  const wrap = cards => JSON.stringify({ action: 'split_cards', cards });
  for (const cards of [
    [{ ...card }, { ...card }],
    [{ ...card, key: 'a', needs: ['b'] }, { ...card, key: 'b' }],
    [{ ...card, needs: ['a'] }],
    [{ ...card, needs: ['missing'] }],
    [{ ...card, needs: ['x', 'x'] }],
    [{ ...card, text: '' }],
    [{ ...card, text: '   ' }],
    [{ ...card, text: '!!!' }],
    [{ ...card, text: '--- ~~~ ...' }],
    [{ ...card, text: '42' }],
    [{ ...card, text: 'Ⅻ' }],
    [{ ...card, text: 'Ⅻ Ⅶ' }],
    [{ ...card, text: '𝑎𝑏𝑐' }],
    [{ ...card, text: 'ℂℝℕ' }],
    [{ ...card, text: 'Текст на русском' }],
    [{ ...card, text: 'x'.repeat(10_001) }],
    [{ ...card, unknown: true }],
    [{ key: 'a' }],
    [{ ...card, key: 'bad key!' }],
    [{ ...card, needs: 'x' }],
  ]) {
    assert.throws(() => parseLeadTriageDecision(wrap(cards), { ceilingFence: 'src/' }),
      /teamlead_triage_invalid/, JSON.stringify(cards).slice(0, 120));
  }
  // A valid chain of three passes and maxSplitCards is enforced.
  const three = [
    { key: 'a', text: 'One.', needs: [], allowed_paths: 'src/' },
    { key: 'b', text: 'Two.', needs: ['a'], allowed_paths: 'src/' },
    { key: 'c', text: 'Three.', needs: ['a', 'b'], allowed_paths: 'src/' },
  ];
  // Numerals and math letters embedded in real English prose are fine.
  for (const text of ['Step Ⅻ: fix the fence.', 'Use x7 retries for the 𝑎-parameter.', 'naïve parser fix']) {
    assert.equal(parseLeadTriageDecision(wrap([{ ...card, text }]), { ceilingFence: 'src/' }).cards[0].text, text);
  }
  assert.equal(parseLeadTriageDecision(wrap(three), { ceilingFence: 'src/', maxSplitCards: 3 }).cards.length, 3);
  assert.throws(() => parseLeadTriageDecision(wrap(three), { ceilingFence: 'src/', maxSplitCards: 2 }),
    /teamlead_triage_invalid/);
  assert.throws(() => parseLeadTriageDecision(wrap(three), { ceilingFence: 'src/', maxSplitCards: 0 }));
  assert.throws(() => parseLeadTriageDecision(wrap(three), { ceilingFence: 'src/', maxSplitCards: 2.5 }));
  const six = Array.from({ length: 6 }, (_, i) => ({ key: `k${i}`, text: `Card ${i}.`, needs: [], allowed_paths: 'src/' }));
  assert.throws(() => parseLeadTriageDecision(wrap(six), { ceilingFence: 'src/' }), /teamlead_triage_invalid/);
});

test('parseLeadTriageDecision enforces the ceiling fence on split card paths fail-closed', () => {
  const wrap = cards => JSON.stringify({ action: 'split_cards', cards });
  const inside = { key: 'a', text: 'Fine.', needs: [], allowed_paths: 'src/deep/x.mjs' };
  assert.equal(parseLeadTriageDecision(wrap([inside]), { ceilingFence: 'src/' }).cards[0].key, 'a');
  const exact = { ...inside, allowed_paths: 'src/exact.mjs' };
  assert.equal(parseLeadTriageDecision(wrap([exact]), { ceilingFence: 'src/exact.mjs' }).cards[0].key, 'a');
  for (const paths of ['ops/', '../escape', '/abs', 'src/../x', '']) {
    assert.throws(() => parseLeadTriageDecision(wrap([{ ...inside, allowed_paths: paths }]), { ceilingFence: 'src/' }),
      /teamlead_triage_(scope_invalid|invalid)/, paths);
  }
  // A syntactically valid path outside the ceiling is a scope violation.
  assert.throws(() => parseLeadTriageDecision(wrap([{ ...inside, allowed_paths: 'ops/x.mjs' }]),
    { ceilingFence: 'src/' }), /teamlead_triage_scope_invalid/);
  // Without a ceiling, any syntactically valid paths pass; missing per-card paths without ceiling fail.
  assert.equal(parseLeadTriageDecision(wrap([{ ...inside, allowed_paths: 'anything/x.mjs' }])).cards[0].key, 'a');
  assert.throws(() => parseLeadTriageDecision(wrap([{ key: 'a', text: 'Fine.', needs: [] }])),
    /teamlead_triage_invalid/);
  assert.throws(() => parseLeadTriageDecision(wrap([inside]), { ceilingFence: '../bad' }));
  assert.throws(() => parseLeadTriageDecision(wrap([inside]), { ceilingFence: 42 }));
});

test('parseLeadTriageDecision validates expand_scope_requeue decisions', () => {
  const valid = { action: 'expand_scope_requeue', allowed_paths: 'src/a.mjs,src/b.mjs', note: 'Parser needs both files.' };
  const parsed = parseLeadTriageDecision(JSON.stringify(valid), { ceilingFence: 'src/' });
  assert.deepEqual(parsed, { action: 'expand_scope_requeue', allowed_paths: 'src/a.mjs,src/b.mjs',
    note: 'Parser needs both files.' });
  for (const bad of [
    { ...valid, extra: 1 },
    { ...valid, note: '' },
    { ...valid, note: '  ' },
    { ...valid, note: 'x'.repeat(501) },
    { ...valid, allowed_paths: '../x' },
    { ...valid, allowed_paths: '' },
    { ...valid, allowed_paths: null },
    { ...valid, allowed_paths: undefined },
    { ...valid, allowed_paths: ['src/a.mjs', 'src/b.mjs'] },
    { action: 'expand_scope_requeue', note: 'x' },
  ]) {
    assert.throws(() => parseLeadTriageDecision(bad, { ceilingFence: 'src/' }), /teamlead_triage_invalid/);
  }
  assert.throws(() => parseLeadTriageDecision({ ...valid, allowed_paths: 'ops/x.mjs' }, { ceilingFence: 'src/' }),
    /teamlead_triage_scope_invalid/);
  // A note of exactly 500 characters passes.
  assert.equal(parseLeadTriageDecision({ ...valid, note: 'x'.repeat(500) }).note.length, 500);
});

test('parseLeadTriageDecision validates escalate_cto decisions', () => {
  const valid = { action: 'escalate_cto', summary: 'Hold needs product call.',
    question: 'Which variant?', recommendedOption: 'Variant A, because it is smaller.' };
  assert.deepEqual(parseLeadTriageDecision(valid), valid);
  assert.deepEqual(parseLeadTriageDecision(JSON.stringify(valid)), valid);
  for (const key of ['summary', 'question', 'recommendedOption']) {
    assert.throws(() => parseLeadTriageDecision({ ...valid, [key]: '' }), /teamlead_triage_invalid/);
    assert.throws(() => parseLeadTriageDecision({ ...valid, [key]: 'x'.repeat(501) }), /teamlead_triage_invalid/);
    const missing = { ...valid };
    delete missing[key];
    assert.throws(() => parseLeadTriageDecision(missing), /teamlead_triage_invalid/);
  }
  assert.throws(() => parseLeadTriageDecision({ ...valid, extra: true }), /teamlead_triage_invalid/);
  // Owner-facing fields may be non-English; 500 characters exactly passes.
  const ru = { ...valid, question: 'Какой вариант выбираем?', summary: 'x'.repeat(500) };
  assert.equal(parseLeadTriageDecision(ru).question, 'Какой вариант выбираем?');
});

test('buildMilestoneRollup computes exact counts and formats a bounded Markdown rollup', () => {
  const cards = [
    { id: 'c1', ticket: '101', status: 'completed', sha: 'a'.repeat(40) },
    { id: 'c2', ticket: '102', status: 'completed', sha: 'b'.repeat(40) },
    { id: 'c3', ticket: '103', status: 'held', sha: null },
    { id: 'c4', ticket: '104', status: 'open', sha: null },
    { id: 'c5', ticket: '105', status: 'in_progress', sha: null },
  ];
  const rollup = buildMilestoneRollup({ repoId: 'darkfactory', requestId: 'req-7',
    requestTitle: 'Phase 2 teamlead', cards, lineageUpdates: ['req-7 split into 5 cards'] });
  assert.deepEqual(rollup.counts, { total: 5, completed: 2, held: 1, open: 2 });
  assert.equal(rollup.repoId, 'darkfactory');
  assert.equal(rollup.requestId, 'req-7');
  assert.deepEqual(rollup.lineageUpdates, ['req-7 split into 5 cards']);
  assert.match(rollup.text, /Phase 2 teamlead/);
  assert.match(rollup.text, /darkfactory/);
  assert.match(rollup.text, /req-7/);
  assert.match(rollup.text, /c1/);
  assert.match(rollup.text, /req-7 split into 5 cards/);
  assert.ok(rollup.text.length <= 2000);
  assert.equal(/(?=\p{Letter})\P{Script=Latin}/u.test(rollup.text), false);
});

test('buildMilestoneRollup truncates cleanly with a marker strictly within maxChars', () => {
  const cards = Array.from({ length: 40 }, (_, i) => ({
    id: `card-${i}-with-a-fairly-long-identifier`, ticket: `${1000 + i}`,
    status: i % 3 === 0 ? 'held' : 'open', sha: null,
  }));
  for (const maxChars of [200, 500, 2000]) {
    const rollup = buildMilestoneRollup({ repoId: 'darkfactory', requestId: 'req-8', cards, maxChars });
    assert.ok(rollup.text.length <= maxChars, `${rollup.text.length} <= ${maxChars}`);
    assert.match(rollup.text, /truncated/);
    assert.equal(rollup.text.endsWith('(truncated)'), true);
  }
  const full = buildMilestoneRollup({ repoId: 'darkfactory', requestId: 'req-8', cards, maxChars: 10_000 });
  assert.equal(full.text.includes('truncated'), false);
  assert.deepEqual(full.counts, { total: 40, completed: 0, held: 14, open: 26 });
});

test('buildLeadTriagePrompt renders contiguous instructions and enforces exact size boundaries', () => {
  const prompt = buildLeadTriagePrompt({
    card: { id: 'c' }, holdReceipt: { reason: 'x' }, memory, decisions,
  });
  // The instruction sentence must survive concatenation ungarbled.
  assert.match(prompt, /hold triage\. You have no tools/);
  // Receipt serialized to exactly 4000 chars passes; one char more is invalid.
  const base = JSON.stringify({ reason: '' }).length;
  const receipt = n => ({ reason: 'x'.repeat(n) });
  assert.equal(JSON.stringify(receipt(4000 - base)).length, 4000);
  assert.doesNotThrow(() => buildLeadTriagePrompt({
    card: { id: 'c' }, holdReceipt: receipt(4000 - base), memory, decisions }));
  assert.throws(() => buildLeadTriagePrompt({
    card: { id: 'c' }, holdReceipt: receipt(4001 - base), memory, decisions }), /teamlead_triage_invalid/);
  // A code context of exactly 6000 characters passes; 6001 is invalid.
  assert.doesNotThrow(() => buildLeadTriagePrompt({
    card: { id: 'c' }, holdReceipt: { reason: 'x' }, codeContext: 'x'.repeat(6000), memory, decisions }));
  assert.throws(() => buildLeadTriagePrompt({
    card: { id: 'c' }, holdReceipt: { reason: 'x' }, codeContext: 'x'.repeat(6001), memory, decisions }),
    /teamlead_triage_invalid/);
});

test('parseLeadTriageDecision enforces exact card text, needs and maxSplitCards boundaries', () => {
  const wrap = cards => JSON.stringify({ action: 'split_cards', cards });
  const chain = n => Array.from({ length: n }, (_, i) => ({
    key: `k${i}`, text: `Card ${i}.`, needs: i ? [`k${i - 1}`] : [], allowed_paths: 'src/',
  }));
  // Card text of exactly 10000 characters passes; 10001 is invalid.
  const edge = { key: 'a', text: 'x'.repeat(10_000), needs: [], allowed_paths: 'src/' };
  assert.equal(parseLeadTriageDecision(wrap([edge]), { ceilingFence: 'src/' }).cards[0].text.length, 10_000);
  // A card may need at most 20 earlier keys; 21 is invalid even when all are valid.
  const twenty = [...chain(20), { key: 'final', text: 'Final.', needs: chain(20).map(c => c.key), allowed_paths: 'src/' }];
  assert.equal(parseLeadTriageDecision(wrap(twenty), { ceilingFence: 'src/', maxSplitCards: 25 }).cards.length, 21);
  const twentyOne = [...chain(21), { key: 'final', text: 'Final.', needs: chain(21).map(c => c.key), allowed_paths: 'src/' }];
  assert.throws(() => parseLeadTriageDecision(wrap(twentyOne), { ceilingFence: 'src/', maxSplitCards: 25 }),
    /teamlead_triage_invalid/);
  // maxSplitCards boundaries with a single card: 1 and 100 pass, 0, 2.5 and 101 are invalid.
  const one = wrap([{ key: 'a', text: 'One.', needs: [], allowed_paths: 'src/' }]);
  assert.doesNotThrow(() => parseLeadTriageDecision(one, { ceilingFence: 'src/', maxSplitCards: 1 }));
  assert.doesNotThrow(() => parseLeadTriageDecision(one, { ceilingFence: 'src/', maxSplitCards: 100 }));
  for (const maxSplitCards of [0, 2.5, 101, -3]) {
    assert.throws(() => parseLeadTriageDecision(one, { ceilingFence: 'src/', maxSplitCards }), /teamlead_triage_invalid/);
  }
  // Non-string per-card allowed_paths are invalid even when a ceiling fallback exists.
  assert.throws(() => parseLeadTriageDecision(wrap([{ key: 'a', text: 'One.', needs: [], allowed_paths: 42 }]),
    { ceilingFence: 'src/' }), /teamlead_triage_invalid/);
  // Malformed ceiling fences are invalid typed input, never a scope-fence error leak.
  for (const ceilingFence of [42, [], '../bad', ['src/', '../escape']]) {
    assert.throws(() => parseLeadTriageDecision(one, { ceilingFence }), /teamlead_triage_invalid/);
  }
});

test('buildMilestoneRollup honors exact length, sha and lineage boundaries', () => {
  const cards = Array.from({ length: 8 }, (_, i) => ({
    id: `card-${i}`, ticket: `${100 + i}`, status: i % 2 ? 'held' : 'open', sha: null,
  }));
  const base = { repoId: 'darkfactory', requestId: 'req-9', cards };
  const full = buildMilestoneRollup({ ...base, maxChars: 10_000 });
  // A budget exactly equal to the draft length truncates nothing.
  assert.equal(buildMilestoneRollup({ ...base, maxChars: full.text.length }).text, full.text);
  const shorter = buildMilestoneRollup({ ...base, maxChars: full.text.length - 1 });
  assert.ok(shorter.text.length <= full.text.length - 1);
  assert.match(shorter.text, /truncated/);
  // Budgets that fit the 16-character marker keep the truncation indicator.
  for (const maxChars of [16, 17, 18]) {
    const tiny = buildMilestoneRollup({ ...base, maxChars });
    assert.ok(tiny.text.length <= maxChars, `${tiny.text.length} <= ${maxChars}`);
    assert.match(tiny.text, /truncated/);
    assert.equal(tiny.text.endsWith('(truncated)'), true);
  }
  assert.equal(buildMilestoneRollup({ ...base, maxChars: 16 }).text, '\n... (truncated)');
  // Below the marker length no indicator can fit; hard-slice without a marker.
  for (const maxChars of [1, 15]) {
    const tiny = buildMilestoneRollup({ ...base, maxChars });
    assert.ok(tiny.text.length <= maxChars);
    assert.equal(tiny.text, full.text.slice(0, maxChars));
    assert.equal(tiny.text.includes('truncated'), false);
  }
  // A sha of exactly 64 hex characters passes and renders; 65 is invalid.
  const sha64 = 'a'.repeat(64);
  const withSha = buildMilestoneRollup({ ...base, cards: [{ id: 'c', ticket: '1', status: 'completed', sha: sha64 }] });
  assert.match(withSha.text, new RegExp(sha64.slice(0, 12)));
  assert.throws(() => buildMilestoneRollup({ ...base,
    cards: [{ id: 'c', ticket: '1', status: 'completed', sha: 'a'.repeat(65) }] }), /teamlead_rollup_invalid/);
  // Exactly 50 lineage updates pass; 51 are invalid; an update of exactly 500 characters passes.
  const fifty = Array.from({ length: 50 }, (_, i) => `update ${i}`);
  assert.doesNotThrow(() => buildMilestoneRollup({ ...base, lineageUpdates: fifty }));
  assert.throws(() => buildMilestoneRollup({ ...base, lineageUpdates: [...fifty, 'one too many'] }),
    /teamlead_rollup_invalid/);
  assert.doesNotThrow(() => buildMilestoneRollup({ ...base, lineageUpdates: ['x'.repeat(500)] }));
  assert.throws(() => buildMilestoneRollup({ ...base, lineageUpdates: ['x'.repeat(501)] }), /teamlead_rollup_invalid/);
});

test('buildMilestoneRollup rejects invalid input fail-closed', () => {
  const card = { id: 'c1', ticket: '1', status: 'open', sha: null };
  const base = { repoId: 'repo', requestId: 'req', cards: [card] };
  for (const bad of [
    { ...base, repoId: '' },
    { ...base, repoId: 42 },
    { ...base, repoId: 'line\nbreak' },
    { ...base, requestId: '' },
    { ...base, cards: 'x' },
    { ...base, cards: [{ id: '', ticket: '1', status: 'open', sha: null }] },
    { ...base, cards: [{ id: 'c', ticket: '1', status: '', sha: null }] },
    { ...base, cards: [{ id: 'c', ticket: '1', status: 'open', sha: 42 }] },
    { ...base, lineageUpdates: 'x' },
    { ...base, lineageUpdates: [''] },
    { ...base, lineageUpdates: [42] },
    { ...base, maxChars: 0 },
    { ...base, maxChars: 2.5 },
    { ...base, maxChars: '2000' },
    null,
  ]) {
    assert.throws(() => buildMilestoneRollup(bad), /teamlead_rollup_invalid/, JSON.stringify(bad)?.slice(0, 100));
  }
  // An empty card list and an omitted request title are valid.
  const empty = buildMilestoneRollup({ repoId: 'repo', requestId: 'req', cards: [] });
  assert.deepEqual(empty.counts, { total: 0, completed: 0, held: 0, open: 0 });
  assert.match(empty.text, /req/);
});
