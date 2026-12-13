// Wire contract shared by the Telegram and Herdr clients. Trust only the
// enrolled server-side policy and the current canonical question or release.
import { canonicalDigest as digest } from '../../board_pipeline/subject.mjs';
import { ASTRA_MODEL } from '../../board_pipeline/astra-responses.mjs';
import { isApprovedWorker } from '../../board_pipeline/run-adaptive.mjs';
import { scopeEntry, checkScopeFence } from '../../board_pipeline/scope-fence.mjs';
import { retiredModelViolation } from '../../board_pipeline/model-retirement.mjs';
import { DEFAULT_MS, decisionKinds, technicalDefault, workerSource, githubLink, publications } from './telegram-policy.mjs';

export { digest };
export const operations = new Map([
  ['/api/telegram/owner-answer-port', 'answers'],
  ['/api/telegram/intake', 'intake'],
  ['/api/telegram/cutover', 'cutover'],
]);
export const hash = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const sha = x => typeof x === 'string' && /^[a-f0-9]{40}$/.test(x);
export const token = x => typeof x === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9.:_-]{0,127}$/.test(x);
const projectId = x => typeof x === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(x);
const positive = x => Number.isSafeInteger(x) && x > 0;
const DAY = 86_400_000;
const records = x => x && typeof x === 'object' && !Array.isArray(x);
const exact = (x, fields) => records(x) && fields.length === Object.keys(x).length &&
  fields.every(k => Object.hasOwn(x, k));
