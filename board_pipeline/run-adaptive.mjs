import { dirname, isAbsolute, join } from 'node:path';
import { TERMINAL_PHASES } from './daemon.mjs';
import { extractPostReviewMemoryUpdates, writeTrustedReviewReceipt } from './project-memory.mjs';
import { parseTelemetryLines, readTelemetryLines } from './telemetry.mjs';
import { evaluateAdaptiveGate } from './adaptive-gates.mjs';
import { aggregateScorecard } from './model-scorecard.mjs';
import { appendLessons, DEFAULT_MIN_REWORK_ROUNDS, distillReworkLessons,
  loadLessons, savePendingLessons, validateDistilledLessons } from './rework-distiller.mjs';
import * as workerSelector from './worker-selector.mjs';
import { assertTriadStageCompatible } from './playbook-router.mjs';
import { loadRoleRegistry } from './role-registry.mjs';
import { operatorReviewSetup, pinAttemptTriad } from './review-setup.mjs';
import { APPROVED_DEVIN_CRITICS } from './review-policy.mjs';
import { fusionModelMeta } from './review-runner.mjs';
import { planHcPanel } from './review-panel.mjs';

// V2-9b Adaptive 2-Tier Verification Gates: чистый планировщик разбиения
// проверок доверенного профиля на синхронные (L1 Docker) и отложенные
// async. Без явного включения (profile.adaptiveGates.enabled или
// thresholds.enabled) — строгий pass-through: каждый существующий профиль
// ведёт себя в точности как раньше. Fail-closed инвариант: пустой
// синхронный набор при непустом списке проверок откатывает план на
// strict_sync всех проверок — L1 никогда не пропускает проверку полностью.
export function planAdaptiveChecks({ profile, diffPaths, telemetryStats, recentRollbacks, thresholds,
  highRiskPaths } = {}) {
  const checks = Array.isArray(profile?.checks) ? profile.checks : [];
  if (profile?.adaptiveGates?.enabled !== true && thresholds?.enabled !== true) {
    return { enabled: false, mode: 'strict_sync', reason: 'disabled',
      syncChecks: checks, asyncChecks: [], decision: null };
  }
  const decision = evaluateAdaptiveGate({ checks, diffPaths, telemetryStats, recentRollbacks, thresholds,
    highRiskPaths });
  if (decision.syncFastChecks.length === 0 && checks.length > 0) {
    return { enabled: true, mode: 'strict_sync', reason: 'empty_sync_fallback',
      syncChecks: checks, asyncChecks: [], decision };
  }
  return { enabled: true, mode: decision.mode, reason: decision.reason,
    syncChecks: decision.syncFastChecks, asyncChecks: decision.asyncHeavyChecks, decision };
}

// Телеметрия адаптивного гейта фильтруется до оценки circuit breaker:
// открытые (незавершённые) попытки и строки других repo_id не участвуют
// в rolling-окне. Записи без repo_id неприписываемы и сохраняются —
// отбрасываются только строки с явным чужим repo_id.
export function filterAdaptiveTelemetry(entries, repoId) {
  return (Array.isArray(entries) ? entries : []).filter(entry =>
    entry?.open !== true &&
    (entry?.repo_id === undefined || entry.repo_id === repoId));
}

