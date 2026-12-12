import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createQuestion, questionBlockText } from './question-gate.mjs';
import { advanceQuestion, QUESTION_PHASES } from './question-resume.mjs';
import { createReleasePackage, releaseQuestionDetails, ReleaseDenied } from './release-contract.mjs';
import { advanceRelease, RELEASE_PHASES } from './release-flow.mjs';
import { roundGate, roundSignature, effectiveL2ReworkLimit, l2ReworkLimitExceeded } from './worker-selector.mjs';
import { partitionFindingsBySeverity, verbatimOwnerRequestBlock } from './review-policy.mjs';
import { splitVerdict } from './review-runner.mjs';
import { judgeOwnerQuestion, scopeExpansionApproval } from './owner-twin.mjs';
import { loadSdk } from './sdk.mjs';
import { isFreshLaunchId, isWorkerThreadId } from './worker-runtime.mjs';
import { PilotDenied } from './pilot-gate.mjs';
import { isTransientBoardError } from './native-board.mjs';
import { checkScopeFence, safeScopeExpansion, scopeExpansionAction, validateScopeExpansionRequest, validateSubmissionNotes } from './scope-fence.mjs';
import { readWorkerCheckpoint } from './checkpoint.mjs';
import { classifyTransientFailure, MAX_COOLDOWN_MS, MAX_TRANSIENT_RECOVERIES } from './transient-recovery.mjs';
import { runPreflight } from './preflight.mjs';
import { classifyFailureAction } from './failure-taxonomy.mjs';

export { classifyFailureAction };

const TERMINAL = new Set(['done', 'hold', 'uncertain', 'lease_lost']);
const IN_FLIGHT = new Set(['claiming', 'launching', 'checking', 'returning', 'blocking', 'resuming', 'reclaiming']);
const PHASE_LABELS = Object.freeze({
  claiming: 'Claiming task',
  launching: 'Launching worker',
  checking: 'Checking candidate',
  returning: 'Returning feedback',
  hold: 'On hold',
  done: 'Done',
});
const STAGE_LABELS = Object.freeze({
  scope: 'Checking Scope Fence',
  tamper: 'Checking Tamper',
  l1: 'Checking L1',
  l2: 'Reviewing L2',
  arbiter: 'Reviewing Arbiter',
});
const makeCheckpoint = (text, source, phase) => ({ text, source, phase, updatedAt: new Date().toISOString() });
const shaRE = /^[a-f0-9]{40}$/;
const NOTES_REWORK_DIRECTIVE = 'submission.json notes invalid (must be an array of at most 10 non-empty strings, each <= 200 chars); shorten or omit notes and resubmit the same candidate_sha';
const MAX_FORMAT_REWORKS = 2;
const confirmedThreadId = value => isWorkerThreadId(value);
const twinAuthoritative = t => t?.outcome === 'RESOLVED' && t.mode === 'live' && Boolean(t.citation?.source_id);
const twinFeedbackEvidence = ({ citation }) => ({ citation: {
  quote: citation.verbatim_quote, id: citation.source_id, date: citation.date,
} });

// Верхняя граница подряд идущих транзитных сбоев обновления аренды, после
// которой попытка всё же переводится в lease_lost: сеть/5xx не доказывают
// потерю захвата, но и бесконечного ожидания восстановления Board нет —
// реальное истечение аренды наступает раньше либо срабатывает эта граница.
export const MAX_TRANSIENT_LEASE_FAILURES = 5;

// Контракт приёмки, который карточка обязана нести в метках для захвата из очереди:
// разрешённый профиль, identity репозитория и валидные хэши спеки/политики.
const CONTRACT_LABELS = ['profile_id', 'repo_id', 'spec_digest', 'policy_digest'];

// Проекция находки критика на whitelist validateAttempt (#1670): критик волен
// вернуть любые ключи/значения — в verification.prior_findings уходят только
// примитивные поля приёмки, violates_dod переносится в dod_violation, строки
// обрезаются до 2000 символов.
const PRIOR_FINDING_KEYS = ['file', 'line', 'input', 'expected', 'actual', 'freq',
  'frequency', 'harm', 'severity', 'dod_violation', 'red_sha', 'green_sha'];

function projectPriorFinding(f) {
  const out = {};
  if (f !== null && typeof f === 'object' && !Array.isArray(f)) {
    for (const k of PRIOR_FINDING_KEYS) {
      const v = f[k];
      if (v === undefined) continue;
      if (v === null || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
      else if (typeof v === 'string') out[k] = v.slice(0, 2000);
    }
    if (out.dod_violation === undefined && typeof f.violates_dod === 'boolean') {
      out.dod_violation = f.violates_dod;
    }
  }
  return out;
}

// Та же закрытая форма спора, что validateSubmission приёмки: объект с тремя
// непустыми строковыми полями. Невалидный спор не закрепляется в записи —
// приёмка отклоняет такую сдачу на первичной проверке до любого восстановления.
function validSubmissionDispute(d) {
  return d !== null && typeof d === 'object' && !Array.isArray(d) &&
    ['finding_ref', 'justification', 'spec_evidence'].every(
      k => typeof d[k] === 'string' && d[k].trim().length > 0);
}

// Валидированные заметки сдачи в закрытой санитизированной форме либо
// undefined: невалидные notes приёмка отклоняет на первичной проверке,
// в долговременную запись попытки они не попадают никогда.
function validatedSubmissionNotes(notes) {
  if (notes === undefined) return undefined;
  try {
    return validateSubmissionNotes(notes);
  } catch {
    return undefined;
  }
}

function isAllowlist(a) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return false;
  if (typeof a.owner !== 'string' || !a.owner) return false;
  const { key, value } = a.label ?? {};
  if (typeof key !== 'string' || !key || typeof value !== 'string' || !value) return false;
  if (a.required !== undefined &&
      (!Array.isArray(a.required) || !a.required.every(item => typeof item === 'string' && item))) return false;
  if (a.repoId !== undefined && (typeof a.repoId !== 'string' || !a.repoId)) return false;
  return true;
}

// Задача маршрута либо захардкожена (совместимость с P0-пилотом и ручными маршрутами),
// либо берётся из очереди по allowlist оператора. Остальные поля закреплены в обоих режимах.
function checkRoute(r) {
  if (!r || !shaRE.test(r.base ?? '') || !r.worktree?.startsWith('/') || !r.policyVersion ||
      !r.checkProfile || !['verified', 'deployed'].includes(r.finish)) {
    throw new Error('A trusted, enrolled route is required');
  }
  if (!/^[1-9][0-9]{0,14}$/.test(r.taskId ?? '') && !isAllowlist(r.allowlist)) {
    throw new Error('A trusted, enrolled route is required');
  }
  if (r.maxL2ReworkRounds !== undefined &&
      (!Number.isSafeInteger(r.maxL2ReworkRounds) || r.maxL2ReworkRounds < 1)) {
    throw new Error('A trusted, enrolled route is required');
  }
}

// Фильтр claimReady: канал закреплён адаптером, остальное — allowlist маршрута.
// Контрактные метки обязательны всегда, профиль карточки сверяется с профилем маршрута:
// неполный или чужой контракт даёт 0-эффектный захват (null).
// Эффективный policyDigest маршрута, когда закреплён, — часть фильтра допуска:
// карточка с чужим policy_digest не захватывается этим слотом, даже если
// остальной контракт совпадает.
function queueFilter(route) {
  return {
    owner: route.allowlist.owner,
    label: route.allowlist.label,
    finish: route.finish,
    profileId: route.checkProfile,
    required: [...new Set([...CONTRACT_LABELS, ...(route.allowlist.required ?? [])])],
    ...(route.allowlist.repoId !== undefined ? { repoId: route.allowlist.repoId } : {}),
    ...(typeof route.policyDigest === 'string' ? { policyDigest: route.policyDigest } : {}),
  };
}

function contractOf(labels) {
  const pinnedLabels = Object.fromEntries([
    ...['requires_lean', 'requires_colab', 'touches_migrations', 'pr_ci_red', 'test_first']
      .map(key => [key, labels?.[key] === 'true' ? true : labels?.[key] === 'false' ? false : undefined]),
    ['has_ui', labels?.has_ui === 'true' ? true : labels?.has_ui === 'false' ? false : undefined],
    ['domain', typeof labels?.domain === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(labels.domain)
      ? labels.domain : undefined],
    // Класс размера карточки для scorecard-роутинга (S/M/L): каноническая
    // lowercase-форма проходит whitelist validateAttempt приёмки, а
    // normalizeSize роутинга приводит её обратно к S/M/L вместо unknown.
    // Неканоничное значение не закрепляется — поведение прежнее ('unknown').
    ['size', typeof labels?.size === 'string' && /^[smlSML]$/.test(labels.size)
      ? labels.size.toLowerCase() : undefined],
  ].filter(([, value]) => value !== undefined));
  const hasAllowedPaths = typeof labels?.allowed_paths === 'string' && labels.allowed_paths.length > 0;
  if (hasAllowedPaths) pinnedLabels.allowed_paths = labels.allowed_paths;
  return {
    repo_id: labels?.repo_id,
    ...(labels?.verbatim_request_id ? { verbatim_request_id: labels.verbatim_request_id } : {}),
    spec_digest: labels?.spec_digest,
    ...(labels?.expected_base_sha !== undefined ? { expected_base_sha: labels.expected_base_sha } : {}),
    policy_digest: labels?.policy_digest,
    fixtures_digest: typeof labels?.fixtures_digest === 'string' ? labels.fixtures_digest : null,
    // Явный L1-выбор оператора при постановке — контрактная метка:
    // контроллер обязан применить именно её, а не свой дефолт repo_id.
    // Значение передаётся без приведения: заданное нестроковое значение
    // обязано быть отклонено fail-closed на приёмке, а не трактоваться
    // как отсутствие метки.
    l1_profile: labels?.l1_profile,
    // Метка has_ui карточки может только ВКЛЮЧИТЬ L3; 'false' не выключает
    // обязательный profile.has_ui — решение остаётся у оператора.
    has_ui: labels?.has_ui === 'true' ? true : undefined,
    // Категория рутинной работы для policy-driven auto-approve (#1745):
    // контрактная метка карточки, не слово воркера.
    category: typeof labels?.category === 'string' ? labels.category : undefined,
    ...(hasAllowedPaths ? { allowed_paths: labels.allowed_paths } : {}),
    // Декларируемые предикаты skillPicker из меток карточки: boolean-метки
    // нормализуются 'true'/'false' → boolean, domain — id-строкой.
    labels: pinnedLabels,
  };
}

function attemptOf(record, route) {
  const attempt = { task_id: record.taskId ?? route.taskId, attempt_id: record.attemptId, epoch: record.epoch,
    bb_thread_id: record.threadId, worktree: route.worktree, base_sha: route.base,
    check_profile: route.checkProfile, finish: route.finish };
  // Фактический исполнитель — executor; при восстановлении после lost spawn
  // известна только закреплённая первичная модель триады.
  attempt.executor = record.executor ?? record.triad?.worker;
  // Закреплённая триада попытки (Board #1263): spawn, L2-критик, арбитраж
  // и seal работают на одной тройке на всех тиках и после рестарта.
  if (record.triad !== undefined) attempt.triad = record.triad;
  if (record.contract) {
    attempt.repo_id = record.contract.repo_id;
    attempt.spec_digest = record.contract.spec_digest;
    attempt.policy_digest = record.contract.policy_digest;
    attempt.fixtures_digest = record.contract.fixtures_digest ?? null;
    if (record.contract.l1_profile !== undefined) attempt.l1_profile = record.contract.l1_profile;
    if (record.contract.has_ui !== undefined) attempt.has_ui = record.contract.has_ui;
    if (record.contract.category !== undefined) attempt.category = record.contract.category;
    if (record.contract.allowed_paths !== undefined) attempt.allowed_paths = record.contract.allowed_paths;
    if (record.contract.labels !== undefined) {
      attempt.labels = Object.fromEntries(Object.entries(record.contract.labels)
        .filter(([key]) => key !== 'allowed_paths'));
    }
    if (typeof record.contract.specText === 'string') attempt.specText = record.contract.specText;
  }
  if (record.cardAllowedPaths !== undefined) attempt.allowed_paths = record.cardAllowedPaths;
  if (record.scopeAdditions?.length) attempt.scopeAdditions = record.scopeAdditions;
  return attempt;
}

// Project Teamlead consumes authenticated SPLIT posts in <repo>/requests. The
// enrolled route.teamlead pins owner_actor and arbiter_actor (as on the intake
// watcher); it grants no identity. Use the existing controller's Board session.
// All writes have replay-safe identity: the post ID or the native claim fence.
async function advanceSplit({ route, record, handle, leaseAlive, save, visible }) {
  const { taskId, epoch, token, contract, split } = record;
  const policy = route.teamlead;
  const channel = `${route.repoId}/requests`;
  const uncertain = async reason => { await save({ phase: 'uncertain', reason }); return visible(); };
  try {
    if (!policy?.arbiter_actor || !policy.owner_actor || policy.arbiter_actor === policy.owner_actor ||
        !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(route.repoId ?? '') || contract?.repo_id !== route.repoId ||
        !/^[1-9]\d{0,14}$/.test(contract.verbatim_request_id ?? '')) return uncertain('split_route_unconfirmed');
    const client = handle ?? (process.env.BOARD_URL && loadSdk().board());
    if ((await client?.me())?.actor !== policy.arbiter_actor) return uncertain('split_actor_unconfirmed');
    const parent = (await client.thread(taskId, { limit: 1 })).message;
    if (parent?.id !== taskId || parent.deleted || parent.task?.epoch !== epoch || parent.labels?.repo_id !== route.repoId ||
        ['spec_digest', 'policy_digest', 'allowed_paths', 'verbatim_request_id'].some(k => parent.labels[k] !== contract[k]) ||
        parent.text !== contract.specText ||
        createHash('sha256').update(parent.text).digest('hex') !== contract.spec_digest) return uncertain('split_card_changed');
    const finish = async requestId => {
      // `done` ends the controller attempt, not a verified candidate. No SHA
      // projection, verified ref, dependent release, or acceptance receipt.
      await save({ phase: 'done', reason: 'superseded_by_split', sha: null,
        receipt: { kind: 'superseded', request_id: requestId, candidate_sha: record.sha } });
      return visible();
    };
    const superseded = id => `superseded_by_split: ${channel}#${id}`;
    if (record.splitRequestId && parent.task.state === 'failed' && parent.task.reason === superseded(record.splitRequestId)) {
      return finish(record.splitRequestId);
    }
    const root = (await client.thread(contract.verbatim_request_id, { limit: 1 })).message;
    if (root?.id !== contract.verbatim_request_id || root.channel !== channel || root.by?.actor !== policy.owner_actor ||
        root.re !== null || root.deleted || root.editedAt || !parent.text.endsWith(verbatimOwnerRequestBlock({
          verbatim_request_id: root.id, verbatim_owner_quote: root.text }))) return uncertain('split_request_changed');
    if (!await leaseAlive()) return uncertain('split_lease_unconfirmed');
    let requestId = record.splitRequestId;
    if (!requestId) {
      const text = JSON.stringify({ to: 'Project Teamlead', original_card: taskId, allowed_paths: contract.allowed_paths,
        ...split }).replaceAll('@', '＠'); // planning text must not notify arbitrary actors
      const posted = await client.post(channel, { text, noSync: true, id: `split-${record.attemptId}`,
        labels: { decision: 'SPLIT', verbatim_request_id: root.id } });
      if (typeof posted?.id !== 'string' || !/^[1-9]\d{0,14}$/.test(posted.id) || posted.by?.actor !== policy.arbiter_actor ||
          posted.channel !== channel || posted.text !== text || posted.labels?.decision !== 'SPLIT' ||
          posted.labels.verbatim_request_id !== root.id) return uncertain('split_post_unconfirmed');
      requestId = posted.id;
      await save({ splitRequestId: requestId });
    }
    if (!await leaseAlive()) return uncertain('split_lease_unconfirmed');
    // Native cancel is owner-only and has no epoch fence. End this exact claim
    // unsuccessfully instead; unlike complete(), fail() cannot unlock dependents.
    const reason = superseded(requestId);
    const ended = await client.tasks.held(taskId, { epoch, token }).fail(reason);
    if (ended?.id !== taskId || ended.task?.epoch !== epoch || ended.task.state !== 'failed' ||
        ended.task.reason !== reason) return uncertain('split_supersession_unconfirmed');
    return finish(requestId);
  } catch (error) {
    // A transport interruption can be retried from the intent: post is keyed,
    // and the exact observed failed-task receipt reconciles a lost settle reply.
    if (isTransientBoardError(error)) return visible();
    return uncertain('split_handoff_unconfirmed');
  }
}

