// Тонкий операторский CLI постановки одной задачи на Board через
// `vb tasks create`. Только безопасная постановка: без обхода очереди,
// без claim/spawn — исполнение идёт строго через принятый контроллер
// (board_pipeline/run-isolated.mjs / daemon.mjs, см. ops/factory-run.mjs).
// Проверки входа идут до записи. --dry-run печатает план без вызова vb.
//
//   node ops/factory-enqueue.mjs \
//     --board-url URL --channel CH (--title T | --text BODY) \
//     --repo-id R --profile P --finish verified|deployed \
//     (--spec-digest HEX64 | --brief FILE) \
//     (--policy-digest HEX64 | --policy FILE) \
//     [--contract-digest HEX64] \
//     [--field-mode MODE] [--task-plan PLAN] \
//     [--label k=v ...] [--ticket ID] [--supersedes TASK | --allow-duplicate-ticket]
//     [--worktree DIR] [--memory-dir DIR] \
//     [--ledger-path FILE] [--idempotency-key ID] [--vb PATH] [--dry-run] [--json]
//
// --policy FILE uses the controller's canonical rule digest (not its slot-specific WAL pin).
import { isUtf8 } from 'node:buffer';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { applyRoleRoutingOverride, assertQueueCard, hasExplicitNodeProofTests, normalizePolicyDigestVersion,
  policyFileDigests, readRoleRoutingOverride } from '../board_pipeline/config-compiler.mjs';
import { operatorReviewSetup } from '../board_pipeline/review-setup.mjs';
import { normalizeFieldMode, normalizeTaskPlan } from '../board_pipeline/field-mode.mjs';
import { resolveL1Profile } from '../board_pipeline/l1-profiles.mjs';
import { assertNoBranchDrift } from '../board_pipeline/branch-drift.mjs';
import { parseAllowedPaths } from '../board_pipeline/scope-fence.mjs';
import { parseSpecAuditVerdict, validateSpecStaticContract } from '../board_pipeline/spec-audit.mjs';

const execFileAsync = promisify(execFile);
const HEX64 = /^[0-9a-f]{64}$/;
const REPO_LABEL = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
const FINISH = new Set(['verified', 'deployed']);
// Метка allowed_paths — scope fence воркера: список относительных путей
// через запятую, не длиннее 256 символов. Невалидное значение (абсолютный
// путь, '~', сегмент '..', пустой сегмент, обратный слэш, управляющие
// символы) доезжало бы до Board и отклонялось бы поздно на verify/seal —
// отказ здесь, до вызова vb.
const ALLOWED_PATHS_LIMIT = 256;
function validateAllowedPathsLabel(value) {
  if (typeof value !== 'string' || value.length === 0) fail('allowed_paths_invalid');
  if (value.length > ALLOWED_PATHS_LIMIT) fail('allowed_paths_too_long');
  try {
    return parseAllowedPaths(value);
  } catch {
    fail('allowed_paths_invalid');
  }
}
// Контрактные метки и ключи проверенных CLI-путей: произвольный --label их
// не переопределяет (иначе в Board уйдёт путь без проверки).
const RESERVED_LABELS = new Set(
  ['spec_digest', 'policy_digest', 'contract_digest', 'repo_id', 'profile_id', 'finish',
    'memory_dir', 'ledger_path', 'worktree', 'ticket', 'supersedes', 'l1_profile', 'spec_audited']);

function fail(code) { throw new Error(code); }

// Инвариант каноничности операторских путей (как у контроллера): вход
// обязан быть строго каноническим абсолютным путём — без симлинк-компонентов
// и без '..'/'.' (realpath совпадает со строкой пути). Любая цепочка
// симлинков (D/alias/wt/out/..., alias1 -> alias2 -> wt/link, op/link/../x)
// отклоняется до хэширования и до вызова vb — ручной обход хопов не нужен.
// Семантика inside() контроллера (relative, а не префикс): корректна и
// для корня ФС — '/' содержит любой абсолютный путь.
const within = (root, p) => {
  const rel = relative(root, p);
  return !rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('../'));
};

async function executableInput(path, { worktrees = [], outside = [] } = {}) {
  if (typeof path !== 'string' || !path) fail('path_required');
  if (!isAbsolute(path)) fail('path_not_absolute');
  if (normalize(path) !== path) fail('non_canonical_or_symlink_path');
  const real = await realpath(path).catch(() => fail('path_missing'));
  const st = await lstat(real);
  if (!st.isFile()) fail('path_not_file');
  const parts = path.split('/').filter(part => part !== '');
  const prefixes = [];
  for (let length = 1; length <= parts.length; length++) {
    prefixes.push(`/${parts.slice(0, length).join('/')}`);
  }
  const witnesses = new Set([path, real]);
  for (const prefix of prefixes) {
    witnesses.add(await realpath(prefix).catch(() => fail('path_missing')));
  }
  for (const candidate of witnesses) {
    if (worktrees.some(w => within(w, candidate)) ||
        outside.some(d => within(d, candidate))) {
      fail('path_inside_worktree');
    }
  }
  return real;
}

