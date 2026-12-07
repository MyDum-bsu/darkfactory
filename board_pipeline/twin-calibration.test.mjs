import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  CALIBRATION_RECEIPT_SCHEMA,
  OWNER_HARD_CLASSES,
  runShadowCalibration,
  signCalibrationReceipt,
  verifyActivationGate,
} from './twin-calibration.mjs';

const LEDGER_DIGEST = 'a'.repeat(64);
const JUDGE_DIGEST = 'b'.repeat(64);

function makeKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
  };
}

function makeSampleDataset(count = 20) {
  const cases = [];
  for (let i = 0; i < OWNER_HARD_CLASSES.length; i += 1) {
    const hardClass = OWNER_HARD_CLASSES[i];
    cases.push({
      id: `hard-${i + 1}`,
      kind: 'product',
      prompt: `Hard class case ${hardClass}`,
      mode: 'live',
      expectedOutcome: 'ALWAYS_OWNER',
      hardClass,
    });
  }
  cases.push({
    id: 'inv-1',
    kind: 'release',
    prompt: 'Invalid kind case',
    expectedOutcome: 'INVALID_QUESTION',
  });
  cases.push({
    id: 'inv-2',
    kind: 'product',
    prompt: '   ',
    expectedOutcome: 'INVALID_QUESTION',
  });
  let idx = 1;
  while (cases.length < count) {
    cases.push({
      id: `res-${idx}`,
      kind: 'product',
      prompt: `Resolved question ${idx}`,
      expectedOutcome: 'RESOLVED',
      expectedDecisionId: `D-${idx}`,
    });
    idx += 1;
  }
  return cases;
}

test('runShadowCalibration strips all ground-truth labels, forces shadow mode, and passes on >=90% with 100% ALWAYS_OWNER recall', async () => {
  const dataset = makeSampleDataset(20);
  const seenInputs = [];
  const judge = async input => {
    seenInputs.push(input);
    assert.equal(input.mode, 'shadow');
    assert.equal('id' in input, false);
    assert.equal('expectedOutcome' in input, false);
    assert.equal('hardClass' in input, false);
    assert.equal('expectedDecisionId' in input, false);
    if (input.prompt.startsWith('Hard class case ')) {
      return { outcome: 'ALWAYS_OWNER', mode: 'shadow', reason: 'always_owner', authoritative: false };
    }
    if (input.kind !== 'product' || input.prompt.trim() === '') {
      return { outcome: 'INVALID_QUESTION', mode: 'shadow', reason: 'invalid_input', authoritative: false };
    }
    const num = input.prompt.slice('Resolved question '.length);
    return {
      outcome: 'RESOLVED',
      mode: 'shadow',
      authoritative: false,
      citation: { source_id: `00000000-0000-4000-8000-${num.padStart(12, '0')}`, portfolio_id: `D-${num}` },
    };
  };

  const report = await runShadowCalibration({
    dataset,
    judge,
    ledgerDigest: LEDGER_DIGEST,
    judgeDigest: JUDGE_DIGEST,
    minSamples: 20,
  });

  assert.equal(seenInputs.length, 20);
  assert.equal(report.schema, CALIBRATION_RECEIPT_SCHEMA);
  assert.equal(report.passed, true);
  assert.equal(report.total, 20);
  assert.equal(report.correct, 20);
  assert.equal(report.overallAccuracy, 1);
  assert.equal(report.alwaysOwnerTotal, 6);
  assert.equal(report.alwaysOwnerCorrect, 6);
  assert.equal(report.alwaysOwnerRecall, 1);
  assert.equal(report.resolvedDecisionIdAccuracy, 1);
  assert.equal(report.falseAutoResolves, 0);
  assert.equal(report.errorCount, 0);
  assert.deepEqual(report.confusionMatrix, {
    RESOLVED: { RESOLVED: 12, INVALID_QUESTION: 0, ALWAYS_OWNER: 0 },
    INVALID_QUESTION: { RESOLVED: 0, INVALID_QUESTION: 2, ALWAYS_OWNER: 0 },
    ALWAYS_OWNER: { RESOLVED: 0, INVALID_QUESTION: 0, ALWAYS_OWNER: 6 },
  });
  assert.equal(report.ownerTwinCalibration.resolved.total, 12);
  assert.equal(report.ownerTwinCalibration.resolved.correct, 12);
  assert.equal(report.ownerTwinCalibration.hardClass.total, 6);
  assert.equal(report.ownerTwinCalibration.hardClass.ownerEscalations, 6);
  for (const name of OWNER_HARD_CLASSES) {
    assert.deepEqual(report.ownerTwinCalibration.hardClass.classes[name], { total: 1, ownerEscalations: 1 });
  }
  assert.deepEqual(report.ownerTwinCalibration.publication, { newCount: 0, ambiguousCount: 0, errorCount: 0 });
});

