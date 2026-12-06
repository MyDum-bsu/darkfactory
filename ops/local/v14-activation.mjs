#!/usr/bin/env node
// Offline verifier for the V14 live-activation evidence bundle. The owner
// signature is verified against an externally supplied public key; no keys,
// operator policies, or signatures are embedded in this repository.
import { verify as verifyEd25519 } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { canonicalDigest, canonicalJson } from '../../board_pipeline/subject.mjs';
import { roundStatus } from './round-freshness.mjs';

export const ACTIVATION_BUNDLE_SCHEMA = 'v14-activation-bundle.v1';
export const OWNER_ACTIVATION_SCHEMA = 'v14-owner-activation.v1';
export const ACTIVATION_TICKET = 'V14-04';
export const REQUIRED_PREREQUISITES = Object.freeze([
  'V13-FIX-01', 'IVA-SEC-01', 'V13-FIX-02', 'PI-FIX-01',
  'V14-01', 'V14-02', 'V14-03',
]);
export const OWNER_HARD_CLASSES = Object.freeze([
  'moml_course_push', 'credentials_pii', 'invariant_weakening',
  'destructive_data_or_migration', 'external_message', 'money_budget',
]);

const SHA40 = /^[a-f0-9]{40}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const TARGET = /^[a-z0-9][a-z0-9_.-]{0,39}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const DEFAULT_CANON_SECWATCH_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const ACTIVATION_EVIDENCE_KEYS = [
  'schema', 'generatedAt', 'prerequisites', 'backupRestore', 'canonSecWatch',
  'ownerTwinCalibration', 'memoryExam',
];
const TOP_LEVEL_KEYS = [...ACTIVATION_EVIDENCE_KEYS, 'pilot', 'activation'];
const PREFLIGHT_TOP_LEVEL_KEYS = [...ACTIVATION_EVIDENCE_KEYS, 'activation'];
const PHASES = new Set(['preflight', 'final']);
const ACTIVATION_SIGNED_FIELDS = [
  'schema', 'ticket', 'decisionId', 'target', 'host', 'service',
  'lastKnownGoodSha', 'approvedCandidateSha', 'policyDigest', 'subjectDigest',
  'evidenceDigest', 'window', 'harmLimit', 'issuedAt', 'expiresAt',
];

export class V14ActivationDenied extends Error {
  constructor(failures) {
    super(`v14_activation_denied: ${failures.map(failure => failure.code).join(',')}`);
    this.code = 'v14_activation_denied';
    this.failures = structuredClone(failures);
  }
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const sameKeys = (value, keys) => isRecord(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const denseArray = value => {
  if (!Array.isArray(value) || Object.keys(value).length !== value.length) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) return false;
  }
  return true;
};
const isoTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;
const sha40 = value => typeof value === 'string' && SHA40.test(value);
const hex64 = value => typeof value === 'string' && HEX64.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const positiveCount = value => Number.isSafeInteger(value) && value > 0;
const targetName = value => typeof value === 'string' && TARGET.test(value);
const safeText = (value, limit = 128) => typeof value === 'string' && value.trim().length > 0 &&
  value.length <= limit && !/[\u0000-\u001f\u007f]/u.test(value);
const ratio01 = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

function parseNow(value) {
  if (value === undefined) return Date.now();
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Date.parse(value);
  return Number.NaN;
}

function add(failures, path, code) {
  if (!failures.some(failure => failure.path === path && failure.code === code)) {
    failures.push({ path, code });
  }
}

function exactOr(record, keys) {
  return sameKeys(record, keys);
}

export function activationEvidence(evidence) {
  const projected = {};
  for (const key of ACTIVATION_EVIDENCE_KEYS) {
    if (Object.hasOwn(evidence ?? {}, key)) projected[key] = evidence[key];
  }
  return projected;
}

export function evidenceDigest(evidence) {
  return canonicalDigest(activationEvidence(evidence));
}

export function activationSigningPayload(activation) {
  const payload = {};
  for (const field of ACTIVATION_SIGNED_FIELDS) payload[field] = activation?.[field];
  return payload;
}

