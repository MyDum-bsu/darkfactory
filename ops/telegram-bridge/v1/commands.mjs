const MAX_SNIPPET = 40;
const MAX_SHOWN_DROPPED = 5;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function cutUtf16(text, limit) {
  if (text.length <= limit) return text;
  let end = Math.max(0, limit);
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

function cleanText(value, limit = 120) {
  if (typeof value !== 'string') return null;
  const clean = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > 0 ? cutUtf16(clean, limit) : null;
}

export function messageSnippet(message) {
  const raw = typeof message === 'string'
    ? message
    : typeof message?.text === 'string' && message.text.trim().length > 0
      ? message.text
      : typeof message?.caption === 'string'
        ? message.caption
        : '';
  const clean = cleanText(raw, MAX_SNIPPET);
  return clean ?? '[attachment]';
}

export const startOf = messageSnippet;

export function formatNewContext({ running = false, dropped = [] } = {}) {
  const lines = ['New context. Old history is kept.'];
  if (running === true) lines.push('The request in progress was stopped.');
  const rows = Array.isArray(dropped) ? dropped : [];
  if (rows.length > 0) {
    const shown = rows.slice(0, MAX_SHOWN_DROPPED).map(row => `«${messageSnippet(row)}»`);
    const suffix = rows.length > MAX_SHOWN_DROPPED ? ', ... ' : '';
    lines.push(`Dropped without an answer (${rows.length}): ${shown.join(', ')}${suffix}. Send again what still matters.`);
  }
  return lines.join('\n');
}

export function newReply({ running = false, queued = [], dropped = null } = {}) {
  return formatNewContext({ running, dropped: Array.isArray(dropped) ? dropped : queued });
}

export function sanitizeErrorCode(value, fallback = 'execution_error') {
  const clean = String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/[-_]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, 80);
  return clean || fallback;
}

export function executionFailureHint({ errorCode = null, exitCode = null } = {}) {
  const code = sanitizeErrorCode(errorCode ?? '');
  if (code === 'worker_transport_unconfigured') return 'set TELEGRAM_WORKER_SSH_HOST to the worker ssh target and retry';
  if (code === 'worker_cwd_unconfigured') return 'configure an absolute role.folder for the worker project and retry';
  if (exitCode === 255) return 'check worker ssh connectivity and retry';
  if (code.includes('enoent')) return 'verify the agy installation and retry';
  return 'inspect bridge/service logs and retry';
}

export function formatExecutionFailure({ errorCode = null, exitCode = null } = {}) {
  const parts = [];
  const code = errorCode === null || errorCode === undefined || errorCode === ''
    ? (Number.isSafeInteger(exitCode) && exitCode !== 0 ? 'exit_nonzero' : null)
    : sanitizeErrorCode(errorCode);
  if (code) parts.push(`error_code=${code}`);
  if (Number.isSafeInteger(exitCode) && exitCode !== 0) parts.push(`exit_code ${exitCode}`);
  if (parts.length === 0) parts.push('error_code=execution_error');
  return `execution failed: ${parts.join(' ')} — ${executionFailureHint({ errorCode: code, exitCode })}`;
}

export function executionFailureMessage(input = {}) {
  return formatExecutionFailure(input);
}

export function normalizeUsage(usage) {
  if (!isRecord(usage)) return null;
  const normalized = {};
  for (const [key, value] of Object.entries(usage)) {
    if (/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key) && Number.isFinite(value)) normalized[key] = value;
  }
  return Object.keys(normalized).length > 0 ? normalized : null;
}

function modelText(candidate, catalog = []) {
  if (typeof candidate === 'string') return cleanText(candidate, 120);
  if (!isRecord(candidate)) return null;
  const provider = cleanText(candidate.provider, 60);
  const model = cleanText(candidate.model ?? candidate.modelId ?? candidate.model_id, 120);
  if (provider && model) return `${provider}/${model}`;
  if (model) return model;
  const id = cleanText(candidate.id, 120);
  if (!id) return provider;
  const entry = catalog.find(item => item?.id === id);
  if (entry) {
    const entryProvider = cleanText(entry.provider, 60);
    const entryModel = cleanText(entry.model ?? entry.modelId ?? entry.model_id, 120);
    if (entryProvider && entryModel) return `${entryProvider}/${entryModel}`;
    if (entryModel) return entryModel;
  }
  return id;
}