// AUDIT-0b fail-closed планировщик адаптивных проверок с внедряемым IO:
// детерминированно тестируемая сердцевина adaptiveLocalPlan. До появления
// async post-L1 раннера с rollback-обработчиком любой optimistic_async план
// откатывается на strict_sync всех проверок профиля (async_runner_unavailable),
// а сбой чтения diff/телеметрии — fail-closed на тот же strict_sync
// (adaptive_input_error): пустые diffPaths/recentAttempts никогда не
// подменяют реальные входы планировщика.
export async function adaptiveLocalPlanCore({ trusted, readDiffPaths, readTelemetryEntries,
  repoId = null, emit = null, identity = {} } = {}) {
  if (trusted?.adaptiveGates?.enabled !== true) return null;
  const allChecks = Array.isArray(trusted.checks) ? trusted.checks : [];
  const gates = trusted.adaptiveGates;
  let inputError = null;
  let diffPaths = [];
  try {
    const paths = await readDiffPaths();
    diffPaths = Array.isArray(paths) ? paths : [];
  } catch (error) {
    inputError = error;
  }
  let telemetryEntries = [];
  if (inputError === null) {
    try {
      const entries = await readTelemetryEntries();
      telemetryEntries = Array.isArray(entries) ? entries : [];
    } catch (error) {
      inputError = error;
    }
  }
  let plan;
  let failClosed = null;
  let plannerMode = null;
  let plannerReason = null;
  if (inputError !== null) {
    plan = { enabled: true, mode: 'strict_sync', reason: 'adaptive_input_error',
      syncChecks: allChecks, asyncChecks: [], decision: null };
    failClosed = 'adaptive_input_error';
  } else {
    plan = planAdaptiveChecks({ profile: trusted, diffPaths,
      telemetryStats: gates.telemetryStats ?? null,
      recentRollbacks: filterAdaptiveTelemetry(telemetryEntries, repoId),
      thresholds: gates.thresholds ?? gates,
      highRiskPaths: gates.highRiskPaths ?? gates.high_risk_paths });
    plannerMode = plan.mode;
    plannerReason = plan.reason;
    if (plan.mode === 'optimistic_async' || plan.asyncChecks.length > 0) {
      plan = { ...plan, mode: 'strict_sync', reason: 'async_runner_unavailable',
        syncChecks: allChecks, asyncChecks: [] };
      failClosed = 'async_runner_unavailable';
    }
  }
  // deferredAsyncChecks — что планировщик хотел отложить (до fail-closed
  // отката): исполнение всегда синхронное, метаданные фиксируют намерение
  // планировщика для наблюдаемости.
  const deferredAsyncChecks = (plan.decision?.decisions ?? [])
    .filter(entry => entry.disposition === 'async').map(entry => entry.id);
  const metadata = { mode: plan.mode, reason: plan.reason,
    syncCount: plan.syncChecks.length, asyncCount: plan.asyncChecks.length,
    deferredAsyncChecks,
    ...(failClosed !== null ? { failClosed, plannerMode, plannerReason } : {}) };
  const note = { kind: 'adaptive_gate_decision', phase: 'l1_local',
    task_id: identity.task_id, attempt_id: identity.attempt_id, epoch: identity.epoch,
    mode: plan.mode, reason: plan.reason,
    detail: { syncCount: metadata.syncCount, asyncCount: metadata.asyncCount,
      ...(failClosed !== null ? { failClosed, plannerMode, plannerReason } : {}) } };
  if (typeof emit === 'function') emit(note);
  return { plan, metadata };
}

// V2-9b: адаптивное разбиение проверок активируется только явным
// adaptiveGates.enabled доверенного профиля. Входы планировщика —
// read-only: diff кандидата из git и журнальные попытки телеметрии
// того же root; сбой их чтения — fail-closed strict_sync всех проверок,
// а не план на пустых входах (AUDIT-0b). До появления async post-L1
// раннера optimistic_async откатывается на синхронное исполнение всех
// проверок. Решение фиксируется read-only событием
// adaptive_gate_decision; formal-проверки остаются синхронными по
// контракту гейта, Tamper Gate и Scope Fence не обходятся.
export async function adaptiveLocalPlan(binding, trusted, { rawGit, route, root, attempt, eventBus }) {
  if (trusted?.adaptiveGates?.enabled !== true) return null;
  return adaptiveLocalPlanCore({ trusted,
    readDiffPaths: async () => {
      const names = await rawGit('diff', '--no-renames', '-z', '--name-only',
        route.base, binding.candidate_sha, '--');
      return names.split('\0').filter(name => name.length > 0);
    },
    readTelemetryEntries: async () => {
      const lines = await readTelemetryLines(join(root, 'telemetry.jsonl'));
      return parseTelemetryLines(lines).entries;
    },
    repoId: attempt.repo_id ?? route.repoId ?? null,
    identity: { task_id: attempt.task_id, attempt_id: attempt.attempt_id, epoch: attempt.epoch },
    emit: note => {
      eventBus?.emit(note);
      console.log(JSON.stringify(note));
    } });
}