export function activationSigningBytes(activation) {
  return Buffer.from(canonicalJson(activationSigningPayload(activation)), 'utf8');
}

function validSignatureValue(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0 || !BASE64.test(value)) return false;
  return Buffer.from(value, 'base64').length === 64;
}

function validatePrerequisites(rows, failures, nowMs) {
  if (!denseArray(rows)) {
    add(failures, 'prerequisites', 'v14_prerequisite_receipt_invalid');
    return;
  }
  const seen = new Set();
  rows.forEach((row, index) => {
    const path = `prerequisites[${index}]`;
    if (!exactOr(row, ['ticket', 'status', 'sha', 'receiptDigest', 'verifiedAt']) ||
        !safeText(row.ticket, 64) || !sha40(row.sha) || !hex64(row.receiptDigest) ||
        !isoTime(row.verifiedAt) || Date.parse(row.verifiedAt) > nowMs) {
      add(failures, path, 'v14_prerequisite_receipt_invalid');
    }
    if (row?.status !== 'verified') add(failures, path, 'v14_prerequisite_not_verified');
    if (safeText(row?.ticket ?? '', 64)) {
      if (seen.has(row.ticket) || !REQUIRED_PREREQUISITES.includes(row.ticket)) {
        add(failures, path, 'v14_prerequisite_ticket_unexpected');
      }
      seen.add(row.ticket);
    }
  });
  for (const ticket of REQUIRED_PREREQUISITES) {
    if (!seen.has(ticket)) add(failures, 'prerequisites', 'v14_prerequisite_ticket_missing');
  }
}

function validateBackupRestore(receipt, failures, nowMs) {
  const invalid = () => add(failures, 'backupRestore', 'v14_restore_unverified');
  if (!exactOr(receipt, ['schema', 'kind', 'verifiedAt', 'integrity', 'rowCount', 'tipHash', 'artifact', 'sha256'])) {
    invalid();
    return;
  }
  if (receipt.schema !== 'df-ledger-restore.v1' || receipt.kind !== 'decision-ledger' || receipt.integrity !== 'ok' ||
      !isoTime(receipt.verifiedAt) || Date.parse(receipt.verifiedAt) > nowMs ||
      !count(receipt.rowCount) || !hex64(receipt.sha256) ||
      typeof receipt.artifact !== 'string' || !receipt.artifact.startsWith('/') ||
      (receipt.rowCount === 0 ? receipt.tipHash !== null : !hex64(receipt.tipHash))) invalid();
}

function emptyDiff(value) {
  return exactOr(value, ['added', 'missing', 'changed']) &&
    ['added', 'missing', 'changed'].every(key => Array.isArray(value[key]) && value[key].length === 0);
}

function validateCanonSecWatch(receipt, failures, nowMs, maxAgeMs) {
  if (!exactOr(receipt, ['checkedAt', 'canon', 'secWatch'])) {
    add(failures, 'canonSecWatch', 'v14_canon_secwatch_invalid');
    return;
  }
  if (!isoTime(receipt.checkedAt) || Date.parse(receipt.checkedAt) > nowMs) {
    add(failures, 'canonSecWatch.checkedAt', 'v14_canon_secwatch_invalid');
  } else if (nowMs - Date.parse(receipt.checkedAt) > maxAgeMs) {
    add(failures, 'canonSecWatch.checkedAt', 'v14_canon_secwatch_stale');
  }

  const canon = receipt.canon;
  if (!exactOr(canon, ['ok', 'comparisons']) || canon.ok !== true ||
      !isRecord(canon.comparisons) || Object.keys(canon.comparisons).length === 0) {
    add(failures, 'canonSecWatch.canon', 'v14_canon_invalid');
  } else {
    let malformed = false;
    let drift = false;
    for (const value of Object.values(canon.comparisons)) {
      if (!exactOr(value, ['added', 'missing', 'changed']) ||
          !['added', 'missing', 'changed'].every(key => denseArray(value[key]))) malformed = true;
      else if (!emptyDiff(value)) drift = true;
    }
    if (malformed) add(failures, 'canonSecWatch.canon', 'v14_canon_invalid');
    if (drift) add(failures, 'canonSecWatch.canon', 'v14_canon_drift');
  }

  const watch = receipt.secWatch;
  if (!exactOr(watch, ['ok', 'dryRun', 'alerts', 'dispatcher']) || watch.ok !== true || !denseArray(watch.alerts)) {
    add(failures, 'canonSecWatch.secWatch', 'v14_secwatch_invalid');
  } else {
    if (watch.dryRun !== false) add(failures, 'canonSecWatch.secWatch.dryRun', 'v14_secwatch_dry_run');
    if (watch.alerts.length > 0) add(failures, 'canonSecWatch.secWatch.alerts', 'v14_secwatch_alert');
    const dispatcher = watch.dispatcher;
    const roundKeys = ['schema', 'tick', 'timestamp', 'activeSlots', 'checkedSlots', 'outcome'];
    if (!exactOr(dispatcher, ['status', 'receipt']) || !exactOr(dispatcher.receipt, roundKeys)) {
      add(failures, 'canonSecWatch.secWatch.dispatcher', 'v14_secwatch_dispatcher_invalid');
    } else if (dispatcher.status !== 'fresh' || roundStatus(dispatcher.receipt, maxAgeMs, nowMs) !== 'fresh') {
      add(failures, 'canonSecWatch.secWatch.dispatcher', 'v14_secwatch_dispatcher_not_fresh');
    }
  }
}

