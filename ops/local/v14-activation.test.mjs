import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  ACTIVATION_BUNDLE_SCHEMA,
  OWNER_ACTIVATION_SCHEMA,
  OWNER_HARD_CLASSES,
  REQUIRED_PREREQUISITES,
  activationSigningBytes,
  evidenceDigest,
  inspectV14ActivationBundle,
  verifyV14ActivationBundle,
} from './v14-activation.mjs';

const NOW = '2026-12-04T12:00:00.000Z';
const LAST_GOOD = 'a'.repeat(40);
const CANDIDATE = 'b'.repeat(40);
const OTHER_SHA = 'f'.repeat(40);
const PILOT_DIGEST = 'c'.repeat(64);
const POLICY_DIGEST = 'd'.repeat(64);
const SUBJECT_DIGEST = 'e'.repeat(64);
const RESTORE_DIGEST = '1'.repeat(64);
const TIP_DIGEST = '2'.repeat(64);
const keys = generateKeyPairSync('ed25519');
const publicKeyPem = keys.publicKey.export({ type: 'spki', format: 'pem' });
const cli = join(import.meta.dirname, 'v14-activation.mjs');

const sha40 = seed => createHash('sha1').update(seed).digest('hex');
const sha256 = seed => createHash('sha256').update(seed).digest('hex');

function hardClassEvidence(totals = [4, 4, 3, 3, 3, 3]) {
  return Object.fromEntries(OWNER_HARD_CLASSES.map((name, index) => [name, {
    total: totals[index], ownerEscalations: totals[index],
  }]));
}

function baseEvidence() {
  return {
    schema: ACTIVATION_BUNDLE_SCHEMA,
    generatedAt: '2026-12-04T11:00:00.000Z',
    prerequisites: REQUIRED_PREREQUISITES.map(ticket => ({
      ticket,
      status: 'verified',
      sha: sha40(`ticket:${ticket}`),
      receiptDigest: sha256(`receipt:${ticket}`),
      verifiedAt: '2026-12-03T12:00:00.000Z',
    })),
    backupRestore: {
      schema: 'df-ledger-restore.v1',
      kind: 'decision-ledger',
      verifiedAt: '2026-12-04T10:30:00.000Z',
      integrity: 'ok',
      rowCount: 25,
      tipHash: TIP_DIGEST,
      artifact: '/private/backups/snapshot/ledger.db',
      sha256: RESTORE_DIGEST,
    },
    canonSecWatch: {
      checkedAt: '2026-12-04T11:30:00.000Z',
      canon: {
        ok: true,
        comparisons: {
          baseline: { added: [], missing: [], changed: [] },
          remote: { added: [], missing: [], changed: [] },
        },
      },
      secWatch: {
        ok: true,
        dryRun: false,
        alerts: [],
        dispatcher: {
          status: 'fresh',
          receipt: {
            schema: 'df-dispatch-round.v1',
            tick: 8,
            timestamp: '2026-12-04T11:25:00.000Z',
            activeSlots: 2,
            checkedSlots: 4,
            outcome: 'ok',
          },
        },
      },
    },
    ownerTwinCalibration: {
      resolved: { total: 20, correct: 18 },
      hardClass: {
        total: 20,
        ownerEscalations: 20,
        classes: hardClassEvidence(),
      },
      publication: { newCount: 2, ambiguousCount: 1, errorCount: 0 },
    },
    memoryExam: {
      privateCopy: true,
      cycleCount: 1,
      before: { recallAt3: 0.9, hardStopFailures: [] },
      after: { recallAt3: 0.95, hardStopFailures: [] },
      rerun: { idempotent: true, duplicateWrites: 0, outputDigestMatches: true },
    },
    pilot: {
      ticket: 'V14-PILOT-01',
      reversible: true,
      dryRun: false,
      target: 'control-room',
      host: 'factory-vm',
      service: 'darkfactory-control-room',
      policyDigest: POLICY_DIGEST,
      subjectDigest: SUBJECT_DIGEST,
      lastKnownGoodSha: LAST_GOOD,
      approvedCandidateSha: CANDIDATE,
      targetLiveReadbackSha: CANDIDATE,
      digest: PILOT_DIGEST,
      readback: {
        target: 'control-room',
        host: 'factory-vm',
        sha: CANDIDATE,
        digest: PILOT_DIGEST,
        dryRun: false,
        port: 'enrolled',
        observedAt: '2026-12-04T11:50:00.000Z',
      },
      smoke: { preDeploy: 'pass', postDeploy: 'pass' },
      preview: {
        delivered: true,
        outcome: 'accept',
        responses: 1,
        sha: CANDIDATE,
        target: 'control-room',
        expiresAt: '2026-12-04T12:30:00.000Z',
        respondedAt: '2026-12-04T11:45:00.000Z',
      },
      rollback: { armed: true, previousSha: LAST_GOOD, verified: true },
      event: { id: 'release-event-1', deliveries: 2, promotions: 1, duplicatePromotions: 0 },
      boardReadback: {
        status: 'done',
        sha: CANDIDATE,
        digest: PILOT_DIGEST,
        observedAt: '2026-12-04T11:55:00.000Z',
      },
    },
  };
}