// Ужесточение git на worker-writable worktree: конфигурация репозитория и
// пользовательский/системный gitconfig никогда не исполняют код от имени
// доверенного контроллера — ни fsmonitor, ни hooks, ни external diff.
export const HARDENED_GIT_CONFIG = Object.freeze([
  '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'diff.external=',
]);

export function hardenedGitEnv(base = process.env) {
  return { ...(base ?? {}), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
}

// merge-base --is-ancestor завершается ненулевым кодом для не-предка: это
// данные (нет стабильной точки), а не сбой — иначе выброс внутри capture
// зацикливает попытку на одном и том же вопросе владельца.
export async function ancestorOrNull(git, base, sha) {
  try {
    await git('merge-base', '--is-ancestor', base, sha);
  } catch {
    return null;
  }
  return sha;
}

// Активный in-flight воркер не убивается при graceful shutdown/SIGTERM и по
// истечении pilot wait: остановка допустима только в терминальной фазе.
export function shouldStopWorkerOnShutdown({ recordPhase, resultPhase } = {}) {
  return TERMINAL_PHASES.has(recordPhase ?? resultPhase);
}

const REF_COMPONENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const refComponent = value => {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  return typeof text === 'string' && REF_COMPONENT_RE.test(text) && !text.includes('..') ? text : null;
};

// Долговременный ref закрытой попытки: verified-кандидат закрепляется под
// refs/darkfactory/verified/<task_id>/<attempt_id>, held — под /held/. Без
// компонентов или полного sha закреплять нечего — null, а не частичный ref.
export function candidatePinRef({ phase, record } = {}) {
  const kind = phase === 'done' ? 'verified' : phase === 'hold' ? 'held' : null;
  if (kind === null) return null;
  const sha = record?.sha;
  if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) return null;
  const taskId = refComponent(record?.taskId);
  const attemptId = refComponent(record?.attemptId);
  if (taskId === null || attemptId === null) return null;
  return { ref: `refs/darkfactory/${kind}/${taskId}/${attemptId}`, sha };
}

// Queue-режим: durable ref выписывается строго ДО reset --hard на base —
// проверенный/удержанный candidate_sha никогда не осиротеет при сбросе
// worktree. Сбой закрепления пробрасывается и останавливает сброс: потерять
// verified-коммит хуже, чем остановить демон с нетронутым деревом.
// Деструктивные reset --hard/clean -fd идут строго после доказательства,
// что checkout — ожидаемая ветка слота (или отделённый HEAD ровно на base
// либо candidate_sha попытки) и воркер остановлен: reset на чужой ветке
// передвинул бы ЕЁ указатель на base, а clean -fd стёр бы чужую работу.
// Расхождение — карантин: дерево не трогается, журналируется
// branch_mismatch_quarantined/worker_not_stopped_quarantined и демон
// останавливается с нетронутым checkout вместо разрушения чужой ветки.
export const QUEUE_CHECKOUT_QUARANTINE = Object.freeze({
  branch: 'branch_mismatch_quarantined',
  worker: 'worker_not_stopped_quarantined',
});
export async function resetQueueWorktree({ git, base, phase, record, branch,
  workerStopped = false, log = note => console.log(JSON.stringify(note)) } = {}) {
  const pin = candidatePinRef({ phase, record });
  if (pin !== null) await git('update-ref', pin.ref, pin.sha);
  const currentBranch = await git('branch', '--show-current');
  const head = await git('rev-parse', 'HEAD');
  const candidate = typeof record?.sha === 'string' && /^[a-f0-9]{40}$/.test(record.sha)
    ? record.sha : null;
  const branchOk = typeof branch === 'string' && branch !== '' && currentBranch === branch;
  const detachedOk = currentBranch === '' && (head === base || (candidate !== null && head === candidate));
  if ((!branchOk && !detachedOk) || workerStopped !== true) {
    const kind = !branchOk && !detachedOk
      ? QUEUE_CHECKOUT_QUARANTINE.branch : QUEUE_CHECKOUT_QUARANTINE.worker;
    const note = { kind, phase, branch: currentBranch, expectedBranch: branch ?? null,
      head, base, task_id: record?.taskId ?? null, attempt_id: record?.attemptId ?? null,
      workerStopped: workerStopped === true };
    if (typeof log === 'function') log(note);
    throw new Error(kind);
  }
  await git('reset', '--hard', base);
  await git('clean', '-fd');
}