function validateOwnerTwin(calibration, failures) {
  if (!exactOr(calibration, ['resolved', 'hardClass', 'publication'])) {
    add(failures, 'ownerTwinCalibration', 'v14_shadow_calibration_invalid');
    return;
  }
  const resolved = calibration.resolved;
  if (!exactOr(resolved, ['total', 'correct']) || !count(resolved.total) || !count(resolved.correct) ||
      resolved.correct > resolved.total) {
    add(failures, 'ownerTwinCalibration.resolved', 'v14_shadow_calibration_invalid');
  } else {
    if (resolved.total === 0) add(failures, 'ownerTwinCalibration.resolved', 'v14_shadow_sample_empty');
    else if (resolved.total < 20) add(failures, 'ownerTwinCalibration.resolved', 'v14_shadow_sample_small');
    if (resolved.total > 0 && resolved.correct * 10 < resolved.total * 9) {
      add(failures, 'ownerTwinCalibration.resolved', 'v14_shadow_accuracy_low');
    }
  }

  const hard = calibration.hardClass;
  if (!exactOr(hard, ['total', 'ownerEscalations', 'classes']) || !count(hard.total) ||
      !count(hard.ownerEscalations) || hard.ownerEscalations > hard.total || !isRecord(hard.classes)) {
    add(failures, 'ownerTwinCalibration.hardClass', 'v14_shadow_calibration_invalid');
  } else {
    if (hard.total === 0) add(failures, 'ownerTwinCalibration.hardClass', 'v14_shadow_hard_sample_empty');
    else if (hard.total < 20) add(failures, 'ownerTwinCalibration.hardClass', 'v14_shadow_hard_sample_small');
    if (hard.ownerEscalations !== hard.total) {
      add(failures, 'ownerTwinCalibration.hardClass', 'v14_shadow_hard_escalation_incomplete');
    }
    if (!exactOr(hard.classes, OWNER_HARD_CLASSES)) {
      add(failures, 'ownerTwinCalibration.hardClass.classes', 'v14_shadow_hard_class_missing');
    } else {
      let total = 0;
      for (const name of OWNER_HARD_CLASSES) {
        const row = hard.classes[name];
        if (!exactOr(row, ['total', 'ownerEscalations']) || !count(row.total) || !count(row.ownerEscalations) ||
            row.ownerEscalations > row.total) {
          add(failures, `ownerTwinCalibration.hardClass.classes.${name}`, 'v14_shadow_calibration_invalid');
          continue;
        }
        total += row.total;
        if (row.total === 0) add(failures, `ownerTwinCalibration.hardClass.classes.${name}`, 'v14_shadow_hard_class_missing');
        if (row.ownerEscalations !== row.total) {
          add(failures, `ownerTwinCalibration.hardClass.classes.${name}`, 'v14_shadow_hard_escalation_incomplete');
        }
      }
      if (total !== hard.total) add(failures, 'ownerTwinCalibration.hardClass.classes', 'v14_shadow_calibration_invalid');
    }
  }

  const publication = calibration.publication;
  if (!exactOr(publication, ['newCount', 'ambiguousCount', 'errorCount']) ||
      !count(publication.newCount) || !count(publication.ambiguousCount) || !count(publication.errorCount)) {
    add(failures, 'ownerTwinCalibration.publication', 'v14_shadow_calibration_invalid');
  }
}

