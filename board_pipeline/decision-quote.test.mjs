import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openUnifiedLedger } from './unified-ledger.mjs';
import { revokeDecision } from './owner-twin.mjs';

const MODULE_PATH = fileURLToPath(new URL('./decision-quote.mjs', import.meta.url));

async function loadDecisionQuote() {
  assert.equal(existsSync(MODULE_PATH), true, 'board_pipeline/decision-quote.mjs must exist');
  return import('./decision-quote.mjs');
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function makeRow(overrides = {}) {
  const decision = overrides.decision ?? 'Use private cloud first.';
  const prov = Object.hasOwn(overrides, 'provenance')
    ? overrides.provenance
    : {
      source: 'owner-portfolio',
      portfolio_id: overrides.portfolioId ?? 'D-1',
      date: overrides.date ?? '2026-11-20',
      supersedes: overrides.supersedes ?? null,
      sha256: overrides.storedSha256 !== undefined ? overrides.storedSha256 : sha256Hex(decision),
    };
  return {
    id: overrides.id ?? '11111111-1111-4111-8111-111111111111',
    scope: overrides.scope ?? 'global',
    topic: overrides.topic ?? 'Cloud rule',
    decision,
    rationale: overrides.rationale !== undefined
      ? overrides.rationale
      : (prov === null ? '' : JSON.stringify(prov)),
    applicability: overrides.applicability ?? 'reversible',
    status: overrides.status ?? 'active',
    superseded_by: overrides.superseded_by ?? null,
    approved_by: overrides.approved_by ?? 'owner',
    approved_at: overrides.approved_at ?? '2026-11-20T10:00:00.000Z',
    created_at: overrides.created_at ?? '2026-11-20T10:00:00.000Z',
  };
}

test('decisionTextSha256 hashes exact UTF-8 bytes without whitespace or Unicode normalization', async () => {
  const { decisionTextSha256 } = await loadDecisionQuote();
  assert.equal(decisionTextSha256(''), sha256Hex(''));
  assert.equal(decisionTextSha256('Use YAML.\n  Keep indent.'), sha256Hex('Use YAML.\n  Keep indent.'));
  assert.notEqual(decisionTextSha256('Use YAML.'), decisionTextSha256('Use  YAML.'));
  assert.notEqual(decisionTextSha256('Use YAML.'), decisionTextSha256('use yaml.'));
  assert.notEqual(decisionTextSha256('caf\u00e9'), decisionTextSha256('cafe\u0301'));
  assert.equal(decisionTextSha256('Кириллица 🚀'), sha256Hex('Кириллица 🚀'));
  for (const invalid of [null, undefined, 123, {}, []]) {
    assert.throws(() => decisionTextSha256(invalid));
  }
});

test('extractDecisionRecord parses provenance metadata and flags stored sha256 mismatches fail-closed', async () => {
  const { extractDecisionRecord } = await loadDecisionQuote();
  assert.equal(extractDecisionRecord(null), null);
  assert.equal(extractDecisionRecord(undefined), null);
  assert.equal(extractDecisionRecord([]), null);

  const valid = makeRow({
    id: '11111111-1111-4111-8111-111111111111',
    portfolioId: 'd-32',
    date: '2026-11-26',
    scope: 'project:darkfactory',
    applicability: 'matching',
    supersedes: 'd-31',
    decision: 'Always run offline checks.',
    approved_by: 'dmitry',
    approved_at: '2026-11-26T12:00:00.000Z',
  });
  const rec = extractDecisionRecord(valid);
  assert.deepEqual(rec, {
    id: '11111111-1111-4111-8111-111111111111',
    portfolio_id: 'D-32',
    date: '2026-11-26',
    scope: 'project:darkfactory',
    applicability: 'matching',
    supersedes: 'D-31',
    superseded_by: null,
    status: 'active',
    text: 'Always run offline checks.',
    sha256: sha256Hex('Always run offline checks.'),
    stored_sha256: sha256Hex('Always run offline checks.'),
    digest_ok: true,
    approved_at: '2026-11-26T12:00:00.000Z',
    approved_by: 'dmitry',
  });

  // Legacy row without provenance JSON keeps digest_ok=true and stored_sha256=null.
  const legacy = makeRow({ rationale: 'plain human rationale', decision: 'Legacy rule.' });
  const legacyRec = extractDecisionRecord(legacy);
  assert.equal(legacyRec.portfolio_id, null);
  assert.equal(legacyRec.date, null);
  assert.equal(legacyRec.supersedes, null);
  assert.equal(legacyRec.stored_sha256, null);
  assert.equal(legacyRec.digest_ok, true);
  assert.equal(legacyRec.sha256, sha256Hex('Legacy rule.'));

  // Provenance JSON without sha256 key also keeps digest_ok=true.
  const noSha = makeRow({
    rationale: JSON.stringify({ source: 'owner-portfolio', portfolio_id: 'D-5', date: '2026-11-20', supersedes: null }),
  });
  assert.equal(extractDecisionRecord(noSha).stored_sha256, null);
  assert.equal(extractDecisionRecord(noSha).digest_ok, true);

  // Mismatched or malformed stored provenance sha256 (including explicit JSON null) sets digest_ok=false.
  for (const badSha of [null, '0'.repeat(64), 'not-a-digest', '', 12345, sha256Hex('Use private cloud first.').toUpperCase()]) {
    const tampered = makeRow({ storedSha256: badSha });
    const tamperedRec = extractDecisionRecord(tampered);
    assert.equal(tamperedRec.digest_ok, false, `bad sha must fail digest_ok: ${String(badSha)}`);
    assert.equal(tamperedRec.stored_sha256, badSha === null ? null : String(badSha));
  }

  // Non-string decision text sets digest_ok=false and sha256=null.
  const missingDecision = { ...makeRow({ provenance: null }), decision: null };
  const missingRec = extractDecisionRecord(missingDecision);
  assert.equal(missingRec.digest_ok, false);
  assert.equal(missingRec.sha256, null);
});

test('resolveLatestDecision normalizes D-N/UUID, follows superseded_by chains, detects cycles and amendments', async () => {
  const { resolveLatestDecision } = await loadDecisionQuote();
  const id1 = '11111111-1111-4111-8111-111111111111';
  const id2 = '22222222-2222-4222-8222-222222222222';
  const id3 = '33333333-3333-4333-8333-333333333333';

  // Multi-hop superseded_by chain: D-1 -> D-2 -> D-3 (active).
  const chainRows = [
    makeRow({ id: id1, portfolioId: 'D-1', decision: 'v1', status: 'superseded', superseded_by: id2, date: '2026-11-01' }),
    makeRow({ id: id2, portfolioId: 'D-2', decision: 'v2', status: 'superseded', superseded_by: id3, supersedes: 'D-1', date: '2026-11-10' }),
    makeRow({ id: id3, portfolioId: 'D-3', decision: 'v3', status: 'active', supersedes: 'D-2', date: '2026-11-20' }),
  ];

  const fromD1 = resolveLatestDecision(chainRows, 'd-1');
  assert.equal(fromD1.status, 'superseded');
  assert.equal(fromD1.original.id, id1);
  assert.equal(fromD1.latest.id, id3);
  assert.equal(fromD1.supersededBy, id3);
  assert.deepEqual(fromD1.chain.map(r => r.id), [id1, id2, id3]);

  const fromUuid1 = resolveLatestDecision(chainRows, id1.toUpperCase());
  assert.equal(fromUuid1.status, 'superseded');
  assert.equal(fromUuid1.latest.id, id3);
  assert.equal(fromUuid1.supersededBy, id3);

  const fromD3 = resolveLatestDecision(chainRows, '  D-3  ');
  assert.equal(fromD3.status, 'active');
  assert.equal(fromD3.original.id, id3);
  assert.equal(fromD3.latest.id, id3);
  assert.equal(fromD3.supersededBy, null);
  assert.deepEqual(fromD3.chain.map(r => r.id), [id3]);

  // Same portfolio_id amended in-place: D-10 resolves to latest active revision, old UUID is superseded.
  const inPlaceRows = [
    makeRow({ id: id1, portfolioId: 'D-10', decision: 'old v1', status: 'superseded', superseded_by: id2, date: '2026-11-10', approved_at: '2026-11-10T01:00:00.000Z' }),
    makeRow({ id: id2, portfolioId: 'D-10', decision: 'new v2', status: 'active', date: '2026-11-15', approved_at: '2026-11-15T01:00:00.000Z' }),
  ];
  const d10 = resolveLatestDecision(inPlaceRows, 'D-10');
  assert.equal(d10.status, 'active');
  assert.equal(d10.latest.id, id2);
  assert.equal(d10.latest.text, 'new v2');
  const d10OldUuid = resolveLatestDecision(inPlaceRows, id1);
  assert.equal(d10OldUuid.status, 'superseded');
  assert.equal(d10OldUuid.latest.id, id2);
  assert.equal(d10OldUuid.supersededBy, id2);

  // Unlinked newer active amendment detected via later date or later approved_at for same portfolio_id in scope.
  const unlinkedByDate = [
    makeRow({ id: id1, portfolioId: 'D-20', scope: 'project:alpha', decision: 'older', date: '2026-11-01', approved_at: '2026-11-30T00:00:00.000Z' }),
    makeRow({ id: id2, portfolioId: 'D-20', scope: 'project:alpha', decision: 'newer', date: '2026-11-25', approved_at: '2026-11-25T00:00:00.000Z' }),
    makeRow({ id: id3, portfolioId: 'D-20', scope: 'project:beta', decision: 'other project newer', date: '2026-12-01', approved_at: '2026-12-01T00:00:00.000Z' }),
  ];
  const alphaLatest = resolveLatestDecision(unlinkedByDate, 'D-20', { projectId: 'alpha' });
  assert.equal(alphaLatest.status, 'active');
  assert.equal(alphaLatest.latest.id, id2);
  assert.equal(alphaLatest.latest.text, 'newer');
  const alphaOldUuid = resolveLatestDecision(unlinkedByDate, id1, { projectId: 'alpha' });
  assert.equal(alphaOldUuid.status, 'superseded');
  assert.equal(alphaOldUuid.latest.id, id2);
  assert.equal(alphaOldUuid.supersededBy, id2);

  // Same date resolved by later approved_at.
  const unlinkedByApproved = [
    makeRow({ id: id1, portfolioId: 'D-21', decision: 'early', date: '2026-11-20', approved_at: '2026-11-20T08:00:00.000Z' }),
    makeRow({ id: id2, portfolioId: 'D-21', decision: 'late', date: '2026-11-20', approved_at: '2026-11-20T18:00:00.000Z' }),
  ];
  assert.equal(resolveLatestDecision(unlinkedByApproved, 'D-21').latest.id, id2);
  assert.equal(resolveLatestDecision(unlinkedByApproved, id1).status, 'superseded');

  // Unlinked supersedes metadata (without DB superseded_by) still supersedes target.
  const viaSupersedes = [
    makeRow({ id: id1, portfolioId: 'D-30', decision: 'base', status: 'active', date: '2026-11-01' }),
    makeRow({ id: id2, portfolioId: 'D-31', decision: 'amendment', status: 'active', supersedes: 'D-30', date: '2026-11-05' }),
  ];
  const d30 = resolveLatestDecision(viaSupersedes, 'D-30');
  assert.equal(d30.status, 'superseded');
  assert.equal(d30.latest.id, id2);
  assert.equal(d30.supersededBy, id2);

  // Cycle detection: 2-node cycle and self-loop.
  const cycleRows = [
    makeRow({ id: id1, portfolioId: 'D-40', status: 'superseded', superseded_by: id2 }),
    makeRow({ id: id2, portfolioId: 'D-41', status: 'superseded', superseded_by: id1 }),
  ];
  assert.equal(resolveLatestDecision(cycleRows, 'D-40').status, 'cycle');
  assert.equal(resolveLatestDecision([makeRow({ id: id1, portfolioId: 'D-42', status: 'superseded', superseded_by: id1 })], id1).status, 'cycle');

  // Ambiguous: equal date & approved_at for two active rows with same portfolio_id.
  const tieRows = [
    makeRow({ id: id1, portfolioId: 'D-50', decision: 'option A', date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    makeRow({ id: id2, portfolioId: 'D-50', decision: 'option B', date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
  ];
  assert.equal(resolveLatestDecision(tieRows, 'D-50').status, 'ambiguous');
  assert.equal(resolveLatestDecision(tieRows, id1).status, 'ambiguous');

  // Ambiguous fork: two different active decisions both supersede D-55.
  const forkRows = [
    makeRow({ id: id1, portfolioId: 'D-55', decision: 'base', status: 'active', date: '2026-11-01' }),
    makeRow({ id: id2, portfolioId: 'D-56', decision: 'fork A', status: 'active', supersedes: 'D-55', date: '2026-11-05' }),
    makeRow({ id: id3, portfolioId: 'D-57', decision: 'fork B', status: 'active', supersedes: 'D-55', date: '2026-11-06' }),
  ];
  assert.equal(resolveLatestDecision(forkRows, 'D-55').status, 'ambiguous');

  // Revoked, corrupt, dangling superseded_by, and not_found.
  assert.equal(resolveLatestDecision([makeRow({ id: id1, portfolioId: 'D-60', status: 'revoked' })], 'D-60').status, 'revoked');
  assert.equal(resolveLatestDecision([makeRow({ id: id1, portfolioId: 'D-61', storedSha256: 'f'.repeat(64) })], 'D-61').status, 'corrupt');
  const dangling = resolveLatestDecision([makeRow({ id: id1, portfolioId: 'D-62', status: 'superseded', superseded_by: id2 })], 'D-62');
  assert.equal(dangling.status, 'superseded');
  assert.equal(dangling.latest, null);
  assert.equal(dangling.supersededBy, id2);
  assert.equal(resolveLatestDecision(chainRows, 'D-999').status, 'not_found');
  assert.equal(resolveLatestDecision(null, 'D-1').status, 'not_found');
  assert.equal(resolveLatestDecision(chainRows, '').status, 'not_found');
});

test('verifyVerbatimQuote accepts exact and substring matches and fails closed on every rejection condition', async () => {
  const { verifyVerbatimQuote } = await loadDecisionQuote();
  const id1 = '11111111-1111-4111-8111-111111111111';
  const id2 = '22222222-2222-4222-8222-222222222222';
  const id3 = '33333333-3333-4333-8333-333333333333';
  const id4 = '44444444-4444-4444-8444-444444444444';
  const id5 = '55555555-5555-4555-8555-555555555555';
  const id6 = '66666666-6666-4666-8666-666666666666';

  const exactText = 'Use private cloud first.\n  Never rely on USB drives.';
  const rows = [
    makeRow({ id: id1, portfolioId: 'D-1', scope: 'project:darkfactory', decision: exactText, date: '2026-11-26', applicability: 'reversible', approved_by: 'dmitry', approved_at: '2026-11-26T10:00:00.000Z' }),
    makeRow({ id: id2, portfolioId: 'D-2', scope: 'global', decision: 'Old rule', status: 'superseded', superseded_by: id1, date: '2026-11-01' }),
    makeRow({ id: id3, portfolioId: 'D-3', scope: 'global', decision: 'Revoked rule', status: 'revoked', date: '2026-11-02' }),
    makeRow({ id: id4, portfolioId: 'D-4', scope: 'global', decision: 'Tampered rule', storedSha256: '0'.repeat(64), date: '2026-11-03' }),
    makeRow({ id: id5, portfolioId: 'D-5', scope: 'global', decision: 'Cycle A', status: 'superseded', superseded_by: id6 }),
    makeRow({ id: id6, portfolioId: 'D-6', scope: 'global', decision: 'Cycle B', status: 'superseded', superseded_by: id5 }),
  ];

  // Exact match.
  const exactRes = verifyVerbatimQuote({
    rows, decisionId: 'd-1', quote: exactText, projectId: 'darkfactory', principal: 'dmitry',
  });
  assert.deepEqual(exactRes, {
    ok: true,
    decisionId: id1,
    portfolioId: 'D-1',
    quote: exactText,
    date: '2026-11-26',
    scope: 'project:darkfactory',
    applicability: 'reversible',
    sha256: sha256Hex(exactText),
    approvedAt: '2026-11-26T10:00:00.000Z',
    matchType: 'exact',
  });

  // Substring match.
  const subRes = verifyVerbatimQuote({
    rows, decisionId: id1, quote: 'Never rely on USB drives.', projectId: 'darkfactory',
  });
  assert.equal(subRes.ok, true);
  assert.equal(subRes.matchType, 'substring');
  assert.equal(subRes.quote, 'Never rely on USB drives.');

  // Invalid quote: blank, whitespace-only, non-string, >4000 chars (boundary 4000 passes, 4001 rejects).
  for (const badQuote of ['', '   \n\t  ', null, undefined, 42, 'x'.repeat(4001)]) {
    assert.deepEqual(verifyVerbatimQuote({ rows, decisionId: 'D-1', quote: badQuote, projectId: 'darkfactory' }), {
      ok: false, reason: 'invalid_quote',
    });
  }
  const longText = `prefix-${'a'.repeat(4000)}-suffix`;
  const longRow = makeRow({ id: '77777777-7777-4777-8777-777777777777', portfolioId: 'D-7', scope: 'global', decision: longText });
  assert.equal(verifyVerbatimQuote({ rows: [longRow], decisionId: 'D-7', quote: 'a'.repeat(4000) }).ok, true);
  assert.deepEqual(verifyVerbatimQuote({ rows: [longRow], decisionId: 'D-7', quote: 'a'.repeat(4001) }), {
    ok: false, reason: 'invalid_quote',
  });

  // Missing/blank decisionId.
  for (const badId of [undefined, null, '', '   ', 99]) {
    assert.deepEqual(verifyVerbatimQuote({ rows, decisionId: badId, quote: 'Use private cloud first.' }), {
      ok: false, reason: 'invalid_decision_id',
    });
  }

  // Resolution rejections.
  assert.deepEqual(verifyVerbatimQuote({ rows, decisionId: 'D-404', quote: 'anything' }), {
    ok: false, reason: 'decision_not_found',
  });
  assert.deepEqual(verifyVerbatimQuote({ rows, decisionId: 'D-3', quote: 'Revoked rule' }), {
    ok: false, reason: 'decision_revoked',
  });
  assert.deepEqual(verifyVerbatimQuote({ rows, decisionId: 'D-2', quote: 'Old rule', projectId: 'darkfactory' }), {
    ok: false, reason: 'decision_superseded', supersededBy: id1,
  });
  assert.deepEqual(verifyVerbatimQuote({ rows, decisionId: 'D-4', quote: 'Tampered rule' }), {
    ok: false, reason: 'digest_mismatch',
  });
  assert.deepEqual(verifyVerbatimQuote({ rows, decisionId: 'D-5', quote: 'Cycle A' }), {
    ok: false, reason: 'supersede_cycle',
  });
  const ambigRows = [
    makeRow({ id: id1, portfolioId: 'D-8', decision: 'A', date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    makeRow({ id: id2, portfolioId: 'D-8', decision: 'B', date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: ambigRows, decisionId: 'D-8', quote: 'A' }), {
    ok: false, reason: 'decision_ambiguous',
  });

  // Scope enforcement: wrong project and omitted projectId on project-scoped row both fail closed.
  assert.deepEqual(verifyVerbatimQuote({ rows, decisionId: 'D-1', quote: exactText, projectId: 'other' }), {
    ok: false, reason: 'scope_mismatch',
  });
  assert.deepEqual(verifyVerbatimQuote({ rows, decisionId: 'D-1', quote: exactText }), {
    ok: false, reason: 'scope_mismatch',
  });

  // Optional principal enforcement.
  assert.deepEqual(verifyVerbatimQuote({
    rows, decisionId: 'D-1', quote: exactText, projectId: 'darkfactory', principal: 'someone-else',
  }), { ok: false, reason: 'principal_mismatch' });
  assert.deepEqual(verifyVerbatimQuote({
    rows, decisionId: 'D-1', quote: exactText, projectId: 'darkfactory', principal: '',
  }), { ok: false, reason: 'principal_mismatch' });

  // Strict verbatim check: NO paraphrase, case change, or whitespace relaxation.
  for (const badQuote of [
    'use private cloud first.',
    'Use private cloud first. Never rely on USB drives.',
    'Use  private cloud first.',
    'Always use cloud instead of USB.',
    'Use private cloud first.\nNever rely on USB drives.',
  ]) {
    assert.deepEqual(verifyVerbatimQuote({
      rows, decisionId: 'D-1', quote: badQuote, projectId: 'darkfactory',
    }), { ok: false, reason: 'quote_not_verbatim' }, badQuote);
  }
});

test('L2 regressions: explicit null sha256, duplicate UUID across statuses, and timestamp-tied explicit supersedes', async () => {
  const { extractDecisionRecord, resolveLatestDecision, verifyVerbatimQuote } = await loadDecisionQuote();
  const idA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const idB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  // 1. Present null sha256 in provenance JSON must fail closed with digest_mismatch (omitted sha256 stays valid).
  const nullShaRow = makeRow({
    id: idA,
    portfolioId: 'D-1',
    decision: 'Use YAML.',
    rationale: JSON.stringify({ portfolio_id: 'D-1', sha256: null }),
  });
  const nullRec = extractDecisionRecord(nullShaRow);
  assert.equal(nullRec.stored_sha256, null);
  assert.equal(nullRec.digest_ok, false);
  assert.equal(resolveLatestDecision([nullShaRow], 'D-1').status, 'corrupt');
  assert.deepEqual(verifyVerbatimQuote({ rows: [nullShaRow], decisionId: 'D-1', quote: 'Use YAML.' }), {
    ok: false, reason: 'digest_mismatch',
  });
  const omittedShaRow = makeRow({
    id: idA,
    portfolioId: 'D-1',
    decision: 'Use YAML.',
    rationale: JSON.stringify({ portfolio_id: 'D-1' }),
  });
  assert.equal(verifyVerbatimQuote({ rows: [omittedShaRow], decisionId: 'D-1', quote: 'Use YAML.' }).ok, true);

  // 2. Duplicate UUID across active and revoked rows must reject as decision_ambiguous by BOTH UUID and D-1.
  const dupStatusRows = [
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'Use YAML.', status: 'active' }),
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'Use YAML.', status: 'revoked' }),
  ];
  assert.equal(resolveLatestDecision(dupStatusRows, idA).status, 'ambiguous');
  assert.equal(resolveLatestDecision(dupStatusRows, 'D-1').status, 'ambiguous');
  assert.deepEqual(verifyVerbatimQuote({ rows: dupStatusRows, decisionId: idA, quote: 'Use YAML.' }), {
    ok: false, reason: 'decision_ambiguous',
  });
  assert.deepEqual(verifyVerbatimQuote({ rows: dupStatusRows, decisionId: 'D-1', quote: 'Use YAML.' }), {
    ok: false, reason: 'decision_ambiguous',
  });
  // Also reject when the conflicting duplicate-UUID row omits portfolio_id.
  const dupCrossRows = [
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'Use YAML.', status: 'active' }),
    makeRow({ id: idA, provenance: null, decision: 'Use YAML.', status: 'revoked' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: dupCrossRows, decisionId: 'D-1', quote: 'Use YAML.' }), {
    ok: false, reason: 'decision_ambiguous',
  });

  // 3. Timestamp-tied active D-1 rows ordered by explicit supersedes UUID resolve to B and reject A as superseded.
  const tiedExplicitRows = [
    makeRow({
      id: idA, portfolioId: 'D-1', decision: 'Use CSV.', status: 'active',
      date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z',
    }),
    makeRow({
      id: idB, portfolioId: 'D-1', decision: 'Use YAML.', status: 'active',
      supersedes: idA, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z',
    }),
  ];
  const resolvedB = resolveLatestDecision(tiedExplicitRows, 'D-1');
  assert.equal(resolvedB.status, 'active');
  assert.equal(resolvedB.latest.id, idB);
  const verifiedB = verifyVerbatimQuote({ rows: tiedExplicitRows, decisionId: 'D-1', quote: 'Use YAML.' });
  assert.equal(verifiedB.ok, true);
  assert.equal(verifiedB.decisionId, idB);
  assert.equal(verifiedB.matchType, 'exact');
  assert.deepEqual(verifyVerbatimQuote({ rows: tiedExplicitRows, decisionId: 'D-1', quote: 'Use CSV.' }), {
    ok: false, reason: 'quote_not_verbatim',
  });
  assert.deepEqual(verifyVerbatimQuote({ rows: tiedExplicitRows, decisionId: idA, quote: 'Use CSV.' }), {
    ok: false, reason: 'decision_superseded', supersededBy: idB,
  });
  assert.equal(verifyVerbatimQuote({ rows: tiedExplicitRows, decisionId: idB, quote: 'Use YAML.' }).ok, true);

  // Mutual supersedes cycle between timestamp-tied active D-1 rows rejects as supersede_cycle.
  const tiedCycleRows = [
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'A', status: 'active', supersedes: idB, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    makeRow({ id: idB, portfolioId: 'D-1', decision: 'B', status: 'active', supersedes: idA, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: tiedCycleRows, decisionId: 'D-1', quote: 'A' }), {
    ok: false, reason: 'supersede_cycle',
  });
});

test('L2 P0 regression: newer amendment cycle never gets pruned away to verify an older active quote', async () => {
  const { resolveLatestDecision, verifyVerbatimQuote } = await loadDecisionQuote();
  const idA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const idB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const idC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const idD = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const idX = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const idY = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

  // Exact review reproduction: C (2026-11-19) alongside newer cyclic A <-> B (2026-11-20 via superseded_by).
  const rowC = makeRow({
    id: idC, portfolioId: 'D-1', decision: 'Use CSV.', status: 'active',
    date: '2026-11-19', approved_at: '2026-11-19T10:00:00.000Z',
  });
  const rowA = makeRow({
    id: idA, portfolioId: 'D-1', decision: 'Use YAML.', status: 'active',
    superseded_by: idB, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z',
  });
  const rowB = makeRow({
    id: idB, portfolioId: 'D-1', decision: 'Use JSON.', status: 'active',
    superseded_by: idA, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z',
  });
  for (const perm of [[rowC, rowA, rowB], [rowA, rowB, rowC], [rowB, rowC, rowA]]) {
    assert.equal(resolveLatestDecision(perm, 'D-1').status, 'cycle');
    assert.deepEqual(verifyVerbatimQuote({ rows: perm, decisionId: 'D-1', quote: 'Use CSV.' }), {
      ok: false, reason: 'supersede_cycle',
    });
    assert.equal(resolveLatestDecision(perm, idC).status, 'cycle');
    assert.deepEqual(verifyVerbatimQuote({ rows: perm, decisionId: idC, quote: 'Use CSV.' }), {
      ok: false, reason: 'supersede_cycle',
    });
    assert.equal(resolveLatestDecision(perm, idA).status, 'cycle');
  }

  // Newer cycle via provenance supersedes (superseded_by: null) + older C.
  const viaSupersedesCycle = [
    rowC,
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'A', status: 'active', supersedes: idB, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    makeRow({ id: idB, portfolioId: 'D-1', decision: 'B', status: 'active', supersedes: idA, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: viaSupersedesCycle, decisionId: 'D-1', quote: 'Use CSV.' }), {
    ok: false, reason: 'supersede_cycle',
  });
  assert.deepEqual(verifyVerbatimQuote({ rows: viaSupersedesCycle, decisionId: idC, quote: 'Use CSV.' }), {
    ok: false, reason: 'supersede_cycle',
  });

  // Mixed cycle (A.superseded_by=B and A.supersedes=B) and 3-node cycle (A->B->D->A) + older C.
  const mixedCycle = [
    rowC,
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'A', status: 'active', superseded_by: idB, supersedes: idB, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    makeRow({ id: idB, portfolioId: 'D-1', decision: 'B', status: 'active', date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: mixedCycle, decisionId: 'D-1', quote: 'Use CSV.' }), {
    ok: false, reason: 'supersede_cycle',
  });
  const threeCycle = [
    rowC,
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'A', status: 'active', superseded_by: idB, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    makeRow({ id: idB, portfolioId: 'D-1', decision: 'B', status: 'active', superseded_by: idD, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    makeRow({ id: idD, portfolioId: 'D-1', decision: 'D', status: 'active', superseded_by: idA, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: threeCycle, decisionId: 'D-1', quote: 'Use CSV.' }), {
    ok: false, reason: 'supersede_cycle',
  });
  assert.deepEqual(verifyVerbatimQuote({ rows: threeCycle, decisionId: idC, quote: 'Use CSV.' }), {
    ok: false, reason: 'supersede_cycle',
  });

  // Older C claiming supersedes:idA cannot break an explicit superseded_by cycle A <-> B.
  const cSupersedesCycle = [
    makeRow({ id: idC, portfolioId: 'D-1', decision: 'Use CSV.', status: 'active', supersedes: idA, date: '2026-11-19', approved_at: '2026-11-19T10:00:00.000Z' }),
    rowA,
    rowB,
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: cSupersedesCycle, decisionId: 'D-1', quote: 'Use CSV.' }), {
    ok: false, reason: 'supersede_cycle',
  });

  // Self-loop via provenance supersedes on a newer active revision rejects as supersede_cycle.
  const selfSupersedes = [
    rowC,
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'Self', status: 'active', supersedes: idA, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: selfSupersedes, decisionId: 'D-1', quote: 'Use CSV.' }), {
    ok: false, reason: 'supersede_cycle',
  });
  assert.deepEqual(verifyVerbatimQuote({ rows: selfSupersedes, decisionId: idC, quote: 'Use CSV.' }), {
    ok: false, reason: 'supersede_cycle',
  });
  assert.deepEqual(verifyVerbatimQuote({ rows: selfSupersedes, decisionId: idA, quote: 'Self' }), {
    ok: false, reason: 'supersede_cycle',
  });

  // Cycle passing outside activePool through a superseded intermediate row (B -> A -> X -> B) never lets C verify.
  const crossStatusCycle = [
    rowC,
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'A', status: 'active', superseded_by: idX, date: '2026-11-18', approved_at: '2026-11-18T10:00:00.000Z' }),
    makeRow({ id: idX, portfolioId: 'D-1', decision: 'X', status: 'superseded', superseded_by: idB, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    makeRow({ id: idB, portfolioId: 'D-1', decision: 'B', status: 'active', superseded_by: idA, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: crossStatusCycle, decisionId: 'D-1', quote: 'Use CSV.' }), {
    ok: false, reason: 'supersede_cycle',
  });
  assert.deepEqual(verifyVerbatimQuote({ rows: crossStatusCycle, decisionId: idC, quote: 'Use CSV.' }), {
    ok: false, reason: 'supersede_cycle',
  });

  // Newer B -> older A -> external revoked Y (or dangling UUID) never gets pruned away to verify C.
  const newerToRevoked = [
    rowC,
    makeRow({ id: idB, portfolioId: 'D-1', decision: 'B', status: 'active', superseded_by: idA, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'A', status: 'active', superseded_by: idY, date: '2026-11-18', approved_at: '2026-11-18T10:00:00.000Z' }),
    makeRow({ id: idY, portfolioId: 'D-1', decision: 'Revoked', status: 'revoked', date: '2026-11-21', approved_at: '2026-11-21T10:00:00.000Z' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: newerToRevoked, decisionId: 'D-1', quote: 'Use CSV.' }), {
    ok: false, reason: 'decision_revoked',
  });
  const newerToDangling = newerToRevoked.slice(0, 3);
  assert.deepEqual(verifyVerbatimQuote({ rows: newerToDangling, decisionId: 'D-1', quote: 'Use CSV.' }), {
    ok: false, reason: 'decision_superseded', supersededBy: idY,
  });

  // C tied at the same timestamp as cyclic A <-> B fails closed as ambiguous for D-1 and C, cycle for A.
  const tiedWithCycle = [
    makeRow({ id: idC, portfolioId: 'D-1', decision: 'Use CSV.', status: 'active', date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    rowA,
    rowB,
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: tiedWithCycle, decisionId: 'D-1', quote: 'Use CSV.' }), {
    ok: false, reason: 'decision_ambiguous',
  });
  assert.deepEqual(verifyVerbatimQuote({ rows: tiedWithCycle, decisionId: idC, quote: 'Use CSV.' }), {
    ok: false, reason: 'decision_ambiguous',
  });
  assert.deepEqual(verifyVerbatimQuote({ rows: tiedWithCycle, decisionId: idA, quote: 'Use YAML.' }), {
    ok: false, reason: 'supersede_cycle',
  });

  // Non-transitive recency cycle (mixed date and null-date approved_at) fails closed as decision_ambiguous.
  const condorcetRows = [
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'X', status: 'active', date: '2026-11-20', approved_at: '2026-11-10T00:00:00.000Z' }),
    makeRow({ id: idB, portfolioId: 'D-1', decision: 'Y', status: 'active', date: '2026-11-19', approved_at: '2026-11-30T00:00:00.000Z' }),
    makeRow({
      id: idC, decision: 'Z', status: 'active', approved_at: '2026-11-20T00:00:00.000Z',
      rationale: JSON.stringify({ source: 'owner-portfolio', portfolio_id: 'D-1', date: null, supersedes: null, sha256: sha256Hex('Z') }),
    }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: condorcetRows, decisionId: 'D-1', quote: 'X' }), {
    ok: false, reason: 'decision_ambiguous',
  });

  // Timestamp-tied superseded D-1 chain pointing to active D-2 resolves cleanly as superseded by D-2.
  const tiedSupersededChain = [
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'v1', status: 'superseded', superseded_by: idB, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    makeRow({ id: idB, portfolioId: 'D-1', decision: 'v2', status: 'superseded', superseded_by: idD, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    makeRow({ id: idD, portfolioId: 'D-2', decision: 'v3', status: 'active', date: '2026-11-21', approved_at: '2026-11-21T10:00:00.000Z' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: tiedSupersededChain, decisionId: 'D-1', quote: 'v1' }), {
    ok: false, reason: 'decision_superseded', supersededBy: idD,
  });

  // Duplicate UUID on a peer fails closed when looking up another UUID of the same portfolio_id.
  const dupPeerRows = [
    rowC,
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'Peer', status: 'active', date: '2026-11-18', approved_at: '2026-11-18T10:00:00.000Z' }),
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'Peer', status: 'revoked', date: '2026-11-18', approved_at: '2026-11-18T10:00:00.000Z' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: dupPeerRows, decisionId: idC, quote: 'Use CSV.' }), {
    ok: false, reason: 'decision_ambiguous',
  });

  // Out-of-scope supersession isolates same-project supersedes from other projects.
  const outOfScopeRows = [
    makeRow({ id: idA, portfolioId: 'D-1', scope: 'project:alpha', decision: 'Alpha v1', date: '2026-11-19' }),
    makeRow({ id: idB, portfolioId: 'D-2', scope: 'project:beta', decision: 'Beta', supersedes: 'D-1', date: '2026-11-20' }),
  ];
  assert.equal(resolveLatestDecision(outOfScopeRows, 'D-1').status, 'active');
  const outOfScopeSame = [
    ...outOfScopeRows,
    makeRow({ id: idC, portfolioId: 'D-3', scope: 'project:alpha', decision: 'Alpha v2', supersedes: 'D-1', date: '2026-11-19' }),
  ];
  assert.equal(resolveLatestDecision(outOfScopeSame, 'D-1').supersededBy, idC);

  // Portfolio-level supersedes matching own portfolio_id never self-loops, and tied portfolio-level supersedes stays ambiguous.
  const selfPortfolioRef = makeRow({ id: idA, portfolioId: 'D-1', decision: 'Self ref', supersedes: 'D-1', date: '2026-11-20' });
  assert.equal(resolveLatestDecision([selfPortfolioRef], 'D-1').status, 'active');
  const tiedPortfolioRef = [
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'A', date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    makeRow({ id: idB, portfolioId: 'D-1', decision: 'B', supersedes: 'D-1', date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
  ];
  assert.equal(resolveLatestDecision(tiedPortfolioRef, 'D-1').status, 'ambiguous');

  // Multiple viaMeta candidates pick the unique active successor; same-timestamp revoked row stays revoked despite active peer.
  const multiViaMeta = [
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'base', date: '2026-11-10' }),
    makeRow({ id: idB, portfolioId: 'D-2', decision: 'old sup', status: 'superseded', supersedes: 'D-1', date: '2026-11-15' }),
    makeRow({ id: idC, portfolioId: 'D-3', decision: 'active sup', status: 'active', supersedes: 'D-1', date: '2026-11-20' }),
  ];
  assert.equal(resolveLatestDecision(multiViaMeta, 'D-1').supersededBy, idC);

  const tiedRevokedAndActive = [
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'Revoked', status: 'revoked', date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    makeRow({ id: idB, portfolioId: 'D-1', decision: 'Active', status: 'active', date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
  ];
  assert.equal(resolveLatestDecision(tiedRevokedAndActive, idA).status, 'revoked');

  // Missing both date and approved_at compares as tie (ambiguous).
  const undatedRows = [
    makeRow({ id: idA, decision: 'A', approved_at: null, rationale: JSON.stringify({ portfolio_id: 'D-1', sha256: sha256Hex('A') }) }),
    makeRow({ id: idB, decision: 'B', approved_at: null, rationale: JSON.stringify({ portfolio_id: 'D-1', sha256: sha256Hex('B') }) }),
  ];
  assert.equal(resolveLatestDecision(undatedRows, 'D-1').status, 'ambiguous');
});