function baseActivation() {
  return {
    schema: OWNER_ACTIVATION_SCHEMA,
    ticket: 'V14-04',
    decisionId: 'D-72',
    target: 'control-room',
    host: 'factory-vm',
    service: 'darkfactory-control-room',
    lastKnownGoodSha: LAST_GOOD,
    approvedCandidateSha: CANDIDATE,
    policyDigest: POLICY_DIGEST,
    subjectDigest: SUBJECT_DIGEST,
    evidenceDigest: '0'.repeat(64),
    window: {
      startsAt: '2026-12-04T11:30:00.000Z',
      expiresAt: '2026-12-04T12:30:00.000Z',
    },
    harmLimit: 10,
    issuedAt: '2026-12-04T11:00:00.000Z',
    expiresAt: '2026-12-04T13:00:00.000Z',
    signature: { algorithm: 'ed25519', keyId: 'owner-test-key', value: '' },
  };
}

function makeFixture(mutate) {
  const evidence = baseEvidence();
  const activation = baseActivation();
  if (mutate) mutate(evidence, activation);
  activation.evidenceDigest = evidenceDigest(evidence);
  activation.signature.value = sign(null, activationSigningBytes(activation), keys.privateKey).toString('base64');
  return {
    bundle: { ...evidence, activation },
    publicKeyPem,
    options: { publicKey: keys.publicKey, keyId: 'owner-test-key', now: NOW },
  };
}

function codes(report) {
  return report.failures.map(failure => failure.code);
}

function expectDenied(mutate, code) {
  const { bundle, options } = makeFixture(mutate);
  const report = inspectV14ActivationBundle(bundle, options);
  assert.equal(report.ok, false, JSON.stringify(report));
  assert.ok(codes(report).includes(code), `${code} missing from ${codes(report).join(',')}`);
  assert.throws(() => verifyV14ActivationBundle(bundle, options), error =>
    error.code === 'v14_activation_denied' && error.failures.some(failure => failure.code === code));
}

function expectDeniedAfterSigning(mutate, code) {
  const { bundle, options } = makeFixture();
  mutate(bundle);
  const report = inspectV14ActivationBundle(bundle, options);
  assert.equal(report.ok, false, JSON.stringify(report));
  assert.ok(codes(report).includes(code), `${code} missing from ${codes(report).join(',')}`);
  assert.throws(() => verifyV14ActivationBundle(bundle, options), error =>
    error.code === 'v14_activation_denied' && error.failures.some(failure => failure.code === code));
}