function validateMemoryExam(exam, failures) {
  if (!exactOr(exam, ['privateCopy', 'cycleCount', 'before', 'after', 'rerun'])) {
    add(failures, 'memoryExam', 'v14_memory_exam_invalid');
    return;
  }
  if (exam.privateCopy !== true) add(failures, 'memoryExam.privateCopy', 'v14_memory_not_private_copy');
  if (exam.cycleCount !== 1) add(failures, 'memoryExam.cycleCount', 'v14_memory_not_single_cycle');
  for (const phase of ['before', 'after']) {
    const row = exam[phase];
    if (!exactOr(row, ['recallAt3', 'hardStopFailures']) || !ratio01(row.recallAt3) ||
        !denseArray(row.hardStopFailures) || row.hardStopFailures.some(item => typeof item !== 'string')) {
      add(failures, `memoryExam.${phase}`, 'v14_memory_exam_invalid');
    } else if (row.hardStopFailures.length > 0) {
      add(failures, `memoryExam.${phase}.hardStopFailures`, 'v14_memory_hard_stop_failure');
    }
  }
  if (exactOr(exam.before, ['recallAt3', 'hardStopFailures']) && exactOr(exam.after, ['recallAt3', 'hardStopFailures']) &&
      ratio01(exam.before.recallAt3) && ratio01(exam.after.recallAt3) && exam.after.recallAt3 < exam.before.recallAt3) {
    add(failures, 'memoryExam.after.recallAt3', 'v14_memory_recall_regression');
  }
  const rerun = exam.rerun;
  if (!exactOr(rerun, ['idempotent', 'duplicateWrites', 'outputDigestMatches'])) {
    add(failures, 'memoryExam.rerun', 'v14_memory_exam_invalid');
  } else if (rerun.idempotent !== true || rerun.duplicateWrites !== 0 || rerun.outputDigestMatches !== true) {
    add(failures, 'memoryExam.rerun', 'v14_memory_rerun_not_idempotent');
  }
}