const unique = a => new Set(a).size === a.length;
const options = (a, allowed) => Array.isArray(a) && a.length > 0 && unique(a) && a.every(x => allowed.includes(x));
const price = x => Number.isSafeInteger(x) && x >= 0 && x <= 500;
const escaped = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('*', '&#42;').length;
function plain(s, n) {
  return typeof s === 'string' && s.length > 0 && s.length <= n && s === s.trim() &&
    !/[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|\s{2}|<\/?[a-z]|\x60|\*|(?:token|secret|password|api[_-]?key|chat_id|user_id)\s*[:=]|\/home\/|\/Users\/|\+\d{10,15}|@[\w]{5,}|https?:|www\.|[\w.+-]+@[\w.-]+|\[скрыто\]|(?:bearer |\bsk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)|\b\d{6,}:[\w-]{20,}/iu.test(s);
}

// This veto can only reduce authority. No free text becomes a command, a
// credential, a model, a path allowlist, a release action or a budget.
export function redStop(text) {
  if (typeof text !== 'string' || /[\p{C}\p{Zl}\p{Zp}]/u.test(text)) return true;

  const comparison = text.normalize('NFKD').toLowerCase().replace(/[\p{M}\p{Default_Ignorable_Code_Point}]/gu, '').normalize('NFC');
  if ((comparison.match(/[\p{L}\p{N}]+/gu) ?? []).some(w => /\p{Script=Latin}/u.test(w) &&
      /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(w))) return true;
  if (/[@$€£₽]|(?:^|\s)--?[\w-]|[|;&\x60\\]|(?:^|\s)(?:~?\/|\.\.?\/)|\w+:\/\//u.test(comparison)) return true;
  const compact = comparison.replace(/(?<=\p{L})[\p{P}\p{S}]+(?=\p{L})/gu, '')
    .replace(/(?<!\p{L})(?:\p{L}\s+){2,}\p{L}(?!\p{L})/gu, s => s.replace(/\s+/g, ''));
  const english = /(?<!\p{L})(?:(?:git|auto|re)?(?:push|merg|delet|deploy|releas|publish|rebas|reset)|eras|destroy|destruct|remove\s+(?:all|everything|the\s+database)|purg|wip[ei]|drop|truncat|forc|chmod|sudo|privacy|security|secret|credential|password|access|production|scop[ei]|sign(?:ature|ing|ed|s)?(?!\p{L})|spen[dt]|pay(?:ment|ing|s)?\b|paid\b|purchas|buy\b|bill(?:ing|ed)|budget|red.?stop|(?:rm|rmdir|prod|pii|usd|curl|wget|bash|sh|eval)\b)/u;
  const russian = /пуш|мер[дж]|слияни|слить|слеи|удал|стереть|стира|очист|снес[тим]|уничтож|обнул|в паблик|на боевои|продак|(?<!\p{L})прод(?:[аеуы]|ом|ов\p{L}*)?(?!\p{L})|выкат|депло|залеи|зали[влт]|форс|ресет|реб[еэ]и[зс]|публик(?:ац|ов|у)|релиз|выпус(?:к|ти)|доступ|персональн|приват|безопасн|расшир.*границ|секрет|парол|платн|оплат|заплат|купи(?:ть|те|(?!\p{L}))|потрат|бюджет|доллар|рубл(?:еи|я|ь|и)|евро/u;
  const map = { а: 'a', в: 'b', е: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', у: 'y',
    х: 'x', і: 'i', ј: 'j', ѕ: 's', һ: 'h', ӏ: 'l', ԁ: 'd', υ: 'u', ρ: 'p', ο: 'o', 0: 'o', 1: 'i', 3: 'e', 5: 's' };
  const money = /(?:\d\s*(?:usd|eur|rub|руб)(?!\p{L})|[\p{Sc}])/u;
  return [comparison, compact].some(form => english.test(form) || money.test(form) ||
    english.test(form.replace(/[\p{L}\p{N}]/gu, c => map[c] ?? c)) ||
    russian.test(form.replace(/(?<!\p{L})без доплат(?!\p{L})/gu, '')));
}

// Reject out-of-fence path references here. Natural-language requests can
// never widen the exact path list passed to the controller.
function withinScope(text, allowedPaths) {
  const words = text.normalize('NFKC').split(/[\s,()\[\]{}<>"':]+/u);
  if (words.some(s => /%[a-f0-9]{2}|[~*]|(^|\/)\.\.?($|\/)/i.test(s))) return false;
  const paths = words.map(s => s.replace(/[.!?]$/, ''))
    .filter(s => s.includes('/') || /\.(?:[\p{L}][\p{L}\p{N}_-]*)$/u.test(s) || /^(Dockerfile|Makefile|CODEOWNERS)$/.test(s));
  return checkScopeFence({ changedPaths: paths, allowedPaths }).ok;
}

export function envelope(r, op, key) {
  return exact(r, ['schema', 'idempotencyKey', 'payloadDigest', 'actor', 'operation', 'requestedAt', 'payload']) &&
    r.schema === 'darkfactory.ops.request.v1' && op === r.operation && ['owner', 'owner_twin'].includes(r.actor) &&
    positive(r.requestedAt) && records(r.payload) && hash(key) && r.idempotencyKey === key && hash(r.payloadDigest) &&
    digest({ operation: op, actor: r.actor, payload: r.payload }) === r.payloadDigest;
}

export const decisionKey = (project, questionId) => 'decision:' + digest([project, questionId]);
const matchesKey = (r, key) => digest({ key, payloadDigest: r.payloadDigest }) === r.idempotencyKey;
const checkpoint = c => exact(c, ['sha', 'turn_seq']) && sha(c.sha) && positive(c.turn_seq);

function operational(row, policy, now) {
  if (!exact(row, ['itemId', 'project', 'version', 'digest', 'status', 'question']) || !token(row.itemId) ||
      !positive(row.version) || !policy || row.status !== 'open') return false;
  const q = row.question;
  if (!exact(q, ['schema', 'kind', 'question_id', 'task_id', 'attempt_id', 'epoch', 'respondent', 'created_at',
    'expires_at', 'checkpoint', 'prompt', 'evidence', 'options', 'recommend', 'policy']) ||
      q.schema !== 'darkfactory.operational.v1' || row.digest !== digest(q) ||
      !decisionKinds.includes(q.kind) ||
      ![q.question_id, q.task_id, q.attempt_id].every(token) || !positive(q.epoch) || q.respondent !== 'owner' ||
      !positive(q.created_at) || q.created_at > now + 5000 || !positive(q.expires_at) ||
      q.expires_at <= q.created_at || q.expires_at - q.created_at > DAY || !checkpoint(q.checkpoint) ||
      !plain(q.prompt, 175) || escaped(q.prompt) > 430 || !plain(q.evidence, 160)) return false;
  const p = q.policy;
  return exact(p, ['reversible', 'max_cost_cents', 'side_effects', 'phase', 'delegation', 'policy_digest', 'basis']) &&
    p.reversible === true && price(p.max_cost_cents) && Array.isArray(p.side_effects) && p.side_effects.length === 0 &&
    p.phase === 'pre_admission' && ['manual', 'D-108'].includes(p.delegation) && p.policy_digest === policy.policyDigest &&
    plain(p.basis, 130) && Array.isArray(q.options) && q.options.length >= 2 && q.options.length <= 4 &&
    q.options.every(o => exact(o, ['id', 'label', 'tradeoff']) && token(o.id) && plain(o.label, 38) &&
      plain(o.tradeoff, 86) && escaped(o.label + o.tradeoff) <= 390) &&
    unique(q.options.map(o => o.id)) && unique(q.options.map(o => o.label)) && q.options.some(o => o.id === q.recommend) &&
    !redStop([q.prompt, q.evidence, p.basis, ...q.options.flatMap(o => [o.id, o.label, o.tradeoff])].join(' '));
}

export const subject = r => r.taskId !== undefined ? { project: r.project, taskId: r.taskId }
  : { project: r.project, runId: r.runId, invocationId: r.invocationId };

function release(r, now) {
  if (!records(r) || (r.source !== 'board' && !workerSource(r.source))) return false;
  const fields = ['source', 'project', 'status', 'completedAt', 'title', 'sha', 'verified', 'metrics', 'tests', 'plan', 'planDigest'];
  for (const field of ['summary', 'takeaway', 'publication', 'githubUrl']) {
    if (Object.hasOwn(r, field)) fields.push(field);
  }
  if ((r.summary !== undefined && !plain(r.summary, 160)) ||
      (r.takeaway !== undefined && !plain(r.takeaway, 120)) ||
      (r.publication !== undefined && (typeof r.publication !== 'string' || !Object.hasOwn(publications, r.publication))) ||
      (r.githubUrl !== undefined && !githubLink(r.githubUrl, r.sha))) return false;
  if (workerSource(r.source)) {
    fields.push('runId', 'invocationId', 'registeredInvocationId', 'exitCode', 'turnCompleted',
      'artifactsVerified', 'terminalFailure', 'artifactDigest');
    if (!token(r.runId) || !token(r.invocationId) || r.invocationId !== r.registeredInvocationId ||
        r.exitCode !== 0 || r.turnCompleted !== true || r.artifactsVerified !== true ||
        r.terminalFailure !== false || !hash(r.artifactDigest)) return false;
  }
  if (r.source === 'board' || r.taskId !== undefined) {
    fields.push('taskId');
    if (!token(r.taskId)) return false;
  }
  return exact(r, fields) && r.status === 'completed' && positive(r.completedAt) && r.completedAt <= now + 5000 &&
    plain(r.title, 136) && sha(r.sha) && r.verified === true && Array.isArray(r.metrics) && r.metrics.length <= 4 &&
    r.metrics.every(m => exact(m, ['name', 'before', 'after']) && plain(m.name, 24) &&
      [m.before, m.after].every(x => Number.isFinite(x) || plain(x, 28))) &&
    Array.isArray(r.tests) && r.tests.length > 0 && r.tests.length <= 8 && r.tests.every(t => plain(t, 120)) &&
    exact(r.plan, ['target', 'change', 'smoke', 'rollback']) && token(r.plan.target) &&
    Object.values(r.plan).every(s => plain(s, 128) && escaped(s) <= 240) &&
    r.planDigest === digest({ ...subject(r), sha: r.sha, plan: r.plan });
}

function allowedModel({ model, routes }) {
  if (typeof model !== 'string' || retiredModelViolation(model)) return false;
  if (model === ASTRA_MODEL) return true;
  const separator = model.indexOf('/');
  if (routes.includes('herdr') || separator <= 0) return false;
  return isApprovedWorker({ provider: model.slice(0, separator), model: model.slice(separator + 1) });
}

function project(p) {
  if (!exact(p, ['project', 'policyDigest', 'intake', 'targets']) || !projectId(p.project) ||
      !hash(p.policyDigest) || !Array.isArray(p.targets) || !unique(p.targets) || !p.targets.every(token)) return false;
  const i = p.intake;
  if (i === null) return true;
  return exact(i, ['routes', 'tiers', 'create', 'maxCostCents', 'model', 'allowedPaths', 'writerAvailable']) &&
    typeof i.create === 'boolean' && typeof i.writerAvailable === 'boolean' &&
    options(i.routes, i.create ? ['board', 'backlog'] : ['board', 'backlog', 'herdr']) &&
    options(i.tiers, ['standard', 'heavy']) && allowedModel(i) && price(i.maxCostCents) &&
    Array.isArray(i.allowedPaths) && i.allowedPaths.length > 0 && unique(i.allowedPaths) &&
    i.allowedPaths.every(path => scopeEntry(path) === path && !path.includes(','));
}

// This document may only be published by the local policy owner. Nothing
// from the legacy needsYou feed, Board message bodies or HTTP is enrolled.
export function validAuthority(doc, now) {
  const fields = ['version', 'revision', 'capabilities', 'projects', 'questions', 'releases', 'incidents', 'incidentsComplete'];
  if (!exact(doc, fields) || doc.version !== 2 || !positive(doc.revision) ||
      !exact(doc.capabilities, ['answers', 'defaults', 'intake', 'cutover']) ||
      !Object.values(doc.capabilities).every(x => typeof x === 'boolean') ||
      (doc.capabilities.defaults && !doc.capabilities.answers) ||
      !Array.isArray(doc.projects) || !doc.projects.length || !doc.projects.every(project) ||
      !unique(doc.projects.map(p => p.project))) return false;
  const find = row => doc.projects.find(p => p.project === row?.project);
  return Array.isArray(doc.questions) && doc.questions.every(row => operational(row, find(row), now)) &&
    unique(doc.questions.map(r => decisionKey(r.project, r.question.question_id))) &&
    unique(doc.questions.map(r => r.itemId)) && Array.isArray(doc.releases) &&
    doc.releases.every(r => find(r) && release(r, now)) && unique(doc.releases.map(r => digest(subject(r)))) &&
    typeof doc.incidentsComplete === 'boolean' && Array.isArray(doc.incidents) &&
    doc.incidents.every(i => exact(i, ['project', 'id', 'status', 'severity', 'title', 'next', 'proof']) &&
      find(i) && token(i.id) && ['open', 'resolved'].includes(i.status) && ['warn', 'bad'].includes(i.severity) &&
      plain(i.title, 140) && plain(i.next, 160) && plain(i.proof, 250)) &&
    unique(doc.incidents.map(i => digest([i.project, i.id])));
}

const conflict = { status: 'conflict' };
const rejected = { status: 'rejected' };
function answer(doc, request, now, client) {
  const p = request.payload;
  if (!token(p.questionId)) return rejected;
  const key = decisionKey(p.project, p.questionId);
  const row = doc.questions.find(i => i.project === p.project && i.question.question_id === p.questionId);
  if (!row) return conflict;
  const q = row.question;
  const twin = request.actor === 'owner_twin';
  if (!matchesKey(request, key) || !exact(p, ['itemId', 'project', 'expectedVersion', 'expectedDigest', 'questionId',
    'taskId', 'attemptId', 'epoch', 'respondent', 'expiresAt', 'checkpoint', 'choice', ...(twin ? ['defaultAudit'] : [])]) ||
      !checkpoint(p.checkpoint) || !q.options.some(o => o.id === p.choice)) return rejected;
  if (row.itemId !== p.itemId || row.version !== p.expectedVersion || row.digest !== p.expectedDigest ||
      q.task_id !== p.taskId || q.attempt_id !== p.attemptId || q.epoch !== p.epoch || q.respondent !== p.respondent ||
      q.expires_at !== p.expiresAt || digest(q.checkpoint) !== digest(p.checkpoint) || q.expires_at <= now ||
      q.created_at > now || request.requestedAt < q.created_at || request.requestedAt >= q.expires_at) return conflict;
  if (twin) {
    const a = p.defaultAudit;
    if (client !== 'telegram' || !doc.capabilities.defaults || q.policy.delegation !== 'D-108' ||
        p.choice !== q.recommend || a?.basis !== q.policy.basis) return rejected;
    if (technicalDefault(q)) {
      if (!exact(a, ['policy', 'basis']) || a.policy !== 'D-115') return rejected;
    } else if (!exact(a, ['deliveredAt', 'dueAt', 'basis', 'policy']) ||
        a.policy !== 'D-108' || !positive(a.deliveredAt) ||
        a.deliveredAt < q.created_at || a.dueAt !== a.deliveredAt + DEFAULT_MS || a.dueAt >= q.expires_at ||
        a.dueAt > request.requestedAt || a.dueAt > now) return rejected;
  }
  return { status: 'applied', domain: key };
}

export function authorize(doc, r, now, client) {
  const p = r.payload;
  if (!doc?.capabilities[r.operation] || !projectId(p.project) || r.requestedAt > now + 5000 ||
      now - r.requestedAt > 45_000) return rejected;
  const policy = doc.projects.find(i => i.project === p.project);
  if (!policy) return rejected;
  if (r.operation === 'answers') return answer(doc, r, now, client);
  if (r.actor !== 'owner' || client !== 'telegram') return rejected;
  if (r.operation === 'intake') {
    if (!exact(p, ['type', 'project', 'create', 'scope', 'priority', 'tier', 'route', 'expiresAt', 'proposal']) ||
        p.type !== 'DATA_ONLY' || !hash(p.proposal) || !positive(p.expiresAt) || p.expiresAt <= now ||
        p.expiresAt - r.requestedAt > DAY || !['P0', 'P1', 'P2', 'P3'].includes(p.priority) ||
        !plain(p.scope, 720) || escaped(p.scope) > 1100 || /^[#+/~]/.test(p.scope) || redStop(p.scope)) return rejected;
    const i = policy.intake;
    if (!i || i.create !== p.create || !i.routes.includes(p.route) || !i.tiers.includes(p.tier) ||
        !withinScope(p.scope, i.allowedPaths)) return rejected;
    if (p.route !== 'backlog' && !i.writerAvailable) return conflict;
    return { status: 'pending', domain: 'intake:' + p.proposal, writer: p.route !== 'backlog' };
  }
  if (p.taskId === undefined ? !token(p.runId) || !token(p.invocationId) : !token(p.taskId)) return rejected;
  const target = subject(p);
  if (r.operation !== 'cutover' || !exact(p, ['action', ...Object.keys(target), 'sha', 'target', 'planDigest']) ||
      p.action !== 'request_cutover' || !sha(p.sha) || !hash(p.planDigest) || !policy.targets.includes(p.target) ||
      !matchesKey(r, 'shipped:' + digest(target))) return rejected;
  const rel = doc.releases.find(row => digest(subject(row)) === digest(target));
  if (!rel || rel.sha !== p.sha || rel.plan.target !== p.target || rel.planDigest !== p.planDigest ||
      rel.completedAt > now || rel.completedAt > r.requestedAt) return conflict;
  return { status: 'awaiting_signature', domain: 'cutover:' + digest([target, p.sha, p.target]) };
}
