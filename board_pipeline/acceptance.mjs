// Ядро приёмки F1: submit → local_checks → review → completed | blocked.
// Все внешние эффекты — только через порты. Журнал append-only: intent ДО эффекта.

import { execFile } from 'node:child_process';
import { open, readFile, appendFile, lstat, realpath, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { buildSubject, canonicalJson, subjectDigest } from './subject.mjs';
import { assertCrossFamily, hasValidFinding, ReviewDenied } from './review-runner.mjs';
import { DEVIN_ISOLATION, evaluateAutoApprove, isDevinReview, isLegacyPiReview, isNeonArbiter, isNeonReview, isSolArbiter,
  isReviewSkillList, NEON_ISOLATION, parseApprovalPolicy, partitionFindingsBySeverity,
  validateArbiterScore } from './review-policy.mjs';
import { l2RunnableSpec, runnerReviewSpec } from './review-runner.mjs';
import { assertTriadIndependent, opencodeGoPolicyViolation,
  retiredProviderViolation, workerFamily } from './worker-selector.mjs';
import { isValidL1Profile } from './l1-profiles.mjs';
import { isWorkerThreadId } from './worker-runtime.mjs';
import { resolveFieldPolicy } from './field-mode.mjs';
import { DEFAULT_PROFILE_RELPATH, parseProjectProfileBytes } from './taste-profile.mjs';
import { compareAgainstBaseline, extractFailedTests } from './baseline-cache.mjs';
import { analyzeBlastRadius } from './blast-radius.mjs';
import { summarizeMandatoryProofFailure, verifyMandatoryProof } from './mandatory-proof.mjs';
import { validateSubmissionNotes } from './scope-fence.mjs';

const HANDOFF_KEYS = [
  'task_id',
  'worker_thread_id',
  'base_sha',
  'candidate_sha',
  'worktree',
  'check_profile',
];

// Доверенная привязка попытки пишется только контроллером.
const ATTEMPT_KEYS = [
  'attempt_id',
  'task_id',
  'epoch',
  'bb_thread_id',
  'worktree',
  'base_sha',
  'check_profile',
  'finish',
];

// Контракт приёмки, закреплённый контроллером при claim (метки карточки): необязателен
// для ручного v1, но обязателен целиком, когда задан хоть один его обязательный член.
const ATTEMPT_OPTIONAL = [
  'repo_id',
  'tree_sha',
  'spec_digest',
  'policy_digest',
  'fixtures_digest',
  'l1_profile',
  'release_target',
  'has_ui',
  'executor',
  'arbiter',
  'triad',
  'fallback_reason',
  'attempted_workers',
  'review_round',
  'prior_findings',
  'prior_sha',
  'category',
  'labels',
  'allowed_paths',
  'field_mode',
  'task_plan',
];
const CONTRACT_REQUIRED = ['repo_id', 'spec_digest', 'policy_digest'];
const RELEASE_TARGET_KEYS = ['finish', 'target_id', 'release_channel', 'previous_live_digest'];

// Сдача воркера: типизированный результат, без worktree/профиля/команд/токена.
const SUBMISSION_KEYS = ['task_id', 'epoch', 'attempt_id', 'worker_thread_id', 'candidate_sha'];
const SUBMISSION_OPTIONAL = ['dispute', 'notes'];

const SHA_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const REPO_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
const acceptedWorkerThreadId = value =>
  typeof value === 'string' && value.length <= 64 && isWorkerThreadId(value);
const ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const REVIEW_OK = 'REVIEW_OK';
const REVIEW_BLOCKED = 'REVIEW_BLOCKED';
const REVIEW_ESCALATE = 'REVIEW_ESCALATE';
const FINISH = new Set(['verified', 'deployed']);
const execGit = promisify(execFile);

// Read bytes from the enrolled commit, never from the candidate checkout or a Git replacement ref.
export async function baseFieldPolicy(binding) {
  let baseProfile = null, baseProfileDigest = null;
  const git = (...args) => execGit('git', ['--no-replace-objects', ...args], { cwd: binding.worktree,
    encoding: 'buffer', maxBuffer: 256 * 1024, timeout: 10_000 });
  try {
    // An empty listing at a valid commit is absence; a bad ref or unreadable blob is not.
    if (!SHA_RE.test(binding.base_sha)) throw new Error('invalid_base');
    if ((await git('ls-tree', binding.base_sha, '--', DEFAULT_PROFILE_RELPATH)).stdout.length) {
      const { stdout } = await git('show', `${binding.base_sha}:${DEFAULT_PROFILE_RELPATH}`);
      baseProfile = parseProjectProfileBytes(stdout);
      baseProfileDigest = createHash('sha256').update(stdout).digest('hex');
    }
  } catch (error) {
    // Port-backed inspections may have no local checkout. They cannot grant fast-track.
    const noCheckout = error.code === 'ENOENT' &&
      await lstat(binding.worktree).then(() => false, err => err.code === 'ENOENT');
    if (!noCheckout) throw new Error('project_profile_invalid', { cause: error });
  }
  const fieldPolicy = resolveFieldPolicy({ repoFieldMode: baseProfile?.fieldMode ?? 'brownfield',
    cardFieldMode: binding.field_mode ?? null, taskPlan: binding.task_plan ?? baseProfile?.defaultPlan ?? null });
  return { fieldPolicy, baseProfileDigest };
}

class Denied extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

function sanitize(s) {
  return String(s).replace(/[^A-Za-z0-9_.-]/g, '_');
}

function runId(taskId, sha, version) {
  return `run-${sanitize(taskId)}-${sanitize(sha)}-v${sanitize(version)}`;
}

// Имя журнала ограничено байтами ФС: длинный составной ключ детерминированно
// сворачивается в хэш — тот же запуск всегда получает тот же файл.
function journalId(id) {
  return id.length <= 200 ? id : `run-${createHash('sha256').update(id).digest('hex')}`;
}

function validateHandoff(handoff) {
  if (handoff === null || typeof handoff !== 'object' || Array.isArray(handoff)) {
    throw new Denied('handoff_not_object');
  }
  const keys = Object.keys(handoff);
  for (const k of keys) {
    if (!HANDOFF_KEYS.includes(k)) throw new Denied(`unexpected_field:${k}`);
  }
  for (const k of HANDOFF_KEYS) {
    if (typeof handoff[k] !== 'string' || handoff[k].length === 0) {
      throw new Denied(`missing_field:${k}`);
    }
  }
  if (!/^[1-9][0-9]{0,14}$/.test(handoff.task_id)) throw new Denied('invalid_task_id');
  if (!acceptedWorkerThreadId(handoff.worker_thread_id)) throw new Denied('invalid_worker_thread');
  if (!path.isAbsolute(handoff.worktree)) throw new Denied('worktree_not_absolute');
  if (!SHA_RE.test(handoff.candidate_sha)) throw new Denied('candidate_sha_not_full');
  if (!SHA_RE.test(handoff.base_sha)) throw new Denied('base_sha_not_full');
}

function validatePolicy(policy, checkProfile, { allowNeon = false, pinned = false } = {}) {
  if (policy === null || typeof policy !== 'object') throw new Denied('policy_not_object');
  if (typeof policy.version !== 'string' && typeof policy.version !== 'number') {
    throw new Denied('policy_version_missing');
  }
  if (String(policy.version).length > 64) throw new Denied('policy_version_too_long');
  const profiles = policy.profiles;
  if (profiles === null || typeof profiles !== 'object') throw new Denied('profiles_missing');
  const profile = Object.hasOwn(profiles, checkProfile) ? profiles[checkProfile] : null;
  if (profile === null || typeof profile !== 'object') {
    throw new Denied(`unknown_profile:${checkProfile}`);
  }
  // Заданный l1Profile обязан быть именем из доверенного реестра —
  // fail-closed до любой проверки ревью и любого эффекта.
  if (profile.l1Profile !== undefined && !isValidL1Profile(profile.l1Profile)) {
    throw new Denied(`unknown_l1_profile:${String(profile.l1Profile)}`);
  }
  // Тот же реестр действует на l1Profile внутри каждого рецепта профиля:
  // ручной submit/accept с невалидным recipe.l1Profile (включая visual при
  // has_ui=false) отклоняется до любого эффекта, а явный рецепт,
  // расходящийся с явным profile.l1Profile, — мисматч, а не приоритет.
  for (const recipe of [...(Array.isArray(profile.checks) ? profile.checks : []),
    profile.check, profile.visual]) {
    if (recipe?.l1Profile === undefined) continue;
    if (!isValidL1Profile(recipe.l1Profile)) {
      throw new Denied(`unknown_l1_profile:${String(recipe.l1Profile)}`);
    }
    if (profile.l1Profile !== undefined && recipe.l1Profile !== profile.l1Profile) {
      throw new Denied('l1_profile_mismatch');
    }
  }
  const legacy = isLegacyPiReview(profile.review) ||
    (isSolArbiter(profile.review) && profile.review.reasoningLevel === 'medium');
  const neon = allowNeon && isNeonReview(profile.review) && isReviewSkillList(profile.review.skills);
  const devin = isDevinReview(profile.review) &&
    (profile.review.skills === undefined || isReviewSkillList(profile.review.skills));
  // Routed-допуск только при закреплённой триаде попытки: без пина
  // routed-профиль не подтверждён маршрутом и не допускается.
  const routed = pinned && isRoutedReview(profile.review);
  if (!legacy && !neon && !devin && !routed) {
    throw new Denied('review_profile_not_approved');
  }
  return profile;
}

// Динамически routed критик (Board #1263): допускается только spec,
// прошедший политику #1247 — валидная пара provider/model, 0 zcode,
// DeepSeek-only в opencode-go и аттестованное семейство. Независимость
// триады проверяется ниже отдельно, как для первичного, так и routed.
function isRoutedReview(review) {
  // Google-семейство (любой Neon и acp-antigravity-acp, независимо от
  // reasoningLevel) обслуживается строго neon-веткой со skills-гейтом —
  // routed-допуск не должен обходить isReviewSkillList.
  if (workerFamily(review) === 'google') return false;
  if (review?.provider === 'devin' || review?.provider === 'acp-devin') return false;
  if (!validWorkerSpec(review) || typeof review.model !== 'string' ||
      review.model.length === 0) return false;
  // Строго аттестованная модель из MODEL_FAMILY: egress у провайдера сам
  // по себе не допускает — синтетическая модель 'openai' без записи в
  // таблице семейств отклоняется.
  if (workerFamily(review) === null) return false;
  if (retiredProviderViolation(review) ?? opencodeGoPolicyViolation(review)) return false;
  // Routed-критик обязан быть исполняем реальным L2-раннером: провайдер
  // с egress-allowlist, иначе срыв model_proxy_allowlist_invalid позже.
  return l2RunnableSpec(review);
}

function strictKeys(record, allowed, optional = []) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    throw new Denied('record_not_object');
  }
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key) && !optional.includes(key)) throw new Denied(`unexpected_field:${key}`);
  }
  for (const key of allowed) {
    if (typeof record[key] === 'string' && record[key].length > 0) continue;
    if (key === 'epoch' && Number.isSafeInteger(record.epoch) && record.epoch > 0) continue;
    throw new Denied(`missing_field:${key}`);
  }
}

// Контракт либо отсутствует целиком (ручной v1 без манифеста), либо закреплён полностью.
// tree_sha в попытке необязателен: он берётся из реального Git-снимка при инспекции.
function validateContract(attempt) {
  const pinned = CONTRACT_REQUIRED.some(key => attempt[key] !== undefined);
  if (!pinned) {
    for (const key of ['tree_sha', 'fixtures_digest', 'l1_profile', 'release_target']) {
      if (attempt[key] !== undefined) throw new Denied('subject_contract_incomplete');
    }
    return;
  }
  for (const key of CONTRACT_REQUIRED) {
    if (attempt[key] === undefined) throw new Denied('subject_contract_incomplete');
  }
  if (typeof attempt.repo_id !== 'string' || !REPO_ID_RE.test(attempt.repo_id)) {
    throw new Denied('invalid_repo_id');
  }
  if (attempt.tree_sha !== undefined && !SHA_RE.test(attempt.tree_sha)) {
    throw new Denied('tree_sha_not_full');
  }
  for (const key of ['spec_digest', 'policy_digest']) {
    if (!SHA256_RE.test(attempt[key])) throw new Denied(`invalid_${key}`);
  }
  if (attempt.fixtures_digest !== undefined) {
    if (attempt.fixtures_digest !== null && !SHA256_RE.test(attempt.fixtures_digest)) {
      throw new Denied('invalid_fixtures_digest');
    }
  }
  // Закреплённый L1-выбор карточки — тот же fail-closed реестр, что и
  // профиль: нестроковое или неизвестное значение метки отклоняется, а
  // не трактуется как отсутствие выбора.
  if (attempt.l1_profile !== undefined && !isValidL1Profile(attempt.l1_profile)) {
    throw new Denied(`unknown_l1_profile:${String(attempt.l1_profile)}`);
  }
  const target = attempt.release_target;
  if (target !== undefined) {
    if (target === null || typeof target !== 'object' || Array.isArray(target)) {
      throw new Denied('invalid_release_target');
    }
    for (const key of Object.keys(target)) {
      if (!RELEASE_TARGET_KEYS.includes(key)) throw new Denied(`unexpected_field:${key}`);
    }
    if (!FINISH.has(target.finish)) throw new Denied('invalid_release_target');
    for (const key of ['target_id', 'release_channel', 'previous_live_digest']) {
      const value = target[key];
      if (value !== undefined && value !== null && (typeof value !== 'string' || !value)) {
        throw new Denied('invalid_release_target');
      }
    }
  }
}