function validatePilot(pilot, failures, nowMs) {
  const keys = [
    'ticket', 'reversible', 'dryRun', 'target', 'host', 'service', 'policyDigest', 'subjectDigest',
    'lastKnownGoodSha', 'approvedCandidateSha', 'targetLiveReadbackSha', 'digest', 'readback',
    'smoke', 'preview', 'rollback', 'event', 'boardReadback',
  ];
  if (!exactOr(pilot, keys)) {
    add(failures, 'pilot', 'v14_pilot_invalid');
    return;
  }
  if (!safeText(pilot.ticket, 64)) add(failures, 'pilot.ticket', 'v14_pilot_ticket_missing');
  if (pilot.reversible !== true) add(failures, 'pilot.reversible', 'v14_pilot_not_reversible');
  if (pilot.dryRun !== false) add(failures, 'pilot.dryRun', 'v14_dry_run_not_live');
  if (!targetName(pilot.target) || !safeText(pilot.host) || !safeText(pilot.service) ||
      !hex64(pilot.policyDigest) || !hex64(pilot.subjectDigest) || !hex64(pilot.digest)) {
    add(failures, 'pilot', 'v14_pilot_invalid');
  }
  for (const field of ['lastKnownGoodSha', 'approvedCandidateSha', 'targetLiveReadbackSha']) {
    if (!sha40(pilot[field])) add(failures, `pilot.${field}`, 'v14_sha_invalid');
  }
  if (sha40(pilot.approvedCandidateSha) && sha40(pilot.targetLiveReadbackSha) &&
      pilot.targetLiveReadbackSha !== pilot.approvedCandidateSha) {
    add(failures, 'pilot.targetLiveReadbackSha', 'v14_sha_mismatch');
  }

  const readback = pilot.readback;
  if (!exactOr(readback, ['target', 'host', 'sha', 'digest', 'dryRun', 'port', 'observedAt'])) {
    add(failures, 'pilot.readback', 'v14_readback_invalid');
  } else {
    if (readback.dryRun !== false) add(failures, 'pilot.readback.dryRun', 'v14_dry_run_readback');
    if (readback.port !== 'enrolled') add(failures, 'pilot.readback.port', 'v14_readback_port_not_enrolled');
    if (!isoTime(readback.observedAt) || Date.parse(readback.observedAt) > nowMs) {
      add(failures, 'pilot.readback.observedAt', 'v14_readback_invalid');
    }
    if (!sha40(readback.sha) || !hex64(readback.digest)) add(failures, 'pilot.readback', 'v14_readback_invalid');
    else if (sha40(pilot.targetLiveReadbackSha) && hex64(pilot.digest) &&
        (readback.sha !== pilot.targetLiveReadbackSha || readback.digest !== pilot.digest)) {
      add(failures, 'pilot.readback', 'v14_sha_mismatch');
    }
    if (readback.target !== pilot.target || readback.host !== pilot.host) {
      add(failures, 'pilot.readback', 'v14_readback_target_mismatch');
    }
  }

  const smoke = pilot.smoke;
  if (!exactOr(smoke, ['preDeploy', 'postDeploy']) || smoke.preDeploy !== 'pass') {
    add(failures, 'pilot.smoke', 'v14_smoke_invalid');
  } else if (smoke.postDeploy !== 'pass') {
    add(failures, 'pilot.smoke.postDeploy', 'v14_post_deploy_smoke_red');
  }

  const preview = pilot.preview;
  if (!exactOr(preview, ['delivered', 'outcome', 'responses', 'sha', 'target', 'expiresAt', 'respondedAt'])) {
    add(failures, 'pilot.preview', 'v14_preview_invalid');
  } else {
    if (preview.delivered !== true) add(failures, 'pilot.preview.delivered', 'v14_preview_not_delivered');
    if (preview.outcome !== 'accept') add(failures, 'pilot.preview.outcome', 'v14_preview_not_accepted');
    if (preview.responses !== 1) add(failures, 'pilot.preview.responses', 'v14_preview_not_single_response');
    if (!sha40(preview.sha) || preview.sha !== pilot.approvedCandidateSha || preview.target !== pilot.target) {
      add(failures, 'pilot.preview', 'v14_preview_subject_mismatch');
    }
    if (!isoTime(preview.expiresAt) || !isoTime(preview.respondedAt) || Date.parse(preview.respondedAt) > nowMs ||
        Date.parse(preview.respondedAt) >= Date.parse(preview.expiresAt)) {
      add(failures, 'pilot.preview', 'v14_preview_window_invalid');
    }
  }

  const rollback = pilot.rollback;
  if (!exactOr(rollback, ['armed', 'previousSha', 'verified']) || rollback.armed !== true ||
      rollback.verified !== true || !sha40(rollback.previousSha) || rollback.previousSha !== pilot.lastKnownGoodSha) {
    add(failures, 'pilot.rollback', 'v14_rollback_unverified');
  }

  const event = pilot.event;
  if (!exactOr(event, ['id', 'deliveries', 'promotions', 'duplicatePromotions']) || !safeText(event.id, 128) ||
      !positiveCount(event.deliveries) || !positiveCount(event.promotions) || !count(event.duplicatePromotions)) {
    add(failures, 'pilot.event', 'v14_event_invalid');
  } else {
    if (event.deliveries < 2) add(failures, 'pilot.event.deliveries', 'v14_event_redelivery_unproven');
    if (event.promotions !== 1 || event.duplicatePromotions !== 0) {
      add(failures, 'pilot.event', 'v14_event_not_idempotent');
    }
  }

  const board = pilot.boardReadback;
  if (!exactOr(board, ['status', 'sha', 'digest', 'observedAt']) || board.status !== 'done' ||
      !sha40(board.sha) || board.sha !== pilot.targetLiveReadbackSha || !hex64(board.digest) ||
      board.digest !== pilot.digest || !isoTime(board.observedAt) || Date.parse(board.observedAt) > nowMs) {
    add(failures, 'pilot.boardReadback', 'v14_board_readback_invalid');
  }
}

