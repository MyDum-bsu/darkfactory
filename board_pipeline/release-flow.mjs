import { canonicalDigest } from './subject.mjs';
import { issueApproval, releaseQuestionDetails, ReleaseDenied, sameVersion } from './release-contract.mjs';
import { promotingOperation, rollbackOperation } from './local-release.mjs';
import { isDeployRunner } from './deploy-runner.mjs';
import { previewRequest, inspectPreview, pairedBudget } from './release-pilot.mjs';

export const RELEASE_PHASES = new Set(['release_preview', 'release_ready', 'release_promoting', 'release_smoke',
  'release_rolling_back', 'release_blocking', 'release_completing']);
const INTENT = { release_promoting: 'promote', release_smoke: 'promote', release_rolling_back: 'rollback',
  release_blocking: 'release_block', release_completing: 'release_complete' };

export async function advanceRelease({ record, save, visible, board, release, gate, leaseAlive, deployRunner, pilot, pilotPorts, baseSha, rework, requestPermission }) {
  const { releasePlan: plan, question, ownerAnswer: answer, taskId, epoch, attemptId } = record;
  const resumed = { task_id: taskId, epoch, attempt_id: attemptId };
  const rollbackMessage = reason => `${reason === 'speed_regression' ? 'Paired speed budget regressed' :
    reason === 'speed_output_mismatch' ? 'Benchmark functional outputs differed' : 'Release smoke failed'}; restored and checked ${plan?.previous?.sha}.`;
  let blockReason = rollbackMessage(record.rollbackReason);
  const matches = (live, expected) => sameVersion(live, expected) && live.operation === expected.operation;
  const approvalAt = now => issueApproval({ plan, question, answer, resumed, gate, now });

  async function stop(reason, phase = 'uncertain') {
    await save({ phase, reason });
    return visible();
  }

  // Дайджест операций над повреждённым releasePlan (SubjectDenied из
  // canonicalJson, нестроковые поля) обязан попадать в тот же catch, что и
  // валидация печати: иначе malformed-план уходит uncaught-отказом мимо
  // hold/uncertain-перехода. Присвоение гарантировано: catch завершается return.
  let promoted;
  let restored;
  let approval;
  let deployDeployment = null;
  try {
    promoted = { sha: plan?.sha, digest: plan?.digest, operation: plan && promotingOperation(plan) };
    restored = { ...plan?.previous, operation: plan && rollbackOperation(plan) };
    const seal = record.releaseVerification;
    if (!plan || seal?.settle !== 'deferred' || seal.task_id !== plan.task_id || seal.epoch !== plan.approval_epoch ||
        seal.attempt_id !== plan.approval_attempt_id || seal.evidence?.sha !== plan.sha ||
        seal.evidence?.subject_digest !== plan.subject_digest) {
      throw new ReleaseDenied('release_seal_mismatch');
    }
    const beginning = record.phase === 'release_ready';
    const previewing = record.phase === 'release_preview';
    if (previewing || pilot !== undefined || record.previewWindow != null || record.previewSubject != null) {
      if (!['readBack', 'promote', 'verify', 'rollback'].every(k => typeof release?.[k] === 'function')) throw new ReleaseDenied('deploy_release_port_missing');
      const request = previewRequest({ pilot, pilotPorts, plan, baseSha, visual: seal.visual, hasUi: record.contract?.has_ui });
      deployRunner = pilotPorts.runner;
      if (record.previewSubject != null && record.previewSubject !== request.window_id) throw new ReleaseDenied('preview_subject_changed');
      if (previewing || beginning) {
        if (canonicalDigest(question?.checkpoint?.release) !== canonicalDigest(releaseQuestionDetails(plan))) throw new ReleaseDenied('release_approval_scope_mismatch');
        await authorizeEffect();
        if (!record.previewSubject) await save({ previewSubject: request.window_id });
        const { receipt, decision } = await inspectPreview(request, pilotPorts, record.previewWindow, gate.now());
        if (record.previewDecision && record.previewDecision !== decision) throw new ReleaseDenied('preview_decision_changed');
        await save({ previewSubject: request.window_id, previewWindow: receipt, previewDecision: decision });
        if (!decision) return visible();
        if (decision === 'return') return rework ? await rework(request) : stop('preview_return_requires_rework', 'hold');
        if (decision === 'timeout') {
          const protectedEffect = pilot.protectedBranch || record.contract?.labels?.touches_migrations === true ||
            deployRunner.ownerRequired(deployRunner.deploymentForRelease({ plan, greenStamp: seal }));
          if (protectedEffect || pilot.onTimeout !== 'request-signed-approval') return stop('preview_timeout', 'hold');
        }
        if (previewing) {
          if (typeof requestPermission !== 'function') throw new ReleaseDenied('release_approval_unavailable');
          return await requestPermission();
        }
      } else if (record.previewWindow?.window_id !== request.window_id || !['accept', 'timeout'].includes(record.previewDecision)) {
        throw new ReleaseDenied('preview_decision_missing');
      }
    }
    approval = approvalAt(beginning ? gate.now() : record.releaseApproval?.approved_at);
    if (!beginning && canonicalDigest(approval) !== canonicalDigest(record.releaseApproval)) {
      throw new ReleaseDenied('release_approval_scope_mismatch');
    }
    if (!beginning && (record.intent?.kind !== INTENT[record.phase] || record.intent.epoch !== epoch ||
        record.intent.attemptId !== attemptId ||
        (record.intent.kind === 'promote' && record.intent.operation !== promoted.operation) ||
        (record.intent.kind === 'rollback' && record.intent.operation !== restored.operation))) {
      throw new ReleaseDenied('release_intent_mismatch');
    }
    if (deployRunner !== undefined) {
      if (!isDeployRunner(deployRunner)) throw new ReleaseDenied('deploy_runner_invalid');
      deployDeployment = deployRunner.deploymentForRelease({ plan, greenStamp: seal });
      if (record.contract?.labels?.touches_migrations === true || deployRunner.ownerRequired(deployDeployment)) {
        throw new ReleaseDenied('deploy_owner_required');
      }
    }
  } catch (cause) {
    return stop(cause instanceof ReleaseDenied ? cause.code : 'release_approval_invalid',
      ['release_ready', 'release_preview'].includes(record.phase) ? 'hold' : 'uncertain');
  }

  // Recheck mutable operator inputs/worktree and the native epoch, not only
  // the old signed answer. Expiry gates the promotion, not its cleanup.
  async function authorizeEffect(freshApproval = false) {
    if (!await gate.canResume({ stage: 'claimed', question, threadId: record.threadId, contract: record.contract })) {
      throw new ReleaseDenied('release_context_changed');
    }
    if (!await leaseAlive()) throw new ReleaseDenied('release_epoch_lost');
    if (freshApproval) approvalAt(gate.now());
  }

  async function readExpected(expected) {
    try { return matches(await release.readBack(plan), expected); } catch { return false; }
  }

  async function reconcilePromotion() {
    if (!await readExpected(promoted)) return stop('release_promotion_unconfirmed');
    await save({ phase: 'release_smoke', reason: null,
      receipt: { kind: 'promotion', observed: promoted } });
    return visible();
  }

  async function reconcileSettlement(blocked, evidence) {
    const live = await board.lookup(taskId).catch(() => null);
    if (live?.epoch !== epoch) return stop('release_board_settlement_unconfirmed');
    if (blocked && live.state === 'blocked' && live.blocked?.reason === blockReason) {
      return stop('release_rolled_back', 'hold');
    }
    if (!blocked && live.state === 'completed' && live.result != null &&
        canonicalDigest(live.result) === canonicalDigest(evidence)) {
      await save({ phase: 'done', reason: null, receipt: { kind: 'deployed', evidence } });
      return visible();
    }
    return stop('release_board_settlement_unconfirmed');
  }

  const deployedEvidence = { schema: 'darkfactory.release-receipt.v1', ...resumed,
    finish: 'deployed', sha: plan.sha, digest: plan.digest, target: plan.target, target_digest: plan.target_digest,
    subject_digest: plan.subject_digest, approval_digest: canonicalDigest(approval),
    promotion: promoted.operation, readback: plan.digest, smoke: 'pass' };

  async function complete(proof) {
    if (proof?.ok !== true || !sameVersion(proof, promoted)) throw new ReleaseDenied('release_smoke_proof_invalid');
    await save({ phase: 'release_completing', releaseResult: deployedEvidence,
      intent: { kind: 'release_complete', epoch, attemptId } });
    await authorizeEffect();
    try { await board.complete(taskId, epoch, deployedEvidence); }
    catch { /* Native read-back below distinguishes confirmation from uncertainty. */ }
    return reconcileSettlement(false, deployedEvidence);
  }

  async function reconcileRollback() {
    if (!await readExpected(restored)) return stop('release_rollback_unconfirmed');
    const probe = await release.verify(plan, restored, async proof => {
      if (proof?.ok !== true || !sameVersion(proof, restored)) throw new ReleaseDenied('release_rollback_proof_invalid');
      await save({ phase: 'release_blocking',
        receipt: { kind: 'rolled_back', ...resumed, subject_digest: plan.subject_digest,
          approval_digest: canonicalDigest(approval), observed: restored, smoke: proof.ok },
        intent: { kind: 'release_block', epoch, attemptId, blockText: blockReason } });
      await authorizeEffect();
      try { await board.block(taskId, epoch, blockReason); }
      catch { /* Reconcile native hold without another block. */ }
    });
    if (!probe.ok) return stop('release_rollback_smoke_red');
    return reconcileSettlement(true);
  }

  async function speed(stage) {
    const result = await pairedBudget({ baseSha, sha: plan.sha, target: plan.target }, stage, pilotPorts.measure);
    await save({ speedBudget: { ...record.speedBudget, [stage]: result } });
    return result.status;
  }

  async function rollback(reason) {
    blockReason = rollbackMessage(reason);
    await save({ phase: 'release_rolling_back', reason, rollbackReason: reason,
      intent: { kind: 'rollback', operation: restored.operation, epoch, attemptId } });
    try { await release.rollback(plan, authorizeEffect); }
    catch { /* Read-back is the only way to credit the rollback. */ }
    return reconcileRollback();
  }

  try {
    switch (record.phase) {
      case 'release_ready':
        await authorizeEffect(true);
        if (pilot) {
          const status = await speed('pre');
          if (!['improvement', 'pass'].includes(status)) return stop(`speed_${status}`, 'hold');
          await authorizeEffect(true);
        }
        await save({ phase: 'release_promoting', releaseApproval: approval,
          intent: { kind: 'promote', operation: promoted.operation, epoch, attemptId } });
        try { await release.promote(plan, () => authorizeEffect(true)); }
        catch { /* A lost response does not permit another promote. */ }
        return reconcilePromotion();
      case 'release_promoting':
        return reconcilePromotion();
      case 'release_smoke': {
        await authorizeEffect();
        // The lock is held across positive read-back/smoke and native complete.
        // If the check throws (as opposed to known red) never guess or roll back.
        if (pilot && !['rolling_back', 'rolled_back'].includes(record.deployTrain?.phase)) {
          if (!await readExpected(promoted)) return stop('release_promotion_unconfirmed');
          const status = await speed('post');
          if (status === 'undetermined') return stop('speed_undetermined', 'hold');
          if (status === 'regression' || status === 'output_mismatch') return await rollback(`speed_${status}`);
        }
        if (deployRunner !== undefined) {
          const outcome = await deployRunner.run({
            deployment: deployDeployment,
            state: record.deployTrain,
            port: {
              readLiveSha: async () => (await release.readBack(plan)).sha,
              verify: (_deployment, onGreen) => release.verify(plan, promoted, onGreen),
              rollback: () => release.rollback(plan, authorizeEffect),
            },
            persist: async deployTrain => save({ deployTrain }),
            authorize: authorizeEffect,
            onVerified: complete,
          });
          if (outcome.status === 'deployed') return visible();
          if (outcome.status === 'repair_pending' || outcome.status === 'repair_waiting') return visible();
          if (outcome.status === 'rolled_back') return await reconcileRollback();
          throw new ReleaseDenied('deploy_train_outcome_invalid');
        }
        const probe = await release.verify(plan, promoted, complete);
        if (probe.ok) return visible();
        return await rollback('release_smoke_red');
      }
      case 'release_rolling_back':
        return await reconcileRollback();
      case 'release_blocking':
        return reconcileSettlement(true);
      case 'release_completing':
        if (canonicalDigest(record.releaseResult) !== canonicalDigest(deployedEvidence)) return stop('release_receipt_mismatch');
        return reconcileSettlement(false, deployedEvidence);
      default:
        throw new ReleaseDenied('release_phase_invalid');
    }
  } catch (cause) {
    return stop(cause instanceof ReleaseDenied ? cause.code : 'release_effect_unconfirmed');
  }
}