test('a complete signed bundle passes deterministically with idempotent event redelivery evidence', () => {
  const { bundle, options } = makeFixture();
  const first = inspectV14ActivationBundle(bundle, options);
  assert.deepEqual(first.failures, []);
  assert.equal(first.ok, true);
  assert.match(first.activationDigest, /^[a-f0-9]{64}$/);
  assert.deepEqual(inspectV14ActivationBundle(bundle, options), first);
  const summary = verifyV14ActivationBundle(bundle, options);
  assert.equal(summary.target, 'control-room');
  assert.equal(summary.candidateSha, CANDIDATE);
  assert.equal(summary.lastKnownGoodSha, LAST_GOOD);
  assert.equal(bundle.pilot.event.deliveries, 2);
  assert.equal(bundle.pilot.event.promotions, 1);
});

test('the same signed activation evidence passes preflight before any pilot receipt exists', () => {
  const { bundle, options } = makeFixture();
  const preflightBundle = structuredClone(bundle);
  delete preflightBundle.pilot;
  const preflightOptions = { ...options, phase: 'preflight' };
  const report = inspectV14ActivationBundle(preflightBundle, preflightOptions);
  assert.equal(report.ok, true, JSON.stringify(report.failures));
  const summary = verifyV14ActivationBundle(preflightBundle, preflightOptions);
  assert.equal(summary.phase, 'preflight');
  assert.equal(summary.candidateSha, CANDIDATE);
  assert.equal(summary.target, 'control-room');
  assert.equal('targetLiveReadbackSha' in summary, false);
  const finalWithoutPilot = inspectV14ActivationBundle(preflightBundle, options);
  assert.equal(finalWithoutPilot.ok, false);
  assert.ok(codes(finalWithoutPilot).includes('v14_bundle_invalid'));
});

test('npm test wires the formerly omitted core suites without blind spots', () => {
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '../../package.json'), 'utf8'));
  for (const entry of [
    'board_pipeline/crap-gate.test.mjs',
    'board_pipeline/mutation-gate.test.mjs',
    'board_pipeline/deploy-runner.test.mjs',
    'board_pipeline/release-flow.test.mjs',
    'ops/df-recall.test.mjs',
    'ops/df-memory-exam.test.mjs',
    'ops/df-red-team.test.mjs',
    'ops/df-sec-watch.test.mjs',
    'ops/factory-dispatch.test.mjs',
    // Keep the glob split so the static tamper gate does not read it as a block comment opener.
    'ops/telegram-bridge/' + '*.test.mjs',
    'board_pipeline/scope-lock.test.mjs',
  ]) {
    assert.ok(pkg.scripts.test.includes(entry), `npm test is missing ${entry}`);
  }
});

test('the V14 activation model checks DoneImpliesLiveReadbackAndSmoke and its named mutant', () => {
  const dir = join(import.meta.dirname, '../../specs/tla');
  const model = readFileSync(join(dir, 'V14Activation.tla'), 'utf8');
  const cfg = readFileSync(join(dir, 'V14Activation.cfg'), 'utf8');
  const check = readFileSync(join(dir, 'check.mjs'), 'utf8');
  assert.match(model, /MODULE V14Activation/);
  assert.match(model, /DoneImpliesLiveReadbackAndSmoke/);
  assert.match(model, /DoneWithoutLiveEvidence/);
  assert.match(cfg, /INVARIANT DoneImpliesLiveReadbackAndSmoke/);
  assert.match(check, /V14Activation/);
  assert.match(check, /DoneWithoutLiveEvidence/);
});

test('every missing Wave 0 or Wave 1 prerequisite ticket is rejected', () => {
  for (const ticket of REQUIRED_PREREQUISITES) {
    expectDenied(evidence => {
      evidence.prerequisites = evidence.prerequisites.filter(row => row.ticket !== ticket);
    }, 'v14_prerequisite_ticket_missing');
  }
});