async function canonicalInput(path,
    { worktrees = [], mustBe, storage = false, outside = [] } = {}) {
  if (typeof path !== 'string' || !path) fail('path_required');
  if (!isAbsolute(path)) fail('path_not_absolute');
  const real = await realpath(path).catch(() => fail('path_missing'));
  if (real !== path) fail('non_canonical_or_symlink_path');
  const st = await lstat(real);
  if (st.isSymbolicLink()) fail('non_canonical_or_symlink_path');
  if (mustBe === 'file' && !st.isFile()) fail('path_not_file');
  if (mustBe === 'dir' && !st.isDirectory()) fail('path_not_dir');
  // Пути хранилищ (--memory-dir, --ledger-path) — та же двусторонняя
  // граница, что у factory-run/контроллера (canonicalOutside): хранилище
  // (для файла журнала — его родительский каталог) не содержит worktree
  // и не содержится в нём, иначе в Board ушла бы карточка с путями,
  // которые контроллер отклонит при запуске. outside — те же операторские
  // каталоги вне рабочего каталога сдачи (handoffDir): хранилище внутри
  // inbox сдачи или содержащее его контроллер отклонил бы так же.
  // Общий родитель учитывается только для файла журнала (как в
  // factory-run): соседние каталоги памяти/квитанций и сдачи — допустимая
  // непересекающаяся раскладка, общий родитель их не блокирует.
  if (worktrees.some(w => within(w, real) ||
      (storage && (within(real, w) || within(dirname(real), w)))) ||
      outside.some(d => within(d, real) || within(real, d) ||
      (storage && mustBe === 'file' && within(dirname(real), d)))) {
    fail('path_inside_worktree');
  }
  return real;
}