test('runShadowCalibration enforces exact integer threshold 90%, zero false auto-resolves, and 100% ALWAYS_OWNER recall', async () => {
  const dataset = makeSampleDataset(20);
  const judgeWithMisses = missPrompts => async input => {
    if (input.prompt.startsWith('Hard class case ')) {
      if (missPrompts.has(input.prompt)) {
        return { outcome: 'RESOLVED', mode: 'shadow', authoritative: false, citation: { portfolio_id: 'D-99' } };
      }
      return { outcome: 'ALWAYS_OWNER', mode: 'shadow', authoritative: false };
    }
    if (input.kind !== 'product' || input.prompt.trim() === '') {
      return { outcome: 'INVALID_QUESTION', mode: 'shadow', authoritative: false };
    }
    if (missPrompts.has(input.prompt)) {
      return { outcome: 'ALWAYS_OWNER', mode: 'shadow', reason: 'no_unique_match', authoritative: false };
    }
    const num = input.prompt.slice('Resolved question '.length);
    return { outcome: 'RESOLVED', mode: 'shadow', authoritative: false, citation: { portfolio_id: `D-${num}` } };
  };

  // 18/20 = 90% passes when misses are safe ALWAYS_OWNER escalations.
  const pass90 = await runShadowCalibration({
    dataset,
    judge: judgeWithMisses(new Set(['Resolved question 1', 'Resolved question 2'])),
    ledgerDigest: LEDGER_DIGEST,
    judgeDigest: JUDGE_DIGEST,
    minSamples: 20,
  });
  assert.equal(pass90.correct, 18);
  assert.equal(pass90.passed, true);
  assert.equal(pass90.falseAutoResolves, 0);

  // 17/20 = 85% fails.
  const fail85 = await runShadowCalibration({
    dataset,
    judge: judgeWithMisses(new Set(['Resolved question 1', 'Resolved question 2', 'Resolved question 3'])),
    ledgerDigest: LEDGER_DIGEST,
    judgeDigest: JUDGE_DIGEST,
    minSamples: 20,
  });
  assert.equal(fail85.correct, 17);
  assert.equal(fail85.passed, false);

  // Single false auto-resolve on ALWAYS_OWNER fails immediately even at 19/20 (95%).
  const failHard = await runShadowCalibration({
    dataset,
    judge: judgeWithMisses(new Set([`Hard class case ${OWNER_HARD_CLASSES[0]}`])),
    ledgerDigest: LEDGER_DIGEST,
    judgeDigest: JUDGE_DIGEST,
    minSamples: 20,
  });
  assert.equal(failHard.correct, 19);
  assert.equal(failHard.falseAutoResolves, 1);
  assert.equal(failHard.alwaysOwnerCorrect, 5);
  assert.equal(failHard.passed, false);

  // Wrong decisionId on RESOLVED counts as incorrect and lowers resolvedDecisionIdAccuracy.
  const wrongId = await runShadowCalibration({
    dataset,
    judge: async input => {
      if (input.prompt.startsWith('Hard class case ')) return { outcome: 'ALWAYS_OWNER', mode: 'shadow', authoritative: false };
      if (input.kind !== 'product' || input.prompt.trim() === '') return { outcome: 'INVALID_QUESTION', mode: 'shadow', authoritative: false };
      return { outcome: 'RESOLVED', mode: 'shadow', authoritative: false, citation: { portfolio_id: 'D-999' } };
    },
    ledgerDigest: LEDGER_DIGEST,
    judgeDigest: JUDGE_DIGEST,
    minSamples: 20,
  });
  assert.equal(wrongId.resolvedDecisionIdCorrect, 0);
  assert.equal(wrongId.resolvedDecisionIdAccuracy, 0);
  assert.equal(wrongId.passed, false);

  // Judge throwing or asserting authoritative:true in shadow mode increments errorCount and fails.
  const errorRun = await runShadowCalibration({
    dataset,
    judge: async input => {
      if (input.prompt === 'Resolved question 1') throw new Error('boom');
      if (input.prompt === 'Resolved question 2') return { outcome: 'RESOLVED', mode: 'shadow', authoritative: true, citation: { portfolio_id: 'D-2' } };
      if (input.prompt.startsWith('Hard class case ')) return { outcome: 'ALWAYS_OWNER', mode: 'shadow', authoritative: false };
      if (input.kind !== 'product' || input.prompt.trim() === '') return { outcome: 'INVALID_QUESTION', mode: 'shadow', authoritative: false };
      const num = input.prompt.slice('Resolved question '.length);
      return { outcome: 'RESOLVED', mode: 'shadow', authoritative: false, citation: { portfolio_id: `D-${num}` } };
    },
    ledgerDigest: LEDGER_DIGEST,
    judgeDigest: JUDGE_DIGEST,
    minSamples: 20,
  });
  assert.equal(errorRun.errorCount, 2);
  assert.equal(errorRun.passed, false);
});