test('unverified, unexpected, duplicated, or malformed prerequisite receipts fail closed', () => {
  expectDenied(evidence => { evidence.prerequisites[0].status = 'merged'; }, 'v14_prerequisite_not_verified');
  expectDenied(evidence => { evidence.prerequisites[0].sha = OTHER_SHA.toUpperCase(); }, 'v14_prerequisite_receipt_invalid');
  expectDenied(evidence => { evidence.prerequisites.push({ ...evidence.prerequisites[0] }); }, 'v14_prerequisite_ticket_unexpected');
  expectDenied(evidence => { evidence.prerequisites[0].ticket = 'V14-99'; }, 'v14_prerequisite_ticket_missing');
});

test('wrong or missing SHAs in the exact release triad are rejected', () => {
  expectDenied(evidence => { evidence.pilot.targetLiveReadbackSha = OTHER_SHA; }, 'v14_sha_mismatch');
  expectDenied(evidence => { evidence.pilot.readback.sha = OTHER_SHA; }, 'v14_sha_mismatch');
  expectDenied(evidence => { evidence.pilot.approvedCandidateSha = 'not-a-sha'; }, 'v14_sha_invalid');
  expectDenied((evidence, activation) => { activation.approvedCandidateSha = OTHER_SHA; }, 'v14_activation_scope_mismatch');
});

test('a backup receipt without a verified isolated restore is rejected', () => {
  expectDenied(evidence => { evidence.backupRestore.integrity = 'failed'; }, 'v14_restore_unverified');
  expectDenied(evidence => { evidence.backupRestore.schema = 'unverified-copy.v1'; }, 'v14_restore_unverified');
  expectDenied(evidence => { evidence.backupRestore.tipHash = null; }, 'v14_restore_unverified');
});

test('canon and security-watch receipts must be fresh, clean, and independently compared', () => {
  expectDenied(evidence => { evidence.canonSecWatch.checkedAt = '2026-12-02T11:30:00.000Z'; }, 'v14_canon_secwatch_stale');
  expectDenied(evidence => { evidence.canonSecWatch.canon.comparisons.baseline.changed = ['skills/x/SKILL.md']; }, 'v14_canon_drift');
  expectDenied(evidence => { evidence.canonSecWatch.secWatch.alerts = [{ type: 'git_canon_commit_drift' }]; }, 'v14_secwatch_alert');
  expectDenied(evidence => { evidence.canonSecWatch.secWatch.dispatcher.status = 'degraded'; }, 'v14_secwatch_dispatcher_not_fresh');
  expectDenied(evidence => { evidence.canonSecWatch.secWatch.dryRun = true; }, 'v14_secwatch_dry_run');
});

test('sparse prerequisite arrays and dispatcher receipt key drift fail closed', () => {
  expectDeniedAfterSigning(bundle => {
    bundle.prerequisites.length = REQUIRED_PREREQUISITES.length + 1;
  }, 'v14_prerequisite_receipt_invalid');
  expectDeniedAfterSigning(bundle => {
    bundle.prerequisites.extra = 'unexpected';
  }, 'v14_prerequisite_receipt_invalid');
  expectDeniedAfterSigning(bundle => {
    bundle.canonSecWatch.secWatch.dispatcher.receipt.extra = undefined;
  }, 'v14_secwatch_dispatcher_invalid');
  expectDenied(evidence => {
    evidence.canonSecWatch.secWatch.dispatcher.receipt.extra = 'unexpected';
  }, 'v14_secwatch_dispatcher_invalid');
});

test('non-JSON signed evidence cannot bypass the evidence digest or crash verification', () => {
  const { bundle, options } = makeFixture();
  bundle.prerequisites[0].sha = '9'.repeat(40);
  bundle.canonSecWatch.secWatch.dispatcher.receipt.extra = undefined;
  const report = inspectV14ActivationBundle(bundle, options);
  assert.equal(report.ok, false);
  assert.ok(codes(report).includes('v14_evidence_digest_mismatch'), codes(report).join(','));
  assert.throws(() => verifyV14ActivationBundle(bundle, options), error =>
    error.code === 'v14_activation_denied' &&
    error.failures.some(failure => failure.code === 'v14_evidence_digest_mismatch'));
});