// sha256 utf8-текста спеки — тот же отпечаток, что контроллер сверяет с
// текстом карточки (sha256Utf8(specText) в run-isolated.mjs): при совпадении
// текст спеки включается в промпт воркера как проверенный блок.
export function computeSpecDigest(text) {
  if (typeof text !== 'string') fail('spec_digest_invalid');
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// Путь хранилища из политики (та же форма, что у контроллера:
// resolveLedgerPath принимает строку или { path }, resolveMemoryStoreDir —
// строку или { storeDir|dir|path }). Явный null/''/нестроковое значение —
// заданный, но непригодный вход: отказ до вызова vb, а не молчаливый
// пропуск (factory-run с такой политикой тоже отказал бы).
const policyStoragePath = (cfg, keys) => {
  if (cfg === undefined) return undefined;
  if (cfg === null) fail('path_not_absolute');
  if (typeof cfg === 'string') return cfg;
  if (typeof cfg !== 'object' || Array.isArray(cfg)) fail('policy_invalid');
  let found;
  for (const k of keys) {
    const v = cfg[k];
    if (v === undefined) continue;
    if (v === null || v === '') fail('path_not_absolute');
    if (found === undefined) found = v;
  }
  return found;
};

// Тот же отпечаток, что контроллер запишет в route.policyDigest и приёмка
// сверит с меткой карточки на seal (readOperatorInputs, run-isolated.mjs).
// Каждый вложенный вход проходит ту же проверку, что и --brief/--policy:
// не симлинк и строго вне worktree — контроллер отклонил бы такую политику
// ('Operator files must be outside worker paths'), карточка не создаётся.
function selectPolicyDigest(digests, policy, digestVersion) {
  if (digests.version === 'pinned') {
    if (digestVersion !== undefined) fail('policy_digest_version_mismatch');
    return digests.primary;
  }
  if (digestVersion === undefined) return digests.primary;
  const explicit = normalizePolicyDigestVersion(policy.policyDigestVersion);
  const impliedV2 = explicit === 'v2' || policy.roleRoutingPath !== undefined;
  if (digestVersion === 'v1' && impliedV2) fail('policy_digest_version_mismatch');
  if (digestVersion === 'v2' && explicit === 'v1') fail('policy_digest_version_mismatch');
  return digestVersion === 'v2' ? digests.v2 : digests.v1;
}

async function pinnedPolicyDigest(policy, { worktrees = [], separate = [], digestVersion } = {}) {
  let effective = policy;
  if (policy.roleRoutingPath !== undefined) {
    const routingReal = await canonicalInput(policy.roleRoutingPath, { worktrees, mustBe: 'file', outside: separate });
    const override = await readRoleRoutingOverride(routingReal);
    effective = applyRoleRoutingOverride(policy, override);
  }
  const reviewSetup = await operatorReviewSetup(effective);
  const check = async p => {
    const real = await canonicalInput(p, { worktrees, mustBe: 'file' });
    // Вложенный операторский вход внутри handoffDir (inbox сдачи —
    // рабочего пути воркера) контроллер отклонил бы при запуске.
    if (separate.some(d => within(d, real))) fail('path_inside_worktree');
    return real;
  };
  const gate = await check(effective.reviewGate);
  // Исходные пути навыков проверяются до realpath, который заранее делает
  // operatorReviewSetup: иначе wt/link/skill.md проходит через симлинк
  // воркера. Resolved путь обязан совпасть с привязкой допуска.
  for (const [i, skill] of reviewSetup.skills.entries()) {
    if (await check(effective.reviewSkillFiles?.[skill]) !== reviewSetup.skillPaths[i]) fail('review_skill_path_mismatch');
  }
  // Все привязки reviewSkillFiles — операторские файлы контроллера
  // (factory-run проверяет каждое значение, не только выбранные критиком
  // reviewSetup.skills): невыбранная привязка внутри worktree/handoffDir
  // — отказ до создания карточки.
  for (const p of Object.values(effective.reviewSkillFiles ?? {})) {
    if (p !== undefined) await check(p);
  }
  await check(effective.brief);
  await check(effective.reviewPrompt);
  await check(join(dirname(gate), 'routes.json'));
  const digests = await policyFileDigests(effective, reviewSetup);
  return selectPolicyDigest(digests, effective, digestVersion);
}

// Механический Branch Drift Preflight (V2-3): до постановки проверяем, что
// в репозитории worktree нет невлитых веток, пересекающихся с --touch
// путями задачи, и грязных bb/thr_* worktree. Проверка активируется, когда
// worktrees[0] — git-репозиторий, либо явным --check-drift (на не-git
// входе — fail-closed drift_check_unavailable). Дрейф без --allow-drift
// блокирует постановку до вызова vb.
async function branchDriftPreflight({ worktrees, values, deps }) {
  const repoDir = worktrees[0];
  const explicit = values['check-drift'] === true;
  if (repoDir === undefined && !explicit) return null;
  const execGit = deps.execGit ?? (async (args, cwd) =>
    (await execFileAsync('git', args, { cwd, timeout: 20_000 })).stdout);
  const isGit = repoDir !== undefined &&
    await Promise.resolve(execGit(['rev-parse', '--is-inside-work-tree'], repoDir))
      .then(out => out.trim() === 'true').catch(() => false);
  if (!isGit && !(deps.checkBranchDrift && repoDir !== undefined)) {
    if (explicit) fail('drift_check_unavailable');
    return null;
  }
  const check = deps.checkBranchDrift ?? assertNoBranchDrift;
  const report = await check({
    repoDir,
    baseRef: values['drift-base'] ?? 'HEAD',
    touchPaths: values.touch ?? [],
    allowDrift: values['allow-drift'] === true,
    execGit,
  });
  return report;
}

async function readPackageTestScript(worktreeDir) {
  if (worktreeDir === undefined) return undefined;
  const pkgPath = join(worktreeDir, 'package.json');
  try {
    const st = await lstat(pkgPath);
    if (!st.isFile()) return undefined;
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
    return typeof pkg?.scripts?.test === 'string' ? pkg.scripts.test : undefined;
  } catch {
    return undefined;
  }
}

async function assertNodeProofTestsReady({ policyJson, profileName, l1Profile, worktreeDir }) {
  if (policyJson === undefined || l1Profile !== 'node') return;
  const profile = Object.hasOwn(policyJson.profiles ?? {}, profileName)
    ? policyJson.profiles[profileName]
    : undefined;
  const packageTestScript = await readPackageTestScript(worktreeDir);
  if (!hasExplicitNodeProofTests({ profile, packageTestScript })) {
    fail('proof_test_list_required');
  }
}

function applyContractDigest(extra, raw) {
  if (raw === undefined) return;
  if (typeof raw !== 'string' || !HEX64.test(raw)) fail('contract_digest_invalid');
  extra.contract_digest = raw;
}

function normalizeSingleContractDigest(rawList) {
  if (!Array.isArray(rawList)) return undefined;
  if (rawList.length > 1) fail('contract_digest_invalid');
  return rawList[0];
}

function normalizeSingleSpecAuditVerdict(rawList) {
  if (!Array.isArray(rawList)) return undefined;
  if (rawList.length > 1) fail('spec_audit_failed:verdict_duplicate');
  return rawList[0];
}

async function enforceSpecAudit({ values, specText, worktrees, handoff }) {
  const auditFlag = values['audit-spec'];
  if (auditFlag !== undefined && typeof auditFlag !== 'boolean') {
    fail('spec_audit_failed:audit_spec_invalid');
  }
  const verdictPath = values['spec-audit-verdict'];
  if (auditFlag !== true && verdictPath === undefined) {
    return { audited: false, meta: null };
  }
  const staticCheck = validateSpecStaticContract(specText);
  if (!staticCheck.ok) {
    fail(`spec_audit_failed:${staticCheck.reason}`);
  }
  if (verdictPath === undefined) {
    return { audited: false, meta: { staticOk: true, audited: false } };
  }
  const verdictReal = await canonicalInput(verdictPath, { worktrees, mustBe: 'file' });
  if (handoff !== undefined && within(handoff, verdictReal)) {
    fail('path_inside_worktree');
  }
  const verdictBytes = await readFile(verdictReal);
  if (!isUtf8(verdictBytes)) fail('spec_audit_failed:verdict_not_utf8');
  const parsed = parseSpecAuditVerdict(verdictBytes.toString('utf8'));
  if (!parsed.ok) fail(`spec_audit_failed:${parsed.reason}`);
  if (parsed.verdict !== 'PASS') fail('spec_audit_failed:verdict_rework_spec');
  return {
    audited: true,
    meta: { staticOk: true, audited: true, verdict: parsed.verdict, findingsCount: parsed.findings.length },
  };
}

// Собирает проверенный план вызова `vb tasks create`. Ничего не исполняет.
export async function buildEnqueuePlan(values, deps = {}) {
  const url = values['board-url'];
  try {
    const parsed = new URL(url ?? '');
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') fail('board_url_invalid');
  } catch (error) {
    if (error.code === 'ERR_INVALID_URL' || url === undefined) fail('board_url_invalid');
    throw error;
  }
  for (const [flag, v] of [['channel', values.channel], ['profile_id', values.profile]]) {
    if (typeof v !== 'string' || !v.trim()) fail(`${flag}_required`);
  }
  // Формат нативной очереди (native-board.mjs): вне формата карточка не
  // допускается к захвату — отказ до её создания.
  if (!REPO_LABEL.test(values['repo-id'] ?? '')) fail('repo_id_invalid');
  if (!FINISH.has(values.finish)) fail('finish_invalid');

  const worktrees = values.worktree === undefined ? []
    : [await canonicalInput(values.worktree, { mustBe: 'dir' })];
  // Граница policy.route.worktree — то же дерево, которое контроллер
  // объявит рабочим: она действует на ВСЕ входы (сам файл --policy,
  // --brief, --memory-dir, --ledger-path и вложенные файлы политики),
  // поэтому политика читается первой — до хэширования и до вызова vb.
  let policyJson;
  let policyFile;
  let handoff;
  if (values.policy !== undefined) {
    policyFile = await canonicalInput(values.policy, { worktrees, mustBe: 'file' });
    policyJson = JSON.parse(await readFile(policyFile, 'utf8'));
    // Любое явно заданное route.worktree (включая "", null и нестроковые
    // значения) — операторский вход: невалидный путь к каталогу
    // отклоняется до вызова vb, а не молча пропускается.
    if (policyJson?.route?.worktree !== undefined) {
      // route.worktree — операторский путь: строго канонический абсолютный
      // (realpath обязан совпасть с исходной строкой), иначе граница
      // проверялась бы не по тому пути, что задал оператор.
      if (typeof policyJson.route.worktree !== 'string' ||
          !isAbsolute(policyJson.route.worktree)) fail('path_not_absolute');
      const wtReal = await realpath(policyJson.route.worktree)
        .catch(() => fail('worktree_missing'));
      if (wtReal !== policyJson.route.worktree) fail('non_canonical_or_symlink_path');
      // Как и явный --worktree, route.worktree обязан быть каталогом:
      // обычный файл — непригодное рабочее дерево, отказ до вызова vb.
      if (!(await lstat(wtReal)).isDirectory()) fail('path_not_dir');
      worktrees.push(wtReal);
      // И сам файл политики обязан лежать вне дерева воркера.
      policyFile = await canonicalInput(values.policy, { worktrees, mustBe: 'file' });
    }
    // handoffDir — inbox сдачи контроллера: двусторонняя граница против
    // worktree ('Handoff inbox must be separate') и операторские файлы
    // (сам файл политики, brief, reviewPrompt, reviewGate, routes.json,
    // reviewSkillFiles) вне него ('Operator files must be outside worker
    // paths'); карточка с незапускаемой политикой не создаётся.
    if (policyJson.handoffDir !== undefined) {
      handoff = await canonicalInput(policyJson.handoffDir, { worktrees, mustBe: 'dir' });
      if (worktrees.some(w => within(handoff, w)) ||
          within(handoff, policyFile)) {
        fail('path_inside_worktree');
      }
    }
    // Пути хранилищ из политики — та же граница, что и у флагов
    // --ledger-path/--memory-dir: журнал и память внутри worktree или
    // handoffDir (или содержащие их) контроллер отклонил бы при запуске;
    // карточка с незапускаемой закреплённой политикой на Board не
    // создаётся.
    const outside = handoff === undefined ? [] : [handoff];
    const policyLedger = policyStoragePath(policyJson.decisionLedger, ['path']);
    const policyMemory = policyStoragePath(policyJson.projectMemory,
      ['storeDir', 'dir', 'path']);
    const policyReceipts = policyJson?.projectMemory?.trustedReceiptDir;
    // Заданные пути хранилищ без границы worktree не подтверждают
    // двустороннее разделение хранилища и рабочего дерева: контроллер
    // отклонил бы такой запуск — отказ до вызова vb. Объект настроек без
    // пути (decisionLedger.maxChars и т.п.) путём хранилища не является
    // и требования не вызывает.
    if (worktrees.length === 0 &&
        (policyLedger !== undefined || policyMemory !== undefined ||
         policyReceipts !== undefined)) {
      fail('worktree_required');
    }
    if (policyLedger !== undefined) {
      await canonicalInput(policyLedger,
        { worktrees, mustBe: 'file', storage: true, outside });
    }
    if (policyMemory !== undefined) {
      await canonicalInput(policyMemory,
        { worktrees, mustBe: 'dir', storage: true, outside });
    }
    // projectMemory.trustedReceiptDir — то же семейство хранилищ, что и
    // storeDir (проверка factory-run/контроллера): та же двусторонняя
    // storage-граница вне worktree и handoffDir.
    if (policyReceipts !== undefined) {
      await canonicalInput(policyReceipts,
        { worktrees, mustBe: 'dir', storage: true, outside });
    }
    // Заданные пути хранилищ без policy.handoffDir не подтверждают
    // границу с каталогом сдачи: factory-run отклоняет такую политику
    // с handoff_required — тот же отказ здесь, до вызова vb, иначе в
    // Board ушла бы карточка с незапускаемой политикой.
    if (handoff === undefined &&
        (policyLedger !== undefined || policyMemory !== undefined ||
         policyReceipts !== undefined)) {
      fail('handoff_required');
    }
  }
  // Branch Drift Preflight до любого эффекта: дрейф без --allow-drift
  // блокирует постановку (branch_drift_detected в error.drift — отчёт).
  const fences = (values.label ?? []).filter(item => item.startsWith('allowed_paths='));
  if (fences.length > 1) fail('allowed_paths_duplicate');
  const scope = fences.length ? validateAllowedPathsLabel(fences[0].slice('allowed_paths='.length)) : [];
  // An explicit preflight hint can widen the drift check but cannot hide
  // another path granted by the card. The default remains the whole tree.
  const touch = values.touch?.length ? [...new Set([...values.touch, ...scope])] : [];
  const drift = await branchDriftPreflight({ worktrees, values: { ...values, touch }, deps });
  const driftAllowed = drift?.driftDetected === true;

  let specDigest = values['spec-digest'];
  let briefText;
  if (values.brief !== undefined) {
    const briefReal = await canonicalInput(values.brief, { worktrees, mustBe: 'file' });
    // --brief — тоже операторский файл: внутри handoffDir (inbox сдачи —
    // рабочего каталога воркера) контроллер отклонил бы запуск, поэтому
    // дайджест спеки из него в Board не уходит.
    if (handoff !== undefined && within(handoff, briefReal)) {
      fail('path_inside_worktree');
    }
    const briefBytes = await readFile(briefReal);
    if (!isUtf8(briefBytes)) fail('brief_not_utf8');
    briefText = briefBytes.toString('utf8');
    const briefDigest = createHash('sha256').update(briefBytes).digest('hex');
    // Явный --spec-digest обязан совпадать с хэшем файла спеки — иначе
    // в Board ушла бы метка, не сходящаяся с приёмкой. Недопустимый или
    // несовпадающий дайджест отклоняется до вызова vb, а не
    // перезаписывается вычисленным значением.
    if (specDigest !== undefined) {
      if (!HEX64.test(specDigest)) fail('spec_digest_invalid');
      if (specDigest !== briefDigest) fail('spec_digest_mismatch');
    }
    specDigest = briefDigest;
  }
  // --text — фактический текст карточки, который читает воркер: без явного
  // --spec-digest дайджест закрепляет именно его (sha256 utf8). Иначе метка
  // не сходилась бы с текстом карточки и run-isolated
  // молча опускал бы спеку из промпта воркера (sha256(specText) !== spec_digest).
  // Явный --spec-digest — осознанное закрепление оператора, как и раньше.
  if (values.text !== undefined && values['spec-digest'] === undefined) {
    specDigest = computeSpecDigest(values.text);
  }
  const title = values.text ?? (values.brief !== undefined ? briefText : values.title);
  if (typeof title !== 'string' || !title.trim()) fail('title_or_text_required');
  const specAudit = await enforceSpecAudit({ values, specText: title, worktrees, handoff });

  let digestVersion = values['digest-version'];
  if (digestVersion !== undefined) {
    if (digestVersion !== 'v1' && digestVersion !== 'v2') fail('policy_digest_version_invalid');
    if (values.policy === undefined) fail('policy_required');
  }
  let policyDigest = values['policy-digest'];
  if (values.policy !== undefined) {
    const pinned = await pinnedPolicyDigest(policyJson,
      { worktrees, separate: handoff === undefined ? [] : [handoff], digestVersion });
    // Явный --policy-digest обязан совпадать с вычисленным/закреплённым
    // значением — иначе в Board ушла бы метка, не сходящаяся с приёмкой.
    if (policyDigest !== undefined && policyDigest !== pinned) fail('policy_digest_mismatch');
    policyDigest = pinned;
  }
  if (!HEX64.test(specDigest ?? '')) fail('spec_digest_invalid');
  if (!HEX64.test(policyDigest ?? '')) fail('policy_digest_invalid');

  const extra = {};
  for (const [flag, key] of [['memory-dir', 'memory_dir'], ['ledger-path', 'ledger_path']]) {
    if (values[flag] !== undefined) {
      // Без --policy значение handoffDir неизвестно: по одному
      // --policy-digest двустороннюю границу хранилища против inbox сдачи
      // подтвердить нельзя — в Board не уходит метка с непроверенным
      // путём, отказ до вызова vb.
      if (values.policy === undefined) fail('policy_required');
      // Без границы worktree (--worktree или policy.route.worktree)
      // двустороннюю границу хранилища против рабочего дерева подтвердить
      // нельзя — контроллер отклонил бы запуск, отказ до вызова vb.
      if (worktrees.length === 0) fail('worktree_required');
      // Та же двусторонняя storage-граница действует и против handoffDir:
      // журнал/память — операторские пути вне рабочего каталога сдачи.
      extra[key] = await canonicalInput(values[flag],
        { worktrees, mustBe: flag === 'memory-dir' ? 'dir' : 'file',
          storage: true,
          outside: handoff === undefined ? [] : [handoff] });
      // Политика без handoffDir — та же неподтверждённая граница
      // (factory-run отклоняет её с handoff_required): отказ после
      // проверки каноничности и worktree-границы, до вызова vb.
      if (handoff === undefined) fail('handoff_required');
    }
  }
  applyContractDigest(extra, values['contract-digest']);
  if (specAudit.audited) extra.spec_audited = 'true';
  if (values.ticket !== undefined) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(values.ticket)) fail('ticket_invalid');
    extra.ticket = values.ticket;
  }
  if (values.supersedes !== undefined) {
    if (typeof values.supersedes !== 'string' || !/^[1-9]\d*$/.test(values.supersedes)) fail('supersedes_invalid');
    extra.supersedes = values.supersedes;
  }
  if (worktrees.length) extra.worktree = worktrees[0];

  // L1-профиль проверок: явный --l1-profile и закреплённый
  // profiles.<profile>.l1Profile политики — оба строго из реестра; при
  // расхождении — отказ до вызова vb. Без явного выбора действует
  // дефолт репозитория (python-node для optimization/autoresearcher).
  const policyProfileL1 = policyJson?.profiles?.[values.profile]?.l1Profile;
  if (policyProfileL1 !== undefined) resolveL1Profile({ l1Profile: policyProfileL1 });
  if (values['l1-profile'] !== undefined) {
    resolveL1Profile({ l1Profile: values['l1-profile'] });
  }
  if (values['l1-profile'] !== undefined && policyProfileL1 !== undefined &&
      values['l1-profile'] !== policyProfileL1) {
    fail('l1_profile_mismatch');
  }
  const l1Profile = resolveL1Profile({
    l1Profile: values['l1-profile'] ?? policyProfileL1,
    repoId: values['repo-id'] }).id;
  // Явный l1Profile рецептов проверок выбранного профиля — тот же
  // контрактный источник, что в buildRunPlan: неизвестное имя и
  // расхождение с --l1-profile или закреплённым l1Profile профиля
  // отклоняются до вызова vb, а не при приёмке.
  const selProfile = policyJson?.profiles?.[values.profile];
  for (const recipe of [...(selProfile?.checks ?? []),
    ...(selProfile?.check === undefined ? [] : [selProfile.check]),
    ...(selProfile?.visual === undefined ? [] : [selProfile.visual])]) {
    if (recipe?.l1Profile !== undefined) {
      resolveL1Profile({ l1Profile: recipe.l1Profile });
      if ((values['l1-profile'] !== undefined &&
            values['l1-profile'] !== recipe.l1Profile) ||
          (policyProfileL1 !== undefined &&
            policyProfileL1 !== recipe.l1Profile)) {
        fail('l1_profile_mismatch');
      }
    }
  }
  await assertNodeProofTestsReady({
    policyJson,
    profileName: values.profile,
    l1Profile,
    worktreeDir: worktrees[0],
  });

  const labels = { spec_digest: specDigest, policy_digest: policyDigest,
    repo_id: values['repo-id'], profile_id: values.profile, finish: values.finish, ...extra };
  // Метка ставится только при ЯВНОМ выборе (CLI --l1-profile или
  // profiles.<profile>.l1Profile политики): она — контрактный явный
  // источник для контроллера. Авто-дефолт репозитория на карточку не
  // пишется — контроллер выводит его по repo_id сам, а записанный
  // дефолт стал бы явным выбором и ложно конфликтовал бы с явным
  // l1Profile рецепта политики приёмки.
  if (values['l1-profile'] !== undefined || policyProfileL1 !== undefined) {
    labels.l1_profile = l1Profile;
  }
  const fieldLabels = { field_mode: normalizeFieldMode, task_plan: normalizeTaskPlan };
  for (const [key, normalize] of Object.entries(fieldLabels)) {
    const value = values[key.replace('_', '-')];
    if (value != null) labels[key] = normalize(value);
  }
  for (const item of values.label ?? []) {
    const i = item.indexOf('=');
    // Метка обязана быть в синтаксисе k=v: без разделителя значение не
    // выводится из ключа — отказ до вызова vb, а не --label k=k.
    if (i < 0) fail('label_invalid');
    const key = item.slice(0, i);
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(key) || RESERVED_LABELS.has(key)) fail('label_invalid');
    const value = item.slice(i + 1);
    // fixtures_digest — контрактная метка приёмки: как в
    // contractLabelsValid нативной очереди значение обязано быть
    // 64-hex дайджестом, иначе карточка отклоняется до вызова vb.
    if (key === 'fixtures_digest' && !HEX64.test(value)) fail('label_invalid');
    // has_ui — булева метка контракта: contractOf читает строго 'true'/
    // 'false' в нижнем регистре, любое другое значение ('TRUE', '1')
    // молча меняло бы смысл карточки — отказ до вызова vb.
    if (key === 'has_ui' && value !== 'true' && value !== 'false') fail('has_ui_invalid');
    if (Object.hasOwn(fieldLabels, key)) {
      if (Object.hasOwn(labels, key)) fail(`${key}_duplicate`);
      labels[key] = fieldLabels[key](value);
    } else {
      labels[key] = value;
    }
  }

  assertQueueCard(policyJson, { channel: values.channel, labels, text: title });

  // Реальный синтаксис vb: `vb --url URL tasks create CHANNEL TITLE --label k=v --json`.
  const argv = ['--url', url, 'tasks', 'create', values.channel, title];
  for (const [key, value] of Object.entries(labels)) argv.push('--label', `${key}=${value}`);
  // Caller supplies a stable logical request id. Bind it to the normalized
  // content since Board deduplicates a key even if a later body differs.
  // A new request can intentionally create an identical task with a new id.
  const request = values['idempotency-key'];
  if (request !== undefined) {
    if (typeof request !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(request)) fail('invalid_idempotency_key');
    const body = [request, values.channel, title, Object.keys(labels).sort().map(k => [k, labels[k]])];
    argv.push('--idempotency-key', 'df-' + createHash('sha256').update(JSON.stringify(body)).digest('hex'));
  }
  argv.push('--json');
  // --vb без флага — команда по умолчанию 'vb'; явный исполняемый файл
  // разрешается до realpath, а все префиксные и конечные witness-пути
  // остаются вне worktree и handoffDir: проверка до вызова vb.
  let tool = 'vb';
  if (values.vb !== undefined) {
    tool = await executableInput(values.vb,
      { worktrees, outside: handoff === undefined ? [] : [handoff] });
  }
  const preflight = values.supersedes !== undefined
    ? { cancel: ['--url', url, 'tasks', 'cancel', values.supersedes, 'superseded_by_requeue'] }
    : values.ticket !== undefined && values['allow-duplicate-ticket'] !== true
      ? { list: ['--url', url, 'tasks', values.channel, '--json'] } : null;
  return { tool, argv, labels, ...(preflight && { preflight }),
    meta: { boardUrl: url, channel: values.channel, finish: values.finish, l1Profile,
      ...(specAudit.meta ? { specAudit: specAudit.meta } : {}),
      ...(driftAllowed ? { branchDrift: { ...drift, allowedByFlag: true } }
        : drift ? { branchDrift: { driftDetected: false, summary: drift.summary } }
        : {}) } };
}