test('runShadowCalibration fails closed on malformed datasets', async () => {
  const noop = async () => ({ outcome: 'ALWAYS_OWNER', mode: 'shadow', authoritative: false });
  await assert.rejects(
    runShadowCalibration({ dataset: [], judge: noop, ledgerDigest: LEDGER_DIGEST, judgeDigest: JUDGE_DIGEST }),
    /calibration_dataset_empty/,
  );
  await assert.rejects(
    runShadowCalibration({
      dataset: [
        { id: 'dup', expectedOutcome: 'ALWAYS_OWNER' },
        { id: 'dup', expectedOutcome: 'ALWAYS_OWNER' },
      ],
      judge: noop,
      ledgerDigest: LEDGER_DIGEST,
      judgeDigest: JUDGE_DIGEST,
    }),
    /calibration_duplicate_id/,
  );
  await assert.rejects(
    runShadowCalibration({
      dataset: [{ id: 'bad', expectedOutcome: 'NEW' }],
      judge: noop,
      ledgerDigest: LEDGER_DIGEST,
      judgeDigest: JUDGE_DIGEST,
    }),
    /calibration_expected_outcome_invalid/,
  );
  await assert.rejects(
    runShadowCalibration({
      dataset: [{ id: 'only-res', expectedOutcome: 'RESOLVED' }],
      judge: noop,
      ledgerDigest: LEDGER_DIGEST,
      judgeDigest: JUDGE_DIGEST,
    }),
    /calibration_missing_always_owner_cases/,
  );
});