// One serialized tick. Board keeps the work queue; state records only effects of this attempt.
// Unconfirmed external effects never become another spawn, tell or settle on restart.
// workerSelector (опционально, обратная совместимость) реализует политику выбора
// исполнителя, кросс-семейственную триаду и содержательный арбитраж (спека §4).
async function deliverReworkFeedback({
  fresh, packet, workerRuntime, record, attempt, submission, feedbackId, turnSeq,
  save, leaseAlive, lostLease, reconcileInFlight, confirmedThreadId,
}) {
  const launchFresh = async request => {
    const launched = await workerRuntime.freshRework?.(request).catch(() => null);
    if (!confirmedThreadId(launched?.threadId)) return reconcileInFlight();
    await save({ phase: 'working', threadId: launched.threadId, turnSeq: 0,
      resumedWithoutWorker: false, receipt: { kind: 'feedback', feedbackId, fresh: true } });
    return null;
  };
  if (fresh) return launchFresh(packet);
  const sent = await workerRuntime.feedback(packet).catch(() => null);
  if (sent?.confirmed) {
    await save({ phase: 'working', receipt: { kind: 'feedback', feedbackId } });
    return null;
  }
  if (sent?.notStarted !== true || typeof workerRuntime.freshRework !== 'function' ||
      typeof workerRuntime.reconcileFeedback !== 'function') return reconcileInFlight();
  const reconciled = await workerRuntime.reconcileFeedback({
    attempt, feedbackId, threadId: record.threadId, afterSeq: turnSeq,
  }).catch(() => null);
  if (!await leaseAlive()) return lostLease();
  if (reconciled?.status === 'delivered') {
    await save({ phase: 'working', receipt: { kind: 'feedback', feedbackId, confirmed: 'reconciled' } });
    return null;
  }
  if (reconciled?.status !== 'empty') return reconcileInFlight();
  const launchId = randomBytes(16).toString('hex');
  await save({ phase: 'returning', feedbackId,
    intent: { kind: 'fresh_rework', launchId, attemptId: record.attemptId, epoch: attempt.epoch,
      feedbackId, sha: submission.candidate_sha, turnSeq } });
  return launchFresh({ ...packet, launchId, stoppedOnly: true });
}

function isPlainPreflightObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizePreflightResult(raw) {
  if (!isPlainPreflightObject(raw) || typeof raw.ok !== 'boolean') {
    return {
      ok: false,
      errorCode: 'preflight_failed',
      detail: 'malformed preflight result',
      checks: [],
      selectedFallbackSeats: [],
      durationMs: 0,
    };
  }
  const errorCode = raw.ok
    ? null
    : (typeof raw.errorCode === 'string' && raw.errorCode.trim() ? raw.errorCode.trim() : 'preflight_failed');
  return {
    ok: raw.ok,
    errorCode,
    detail: typeof raw.detail === 'string' ? raw.detail : null,
    checks: Array.isArray(raw.checks) ? raw.checks : [],
    selectedFallbackSeats: Array.isArray(raw.selectedFallbackSeats) ? raw.selectedFallbackSeats : [],
    durationMs: typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) ? raw.durationMs : 0,
  };
}

async function executePreflightPort({ preflight, preflightConfig, route, attempt }) {
  const hasPort = preflight !== undefined && preflight !== null && preflight !== false;
  const hasConfig = preflightConfig !== undefined && preflightConfig !== null && preflightConfig !== false;
  if (!hasPort && !hasConfig) return null;

  const baseInput = {
    worktree: route.worktree,
    baseSha: route.base,
    ...(isPlainPreflightObject(preflightConfig) ? preflightConfig : {}),
  };

  try {
    if (typeof preflight === 'function') {
      return normalizePreflightResult(await preflight({ ...baseInput, route, attempt }));
    }
    if (isPlainPreflightObject(preflight)) {
      return normalizePreflightResult(await runPreflight({ ...baseInput, ...preflight }));
    }
    if (isPlainPreflightObject(preflightConfig)) {
      return normalizePreflightResult(await runPreflight(baseInput));
    }
    return {
      ok: false,
      errorCode: 'preflight_invalid_input',
      detail: 'preflight port must be a function or plain config object',
      checks: [],
      selectedFallbackSeats: [],
      durationMs: 0,
    };
  } catch (err) {
    return {
      ok: false,
      errorCode: 'preflight_failed',
      detail: err instanceof Error && err.message ? err.message : String(err ?? 'preflight_error'),
      checks: [],
      selectedFallbackSeats: [],
      durationMs: 0,
    };
  }
}

function emitPreflightEvent(eventBus, pf, { attempt, phase }) {
  if (!eventBus || typeof eventBus.emit !== 'function') return;
  eventBus.emit({
    kind: pf.ok ? 'preflight.passed' : 'preflight.failed',
    phase,
    task_id: attempt.task_id,
    attempt_id: attempt.attempt_id,
    epoch: attempt.epoch,
    role: 'preflight',
    reason: pf.ok ? null : pf.errorCode,
    detail: {
      ok: pf.ok,
      errorCode: pf.errorCode,
      detail: pf.detail,
      durationMs: pf.durationMs,
      selectedFallbackSeats: pf.selectedFallbackSeats,
      checksCount: pf.checks.length,
    },
  });
}

function validResumedCandidate(resumed) {
  return resumed?.ok === true && shaRE.test(resumed.candidateSha ?? '') &&
    typeof resumed.threadId === 'string' && resumed.threadId.length > 0;
}

async function tryResumeCandidate({ candidateResume, record, route, workerTrail, save, visible }) {
  if (typeof candidateResume?.prepare !== 'function') return null;
  const resumed = await candidateResume.prepare({
    taskId: record.taskId ?? route.taskId,
    attemptId: record.attemptId,
    epoch: record.epoch,
    baseSha: route.base,
    contract: record.contract,
    allowedPaths: record.cardAllowedPaths ?? record.contract?.allowed_paths ?? null,
  }).catch(() => null);
  if (!validResumedCandidate(resumed)) return null;
  await save({
    phase: 'checking',
    threadId: resumed.threadId,
    sha: resumed.candidateSha,
    turnSeq: 0,
    seenShas: [resumed.candidateSha],
    checkingRecovered: false,
    resumedWithoutWorker: true,
    resumedCount: Number.isSafeInteger(resumed.resumedCount) ? resumed.resumedCount : 1,
    receipt: { kind: 'resume', confirmed: 'candidate_resume', priorReason: resumed.priorReason ?? null },
    ...(workerTrail ?? {}),
  });
  return visible();
}

function isResumeCheckingWake(record) {
  if (record.phase !== 'checking' || record.receipt?.kind !== 'resume') return false;
  return record.receipt.confirmed === 'l2_quota_wake' || record.receipt.confirmed === 'candidate_resume';
}

function requiresFreshRework(result, roundsHistory, record) {
  return (result.reason === 'review_verdict:REVIEW_BLOCKED' && roundsHistory.length >= 2) ||
    record.resumedWithoutWorker === true;
}

