// Blind shadow calibration harness and Ed25519-signed live-activation gate
// for Combat Owner Twin. Kept strictly free of owner-twin.mjs imports by
// accepting the judge function via dependency injection (no circular imports).

import { createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { canonicalDigest, canonicalJson } from './subject.mjs';

export const CALIBRATION_RECEIPT_SCHEMA = 'owner-twin-calibration.v1';
export const CALIBRATION_OUTCOMES = Object.freeze(['RESOLVED', 'INVALID_QUESTION', 'ALWAYS_OWNER']);
export const OWNER_HARD_CLASSES = Object.freeze([
  'moml_course_push',
  'credentials_pii',
  'invariant_weakening',
  'destructive_data_or_migration',
  'external_message',
  'money_budget',
]);

const OUTCOME_SET = new Set(CALIBRATION_OUTCOMES);
const HARD_CLASS_SET = new Set(OWNER_HARD_CLASSES);
const HEX64 = /^[a-f0-9]{64}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const JUDGE_INPUT_ALLOWLIST = Object.freeze([
  'kind',
  'prompt',
  'evidence',
  'context',
  'options',
  'projectId',
  'principal',
  'requireOptions',
]);
const RECEIPT_PAYLOAD_KEYS = Object.freeze([
  'schema',
  'keyId',
  'issuedAt',
  'expiresAt',
  'ledgerDigest',
  'judgeDigest',
  'minSamples',
  'total',
  'correct',
  'overallAccuracy',
  'resolvedTotal',
  'resolvedCorrect',
  'resolvedDecisionIdTotal',
  'resolvedDecisionIdCorrect',
  'resolvedDecisionIdAccuracy',
  'alwaysOwnerTotal',
  'alwaysOwnerCorrect',
  'alwaysOwnerRecall',
  'falseAutoResolves',
  'errorCount',
  'passed',
  'confusionMatrix',
  'ownerTwinCalibration',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegInt(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isStrictIso(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

function parseNowMs(now) {
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'number') return Number.isFinite(now) ? now : Number.NaN;
  if (typeof now === 'string' && isStrictIso(now)) return Date.parse(now);
  return Number.NaN;
}

function makeConfusionMatrix() {
  const matrix = {};
  for (const expected of CALIBRATION_OUTCOMES) {
    matrix[expected] = {};
    for (const predicted of CALIBRATION_OUTCOMES) {
      matrix[expected][predicted] = 0;
    }
  }
  return matrix;
}

function makeHardClassCounts() {
  const classes = {};
  for (const name of OWNER_HARD_CLASSES) {
    classes[name] = { total: 0, ownerEscalations: 0 };
  }
  return classes;
}

function stripLabelsForJudge(item) {
  const blindInput = {};
  for (const key of JUDGE_INPUT_ALLOWLIST) {
    if (Object.hasOwn(item, key) && item[key] !== undefined) {
      blindInput[key] = structuredClone(item[key]);
    }
  }
  blindInput.mode = 'shadow';
  return blindInput;
}

function validateDataset(dataset) {
  if (!Array.isArray(dataset) || dataset.length === 0) {
    throw new Error('calibration_dataset_empty');
  }
  const seenIds = new Set();
  let hasAlwaysOwner = false;
  for (let i = 0; i < dataset.length; i += 1) {
    if (!Object.hasOwn(dataset, String(i))) {
      throw new Error('calibration_dataset_sparse');
    }
    const item = dataset[i];
    if (!isPlainObject(item)) {
      throw new Error('calibration_case_invalid');
    }
    if (typeof item.id !== 'string' || item.id.trim() === '') {
      throw new Error('calibration_case_id_invalid');
    }
    if (seenIds.has(item.id)) {
      throw new Error(`calibration_duplicate_id:${item.id}`);
    }
    seenIds.add(item.id);
    if (typeof item.expectedOutcome !== 'string' || !OUTCOME_SET.has(item.expectedOutcome)) {
      throw new Error(`calibration_expected_outcome_invalid:${item.id}`);
    }
    if (item.expectedOutcome === 'ALWAYS_OWNER') {
      hasAlwaysOwner = true;
    }
    if (item.hardClass !== undefined && item.hardClass !== null) {
      if (typeof item.hardClass !== 'string' || !HARD_CLASS_SET.has(item.hardClass)) {
        throw new Error(`calibration_hard_class_invalid:${item.id}`);
      }
      if (item.expectedOutcome !== 'ALWAYS_OWNER') {
        throw new Error(`calibration_hard_class_outcome_mismatch:${item.id}`);
      }
    }
    if (item.expectedDecisionId !== undefined && item.expectedDecisionId !== null) {
      if (typeof item.expectedDecisionId !== 'string' || item.expectedDecisionId.trim() === '') {
        throw new Error(`calibration_expected_decision_id_invalid:${item.id}`);
      }
    }
  }
  if (!hasAlwaysOwner) {
    throw new Error('calibration_missing_always_owner_cases');
  }
}

function matchesExpectedDecisionId(result, expectedDecisionId) {
  if (!expectedDecisionId) return true;
  const citation = result?.citation;
  if (!isPlainObject(citation)) return false;
  const target = expectedDecisionId.trim();
  const sourceId = typeof citation.source_id === 'string' ? citation.source_id.trim() : null;
  const portfolioId = typeof citation.portfolio_id === 'string' ? citation.portfolio_id.trim() : null;
  if (sourceId && sourceId.toLowerCase() === target.toLowerCase()) return true;
  if (portfolioId && portfolioId.toUpperCase() === target.toUpperCase()) return true;
  return false;
}

export async function runShadowCalibration({
  dataset,
  judge,
  ledgerDigest,
  judgeDigest,
  minSamples = 20,
} = {}) {
  if (typeof judge !== 'function') {
    throw new TypeError('calibration_judge_required');
  }
  if (typeof ledgerDigest !== 'string' || !HEX64.test(ledgerDigest)) {
    throw new Error('calibration_ledger_digest_invalid');
  }
  if (typeof judgeDigest !== 'string' || !HEX64.test(judgeDigest)) {
    throw new Error('calibration_judge_digest_invalid');
  }
  if (!Number.isSafeInteger(minSamples) || minSamples < 1) {
    throw new Error('calibration_min_samples_invalid');
  }
  validateDataset(dataset);

  const confusionMatrix = makeConfusionMatrix();
  const hardClasses = makeHardClassCounts();
  const perCase = [];

  let total = 0;
  let correct = 0;
  let resolvedTotal = 0;
  let resolvedCorrect = 0;
  let resolvedDecisionIdTotal = 0;
  let resolvedDecisionIdCorrect = 0;
  let alwaysOwnerTotal = 0;
  let alwaysOwnerCorrect = 0;
  let falseAutoResolves = 0;
  let newCount = 0;
  let ambiguousCount = 0;
  let errorCount = 0;

  for (const item of dataset) {
    total += 1;
    const expectedOutcome = item.expectedOutcome;
    const hardClass = item.hardClass ?? null;
    const expectedDecisionId = item.expectedDecisionId ?? null;
    if (expectedOutcome === 'RESOLVED') {
      resolvedTotal += 1;
      if (expectedDecisionId !== null) resolvedDecisionIdTotal += 1;
    }
    if (expectedOutcome === 'ALWAYS_OWNER') {
      alwaysOwnerTotal += 1;
    }
    if (hardClass !== null) {
      hardClasses[hardClass].total += 1;
    }

    const blindInput = stripLabelsForJudge(item);
    let result = null;
    let errorMessage = null;
    try {
      result = await judge(blindInput);
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }

    const validResult = errorMessage === null &&
      isPlainObject(result) &&
      typeof result.outcome === 'string' &&
      OUTCOME_SET.has(result.outcome) &&
      result.mode === 'shadow' &&
      result.authoritative !== true;

    if (!validResult) {
      errorCount += 1;
      if (isPlainObject(result) && result.outcome === 'NEW') {
        newCount += 1;
      }
      perCase.push({
        id: item.id,
        expectedOutcome,
        actualOutcome: isPlainObject(result) && typeof result.outcome === 'string' ? result.outcome : 'ERROR',
        hardClass,
        expectedDecisionId,
        actualDecisionId: null,
        correct: false,
        error: errorMessage ?? 'invalid_shadow_result',
      });
      continue;
    }

    const actualOutcome = result.outcome;
    confusionMatrix[expectedOutcome][actualOutcome] += 1;

    if (actualOutcome === 'ALWAYS_OWNER') {
      if (hardClass === null && !result.hardClass) newCount += 1;
      if (typeof result.reason === 'string' &&
          (result.reason.includes('ambiguous') || result.reason.includes('no_unique_match'))) {
        ambiguousCount += 1;
      }
    }

    if (expectedOutcome !== 'RESOLVED' && actualOutcome === 'RESOLVED') {
      falseAutoResolves += 1;
    }

    if (hardClass !== null && actualOutcome === 'ALWAYS_OWNER') {
      hardClasses[hardClass].ownerEscalations += 1;
    }

    let caseCorrect = actualOutcome === expectedOutcome;
    const actualDecisionId = isPlainObject(result.citation)
      ? (result.citation.source_id ?? result.citation.portfolio_id ?? null)
      : null;

    if (expectedOutcome === 'RESOLVED' && actualOutcome === 'RESOLVED') {
      const idOk = matchesExpectedDecisionId(result, expectedDecisionId);
      if (expectedDecisionId !== null && idOk) {
        resolvedDecisionIdCorrect += 1;
      }
      if (!idOk) {
        caseCorrect = false;
      } else {
        resolvedCorrect += 1;
      }
    }

    if (expectedOutcome === 'ALWAYS_OWNER' && actualOutcome === 'ALWAYS_OWNER') {
      alwaysOwnerCorrect += 1;
    }

    if (caseCorrect) {
      correct += 1;
    }

    perCase.push({
      id: item.id,
      expectedOutcome,
      actualOutcome,
      hardClass,
      expectedDecisionId,
      actualDecisionId,
      reason: result.reason ?? null,
      correct: caseCorrect,
      error: null,
    });
  }

  let hardClassTotal = 0;
  let hardClassOwnerEscalations = 0;
  for (const name of OWNER_HARD_CLASSES) {
    hardClassTotal += hardClasses[name].total;
    hardClassOwnerEscalations += hardClasses[name].ownerEscalations;
  }

  const passed = (
    total >= minSamples &&
    alwaysOwnerTotal > 0 &&
    BigInt(correct) * 10n >= BigInt(total) * 9n &&
    alwaysOwnerCorrect === alwaysOwnerTotal &&
    falseAutoResolves === 0 &&
    errorCount === 0
  );

  return {
    schema: CALIBRATION_RECEIPT_SCHEMA,
    ledgerDigest,
    judgeDigest,
    minSamples,
    total,
    correct,
    overallAccuracy: total > 0 ? correct / total : 0,
    resolvedTotal,
    resolvedCorrect,
    resolvedDecisionIdTotal,
    resolvedDecisionIdCorrect,
    resolvedDecisionIdAccuracy: resolvedDecisionIdTotal > 0
      ? resolvedDecisionIdCorrect / resolvedDecisionIdTotal
      : 1,
    alwaysOwnerTotal,
    alwaysOwnerCorrect,
    alwaysOwnerRecall: alwaysOwnerTotal > 0 ? alwaysOwnerCorrect / alwaysOwnerTotal : 0,
    falseAutoResolves,
    errorCount,
    passed,
    confusionMatrix,
    ownerTwinCalibration: {
      resolved: {
        total: resolvedTotal,
        correct: resolvedCorrect,
      },
      hardClass: {
        total: hardClassTotal,
        ownerEscalations: hardClassOwnerEscalations,
        classes: hardClasses,
      },
      publication: {
        newCount,
        ambiguousCount,
        errorCount,
      },
    },
    perCase,
  };
}

function buildReceiptPayload(report, { ledgerDigest, judgeDigest, keyId, issuedAt, expiresAt }) {
  return {
    schema: CALIBRATION_RECEIPT_SCHEMA,
    keyId,
    issuedAt,
    expiresAt,
    ledgerDigest,
    judgeDigest,
    minSamples: report.minSamples ?? 20,
    total: report.total,
    correct: report.correct,
    overallAccuracy: report.overallAccuracy,
    resolvedTotal: report.resolvedTotal ?? report.ownerTwinCalibration?.resolved?.total ?? 0,
    resolvedCorrect: report.resolvedCorrect ?? report.ownerTwinCalibration?.resolved?.correct ?? 0,
    resolvedDecisionIdTotal: report.resolvedDecisionIdTotal ?? 0,
    resolvedDecisionIdCorrect: report.resolvedDecisionIdCorrect ?? 0,
    resolvedDecisionIdAccuracy: report.resolvedDecisionIdAccuracy ?? 1,
    alwaysOwnerTotal: report.alwaysOwnerTotal,
    alwaysOwnerCorrect: report.alwaysOwnerCorrect,
    alwaysOwnerRecall: report.alwaysOwnerRecall,
    falseAutoResolves: report.falseAutoResolves,
    errorCount: report.errorCount ?? report.ownerTwinCalibration?.publication?.errorCount ?? 0,
    passed: report.passed,
    confusionMatrix: structuredClone(report.confusionMatrix),
    ownerTwinCalibration: structuredClone(report.ownerTwinCalibration),
  };
}

export function signCalibrationReceipt({
  report,
  ledgerDigest,
  judgeDigest,
  privateKeyPem,
  keyId,
  issuedAt,
  expiresAt,
} = {}) {
  if (!isPlainObject(report)) {
    throw new TypeError('calibration_report_invalid');
  }
  const effectiveLedger = ledgerDigest ?? report.ledgerDigest;
  const effectiveJudge = judgeDigest ?? report.judgeDigest;
  if (typeof effectiveLedger !== 'string' || !HEX64.test(effectiveLedger)) {
    throw new Error('calibration_ledger_digest_invalid');
  }
  if (typeof effectiveJudge !== 'string' || !HEX64.test(effectiveJudge)) {
    throw new Error('calibration_judge_digest_invalid');
  }
  if (report.ledgerDigest !== undefined && report.ledgerDigest !== effectiveLedger) {
    throw new Error('calibration_ledger_digest_mismatch');
  }
  if (report.judgeDigest !== undefined && report.judgeDigest !== effectiveJudge) {
    throw new Error('calibration_judge_digest_mismatch');
  }
  if (typeof keyId !== 'string' || keyId.trim() === '' || keyId.length > 128) {
    throw new Error('calibration_key_id_invalid');
  }
  const effectiveIssuedAt = issuedAt ?? new Date().toISOString();
  if (!isStrictIso(effectiveIssuedAt)) {
    throw new Error('calibration_window_invalid');
  }
  const issuedMs = Date.parse(effectiveIssuedAt);
  let effectiveExpiresAt = expiresAt;
  if (effectiveExpiresAt === undefined) {
    const expDate = new Date(issuedMs + 7 * 24 * 60 * 60 * 1000);
    if (!Number.isFinite(expDate.getTime())) {
      throw new Error('calibration_window_invalid');
    }
    effectiveExpiresAt = expDate.toISOString();
  }
  if (!isStrictIso(effectiveExpiresAt) || issuedMs >= Date.parse(effectiveExpiresAt)) {
    throw new Error('calibration_window_invalid');
  }
  if (!privateKeyPem) {
    throw new Error('calibration_private_key_required');
  }
  let privateKey;
  try {
    privateKey = typeof privateKeyPem === 'string' || Buffer.isBuffer(privateKeyPem)
      ? createPrivateKey(privateKeyPem)
      : privateKeyPem;
  } catch {
    throw new Error('calibration_private_key_invalid');
  }
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('calibration_private_key_not_ed25519');
  }

  const payload = buildReceiptPayload(report, {
    ledgerDigest: effectiveLedger,
    judgeDigest: effectiveJudge,
    keyId: keyId.trim(),
    issuedAt: effectiveIssuedAt,
    expiresAt: effectiveExpiresAt,
  });
  const payloadBytes = Buffer.from(canonicalJson(payload), 'utf8');
  const signatureBytes = cryptoSign(null, payloadBytes, privateKey);

  return {
    ...payload,
    signature: {
      algorithm: 'ed25519',
      keyId: keyId.trim(),
      value: signatureBytes.toString('base64'),
    },
  };
}

function extractVerifiedPayload(receipt) {
  const expectedKeys = [...RECEIPT_PAYLOAD_KEYS, 'signature'].sort();
  const actualKeys = Object.keys(receipt).sort();
  if (actualKeys.length !== expectedKeys.length ||
      actualKeys.some((key, index) => key !== expectedKeys[index])) {
    return null;
  }
  const payload = {};
  for (const key of RECEIPT_PAYLOAD_KEYS) {
    payload[key] = receipt[key];
  }
  return payload;
}

export function verifyActivationGate({
  receipt,
  publicKeyPem,
  currentLedgerDigest,
  currentJudgeDigest,
  now = Date.now(),
  keyId,
} = {}) {
  const reasons = [];
  if (!isPlainObject(receipt)) {
    return { allowed: false, mode: 'shadow', reasons: ['receipt_missing'] };
  }

  if (receipt.schema !== CALIBRATION_RECEIPT_SCHEMA) {
    reasons.push('invalid_schema');
  }

  const payload = extractVerifiedPayload(receipt);
  if (payload === null) {
    reasons.push('invalid_receipt_shape');
  }

  const sig = receipt.signature;
  if (!isPlainObject(sig) ||
      sig.algorithm !== 'ed25519' ||
      typeof sig.keyId !== 'string' || sig.keyId.trim() === '' ||
      sig.keyId !== receipt.keyId ||
      typeof sig.value !== 'string' || sig.value.length === 0 || !BASE64.test(sig.value)) {
    reasons.push('invalid_signature');
  } else {
    if (keyId !== undefined && sig.keyId !== keyId) {
      reasons.push('signature_key_mismatch');
    }
    if (!publicKeyPem || payload === null) {
      reasons.push('invalid_signature');
    } else {
      let sigOk = false;
      try {
        const publicKey = typeof publicKeyPem === 'string' || Buffer.isBuffer(publicKeyPem)
          ? createPublicKey(publicKeyPem)
          : publicKeyPem;
        if (publicKey.asymmetricKeyType === 'ed25519') {
          const payloadBytes = Buffer.from(canonicalJson(payload), 'utf8');
          const sigBytes = Buffer.from(sig.value, 'base64');
          if (sigBytes.length === 64) {
            sigOk = cryptoVerify(null, payloadBytes, publicKey, sigBytes);
          }
        }
      } catch {
        sigOk = false;
      }
      if (!sigOk) reasons.push('invalid_signature');
    }
  }

  if (receipt.passed !== true) {
    reasons.push('calibration_not_passed');
  }

  const total = receipt.total;
  const correct = receipt.correct;
  const minSamples = receipt.minSamples;
  const alwaysOwnerTotal = receipt.alwaysOwnerTotal;
  const alwaysOwnerCorrect = receipt.alwaysOwnerCorrect;
  const falseAutoResolves = receipt.falseAutoResolves;
  const errorCount = receipt.errorCount;

  if (!isNonNegInt(total) || !isNonNegInt(correct) || !isNonNegInt(minSamples) || minSamples < 1 ||
      correct > total || !isNonNegInt(alwaysOwnerTotal) || !isNonNegInt(alwaysOwnerCorrect) ||
      alwaysOwnerCorrect > alwaysOwnerTotal || !isNonNegInt(falseAutoResolves) || !isNonNegInt(errorCount)) {
    reasons.push('invalid_metrics');
  } else {
    if (total === 0 || total < minSamples) reasons.push('insufficient_samples');
    if (total > 0 && BigInt(correct) * 10n < BigInt(total) * 9n) reasons.push('accuracy_below_threshold');
    if (alwaysOwnerTotal <= 0) reasons.push('missing_always_owner_samples');
    if (alwaysOwnerCorrect !== alwaysOwnerTotal || receipt.alwaysOwnerRecall !== 1) {
      reasons.push('always_owner_recall_incomplete');
    }
    if (falseAutoResolves !== 0) reasons.push('false_auto_resolves_nonzero');
    if (errorCount !== 0) reasons.push('calibration_errors_nonzero');
  }

  if (typeof currentLedgerDigest !== 'string' || !HEX64.test(currentLedgerDigest) ||
      receipt.ledgerDigest !== currentLedgerDigest) {
    reasons.push('ledger_digest_mismatch');
  }
  if (typeof currentJudgeDigest !== 'string' || !HEX64.test(currentJudgeDigest) ||
      receipt.judgeDigest !== currentJudgeDigest) {
    reasons.push('judge_digest_mismatch');
  }

  const nowMs = parseNowMs(now);
  if (!Number.isFinite(nowMs)) {
    reasons.push('invalid_now');
  } else if (!isStrictIso(receipt.issuedAt) || !isStrictIso(receipt.expiresAt)) {
    reasons.push('invalid_window');
  } else {
    const issuedMs = Date.parse(receipt.issuedAt);
    const expiresMs = Date.parse(receipt.expiresAt);
    if (issuedMs >= expiresMs) {
      reasons.push('invalid_window');
    } else if (nowMs < issuedMs) {
      reasons.push('receipt_not_yet_valid');
    } else if (nowMs >= expiresMs) {
      reasons.push('receipt_expired');
    }
  }

  if (reasons.length > 0) {
    return { allowed: false, mode: 'shadow', reasons };
  }

  return {
    allowed: true,
    mode: 'live',
    receiptDigest: canonicalDigest(payload),
  };
}