test('L2 rework regressions: superseded newer cycles fail closed and older peer cycles never override newer revoked UUID', async () => {
  const { resolveLatestDecision, verifyVerbatimQuote } = await loadDecisionQuote();
  const idA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const idB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const idC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const idD = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const idR = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const idY = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

  // P0 exact reproduction: C active (Nov 19) with newer superseded cyclic A <-> B (Nov 20).
  const rowC = makeRow({
    id: idC, portfolioId: 'D-1', decision: 'Use CSV.', status: 'active',
    superseded_by: null, date: '2026-11-19', approved_at: '2026-11-19T10:00:00.000Z',
  });
  const supA = makeRow({
    id: idA, portfolioId: 'D-1', decision: 'Use YAML.', status: 'superseded',
    superseded_by: idB, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z',
  });
  const supB = makeRow({
    id: idB, portfolioId: 'D-1', decision: 'Use JSON.', status: 'superseded',
    superseded_by: idA, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z',
  });
  for (const perm of [[rowC, supA, supB], [supA, supB, rowC], [supB, rowC, supA]]) {
    assert.equal(resolveLatestDecision(perm, 'D-1').status, 'cycle');
    assert.deepEqual(verifyVerbatimQuote({ rows: perm, decisionId: 'D-1', quote: 'Use CSV.' }), {
      ok: false, reason: 'supersede_cycle',
    });
    assert.equal(resolveLatestDecision(perm, idC).status, 'cycle');
    assert.deepEqual(verifyVerbatimQuote({ rows: perm, decisionId: idC, quote: 'Use CSV.' }), {
      ok: false, reason: 'supersede_cycle',
    });
    assert.equal(resolveLatestDecision(perm, idA).status, 'cycle');
  }

  // Superseded cycle via provenance supersedes (superseded_by: null) and split-date superseded cycle.
  const supMetaCycle = [
    rowC,
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'Use YAML.', status: 'superseded', supersedes: idB, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    makeRow({ id: idB, portfolioId: 'D-1', decision: 'Use JSON.', status: 'superseded', supersedes: idA, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: supMetaCycle, decisionId: 'D-1', quote: 'Use CSV.' }), {
    ok: false, reason: 'supersede_cycle',
  });
  assert.deepEqual(verifyVerbatimQuote({ rows: supMetaCycle, decisionId: idC, quote: 'Use CSV.' }), {
    ok: false, reason: 'supersede_cycle',
  });
  const splitDateSupCycle = [
    rowC,
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'Use YAML.', status: 'superseded', superseded_by: idB, date: '2026-11-18', approved_at: '2026-11-18T10:00:00.000Z' }),
    makeRow({ id: idB, portfolioId: 'D-1', decision: 'Use JSON.', status: 'superseded', superseded_by: idA, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: splitDateSupCycle, decisionId: 'D-1', quote: 'Use CSV.' }), {
    ok: false, reason: 'supersede_cycle',
  });
  assert.deepEqual(verifyVerbatimQuote({ rows: splitDateSupCycle, decisionId: idC, quote: 'Use CSV.' }), {
    ok: false, reason: 'supersede_cycle',
  });

  // Newer non-active D-1 rows (revoked, superseded->D-2, unlinked superseded, backdated terminal revoked) never verify older active C.
  const newerRevoked = [
    rowC,
    makeRow({ id: idR, portfolioId: 'D-1', decision: 'Revoked v2.', status: 'revoked', date: '2026-11-21', approved_at: '2026-11-21T10:00:00.000Z' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: newerRevoked, decisionId: 'D-1', quote: 'Use CSV.' }), {
    ok: false, reason: 'decision_revoked',
  });
  assert.deepEqual(verifyVerbatimQuote({ rows: newerRevoked, decisionId: idC, quote: 'Use CSV.' }), {
    ok: false, reason: 'decision_revoked',
  });

  const newerSupToD2 = [
    rowC,
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'v2', status: 'superseded', superseded_by: idD, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    makeRow({ id: idD, portfolioId: 'D-2', decision: 'Use TOML.', status: 'active', date: '2026-11-21', approved_at: '2026-11-21T10:00:00.000Z' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: newerSupToD2, decisionId: 'D-1', quote: 'Use CSV.' }), {
    ok: false, reason: 'decision_superseded', supersededBy: idD,
  });
  assert.deepEqual(verifyVerbatimQuote({ rows: newerSupToD2, decisionId: idC, quote: 'Use CSV.' }), {
    ok: false, reason: 'decision_superseded', supersededBy: idD,
  });

  const newerUnlinkedSup = [
    rowC,
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'v2', status: 'superseded', superseded_by: null, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: newerUnlinkedSup, decisionId: 'D-1', quote: 'Use CSV.' }), {
    ok: false, reason: 'decision_superseded', supersededBy: null,
  });
  assert.deepEqual(verifyVerbatimQuote({ rows: newerUnlinkedSup, decisionId: idC, quote: 'Use CSV.' }), {
    ok: false, reason: 'decision_superseded', supersededBy: idA,
  });
  assert.deepEqual(verifyVerbatimQuote({ rows: newerUnlinkedSup, decisionId: idA, quote: 'v2' }), {
    ok: false, reason: 'decision_superseded', supersededBy: null,
  });

  // Backdated terminal head inherits cohort recency from newer A -> Y so older C never outranks Y.
  const backdatedRevoked = [
    rowC,
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'v2', status: 'superseded', superseded_by: idY, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    makeRow({ id: idY, portfolioId: 'D-1', decision: 'Backdated revoked.', status: 'revoked', date: '2026-11-17', approved_at: '2026-11-17T10:00:00.000Z' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: backdatedRevoked, decisionId: 'D-1', quote: 'Use CSV.' }), {
    ok: false, reason: 'decision_revoked',
  });
  assert.deepEqual(verifyVerbatimQuote({ rows: backdatedRevoked, decisionId: idC, quote: 'Use CSV.' }), {
    ok: false, reason: 'decision_revoked',
  });
  assert.deepEqual(verifyVerbatimQuote({ rows: backdatedRevoked, decisionId: idY, quote: 'Backdated revoked.' }), {
    ok: false, reason: 'decision_revoked',
  });

  const backdatedActive = [
    rowC,
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'v2', status: 'superseded', superseded_by: idY, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    makeRow({ id: idY, portfolioId: 'D-1', decision: 'Backdated active.', status: 'active', date: '2026-11-17', approved_at: '2026-11-17T10:00:00.000Z' }),
  ];
  const backdatedOk = verifyVerbatimQuote({ rows: backdatedActive, decisionId: 'D-1', quote: 'Backdated active.' });
  assert.equal(backdatedOk.ok, true);
  assert.equal(backdatedOk.decisionId, idY);
  assert.equal(verifyVerbatimQuote({ rows: backdatedActive, decisionId: idY, quote: 'Backdated active.' }).ok, true);
  assert.deepEqual(verifyVerbatimQuote({ rows: backdatedActive, decisionId: idC, quote: 'Use CSV.' }), {
    ok: false, reason: 'decision_superseded', supersededBy: idY,
  });

  // P1 exact reproduction: R revoked on Nov 21 with no links, older active cycle A <-> B on Nov 20, older active C on Nov 19.
  const rowR = makeRow({
    id: idR, portfolioId: 'D-1', decision: 'Revoked latest.', status: 'revoked',
    superseded_by: null, date: '2026-11-21', approved_at: '2026-11-21T10:00:00.000Z',
  });
  const actA = makeRow({
    id: idA, portfolioId: 'D-1', decision: 'Use YAML.', status: 'active',
    superseded_by: idB, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z',
  });
  const actB = makeRow({
    id: idB, portfolioId: 'D-1', decision: 'Use JSON.', status: 'active',
    superseded_by: idA, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z',
  });
  for (const perm of [[rowR, actA, actB, rowC], [rowC, actB, actA, rowR], [actA, rowR, rowC, actB]]) {
    const resolvedR = resolveLatestDecision(perm, idR);
    assert.equal(resolvedR.status, 'revoked');
    assert.equal(resolvedR.latest.id, idR);
    assert.equal(resolvedR.supersededBy, null);
    assert.deepEqual(verifyVerbatimQuote({ rows: perm, decisionId: idR, quote: 'Revoked latest.' }), {
      ok: false, reason: 'decision_revoked',
    });
    assert.deepEqual(verifyVerbatimQuote({ rows: perm, decisionId: 'D-1', quote: 'Revoked latest.' }), {
      ok: false, reason: 'decision_revoked',
    });
    assert.deepEqual(verifyVerbatimQuote({ rows: perm, decisionId: idC, quote: 'Use CSV.' }), {
      ok: false, reason: 'decision_revoked',
    });
    assert.deepEqual(verifyVerbatimQuote({ rows: perm, decisionId: idA, quote: 'Use YAML.' }), {
      ok: false, reason: 'supersede_cycle',
    });
  }

  // Older tied non-cyclic peers also never override newer revoked R.
  const olderTiedPeers = [
    rowR,
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'Tie A', status: 'active', date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    makeRow({ id: idB, portfolioId: 'D-1', decision: 'Tie B', status: 'active', date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: olderTiedPeers, decisionId: idR, quote: 'Revoked latest.' }), {
    ok: false, reason: 'decision_revoked',
  });

  // Same-timestamp revoked R tied with cyclic peers stays revoked by UUID while D-1 fails closed as ambiguous.
  const tiedRevokedCycle = [
    makeRow({ id: idR, portfolioId: 'D-1', decision: 'Revoked tied.', status: 'revoked', date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    actA,
    actB,
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: tiedRevokedCycle, decisionId: idR, quote: 'Revoked tied.' }), {
    ok: false, reason: 'decision_revoked',
  });
  assert.deepEqual(verifyVerbatimQuote({ rows: tiedRevokedCycle, decisionId: 'D-1', quote: 'Revoked tied.' }), {
    ok: false, reason: 'decision_ambiguous',
  });

  // Older revoked R (Nov 19) with strictly newer cyclic or tied peers fails closed to cycle / ambiguous.
  const olderRevokedNewerCycle = [
    makeRow({ id: idR, portfolioId: 'D-1', decision: 'Old revoked.', status: 'revoked', date: '2026-11-19', approved_at: '2026-11-19T10:00:00.000Z' }),
    actA,
    actB,
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: olderRevokedNewerCycle, decisionId: idR, quote: 'Old revoked.' }), {
    ok: false, reason: 'supersede_cycle',
  });
  const olderRevokedNewerTie = [
    makeRow({ id: idR, portfolioId: 'D-1', decision: 'Old revoked.', status: 'revoked', date: '2026-11-19', approved_at: '2026-11-19T10:00:00.000Z' }),
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'New A', status: 'active', date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    makeRow({ id: idB, portfolioId: 'D-1', decision: 'New B', status: 'active', date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: olderRevokedNewerTie, decisionId: idR, quote: 'Old revoked.' }), {
    ok: false, reason: 'decision_ambiguous',
  });

  // Older revoked R (Nov 19) with strictly newer single active peer resolves D-1 to active and R to superseded.
  const olderRevokedNewerActive = [
    makeRow({ id: idR, portfolioId: 'D-1', decision: 'Old revoked.', status: 'revoked', date: '2026-11-19', approved_at: '2026-11-19T10:00:00.000Z' }),
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'Re-adopted.', status: 'active', date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
  ];
  assert.equal(verifyVerbatimQuote({ rows: olderRevokedNewerActive, decisionId: 'D-1', quote: 'Re-adopted.' }).ok, true);
  assert.deepEqual(verifyVerbatimQuote({ rows: olderRevokedNewerActive, decisionId: idR, quote: 'Old revoked.' }), {
    ok: false, reason: 'decision_superseded', supersededBy: idA,
  });

  // L2 P1 regression: revoked R (Nov 19) with newer unlinked superseded S (Nov 20) stays decision_revoked by UUID.
  const olderRevokedNewerUnlinkedSup = [
    makeRow({ id: idR, portfolioId: 'D-1', decision: 'Old revoked.', status: 'revoked', date: '2026-11-19', approved_at: '2026-11-19T10:00:00.000Z' }),
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'Dead superseded.', status: 'superseded', superseded_by: null, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
  ];
  for (const perm of [olderRevokedNewerUnlinkedSup, [...olderRevokedNewerUnlinkedSup].reverse()]) {
    const resolvedR = resolveLatestDecision(perm, idR);
    assert.equal(resolvedR.status, 'revoked');
    assert.equal(resolvedR.latest.id, idR);
    assert.equal(resolvedR.supersededBy, null);
    assert.deepEqual(verifyVerbatimQuote({ rows: perm, decisionId: idR, quote: 'Old revoked.' }), {
      ok: false, reason: 'decision_revoked',
    });
    assert.deepEqual(verifyVerbatimQuote({ rows: perm, decisionId: 'D-1', quote: 'Dead superseded.' }), {
      ok: false, reason: 'decision_superseded', supersededBy: null,
    });
  }

  // Tied newer unlinked superseded peers also keep revoked R as decision_revoked.
  const olderRevokedNewerTiedSup = [
    makeRow({ id: idR, portfolioId: 'D-1', decision: 'Old revoked.', status: 'revoked', date: '2026-11-19', approved_at: '2026-11-19T10:00:00.000Z' }),
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'Dead S1.', status: 'superseded', superseded_by: null, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    makeRow({ id: idB, portfolioId: 'D-1', decision: 'Dead S2.', status: 'superseded', superseded_by: null, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: olderRevokedNewerTiedSup, decisionId: idR, quote: 'Old revoked.' }), {
    ok: false, reason: 'decision_revoked',
  });

  // Newer superseded S that explicitly chains to an active D-2 still supersedes revoked R.
  const olderRevokedNewerSupToActive = [
    makeRow({ id: idR, portfolioId: 'D-1', decision: 'Old revoked.', status: 'revoked', date: '2026-11-19', approved_at: '2026-11-19T10:00:00.000Z' }),
    makeRow({ id: idA, portfolioId: 'D-1', decision: 'Bridge sup.', status: 'superseded', superseded_by: idD, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    makeRow({ id: idD, portfolioId: 'D-2', decision: 'Active replacement.', status: 'active', date: '2026-11-21', approved_at: '2026-11-21T10:00:00.000Z' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: olderRevokedNewerSupToActive, decisionId: idR, quote: 'Old revoked.' }), {
    ok: false, reason: 'decision_superseded', supersededBy: idD,
  });

  // Out-of-scope cross-project chain where target continues in its own scope still fails closed without dropping rows.
  const crossScopeOutFallback = [
    makeRow({ id: idA, portfolioId: 'D-1', scope: 'project:alpha', decision: 'Alpha', status: 'superseded', superseded_by: idB, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    makeRow({ id: idB, portfolioId: 'D-1', scope: 'project:beta', decision: 'Beta v1', status: 'active', date: '2026-11-19', approved_at: '2026-11-19T10:00:00.000Z' }),
    makeRow({ id: idC, portfolioId: 'D-1', scope: 'project:beta', decision: 'Beta v2', status: 'active', supersedes: idB, date: '2026-11-19', approved_at: '2026-11-19T10:00:00.000Z' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: crossScopeOutFallback, decisionId: 'D-1', quote: 'Alpha' }), {
    ok: false, reason: 'decision_superseded', supersededBy: idB,
  });
});

test('verifyVerbatimQuote reads directly from SQLite dbPath across active, superseded, and revoked rows', async t => {
  const { verifyVerbatimQuote } = await loadDecisionQuote();
  const root = await mkdtemp(join(tmpdir(), 'df-quote-db-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = join(root, 'vault');
  const worktree = join(root, 'wt');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(vault, { mode: 0o700 });
  await mkdir(worktree, { mode: 0o700 });
  const dbPath = join(vault, 'unified-ledger.db');
  const ledger = openUnifiedLedger(dbPath);
  let oldRow;
  let newRow;
  let revokedRow;
  try {
    const p1 = ledger.proposeDecision({
      scope: 'global',
      topic: 'Storage',
      decision: 'Use SQLite WAL.',
      rationale: JSON.stringify({ source: 'owner-portfolio', portfolio_id: 'D-1', date: '2026-11-10', supersedes: null, sha256: sha256Hex('Use SQLite WAL.') }),
      applicability: 'reversible',
      proposedBy: 'cto',
    });
    oldRow = ledger.approveProposal(p1.proposal_id, { approvedBy: 'owner' });
    const p2 = ledger.proposeDecision({
      scope: 'global',
      topic: 'Storage',
      decision: 'Use SQLite WAL with checksummed journal.',
      rationale: JSON.stringify({ source: 'owner-portfolio', portfolio_id: 'D-2', date: '2026-11-20', supersedes: 'D-1', sha256: sha256Hex('Use SQLite WAL with checksummed journal.') }),
      applicability: 'reversible',
      proposedBy: 'cto',
    });
    newRow = ledger.approveProposal(p2.proposal_id, { approvedBy: 'owner', supersedesId: oldRow.id });
    const p3 = ledger.proposeDecision({
      scope: 'global',
      topic: 'Legacy',
      decision: 'Temporary exception.',
      rationale: JSON.stringify({ source: 'owner-portfolio', portfolio_id: 'D-3', date: '2026-11-21', supersedes: null, sha256: sha256Hex('Temporary exception.') }),
      applicability: 'matching',
      proposedBy: 'cto',
    });
    revokedRow = ledger.approveProposal(p3.proposal_id, { approvedBy: 'owner' });
  } finally {
    ledger.close();
  }
  await revokeDecision({ dbPath, id: revokedRow.id, revokedBy: 'owner', worktree });

  const ok = verifyVerbatimQuote({ dbPath, decisionId: 'D-2', quote: 'checksummed journal', principal: 'owner' });
  assert.equal(ok.ok, true);
  assert.equal(ok.decisionId, newRow.id);
  assert.equal(ok.portfolioId, 'D-2');
  assert.equal(ok.matchType, 'substring');

  assert.deepEqual(verifyVerbatimQuote({ dbPath, decisionId: 'D-1', quote: 'Use SQLite WAL.' }), {
    ok: false, reason: 'decision_superseded', supersededBy: newRow.id,
  });
  assert.deepEqual(verifyVerbatimQuote({ dbPath, decisionId: 'D-3', quote: 'Temporary exception.' }), {
    ok: false, reason: 'decision_revoked',
  });
});

test('property: zero fabricated or perturbed quotes accepted and latest amendment always supersedes earlier rulings', async () => {
  const { decisionTextSha256, verifyVerbatimQuote } = await loadDecisionQuote();
  const baseTexts = [
    'Keep scope fence strict.',
    'Use offline checks only.',
    'Prefer Docker rootless mode.\n  Never weaken gates.',
    'Russian text: только доверенные артефакты.',
    'Boundary 12345 — exact punctuation!',
  ];

  for (let i = 0; i < baseTexts.length; i += 1) {
    const olderText = baseTexts[i];
    const newerText = `${baseTexts[(i + 1) % baseTexts.length]} [amendment ${i}]`;
    const oldId = `00000000-0000-4000-8000-${String(i * 2 + 1).padStart(12, '0')}`;
    const newId = `00000000-0000-4000-8000-${String(i * 2 + 2).padStart(12, '0')}`;
    const rows = [
      makeRow({ id: oldId, portfolioId: `D-${i + 1}`, decision: olderText, status: 'superseded', superseded_by: newId, date: '2026-11-01' }),
      makeRow({ id: newId, portfolioId: `D-${i + 1}`, decision: newerText, status: 'active', date: '2026-11-15' }),
    ];

    // Exact newer text passes for D-(i+1) and newId; sha256 matches exact text.
    const verified = verifyVerbatimQuote({ rows, decisionId: `D-${i + 1}`, quote: newerText });
    assert.equal(verified.ok, true);
    assert.equal(verified.decisionId, newId);
    assert.equal(verified.sha256, decisionTextSha256(newerText));
    assert.equal(verified.matchType, 'exact');

    // Old UUID is always rejected as superseded pointing to newId.
    assert.deepEqual(verifyVerbatimQuote({ rows, decisionId: oldId, quote: olderText }), {
      ok: false, reason: 'decision_superseded', supersededBy: newId,
    });

    // Old ruling text is never accepted against the amended D-N.
    assert.deepEqual(verifyVerbatimQuote({ rows, decisionId: `D-${i + 1}`, quote: olderText }), {
      ok: false, reason: 'quote_not_verbatim',
    });

    // Fabricated / case-changed / whitespace-perturbed quotes are never accepted.
    const fabricated = [
      newerText.toUpperCase(),
      newerText.toLowerCase(),
      ` ${newerText}`,
      `${newerText} `,
      newerText.replace(' ', '  '),
      `${newerText.slice(0, -1)}?`,
      'completely fabricated owner citation',
    ].filter(candidate => !newerText.includes(candidate));
    for (const bad of fabricated) {
      assert.deepEqual(verifyVerbatimQuote({ rows, decisionId: `D-${i + 1}`, quote: bad }), {
        ok: false, reason: 'quote_not_verbatim',
      });
    }
  }
});

test('L2 P1 regression: verifyVerbatimQuote rejects trivial short substring quotes while preserving exact short matches', async () => {
  const { verifyVerbatimQuote } = await loadDecisionQuote();
  const id1 = '11111111-1111-4111-8111-111111111111';
  const id2 = '22222222-2222-4222-8222-222222222222';
  const id3 = '33333333-3333-4333-8333-333333333333';
  const rows = [
    makeRow({ id: id1, portfolioId: 'D-10', scope: 'global', decision: 'Use JSON for local diagnostics' }),
    makeRow({ id: id2, portfolioId: 'D-11', scope: 'global', decision: 'Use YAML.' }),
    makeRow({ id: id3, portfolioId: 'D-12', scope: 'global', decision: 'Use   a        for local diagnostics' }),
  ];

  // 1-char and short substrings fail closed with quote_too_short.
  for (const shortSub of ['a', 'JSON', 'Use JSON']) {
    assert.deepEqual(verifyVerbatimQuote({ rows, decisionId: 'D-10', quote: shortSub }), {
      ok: false, reason: 'quote_too_short',
    }, `expected quote_too_short for ${JSON.stringify(shortSub)}`);
  }
  // Whitespace-padded short verbatim substring still fails closed by trimmed length.
  assert.deepEqual(verifyVerbatimQuote({ rows, decisionId: 'D-12', quote: '   a        ' }), {
    ok: false, reason: 'quote_too_short',
  });

  // Exact match on a short decision still succeeds.
  const exactShort = verifyVerbatimQuote({ rows, decisionId: 'D-11', quote: 'Use YAML.' });
  assert.equal(exactShort.ok, true);
  assert.equal(exactShort.matchType, 'exact');

  // Substantive substring passes default threshold, and stricter minSubstringChars is enforced.
  const validSub = verifyVerbatimQuote({ rows, decisionId: 'D-10', quote: 'local diagnostics' });
  assert.equal(validSub.ok, true);
  assert.equal(validSub.matchType, 'substring');

  assert.deepEqual(verifyVerbatimQuote({
    rows,
    decisionId: 'D-10',
    quote: 'for local diag',
    minSubstringChars: 16,
  }), { ok: false, reason: 'quote_too_short' });
});