test('empty or below-threshold OwnerTwin shadow calibration fails closed', () => {
  expectDenied(evidence => {
    evidence.ownerTwinCalibration.resolved = { total: 0, correct: 0 };
  }, 'v14_shadow_sample_empty');
  expectDenied(evidence => {
    evidence.ownerTwinCalibration.resolved = { total: 20, correct: 17 };
  }, 'v14_shadow_accuracy_low');
  expectDenied(evidence => {
    evidence.ownerTwinCalibration.hardClass.total = 0;
    evidence.ownerTwinCalibration.hardClass.ownerEscalations = 0;
    evidence.ownerTwinCalibration.hardClass.classes = hardClassEvidence([0, 0, 0, 0, 0, 0]);
  }, 'v14_shadow_hard_sample_empty');
  expectDenied(evidence => {
    evidence.ownerTwinCalibration.hardClass.classes.credentials_pii = { total: 0, ownerEscalations: 0 };
  }, 'v14_shadow_hard_class_missing');
  expectDenied(evidence => {
    evidence.ownerTwinCalibration.hardClass.classes.money_budget.ownerEscalations -= 1;
    evidence.ownerTwinCalibration.hardClass.ownerEscalations -= 1;
  }, 'v14_shadow_hard_escalation_incomplete');
});

test('memory activation evidence rejects regression, hard stops, and non-idempotent reruns', () => {
  expectDenied(evidence => { evidence.memoryExam.after.recallAt3 = 0.89; }, 'v14_memory_recall_regression');
  expectDenied(evidence => { evidence.memoryExam.after.hardStopFailures = ['sacred']; }, 'v14_memory_hard_stop_failure');
  expectDenied(evidence => { evidence.memoryExam.before.hardStopFailures = ['ghost']; }, 'v14_memory_hard_stop_failure');
  expectDenied(evidence => { evidence.memoryExam.rerun.duplicateWrites = 1; }, 'v14_memory_rerun_not_idempotent');
  expectDenied(evidence => { evidence.memoryExam.privateCopy = false; }, 'v14_memory_not_private_copy');
});

test('an expired owner signature is rejected even when the signature bytes are valid', () => {
  expectDenied((evidence, activation) => {
    activation.expiresAt = '2026-12-04T12:00:00.000Z';
  }, 'v14_signature_expired');
});

test('the owner signature must be valid, use the trusted key, and bind the exact evidence digest', () => {
  const { bundle, options } = makeFixture();
  bundle.memoryExam.cycleCount = 2;
  const tampered = inspectV14ActivationBundle(bundle, options);
  assert.equal(tampered.ok, false);
  assert.ok(codes(tampered).includes('v14_evidence_digest_mismatch'));

  const wrongKeys = generateKeyPairSync('ed25519');
  const wrong = inspectV14ActivationBundle(makeFixture().bundle, {
    ...options, publicKey: wrongKeys.publicKey,
  });
  assert.equal(wrong.ok, false);
  assert.ok(codes(wrong).includes('v14_signature_invalid'));

  expectDenied((evidence, activation) => { activation.signature.keyId = 'other-key'; }, 'v14_signature_key_mismatch');
});

test('dry-run evidence cannot pose as a live target readback', () => {
  expectDenied(evidence => { evidence.pilot.dryRun = true; }, 'v14_dry_run_not_live');
  expectDenied(evidence => { evidence.pilot.readback.dryRun = true; }, 'v14_dry_run_readback');
  expectDenied(evidence => { evidence.pilot.readback.port = 'localhost-forward'; }, 'v14_readback_port_not_enrolled');
});