function validateAttempt(attempt) {
  strictKeys(attempt, ATTEMPT_KEYS, ATTEMPT_OPTIONAL);
  if (!/^[1-9][0-9]{0,14}$/.test(attempt.task_id)) throw new Denied('invalid_task_id');
  if (!Number.isSafeInteger(attempt.epoch) || attempt.epoch <= 0) throw new Denied('invalid_epoch');
  if (!ID_RE.test(attempt.attempt_id)) throw new Denied('invalid_attempt_id');
  if (!acceptedWorkerThreadId(attempt.bb_thread_id)) throw new Denied('invalid_worker_thread');
  if (!path.isAbsolute(attempt.worktree)) throw new Denied('worktree_not_absolute');
  if (!SHA_RE.test(attempt.base_sha)) throw new Denied('base_sha_not_full');
  if (!FINISH.has(attempt.finish)) throw new Denied('invalid_finish');
  if (attempt.has_ui !== undefined && typeof attempt.has_ui !== 'boolean') {
    throw new Denied('invalid_has_ui');
  }
  if (attempt.executor !== undefined && !validWorkerSpec(attempt.executor)) {
    throw new Denied('invalid_executor');
  }
  if (attempt.arbiter !== undefined && !validWorkerSpec(attempt.arbiter)) {
    throw new Denied('invalid_arbiter');
  }
  // Закреплённая триада попытки (#1263): строго три роли, каждая — валидный
  // spec {provider, model}; независимость семейств проверяется на уровне
  // executor/critic/arbiter ниже, а не здесь.
  if (attempt.triad !== undefined) {
    const triad = attempt.triad;
    const ok = triad !== null && typeof triad === 'object' && !Array.isArray(triad) &&
      Object.keys(triad).every(k => ['worker', 'critic', 'arbiter'].includes(k)) &&
      ['worker', 'critic', 'arbiter'].every(k => validWorkerSpec(triad[k]));
    if (!ok) throw new Denied('invalid_triad');
  }
  if (attempt.fallback_reason !== undefined && attempt.fallback_reason !== null &&
      typeof attempt.fallback_reason !== 'string') {
    throw new Denied('invalid_fallback_reason');
  }
  if (attempt.attempted_workers !== undefined &&
      (!Array.isArray(attempt.attempted_workers) ||
        !attempt.attempted_workers.every(w => w !== null && typeof w === 'object' &&
          !Array.isArray(w) && typeof w.provider === 'string' && w.provider.length > 0))) {
    throw new Denied('invalid_attempted_workers');
  }
  // Раунд L2 и блокирующие находки прошлого раунда доверенно поставляет
  // контроллер (история попытки), не воркер: diff-scoped пересмотр раунда 2+
  // работает только с этой связкой. Невалидная форма — отказ до эффектов.
  if (attempt.review_round !== undefined &&
      (!Number.isSafeInteger(attempt.review_round) || attempt.review_round < 1 ||
        attempt.review_round > 64)) {
    throw new Denied('invalid_review_round');
  }
  if (attempt.prior_findings !== undefined &&
      (!Array.isArray(attempt.prior_findings) || attempt.prior_findings.length > 256 ||
        !attempt.prior_findings.every(f => f !== null && typeof f === 'object' &&
          !Array.isArray(f) &&
          Object.entries(f).every(([k, v]) =>
            ['file', 'line', 'input', 'expected', 'actual', 'freq', 'frequency', 'harm',
              'severity', 'dod_violation', 'red_sha', 'green_sha'].includes(k) &&
            (v === undefined || v === null || typeof v === 'number' ||
              typeof v === 'boolean' ||
              (typeof v === 'string' && v.length <= 2000)))))) {
    throw new Denied('invalid_prior_findings');
  }
  if (attempt.category !== undefined &&
      (typeof attempt.category !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(attempt.category))) {
    throw new Denied('invalid_category');
  }
  // Закреплённый scope fence попытки — строка или отсутствие: нестроковое
  // значение не нормализуется молча в null, а отклоняется fail-closed.
  if (attempt.allowed_paths !== undefined && typeof attempt.allowed_paths !== 'string') {
    throw new Denied('invalid_allowed_paths');
  }
  // Предыдущий проверенный кандидат для инкрементального diff раунда 2+ —
  // доверенное значение из истории попытки, не из сдачи.
  if (attempt.prior_sha !== undefined && !SHA_RE.test(attempt.prior_sha)) {
    throw new Denied('invalid_prior_sha');
  }
  // Контрактные метки карточки для skillPicker формана: плоский словарь
  // boolean/id-строк, ключи — декларируемые предикаты пикера.
  if (attempt.labels !== undefined &&
      (attempt.labels === null || typeof attempt.labels !== 'object' ||
        Array.isArray(attempt.labels) || Object.keys(attempt.labels).length > 16 ||
        !Object.entries(attempt.labels).every(([k, v]) =>
          /^[a-z][a-z0-9_]{0,47}$/.test(k) &&
          (typeof v === 'boolean' || (typeof v === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(v)))))) {
    throw new Denied('invalid_labels');
  }
  validateContract(attempt);
}

// Манифест приёмки этой попытки; null для ручного v1 без закреплённого контракта.
// tree_sha приходит из реального Git-снимка (инспекция) или из закреплённой попытки.
function attemptSubject(attempt, submission, treeSha) {
  if (attempt.spec_digest === undefined) return null;
  const target = attempt.release_target;
  return buildSubject({
    kind: 'git_tree',
    repoId: attempt.repo_id,
    baseSha: attempt.base_sha,
    candidateSha: submission.candidate_sha,
    treeSha,
    specDigest: attempt.spec_digest,
    policyDigest: attempt.policy_digest,
    fixturesDigest: attempt.fixtures_digest ?? null,
    releaseTarget: target ? {
      finish: target.finish,
      targetId: target.target_id ?? null,
      releaseChannel: target.release_channel ?? null,
      previousLiveDigest: target.previous_live_digest ?? null,
    } : { finish: attempt.finish },
  });
}

// Явный L1-выбор, определяющий среду проверок запуска: закреплённая метка
// попытки, иначе явный l1Profile профиля (в т.ч. эффективный выбор CLI,
// подставленный контроллером). Значения сверены заранее fail-closed —
// оба заданных равны; undefined — выбора нет, среда из дефолта/рецептов,
// а те уже закреплены policy_digest.
function contractL1Profile(attempt, profile) {
  const l1 = attempt.l1_profile ?? profile?.l1Profile;
  return l1 === undefined ? null : l1;
}

// Ключ контракта для журнала: смена spec/policy/fixtures/release/tree при том же SHA
// создаёт новый запуск вместо переиспользования старого терминального вердикта.
// Закреплённый tree_sha входит в ключ; когда дерево берётся из снимка, в ключе null.
// Явный L1-выбор добавляется в ключ только заданным: попытка без выбора
// получает прежний ключ и прежнюю запись журнала (повтор/восстановление),
// а смена выбора — новый запуск, результат под другим L1 не переиспользуется.
function contractKey(attempt, profile) {
  if (attempt.spec_digest === undefined) return null;
  const l1 = contractL1Profile(attempt, profile);
  return createHash('sha256').update(canonicalJson({
    repo_id: attempt.repo_id,
    base_sha: attempt.base_sha,
    tree_sha: attempt.tree_sha ?? null,
    spec_digest: attempt.spec_digest,
    policy_digest: attempt.policy_digest,
    fixtures_digest: attempt.fixtures_digest ?? null,
    release_target: attempt.release_target ?? null,
    finish: attempt.finish,
    has_ui: attempt.has_ui ?? null,
    ...(l1 === null ? {} : { l1_profile: l1 }),
  })).digest('hex');
}

// Сверка контракта записи журнала с текущей попыткой: ключ совпал, а контракт нет —
// журнал не может подтвердить вердикт для этого манифеста.
function sameContract(runEntry, attempt, profile) {
  if (attempt.spec_digest === undefined) return true;
  const recorded = runEntry?.contract;
  if (recorded === null || typeof recorded !== 'object') return false;
  return recorded.repo_id === attempt.repo_id &&
    (recorded.tree_sha ?? null) === (attempt.tree_sha ?? null) &&
    recorded.spec_digest === attempt.spec_digest &&
    recorded.policy_digest === attempt.policy_digest &&
    (recorded.fixtures_digest ?? null) === (attempt.fixtures_digest ?? null) &&
    (JSON.stringify(recorded.release_target ?? null) ===
      JSON.stringify(attempt.release_target ?? null)) &&
    (recorded.has_ui ?? null) === (attempt.has_ui ?? null) &&
    (recorded.l1_profile ?? null) === contractL1Profile(attempt, profile);
}

// Сверка сдачи с доверенной попыткой. Любое расхождение — отказ до эффекта.
function validWorkerSpec(spec) {
  return (typeof spec === 'string' && spec.length > 0 && spec.length <= 128) ||
    (spec !== null && typeof spec === 'object' && !Array.isArray(spec) &&
      typeof spec.provider === 'string' && spec.provider.length > 0);
}

function validateSubmission(submission, attempt) {
  strictKeys(submission, SUBMISSION_KEYS, SUBMISSION_OPTIONAL);
  if (!/^[1-9][0-9]{0,14}$/.test(submission.task_id)) throw new Denied('invalid_task_id');
  if (!Number.isSafeInteger(submission.epoch) || submission.epoch <= 0) throw new Denied('invalid_epoch');
  if (!ID_RE.test(submission.attempt_id)) throw new Denied('invalid_attempt_id');
  if (!acceptedWorkerThreadId(submission.worker_thread_id)) throw new Denied('invalid_worker_thread');
  if (!SHA_RE.test(submission.candidate_sha)) throw new Denied('candidate_sha_not_full');
  if (submission.task_id !== attempt.task_id) throw new Denied('task_mismatch');
  if (submission.epoch !== attempt.epoch) throw new Denied('epoch_mismatch');
  if (submission.attempt_id !== attempt.attempt_id) throw new Denied('attempt_mismatch');
  if (submission.worker_thread_id !== attempt.bb_thread_id) throw new Denied('worker_thread_mismatch');
  // Структурированный спор против замечания L2: ссылка на находку, аргументация
  // и опора на спеку — все три непустые строки, иначе это не спор.
  if (submission.dispute !== undefined) {
    const d = submission.dispute;
    const ok = d !== null && typeof d === 'object' && !Array.isArray(d) &&
      ['finding_ref', 'justification', 'spec_evidence'].every(
        k => typeof d[k] === 'string' && d[k].trim().length > 0);
    if (!ok) throw new Denied('invalid_dispute');
  }
  // Операторские заметки сдачи (P1-5): воркер, следующий Scope Fence prompt,
  // докладывает посторонние находки в notes. Допустимая форма — закрытый
  // контракт validateSubmissionNotes: массив до 10 непустых строк до 200
  // символов после санитаризации, иначе отказ до любого эффекта.
  if (submission.notes !== undefined) {
    try {
      validateSubmissionNotes(submission.notes);
    } catch {
      throw new Denied('submission_notes_invalid');
    }
  }
}

// Политика профиля должна описывать именно эту попытку, а не сдачу.
function validateEnrolled(attempt, profile) {
  if (profile.task !== attempt.task_id) throw new Denied('profile_task_mismatch');
  if (profile.worker !== attempt.bb_thread_id) throw new Denied('profile_worker_mismatch');
  if (profile.worktree !== attempt.worktree) throw new Denied('profile_worktree_mismatch');
  if (profile.base !== attempt.base_sha) throw new Denied('profile_base_mismatch');
  if (profile.finish !== undefined && profile.finish !== attempt.finish) {
    throw new Denied('profile_finish_mismatch');
  }
}