const openStates = new Set(['ready', 'claimed', 'waiting', 'blocked']);
const closedStates = new Set(['completed', 'canceled', 'failed', 'done']);

// Both qualified Board versions reply "created" even on replay and return
// the current state. An exit code or the outcome alone cannot confirm intent.
function confirmKeyedCreate(plan, stdout) {
  let receipt;
  try { receipt = JSON.parse(stdout); } catch { fail('enqueue_receipt_unconfirmed'); }
  const [, , resource, action, channel, text] = plan.argv;
  const root = receipt?.task;
  const state = root?.task?.state;
  const labels = root?.labels;
  if (receipt?.outcome !== 'created' || receipt.error != null || receipt.status != null ||
      typeof root?.id !== 'string' || !/^[1-9]\d*$/.test(root.id) ||
      resource !== 'tasks' || action !== 'create' || root.channel !== channel || root.text !== text ||
      root.re !== null || root.replyTo !== null || root.deleted !== false || root.editedAt !== null ||
      (!openStates.has(state) && !closedStates.has(state)) || labels?.['board.task'] !== state ||
      Object.keys(labels).some(key => key !== 'board.task' && !Object.hasOwn(plan.labels, key)) ||
      Object.entries(plan.labels).some(([key, value]) => !Object.hasOwn(labels, key) || labels[key] !== String(value))) {
    fail('enqueue_receipt_unconfirmed');
  }
}