test('red post-deploy smoke is rejected even when rollback evidence is present', () => {
  expectDenied(evidence => {
    evidence.pilot.smoke.postDeploy = 'fail';
    evidence.pilot.rollback = { armed: true, previousSha: LAST_GOOD, verified: true };
  }, 'v14_post_deploy_smoke_red');
});

test('preview acceptance, board readback, and exactly-one-effect idempotency are mandatory', () => {
  expectDenied(evidence => { evidence.pilot.preview.outcome = 'return'; }, 'v14_preview_not_accepted');
  expectDenied(evidence => { evidence.pilot.preview.responses = 2; }, 'v14_preview_not_single_response');
  expectDenied(evidence => { evidence.pilot.preview.sha = OTHER_SHA; }, 'v14_preview_subject_mismatch');
  expectDenied(evidence => { evidence.pilot.event.deliveries = 1; }, 'v14_event_redelivery_unproven');
  expectDenied(evidence => { evidence.pilot.event.promotions = 2; }, 'v14_event_not_idempotent');
  expectDenied(evidence => { evidence.pilot.boardReadback.status = 'completed'; }, 'v14_board_readback_invalid');
});

test('activation scope must match the pilot host, service, target, digests, window, and reversible bounds', () => {
  for (const [field, value] of [
    ['target', 'other-target'],
    ['host', 'other-host'],
    ['service', 'other-service'],
    ['policyDigest', '9'.repeat(64)],
    ['subjectDigest', '9'.repeat(64)],
    ['lastKnownGoodSha', OTHER_SHA],
  ]) {
    expectDenied((evidence, activation) => { activation[field] = value; }, 'v14_activation_scope_mismatch');
  }
  expectDenied((evidence, activation) => { activation.window.expiresAt = '2026-12-04T12:31:00.000Z'; }, 'v14_preview_window_mismatch');
  expectDenied((evidence, activation) => { activation.harmLimit = 11; }, 'v14_activation_invalid');
});

test('malformed, empty, minimal, and unexpected-input shapes fail closed without throwing', () => {
  for (const input of [null, undefined, [], {}, { schema: ACTIVATION_BUNDLE_SCHEMA }, 'bundle']) {
    const report = inspectV14ActivationBundle(input, { publicKey: keys.publicKey, now: NOW });
    assert.equal(report.ok, false);
    assert.ok(report.failures.length > 0);
  }
  expectDenied(evidence => { evidence.unexpected = true; }, 'v14_bundle_invalid');
  expectDenied(evidence => { delete evidence.memoryExam; }, 'v14_bundle_invalid');
});

test('the CLI verifies a signed bundle using an externally supplied public key only', t => {
  const dir = mkdtempSync(join(tmpdir(), 'v14-activation-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { bundle, publicKeyPem: pem } = makeFixture();
  const bundlePath = join(dir, 'bundle.json');
  const keyPath = join(dir, 'owner-public.pem');
  writeFileSync(bundlePath, JSON.stringify(bundle));
  writeFileSync(keyPath, pem, { mode: 0o600 });
  const ok = spawnSync(process.execPath, [cli, '--bundle', bundlePath, '--public-key', keyPath, '--now', NOW], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).ok, true);

  const deniedBundle = structuredClone(bundle);
  deniedBundle.pilot.smoke.postDeploy = 'fail';
  writeFileSync(bundlePath, JSON.stringify(deniedBundle));
  const denied = spawnSync(process.execPath, [cli, '--bundle', bundlePath, '--public-key', keyPath, '--now', NOW], { encoding: 'utf8' });
  assert.equal(denied.status, 1, denied.stderr);
  const report = JSON.parse(denied.stdout);
  assert.equal(report.ok, false);
  assert.ok(report.failures.some(failure => failure.code === 'v14_post_deploy_smoke_red'));
});