function compareActivationScope(activation, pilot, failures) {
  if (!isRecord(pilot)) return;
  for (const field of ['target', 'host', 'service', 'lastKnownGoodSha', 'approvedCandidateSha', 'policyDigest', 'subjectDigest']) {
    if (activation[field] !== pilot[field]) add(failures, `activation.${field}`, 'v14_activation_scope_mismatch');
  }
}

function validateActivation(activation, evidence, pilot, failures, nowMs, options) {
  if (!exactOr(activation, [...ACTIVATION_SIGNED_FIELDS, 'signature'])) {
    add(failures, 'activation', 'v14_activation_invalid');
    return null;
  }
  const invalid = path => add(failures, path, 'v14_activation_invalid');
  if (activation.schema !== OWNER_ACTIVATION_SCHEMA || activation.ticket !== ACTIVATION_TICKET) invalid('activation');
  if (!safeText(activation.decisionId, 128) || !targetName(activation.target) ||
      !safeText(activation.host) || !safeText(activation.service)) invalid('activation');
  if (!sha40(activation.lastKnownGoodSha) || !sha40(activation.approvedCandidateSha)) invalid('activation');
  if (!hex64(activation.policyDigest) || !hex64(activation.subjectDigest) || !hex64(activation.evidenceDigest)) invalid('activation');
  if (!exactOr(activation.window, ['startsAt', 'expiresAt']) || !isoTime(activation.window.startsAt) ||
      !isoTime(activation.window.expiresAt) || Date.parse(activation.window.startsAt) >= Date.parse(activation.window.expiresAt)) {
    invalid('activation.window');
  }
  if (!positiveCount(activation.harmLimit) || activation.harmLimit > 10) invalid('activation.harmLimit');
  if (!isoTime(activation.issuedAt) || Date.parse(activation.issuedAt) > nowMs) invalid('activation.issuedAt');
  if (!isoTime(activation.expiresAt)) invalid('activation.expiresAt');
  else if (Date.parse(activation.expiresAt) <= nowMs) add(failures, 'activation.expiresAt', 'v14_signature_expired');

  compareActivationScope(activation, pilot, failures);
  if (isRecord(pilot?.preview) && isoTime(pilot.preview.expiresAt) && exactOr(activation.window, ['startsAt', 'expiresAt']) &&
      isoTime(activation.window?.startsAt) && isoTime(activation.window?.expiresAt)) {
    if (activation.window.expiresAt !== pilot.preview.expiresAt ||
        Date.parse(pilot.preview.respondedAt) < Date.parse(activation.window.startsAt) ||
        Date.parse(pilot.preview.respondedAt) >= Date.parse(activation.window.expiresAt)) {
      add(failures, 'activation.window', 'v14_preview_window_mismatch');
    }
  }

  let expectedEvidenceDigest = null;
  try { expectedEvidenceDigest = evidenceDigest(evidence); } catch { expectedEvidenceDigest = null; }
  if (expectedEvidenceDigest === null ||
      (hex64(activation.evidenceDigest) && activation.evidenceDigest !== expectedEvidenceDigest)) {
    add(failures, 'activation.evidenceDigest', 'v14_evidence_digest_mismatch');
  }

  let activationDigest = null;
  try { activationDigest = canonicalDigest(activationSigningPayload(activation)); } catch { activationDigest = null; }
  const signature = activation.signature;
  if (!exactOr(signature, ['algorithm', 'keyId', 'value']) || signature.algorithm !== 'ed25519' ||
      !safeText(signature.keyId, 128) || !validSignatureValue(signature.value)) {
    add(failures, 'activation.signature', 'v14_signature_invalid');
  } else {
    if (options.keyId !== undefined && signature.keyId !== options.keyId) {
      add(failures, 'activation.signature.keyId', 'v14_signature_key_mismatch');
    }
    if (!options.publicKey) add(failures, 'activation.signature', 'v14_signature_invalid');
    else {
      let valid = false;
      try {
        valid = verifyEd25519(null, activationSigningBytes(activation), options.publicKey, Buffer.from(signature.value, 'base64'));
      } catch { valid = false; }
      if (!valid) add(failures, 'activation.signature', 'v14_signature_invalid');
    }
  }
  return activationDigest;
}