const ACCEPTED_MEMORY_OUTCOMES = new Set(['done', 'accepted', 'verified']);

// Доверенный пост-шаг записи в Project Memory после подтверждённого REVIEW_OK:
// при rework/hold/отсутствии REVIEW_OK квитанция не выписывается и память не
// обновляется. При успехе выписывает HMAC-подписанную квитанцию в
// trustedReceiptDir и вызывает закреплённый writer.recordUpdate(...).
export async function recordPostReviewMemory({
  writer,
  trustedReceiptDir,
  hmacKey,
  projectId,
  worktree,
  result,
  outcome,
  reviewReceipt,
  attempt,
  submission,
  worker,
  reviewer,
  updates,
}) {
  if (!writer) return { recorded: false, reason: 'writer_not_configured' };
  const res = result ?? outcome;
  const finalStatus = res?.outcome ?? res?.status;
  const receipt = reviewReceipt ?? res?.review;
  if (!ACCEPTED_MEMORY_OUTCOMES.has(finalStatus) || receipt?.verdict !== 'REVIEW_OK') {
    return { recorded: false, reason: 'not_review_ok' };
  }
  const verifiedSha = submission?.candidate_sha ?? res?.sha ?? receipt?.sha;
  if (typeof verifiedSha !== 'string' || !/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(verifiedSha)) {
    return { recorded: false, reason: 'invalid_sha' };
  }
  if (receipt?.sha !== undefined && receipt.sha !== verifiedSha) {
    return { recorded: false, reason: 'sha_mismatch' };
  }
  const resolvedUpdates = Array.isArray(updates) && updates.length > 0
    ? updates
    : extractPostReviewMemoryUpdates({ result: res, attempt, reviewReceipt: receipt, verifiedSha });
  if (!Array.isArray(resolvedUpdates) || resolvedUpdates.length === 0) {
    return { recorded: false, reason: 'no_updates' };
  }
  const receiptPath = join(
    trustedReceiptDir,
    `review-${attempt.task_id}-${attempt.attempt_id}-${verifiedSha.slice(0, 12)}.receipt.json`,
  );
  try {
    await writeTrustedReviewReceipt({
      receiptPath,
      trustedReceiptDir,
      hmacKey,
      worktree,
      receipt: {
        role: 'controller',
        verdict: 'REVIEW_OK',
        sha: verifiedSha,
        worker,
        reviewer,
        sourceCard: String(attempt.task_id),
      },
    });
    const saved = await writer.recordUpdate({ projectId, receiptPath, updates: resolvedUpdates });
    return { recorded: true, receiptPath, result: saved };
  } catch (error) {
    return {
      recorded: false,
      reason: 'post_review_memory_write_failed',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function createAttemptLearning({ ab, root, tree, state, route, lessonsPath: override,
  pendingLessonsPath: pendingOverride }) {
  const configuredPath = override ?? (process.env.DF_LESSONS_PATH || null);
  if (configuredPath !== null) {
    if (!isAbsolute(configuredPath)) throw new Error('lessons_store_path_not_absolute');
    if (typeof tree !== 'string' || !isAbsolute(tree)) throw new Error('lessons_store_worktree_required');
  }
  if (pendingOverride !== undefined && pendingOverride !== null) {
    if (!isAbsolute(pendingOverride)) throw new Error('lessons_store_path_not_absolute');
    if (typeof tree !== 'string' || !isAbsolute(tree)) throw new Error('lessons_store_worktree_required');
  }
  const lessonsPath = configuredPath ?? join(root, 'lessons.jsonl');
  // V16-01: pending-стóр настраивается тем же параметром рядом с основным
  // хранилищем (default — прежний lessons-pending.jsonl в root), чтобы
  // repo-scoped hc-разбиение покрывало оба файла одинаковыми границами.
  const pendingPath = pendingOverride ?? join(root, 'lessons-pending.jsonl');
  // run-isolated supplies the canonical worktree. Pin the store's parent so
  // the distiller checks it for symlinks even before the first file exists.
  const storeBounds = { allowedDir: configuredPath === null ? root : dirname(lessonsPath),
    outside: [tree] };
  const pendingBounds = { allowedDir: dirname(pendingPath), outside: [tree] };
  const currentLessons = async () => {
    if (ab) return [];
    const existing = await loadLessons(lessonsPath, storeBounds);
    if (!existing.length) return [];
    // Инъектируются канонические правила каталога и явно одобренные
    // владельцем уроки; неодобренные pending, ослабляющие и подделанные
    // записи отсекаются гейтом, а не доходят до промпта.
    const { accepted } = validateDistilledLessons(existing, { allowApproved: true });
    return accepted;
  };
  // Скоркард для динамического роутинга: журнал телеметрии того же root.
  // Любая деградация — null → resolveTriad откатывается к дефолтной триаде.
  const currentScorecard = async () => {
    if (ab) return null;
    try {
      const lines = await readTelemetryLines(join(root, 'telemetry.jsonl'));
      return aggregateScorecard(lines);
    } catch {
      return null;
    }
  };
  // Дистилляция после закрытия карточки с >=2 раундами REWORK. Fail-open:
    // урок не может сломать приёмку — ошибка только журналируется.
  const distillClosedAttempt = async () => {
    if (ab) return;
    try {
      const record = await state.load();
      const rounds = Array.isArray(record?.roundsHistory) ? record.roundsHistory : [];
      if (rounds.length < DEFAULT_MIN_REWORK_ROUNDS) return;
      const candidates = distillReworkLessons(rounds,
        { cardId: String(record.taskId ?? route.taskId ?? 'unknown') });
      if (!candidates.length) return;
      const existing = await loadLessons(lessonsPath, storeBounds);
      // V16-01: повтор уже хранящегося канонического урока — аккумуляция
      // occurrences/evidence_cards через merge, а не мёртвый lesson_duplicate.
      const { accepted, pending, rejected, accumulated } =
        validateDistilledLessons(candidates, { existing, allowAccumulate: true });
      const merge = [...accepted, ...accumulated];
      if (merge.length) {
        await appendLessons(lessonsPath, merge, storeBounds);
      }
      if (pending.length) {
        await savePendingLessons(pendingPath, pending, pendingBounds);
      }
      if (pending.length || rejected.length) {
        console.log(JSON.stringify({ kind: 'lessons_gate',
          pending: pending.map(lesson => lesson.id), rejected }));
      }
    } catch (error) {
      console.error(`rework-distiller: ${String(error?.message ?? error).split('\n')[0]}`);
    }
  };
  return { currentLessons, currentScorecard, distillClosedAttempt };
}

// Routing Policy v2: зависимость от acp-zcode-start снята. Допущены
// acp-devin/swe-2-1-* (плюс legacy swe-2-high) и
// acp-antigravity-acp/gemini-4-neon; харнесс pi — с аттестованными
// openai/gpt-6.3-astra и openai/gpt-6.2-sol либо моделями
// opencode-go/deepseek-* (см. opencodeGoPolicyViolation).
const approved = [
  { provider: 'acp-devin', model: 'swe-2-high' },
  { provider: 'acp-devin', model: 'swe-2-1-medium' },
  { provider: 'acp-devin', model: 'swe-2-1-high' },
  { provider: 'acp-devin', model: 'swe-2-1-xhigh' },
  { provider: 'acp-devin', model: 'swe-2-1-max' },
  { provider: 'acp-antigravity-acp', model: 'gemini-4-neon' },
  { provider: 'pi', model: 'openai/gpt-6.3-astra' },
  { provider: 'pi', model: 'openai/gpt-6.2-sol' },
];
const approvedDevinModels = new Set(APPROVED_DEVIN_CRITICS.map(pin => pin.model));
const approvedZcodeModels = new Set(['glm-5.3-flash', 'glm-5.3']);
for (const account of ['account:zai-start-plan', 'account:zai-individual-coding-plan']) {
  for (const model of ['glm-5.3-flash', 'glm-5.3']) approvedZcodeModels.add(`${account}/${model}`);
}
export const isApprovedWorker = bb =>
  approved.some(e => e.provider === bb?.provider && e.model === bb?.model) ||
  (['acp-devin', 'devin'].includes(bb?.provider) && typeof bb.model === 'string' &&
    approvedDevinModels.has(bb.model)) ||
  (['acp-zcode-start', 'zcode'].includes(bb?.provider) && typeof bb.model === 'string' &&
    approvedZcodeModels.has(bb.model.toLowerCase())) ||
  (bb?.provider === 'acp-devin' && typeof bb.model === 'string' &&
    fusionModelMeta(bb.model) !== null) ||
  (bb?.provider === 'pi' && typeof bb.model === 'string' &&
    /^opencode-go\//i.test(bb.model) &&
    workerSelector.workerFamily(bb) === 'deepseek');

export function baseWorkerFromPolicy(policy) {
  const bb = policy?.bb;
  if (typeof bb?.provider === 'string' && bb.provider.trim() !== '' &&
      typeof bb?.model === 'string' && bb.model.trim() !== '') {
    return { provider: bb.provider, model: bb.model,
      ...(typeof bb.reasoningLevel === 'string' && bb.reasoningLevel !== ''
        ? { reasoningLevel: bb.reasoningLevel } : {}) };
  }
  return workerSelector.PRIMARY_WORKER;
}

// A configured chain replaces (never extends) the historical implicit reserves.
// Resolve all roles before the first writer, using the same operator admission
// and skill bindings as the primary. An invalid reserve rejects the policy.
async function policyFallbackTriads(p, pinned, reviewSetup) {
  if (!Array.isArray(p.workerFallbacks) || p.policyDigest !== undefined) throw new Error('worker_fallback_policy_invalid');
  const primary = pinned.plan[0];
  if (!isApprovedWorker(primary)) throw new Error('worker_not_approved');
  const triads = [{ worker: primary, critic: pinned.critic, arbiter: pinned.arbiter }];
  const { allowlist } = workerSelector.normalizeRoutingPolicy(p);
  for (const entry of p.workerFallbacks) {
    if (!isApprovedWorker(entry) || Object.keys(entry).some(k => !['provider', 'model', 'reasoningLevel', 'critic'].includes(k)) ||
        (entry.reasoningLevel !== undefined && !['low', 'medium', 'high', 'xhigh', 'max'].includes(entry.reasoningLevel))) throw new Error('worker_fallback_invalid');
    const { critic: override, ...worker } = entry;
    if (triads.some(t => t.worker.provider === worker.provider && t.worker.model === worker.model)) throw new Error('worker_fallback_duplicate');
    let critic = pinned.critic;
    if (override !== undefined) {
      if (!override || typeof override.provider !== 'string' || typeof override.model !== 'string' ||
          Object.keys(override).some(k => !['provider', 'model', 'reasoningLevel'].includes(k))) throw new Error('worker_fallback_critic_invalid');
      const key = p.route.checkProfile;
      const setup = await operatorReviewSetup({ ...p, bb: worker, arbiter: pinned.arbiter,
        profiles: { ...p.profiles, [key]: { ...p.profiles?.[key], review: { ...override,
          ...(reviewSetup.skills?.length ? { skills: reviewSetup.skills } : {}) } } } });
      const approved = pinAttemptTriad({ routed: { selected: setup }, reviewSetup: setup });
      if (approved.outcome === 'rejected' || JSON.stringify(setup.skills) !== JSON.stringify(reviewSetup.skills)) throw new Error('worker_fallback_critic_not_approved');
      critic = approved.critic;
    }
    for (const [role, spec] of Object.entries({ worker, critic })) {
      if (allowlist[role].length && !allowlist[role].some(s => s.provider === spec.provider && s.model === spec.model)) throw new Error('worker_fallback_not_in_allowlist');
    }
    workerSelector.assertTriadIndependent(
      { executor: worker, critic, arbiter: pinned.arbiter },
      { allowSameFamily: workerSelector.policyAllowsSameFamily(p) },
    );
    triads.push({ worker, critic, arbiter: pinned.arbiter });
  }
  return triads;
}

export function assertHcRoles(p, { worker, critic, arbiter }, ab) {
  const profile = p.profiles?.[p.route.checkProfile];
  if (!p.arbiter || !profile?.review) throw new Error('hc_role_pin_required');
  return planHcPanel({ executor: worker, primary: critic, arbiter, policy: profile.reviewPanel, experiment: Boolean(ab) });
}

export function createTriadRouter({ currentScorecard, p, reviewSetup, ab, foreman, route, hc = false }) {
  // VS-4.2 (#1263): триада резолвится один раз — при запуске попытки —
  // контроллером через pinTriad и закрепляется в записи (spawn, L2,
  // арбитраж, seal идут на одной тройке; скоркард не перечитывается на
  // каждом тике). Любая деградация — проверенный откат resolveTriad.
  return async ({ attempt } = {}) => {
    const routed = workerSelector.resolveTriad({
      ...(attempt?.labels?.size !== undefined ? { size: attempt.labels.size } : {}),
      ...(attempt?.labels?.domain !== undefined ? { domain: attempt.labels.domain } : {}),
      policy: p,
      scorecard: await currentScorecard(),
      base: { worker: baseWorkerFromPolicy(p),
        critic: reviewSetup.critic, arbiter: reviewSetup.arbiter },
      log: note => console.log(JSON.stringify(note)),
    });
    const pinned = pinAttemptTriad({ routed, reviewSetup });
    if (pinned.outcome !== 'rejected' && p.workerFallbacks !== undefined) {
      if (ab) return { outcome: 'rejected', reason: 'worker_fallback_ab_conflict' };
      try {
        pinned.triads = await policyFallbackTriads(p, pinned, reviewSetup);
        pinned.plan = pinned.triads.map(t => t.worker);
      } catch (error) { return { outcome: 'rejected', reason: error.reason ?? 'worker_fallback_policy_invalid' }; }
    }
    if (hc && pinned.outcome !== 'rejected') {
      // Reserves are explicitly enrolled workerFallbacks, never the historical
      // implicit list appended to scorecard selections.
      if (!pinned.triads) pinned.plan = pinned.plan.slice(0, 1);
      try {
        for (const triad of pinned.triads ?? [{ worker: pinned.plan[0], critic: pinned.critic, arbiter: pinned.arbiter }]) {
          assertHcRoles(p, triad, ab);
        }
      } catch (err) { return { outcome: 'rejected', reason: err.reason ?? 'hc_invalid_role_plan' }; }
    }
    // Закреплённая триада сверяется с аттестованным RO-транспортом
    // стадий выбранного плейбука ДО запуска писателя: несовместимый слот
    // (например, Devin в executor-стадии или Neon high под Landlock)
    // отклоняется здесь, а не после работы писателя и L1.
    if (pinned?.outcome !== 'rejected' && (foreman !== null || ab?.arm === 'foreman')) {
      const seat = ab?.arm === 'foreman'
        ? { registry: ab.registry, playbook: ab.playbook }
        : null;
      const registry = seat?.registry ?? await loadRoleRegistry(foreman.catalog);
      const playbook = seat?.playbook ?? foreman.playbook;
      if (seat === null && (registry.digest !== foreman.registryDigest ||
          !Object.hasOwn(registry.playbooks, playbook))) {
        throw new Error('foreman_registry_unconfirmed');
      }
      // Каждый кандидат плана может стать фактическим исполнителем
      // (резерв подменяет первичного) — проверяются все.
      const workers = Array.isArray(pinned.plan) && pinned.plan.length
        ? pinned.plan : workerSelector.selectWorker({ route });
      for (const worker of workers) {
        try {
          assertTriadStageCompatible({ registry, playbook,
            triad: pinned.triads?.find(t => t.worker === worker) ?? { worker, critic: pinned.critic, arbiter: pinned.arbiter } });
        } catch (cause) {
          return { outcome: 'rejected', reason: cause instanceof Error
            ? cause.message : 'foreman_triad_transport_incompatible' };
        }
      }
    }
    return pinned;
  };
}