function inspectionProblem(inspection, sha) {
  if (inspection?.head !== sha) return `head_mismatch:${inspection?.head}`;
  if (inspection.clean !== true) return 'dirty_worktree';
  if (inspection.baseAncestor !== true) return 'base_not_ancestor';
  return null;
}

async function readExistingRun(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  const entries = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const parsed = JSON.parse(line);
      // JSON-литерал null и примитивы не являются записями журнала: это порча строки.
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        entries.push({ kind: 'corrupt', raw: line });
      } else {
        entries.push(parsed);
      }
    } catch {
      entries.push({ kind: 'corrupt', raw: line });
    }
  }
  return entries;
}

function terminalOutcome(entries) {
  const last = [...entries].reverse().find((e) => e?.kind === 'outcome');
  if (!last || entries.some((entry) => entry?.kind === 'corrupt')) return null;
  const { kind, seq, ...record } = last;
  return record;
}

function messageOf(error) {
  return String(error?.message ?? error);
}

// Компактная квитанция для Board.complete: гарантированно <= 1000 символов и без потери
// sha, subject_digest, статуса проверок и вердикта ревью. Полная квитанция живёт в журнале,
// карточка ссылается на неё ключом запуска. Ужатие детерминированное: сначала ссылки на
// логи, затем сам список проверок; не влезло — честная ошибка, а не молчаливая усечка.
function compactChecks(checks) {
  const items = Array.isArray(checks) ? checks : checks === undefined || checks === null ? [] : [checks];
  const list = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (typeof item === 'string') {
      list.push({ i, ok: true, ref: item.slice(0, 48) });
      continue;
    }
    if (item === null || typeof item !== 'object') {
      list.push({ i, ok: false });
      continue;
    }
    list.push({ i, ok: item.exit === 0 || item.ok === true, ref: String(item.file ?? '').slice(0, 48) });
  }
  return { ok: list.length > 0 && list.every(entry => entry.ok), n: list.length, checks: list };
}

// Компактный статус L3: на карточку уходит verdict и сводный хэш артефактов,
// полный VisualReceipt с побайтовыми sha256 остаётся в локальном журнале.
function compactVisual(visual) {
  if (visual === null || typeof visual !== 'object' || visual.status === 'not_applicable') {
    return { status: 'na' };
  }
  const artifacts = Array.isArray(visual.artifacts) ? visual.artifacts : [];
  const hash = createHash('sha256');
  for (const artifact of artifacts) hash.update(String(artifact?.sha256 ?? ''));
  return { status: visual.status === 'pass' ? 'pass' : 'fail', n: artifacts.length, sha256: hash.digest('hex') };
}

function compactEvidence(evidence, run) {
  const review = evidence.review ?? {};
  // Квитанция арбитра входит в тот же компактный конверт: notes ужимается
  // ступенями вместе с остальными полями до гарантированного лимита 1000.
  const arbitration = evidence.arbitration !== null &&
    typeof evidence.arbitration === 'object'
    ? {
        decision: evidence.arbitration.decision,
        acceptor_score: evidence.arbitration.acceptor_score,
        rationale: evidence.arbitration.rationale?.slice(0, 120),
        subject_digest: evidence.arbitration.subject_digest,
        arbiter: typeof evidence.arbitration.arbiter === 'object'
          ? { provider: evidence.arbitration.arbiter.provider,
              model: evidence.arbitration.arbiter.model }
          : undefined,
        notes: typeof evidence.arbitration.notes === 'string'
          ? evidence.arbitration.notes : undefined,
      }
    : undefined;
  const base = {
    v: 1,
    sha: evidence.sha,
    ...(evidence.current_base && { current_base: evidence.current_base }),
    subject_digest: evidence.subject_digest,
    worker: evidence.worker,
    checks: compactChecks(evidence.checks),
    tamper: evidence.tamper === 'pass' ? 'pass' : 'na',
    visual: compactVisual(evidence.visual),
    review: {
      verdict: review.verdict,
      checkpoint: review.checkpoint,
      provider: review.actual?.provider,
      model: review.actual?.model,
      t: typeof review.transcript_sha256 === 'string' ? review.transcript_sha256.slice(0, 16) : undefined,
      ...(review.same_family_review === true ? { same_family_review: true } : {}),
    },
    run,
  };
  const withArbitration = (notesBudget) => {
    if (arbitration === undefined) return base;
    const arb = { ...arbitration };
    if (notesBudget !== null && typeof arb.notes === 'string') {
      arb.notes = arb.notes.slice(0, notesBudget);
      arb.notes_sha256 = createHash('sha256')
        .update(arbitration.notes ?? '').digest('hex').slice(0, 16);
    }
    if (notesBudget === 0) delete arb.notes;
    return { ...base, arbitration: arb };
  };
  // Детерминированное ужатие: каждая следующая ступень вызывается и проверяется на лимит.
  const variants = [
    () => withArbitration(null),
    () => withArbitration(400),
    () => withArbitration(120),
    () => ({ ...withArbitration(120), checks: { ...base.checks,
      checks: base.checks.checks.map(({ i, ok }) => ({ i, ok })) } }),
    () => ({ ...withArbitration(120), checks: { ok: base.checks.ok, n: base.checks.n } }),
    () => ({ ...withArbitration(0), checks: { ok: base.checks.ok, n: base.checks.n } }),
  ];
  for (const variant of variants) {
    const candidate = variant();
    const text = JSON.stringify(candidate);
    if (typeof text === 'string' && text.length <= 1000) return candidate;
  }
  throw new Error('Compact Board receipt cannot fit the 1000 character limit');
}


const L2_CHECKPOINT_KEYS = ['verifiedCandidateSha', 'treeSha', 'subjectDigest', 'l1Evidence', 'policyDigest', 'specDigest'];