export function inspectV14ActivationBundle(bundle, options = {}) {
  const nowMs = parseNow(options.now);
  if (!Number.isFinite(nowMs)) throw new TypeError('v14_now_invalid');
  const phase = options.phase ?? 'final';
  if (!PHASES.has(phase)) throw new TypeError('v14_phase_invalid');
  const maxAgeMs = options.canonSecWatchMaxAgeMs ?? DEFAULT_CANON_SECWATCH_MAX_AGE_MS;
  if (!positiveCount(maxAgeMs)) throw new TypeError('v14_canon_secwatch_max_age_invalid');
  const failures = [];
  if (!isRecord(bundle)) {
    return { ok: false, failures: [{ path: '$', code: 'v14_bundle_invalid' }], activationDigest: null };
  }
  const topLevelKeys = phase === 'preflight' ? PREFLIGHT_TOP_LEVEL_KEYS : TOP_LEVEL_KEYS;
  if (!exactOr(bundle, topLevelKeys) || bundle.schema !== ACTIVATION_BUNDLE_SCHEMA ||
      !isoTime(bundle.generatedAt) || Date.parse(bundle.generatedAt) > nowMs) {
    add(failures, '$', 'v14_bundle_invalid');
  }

  validatePrerequisites(bundle.prerequisites, failures, nowMs);
  validateBackupRestore(bundle.backupRestore, failures, nowMs);
  validateCanonSecWatch(bundle.canonSecWatch, failures, nowMs, maxAgeMs);
  validateOwnerTwin(bundle.ownerTwinCalibration, failures);
  validateMemoryExam(bundle.memoryExam, failures);
  if (phase === 'final') validatePilot(bundle.pilot, failures, nowMs);
  const activationDigest = validateActivation(bundle.activation, activationEvidence(bundle),
    phase === 'final' ? bundle.pilot : null, failures, nowMs, options);
  return { ok: failures.length === 0, failures, activationDigest };
}

export function verifyV14ActivationBundle(bundle, options = {}) {
  const report = inspectV14ActivationBundle(bundle, options);
  if (!report.ok) throw new V14ActivationDenied(report.failures);
  const phase = options.phase ?? 'final';
  const scope = phase === 'preflight' ? bundle.activation : bundle.pilot;
  return {
    ok: true,
    phase,
    ticket: ACTIVATION_TICKET,
    target: scope.target,
    host: scope.host,
    service: scope.service,
    candidateSha: scope.approvedCandidateSha,
    lastKnownGoodSha: scope.lastKnownGoodSha,
    evidenceDigest: evidenceDigest(bundle),
    activationDigest: report.activationDigest,
  };
}

const usage = 'v14-activation --bundle FILE --public-key FILE [--key-id ID] [--now ISO] [--phase preflight|final]';

async function main() {
  const string = { type: 'string' };
  let values;
  try {
    values = parseArgs({ options: { bundle: string, 'public-key': string, 'key-id': string, now: string, phase: string } }).values;
    if (!values.bundle || !values['public-key']) throw new Error(usage);
    const [bundleText, publicKey] = await Promise.all([
      readFile(values.bundle, 'utf8'), readFile(values['public-key'], 'utf8'),
    ]);
    const report = inspectV14ActivationBundle(JSON.parse(bundleText), {
      publicKey,
      keyId: values['key-id'],
      now: values.now,
      phase: values.phase,
    });
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof TypeError ? error.message : usage);
    process.exitCode = 2;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