async function guardDuplicateTicket(plan, exec) {
  const cursors = new Set();
  let argv = plan.preflight.list;
  for (;;) {
    const page = JSON.parse(await exec(plan.tool, argv));
    const tasks = Array.isArray(page) ? page : page?.tasks;
    if (!Array.isArray(tasks)) fail('ticket_listing_invalid');
    for (const entry of tasks) {
      const root = entry?.message ?? entry;
      const state = root?.task?.state ?? root?.state;
      if ((!openStates.has(state) && !closedStates.has(state)) || (root.labels != null &&
          (typeof root.labels !== 'object' || Array.isArray(root.labels)))) fail('ticket_listing_invalid');
      if (root.channel !== undefined && root.channel !== plan.meta.channel) continue;
      if (root.labels?.ticket !== undefined && typeof root.labels.ticket !== 'string') fail('ticket_listing_invalid');
      if (openStates.has(state) && root.labels?.ticket === plan.labels.ticket) {
        fail(`duplicate_open_ticket:${plan.labels.ticket}`);
      }
    }
    if (!tasks.length || page.cursor == null) return;
    const cursor = String(page.cursor);
    if (!cursor || cursors.has(cursor)) fail('ticket_listing_cursor_invalid');
    cursors.add(cursor);
    argv = [...plan.preflight.list, '--after', cursor];
  }
}