export async function advance({ route, state, board, worker, bb, submissions, verify, authorize,
  authorizeRecovery, recheckRejectedHandoff, workerSelector, mutants, questionGate, release, pilotPorts, decisionLedger, eventBus, splitBoard,
  scopeJudge, auditScopeGrant,
  preflight, preflightConfig, candidateResume,
  checkpointInbox, recoverInterruptedChecking = false, workingTimeoutMs, workerIdleTimeoutMs = 20 * 60_000,
  workerMaxRoundWallMs = workingTimeoutMs === undefined ? 180 * 60_000 : workingTimeoutMs,
  readWorktreeProgress, now = Date.now }) {
  const workerRuntime = worker ?? bb;
  checkRoute(route);
  // Wall-clock and idle budgets of one writer round are operator policy.
  // Every supplied duration is validated before the first effect; the legacy
  // wall override remains accepted as workerMaxRoundWallMs by default.
  for (const duration of [workingTimeoutMs, workerIdleTimeoutMs, workerMaxRoundWallMs]) {
    if (duration !== undefined && (!Number.isSafeInteger(duration) || duration <= 0)) {
      throw new Error('A trusted, enrolled route is required');
    }
  }
  if (typeof authorize !== 'function') throw new Error('Route admission is required');
  const hazards = mutants ?? {};
  const binding = createHash('sha256').update(JSON.stringify(route)).digest('hex');
  let record = await state.load();
  if (record && record.binding !== binding) throw new Error('The enrolled route changed');
  let lastEmittedPhase = record?.phase;
  // Fail-open события фаз для Control Room (V2-3): bus необязателен, его
  // отсутствие и любая ошибка доставки не влияют на WAL и тик.
  const emitPhase = () => {
    if (!record?.phase || record.phase === lastEmittedPhase) return;
    const phase = record.phase;
    lastEmittedPhase = phase;
    const attempt = attemptOf(record, route);
    const kind = phase === 'awaiting_answer' ? 'question_blocked'
      : record.reason === 'superseded_by_split' ? 'phase'
      : phase === 'done' ? 'completed'
      : TERMINAL.has(phase) ? phase
      : 'phase';
    eventBus?.emit({ kind, phase, task_id: attempt.task_id, attempt_id: attempt.attempt_id,
      epoch: attempt.epoch, reason: record.reason ?? null, role: 'controller',
      detail: { threadId: record.threadId ?? null, sha: record.sha ?? null,
        ...((['cooldown_wait', 'resuming', 'reclaiming'].includes(phase)) ? {
          workerStoppedEvidence: record.workerStoppedEvidence === true,
          transientRecoveries: Number.isSafeInteger(record.transientRecoveries) ? record.transientRecoveries : 0,
        } : {}) } });
  };
  const emitCheckpoint = checkpoint => {
    if (!record?.phase || !checkpoint) return;
    const attempt = attemptOf(record, route);
    if (!attempt.attempt_id) return;
    eventBus?.emit({ kind: 'checkpoint', phase: record.phase, task_id: attempt.task_id,
      attempt_id: attempt.attempt_id, epoch: attempt.epoch, role: 'controller', checkpoint });
  };
  const emitTransientRecovery = detail => {
    if (!record?.taskId && !route?.taskId) return;
    const attempt = attemptOf(record, route);
    eventBus?.emit({ kind: 'transient_recovery',
      phase: detail.phase ?? record?.phase ?? null,
      attempt: detail.attempt ?? null, maxAttempts: detail.maxAttempts ?? null,
      reason_code: detail.reason_code ?? null, outcome: detail.outcome ?? null,
      task_id: attempt.task_id, attempt_id: attempt.attempt_id, epoch: attempt.epoch,
      detail });
  };

  const save = async patch => {
    const prior = record;
    record = patch === null ? null : { ...prior, ...patch };
    if (record) {
      const receipt = patch.receipt;
      if (patch.phase === 'working' && receipt && typeof receipt === 'object') {
        const at = now();
        const token = receipt.kind === 'spawn' ? `spawn:${record.attemptId}`
          : receipt.kind === 'feedback' && typeof receipt.feedbackId === 'string' ? `feedback:${receipt.feedbackId}`
          : null;
        if (token && token !== prior?.roundToken) {
          Object.assign(record, { roundToken: token, roundWorkingSince: at,
            lastWorkerProgressAt: at, progressTail: null, progressTree: null,
            progressTurn: null, cooldownElapsedMs: 0, roundWorkerElapsedMs: null });
        }
        if (receipt.kind === 'resume') {
          Object.assign(record, { lastWorkerProgressAt: at, progressTurn: null });
        }
      }
      if (prior?.phase === 'working' && record.phase === 'checking' &&
          Number.isFinite(record.roundWorkingSince)) {
        const at = now();
        record.roundWorkerElapsedMs = Math.max(0, at - record.roundWorkingSince -
          (record.cooldownElapsedMs ?? 0));
      }
    }
    let publish = null;
    if (record?.phase && (record.phase !== prior?.phase || !record.checkpoint)) {
      const phase = record.phase;
      const text = phase === 'working' ? `Working round ${1 + (record.seenShas?.length ?? 0)}` :
        PHASE_LABELS[phase] ?? phase.replaceAll('_', ' ');
      publish = makeCheckpoint(text, 'controller', phase);
      record.checkpoint = publish;
    } else if (patch?.checkpoint) {
      publish = patch.checkpoint;
    }
    await state.save(record);
    if (publish && TERMINAL.has(record.phase)) emitCheckpoint(publish);
    emitPhase();
    if (publish && !TERMINAL.has(record.phase)) emitCheckpoint(publish);
  };
  const updateCheckpoint = async (text, source, extra = null) => {
    const prev = record.checkpoint;
    if (prev?.phase === record.phase && prev.source === source && prev.text === text &&
        Date.now() - Date.parse(prev.updatedAt) < 5000) {
      if (extra) await save(extra);
      return;
    }
    await save({ ...(extra ?? {}), checkpoint: makeCheckpoint(text, source, record.phase) });
  };
  const reportStage = async id => {
    if (record?.phase !== 'checking' || !Object.hasOwn(STAGE_LABELS, id)) return;
    await updateCheckpoint(STAGE_LABELS[id], 'controller');
  };
  const visible = () => ({ phase: record.phase, attemptId: record.attemptId,
    epoch: record.epoch, threadId: record.threadId, reason: record.reason, sha: record.sha,
    ...(record.question ? { question_id: record.question.question_id } : {}),
    ...(record.preflightFallbackSeats?.length ? { selectedFallbackSeats: record.preflightFallbackSeats } : {}) });

  // Долговечный WAL: перед spawn/feedback/block пишется intent, после
  // подтверждения — receipt. Рестарт с IN_FLIGHT записью никогда не повторяет
  // эффект вслепую: сначала детерминированная сверка с внешним миром.
  const leaseAlive = async () => {
    try {
      await board.adopt(record.taskId ?? route.taskId, { epoch: record.epoch, token: record.token });
      const proof = await board.verifyHeld(record.taskId ?? route.taskId, record.epoch);
      return proof.epoch === record.epoch;
    } catch {
      return false;
    }
  };
  const lostLease = async () => {
    await save({ phase: 'lease_lost', reason: 'no_verified_claim_keep_worktree_reserved' });
    return visible();
  };
  const reconcileInFlight = async quarantineReason => {
    const taskId = record.taskId ?? route.taskId;
    const intent = record.intent;
    const uncertain = async reason => {
      await save({ phase: 'uncertain', reason, receipt: { status: 'unconfirmed' } });
      return visible();
    };
    if (record.phase === 'blocking' && intent?.kind === 'block') {
      // block уже мог достичь Board до обрыва: факт сверяется с карточкой,
      // повторный board.block не отправляется никогда. Совпадения только
      // state==='blocked' мало — причина на карточке обязана быть нашей:
      // либо точный текст эффекта, либо префикс `${intent.reason}:`.
      const looked = await board.lookup(taskId).catch(() => null);
      const cardReason = looked?.blocked?.reason ?? looked?.reason;
      // Только строгое равенство записанного текста эффекта: совпадение
      // префикса при другом содержимом (например, чужой `BB event N`) — не
      // наша блокировка.
      const reasonMatches = typeof intent.blockText === 'string' && intent.blockText.length > 0 &&
        cardReason === intent.blockText;
      if (looked?.state === 'blocked' &&
          (looked.epoch === undefined || looked.epoch === intent.epoch) && reasonMatches) {
        await save({ phase: record.question?.question_id === intent.questionId && intent.questionId
          ? 'awaiting_answer' : 'hold', reason: intent.reason ?? 'blocked',
          receipt: { kind: 'block', confirmed: 'observed' } });
        return visible();
      }
      if (looked?.state === 'blocked') return uncertain('blocking_reason_mismatch');
      return uncertain('block_outcome_unconfirmed');
    }
    if (record.phase === 'launching' && intent?.kind === 'spawn') {
      if (!await leaseAlive()) return lostLease();
      if (typeof workerRuntime.reconcileSpawn !== 'function') {
        return uncertain(quarantineReason ?? 'spawn_outcome_unconfirmed_quarantine');
      }
      const res = await workerRuntime.reconcileSpawn(attemptOf(record, route)).catch(() => null);
      // GUARD:NoDuplicateSpawn — только ровно одно точное совпадение маркера
      // при живой аренде подхватывает тред; empty/ambiguous/ошибка — карантин
      // с сохранением брони worktree и нулём повторных workerRuntime.spawn.
      const confirmed = ['matched', 'found'].includes(res?.status) && confirmedThreadId(res.threadId);
      if (hazards.retrySpawnOnEmpty && !confirmed) {
        try {
          const retried = await workerRuntime.spawn(attemptOf(record, route));
          if (confirmedThreadId(retried?.threadId)) {
            await save({ phase: 'working', threadId: retried.threadId,
              receipt: { kind: 'spawn', threadId: retried.threadId, confirmed: 'unsafe_retry' } });
            return visible();
          }
        } catch { /* fall through to quarantine */ }
      }
      if (!confirmed) return uncertain(quarantineReason ?? 'spawn_outcome_unconfirmed_quarantine');
      if (!await leaseAlive()) return lostLease();
      await save({ phase: 'working', threadId: res.threadId,
        receipt: { kind: 'spawn', threadId: res.threadId, confirmed: 'reconciled' } });
      return visible();
    }
    // Old and replacement workers share a terminal name. Only the new launch
    // label can settle this WAL. Never retry retirement, spawn or delivery.
    if (record.phase === 'returning' && intent?.kind === 'fresh_rework') {
      if (!await leaseAlive()) return lostLease();
      if (!isFreshLaunchId(intent.launchId) || intent.attemptId !== record.attemptId ||
          intent.epoch !== record.epoch || !intent.feedbackId || intent.feedbackId !== record.feedbackId ||
          typeof workerRuntime.reconcileFreshRework !== 'function') return uncertain('fresh_rework_unconfirmed');
      const res = await workerRuntime.reconcileFreshRework({
        attempt: attemptOf(record, route), launchId: intent.launchId,
      }).catch(() => null);
      if (res?.status !== 'found' || !confirmedThreadId(res.threadId) || res.threadId !== record.threadId ||
          res.launchId !== intent.launchId) return uncertain('fresh_rework_unconfirmed');
      if (!await leaseAlive()) return lostLease();
      await save({ phase: 'working', turnSeq: 0, resumedWithoutWorker: false,
        receipt: { kind: 'feedback', feedbackId: intent.feedbackId, fresh: true, confirmed: 'reconciled' } });
      return visible();
    }
    if (record.phase === 'returning' && intent?.kind === 'feedback') {
      if (!await leaseAlive()) return lostLease();
      if (typeof workerRuntime.reconcileFeedback !== 'function') {
        return uncertain('feedback_delivery_unconfirmed');
      }
      const res = await workerRuntime.reconcileFeedback({
        attempt: attemptOf(record, route),
        feedbackId: intent.feedbackId ?? record.feedbackId,
        threadId: record.threadId,
        afterSeq: intent.turnSeq,
      }).catch(() => null);
      if (res?.status !== 'delivered') return uncertain('feedback_delivery_unconfirmed');
      if (!await leaseAlive()) return lostLease();
      await save({ phase: 'working',
        receipt: { kind: 'feedback', feedbackId: intent.feedbackId, confirmed: 'reconciled' } });
      return visible();
    }
    if (record.phase === 'claiming' && (record.taskId === undefined || intent?.kind === 'claim')) {
      if (quarantineReason === 'pilot_stopped' || quarantineReason === 'pilot_route_revoked') {
        return uncertain(quarantineReason);
      }
      // Only a v2 scan is known to be read-only. A legacy unbound claiming
      // record may have lost its reply between the SDK write and the WAL.
      if (!taskId && intent?.kind !== 'scan') return uncertain('claim_target_unknown');
      const looked = taskId ? await board.lookup(taskId).catch(() => null) : null;
      if (!taskId || looked?.state === 'ready') {
        await save(null);
        return { phase: 'idle' };
      }
      if (intent?.kind === 'claim') return uncertain('claim_outcome_unconfirmed');
    }
    // claiming/checking или отсутствующий intent: внешний эффект не доказан.
    return uncertain(`interrupted_${record.phase}`);
  };

  // Единый фактический критик/арбитр для триады: закреплённая триада
  // попытки важнее всего (одна тройка для spawn/L2/арбитража/seal и
  // после рестарта), затем настроенный селектор и маршрут; расхождение
  // route.critic с фактическим — отказ до claim.
  const pinnedTriad = record?.triad;
  const selCritic = workerSelector
    ? (pinnedTriad?.critic ?? workerSelector.critic ?? route.critic ?? workerSelector.DEFAULT_CRITIC) : undefined;
  const selArbiter = workerSelector
    ? (pinnedTriad?.arbiter ?? workerSelector.arbiter ?? route.arbiter ?? workerSelector.DEFAULT_ARBITER) : undefined;
  const criticMismatch = Boolean(workerSelector && route.critic && workerSelector.critic &&
    (route.critic.provider !== workerSelector.critic.provider ||
     route.critic.model !== workerSelector.critic.model ||
     (route.critic.reasoningLevel !== undefined &&
      route.critic.reasoningLevel !== workerSelector.critic.reasoningLevel)));

  // Recovery may only reinterpret a rejected first envelope, never create an attempt.
  const recheck = recheckRejectedHandoff && record?.phase === 'hold' &&
    record.reason === 'invalid_or_stale_submission' && !record.turnSeq && record.seenShas.length === 0;
  if (recheckRejectedHandoff && !recheck) return { phase: 'hold', reason: 'no_rejected_handoff_to_recheck' };
  if (!record) {
    // Кросс-семейственная триада отвергает маршрут до claim, если её нарушает
    // первичный исполнитель; резерв-нарушитель пропускается попыткой.
    if (workerSelector) {
      if (criticMismatch) {
        await save({ binding, phase: 'hold', reason: 'review_profile_mismatch', seenShas: [] });
        return visible();
      }
      try {
        const primary = workerSelector.baseWorker ?? workerSelector.selectWorker({ route })[0];
        workerSelector.assertTriadIndependent(
          { executor: primary, critic: selCritic, arbiter: selArbiter },
          ...(workerSelector.allowSameFamily === true ? [{ allowSameFamily: true }] : []),
        );
      } catch (e) {
        await save({ binding, phase: 'hold',
          reason: `route_triad_violation:${e.reason ?? e.message}`, seenShas: [] });
        return visible();
      }
    }
    if (route.taskId) {
      if ((await board.lookup(route.taskId)).state !== 'ready') return { phase: 'idle' };
    }
    // В queue-режиме у authorize ещё нет карточки — allowlist допуска делает claimReady;
    // вторым аргументом контроллер всегда сообщает известный taskId (в legacy — маршрутный).
    if (!await authorize('ready', route.taskId)) {
      return { phase: 'hold', reason: 'route_not_authorized' };
    }
    await save({ binding, phase: 'claiming', attemptId: randomUUID(),
      ...(route.taskId ? {} : { intent: { kind: 'scan' } }),
      token: randomBytes(32).toString('base64url'), seenShas: [] });
    try {
      let claim;
      let contract;
      if (route.taskId) {
        claim = await board.claim(route.taskId, { token: record.token });
        const original = (await board.labels?.(route.taskId))?.allowed_paths;
        if (original !== undefined) await save({ cardAllowedPaths: original });
      } else {
        const picked = await board.claimReady(queueFilter(route), {
          token: record.token,
          onClaimIntent: taskId => save({ taskId, intent: { kind: taskId === undefined ? 'scan' : 'claim' } }),
        });
        if (!picked) {
          await save(null);
          return { phase: 'idle' };
        }
        claim = picked;
        contract = contractOf(picked.labels);
        if (typeof picked.text === 'string') contract.specText = picked.text;
      }
      if (!Number.isSafeInteger(claim.epoch) || claim.epoch < 1) throw new Error('No native claim epoch');
      await save({ phase: 'launching', taskId: claim.taskId ?? route.taskId, epoch: claim.epoch,
        until: claim.until, ...(contract ? { contract } : {}),
        intent: { kind: 'spawn', attemptId: record.attemptId, epoch: claim.epoch,
          marker: record.attemptId } });
      const blockBeforeSpawn = async (reason, extraState = null) => {
        const blockText = board.blockText?.(record.epoch, reason) ?? reason;
        await save({ phase: 'blocking', ...(extraState ?? {}),
          intent: { kind: 'block', attemptId: record.attemptId, epoch: record.epoch,
            reason, blockText: blockText.slice(0, 1000) } });
        try {
          await board.block(record.taskId, record.epoch, blockText);
          await save({ phase: 'hold', reason, receipt: { kind: 'block' } });
        } catch {
          return reconcileInFlight();
        }
        return visible();
      };
      const expectedBase = contract?.expected_base_sha;
      if (expectedBase !== undefined &&
          (typeof expectedBase !== 'string' || !shaRE.test(expectedBase) || route.base !== expectedBase)) {
        return blockBeforeSpawn('expected_base_sha_mismatch');
      }
      if (!await authorize('claimed', record.taskId)) {
        return blockBeforeSpawn('route_changed_before_spawn');
      }
      const proof = await board.verifyHeld(record.taskId, claim.epoch).catch(() => null);
      if (proof?.epoch !== claim.epoch) {
        await save({ phase: 'lease_lost', reason: 'lease_lost_before_spawn' });
        return visible();
      }
      await board.project?.(record.taskId, claim.epoch, 'claimed');
      const preflightResult = await executePreflightPort({
        preflight,
        preflightConfig,
        route,
        attempt: attemptOf(record, route),
      });
      if (preflightResult !== null) {
        emitPreflightEvent(eventBus, preflightResult, {
          attempt: attemptOf(record, route),
          phase: record.phase,
        });
        if (!preflightResult.ok) {
          return blockBeforeSpawn(preflightResult.errorCode, {
            preflightError: preflightResult.detail,
          });
        }
        if (preflightResult.selectedFallbackSeats.length > 0) {
          await save({ preflightFallbackSeats: preflightResult.selectedFallbackSeats });
        }
      }
      let launched;
      let workerTrail = null;
      if (workerSelector) {
        // Board #1263: триада резолвится ОДИН раз на попытку (pinTriad —
        // динамический routeTriad либо проверенный откат) и закрепляется в
        // записи: те же worker/critic/arbiter обслуживают spawn, L2,
        // арбитраж и seal на всех тиках и после рестарта. Деградация пина —
        // дефолтная триада, не повторное сканирование скоркарда.
        let pinned = null;
        if (typeof workerSelector.pinTriad === 'function') {
          try {
            pinned = await workerSelector.pinTriad({ route, attempt: attemptOf(record, route) });
          } catch {
            // Исключение пина — fail-closed: дефолтный воркер не запускается
            // на недоказанной триаде (ревью #1263 r2).
            return blockBeforeSpawn('route_pin_failed');
          }
        }
        if (pinned?.outcome === 'rejected') {
          // Карточка уже захвачена (claim выполнен до пина): отказ триады без
          // блока оставил бы бесхозный claim до истечения аренды — штатно
          // блокируем с причиной для владельца (#1666 r3).
          const reason = pinned.reason ?? 'route_rejected';
          const blockText = board.blockText?.(record.epoch, reason) ?? reason;
          await save({ phase: 'blocking',
            intent: { kind: 'block', attemptId: record.attemptId, epoch: record.epoch,
              reason, blockText: blockText.slice(0, 1000) } });
          try {
            await board.block(record.taskId, record.epoch, blockText);
            await save({ phase: 'hold', reason, receipt: { kind: 'block' } });
          } catch {
            return reconcileInFlight();
          }
          return visible();
        }
        const attemptCritic = pinned?.critic ?? selCritic;
        const attemptArbiter = pinned?.arbiter ?? selArbiter;
        const attemptPlan = Array.isArray(pinned?.plan) && pinned.plan.length
          ? pinned.plan : workerSelector.selectWorker({ route });
        // Триада закрепляется в записи ДО внешнего spawn: при потерянном
        // ответе reconcileSpawn восстанавливает попытку уже с триадой —
        // worker пишется по факту после выбора исполнителя.
        await save({ triad: { worker: attemptPlan[0], critic: attemptCritic, arbiter: attemptArbiter } });
        const resumedVisible = await tryResumeCandidate({
          candidateResume, record, route, save, visible,
          workerTrail: { executor: attemptPlan[0], triad: { worker: attemptPlan[0], critic: attemptCritic, arbiter: attemptArbiter } },
        });
        if (resumedVisible) return resumedVisible;
        // An unknown launch outcome must not start a second writer.
        const selection = await workerSelector.attemptSpawnWithFallback({
          route, attempt: attemptOf(record, route),
          critic: attemptCritic,
          arbiter: attemptArbiter,
          ...(workerSelector.allowSameFamily === true ? { allowSameFamily: true } : {}),
          plan: attemptPlan,
          probe: typeof workerRuntime.probeAvailability === 'function' ? w => workerRuntime.probeAvailability(w) : undefined,
          // Перед КАЖДЫМ spawn (включая резерв) запись несёт фактического
          // кандидата: worker триады и executor — это запускаемый, иначе
          // reconcileSpawn восстановил бы первичного из плана.
          onBeforeSpawn: worker => save({ executor: worker,
            triad: { worker, critic: attemptCritic, arbiter: attemptArbiter } }),
          spawn: envelope => workerRuntime.spawn(envelope),
          inspectWorktree: typeof workerRuntime.inspectWorktree === 'function'
            ? att => workerRuntime.inspectWorktree(att) : undefined,
        });
        if (selection.outcome === 'uncertain') {
          // Неизвестный исход запуска — тот же случай, что обрыв процесса с
          // незакрытым intent(spawn): сначала сверка, потом карантин.
          await save({ attemptedWorkers: selection.attemptedWorkers });
          return reconcileInFlight('worker_launch_outcome_unknown');
        }
        if (selection.outcome !== 'spawned') {
          return blockBeforeSpawn(selection.reason ?? 'no_available_worker',
            { attemptedWorkers: selection.attemptedWorkers });
        }
        launched = { threadId: selection.threadId };
        workerTrail = { executor: selection.worker, fallbackReason: selection.fallbackReason ?? null,
          attemptedWorkers: selection.attemptedWorkers,
          // Закреплённая триада: worker уточняется по факту (резерв мог
          // подменить первичного), критик и арбитр — из пина выше.
          triad: { worker: selection.worker, critic: attemptCritic, arbiter: attemptArbiter } };
      } else {
        const resumedVisible = await tryResumeCandidate({
          candidateResume, record, route, save, visible, workerTrail: null,
        });
        if (resumedVisible) return resumedVisible;
        launched = await workerRuntime.spawn({ ...attemptOf(record, route), bb_thread_id: undefined });
      }
      if (!confirmedThreadId(launched?.threadId)) throw new Error('No confirmed BB thread');
      // Неизменный якорь старта писателя для фазового бюджета writer: один раз
      // при запуске и никогда не перезаписывается кругами доработки/рестартами —
      // в отличие от record.until, который движется каждым продлением аренды.
      await save({ phase: 'working', threadId: launched.threadId, writerStartedAt: Date.now(),
        receipt: { kind: 'spawn', threadId: launched.threadId }, ...(workerTrail ?? {}) });
    } catch (e) {
      // Обрыв в любой точке claim/launch не повторяет эффект: та же сверка,
      // что и при рестарте процесса с записью IN_FLIGHT.
      process.stderr.write(board.project ? 'pilot claim/launch stopped; see private state\n' : `claim/launch error: ${e?.stack ?? e}\n`);
      return reconcileInFlight(record.phase === 'claiming' ? e?.code : undefined);
    }
    return visible();
  }
  if (TERMINAL.has(record.phase) && !recheck) return visible();
  const deliverSplit = () => advanceSplit({ route, record, handle: splitBoard, leaseAlive, save, visible });
  if (record.phase === 'splitting') return deliverSplit();
  // This phase is replayable: reservation, Board projection and journal entry
  // are keyed to the same grant. Do not tell the writer before all are durable.
  const applyScopeGrant = async () => {
    if (!await leaseAlive()) return lostLease();
    const attempt = attemptOf(record, route);
    const { request, sha, approval } = record.scopeGrant;
    const paths = [...new Set([...(record.scopeAdditions ?? []), ...request.paths])];
    if (approval.question_id && (!questionGate || record.question?.question_id !== approval.question_id ||
        !await questionGate.canResume({ stage: 'claimed', question: record.question, threadId: record.threadId, contract: record.contract }))) {
      await save({ phase: 'uncertain', reason: 'question_resume_checkpoint_drift' });
      return visible();
    }
    const receipt = { task_id: attempt.task_id, attempt_id: attempt.attempt_id, epoch: attempt.epoch,
      sha, paths, request, approval };
    try {
      await auditScopeGrant(receipt);
      await board.recordScopeExpansion(attempt.task_id, attempt.epoch, attempt.allowed_paths,
        JSON.stringify({ epoch: attempt.epoch, paths }));
    } catch (err) {
      if (err.code === 'claim_conflict' || isTransientBoardError(err)) return visible();
      await save({ phase: 'uncertain', reason: 'scope_receipt_unconfirmed' });
      return visible();
    }
    if (!await leaseAlive()) return lostLease();
    const feedbackId = `${record.attemptId}:scope:${record.turnSeq}`;
    await save({ phase: 'returning', scopeAdditions: paths, feedbackId,
      intent: { kind: 'feedback', attemptId: record.attemptId, epoch: attempt.epoch, feedbackId, sha, turnSeq: record.turnSeq } });
    const sent = await workerRuntime.feedback({ attempt: attemptOf(record, route), feedbackId, sha,
      reason: 'scope_expansion_approved', evidence: { directive: `Approved additional files: ${paths.join(', ')}. All gates still apply.` } }).catch(() => null);
    if (!sent?.confirmed) return reconcileInFlight();
    await save({ phase: 'working', receipt: { kind: 'feedback', feedbackId } });
    return visible();
  };
  if (record.phase === 'expanding_scope') return applyScopeGrant();
  if (QUESTION_PHASES.has(record.phase)) {
    if (!questionGate) throw new Error('An enrolled owner answer gate is required to resume');
    return advanceQuestion({ record, save, visible, board, gate: questionGate,
      feedback: ({ feedbackId, answer, question }) => workerRuntime.feedback({
        attempt: attemptOf(record, route), feedbackId, sha: question.checkpoint.sha,
        question, contract: record.contract, reason: 'owner_answer_confirmed',
        evidence: { questionId: question.question_id, ownerAnswer: answer },
      }), reconcileFeedback: reconcileInFlight, decisionLedger });
  }
  const publishQuestion = async (question, details) => {
    const blockText = questionBlockText(question);
    if (!await leaseAlive()) return lostLease();
    await save({ ...details, phase: 'blocking', question, ownerAnswer: null,
      intent: { kind: 'block', reason: 'owner_answer_required', questionId: question.question_id,
        attemptId: record.attemptId, epoch: record.epoch, blockText } });
    try { await board.block(record.taskId ?? route.taskId, record.epoch, blockText); }
    catch { return reconcileInFlight(); }
    await save({ phase: 'awaiting_answer', reason: 'owner_answer_required', receipt: { kind: 'block' } });
    return visible();
  };
  if (!release && RELEASE_PHASES.has(record.phase) && route.deployPilot !== undefined) {
    await save({ phase: 'hold', reason: 'deploy_release_port_missing' });
    return visible();
  }
  if (release && RELEASE_PHASES.has(record.phase)) {
    if (!questionGate) throw new ReleaseDenied('release_approval_unavailable');
    const rework = async ({ window_id, sha }) => {
      if (!await leaseAlive()) return lostLease();
      const feedbackId = `${record.attemptId}:preview:${window_id}`;
      const turnSeq = record.question.checkpoint.turn_seq;
      await save({ phase: 'returning', feedbackId, turnSeq, previewWindow: null, previewSubject: null,
        previewDecision: null, releaseVerification: null, releasePlan: null, releaseApproval: null, deployTrain: null,
        intent: { kind: 'feedback', feedbackId, sha, epoch: record.epoch, attemptId: record.attemptId, turnSeq } });
      const sent = await workerRuntime.feedback({ attempt: attemptOf(record, route), feedbackId, sha,
        reason: 'owner_preview_return', evidence: { window_id } }).catch(() => null);
      if (!sent?.confirmed) return reconcileInFlight();
      await save({ phase: 'working', receipt: { kind: 'feedback', feedbackId }, reason: null });
      return visible();
    };
    return advanceRelease({ record, save, visible, board, release, gate: questionGate, leaseAlive,
      pilot: route.deployPilot, pilotPorts, baseSha: route.base, rework, requestPermission: () => {
        // The signed release question has its own TTL, starting after preview.
        const { checkpoint, prompt, evidence } = record.question;
        const fresh = createQuestion({ kind: 'release', attempt: attemptOf(record, route), checkpoint, prompt, evidence,
          principal: questionGate.principal, ttlMs: questionGate.ttlMs, now: questionGate.now() });
        return publishQuestion(fresh, {});
      } });
  }
  if (record.phase === 'release_ready') {
    if (!questionGate) throw new Error('An enrolled owner answer gate is required for release');
    if (!await leaseAlive()) return lostLease();
    if (!await questionGate.canResume({ stage: 'claimed', question: record.question,
      threadId: record.threadId, contract: record.contract })) {
      await save({ phase: 'hold', reason: 'question_resume_checkpoint_drift' });
    }
    return visible();
  }
  // Охраняемое восстановление прерванной проверки (opt-in recoverInterruptedChecking,
  // по умолчанию выключено — строгий uncertain сохраняется): Spot VM может быть
  // вытеснена между записью checking и завершением verify(). Повтор verify()
  // допустим, только когда Board всё ещё доказывает наш захват на той же epoch
  // и нет терминальной квитанции результата; расхождение state/epoch или сбой
  // lookup — строгий uncertain, как раньше.
  const interruptedCheckingRecoverable = async () => {
    // Повтор ровно один раз на раунд проверки: маркер checkingRecovered
    // ставится при восстановлении и сбрасывается новым раундом checking.
    if (record.checkingRecovered === true) return false;
    if (typeof record.sha !== 'string' || !shaRE.test(record.sha)) return false;
    // Терминальная квитанция означает завершённую обработку результата —
    // повтор verify() был бы вторым внешним эффектом.
    const receiptKind = record.receipt?.kind;
    if (receiptKind !== undefined && !['spawn', 'feedback', 'resume'].includes(receiptKind)) return false;
    const live = await board.lookup(record.taskId ?? route.taskId).catch(() => null);
    return live?.state === 'claimed' && live?.epoch === record.epoch;
  };
  const stopL2WakeWith = async reason => {
    const wake = attemptOf(record, route);
    const seq = record.turnSeq ?? 0;
    const privateText = `${reason}: ${wake.bb_thread_id}, BB event ${seq}. Check the round; no retry was sent.`;
    const blockText = board.blockText?.(wake.epoch, privateText) ?? privateText;
    await save({ phase: 'blocking', turnSeq: seq,
      intent: { kind: 'block', attemptId: record.attemptId, epoch: wake.epoch,
        turnSeq: seq, reason, blockText: blockText.slice(0, 1000) } });
    try {
      await board.block(wake.task_id, wake.epoch, blockText);
      await save({ phase: 'hold', reason, receipt: { kind: 'block' } });
    } catch {
      return reconcileInFlight();
    }
    return visible();
  };
  // A quota-cooled checking round is dormant worker-wise: the writer is not
  // spawned again. At the absolute wake boundary prove the lease, the exact
  // candidate checkout, and the durable L2 checkpoint, then re-enter the same
  // interrupted-checking recovery path. Any uncertainty closes the round.
  if (record.phase === 'l2_cooldown_wait') {
    const wakeAttempt = attemptOf(record, route);
    let held = null;
    try {
      await board.adopt(record.taskId ?? route.taskId, { epoch: record.epoch, token: record.token });
      held = await board.verifyHeld(record.taskId ?? route.taskId, record.epoch);
    } catch { held = null; }
    if (held?.epoch !== record.epoch) {
      await save({ phase: 'lease_lost', reason: 'no_verified_claim_keep_worktree_reserved' });
      return visible();
    }
    if (!Number.isSafeInteger(record.resumeAt) || !Number.isSafeInteger(record.cooldownSince) ||
        record.resumeAt < record.cooldownSince || record.resumeAt - record.cooldownSince > MAX_COOLDOWN_MS + 300_000 ||
        record.l2Checkpoint?.verifiedCandidateSha !== record.sha) {
      return stopL2WakeWith('l2_checkpoint_invalid');
    }
    if (now() < record.resumeAt) return visible();
    if (record.contract?.spec_digest !== undefined || record.contract?.policy_digest !== undefined) {
      const labels = typeof board.labels === 'function'
        ? await board.labels(record.taskId ?? route.taskId).catch(() => null)
        : null;
      if (labels?.spec_digest !== record.contract?.spec_digest ||
          labels?.policy_digest !== record.contract?.policy_digest ||
          labels?.allowed_paths !== record.contract?.allowed_paths) {
        return stopL2WakeWith('l2_checkpoint_drift');
      }
    }
    if (typeof workerRuntime.inspectWorktree !== 'function') {
      return stopL2WakeWith('l2_checkpoint_subject_unverified');
    }
    const inspected = await workerRuntime.inspectWorktree(wakeAttempt).catch(() => null);
    if (inspected?.clean !== true || inspected.head !== record.sha) {
      return stopL2WakeWith('l2_checkpoint_drift');
    }
    emitTransientRecovery({ phase: 'l2_cooldown_wait', attempt: (record.l2Attempts ?? 0) + 1,
      maxAttempts: 3, reason_code: record.reason ?? 'provider_quota_exhausted', outcome: 'wake_due' });
    await save({ phase: 'checking', checkingRecovered: false, reason: undefined,
      receipt: { kind: 'resume', confirmed: 'l2_quota_wake' } });
  }
  let recoveredChecking = false;
  if (IN_FLIGHT.has(record.phase)) {
    if (record.phase === 'checking' && (recoverInterruptedChecking === true || isResumeCheckingWake(record)) &&
        await interruptedCheckingRecoverable()) {
      recoveredChecking = true;
    } else {
      return reconcileInFlight();
    }
  }
  if (!['working', 'cooldown_wait'].includes(record.phase) && !recheck && !recoveredChecking) throw new Error('Unknown attempt state');

  // After process restart the adapter can recover the same held capability. It cannot re-claim.
  // Fail-closed различение сбоев обновления аренды: повторяются ТОЛЬКО
  // распознанные транзитные сбои Board (сеть/5xx по isTransientBoardError) —
  // они не доказывают потерю захвата, попытка и capability сохраняются до
  // истечения самой аренды или границы подряд идущих повторов. Любой другой
  // сбой — окончательная потеря claim/эпохи, не-транзитный 4xx, отзыв
  // capability или неизвестная ошибка — терминален сразу: неопределённость
  // никогда не удерживает попытку в working.
  let leaseError = null;
  let epochMismatch = false;
  let renewedUntil;
  try {
    await board.adopt(record.taskId ?? route.taskId, { epoch: record.epoch, token: record.token });
    const proof = await board.verifyHeld(record.taskId ?? route.taskId, record.epoch);
    if (proof.epoch !== record.epoch) epochMismatch = true;
    else if (typeof proof.until === 'string' && Number.isFinite(Date.parse(proof.until))) {
      renewedUntil = proof.until;
    }
  } catch (error) {
    leaseError = error;
  }
  if (epochMismatch || leaseError !== null) {
    if (!epochMismatch && leaseError !== null && isTransientBoardError(leaseError)) {
      const failures = (Number.isSafeInteger(record.transientLeaseFailures)
        ? record.transientLeaseFailures : 0) + 1;
      const untilMs = Date.parse(record.until);
      if (Number.isFinite(untilMs) && Date.now() >= untilMs) {
        await save({ phase: 'lease_lost', reason: 'lease_expired_during_transient_renewal_failure' });
        return visible();
      }
      if (failures >= MAX_TRANSIENT_LEASE_FAILURES) {
        await save({ phase: 'lease_lost', reason: 'lease_renewal_transient_failures_exhausted' });
        return visible();
      }
      await save({ transientLeaseFailures: failures });
      return visible();
    }
    await save({ phase: 'lease_lost', reason: 'no_verified_claim_keep_worktree_reserved' });
    return visible();
  }
  // Успешное обновление сбрасывает счётчик подряд идущих транзитных сбоев и
  // переносит фактическое истечение продлённой аренды в запись: без этого
  // record.until навсегда оставался бы моментом первоначального захвата, и
  // первый же транзитный сбой после исходного окна ложно истекал бы аренду.
  const renewal = {};
  if (renewedUntil !== undefined && renewedUntil !== record.until) renewal.until = renewedUntil;
  if (record.transientLeaseFailures) renewal.transientLeaseFailures = 0;
  if (Object.keys(renewal).length > 0) await save(renewal);

  const attempt = attemptOf(record, route);
  if (record.phase === 'working' && checkpointInbox !== undefined) {
    const observed = await readWorkerCheckpoint(checkpointInbox, record.attemptId);
    if (observed && observed.revision !== record.checkpointRevision) {
      await updateCheckpoint(observed.text, 'worker', { checkpointRevision: observed.revision });
    }
  }
  const after = record.turnSeq ?? 0;
  const freshFeedback = record.receipt?.kind === 'feedback' && record.receipt.fresh === true;
  let submission;
  let turnSeq;
  const stopWith = async (reason, extraState = null, detail = '') => {
    const privateText = `${reason}: ${attempt.bb_thread_id}, BB event ${turnSeq}.${detail ? ` ${detail}` : ''} Проверьте ход; повтор не отправлен.`;
    const blockText = board.blockText?.(attempt.epoch, privateText) ?? privateText;
    await save({ phase: 'blocking', turnSeq,
      intent: { kind: 'block', attemptId: record.attemptId, epoch: attempt.epoch,
        turnSeq, reason, blockText: blockText.slice(0, 1000) },
      ...(extraState ?? {}) });
    try {
      await board.block(attempt.task_id, attempt.epoch, blockText);
      await save({ phase: 'hold', reason, receipt: { kind: 'block' } });
    } catch {
      return reconcileInFlight();
    }
    return visible();
  };
  const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
  const deterministicJitterMs = () => {
    const digest = createHash('sha256').update(String(record.attemptId ?? '')).digest();
    return 1 + digest[0] + digest[1] * 3; // deterministic positive jitter, bounded below 1.1s
  };
  const recoveryCount = () => record.transientRecoveries === undefined ? 0 : record.transientRecoveries;
  const validCooldownState = () => {
    if (record.phase !== 'cooldown_wait') return true;
    const count = record.transientRecoveries;
    const due = record.resumeAt;
    const since = record.cooldownSince;
    const maxRecoveries = record.reason === 'provider_transient' ? 3 : MAX_TRANSIENT_RECOVERIES;
    const spanLimit = record.reason === 'provider_quota_exhausted' ? MAX_COOLDOWN_MS + 300_000 : MAX_COOLDOWN_MS;
    return Number.isSafeInteger(count) && count >= 1 && count <= maxRecoveries &&
      record.workerStoppedEvidence === true && Number.isSafeInteger(due) && Number.isSafeInteger(since) && due > since &&
      due - since <= spanLimit && now() >= since && now() - since <= spanLimit;
  };
  const recoveryEvidenceOf = observation => Object.fromEntries([
    'reason', 'status', 'until', 'retryAfterMs', 'resetAtMs', 'state', 'exitCode', 'missing',
  ].filter(key => observation[key] !== undefined).map(key => [key, observation[key]]));
  const classifyRecoveryObservation = observation => classifyTransientFailure({
    ...observation,
    nowMs: now(),
    jitterMs: deterministicJitterMs(),
    transientRecoveries: recoveryCount(),
  });
  const inspectRecoveryWorktree = async () => {
    if (typeof workerRuntime.inspectWorktree !== 'function') return null;
    const inspected = await workerRuntime.inspectWorktree(attempt).catch(() => null);
    return inspected && typeof inspected === 'object' ? inspected : null;
  };
  const cleanBaseProved = inspected => inspected?.clean === true && inspected?.head === route.base;
  const recoveryEnrollment = async (sessionId, inspected, stage = 'claimed') => {
    if (typeof authorizeRecovery === 'function') {
      return await authorizeRecovery({ attempt: attemptOf(record, route), stage, sessionId, contract: record.contract,
        route, worktree: inspected }) === true;
    }
    return await authorize(stage, record.taskId ?? route.taskId) === true;
  };
  const recoveryAdmission = async (sessionId, inspected) =>
    await leaseAlive() && await recoveryEnrollment(sessionId, inspected);
  const rejectTransientWithoutLegacy = async (reason, currentTurnSeq, extra = {}) =>
    stopWith(reason, { crashResumes: Number.isSafeInteger(record.crashResumes) ? record.crashResumes : 0,
      transientRecoveries: recoveryCount(), ...extra }, 'transient evidence rejected');

  const enterTransientCooldown = async (observation, classification, currentTurnSeq) => {
    if (observation.workerStoppedEvidence !== true) {
      return rejectTransientWithoutLegacy('transient_recovery_stop_unproved', currentTurnSeq);
    }
    const inspected = await inspectRecoveryWorktree();
    const sessionId = typeof observation.sessionId === 'string' && SESSION_ID.test(observation.sessionId)
      ? observation.sessionId : null;
    if (!sessionId && !cleanBaseProved(inspected)) {
      return rejectTransientWithoutLegacy('transient_recovery_reclaim_unproved', currentTurnSeq);
    }
    const at = now();
    const resumeAt = at + classification.retryAfterMs;
    // One bounded recovery is consumed at wait entry. The failed turn watermark
    // deliberately remains unchanged, so the same terminal observation can be
    // re-read and independently re-proved at the due boundary.
    await save({ phase: 'cooldown_wait', resumeAt, cooldownSince: at,
      transientRecoveries: recoveryCount() + 1, sessionId, reason: classification.kind,
      workerStoppedEvidence: true, recoveryEvidence: recoveryEvidenceOf(observation), intent: null });
    emitTransientRecovery({ phase: 'cooldown_wait', attempt: recoveryCount(), maxAttempts:
      classification.kind === 'provider_transient' ? 3 : MAX_TRANSIENT_RECOVERIES,
      reason_code: classification.kind, outcome: 'cooldown_scheduled' });
    return visible();
  };

  const finishNamedResume = async (inspected, sessionId, currentTurnSeq) => {
    if (!await recoveryAdmission(sessionId, inspected)) {
      return rejectTransientWithoutLegacy('transient_recovery_not_authorized', currentTurnSeq);
    }
    // WAL before the external effect. Any interruption or lost acknowledgement
    // is uncertain and is never converted into a retry of the same resume.
    await save({ phase: 'resuming', intent: { kind: 'resume', attemptId: record.attemptId,
      epoch: record.epoch, sessionId, turnSeq: currentTurnSeq } });
    let resumed;
    try {
      resumed = await workerRuntime.resume({ attempt, sessionId, turnSeq: currentTurnSeq,
        reason: record.reason, crashResumes: Number.isSafeInteger(record.crashResumes) ? record.crashResumes : 0 });
    } catch {
      resumed = null;
    }
    if (resumed?.resumed !== true || resumed.threadId !== attempt.bb_thread_id || resumed.confirmed === false) {
      await save({ phase: 'uncertain', reason: 'resume_outcome_unconfirmed',
        receipt: { status: 'unconfirmed' } });
      return visible();
    }
    const crashResumes = Number.isSafeInteger(record.crashResumes) ? record.crashResumes : 0;
    const recoveredReason = record.reason ?? 'transient_recovery';
    await save({ phase: 'working', turnSeq: 0, crashResumes: crashResumes + 1,
      cooldownElapsedMs: (record.cooldownElapsedMs ?? 0) + now() - record.cooldownSince,
      intent: null, reason: undefined,
      receipt: { kind: 'resume', confirmed: 'transient_recovery', threadId: attempt.bb_thread_id } });
    emitTransientRecovery({ phase: 'working', attempt: recoveryCount(), maxAttempts:
      recoveredReason === 'provider_transient' ? 3 : MAX_TRANSIENT_RECOVERIES,
      reason_code: recoveredReason, outcome: 'resumed' });
    return visible();
  };

  const reclaimCleanAttempt = async (inspected, currentTurnSeq) => {
    if (!cleanBaseProved(inspected) || !await recoveryAdmission(null, inspected) ||
        typeof board.releaseForRecovery !== 'function') {
      return rejectTransientWithoutLegacy('transient_recovery_reclaim_unproved', currentTurnSeq);
    }
    const taskId = record.taskId ?? route.taskId;
    const oldEpoch = record.epoch;
    const nextAttemptId = randomUUID();
    const nextToken = randomBytes(32).toString('base64url');
    await save({ phase: 'reclaiming', intent: { kind: 'reclaim', attemptId: record.attemptId,
      epoch: oldEpoch, taskId } });
    try {
      // Native epoch+token re-acquisition of the same task. There is no
      // save(null), no claimReady scan and no fresh task selection.
      await board.releaseForRecovery(taskId, oldEpoch);
      const ready = await board.lookup(taskId).catch(() => null);
      const readyInspected = await inspectRecoveryWorktree();
      if (ready?.state !== 'ready' || ready.epoch !== oldEpoch ||
          !cleanBaseProved(readyInspected) || !await recoveryEnrollment(null, readyInspected, 'ready')) {
        throw new Error('recovery ready authorization failed');
      }
      await save({ phase: 'claiming', attemptId: nextAttemptId, token: nextToken,
        epoch: undefined, until: undefined, threadId: null, sha: null, turnSeq: 0,
        intent: null, receipt: null });
      const claim = await board.claim(taskId, { token: nextToken });
      if (claim?.epoch !== oldEpoch + 1) throw new Error('recovery claim epoch mismatch');
      await save({ phase: 'launching', epoch: claim.epoch, until: claim.until,
        intent: { kind: 'spawn', attemptId: nextAttemptId, epoch: claim.epoch, marker: nextAttemptId } });
      // Post-claim admission is re-proved in effect order immediately before
      // the one replacement spawn: route/contract authorization, clean base,
      // then the held epoch capability. No stale pre-release proof is reused.
      const postclaimInspected = await inspectRecoveryWorktree();
      if (!cleanBaseProved(postclaimInspected) ||
          !await recoveryAdmission(null, postclaimInspected)) {
        throw new Error('recovery postclaim authorization failed');
      }
      const proof = await board.verifyHeld(taskId, claim.epoch).catch(() => null);
      if (proof?.epoch !== claim.epoch) throw new Error('recovery claim not held');
      const launched = await workerRuntime.spawn({ ...attemptOf(record, route), bb_thread_id: undefined });
      if (!confirmedThreadId(launched?.threadId)) throw new Error('recovery spawn unconfirmed');
      await save({ phase: 'working', threadId: launched.threadId, writerStartedAt: Date.now(),
        cooldownElapsedMs: 0, turnSeq: 0, reason: undefined,
        receipt: { kind: 'spawn', threadId: launched.threadId, confirmed: 'transient_reclaim' } });
    } catch {
      await save({ phase: 'uncertain', reason: 'reclaim_outcome_unconfirmed',
        receipt: { status: 'unconfirmed' } });
    }
    return visible();
  };

  const executeDueTransientRecovery = async (observation, currentTurnSeq) => {
    if (!validCooldownState()) {
      return rejectTransientWithoutLegacy('transient_recovery_state_invalid', currentTurnSeq);
    }
    const count = recoveryCount();
    const savedEvidence = record.recoveryEvidence;
    if (savedEvidence === null || typeof savedEvidence !== 'object' || Array.isArray(savedEvidence)) {
      return rejectTransientWithoutLegacy('transient_recovery_state_invalid', currentTurnSeq);
    }
    // Reproof uses the originally recognized cause. Killing the provider process
    // may erase its status or turn the exit into 143/not_found; that must not
    // reclassify a quota outage as spot preemption or discard its original delay.
    const classification = classifyTransientFailure({ ...savedEvidence,
      nowMs: record.cooldownSince,
      jitterMs: deterministicJitterMs(), transientRecoveries: count - 1,
      sessionId: savedEvidence.sessionId ?? record.sessionId });
    const recordedSession = typeof record.sessionId === 'string' ? record.sessionId : null;
    if (classification.recoverable !== true || classification.kind !== record.reason ||
        observation.workerStoppedEvidence !== true ||
        (observation.sessionId !== undefined && observation.sessionId !== recordedSession)) {
      return rejectTransientWithoutLegacy('transient_recovery_reprobe_failed', currentTurnSeq);
    }
    const inspected = await inspectRecoveryWorktree();
    const sessionId = typeof record.sessionId === 'string' && SESSION_ID.test(record.sessionId)
      ? record.sessionId : null;
    const crashResumes = record.crashResumes ?? 0;
    if (!Number.isSafeInteger(crashResumes) || crashResumes < 0) {
      return rejectTransientWithoutLegacy('transient_recovery_state_invalid', currentTurnSeq);
    }
    if (sessionId && crashResumes < 2) return finishNamedResume(inspected, sessionId, currentTurnSeq);
    return reclaimCleanAttempt(inspected, currentTurnSeq);
  };

  // Missing-anchor migration for pre-round WALs. An unreworked legacy round
  // inherits its old workingSince anchor; a round that already went through
  // feedback starts fresh because the old mirror spanned earlier rounds.
  // writerStartedAt remains only the historical immutable phase-budget field.
  if (record.phase === 'working') {
    const anchors = {};
    const at = now();
    if (!Number.isFinite(record.writerStartedAt)) anchors.writerStartedAt = at;
    if (!Number.isFinite(record.roundWorkingSince)) {
      const receipt = record.receipt;
      const reworked = (Array.isArray(record.roundsHistory) && record.roundsHistory.length > 0) ||
        receipt?.kind === 'feedback';
      const anchor = !reworked && Number.isFinite(record.workingSince) ? record.workingSince : at;
      const token = receipt?.kind === 'spawn' ? `spawn:${record.attemptId}`
        : receipt?.kind === 'feedback' && typeof receipt.feedbackId === 'string' ? `feedback:${receipt.feedbackId}`
        : null;
      Object.assign(anchors, {
        ...(token ? { roundToken: token } : {}),
        roundWorkingSince: anchor,
        lastWorkerProgressAt: at,
        progressTail: null,
        progressTree: null,
        progressTurn: null,
        cooldownElapsedMs: reworked ? 0
          : Number.isFinite(record.cooldownElapsedMs) ? record.cooldownElapsedMs : 0,
        roundWorkerElapsedMs: null,
      });
    }
    if (Object.keys(anchors).length > 0) await save(anchors);
  }
  if (recoveredChecking) {
    // Конверт уже прошёл проверку на исходном тике и зафиксирован в записи:
    // verify() повторяется по реконструированному конверту того же кандидата,
    // без повторного чтения хода воркера (терминал мог не пережить вытеснение).
    // Валидированные notes/dispute восстанавливаются из той же записи: повтор
    // проверяет тот же конверт, что прерванный запуск, — спор не теряет
    // основание арбитража, а операторские заметки не пропадают из evidence.
    turnSeq = record.turnSeq;
    submission = { task_id: attempt.task_id, epoch: attempt.epoch,
      attempt_id: attempt.attempt_id, worker_thread_id: attempt.bb_thread_id,
      candidate_sha: record.sha,
      ...(record.submissionNotes !== undefined ? { notes: record.submissionNotes } : {}),
      ...(record.submissionDispute !== undefined ? { dispute: record.submissionDispute } : {}) };
    // Монотонный recoverySeq (F-02 / Core P1-7): каждое восстановление
    // прерванной проверки увеличивает счётчик в доверенной записи попытки.
    // verify получает его отдельным контроллерным аргументом — приёмка
    // перепроверяет кандидата под свежим ключом журнала, а не застревает
    // на uncertain прерванного запуска.
    const recoverySeq = (Number.isSafeInteger(record.recoverySeq) && record.recoverySeq >= 0
      ? record.recoverySeq : 0) + 1;
    await save({ checkingRecovered: true, recoverySeq });
  } else {
    const cooling = record.phase === 'cooldown_wait';
    let observation;
    try {
      observation = await submissions.read(attempt, after);
    } catch (error) {
      if (!cooling) throw error;
      turnSeq = after;
      return stopWith('transient_recovery_reprobe_failed',
        { transientRecoveries: recoveryCount() }, 'due re-probe read failed');
    }
    if (observation?.state === 'exited' && ['worker_runaway_loop', 'worker_compaction_limit', 'worker_event_stream_invalid'].includes(observation.reason)) {
      turnSeq = observation.turnSeq ?? after;
      return stopWith(observation.reason);
    }
    // GUARD:NoWatermarkRegression: a wait does not consume the failed turn.
    if (!observation || !Number.isSafeInteger(observation.turnSeq) ||
        (!hazards.staleTurnWatermark && observation.turnSeq <= after)) {
      if (cooling && !validCooldownState()) {
        turnSeq = after;
        return stopWith('transient_recovery_state_invalid',
          { transientRecoveries: recoveryCount() }, 'invalid cooldown state');
      }
      if (cooling && Number.isSafeInteger(record.resumeAt) && now() >= record.resumeAt) {
        turnSeq = after;
        return stopWith('transient_recovery_reprobe_failed',
          { transientRecoveries: recoveryCount() }, 'missing due re-probe');
      }
      if (record.phase === 'working') {
        let worktreeSample = null;
        if (typeof readWorktreeProgress === 'function') {
          try {
            const sampled = await readWorktreeProgress();
            worktreeSample = sampled && typeof sampled === 'object' ? sampled : null;
          } catch {
            worktreeSample = null;
          }
        }
        const progressSampleAt = now();
        const observedProgress = observation?.progress && typeof observation.progress === 'object'
          ? observation.progress : null;
        const update = {};
        let progressChanged = false;
        const scalarProgress = (key, value, isTurn = false) => {
          if (value === undefined) return;
          const valid = isTurn ? Number.isSafeInteger(value) && value >= 0
            : typeof value === 'string' && value.length > 0;
          if (!valid) return;
          const prior = record[key];
          if (prior === null || prior === undefined) {
            update[key] = value;
            if ((isTurn && value > after) || key === 'progressTail') progressChanged = true;
          } else if (isTurn ? value > prior : value !== prior) {
            update[key] = value;
            progressChanged = true;
          }
        };
        scalarProgress('progressTree', worktreeSample?.tree);
        scalarProgress('progressTail', observedProgress?.tail);
        scalarProgress('progressTurn', observedProgress?.turn, true);
        if (Object.keys(update).length > 0) {
          if (progressChanged) update.lastWorkerProgressAt = progressSampleAt;
          await save(update);
        }
        if (Number.isFinite(record.roundWorkingSince) &&
            Number.isFinite(record.lastWorkerProgressAt)) {
          const wallElapsed = progressSampleAt - record.roundWorkingSince - (record.cooldownElapsedMs ?? 0);
          const idleElapsed = progressSampleAt - record.lastWorkerProgressAt;
          const reason = wallElapsed >= workerMaxRoundWallMs ? 'worker_working_timeout'
            : !progressChanged && idleElapsed >= workerIdleTimeoutMs ? 'worker_idle_timeout'
            : null;
          if (reason) {
            if (typeof workerRuntime.stop === 'function') {
              try { await workerRuntime.stop(record.threadId, attempt); } catch { /* best effort: stop never cancels the block */ }
            }
            turnSeq = after;
            return stopWith(reason);
          }
        }
      }
      return visible();
    }
    submission = observation.submission;
    turnSeq = observation.turnSeq;
    if (record.intent?.kind === 'stop_transient' && submission == null) {
      await save({ phase: 'uncertain', reason: 'transient_stop_interrupted' });
      return visible();
    }
    const recoveryEnriched = Object.hasOwn(observation, 'workerStoppedEvidence') ||
      Object.hasOwn(observation, 'workerBoundEvidence') || Object.hasOwn(observation, 'sessionId') ||
      Object.hasOwn(observation, 'reason') || Object.hasOwn(observation, 'status') ||
      Object.hasOwn(observation, 'until') || Object.hasOwn(observation, 'retryAfterMs') ||
      Object.hasOwn(observation, 'resetAtMs');
    if (cooling) {
      if (observation.handoffError === true || submission === null) {
        return rejectTransientWithoutLegacy('transient_recovery_handoff_invalid', turnSeq);
      }
      if (submission === undefined) {
        if (!validCooldownState()) {
          return rejectTransientWithoutLegacy('transient_recovery_state_invalid', turnSeq);
        }
        if (now() < record.resumeAt) return visible();
        return executeDueTransientRecovery(observation, turnSeq);
      }
    }
    // A legacy record remembers its checked SHA, but not which BB turn produced it.
    // Strictly enriched HC observations are fresh evidence even at the same numeric
    // turn and must not be hidden by that legacy compatibility branch.
    if (!after && !freshFeedback && !(record.crashResumes > 0) && !(record.transientRecoveries > 0) &&
        record.seenShas.length && !recoveryEnriched &&
        (!submission || record.seenShas.includes(submission.candidate_sha))) {
      return visible();
    }

    const terminalWithoutSubmission = submission === undefined &&
      ['idle', 'done', 'blocked', 'exited'].includes(observation.state);
    if (terminalWithoutSubmission && observation.handoffError === true) {
      return rejectTransientWithoutLegacy('transient_recovery_handoff_invalid', turnSeq);
    }
    if (terminalWithoutSubmission) {
      const classification = classifyRecoveryObservation(observation);
      if (classification.recoverable === true) {
        if (observation.state === 'exited') {
          return enterTransientCooldown(observation, classification, turnSeq);
        }
        if (classification.kind === 'spot_preemption') {
          return rejectTransientWithoutLegacy('transient_recovery_not_recoverable', turnSeq);
        }
        // A live provider outage may stop only the exact bound task/attempt/thread.
        // The durable intent makes an interrupted stop ambiguous instead of repeatable.
        if (observation.workerBoundEvidence !== true) {
          return rejectTransientWithoutLegacy('transient_recovery_binding_unproved', turnSeq);
        }
        if (typeof workerRuntime.stop !== 'function') {
          return rejectTransientWithoutLegacy('transient_recovery_stop_unavailable', turnSeq);
        }
        await save({ intent: { kind: 'stop_transient', attemptId: record.attemptId,
          epoch: record.epoch, threadId: record.threadId, turnSeq } });
        const stopped = await workerRuntime.stop(record.threadId, attempt).catch(() => null);
        if (stopped?.stopped !== true) {
          return rejectTransientWithoutLegacy('transient_recovery_stop_unproved', turnSeq);
        }
        const reprobed = await submissions.read(attempt, after).catch(() => null);
        if (!reprobed || !Number.isSafeInteger(reprobed.turnSeq) || reprobed.turnSeq <= after ||
            reprobed.handoffError === true || reprobed.submission === null) {
          return rejectTransientWithoutLegacy('transient_recovery_reprobe_failed', turnSeq);
        }
        if (reprobed.submission !== undefined && reprobed.submission !== null) {
          submission = reprobed.submission;
          turnSeq = reprobed.turnSeq;
        } else {
          if (reprobed.workerStoppedEvidence !== true) {
            return rejectTransientWithoutLegacy('transient_recovery_reprobe_failed', reprobed.turnSeq);
          }
          const sessionId = reprobed.sessionId ?? observation.sessionId;
          const proved = { ...observation, workerStoppedEvidence: true,
            ...(sessionId === undefined ? {} : { sessionId }) };
          return enterTransientCooldown(proved, classification, reprobed.turnSeq);
        }
      }
    }

    const workerCrashed = observation.state === 'exited' && observation.exitCode !== 0 &&
      submission === undefined;
    if (workerCrashed) {
      if (recoveryEnriched || observation.missing === true ||
          observation.exitCode === 137 || observation.exitCode === 143) {
        return rejectTransientWithoutLegacy('transient_recovery_not_recoverable', turnSeq);
      }
      const crashResumes = Number.isSafeInteger(record.crashResumes) ? record.crashResumes : 0;
      if (crashResumes < 2 && typeof workerRuntime.resume === 'function') {
        let resumeFailed = false;
        let resumed;
        try {
          resumed = await workerRuntime.resume({ attempt, turnSeq, reason: 'worker_crashed', crashResumes });
        } catch {
          resumeFailed = true;
        }
        if (!resumeFailed && resumed?.resumed !== false && resumed?.confirmed !== false &&
            (resumed?.threadId === undefined || resumed.threadId === attempt.bb_thread_id)) {
          // A confirmed fresh terminal numbers turns from one; reset only this
          // legacy local watermark while preserving the SHA history.
          await save({ phase: 'working', turnSeq: 0, crashResumes: crashResumes + 1,
            receipt: { kind: 'resume', confirmed: 'started' } });
          return visible();
        }
      }
    }
  }
  const ownerTwinCal = route.ownerTwinCalibration && typeof route.ownerTwinCalibration === 'object' &&
    !Array.isArray(route.ownerTwinCalibration)
    ? route.ownerTwinCalibration
    : null;
  const malformedOwnerTwinCal = route.ownerTwinCalibration !== undefined && ownerTwinCal === null;
  const requireOwnerTwinCal = malformedOwnerTwinCal
    ? true
    : (route.requireOwnerTwinCalibration !== undefined
      ? route.requireOwnerTwinCalibration !== false
      : (ownerTwinCal !== null
        ? (ownerTwinCal.requireCalibration !== undefined ? ownerTwinCal.requireCalibration !== false : true)
        : undefined));
  const ownerTwinReceipt = ownerTwinCal?.receipt !== undefined
    ? ownerTwinCal.receipt
    : ownerTwinCal?.calibrationReceipt;
  const ownerTwinPubKey = ownerTwinCal?.publicKeyPem !== undefined
    ? ownerTwinCal.publicKeyPem
    : ownerTwinCal?.calibrationPublicKeyPem;
  const ownerTwinCalibrationArgs = {
    ...(requireOwnerTwinCal !== undefined ? { requireCalibration: requireOwnerTwinCal } : {}),
    ...(ownerTwinReceipt !== undefined ? { calibrationReceipt: ownerTwinReceipt } : {}),
    ...(ownerTwinPubKey !== undefined ? { calibrationPublicKeyPem: ownerTwinPubKey } : {}),
    ...(ownerTwinCal?.now !== undefined ? { now: ownerTwinCal.now } : {}),
  };
  const consultTwin = (kind, prompt, evidence) => judgeOwnerQuestion({ kind, prompt, evidence,
    mode: route.ownerTwinMode === 'live' ? 'live' : 'shadow',
    principal: questionGate?.principal ?? route.allowlist?.owner,
    dbPath: route.decisionLedger?.sqlitePath ?? process.env.DF_UNIFIED_LEDGER_DB,
    projectId: record.contract?.repo_id ?? route.repoId, worktree: route.worktree,
    ...ownerTwinCalibrationArgs });
  const askOwner = async ({ kind, prompt, evidence, result, extraState, releasePlan }) => {
    const sha = await questionGate.capture({ attempt, turnSeq });
    const candidateSha = result?.receipt?.evidence?.sha;
    if (!sha || (kind === 'release' && (sha !== record.sha || sha !== candidateSha ||
        !/^[a-f0-9]{64}$/.test(result.subject_digest ?? '') ||
        result.receipt.evidence.subject_digest !== result.subject_digest))) {
      return stopWith('owner_question_checkpoint_unconfirmed', extraState);
    }
    let question;
    try {
      question = createQuestion({ attempt, kind, prompt, evidence,
        principal: questionGate.principal, ttlMs: questionGate.ttlMs, now: questionGate.now(),
        checkpoint: { sha, turn_seq: turnSeq, subject_digest: result?.subject_digest,
          ...(releasePlan ? { release: releaseQuestionDetails(releasePlan) } : {}) },
      });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      return stopWith('owner_question_too_large', extraState);
    }
    const details = { turnSeq, ...(extraState ?? {}), releaseVerification: kind === 'release' ? result.receipt : null,
      releasePlan: releasePlan ?? null };
    if (kind === 'release' && route.deployPilot !== undefined) {
      if (!releasePlan) return stopWith('deploy_release_port_missing', extraState);
      await save({ ...details, phase: 'release_preview', question, ownerAnswer: null,
        previewWindow: null, previewSubject: null, previewDecision: null, rollbackReason: null, speedBudget: null });
      return visible();
    }
    const twin = kind === 'scope_expansion' ? {} : await consultTwin(kind, prompt, evidence);
    if (twinAuthoritative(twin)) {
      if (!await leaseAlive()) return lostLease();
      if (!await questionGate.canResume({ stage: 'claimed', question, threadId: record.threadId, contract: record.contract })) {
        return stopWith('question_resume_checkpoint_drift', extraState);
      }
      const feedbackId = `${attempt.attempt_id}:twin:${turnSeq}`;
      await save({ ...extraState, phase: 'returning', turnSeq, feedbackId, twinDecision: { question, ...twin },
        intent: { kind: 'feedback', attemptId: record.attemptId, epoch: attempt.epoch, feedbackId, sha, turnSeq } });
      const sent = await workerRuntime.feedback({ attempt, feedbackId, sha, question, contract: record.contract,
        reason: 'owner_twin_citation', evidence: twinFeedbackEvidence(twin) }).catch(() => null);
      if (!sent?.confirmed) return reconcileInFlight();
      await save({ phase: 'working', receipt: { kind: 'feedback', feedbackId } });
      return visible();
    }
    return publishQuestion(question, { ...details,
      ...(kind === 'product' ? { twinDecision: { question_id: question.question_id, ...twin } } : {}) });
  };
  let prepared;
  const askRelease = result => askOwner({ kind: 'release', result,
    ...(prepared ? {
      releasePlan: createReleasePackage({ ...prepared, source: attempt, subject_digest: result.subject_digest }),
      prompt: 'Разрешить изолированный выпуск?',
      evidence: 'Проверки и seal пройдены.',
    } : { prompt: 'Передать проверенный кандидат в стадию допуска к выпуску?',
      evidence: 'Проверки и seal пройдены. Ответ не запускает выпуск.' }) });
  if (submission === undefined) {
    // После crash-resume watermark сброшен до 0, но воркер уже производил ходы:
    // причина различается по crashResumes, а не только по after.
    return stopWith(after || freshFeedback || (record.crashResumes ?? 0) > 0
      ? 'worker_turn_finished_without_new_handoff' : 'worker_turn_finished_without_handoff');
  }
  if (submission === null || typeof submission !== 'object' || Array.isArray(submission)) {
    return stopWith('invalid_or_stale_submission');
  }
  const taskId = Number.isSafeInteger(submission.task_id) ? String(submission.task_id) : submission.task_id;
  if (taskId !== attempt.task_id || submission.epoch !== attempt.epoch ||
      submission.attempt_id !== attempt.attempt_id || submission.worker_thread_id !== attempt.bb_thread_id) {
    return stopWith('invalid_or_stale_submission');
  }
  if (submission.scope_expansion_request !== undefined) {
    let request;
    try { request = validateScopeExpansionRequest(submission.scope_expansion_request); }
    catch { return stopWith('scope_expansion_request_invalid'); }
    if (!attempt.allowed_paths || Object.keys(submission).some(k => !['task_id', 'epoch', 'attempt_id',
      'worker_thread_id', 'candidate_sha', 'scope_expansion_request'].includes(k)) ||
      (submission.candidate_sha !== undefined && (typeof submission.candidate_sha !== 'string' || !shaRE.test(submission.candidate_sha)))) {
      return stopWith('scope_expansion_request_invalid');
    }
    if (request.paths.some(path => record.scopeAdditions?.includes(path) ||
        checkScopeFence({ allowedPaths: attempt.allowed_paths, changedPaths: [path] }).ok)) return stopWith('scope_expansion_already_allowed');
    const prompt = scopeExpansionAction(request.paths);
    const last = record.roundsHistory?.at(-1);
    const sha = submission.candidate_sha ?? record.sha;
    const cited = last?.gate === 'l1' && last.sha === sha ? last.scopeCandidates ?? [] : [];
    if (safeScopeExpansion(request.paths, cited)) {
      const citation = await scopeExpansionApproval({ prompt, principal: questionGate?.principal ?? route.allowlist?.owner,
        projectId: record.contract?.repo_id ?? route.repoId, worktree: route.worktree,
        dbPath: route.decisionLedger?.sqlitePath ?? process.env.DF_UNIFIED_LEDGER_DB,
        evidence: `${request.reason} ${request.evidence}`, context: attempt.specText ?? '',
        ...ownerTwinCalibrationArgs }, scopeJudge);
      if (citation) {
        await save({ phase: 'expanding_scope', turnSeq, scopeGrant: { sha, request, approval: { citation } } });
        return applyScopeGrant();
      }
    }
    if (!questionGate) return stopWith('scope_expansion_needs_input', { scopeRequest: request }, prompt);
    return askOwner({ kind: 'scope_expansion', prompt, evidence: `${request.reason}: ${request.evidence}`.slice(0, 120),
      extraState: { scopeRequest: request } });
  }
  if (questionGate && submission.question !== undefined) {
    const { prompt, evidence } = submission.question ?? {};
    if (submission.candidate_sha !== undefined || typeof prompt !== 'string' || !prompt.trim() ||
        prompt.length > 220 || typeof evidence !== 'string' || evidence.length > 120) {
      return stopWith('invalid_product_question');
    }
    return askOwner({ kind: 'product', prompt, evidence });
  }
  if (typeof submission.candidate_sha !== 'string' || !shaRE.test(submission.candidate_sha)) {
    return stopWith('invalid_or_stale_submission');
  }
  if (!recoveredChecking) {
    let notesInvalid = false;
    if (submission.notes !== undefined) {
      try { validateSubmissionNotes(submission.notes); } catch { notesInvalid = true; }
    }
    if (notesInvalid) {
      const formatReworks = Number.isSafeInteger(record.formatReworks) && record.formatReworks >= 0
        ? record.formatReworks : 0;
      if (formatReworks >= MAX_FORMAT_REWORKS) {
        return stopWith('submission_notes_format_budget_exhausted', { formatReworks });
      }
      if (!await leaseAlive()) return lostLease();
      const feedbackId = `${attempt.attempt_id}:notes:${formatReworks + 1}`;
      const nextFormatReworks = formatReworks + 1;
      await save({ phase: 'returning', reason: undefined, sha: submission.candidate_sha, turnSeq,
        formatReworks: nextFormatReworks, feedbackId,
        intent: { kind: 'feedback', attemptId: record.attemptId, epoch: attempt.epoch,
          feedbackId, sha: submission.candidate_sha, turnSeq } });
      const sent = await workerRuntime.feedback({ attempt, feedbackId, sha: submission.candidate_sha,
        reason: 'submission_notes_invalid', evidence: { directive: NOTES_REWORK_DIRECTIVE } }).catch(() => null);
      if (!sent?.confirmed) return reconcileInFlight();
      await save({ phase: 'working', receipt: { kind: 'feedback', feedbackId } });
      return visible();
    }
    if (record.seenShas.includes(submission.candidate_sha)) return stopWith('worker_turn_finished_without_new_handoff');
    // Новый раунд проверки сбрасывает маркер восстановления: охраняемый повтор
    // verify() допустим один раз на каждый прерванный раунд, а не один раз на попытку.
    // Валидированные notes/dispute сдачи закрепляются в записи того же раунда
    // (и сбрасываются для раунда без них): восстановление прерванной проверки
    // реконструирует конверт того же кандидата с теми же операторскими заметками
    // и спором — повтор verify() не теряет основание арбитража и не отличается
    // от прерванного запуска.
    await save({ phase: 'checking', reason: undefined, sha: submission.candidate_sha, turnSeq,
      seenShas: [...record.seenShas, submission.candidate_sha], checkingRecovered: false,
      l2Checkpoint: undefined,
      submissionNotes: validatedSubmissionNotes(submission.notes),
      submissionDispute: validSubmissionDispute(submission.dispute) ? submission.dispute : undefined });
  }
  if (release && route.finish === 'deployed') {
    try { prepared = await release.prepare(submission.candidate_sha); }
    catch (cause) { return stopWith(cause instanceof ReleaseDenied ? cause.code : 'release_prepare_failed'); }
  }
  // Diff-Scoped Round 2+ (#1745): следующий критик получает номер L2-раунда и
  // блокирующие находки прошлого раунда из доверенной истории попытки —
  // верификация проверяет закрытие P0/P1 и отсутствие новых регрессий,
  // а не полный аудит заново.
  const priorL2 = (record.roundsHistory ?? []).filter(r => r?.gate === 'l2');
  const lastL2 = priorL2.at(-1);
  // Блокирующие находки прошлого раунда; excerpt-only возражение (валидный
  // REVIEW_BLOCKED без structured findings) не пропадает из скоупа — оно
  // синтезируется в находку для критика.
  const priorBlocking = partitionFindingsBySeverity(lastL2?.findings).blocking
    .slice(0, 256).map(projectPriorFinding);
  const excerptFinding = !priorBlocking.length && typeof lastL2?.excerpt === 'string' &&
    lastL2.excerpt.trim()
    ? [{ file: 'review.excerpt', expected: lastL2.excerpt.slice(0, 2000),
        actual: 'blocking objection without structured findings' }]
    : [];
  const verification = { ...attempt,
    review_round: priorL2.length + 1,
    prior_findings: priorBlocking.length ? priorBlocking : excerptFinding,
    // Предыдущий проверенный SHA: раннеры строят инкрементальный diff
    // prior→current, отделяя новые регрессии от уже проверенных изменений.
    ...(shaRE.test(lastL2?.sha ?? '') ? { prior_sha: lastL2.sha } : {}),
    ...(prepared ? { release_target: { finish: 'deployed', target_id: prepared.target,
      release_channel: 'isolated-static', previous_live_digest: prepared.previous.digest } } : {}) };
  let result;
  try {
    // При восстановлении прерванной проверки verify получает монотонный
    // recoverySeq отдельным контроллерным аргументом: сдача воркера не может
    // ни подменить, ни подавить счётчик восстановления.
    const verifyOptions = {
      ...(recoveredChecking ? { recoverySeq: record.recoverySeq } : {}),
      ...(record.l2Checkpoint?.verifiedCandidateSha === submission.candidate_sha
        ? { l2Checkpoint: record.l2Checkpoint } : {}),
      onL2Checkpoint: async checkpoint => {
        if (record.phase !== 'checking' || record.sha !== submission.candidate_sha) {
          throw new Error('l2_checkpoint_round_drift');
        }
        await save({ l2Checkpoint: checkpoint });
      },
    };
    result = await verify(verification, { ...submission, task_id: taskId }, verifyOptions, reportStage);
  } catch (error) {
    const message = String(error?.message ?? error);
    const leaseEvidence = `${error?.code ?? ''} ${message}`;
    if (/lease[_ ]lost|claim_not_held|claim_lost|epoch_mismatch/i.test(leaseEvidence)) {
      await save({ phase: 'lease_lost', reason: message.slice(0, 200) || 'lease_lost' });
      return visible();
    }
    await save({ phase: 'uncertain', reason: 'verify_interrupted' });
    if (error instanceof PilotDenied) throw error;
    return visible();
  }
  if (result === null || typeof result !== 'object' || typeof result.outcome !== 'string') {
    await save({ phase: 'uncertain', reason: 'verify_interrupted' });
    return visible();
  }
  if (result.outcome === 'rework') {
    let roundsHistory;
    let arbitrationUsed = record.arbitrationUsed ?? 0;
    let feedbackReason = result.reason;
    let feedbackEvidence = result.feedback;
    let feedbackSuffix = '';
    // Раунд фиксируется в истории попытки независимо от селектора (#1666 r5):
    // без workerSelector история и лимитный L2-ревью-стоп те же. Сходящаяся
    // починка не ограничена счётчиком кругов — триггеры только содержательные.
    // tree_sha берётся из реальной инспекции снимка (result.tree_sha), не из
    // слов воркера.
    const roundGateOf = workerSelector?.roundGate ?? roundGate;
    const roundSignatureOf = workerSelector?.roundSignature ?? roundSignature;
    const effectiveL2LimitOf = workerSelector?.effectiveL2ReworkLimit ?? effectiveL2ReworkLimit;
    const l2LimitExceededOf = workerSelector?.l2ReworkLimitExceeded ?? l2ReworkLimitExceeded;
    const roundFindings = Array.isArray(result.feedback?.findings)
      ? result.feedback.findings : [];
    const round = {
      sha: submission.candidate_sha,
      tree_sha: result.tree_sha ?? result.receipt?.tree_sha ?? null,
      gate: roundGateOf(result),
      signature: roundSignatureOf(result),
      blocking: roundFindings.length ? roundFindings.length : null,
      findings: roundFindings,
      excerpt: result.feedback?.excerpt ?? null,
      checkpoint: result.feedback?.checkpoint ?? result.checkpoint ?? null,
      dispute: submission.dispute ?? null,
      contradictory: result.contradictory === true,
    };
    if (result.reason === 'local_checks_failed' && result.feedback?.scopeCandidates?.length) {
      round.scopeCandidates = result.feedback.scopeCandidates;
      feedbackEvidence = { ...result.feedback, directive: `L1 cites committed files outside the fence: ${round.scopeCandidates.join(', ')}. ` +
        'Do not edit them yet. Submit scope_expansion_request: {paths: string[], reason: string, evidence: string} with this SHA and the same attempt binding.' };
    }
    roundsHistory = [...(record.roundsHistory ?? []), round];
    if (round.gate === 'l1') {
      const tail = roundsHistory.slice(-3);
      if (tail.length === 3 && tail.every(r => r.gate === 'l1') &&
          ((Boolean(round.signature) && tail.every(r => r.signature === round.signature)) ||
           (typeof round.tree_sha === 'string' && shaRE.test(round.tree_sha) &&
            tail.every(r => r.tree_sha === round.tree_sha)))) {
        return stopWith('l1_rework_loop_detected', { roundsHistory });
      }
    }
    // On the L2 ceiling, only an explicit scope referral can still be heard,
    // and only for decomposition. It must never extend the rework budget.
    const l2Limit = effectiveL2LimitOf(route.maxL2ReworkRounds);
    const atLimit = l2LimitExceededOf({ roundsHistory, limit: l2Limit });
    const limitStop = () => stopWith('l2_rework_limit_exceeded', { roundsHistory }, JSON.stringify({ limit: l2Limit }));
    // Only a scoped L2 objection can ask for early decomposition. This is a
    // referral to the independent arbiter, never authority from critic prose.
    const scopeObjection = route.teamlead && record.contract?.verbatim_request_id && round.gate === 'l2' &&
      /\b(over[- ]?scoped|mixed concerns|split (?:the |this )?card)\b/i.test([round.excerpt,
        ...roundFindings.flatMap(f => [f?.expected, f?.actual])].join('\n'));
    if (atLimit && !(workerSelector && scopeObjection)) return limitStop();
    if (workerSelector && round.gate !== 'l1') {
      const normalProgress = workerSelector.evaluateReworkProgress({ roundsHistory });
      const splitOnly = scopeObjection && !normalProgress.trigger;
      const progress = splitOnly ? { trigger: 'scope_review', kind: 'over_scoped', evidence: round } : normalProgress;
      if (progress.trigger === 'no_progress' && progress.deterministicGate) {
        // Красный детерминированный гейт без прогресса не арбитрируется.
        return stopWith('no_progress_deterministic_gate', { roundsHistory },
          JSON.stringify(progress.evidence ?? {}));
      }
      if (progress.trigger) {
        const subjectDigest = result.subject_digest ?? result.receipt?.subject_digest ?? null;
        // Спор/принятие оценивается по объединённым замечаниям: текущий раунд
        // плюс все предыдущие L2-раунды — harm=10 или DoD из прошлого раунда
        // не исчезает при новой находке.
        const priorL2Findings = roundsHistory.slice(0, -1)
          .filter(r => r.gate === 'l2')
          .flatMap(r => Array.isArray(r.findings) ? r.findings : []);
        const allFindings = [...priorL2Findings, ...roundFindings];
        let split;
        const ruling = await workerSelector.resolveArbitration({
          attempt, trigger: progress, arbitrationUsed,
          arbiter: selArbiter,
          critic: selCritic,
          ...(workerSelector.allowSameFamily === true ? { allowSameFamily: true } : {}),
          maxHarm: workerSelector.maxHarmOf(allFindings),
          subjectDigest,
          dodViolation: workerSelector.hasDodViolation?.(allFindings) === true,
          verifyHeld: (id, ep) => board.verifyHeld(id, ep),
          arbitrate: typeof workerSelector.arbitrate === 'function'
            ? async request => {
                await reportStage('arbiter');
                const raw = await workerSelector.arbitrate({ ...request,
                  ...(attempt.spec_digest !== undefined ? { spec_digest: attempt.spec_digest } : {}),
                  ...(attempt.specText !== undefined ? { specText: attempt.specText } : {}) });
                split = splitVerdict(raw);
                // Reuse the selector's non-accepting escalation path (including
                // its subject/triad/harm/budget gates). Change the recipient only
                // after the selector actually admits the bound escalation.
                return split ? { decision: 'escalate_owner', question: split.reason,
                  subject_digest: split.subject_digest } : raw;
              }
            : workerSelector.arbitrate,
        });
        if (ruling.decision === 'lease_lost') {
          await save({ phase: 'lease_lost', reason: ruling.reason, roundsHistory });
          return visible();
        }
        // Even for a scope referral, the circuit breaker forbids a fifth
        // writer round or arbiter acceptance. Only a bound split can retire it.
        if (atLimit && !(split && ruling.decision === 'escalate_owner')) return limitStop();
        if (splitOnly && !split && ['directed_rework', 'accept_with_notes'].includes(ruling.decision)) {
          // A scope-only referral confers no new acceptance or override power.
          // Keep the original critic's REWORK if the arbiter declines to split.
          arbitrationUsed = 1;
        } else if (ruling.decision === 'directed_rework') {
          arbitrationUsed = 1;
          feedbackReason = 'arbiter_directed_rework';
          feedbackEvidence = { directive: ruling.directive, findings: ruling.findings,
            trigger: progress.kind };
          feedbackSuffix = ':arb';
        } else if (ruling.decision === 'accept_with_notes') {
          // Принятие арбитра никогда не обходит печать: перед complete
          // выполняется полный seal (inspect, закреплённые входы, живые метки
          // карточки, verifyHeld) на стороне приёмки.
          if (typeof result.sealAndComplete !== 'function') {
            return stopWith('seal_port_missing', { roundsHistory });
          }
          await save({ phase: 'checking', roundsHistory, arbitrationUsed: 1,
            arbitration: ruling.receipt });
          const sealed = await result.sealAndComplete(ruling.receipt)
            .catch(e => ({ outcome: 'uncertain', reason: `seal_failed:${e?.message ?? e}` }));
          if (sealed.outcome === 'verified' && sealed.receipt?.settle === 'completed' &&
              route.finish === 'verified') {
            const settled = await board.lookup(attempt.task_id).catch(() => null);
            if (settled?.state !== 'completed' || settled.result?.sha !== submission.candidate_sha) {
              await save({ phase: 'uncertain', reason: 'completed_sha_not_confirmed' });
            } else {
              await save({ phase: 'done' });
            }
            return visible();
          }
          if (sealed.outcome === 'verified' && sealed.receipt?.settle === 'deferred') {
            if (questionGate) return askRelease(sealed);
            const blockText = `Выпуск не разрешён этим контуром. Проверен SHA ${record.sha}`;
            await save({ phase: 'blocking',
              intent: { kind: 'block', attemptId: record.attemptId, epoch: attempt.epoch,
                reason: 'release_not_authorized', blockText: blockText.slice(0, 1000) } });
            try {
              await board.block(attempt.task_id, attempt.epoch, blockText);
              await save({ phase: 'hold', reason: 'release_not_authorized',
                receipt: { kind: 'block' } });
            } catch {
              return reconcileInFlight();
            }
            return visible();
          }
          if (sealed.outcome === 'denied' && /claim_not_held/.test(sealed.reason ?? '')) {
            await save({ phase: 'lease_lost', reason: sealed.reason });
            return visible();
          }
          if (sealed.outcome === 'uncertain') {
            await save({ phase: 'uncertain', reason: sealed.reason ?? 'arbitrated_seal_unconfirmed' });
            return visible();
          }
          if (sealed.outcome === 'rework' && sealed.reason === 'fresh_base_conflict') {
            arbitrationUsed = 1;
            feedbackReason = sealed.reason;
            feedbackEvidence = sealed.feedback;
            feedbackSuffix = ':rebase';
          } else {
            await save({ phase: 'hold', reason: sealed.reason ?? 'arbitrated_seal_failed' });
            return visible();
          }
        } else if (ruling.decision === 'escalate_owner') {
          if (split) {
            if (!route.teamlead || !record.contract?.verbatim_request_id) {
              return stopWith('split_teamlead_not_enrolled', { roundsHistory, split });
            }
            await save({ phase: 'splitting', roundsHistory, arbitrationUsed: 1, split });
            return deliverSplit();
          }
          if (questionGate && ruling.question.length <= 220) {
            return askOwner({ kind: 'product', prompt: ruling.question, evidence: 'Содержательный спор L2.',
              extraState: { roundsHistory, arbitrationUsed: 1 } });
          }
          // Routes without a signed question gate can still cite a decision to
          // the writer via ordinary lease-checked rework. Never synthesize a signature.
          const twin = await consultTwin('product', ruling.question, '');
          if (!twinAuthoritative(twin)) return stopWith('arbiter_escalated_to_owner', { roundsHistory }, ruling.question);
          arbitrationUsed = 1;
          feedbackReason = 'owner_twin_citation';
          feedbackEvidence = twinFeedbackEvidence(twin);
          feedbackSuffix = ':twin';
          await save({ twinDecision: { prompt: ruling.question, ...twin } });
        } else {
          return stopWith(ruling.reason ?? 'arbitration_hold', { roundsHistory },
            JSON.stringify(ruling.evidence ?? {}));
        }
      }
    }
    const proof = await board.verifyHeld(attempt.task_id, attempt.epoch).catch(() => null);
    if (proof?.epoch !== attempt.epoch) {
      await save({ phase: 'lease_lost', reason: 'lease_lost_before_feedback', ...(roundsHistory ? { roundsHistory } : {}) });
      return visible();
    }
    const feedbackId = `${attempt.attempt_id}:${submission.candidate_sha}${feedbackSuffix}`;
    const fresh = requiresFreshRework(result, roundsHistory, record);
    const launch = fresh ? { launchId: randomBytes(16).toString('hex') } : {};
    await save({ phase: 'returning', feedbackId,
      intent: { ...launch, kind: fresh ? 'fresh_rework' : 'feedback', attemptId: record.attemptId, epoch: attempt.epoch,
        feedbackId, sha: submission.candidate_sha, turnSeq },
      ...(roundsHistory ? { roundsHistory } : {}), arbitrationUsed });
    const packet = { ...launch, attempt, feedbackId, sha: submission.candidate_sha, reason: feedbackReason, evidence: feedbackEvidence };
    const stopped = await deliverReworkFeedback({
      fresh, packet, workerRuntime, record, attempt, submission, feedbackId, turnSeq,
      save, leaseAlive, lostLease, reconcileInFlight, confirmedThreadId,
    });
    if (stopped) return stopped;
    eventBus?.emit({ kind: 'rework', phase: 'working', task_id: attempt.task_id,
      attempt_id: attempt.attempt_id, epoch: attempt.epoch, reason: feedbackReason,
      round: roundsHistory?.filter(r => r.gate === 'l2').length ?? null });
  } else if (result.outcome === 'verified' && result.receipt?.settle === 'completed' && route.finish === 'verified') {
    const settled = await board.lookup(attempt.task_id).catch(() => null);
    if (settled?.state !== 'completed' || settled.result?.sha !== submission.candidate_sha) {
      await save({ phase: 'uncertain', reason: 'completed_sha_not_confirmed' });
    } else {
      await save({ phase: 'done' });
    }
  } else if (result.outcome === 'verified' && result.receipt?.settle === 'deferred' && route.finish === 'deployed') {
    if (questionGate) return askRelease(result);
    const blockText = `Выпуск не разрешён этим контуром. Проверен SHA ${record.sha}`;
    await save({ phase: 'blocking',
      intent: { kind: 'block', attemptId: record.attemptId, epoch: attempt.epoch,
        reason: 'release_not_authorized', blockText: blockText.slice(0, 1000) } });
    try {
      await board.block(attempt.task_id, attempt.epoch, blockText);
      await save({ phase: 'hold', reason: 'release_not_authorized', receipt: { kind: 'block' } });
    } catch {
      return reconcileInFlight();
    }
  } else if (result.outcome === 'denied' &&
      /lease[_ ]lost|claim_not_held|claim_lost|epoch_mismatch/i.test(String(result.reason ?? ''))) {
    // Отказ по аренде не блокирует карточку: lease уже потерян, board.block
    // всё равно не пройдёт — фиксируется lease_lost, как при броске verify.
    await save({ phase: 'lease_lost', reason: result.reason ?? 'claim_not_held' });
  } else if (/claim_not_held/.test(String(result.reason ?? ''))) {
    await save({ phase: 'lease_lost', reason: result.reason ?? 'claim_not_held' });
  } else if (result.outcome === 'denied') {
    // Не-lease отказ приёмки (Core P1-6): локальный hold без board.block
    // оставлял карточку бесхозно захваченной до истечения аренды. Отказ
    // проходит тот же видимый путь, что и прочие стопы верификации:
    // причина пишется на карточку через board.block.
    return stopWith(result.reason ?? 'denied');
  } else if (result.outcome === 'hold' && result.reason === 'provider_quota_exhausted' &&
      record.l2Checkpoint?.verifiedCandidateSha !== submission.candidate_sha) {
    return stopWith('provider_quota_exhausted');
  } else if (result.outcome === 'hold' && result.reason === 'provider_quota_exhausted') {
    const provider = result.provider ?? {};
    const priorFailures = Number.isSafeInteger(record.l2Attempts) ? record.l2Attempts : 0;
    if (priorFailures >= 2) {
      emitTransientRecovery({ phase: 'checking', attempt: priorFailures + 1, maxAttempts: 3,
        reason_code: 'provider_quota_exhausted', outcome: 'exhausted' });
      return stopWith('provider_quota_exhausted');
    }
    const at = now();
    let resumeAt = at + 60_000;
    if (Number.isSafeInteger(provider.resetAtMs) && provider.resetAtMs > 0) {
      resumeAt = provider.resetAtMs + 300_000;
    } else if (Number.isSafeInteger(provider.retryAfterMs) && provider.retryAfterMs > 0) {
      resumeAt = at + Math.min(provider.retryAfterMs, MAX_COOLDOWN_MS);
    }
    resumeAt = Math.max(at, resumeAt);
    if (!Number.isSafeInteger(resumeAt) || resumeAt - at > MAX_COOLDOWN_MS + 300_000) {
      return stopWith('provider_quota_exhausted');
    }
    await save({ phase: 'l2_cooldown_wait', reason: 'provider_quota_exhausted', resumeAt,
      cooldownSince: at, l2Attempts: priorFailures + 1, intent: null });
    emitTransientRecovery({ phase: 'checking', attempt: priorFailures + 1, maxAttempts: 3,
      reason_code: 'provider_quota_exhausted', outcome: 'cooldown_scheduled' });
  } else {
    await save({ phase: result.outcome === 'uncertain' ? 'uncertain' : 'hold', reason: result.reason ?? 'unverified' });
  }
  return visible();
}

export async function advanceWithProjection(options) {
  const result = await advance(options);
  const { board, state, route } = options;
  if (!board.project || result.reason === 'superseded_by_split' || !['done', 'hold'].includes(result.phase)) return result;
  const record = await state.load();
  const taskId = record?.taskId ?? route.taskId;
  if (!taskId || !record?.epoch) return result;
  // A display write belongs outside the native claim/effect try blocks. If
  // it fails, the durable and native settlement are not rolled back or retried.
  if (result.phase === 'done') await board.project(taskId, record.epoch, 'completed', record.sha);
  else if ((await board.lookup(taskId)).state === 'blocked') await board.project(taskId, record.epoch, 'blocked');
  return result;
}