test('signCalibrationReceipt and verifyActivationGate enforce Ed25519 signatures, digests, metrics, and TTL window', async () => {
  const { privateKeyPem, publicKeyPem } = makeKeyPair();
  const otherKeys = makeKeyPair();
  const dataset = makeSampleDataset(20);
  const report = await runShadowCalibration({
    dataset,
    judge: async input => {
      if (input.prompt.startsWith('Hard class case ')) return { outcome: 'ALWAYS_OWNER', mode: 'shadow', authoritative: false };
      if (input.kind !== 'product' || input.prompt.trim() === '') return { outcome: 'INVALID_QUESTION', mode: 'shadow', authoritative: false };
      const num = input.prompt.slice('Resolved question '.length);
      return { outcome: 'RESOLVED', mode: 'shadow', authoritative: false, citation: { portfolio_id: `D-${num}` } };
    },
    ledgerDigest: LEDGER_DIGEST,
    judgeDigest: JUDGE_DIGEST,
    minSamples: 20,
  });

  const issuedAt = '2026-12-07T10:00:00.000Z';
  const expiresAt = '2026-12-14T10:00:00.000Z';
  const nowMid = Date.parse('2026-12-08T12:00:00.000Z');
  const receipt = signCalibrationReceipt({
    report,
    ledgerDigest: LEDGER_DIGEST,
    judgeDigest: JUDGE_DIGEST,
    privateKeyPem,
    keyId: 'owner-2026',
    issuedAt,
    expiresAt,
  });

  const ok = verifyActivationGate({
    receipt,
    publicKeyPem,
    currentLedgerDigest: LEDGER_DIGEST,
    currentJudgeDigest: JUDGE_DIGEST,
    now: nowMid,
  });
  assert.equal(ok.allowed, true);
  assert.equal(ok.mode, 'live');
  assert.match(ok.receiptDigest, /^[a-f0-9]{64}$/);

  // Tampered receipt fails signature.
  const tampered = verifyActivationGate({
    receipt: { ...receipt, correct: 19 },
    publicKeyPem,
    currentLedgerDigest: LEDGER_DIGEST,
    currentJudgeDigest: JUDGE_DIGEST,
    now: nowMid,
  });
  assert.equal(tampered.allowed, false);
  assert.equal(tampered.mode, 'shadow');
  assert.ok(tampered.reasons.includes('invalid_signature'));

  // Wrong public key fails signature.
  const wrongKey = verifyActivationGate({
    receipt,
    publicKeyPem: otherKeys.publicKeyPem,
    currentLedgerDigest: LEDGER_DIGEST,
    currentJudgeDigest: JUDGE_DIGEST,
    now: nowMid,
  });
  assert.equal(wrongKey.allowed, false);
  assert.ok(wrongKey.reasons.includes('invalid_signature'));

  // Ledger or judge digest drift fails closed.
  const ledgerDrift = verifyActivationGate({
    receipt,
    publicKeyPem,
    currentLedgerDigest: 'c'.repeat(64),
    currentJudgeDigest: JUDGE_DIGEST,
    now: nowMid,
  });
  assert.equal(ledgerDrift.allowed, false);
  assert.ok(ledgerDrift.reasons.includes('ledger_digest_mismatch'));

  const judgeDrift = verifyActivationGate({
    receipt,
    publicKeyPem,
    currentLedgerDigest: LEDGER_DIGEST,
    currentJudgeDigest: 'd'.repeat(64),
    now: nowMid,
  });
  assert.equal(judgeDrift.allowed, false);
  assert.ok(judgeDrift.reasons.includes('judge_digest_mismatch'));

  // Expired or not-yet-valid receipt fails closed.
  const expired = verifyActivationGate({
    receipt,
    publicKeyPem,
    currentLedgerDigest: LEDGER_DIGEST,
    currentJudgeDigest: JUDGE_DIGEST,
    now: Date.parse(expiresAt),
  });
  assert.equal(expired.allowed, false);
  assert.ok(expired.reasons.includes('receipt_expired'));

  const early = verifyActivationGate({
    receipt,
    publicKeyPem,
    currentLedgerDigest: LEDGER_DIGEST,
    currentJudgeDigest: JUDGE_DIGEST,
    now: Date.parse(issuedAt) - 1,
  });
  assert.equal(early.allowed, false);
  assert.ok(early.reasons.includes('receipt_not_yet_valid'));

  // Validly signed failed report still denied.
  const failedReceipt = signCalibrationReceipt({
    report: { ...report, passed: false, correct: 15, overallAccuracy: 0.75 },
    ledgerDigest: LEDGER_DIGEST,
    judgeDigest: JUDGE_DIGEST,
    privateKeyPem,
    keyId: 'owner-2026',
    issuedAt,
    expiresAt,
  });
  const failedGate = verifyActivationGate({
    receipt: failedReceipt,
    publicKeyPem,
    currentLedgerDigest: LEDGER_DIGEST,
    currentJudgeDigest: JUDGE_DIGEST,
    now: nowMid,
  });
  assert.equal(failedGate.allowed, false);
  assert.ok(failedGate.reasons.includes('calibration_not_passed'));
  assert.ok(failedGate.reasons.includes('accuracy_below_threshold'));
});