function normalized(value) {
  return typeof value === 'string' ? value.trim().replace(/^#/, '').toLowerCase() : '';
}

function activeTree(snapshot, role) {
  const trees = Array.isArray(snapshot?.activeTrees) ? snapshot.activeTrees : [];
  if (trees.length === 0) return null;
  const names = new Set([normalized(role?.id), ...(Array.isArray(role?.spaces) ? role.spaces.map(normalized) : [])].filter(Boolean));
  const matching = trees.find(tree => names.has(normalized(tree?.channel)) && isRecord(tree?.worker));
  return matching ?? null;
}

function registryModel(snapshot, role) {
  const models = snapshot?.models;
  if (!isRecord(models)) return null;
  const catalog = Array.isArray(models.models) ? models.models : [];
  const candidates = [];
  if (isRecord(models.roles)) {
    candidates.push(models.roles[role?.id], models.roles.lead, models.roles.worker);
  } else if (Array.isArray(models.roles)) {
    candidates.push(...models.roles.filter(item => item?.role === role?.id || item?.id === role?.id));
  }
  if (isRecord(models.triad)) candidates.push(models.triad.lead, models.triad.worker, models.triad.coder);
  for (const candidate of candidates) {
    const text = modelText(candidate, catalog);
    if (text) return text;
  }
  return null;
}

function statusContext(tree) {
  const pct = finiteNumber(tree?.worker?.contextPct);
  return pct !== null ? `${pct}%` : 'N/A';
}

function statusMemory(snapshot, machine) {
  const hosts = Array.isArray(snapshot?.fleetTelemetry?.hosts)
    ? snapshot.fleetTelemetry.hosts
    : Array.isArray(snapshot?.fleet?.hosts)
      ? snapshot.fleet.hosts
      : [];
  const aliases = [machine];
  if (machine === 'cloud-worker') aliases.push('cloud-bb-worker');
  if (machine === 'cloud-hub') aliases.push('cloud-bb-hub');
  for (const alias of aliases) {
    const host = hosts.find(candidate => candidate?.host === alias);
    const pct = finiteNumber(host?.memPct);
    if (host && pct !== null) return `${pct}%`;
  }
  return 'N/A';
}

function money(value, currency) {
  const number = finiteNumber(value);
  if (number === null) return null;
  return `${Number(number.toFixed(4))} ${currency}`;
}

function costLines(snapshot) {
  const totals = snapshot?.finops?.totals;
  if (!isRecord(totals) || snapshot?.finops?.ok === false) return { today: 'N/A', month: 'N/A' };
  const currency = cleanText(totals.currency, 12) ?? 'EUR';
  const today = money(totals.spentTodayCostEur, currency);
  const month = money(totals.spentMonthCostEur, currency);
  const projected = money(totals.projectedMonthCostEur, currency);
  return {
    today: today ?? 'N/A',
    month: month === null ? 'N/A' : projected === null ? month : `${month} (projected ${projected})`,
  };
}

export function formatStatusLines({ route = null, role = null, snapshot = null, sessionMeta = null, activeModel = null } = {}) {
  const tree = activeTree(snapshot, role);
  const treeModel = modelText(tree?.worker, Array.isArray(snapshot?.models?.models) ? snapshot.models.models : []);
  const model = treeModel ?? modelText(sessionMeta?.model) ?? modelText(role?.model) ?? (typeof activeModel === 'string' ? cleanText(activeModel, 120) : null) ?? registryModel(snapshot, role) ?? 'N/A';
  const costs = costLines(snapshot);
  const roleId = cleanText(role?.id, 80);
  return [
    `topic route: ${cleanText(route, 80) ?? 'N/A'}`,
    `role: ${roleId ?? 'N/A'}`,
    `active model: ${model}`,
    `context: ${statusContext(tree, sessionMeta)}`,
    `memory: ${statusMemory(snapshot, role?.machine)}`,
    `cost today: ${costs.today}`,
    `cost month: ${costs.month}`,
  ];
}