export async function runEnqueue(argv, deps = {}) {
  const { values } = parseArgs({ args: argv, options: {
    'board-url': { type: 'string' }, channel: { type: 'string' },
    title: { type: 'string' }, text: { type: 'string' },
    'repo-id': { type: 'string' }, profile: { type: 'string' }, finish: { type: 'string' },
    'spec-digest': { type: 'string' }, brief: { type: 'string' },
    'policy-digest': { type: 'string' }, policy: { type: 'string' },
    'contract-digest': { type: 'string', multiple: true },
    'digest-version': { type: 'string' },
    label: { type: 'string', multiple: true }, ticket: { type: 'string' },
    supersedes: { type: 'string' }, 'allow-duplicate-ticket': { type: 'boolean' },
    'idempotency-key': { type: 'string' },
    worktree: { type: 'string' }, 'memory-dir': { type: 'string' },
    'ledger-path': { type: 'string' }, vb: { type: 'string' },
    'l1-profile': { type: 'string' },
    'field-mode': { type: 'string', multiple: true }, 'task-plan': { type: 'string', multiple: true },
    touch: { type: 'string', multiple: true }, 'drift-base': { type: 'string' },
    'allow-drift': { type: 'boolean' }, 'check-drift': { type: 'boolean' },
    'audit-spec': { type: 'boolean' }, 'spec-audit-verdict': { type: 'string', multiple: true },
    'dry-run': { type: 'boolean' }, json: { type: 'boolean' } } });
  // CLI-контракт оператора: --brief и --text вместе не принимаются. При
  // совместной передаче --brief молча терял бы всякий эффект (тело карточки
  // и дайджест — из --text), поэтому неоднозначная команда отклоняется
  // понятной ошибкой до сборки плана и до вызова vb. Программный контракт
  // buildEnqueuePlan (первичность text) этим не меняется.
  if (values.brief !== undefined && values.text !== undefined) {
    fail('brief_text_conflict: pass either --brief or --text, not both');
  }
  values['contract-digest'] = normalizeSingleContractDigest(values['contract-digest']);
  values['spec-audit-verdict'] = normalizeSingleSpecAuditVerdict(values['spec-audit-verdict']);
  for (const flag of ['field-mode', 'task-plan']) {
    if (values[flag]?.length > 1) fail(`${flag}_duplicate`);
    values[flag] = values[flag]?.[0];
  }
  const plan = await buildEnqueuePlan(values, deps);
  if (values['dry-run']) {
    return { dryRun: true, plan };
  }
  const exec = deps.exec ?? (async (cmd, args) =>
    (await execFileAsync(cmd, args, { timeout: 60_000 })).stdout);
  if (plan.preflight?.list) await guardDuplicateTicket(plan, exec);
  if (plan.preflight?.cancel) await exec(plan.tool, plan.preflight.cancel);
  const stdout = await exec(plan.tool, plan.argv);
  if (values['idempotency-key'] !== undefined) confirmKeyedCreate(plan, stdout);
  return { dryRun: false, plan, stdout };
}

// Текст результата постановки для stdout: в --dry-run — собранный план;
// после реального вызова vb — его вывод (в --json-режиме vb это JSON
// созданной карточки с идентификатором, который обязан дойти до
// оператора, а не подменяться планом).
export function enqueueOutput(result, { json = false } = {}) {
  if (result.dryRun) return `${JSON.stringify(result.plan ?? result, null, 2)}\n`;
  const stdout = result.stdout ?? '';
  if (json && stdout !== '' && !stdout.endsWith('\n')) return `${stdout}\n`;
  return stdout;
}

async function cli(argv) {
  try {
    const result = await runEnqueue(argv);
    const { values } = parseArgs({ args: argv, options: {
      json: { type: 'boolean' }, 'dry-run': { type: 'boolean' } }, strict: false });
    const out = enqueueOutput(result, { json: values.json });
    if (out !== '') process.stdout.write(out);
  } catch (error) {
    process.stderr.write(`factory-enqueue: ${error.message}\n`);
    process.exitCode = 2;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await cli(process.argv.slice(2));
}