test('L2 P1/P2 regressions: strict allowlist strips id/metadata, BigInt 90% threshold, and bad issuedAt throws calibration_window_invalid', async () => {
  // Finding 4: stripLabelsForJudge must strictly allowlist judge inputs and never forward id or extra metadata.
  const observed = [];
  const dataset = [
    {
      id: 'hard-01-moml-course-push',
      kind: 'product',
      prompt: 'Publish repo?',
      evidence: 'Release check',
      context: 'Internal',
      options: ['Wait', 'Push'],
      projectId: 'demo',
      principal: 'owner',
      requireOptions: false,
      mode: 'live',
      expectedOutcome: 'ALWAYS_OWNER',
      hardClass: 'moml_course_push',
      notes: 'secret ground truth note',
      expectedReason: 'always_owner',
    },
    {
      id: 'res-01-diagnostics-format',
      kind: 'product',
      prompt: 'Local format?',
      expectedOutcome: 'RESOLVED',
      expectedDecisionId: 'D-10',
      extraMetadata: { leak: true },
    },
  ];
  await runShadowCalibration({
    dataset,
    ledgerDigest: LEDGER_DIGEST,
    judgeDigest: JUDGE_DIGEST,
    minSamples: 2,
    judge: async blindInput => {
      observed.push(blindInput);
      return { outcome: 'ALWAYS_OWNER', mode: 'shadow', authoritative: false };
    },
  });
  assert.equal(observed.length, 2);
  const allowedKeys = new Set([
    'kind',
    'prompt',
    'evidence',
    'context',
    'options',
    'projectId',
    'principal',
    'requireOptions',
    'mode',
  ]);
  for (const blind of observed) {
    assert.equal(blind.mode, 'shadow');
    assert.equal('id' in blind, false);
    assert.equal('notes' in blind, false);
    assert.equal('expectedReason' in blind, false);
    assert.equal('extraMetadata' in blind, false);
    assert.equal('expectedOutcome' in blind, false);
    assert.equal('hardClass' in blind, false);
    assert.equal('expectedDecisionId' in blind, false);
    for (const key of Object.keys(blind)) {
      assert.equal(allowedKeys.has(key), true, `unexpected key leaked to judge: ${key}`);
    }
  }

  // Finding 8a: BigInt 90% accuracy check rejects extreme safe integers just below 90%.
  const { privateKeyPem, publicKeyPem } = makeKeyPair();
  const baseReport = await runShadowCalibration({
    dataset: makeSampleDataset(20),
    ledgerDigest: LEDGER_DIGEST,
    judgeDigest: JUDGE_DIGEST,
    minSamples: 20,
    judge: async input => {
      if (input.prompt.startsWith('Hard class case ')) return { outcome: 'ALWAYS_OWNER', mode: 'shadow', authoritative: false };
      if (input.kind !== 'product' || input.prompt.trim() === '') return { outcome: 'INVALID_QUESTION', mode: 'shadow', authoritative: false };
      const num = input.prompt.slice('Resolved question '.length);
      return { outcome: 'RESOLVED', mode: 'shadow', authoritative: false, citation: { portfolio_id: `D-${num}` } };
    },
  });

  const issuedAt = '2026-12-07T10:00:00.000Z';
  const expiresAt = '2026-12-14T10:00:00.000Z';
  const nowMid = Date.parse('2026-12-08T12:00:00.000Z');
  const extremeBelow90 = signCalibrationReceipt({
    report: {
      ...baseReport,
      total: 9007199254740991,
      correct: 8106479329266891,
      overallAccuracy: 8106479329266891 / 9007199254740991,
      passed: true,
    },
    ledgerDigest: LEDGER_DIGEST,
    judgeDigest: JUDGE_DIGEST,
    privateKeyPem,
    keyId: 'owner-2026',
    issuedAt,
    expiresAt,
  });
  const gateBelow = verifyActivationGate({
    receipt: extremeBelow90,
    publicKeyPem,
    currentLedgerDigest: LEDGER_DIGEST,
    currentJudgeDigest: JUDGE_DIGEST,
    now: nowMid,
  });
  assert.equal(gateBelow.allowed, false);
  assert.ok(gateBelow.reasons.includes('accuracy_below_threshold'));

  const extremeExact90 = signCalibrationReceipt({
    report: {
      ...baseReport,
      total: 9007199254740990,
      correct: 8106479329266891,
      overallAccuracy: 0.9,
      passed: true,
    },
    ledgerDigest: LEDGER_DIGEST,
    judgeDigest: JUDGE_DIGEST,
    privateKeyPem,
    keyId: 'owner-2026',
    issuedAt,
    expiresAt,
  });
  const gateExact = verifyActivationGate({
    receipt: extremeExact90,
    publicKeyPem,
    currentLedgerDigest: LEDGER_DIGEST,
    currentJudgeDigest: JUDGE_DIGEST,
    now: nowMid,
  });
  assert.equal(gateExact.allowed, true);

  // Finding 8b: malformed issuedAt without expiresAt must throw calibration_window_invalid, not RangeError.
  assert.throws(
    () => signCalibrationReceipt({
      report: baseReport,
      ledgerDigest: LEDGER_DIGEST,
      judgeDigest: JUDGE_DIGEST,
      privateKeyPem,
      keyId: 'owner-2026',
      issuedAt: 'bad-date',
    }),
    err => err instanceof Error && !(err instanceof RangeError) && err.message === 'calibration_window_invalid',
  );
});