function validCheckpointDigest(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function validL1EvidenceEntry(entry) {
  return entry !== null && typeof entry === 'object' && !Array.isArray(entry) &&
    typeof entry.file === 'string' && entry.file !== '' && entry.exit === 0 &&
    (entry.sha256 === undefined || validCheckpointDigest(entry.sha256));
}

function validL1Evidence(value) {
  if (Array.isArray(value)) return value.length > 0 && value.every(validL1EvidenceEntry);
  return validL1EvidenceEntry(value);
}

function l2CheckpointProblem(checkpoint) {
  if (checkpoint === null || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) return 'l2_checkpoint_invalid';
  if (Object.keys(checkpoint).sort().join(',') !== [...L2_CHECKPOINT_KEYS].sort().join(',')) return 'l2_checkpoint_invalid';
  if (!SHA_RE.test(checkpoint.verifiedCandidateSha ?? '') || !SHA_RE.test(checkpoint.treeSha ?? '') ||
      !validCheckpointDigest(checkpoint.subjectDigest) || !validCheckpointDigest(checkpoint.policyDigest) ||
      !validCheckpointDigest(checkpoint.specDigest)) return 'l2_checkpoint_invalid';
  if (!validL1Evidence(checkpoint.l1Evidence)) return 'l2_checkpoint_invalid';
  return null;
}

// Один общий механизм Git-снимка, проверок и ревью для ручного v1 и для приёмки по аренде.
// Возвращает verified | rework (исправимый дефект) | hold (среда/неизвестный эффект).
async function runVerification({ binding, profile, ports, intent, step, beforeReview, onInspect, onSnapshot, subjectDigest, journal, basePinned = true, scopeReceipt,
  l2Checkpoint, checkpointContract }) {
  await intent('inspect');
  let ins;
  try {
    ins = await ports.inspect(binding);
    await step('inspect', true, ins);
  } catch (e) {
    await step('inspect', false, messageOf(e));
    return { status: 'hold', reason: `inspect_failed:${messageOf(e)}` };
  }
  // Дерево снимка фиксируется сразу после успешной инспекции — до любого
  // отказа inspectionProblem, чтобы попасть в результат и квитанцию.
  if (typeof onInspect === 'function') await onInspect(ins);
  const problem = inspectionProblem(ins, binding.candidate_sha);
  if (problem) return { status: 'hold', reason: problem };
  if (onSnapshot) {
    const snapshotVerdict = await onSnapshot(ins);
    if (snapshotVerdict) return snapshotVerdict;
  }

  const hydratingL2 = l2Checkpoint !== undefined && l2Checkpoint !== null;
  if (hydratingL2) {
    const invalid = l2CheckpointProblem(l2Checkpoint);
    if (invalid) return { status: 'hold', reason: invalid };
    const digestNow = typeof subjectDigest === 'function' ? subjectDigest() : null;
    if (checkpointContract?.specDigest !== undefined || checkpointContract?.policyDigest !== undefined) {
      const liveLabels = typeof ports.board.labels === 'function'
        ? await ports.board.labels(binding.task_id).catch(() => null)
        : null;
      if (liveLabels?.spec_digest !== checkpointContract?.specDigest ||
          liveLabels?.policy_digest !== checkpointContract?.policyDigest) {
        return { status: 'hold', reason: 'l2_checkpoint_drift' };
      }
    }
    if (l2Checkpoint.verifiedCandidateSha !== binding.candidate_sha ||
        l2Checkpoint.treeSha !== ins.tree || l2Checkpoint.subjectDigest !== digestNow ||
        l2Checkpoint.policyDigest !== checkpointContract?.policyDigest ||
        l2Checkpoint.specDigest !== checkpointContract?.specDigest) {
      return { status: 'hold', reason: 'l2_checkpoint_drift' };
    }
  }

  let fieldPolicy, baseProfileDigest;
  try {
    ({ fieldPolicy, baseProfileDigest } = basePinned
      ? await baseFieldPolicy(binding) : { fieldPolicy: resolveFieldPolicy() });
  } catch (error) {
    return { status: 'hold', reason: error.message };
  }

  let loc;
  if (hydratingL2) {
    loc = { ok: true, sha: binding.candidate_sha, evidence: l2Checkpoint.l1Evidence };
  } else {
  // Команды берутся из профиля, не из сдачи.
  await intent('local');
  try {
    loc = await ports.local(binding, profile);
    await step('local', true, loc);
  } catch (e) {
    await step('local', false, messageOf(e));
    return { status: 'hold', reason: `local_error:${messageOf(e)}` };
  }
  if (loc.sha !== binding.candidate_sha) {
    return { status: 'hold', reason: `local_sha_mismatch:${loc.sha}` };
  }
  let ratchet;
  if (loc.ok === false && !fieldPolicy.fastTrack && typeof ports.baseline === 'function') {
    await intent('baseline');
    try {
      ratchet = compareAgainstBaseline(await ports.baseline(binding, profile),
        { ok: false, failedTests: extractFailedTests(loc.output ?? '') }, { mode: 'ratchet' });
    } catch (error) {
      await step('baseline', false, messageOf(error));
    }
    if (ratchet) await step('baseline', ratchet.ok, ratchet);
  }
  if (ratchet?.status === 'preexisting_red' && ratchet.ok === true) {
    loc = { ...loc, baseline_status: ratchet.status, preexisting_failures: ratchet.preexistingFailures };
  } else if (loc.ok !== true) {
    return {
      status: 'rework',
      reason: 'local_checks_failed',
      feedback: { reason: 'local_checks_failed', evidence: loc.evidence, exit: loc.exit,
        ...(ports.scopeCandidates ? { scopeCandidates: await ports.scopeCandidates(binding, loc) } : {}) },
      loc,
    };
  }
  if (loc.evidence === undefined || loc.evidence === null || loc.evidence === '') {
    return { status: 'hold', reason: 'missing_evidence' };
  }

  if (profile.mandatoryProof) {
    await intent('proof');
    try {
      const proof = await ports.proof(binding, profile);
      const ok = verifyMandatoryProof(proof, binding, profile);
      await step('proof', ok, proof);
      if (!ok) return { status: 'rework', reason: 'mandatory_proof_failed', feedback: { reason: 'mandatory_proof_failed', required: proof?.required, ...summarizeMandatoryProofFailure(proof) } };
      loc = { ...loc, proof };
    } catch (error) {
      await step('proof', false, messageOf(error));
      return { status: 'hold', reason: `mandatory_proof_error:${messageOf(error)}` };
    }
  }
  }

  const checkFreshBase = async () => {
    if (!ports.freshBase) return null;
    try {
      const fresh = await ports.freshBase(binding);
      if (!SHA_RE.test(fresh?.sha ?? '')) throw new Error('fresh_base_unknown');
      await step('fresh_base', fresh.ancestor === true, fresh);
      if (fresh.ancestor !== true) return { status: 'rework', reason: 'fresh_base_conflict',
        feedback: { reason: 'fresh_base_conflict', base_sha: fresh.sha, directive: 'Rebase and submit the new clean SHA for full verification.' } };
      loc = { ...loc, currentBase: fresh.sha };
      return null;
    } catch (error) { return { status: 'hold', reason: `fresh_base_error:${messageOf(error)}` }; }
  };

  // L1 tamper-gate: статический diff base..candidate до любых вызовов L3 и L2.
  // Гейт обязателен, пока доверенный профиль явно его не отключил; отсутствие
  // подключённого порта — операционный стоп, а не молчаливый пропуск.
  // Красный гейт — исправимый дефект воркера, аренда остаётся живой.
  const reReviewRequired = (binding.review_round ?? 1) > 1 ||
    (Array.isArray(binding.prior_findings) && binding.prior_findings.length > 0);
  const requiresReview = Boolean(profile.disputed || scopeReceipt || loc.proof?.plan?.high || reReviewRequired);
  const fastTrack = fieldPolicy.fastTrack && !requiresReview;
  let tamper = null;
  if (hydratingL2) {
    tamper = { ok: true, sha: binding.candidate_sha, checkpoint: true };
  } else if (requiresReview || fieldPolicy.fastTrack || profile.tamper !== false) {
    if (typeof ports.tamper !== 'function') {
      return { status: 'hold', reason: 'tamper_port_missing' };
    }
    await intent('tamper');
    try {
      tamper = await ports.tamper(binding, requiresReview ? { ...profile, secretsOnly: false }
        : fastTrack ? { ...profile, secretsOnly: true } : profile);
      await step('tamper', true, { ok: tamper?.ok === true, digest: tamper?.digest ?? null });
    } catch (e) {
      await step('tamper', false, messageOf(e));
      return { status: 'hold', reason: `tamper_error:${messageOf(e)}` };
    }
    if (tamper?.sha !== undefined && tamper.sha !== binding.candidate_sha) {
      return { status: 'hold', reason: `tamper_sha_mismatch:${tamper.sha}` };
    }
    if (tamper?.ok !== true) {
      return {
        status: 'rework',
        reason: 'tamper_gate_failed',
        feedback: { reason: 'tamper_gate_failed', violations: tamper?.violations ?? [],
          digest: tamper?.digest ?? null },
        loc, tamper,
      };
    }
  }

  // L3 визуальный UI-гейт: на том же неизменяемом снимке, до вызова ревьюера.
  // Явное has_ui:false в доверенной попытке отключает гейт даже при has_ui в
  // профиле; иначе решает профиль оператора.
  const hasUi = binding.has_ui !== undefined && binding.has_ui !== null
    ? binding.has_ui === true
    : profile.has_ui === true;
  let visual = { status: 'not_applicable' };
  if (hydratingL2 && hasUi) return { status: 'hold', reason: 'l2_checkpoint_visual_unsupported' };
  if (!hydratingL2 && hasUi) {
    if (typeof ports.visual !== 'function') {
      return { status: 'hold', reason: 'visual_port_missing' };
    }
    await intent('visual');
    let vis;
    try {
      vis = await ports.visual(binding, profile);
      await step('visual', true, vis);
    } catch (e) {
      await step('visual', false, messageOf(e));
      return { status: 'hold', reason: `visual_error:${messageOf(e)}` };
    }
    if (vis?.ok !== true) {
      return {
        status: 'rework',
        reason: 'visual_gate_failed',
        feedback: { reason: 'visual_gate_failed', status: vis?.status ?? 'fail',
          artifacts: vis?.artifacts ?? [], evidence: vis?.evidence ?? null },
        loc, tamper, visual: vis,
      };
    }
    // Зелёный L3 должен быть аттестованной квитанцией: тот же SHA, статус pass,
    // наблюдаемые артефакты с sha256 и evidence. Неаттестованный «pass» — стоп.
    const attested = vis.status === 'pass' && vis.sha === binding.candidate_sha &&
      Array.isArray(vis.artifacts) && vis.artifacts.length > 0 &&
      vis.artifacts.every((a) => a !== null && typeof a === 'object' &&
        typeof a.name === 'string' && a.name.length > 0 &&
        /^[0-9a-f]{64}$/.test(a.sha256 ?? '') &&
        Number.isSafeInteger(a.bytes) && a.bytes >= 1) &&
      (() => {
        const ev = vis.evidence;
        const isPlain = (item) => item !== null && typeof item === 'object' &&
          (Object.getPrototypeOf(item) === Object.prototype ||
            Object.getPrototypeOf(item) === null);
        const isObserved = (item) => isPlain(item) && item.exit === 0 &&
          typeof item.file === 'string' && item.file.length > 0 &&
          /^[0-9a-f]{64}$/.test(item.sha256 ?? '');
        if (Array.isArray(ev)) {
          // Индексный обход: разреженные массивы без записей отклоняются.
          if (ev.length === 0) return false;
          for (let i = 0; i < ev.length; i++) {
            if (!Object.hasOwn(ev, i) || !isObserved(ev[i])) return false;
          }
          return true;
        }
        return isObserved(ev);
      })();
    if (!attested) {
      return { status: 'hold', reason: 'visual_receipt_invalid' };
    }
    visual = vis;
  }

  const stale = await checkFreshBase();
  if (stale) return stale;

  if (!hydratingL2 && !hasUi && typeof ports.persistL2Checkpoint === 'function') {
    const digestNow = typeof subjectDigest === 'function' ? subjectDigest() : null;
    const checkpoint = {
      verifiedCandidateSha: binding.candidate_sha,
      treeSha: ins.tree,
      subjectDigest: digestNow,
      l1Evidence: loc.evidence,
      policyDigest: checkpointContract?.policyDigest,
      specDigest: checkpointContract?.specDigest,
    };
    const contractIdentity = validCheckpointDigest(checkpoint.policyDigest ?? '') &&
      validCheckpointDigest(checkpoint.specDigest ?? '');
    if (contractIdentity) {
      if (l2CheckpointProblem(checkpoint) !== null) return { status: 'hold', reason: 'l2_checkpoint_unavailable' };
      try {
        await ports.persistL2Checkpoint(checkpoint);
      } catch (error) {
        return { status: 'hold', reason: `l2_checkpoint_persist_failed:${messageOf(error)}` };
      }
    }
  }
  if (!hydratingL2 && fastTrack) {
    const actual = { provider: 'policy', model: 'greenfield-fast-track', reasoningLevel: null };
    const review = { verdict: REVIEW_OK, status: 'PASS', summary: 'greenfield-fast-track', findings: [],
      checked_invariants: ['greenfield_fast_track', 'secrets_only_tamper'], checkpoint: baseProfileDigest ?? '00000000',
      fast_track: true, field_mode: fieldPolicy.fieldMode, task_plan: fieldPolicy.taskPlan, grade_cap: fieldPolicy.gradeCap, actual };
    await step('review', true, review);
    return { status: 'verified', loc, review, actual, tamper, visual };
  }

  // Policy-Driven Auto-Approve (#1745): доверенная approval-политика
  // применяется только после зелёной L1 и чистого Tamper Gate. Одобрение
  // allowlist-категории (docs/typo/deps) снимает L2-критика, но никогда не
  // ослабляет гейты выше; любой отказ политики возвращает обычный путь L2.
  // Повторный раунд с неперепроверенными блокирующими находками обязан пройти
  // L2 re-review: auto-approve по allowlist-категории не снимает эту обязанность.
  let autoApprove = null;
  if (!hydratingL2 && !requiresReview && typeof binding.category === 'string' && binding.category) {
    // Правила auto-approve — операторские, не кандидатские: политика читается
    // из байтов закреплённого base_sha. Кандидат может менять
    // .darkfactory/approval-policy.yaml в своём дереве — это не влияет на
    // решение о его допуске (и без того отклоняется denyPathPatterns).
    let loaded = null;
    try {
      const policyBlob = await execGit('git', ['-C', binding.worktree, 'show',
        `${binding.base_sha}:.darkfactory/approval-policy.yaml`],
        { timeout: 30_000, maxBuffer: 64 * 1024, encoding: 'buffer' });
      loaded = parseApprovalPolicy(policyBlob.stdout);
    } catch (e) {
      // Отсутствие политики в базе — auto-approve не настроен, обычный путь L2;
      // битая доверенная политика — операционный hold, а не молчаливый пропуск.
      if (e?.code === undefined || e.code === 0) {
        await step('review', false, messageOf(e));
        return { status: 'hold', reason: 'approval_policy_invalid' };
      }
    }
    if (loaded !== null) {
      let changedFiles = null;
      let changedLines = 0;
      // AUDIT-0b: diff для auto-approve исполняется изолированно — без
      // textconv/ext-diff/color-драйверов, fsmonitor и внешних атрибутов,
      // с отключённой пользовательской/системной конфигурацией git: кандидат
      // не влияет на счёт строк через .gitattributes или diff-драйвер.
      const isolatedGitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
      const isolatedGitArgs = ['-C', binding.worktree,
        '-c', 'core.fsmonitor=false', '-c', 'diff.external=',
        '-c', 'core.attributesfile=/dev/null'];
      const diffOptions = ['--no-textconv', '--no-ext-diff', '--no-color'];
      // Бинарная строка numstat ('-\t-\t<path>') не считается нулём строк:
      // бинарная полезная нагрузка не может обойти maxChangedLines —
      // auto-approve отклоняется, кандидат идёт на обязательный L2.
      let binaryDiff = false;
      try {
        const names = await execGit('git', [...isolatedGitArgs, 'diff', '--no-renames',
          '-z', '--name-only', ...diffOptions, binding.base_sha, binding.candidate_sha, '--'],
          { timeout: 30_000, maxBuffer: 4 * 1024 * 1024, env: isolatedGitEnv });
        changedFiles = names.stdout.split('\0').filter(name => name.length > 0);
        const numstat = await execGit('git', [...isolatedGitArgs, 'diff', '--no-renames',
          '--numstat', ...diffOptions, binding.base_sha, binding.candidate_sha, '--'],
          { timeout: 30_000, maxBuffer: 4 * 1024 * 1024, env: isolatedGitEnv });
        for (const line of numstat.stdout.split('\n')) {
          if (line === '') continue;
          const [add, del] = line.split('\t');
          if (add === '-' || del === '-') {
            binaryDiff = true;
            continue;
          }
          changedLines += (Number.parseInt(add, 10) || 0) + (Number.parseInt(del, 10) || 0);
        }
      } catch (e) {
        await step('review', false, messageOf(e));
        return { status: 'hold', reason: `auto_approve_diff_failed:${messageOf(e)}` };
      }
      if (binaryDiff) {
        await step('review', true, { auto_approve: { approved: false, reason: 'binary_diff_disallowed' } });
      } else {
        let decision = evaluateAutoApprove({ policy: loaded.policy, digest: loaded.digest,
          category: binding.category, changedFiles, changedLines,
          l1Passed: loc.ok === true, tamperPassed: tamper?.ok === true });
        if (decision.approved) {
          try {
            if (analyzeBlastRadius({ repoRoot: binding.worktree, changedPaths: changedFiles }).riskLevel === 'high') {
              decision = { approved: false, reason: 'auto_approve_high_blast_radius' };
            }
          } catch {
            decision = { approved: false, reason: 'auto_approve_blast_radius_unavailable' };
          }
          if (decision.approved) autoApprove = decision;
        }
        await step('review', true, { auto_approve: decision });
      }
    }
  }
  if (autoApprove !== null) {
    // Одобренный политикой кандидат получает синтетическую квитанцию L2:
    // checkpoint — digest доверенной политики, находок нет, гейты зелёные.
    const rev = { verdict: REVIEW_OK, status: 'PASS', summary: `auto-approved: ${autoApprove.reason}`,
      findings: [], checked_invariants: ['policy_auto_approve'], checkpoint: autoApprove.policyDigest,
      auto_approved: true, policy_digest: autoApprove.policyDigest,
      actual: { provider: 'policy', model: 'auto-approve', reasoningLevel: null } };
    return { status: 'verified', loc, review: rev, actual: rev.actual, tamper, visual };
  }

  // Независимое ревью, квитанция на тот же SHA; не запускать после потери hold.
  if (beforeReview) {
    try { await beforeReview(); } catch (error) {
      return { status: 'lost', reason: `claim_lost_before_review:${messageOf(error)}` };
    }
  }
  await intent('review');
  let rev;
  try {
    // Рецензент получает subject_digest манифеста в запросе; квитанция обязана
    // вернуть тот же digest (проверка ниже).
    const digestForReview = typeof subjectDigest === 'function' ? subjectDigest() : null;
    const reviewProfile = visual?.capture_dir ? { ...profile, capturesDir: visual.capture_dir } : profile;
    rev = await ports.review({ ...binding, subject_digest: digestForReview }, reviewProfile);
    await step('review', true, rev);
  } catch (e) {
    await step('review', false, messageOf(e));
    if (['provider_transient', 'provider_quota_exhausted', 'provider_auth_or_billing'].includes(e?.reason)) {
      return { status: 'hold', reason: e.reason,
        provider: {
          reason_code: e.reason,
          ...(Number.isSafeInteger(e.retryAfterMs) && e.retryAfterMs > 0 ? { retryAfterMs: e.retryAfterMs } : {}),
          ...(Number.isSafeInteger(e.resetAtMs) && e.resetAtMs > 0 ? { resetAtMs: e.resetAtMs } : {}),
          ...(Number.isSafeInteger(e.providerStatus) ? { providerStatus: e.providerStatus } : {}),
        } };
    }
    return { status: 'hold', reason: `review_error:${messageOf(e)}` };
  }
  const actual = rev?.actual ?? {};
  if (rev?.task !== binding.task_id) return { status: 'hold', reason: `review_task_mismatch:${rev?.task}` };
  if (rev.sha !== binding.candidate_sha) return { status: 'hold', reason: `review_sha_mismatch:${rev.sha}` };
  for (const key of ['provider', 'model', 'reasoningLevel']) {
    const expected = profile.review[key];
    if (actual[key] !== expected) return { status: 'hold', reason: `review_${key}_mismatch` };
  }
  if (!/^[0-9a-f]{8,64}$/.test(rev.checkpoint ?? '')) return { status: 'hold', reason: 'review_unconfirmed' };
  // Аттестация ревью: расширенный ReviewReceipt обязан нести полный набор
  // доказательств — изоляцию docker-ro-v1, валидный sha256 транскрипта и
  // реальный файл транскрипта в журнале, чей байтовый хэш сверяется здесь.
  // Полный набор обязателен также, когда манифест закреплён и профиль включил
  // requireAttestation — подмена legacy-квитанцией не проходит.
  const hasAttestationFields = rev.isolation !== undefined ||
    rev.transcript_sha256 !== undefined || rev.transcript_file !== undefined ||
    rev.status !== undefined || rev.findings !== undefined ||
    rev.subject_digest !== undefined;
  const digestNow = typeof subjectDigest === 'function' ? subjectDigest() : null;
  // Полный набор обязателен при любом из признаков аттестации ИЛИ когда
  // профиль требует аттестацию — независимо от наличия манифеста.
  const attestationRequired = hasAttestationFields ||
    profile.review?.requireAttestation === true || isNeonReview(profile.review) || isDevinReview(profile.review);
  if (attestationRequired) {
    const isolation = isNeonReview(profile.review) ? NEON_ISOLATION
      : isDevinReview(profile.review) ? DEVIN_ISOLATION : 'docker-ro-v1';
    if (rev.isolation !== isolation) {
      return { status: 'hold', reason: 'review_isolation_missing' };
    }
    if (!SHA256_RE.test(rev.transcript_sha256 ?? '')) {
      return { status: 'hold', reason: 'review_transcript_missing' };
    }
    const transcriptName = rev.transcript_file;
    if (typeof transcriptName !== 'string' ||
        !/^[A-Za-z0-9_.-]{1,200}$/.test(transcriptName) || journal === undefined) {
      return { status: 'hold', reason: 'review_transcript_missing' };
    }
    const transcriptPath = path.join(journal, transcriptName);
    let transcriptBytes;
    try {
      // Транскрипт обязан быть обычным файлом внутри журнала: симлинк или
      // уводящий за пределы realpath — подмена, не квитанция.
      const st = await lstat(transcriptPath);
      const expected = path.join(await realpath(journal), transcriptName);
      if (!st.isFile() || st.isSymbolicLink() ||
          await realpath(transcriptPath) !== expected) {
        return { status: 'hold', reason: 'review_transcript_mismatch' };
      }
      transcriptBytes = await readFile(transcriptPath);
    } catch {
      return { status: 'hold', reason: 'review_transcript_mismatch' };
    }
    if (createHash('sha256').update(transcriptBytes).digest('hex') !== rev.transcript_sha256) {
      return { status: 'hold', reason: 'review_transcript_mismatch' };
    }
    if (digestNow === null) {
      if (rev.subject_digest !== undefined && rev.subject_digest !== null &&
          !SHA256_RE.test(rev.subject_digest)) {
        return { status: 'hold', reason: 'review_subject_missing' };
      }
    } else if (rev.subject_digest !== digestNow) {
      return { status: 'hold', reason: 'review_subject_mismatch' };
    }
  }
  if (profile.mandatoryProof) {
    if (partitionFindingsBySeverity(rev.findings).blocking.some(f => !hasValidFinding([f]) ||
        f.red_sha !== binding.candidate_sha || f.green_sha !== binding.base_sha || f.red_sha === f.green_sha)) {
      return { status: 'hold', reason: 'review_finding_sha_evidence_missing' };
    }
    if (rev.panel?.arbitration && rev.status === 'PASS') {
      try { validateArbiterScore(rev.panel.arbitration.receipt); }
      catch { return { status: 'hold', reason: 'arbiter_score_invalid' }; }
      if (rev.panel.arbitration.receipt.subject_digest !== digestNow) return { status: 'hold', reason: 'arbiter_subject_mismatch' };
    }
  }
  // Severity Gating (#1745) дублируется на границе приёмки: REVIEW_OK,
  // несущий блокирующую находку (P0/P1 или неразмеченную), не считается
  // зелёным — противоречивый вердикт идёт на доработку с теми же находками.
  if (rev.verdict === REVIEW_OK && Array.isArray(rev.findings) &&
      partitionFindingsBySeverity(rev.findings).blocking.length > 0) {
    const blocking = partitionFindingsBySeverity(rev.findings).blocking;
    return {
      status: 'rework',
      reason: `review_verdict:${REVIEW_BLOCKED}`,
      feedback: { reason: `review_verdict:${REVIEW_BLOCKED}`, verdict: REVIEW_BLOCKED,
        checkpoint: rev.checkpoint, threadId: rev.threadId,
        excerpt: rev.excerpt ?? blocking.map(f =>
          `${f.file ?? '?'}${f.line != null ? `:${f.line}` : ''}: expected ${f.expected ?? '?'}, ` +
          `actual ${f.actual ?? '?'}`).join('\n').slice(0, 1400),
        findings: blocking, summary: rev.summary },
      loc, tamper, visual, review: rev, actual,
    };
  }
  if (rev.verdict !== REVIEW_OK) {
    // REVIEW_BLOCKED/REWORK требует содержательного возражения: валидный finding
    // (file/expected/actual) или непустой excerpt; пустое — операционный hold.
    if (rev.verdict === REVIEW_BLOCKED &&
        !hasValidFinding(rev.findings) &&
        (typeof rev.excerpt !== 'string' || !rev.excerpt.trim())) {
      return { status: 'hold', reason: 'review_objection_missing' };
    }
    return {
      status: rev.verdict === REVIEW_BLOCKED ? 'rework' : 'hold',
      reason: `review_verdict:${rev.verdict}`,
      feedback: { reason: `review_verdict:${rev.verdict}`, verdict: rev.verdict, checkpoint: rev.checkpoint,
        threadId: rev.threadId, excerpt: rev.excerpt, findings: rev.findings,
        summary: rev.summary },
      loc, tamper, visual, review: rev, actual,
    };
  }

  return { status: 'verified', loc, review: rev, actual, tamper, visual };
}

// Deprecated v1 injected-port contract for replay and compatibility tests.
// No production entrypoint binds it to a Board. HC uses acceptHeld below.
export async function accept({ handoff, policy, journal, ports }) {
  const journalStat = await stat(journal).catch(() => null);
  if (!journalStat || !journalStat.isDirectory()) {
    throw new Denied('journal_not_directory');
  }

  // Валидация контракта до любого эффекта.
  let profile;
  try {
    validateHandoff(handoff);
    profile = validatePolicy(policy, handoff.check_profile);
    // Кросс-семейственный инвариант до любого эффекта, когда исполнитель известен.
    if (profile.executor !== undefined) {
      try {
        assertCrossFamily(profile.executor, profile.review,
          { allowSameFamily: profile.reviewPanel?.allowSameFamily === true });
      } catch (e) {
        throw new Denied(e instanceof ReviewDenied ? e.reason : 'review_same_family');
      }
    }
  } catch (e) {
    if (e instanceof Denied) {
      return { outcome: 'denied', reason: e.reason, task_id: handoff?.task_id ?? null };
    }
    throw e;
  }

  const id = journalId(runId(handoff.task_id, handoff.candidate_sha, policy.version));
  const file = path.join(journal, `${id}.jsonl`);

  // Атомарное создание запуска: блокировка параллельных/повторных запусков.
  let fh;
  try {
    fh = await open(file, 'wx', 0o600);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const entries = (await readExistingRun(file)) ?? [];
    // Журнал без записи run не подтверждает ни один исход.
    if (!entries.find((entry) => entry?.kind === 'run')) {
      return {
        outcome: 'uncertain',
        reason: 'journal_run_entry_missing',
        run: id,
        repeated: true,
        task_id: handoff.task_id,
        candidate_sha: handoff.candidate_sha,
      };
    }
    const done = terminalOutcome(entries);
    if (done !== null) {
      return { ...done, repeated: true, run: id };
    }
    // Аварийный запуск: неопределённый исход — сверка факта, не retry.
    let boardState = null;
    try {
      boardState = await ports.board.lookup(handoff.task_id);
    } catch {
      boardState = null;
    }
    return {
      outcome: 'uncertain',
      reason: 'interrupted_run',
      run: id,
      repeated: true,
      phase: entries.filter((e) => e?.kind === 'intent').map((e) => e.phase).at(-1) ?? null,
      board_state: boardState ? boardState.state : null,
      task_id: handoff.task_id,
      candidate_sha: handoff.candidate_sha,
    };
  }

  let seq = 0;
  const append = async (entry) => {
    await appendFile(file, JSON.stringify({ seq: seq++, ...entry }) + '\n', { flush: true });
  };
  await fh.close();

  await append({ kind: 'run', task_id: handoff.task_id, candidate_sha: handoff.candidate_sha, policy_version: policy.version });

  const intent = async (phase) => append({ kind: 'intent', phase });
  const step = async (phase, ok, detail) => append({ kind: 'result', phase, ok, detail });

  const finish = async (outcome, extra = {}) => {
    const record = { outcome, task_id: handoff.task_id, candidate_sha: handoff.candidate_sha, run: id, ...extra };
    await append({ kind: 'outcome', ...record });
    return record;
  };

  const block = async (reason, epoch) => {
    await intent('block');
    try {
      await ports.board.block(handoff.task_id, epoch, reason);
      await step('block', true, reason);
      return finish('blocked', { reason });
    } catch (e) {
      await step('block', false, String(e?.message ?? e));
      return finish('uncertain', { reason: `block_failed:${reason}` });
    }
  };

  // Фаза: lookup — только чтение.
  let looked;
  try {
    looked = await ports.board.lookup(handoff.task_id);
  } catch (e) {
    return finish('denied', { reason: `lookup_failed:${e?.message ?? e}` });
  }
  if (!looked || looked.state !== 'ready') {
    return finish('denied', { reason: `unexpected_state:${looked?.state ?? 'none'}` });
  }

  // Фаза: claim.
  let epoch;
  await intent('claim');
  try {
    const claimed = await ports.board.claim(handoff.task_id);
    epoch = claimed?.epoch;
    if (epoch === undefined || epoch === null) throw new Error('no_epoch');
    await step('claim', true, { epoch });
  } catch (e) {
    await step('claim', false, String(e?.message ?? e));
    return finish('denied', { reason: `claim_failed:${e?.message ?? e}` });
  }

  const verdict = await runVerification({ binding: handoff, profile, ports, intent, step,
    journal, subjectDigest: () => null,
    // A legacy handoff cannot grant itself fast-track by supplying its own base.
    basePinned: profile.base === handoff.base_sha && profile.worktree === handoff.worktree });
  if (verdict.status !== 'verified') return block(verdict.reason, epoch);
  const { loc, review: rev, actual, tamper, visual } = verdict;

  await intent('seal');
  try {
    const changed = inspectionProblem(await ports.inspect(handoff), handoff.candidate_sha);
    await step('seal', !changed, changed);
    if (changed) return block(changed, epoch);
  } catch (e) {
    return block(`seal_failed:${e?.message ?? e}`, epoch);
  }

  // Фаза: завершение — единственный путь к completed.
  await intent('complete');
  try {
    await ports.board.complete(handoff.task_id, epoch, {
      sha: handoff.candidate_sha, worker: handoff.worker_thread_id,
      checks: loc.evidence, tamper: tamper ? 'pass' : 'na', visual: compactVisual(visual),
      review: { verdict: rev.verdict, checkpoint: rev.checkpoint, actual,
        ...(rev.same_family_review === true ? { same_family_review: true } : {}) },
    });
    await step('complete', true, { epoch });
  } catch (e) {
    await step('complete', false, String(e?.message ?? e));
    // Неизвестный исход: сверка факта, не retry.
    let state = null;
    try {
      state = (await ports.board.lookup(handoff.task_id))?.state ?? null;
    } catch {
      state = null;
    }
    return finish('uncertain', { reason: `complete_failed:${e?.message ?? e}`, board_state: state });
  }

  return finish('completed', { evidence: loc.evidence, epoch });
}

// Приёмка по уже удерживаемому claim: второго claim нет, release→reclaim запрещён.
// Доверенная привязка — attempt (только контроллер), сдача — submission (воркер).
// recoverySeq — монотонный счётчик восстановления из доверенного состояния
// контроллера (Spot preemption, F-02): 0 — первичный запуск, > 0 — повтор
// прерванной проверки того же кандидата под свежим ключом журнала.
export async function acceptHeld({ attempt, submission, policy, journal, ports, recoverySeq = 0, warningNotes = [], scopeReceipt,
  l2Checkpoint }) {
  const journalStat = await stat(journal).catch(() => null);
  if (!journalStat || !journalStat.isDirectory()) {
    throw new Denied('journal_not_directory');
  }

  let profile;
  // Манифест достраивается после первой инспекции: tree_sha берётся из реального снимка.
  let subject = null;
  let digest = null;
  try {
    validateAttempt(attempt);
    validateSubmission(submission, attempt);
    // recoverySeq — контроллерный вход, не слово воркера: небезопасная форма
    // отклоняется до любого порта, как и остальная доверенная привязка.
    if (!Number.isSafeInteger(recoverySeq) || recoverySeq < 0) {
      throw new Denied('invalid_recovery_seq');
    }
    profile = validatePolicy(policy, attempt.check_profile,
      { allowNeon: true, pinned: attempt.triad !== undefined });
    validateEnrolled(attempt, profile);
    // Закреплённый l1_profile попытки сверяется с профилем и каждым рецептом
    // до любого порта приёмки: прямой вызов acceptHeld применяет тот же
    // инвариант, что контроллер при формировании попытки.
    if (attempt.l1_profile !== undefined) {
      if (profile.l1Profile !== undefined && attempt.l1_profile !== profile.l1Profile) {
        throw new Denied('l1_profile_mismatch');
      }
      for (const recipe of [...(Array.isArray(profile.checks) ? profile.checks : []),
        profile.check, profile.visual]) {
        if (recipe?.l1Profile !== undefined && attempt.l1_profile !== recipe.l1Profile) {
          throw new Denied('l1_profile_mismatch');
        }
      }
      // Портам передаётся эффективный профиль: закреплённый выбор попытки
      // применяется и при прямом acceptHeld без контроллера.
      if (profile.l1Profile === undefined) {
        profile = { ...profile, l1Profile: attempt.l1_profile };
      }
    }
    // Исполнитель из доверенной попытки (или профиля) и критик — разные семейства.
    // При настроенном арбитре проверяется вся триада: арбитр обязан быть из
    // третьего независимого семейства — как для первичного воркера, так и после
    // переключения на резерв.
    const executor = attempt.executor ?? profile.executor;
    const arbiter = attempt.arbiter ?? profile.arbiter;
    const allowSameFamily = profile.reviewPanel?.allowSameFamily === true;
    // Закреплённая триада попытки (#1263): сама обязана доказать три
    // независимых семейства и совпасть с исполнителем/критиком профиля/
    // арбитром — несогласованная или однофамильная триада отклоняется
    // до любого порта Board.
    if (attempt.triad !== undefined) {
      try {
        assertTriadIndependent({ executor: attempt.triad.worker,
          critic: attempt.triad.critic, arbiter: attempt.triad.arbiter }, { allowSameFamily });
      } catch (e) {
        throw new Denied(e instanceof ReviewDenied ? `invalid_triad:${e.reason}` : 'invalid_triad');
      }
      const sameSpec = (a, b) =>
        a?.provider === b?.provider && a?.model === b?.model;
      const sameRunner = (a, b) =>
        sameSpec(runnerReviewSpec(a) ?? a, runnerReviewSpec(b) ?? b);
      if ((executor !== undefined && !sameSpec(executor, attempt.triad.worker)) ||
          !sameRunner(profile.review, attempt.triad.critic) ||
          (arbiter !== undefined && !sameRunner(arbiter, attempt.triad.arbiter))) {
        throw new Denied('triad_mismatch');
      }
    }
    if (isNeonReview(profile.review)) {
      if (executor === undefined || (!isNeonArbiter(arbiter) && !isSolArbiter(arbiter))) throw new Denied('vs2_review_triad_not_approved');
      if (attempt.policy_digest === undefined) throw new Denied('subject_contract_incomplete');
    }
    try {
      if (arbiter !== undefined) {
        assertTriadIndependent({ executor, critic: profile.review, arbiter }, { allowSameFamily });
      } else if (executor !== undefined) {
        assertCrossFamily(executor, profile.review, { allowSameFamily });
      }
    } catch (e) {
      throw new Denied(e instanceof ReviewDenied ? e.reason : 'review_same_family');
    }
  } catch (e) {
    if (e instanceof Denied) {
      return {
        outcome: 'denied',
        reason: e.reason,
        task_id: attempt?.task_id ?? null,
        attempt_id: attempt?.attempt_id ?? null,
      };
    }
    throw e;
  }
  // Валидированные заметки сдачи восстанавливаются детерминированно из той же
  // закрытой формы: validateSubmission уже отклонила невалидные notes до
  // любого эффекта, повторная санитаризация здесь выбросить не может.
  const validatedNotes = submission.notes === undefined
    ? undefined
    : validateSubmissionNotes(submission.notes);
  const key = contractKey(attempt, profile);

  const binding = {
    task_id: attempt.task_id,
    worker_thread_id: attempt.bb_thread_id,
    worktree: attempt.worktree,
    base_sha: attempt.base_sha,
    check_profile: attempt.check_profile,
    candidate_sha: submission.candidate_sha,
    has_ui: attempt.has_ui,
    executor: attempt.executor ?? profile.executor,
    review_round: attempt.review_round ?? 1,
    prior_findings: attempt.prior_findings ?? [],
    prior_sha: attempt.prior_sha,
    category: attempt.category,
    field_mode: attempt.field_mode,
    task_plan: attempt.task_plan,
    labels: attempt.labels,
  };
  // Ключ запуска включает контракт и требование L3: новый манифест или смена
  // has_ui при том же SHA не переиспользуют терминальный вердикт старого запуска.
  // У незакреплённой попытки (без spec_digest) контрактного ключа нет — явный
  // L1-выбор добавляется в хэш сам: вердикт под node не подтверждает запуск
  // под python-node, а повтор без выбора сохраняет прежнее имя файла.
  const unpinnedL1 = key === null ? contractL1Profile(attempt, profile) : null;
  // Ключ запуска производится от seq восстановления: первичный запуск (0)
  // сохраняет прежнее имя файла, повтор прерванной проверки (F-02) получает
  // свежий ключ — журнал вытесненного запуска никогда не блокирует перепроверку.
  const journalKeyFor = (seq) => journalId(runId(`${attempt.task_id}.${attempt.attempt_id}.${attempt.epoch}`,
    submission.candidate_sha, policy.version) + (key ? `-s${key}` : '') +
    (seq > 0 ? `-r${seq}` : '') +
    '-h' + createHash('sha256').update(JSON.stringify([
      attempt.task_id, attempt.attempt_id, attempt.epoch, submission.candidate_sha,
      policy.version, attempt.has_ui ?? null, key ?? null,
      ...(unpinnedL1 === null ? [] : [unpinnedL1]),
      ...(profile.mandatoryProof ? ['v14-subject-proofs', profile.disputed === true] : []),
      ...(attempt.field_mode != null || attempt.task_plan != null
        ? [{ field_mode: attempt.field_mode, task_plan: attempt.task_plan }] : []),
      ...(seq > 0 ? [seq] : []),
    ])).digest('hex').slice(0, 16));
  const id = journalKeyFor(recoverySeq);
  const file = path.join(journal, `${id}.jsonl`);

  // Восстановление после вытеснения (recoverySeq > 0): прежние журналы той же
  // приёмки сверяются до любого эффекта. Терминальный исход любого прошлого
  // запуска переиспользуется (replay-idempotency); журнал с зафиксированным
  // эффектом Board (complete/block) или порчей строк — неопределённый исход,
  // перепроверка вслепую запрещена. Доказуемо незавершённая проверка (ни
  // исхода, ни эффекта Board) не осела вовне — свежий запуск безопасен.
  const settledBoardEffect = entries => entries.some(entry => entry?.kind === 'result' &&
    entry.ok === true && (entry.phase === 'complete' || entry.phase === 'block'));
  if (recoverySeq > 0) {
    for (let seq = recoverySeq - 1; seq >= 0; seq--) {
      const priorId = journalKeyFor(seq);
      const entries = await readExistingRun(path.join(journal, `${priorId}.jsonl`));
      if (entries === null) continue;
      const done = terminalOutcome(entries);
      const deferredQuotaWake = done?.outcome === 'hold' && done?.reason === 'provider_quota_exhausted' &&
        done?.receipt?.settle === 'deferred';
      if (done !== null && !deferredQuotaWake) return { ...done, repeated: true, run: priorId };
      const inconclusive = entries.some(entry => entry?.kind === 'corrupt') ||
        (entries.length > 0 && !entries.find(entry => entry?.kind === 'run'));
      if (inconclusive || settledBoardEffect(entries)) {
        let boardState = null;
        try {
          boardState = (await ports.board.lookup(attempt.task_id))?.state ?? null;
        } catch {
          boardState = null;
        }
        return {
          outcome: 'uncertain',
          reason: 'interrupted_run',
          run: priorId,
          repeated: true,
          phase: entries.filter((e) => e?.kind === 'intent').map((e) => e.phase).at(-1) ?? null,
          board_state: boardState,
          task_id: attempt.task_id,
          attempt_id: attempt.attempt_id,
          candidate_sha: submission.candidate_sha,
        };
      }
    }
  }

  let fh;
  try {
    fh = await open(file, 'wx', 0o600);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const entries = (await readExistingRun(file)) ?? [];
    const runEntry = entries.find((entry) => entry?.kind === 'run');
    // Журнал без записи run несогласован: старый исход не подтверждается ничем.
    if (!runEntry) {
      return {
        outcome: 'uncertain',
        reason: 'journal_run_entry_missing',
        run: id,
        repeated: true,
        task_id: attempt.task_id,
        attempt_id: attempt.attempt_id,
        candidate_sha: submission.candidate_sha,
      };
    }
    if (runEntry.policy_version !== policy.version ||
        (runEntry.has_ui ?? null) !== (attempt.has_ui ?? null)) {
      return {
        outcome: 'denied',
        reason: 'journal_subject_mismatch',
        task_id: attempt.task_id,
        attempt_id: attempt.attempt_id,
        run: id,
      };
    }
    if (!sameContract(runEntry, attempt, profile)) {
      return {
        outcome: 'denied',
        reason: 'journal_subject_mismatch',
        task_id: attempt.task_id,
        attempt_id: attempt.attempt_id,
        run: id,
      };
    }
    const done = terminalOutcome(entries);
    if (done !== null) return { ...done, repeated: true, run: id };
    let boardState = null;
    try {
      boardState = (await ports.board.lookup(attempt.task_id))?.state ?? null;
    } catch {
      boardState = null;
    }
    return {
      outcome: 'uncertain',
      reason: 'interrupted_run',
      run: id,
      repeated: true,
      phase: entries.filter((e) => e?.kind === 'intent').map((e) => e.phase).at(-1) ?? null,
      board_state: boardState,
      task_id: attempt.task_id,
      attempt_id: attempt.attempt_id,
      candidate_sha: submission.candidate_sha,
    };
  }

  let seq = 0;
  const append = async (entry) => {
    await appendFile(file, JSON.stringify({ seq: seq++, ...entry }) + '\n', { flush: true });
  };
  await fh.close();

  await append({
    kind: 'run',
    task_id: attempt.task_id,
    attempt_id: attempt.attempt_id,
    epoch: attempt.epoch,
    candidate_sha: submission.candidate_sha,
    policy_version: policy.version,
    finish: attempt.finish,
    has_ui: attempt.has_ui ?? null,
    subject_digest: null,
    // Переключение на резерв фиксируется в квитанции попытки.
    ...((attempt.fallback_reason !== undefined || attempt.attempted_workers !== undefined)
      ? { worker_trail: { fallback_reason: attempt.fallback_reason ?? null,
          attempted_workers: attempt.attempted_workers ?? [] } }
      : {}),
    ...(key ? { contract: {
      repo_id: attempt.repo_id,
      tree_sha: attempt.tree_sha ?? null,
      spec_digest: attempt.spec_digest,
      policy_digest: attempt.policy_digest,
      fixtures_digest: attempt.fixtures_digest ?? null,
      release_target: attempt.release_target ?? null,
      has_ui: attempt.has_ui ?? null,
      l1_profile: contractL1Profile(attempt, profile),
    } } : {}),
  });

  const phases = new Map([['local', 'L1'], ['visual', 'L3'], ['review', 'L2']]);
  const project = phase => ports.board.project?.(attempt.task_id, attempt.epoch, phase, binding.candidate_sha);
  const intent = async phase => {
    await append({ kind: 'intent', phase });
    if (phases.has(phase)) await project(phases.get(phase));
  };
  const step = async (phase, ok, detail) => append({ kind: 'result', phase, ok, detail });

  // tree_sha из реальной инспекции снимка (не из слов воркера и не только из
  // манифеста): фиксируется сразу после успешного ports.inspect.
  let inspectedTreeSha = attempt.tree_sha ?? null;

  const settle = async (outcome, extra = {}) => {
    const { receipt: receiptExtra, ...rest } = extra;
    const record = {
      outcome,
      task_id: attempt.task_id,
      attempt_id: attempt.attempt_id,
      epoch: attempt.epoch,
      candidate_sha: submission.candidate_sha,
      run: id,
      subject_digest: digest,
      tree_sha: inspectedTreeSha,
      receipt: {
        tree_sha: inspectedTreeSha,
        task_id: attempt.task_id,
        attempt_id: attempt.attempt_id,
        epoch: attempt.epoch,
        candidate_sha: submission.candidate_sha,
        policy_version: policy.version,
        finish: attempt.finish,
        subject_digest: digest,
        outcome,
        // Валидированные операторские заметки сдачи фиксируются в квитанции
        // попытки: посторонние находки воркера доходят до владельца, не нарушая
        // строгий конверт (P1-5).
        ...(validatedNotes !== undefined ? { notes: validatedNotes } : {}),
        ...(warningNotes.length ? { warning_notes: warningNotes } : {}),
        ...(scopeReceipt ? { scope_fence: scopeReceipt } : {}),
        ...((attempt.fallback_reason !== undefined || attempt.attempted_workers !== undefined)
          ? { worker_trail: { fallback_reason: attempt.fallback_reason ?? null,
              attempted_workers: attempt.attempted_workers ?? [] } }
          : {}),
        ...receiptExtra,
      },
      ...rest,
    };
    await append({ kind: 'outcome', ...record });
    return record;
  };

  // Видимый операционный стоп: карточка уходит в blocked с причиной.
  const hold = async (reason, extra = {}) => {
    await intent('block');
    try {
      await ports.board.block(attempt.task_id, attempt.epoch, reason);
      await step('block', true, reason);
    } catch (e) {
      await step('block', false, messageOf(e));
      return settle('uncertain', { reason: `block_failed:${reason}`, receipt: { reason } });
    }
    return settle('hold', { reason, ...extra, receipt: { reason } });
  };

  // Манифест достраивается на первом снимке: tree_sha из инспекции (или закреплённый),
  // расхождение закреплённого дерева с фактическим — дрейф.
  const finalizeSubject = async (ins) => {
    if (subject !== null || attempt.spec_digest === undefined) return null;
    const actualTree = ins?.tree ?? ins?.tree_sha ?? null;
    if (attempt.tree_sha !== undefined && actualTree !== null && attempt.tree_sha !== actualTree) {
      return { status: 'hold', reason: 'tree_sha_drift' };
    }
    const treeSha = attempt.tree_sha ?? actualTree;
    if (!treeSha) return { status: 'hold', reason: 'subject_contract_incomplete' };
    try {
      subject = attemptSubject(attempt, submission, treeSha);
      digest = subjectDigest(subject);
    } catch (e) {
      return { status: 'hold',
        reason: e instanceof Denied ? e.reason : `subject_failed:${messageOf(e)}` };
    }
    await append({ kind: 'subject', subject_digest: digest });
    await step('subject', true, { subject_digest: digest });
    return null;
  };

  // Доказательство действующей аренды: настоящий native epoch/token, не цифра из сдачи.
  await intent('verify_claim');
  let live;
  try {
    live = await ports.board.verifyHeld(attempt.task_id, attempt.epoch);
    await step('verify_claim', true, { epoch: live.epoch, until: live.until });
  } catch (e) {
    await step('verify_claim', false, messageOf(e));
    return settle('denied', { reason: `claim_not_held:${messageOf(e)}` });
  }

  // Печать: операторские входы, контракт карточки и снимок перепроверяются после L2
  // и до complete — смена брифа, политики или спеки во время проверок останавливает
  // кандидата, а не закрывает карточку устаревшим вердиктом. Тот же полный seal
  // обязателен и для арбитрованного accept_with_notes.
  const doSeal = async () => {
    await intent('seal');
    if (ports.freshBase) {
      try {
        const fresh = await ports.freshBase(binding);
        if (fresh?.ancestor !== true || fresh.sha !== verdict.loc?.currentBase) return { stale: fresh?.sha };
      } catch (error) { return { fail: `seal_base_error:${messageOf(error)}` }; }
    }
    if (typeof ports.verifyPinned === 'function') {
      try {
        await ports.verifyPinned();
        await step('seal', true, 'operator_inputs_pinned');
      } catch (e) {
        await step('seal', false, messageOf(e));
        return { fail: 'policy_digest_drift' };
      }
    }
    if (subject !== null) {
      let labels = null;
      try {
        labels = await ports.board.labels?.(attempt.task_id);
      } catch (e) {
        await step('seal', false, messageOf(e));
        return { fail: `seal_failed:${messageOf(e)}` };
      }
      if (labels === null || typeof labels !== 'object') {
        await step('seal', false, 'contract_labels_unavailable');
        return { fail: 'contract_labels_unavailable' };
      }
      // Все закреплённые поля контракта сверяются с живыми метками карточки: дрейф
      // любого из них после L2 останавливает кандидата до complete.
      const expectedLabels = {
        repo_id: attempt.repo_id,
        profile_id: attempt.check_profile,
        finish: attempt.finish,
        spec_digest: attempt.spec_digest,
        policy_digest: attempt.policy_digest,
        field_mode: attempt.field_mode ?? undefined,
        task_plan: attempt.task_plan ?? undefined,
      };
      // Закреплённая категория сверяется с живой меткой карточки: auto-approve
      // по allowlist не может завершить кандидата, если категория вышла из
      // списка или сменилась до seal.
      if (attempt.category !== undefined) expectedLabels.category = attempt.category;
      for (const [field, expected] of Object.entries(expectedLabels)) {
        // GUARD:NoStaleCommit — seal обязан видеть живые метки равными контракту.
        if (!ports.__unsafeSkipSealCheck && labels[field] !== expected) {
          await step('seal', false, `${field}_drift`);
          return { fail: `${field}_drift` };
        }
      }
      // Обязательный UI-гейт не отключается меткой карточки: если has_ui
      // требуется (контракт или профиль), а на карточке появилось live 'false',
      // кандидат останавливается до complete.
      if ((attempt.has_ui === true || profile.has_ui === true) &&
          labels.has_ui === 'false') {
        await step('seal', false, 'has_ui_drift');
        return { fail: 'has_ui_drift' };
      }
      // AUDIT-0b: эскалация в обратную сторону — карточка, закреплённая без
      // требования UI (ни attempt, ни профиль), не может получить live-метку
      // has_ui 'true' перед seal: позднее включение L3 пересматривает допуск,
      // а не закрывается устаревшим вердиктом.
      if (attempt.has_ui !== true && profile.has_ui !== true &&
          labels.has_ui === 'true') {
        await step('seal', false, 'has_ui_drift');
        return { fail: 'has_ui_drift' };
      }
      // AUDIT-0b: scope fence закреплён на попытку — live-дрейф метки
      // allowed_paths (появление, удаление или смена значения после L2)
      // останавливает кандидата до complete.
      const pinnedAllowedPaths = (() => {
        const raw = attempt.allowed_paths ?? attempt.labels?.allowed_paths ?? null;
        return typeof raw === 'string' ? raw : null;
      })();
      const liveAllowedPaths = typeof labels.allowed_paths === 'string' ? labels.allowed_paths : null;
      if (liveAllowedPaths !== pinnedAllowedPaths) {
        await step('seal', false, 'allowed_paths_drift');
        return { fail: 'allowed_paths_drift' };
      }
      // fixtures_digest сверяется всегда и нормализуется как в манифесте: отсутствие
      // значения в контракте и на карточке — null, появление метки во время L2 — дрейф.
      const expectedFixtures = attempt.fixtures_digest ?? null;
      const liveFixtures = typeof labels.fixtures_digest === 'string' ? labels.fixtures_digest : null;
      if (liveFixtures !== expectedFixtures) {
        await step('seal', false, 'fixtures_digest_drift');
        return { fail: 'fixtures_digest_drift' };
      }
      // l1_profile — та же контрактная метка: смена закреплённого выбора
      // после проверок останавливает кандидата до complete, а не закрывает
      // карточку со свидетельством под другим профилем.
      const liveL1 = typeof labels.l1_profile === 'string' ? labels.l1_profile : null;
      if (liveL1 !== (attempt.l1_profile ?? null)) {
        await step('seal', false, 'l1_profile_drift');
        return { fail: 'l1_profile_drift' };
      }
      const digestAllowed = policy.acceptedDigests !== undefined
        ? (Array.isArray(policy.acceptedDigests) && policy.acceptedDigests.includes(attempt.policy_digest))
        : (policy.digest === undefined || policy.digest === attempt.policy_digest);
      if (!digestAllowed) {
        await step('seal', false, 'policy_digest_drift');
        return { fail: 'policy_digest_drift' };
      }
      await step('seal', true, 'contract_pinned');
    }
    let ins;
    try {
      ins = await ports.inspect(binding);
    } catch (e) {
      await step('seal', false, messageOf(e));
      return { fail: `seal_failed:${messageOf(e)}` };
    }
    const changed = inspectionProblem(ins, binding.candidate_sha);
    if (changed) {
      await step('seal', false, changed);
      return { fail: changed };
    }
    // tree_sha снимка не должен сдвинуться с момента инспекции манифеста.
    const sealTree = ins?.tree ?? ins?.tree_sha ?? null;
    if (subject?.source?.tree_sha && sealTree && sealTree !== subject.source.tree_sha) {
      await step('seal', false, 'tree_sha_drift');
      return { fail: 'tree_sha_drift' };
    }
    try {
      const proof = await ports.board.verifyHeld(attempt.task_id, attempt.epoch);
      await step('seal', true, { epoch: proof.epoch, until: proof.until });
      return { ok: true, live: proof };
    } catch (e) {
      await step('seal', false, `claim_lost:${messageOf(e)}`);
      return { denied: `claim_not_held:${messageOf(e)}` };
    }
  };

  const verdict = await runVerification({ binding, profile, ports, intent, step,
    beforeReview: () => ports.board.verifyHeld(attempt.task_id, attempt.epoch),
    onInspect: async (ins) => {
      if (ins !== null && typeof ins === 'object') {
        inspectedTreeSha = ins.tree_sha ?? ins.tree ?? inspectedTreeSha;
      }
    },
    onSnapshot: finalizeSubject,
    subjectDigest: () => digest,
    scopeReceipt, journal,
    ...(l2Checkpoint === undefined ? {} : { l2Checkpoint }),
    checkpointContract: { policyDigest: attempt.policy_digest, specDigest: attempt.spec_digest } });
  if (verdict.status === 'lost') return settle('denied', { reason: verdict.reason });
  if (verdict.status === 'verified') await project('L2_PASS');
  if (verdict.status === 'rework' && verdict.review?.verdict === REVIEW_BLOCKED) await project('L2_REWORK');

  // GUARD:NoBlindRoundClose — возврат на доработку никогда не превращается в
  // complete без свежего verified-вердикта на тот же кандидат.
  if (!ports.__unsafeAutoCloseRework && verdict.status === 'rework') {
    // Исправимый дефект: та же аренда остаётся живой, никаких settle-эффектов.
    const record = await settle('rework', {
      reason: verdict.reason,
      feedback: verdict.feedback,
      receipt: { settle: 'deferred', reason: verdict.reason, until: live.until },
    });
    // Арбитрованное принятие (accept_with_notes) обязано пройти тот же полный
    // seal перед complete: контроллер вызывает sealAndComplete с квитанцией
    // арбитра — прямого board.complete в обход seal не существует.
    // Callback выдаётся только для L2-возврата ревью при готовом манифесте:
    // детерминированные гейты (local_checks/tamper/visual) и отсутствие
    // манифеста арбитражом не принимаются никогда.
    if (subject !== null && String(verdict.reason).startsWith('review_verdict:')) {
      record.sealAndComplete = async (arbitrationReceipt) => {
      // Строгая валидация квитанции арбитра ДО seal: любой пропуск —
      // hold без complete.
      const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) &&
        (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
      let receiptOk = isPlain(arbitrationReceipt) &&
        arbitrationReceipt.decision === 'accept_with_notes' &&
        Number.isInteger(arbitrationReceipt.acceptor_score) && arbitrationReceipt.acceptor_score >= 1 && arbitrationReceipt.acceptor_score <= 5 &&
        typeof arbitrationReceipt.rationale === 'string' && !!arbitrationReceipt.rationale.trim() &&
        typeof arbitrationReceipt.notes === 'string' && arbitrationReceipt.notes.trim().length > 0 &&
        Number.isFinite(arbitrationReceipt.max_harm) && arbitrationReceipt.max_harm < 10 &&
        (arbitrationReceipt.dod_violation === false ||
          arbitrationReceipt.dod_violation === undefined) &&
        arbitrationReceipt.subject_digest === digest &&
        isPlain(arbitrationReceipt.arbiter) &&
        typeof arbitrationReceipt.arbiter.provider === 'string' &&
        arbitrationReceipt.arbiter.provider.trim().length > 0 &&
        typeof arbitrationReceipt.arbiter.model === 'string' &&
        arbitrationReceipt.arbiter.model.trim().length > 0;
      let arbitrationSameFamily = false;
      if (receiptOk) {
        try {
          assertTriadIndependent({
            executor: attempt.executor ?? profile.executor,
            critic: profile.review,
            arbiter: arbitrationReceipt.arbiter,
          }, { allowSameFamily: profile.reviewPanel?.allowSameFamily === true });
          if (profile.reviewPanel?.allowSameFamily === true) {
            const seatCritics = [profile.review];
            const panelSeats = Array.isArray(verdict?.review?.panel?.seats) ? verdict.review.panel.seats : [];
            for (const seat of panelSeats) {
              if (seat?.provider && seat?.model) seatCritics.push({ provider: seat.provider, model: seat.model });
            }
            for (const criticSeat of seatCritics) {
              try {
                assertTriadIndependent({
                  executor: attempt.executor ?? profile.executor,
                  critic: criticSeat,
                  arbiter: arbitrationReceipt.arbiter,
                }, { allowSameFamily: false });
              } catch (err) {
                if (err instanceof ReviewDenied &&
                    ['review_same_family', 'arbiter_family_not_independent'].includes(err.reason)) {
                  arbitrationSameFamily = true;
                  break;
                }
              }
            }
          }
        } catch {
          receiptOk = false;
        }
      }
      if (!receiptOk) return hold('invalid_arbitration_receipt');
      // AUDIT-0b (P1-11): арбитр квитанции обязан совпасть с закреплённым
      // арбитром попытки (триада, затем attempt, затем профиль) по provider
      // и model — accept_with_notes от подменённого арбитра не принимается.
      // Сверка в runner-форме, как закреплённая триада: pi/openai/… пин и
      // openai/… квитанция описывают один spec. Для Neon-ревью арбитр обязан
      // быть аттестованным арбитром Neon-маршрута (Sol или Opus, #11994) —
      // независимо от содержимого квитанции.
      const pinnedArbiter = attempt.triad?.arbiter ?? attempt.arbiter ?? profile.arbiter;
      let arbiterOk = true;
      if (pinnedArbiter !== undefined && pinnedArbiter !== null) {
        // Пин может быть строкой 'provider/model' — той же формой, что
        // принимает validWorkerSpec и таблица семейств: нормализация к
        // объекту до runner-сверки, а не ложный mismatch.
        const normalize = spec => {
          const objectSpec = typeof spec === 'string' && spec.includes('/')
            ? { provider: spec.slice(0, spec.indexOf('/')), model: spec.slice(spec.indexOf('/') + 1) }
            : spec;
          return runnerReviewSpec(objectSpec) ?? objectSpec;
        };
        const expected = normalize(pinnedArbiter);
        const presented = normalize(arbitrationReceipt.arbiter);
        arbiterOk = expected?.provider === presented?.provider &&
          expected?.model === presented?.model;
      }
      if (arbiterOk && isNeonReview(profile.review)) {
        arbiterOk = isNeonArbiter(arbitrationReceipt.arbiter) || isSolArbiter(arbitrationReceipt.arbiter);
      }
      if (!arbiterOk) return hold('arbiter_mismatch');
      // AUDIT-0b (P1-11/P2-2): max harm и dod_violation вычисляются
      // независимо из находок самого вердикта — квитанция арбитра не может
      // занизить harm>=10 или скрыть dod_violation, присутствующие в review.
      const reviewFindings = Array.isArray(verdict.review?.findings) ? verdict.review.findings : [];
      const blockingFindings = reviewFindings.some(finding =>
        (typeof finding?.harm === 'number' && Number.isFinite(finding.harm) && finding.harm >= 10) ||
        finding?.dod_violation === true);
      if (blockingFindings) return hold('blocking_findings_present');
      const sealed = await doSeal();
      if ('stale' in sealed) return settle('rework', { reason: 'fresh_base_conflict', feedback: { reason: 'fresh_base_conflict', base_sha: sealed.stale } });
      if (sealed.denied) return settle('denied', { reason: sealed.denied });
      if (sealed.fail) return hold(sealed.fail);
      const sealLive = sealed.live;
      const rev = verdict.review ?? {};
      const actual = verdict.actual ?? {};
      const evidence = compactEvidence({
        sha: binding.candidate_sha,
        subject_digest: digest,
        worker: attempt.bb_thread_id,
        checks: verdict.loc?.evidence ?? [], current_base: verdict.loc?.currentBase,
        tamper: verdict.tamper ? 'pass' : 'na',
        visual: verdict.visual,
        review: { verdict: rev.verdict, checkpoint: rev.checkpoint, actual,
          transcript_sha256: rev.transcript_sha256,
          ...((rev.same_family_review === true || arbitrationSameFamily) ? { same_family_review: true } : {}) },
        arbitration: arbitrationReceipt,
      }, id);
      const gateReceipts = {
        arbitration: arbitrationReceipt,
        ...(verdict.loc?.proof && { proof: verdict.loc.proof }),
        ...(verdict.loc?.currentBase && { current_base: verdict.loc.currentBase }),
        tamper: verdict.tamper ? { ok: verdict.tamper.ok === true, sha: verdict.tamper.sha,
          base_sha: verdict.tamper.base_sha, digest: verdict.tamper.digest,
          violations: verdict.tamper.violations ?? [] } : null,
        visual: !verdict.visual || verdict.visual.status === 'not_applicable'
          ? { status: 'not_applicable' } : verdict.visual,
      };
      if (attempt.finish !== 'verified') {
        return settle('verified', {
          evidence: verdict.loc?.evidence,
          receipt: { settle: 'deferred', until: sealLive.until, evidence,
            ...gateReceipts },
        });
      }
      await intent('complete');
      try {
        await ports.board.complete(attempt.task_id, attempt.epoch, evidence);
        await step('complete', true, { epoch: attempt.epoch });
      } catch (e) {
        await step('complete', false, messageOf(e));
        if (e.code === 'FRESH_BASE_CONFLICT') return settle('rework', { reason: 'fresh_base_conflict', feedback: { reason: 'fresh_base_conflict', base_sha: e.base } });
        let state = null;
        try {
          state = (await ports.board.lookup(attempt.task_id))?.state ?? null;
        } catch {
          state = null;
        }
        return settle('uncertain', {
          reason: `complete_failed:${messageOf(e)}`,
          board_state: state,
          receipt: { settle: 'unknown', evidence, ...gateReceipts },
        });
      }
      return settle('verified', {
        evidence: verdict.loc?.evidence,
        receipt: { settle: 'completed', evidence, ...gateReceipts },
      });
      };
    }
    return record;
  }
  if (verdict.status === 'hold') {
    if (verdict.reason === 'provider_quota_exhausted') {
      return settle('hold', { reason: verdict.reason,
        ...(verdict.provider ? { provider: verdict.provider } : {}),
        receipt: { settle: 'deferred', reason: verdict.reason } });
    }
    return hold(verdict.reason, verdict.provider ? { provider: verdict.provider } : {});
  }

  const { loc, review: rev, actual, tamper, visual } = verdict;

  const sealed = await doSeal();
  if ('stale' in sealed) return settle('rework', { reason: 'fresh_base_conflict', feedback: { reason: 'fresh_base_conflict', base_sha: sealed.stale } });
  if (sealed.denied) return settle('denied', { reason: sealed.denied });
  if (sealed.fail) return hold(sealed.fail);
  live = sealed.live;

  const evidence = compactEvidence({
    sha: binding.candidate_sha,
    subject_digest: digest,
    worker: attempt.bb_thread_id,
    checks: loc.evidence,
    tamper: tamper ? 'pass' : 'na',
    visual,
    arbitration: rev.panel?.arbitration?.receipt, current_base: loc.currentBase,
    review: { verdict: rev.verdict, checkpoint: rev.checkpoint, actual,
      transcript_sha256: rev.transcript_sha256,
      ...(rev.same_family_review === true ? { same_family_review: true } : {}) },
  }, id);

  // Полные квитанции L1-tamper и L3 остаются в локальном журнале, привязанные к
  // (task_id, epoch, attempt_id, subject_digest) этой же записью settle.
  const gateReceipts = {
    ...(loc.proof && { proof: loc.proof }),
    ...(loc.currentBase && { current_base: loc.currentBase }),
    ...(rev.panel?.arbitration?.receipt && { arbitration: rev.panel.arbitration.receipt }),
    ...(rev.fast_track && actual.provider === 'policy' ? { review: rev } : {}),
    ...(loc.baseline_status ? { baseline_status: loc.baseline_status, preexisting_failures: loc.preexisting_failures } : {}),
    tamper: tamper ? { ok: tamper.ok === true, sha: tamper.sha, base_sha: tamper.base_sha,
      digest: tamper.digest, violations: tamper.violations ?? [] } : null,
    visual: visual.status === 'not_applicable' ? { status: 'not_applicable' } : visual,
  };

  // finish=verified закрывает карточку; finish=deployed ждёт выкладки и smoke.
  if (attempt.finish !== 'verified') {
    return settle('verified', {
      evidence: loc.evidence,
      receipt: { settle: 'deferred', until: live.until, evidence, ...gateReceipts },
    });
  }

  await intent('complete');
  try {
    await ports.board.complete(attempt.task_id, attempt.epoch, evidence);
    await step('complete', true, { epoch: attempt.epoch });
  } catch (e) {
    await step('complete', false, messageOf(e));
    if (e.code === 'FRESH_BASE_CONFLICT') return settle('rework', { reason: 'fresh_base_conflict', feedback: { reason: 'fresh_base_conflict', base_sha: e.base } });
    let state = null;
    try {
      state = (await ports.board.lookup(attempt.task_id))?.state ?? null;
    } catch {
      state = null;
    }
    return settle('uncertain', {
      reason: `complete_failed:${messageOf(e)}`,
      board_state: state,
      receipt: { settle: 'unknown', evidence, ...gateReceipts },
    });
  }

  return settle('verified', {
    evidence: loc.evidence,
    receipt: { settle: 'completed', evidence, ...gateReceipts },
  });
}

export const _internals = {
  runId,
  validateHandoff,
  validatePolicy,
  validateAttempt,
  validateSubmission,
  validateContract,
  attemptSubject,
  contractKey,
  sameContract,
  compactEvidence,
  runVerification,
};
