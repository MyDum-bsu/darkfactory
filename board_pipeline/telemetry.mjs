// VS-3 Telemetry: учёт wall-clock времени по фазам, числа раундов и фактических
// моделей/токенов в конце цикла фабрики. Телеметрия — наблюдатель попытки:
// принцип fail-open — любой её сбой или отсутствие usage у провайдера
// превращаются в null/заметку в приватном журнале и никогда не ломают приёмку
// и эффекты контроллера. Никаких секретов и сырых логов в сводке.

import { constants } from 'node:fs';
import { open, lstat, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { addAccounting, addSample, hasUsageCounts, PREPARED_KINDS, sumTokens, summarizeAccounting, token, usageCoverage } from './usage-accounting.mjs';

export const TELEMETRY_SCHEMA = 1;

// Ротация приватного JSONL-журнала по размеру: демоны 24/7 пишут попытки
// безгранично, поэтому перед дописью активный файл проверяется на лимит и
// сдвигается в цепочку telemetry.jsonl.1 … telemetry.jsonl.<maxRotations>;
// самая старая ротация удаляется. Значения опускаются до быстрых в unit-тестах.
export const TELEMETRY_MAX_BYTES = 10 * 1024 * 1024;
export const TELEMETRY_MAX_ROTATIONS = 3;

// Сдвиг цепочки ротаций перед дописью: активный файл, которому следующая
// строка превысит maxBytes, уходит в .1, прежние ротации сдвигаются, самая
// старая удаляется. Все операции best-effort вызывающей fail-open обвязки:
// отсутствующие звенья цепочки пропускаются, а любой сбой ротации/записи —
// заметка приватного журнала, не ошибка приёмки.
async function rotateTelemetryFile(path, lineBytes, maxBytes, maxRotations) {
  const stats = await lstat(path).catch(() => null);
  if (!stats || !stats.isFile()) return;
  if (stats.size + lineBytes <= maxBytes) return;
  await rm(`${path}.${maxRotations}`, { force: true });
  for (let index = maxRotations - 1; index >= 1; index -= 1) {
    await rename(`${path}.${index}`, `${path}.${index + 1}`).catch(error => {
      if (error?.code !== 'ENOENT') throw error;
    });
  }
  await rename(path, `${path}.1`);
}

async function appendRecord(path, row, maxBytes = TELEMETRY_MAX_BYTES, rotations = TELEMETRY_MAX_ROTATIONS) {
  const text = JSON.stringify(row) + '\n';
  await rotateTelemetryFile(path, Buffer.byteLength(text), maxBytes, rotations);
  const file = await open(path, constants.O_APPEND | constants.O_WRONLY | constants.O_CREAT |
    constants.O_NONBLOCK | constants.O_NOFOLLOW, 0o600);
  try {
    const st = await file.stat();
    if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid()) throw new Error('private_journal_required');
    if (st.mode & 0o077) await file.chmod(0o600);
    await file.appendFile(text);
  } finally { await file.close(); }
}

// Managed intake occurs before a Board task ID exists. Charge one sample to
// the batch, including a failed launch, never once per child or as a worker.
export async function recordManagedIntake({ journal, spec, startedAt, bytes, usage, completed }) {
  const groups = new Map();
  const ended = Date.now();
  addSample(groups, 'lead', spec, 'pi_stream', usage, Math.max(0, ended - startedAt));
  await appendRecord(join(journal, 'intake.jsonl'), { kind: 'intake_summary', schema: TELEMETRY_SCHEMA,
    started_at: new Date(startedAt).toISOString(), ended_at: new Date(ended).toISOString(),
    completed, prepared: { lead: { count: 1, bytes } }, usage_by_source: [...groups.values()] });
}

// Канонические фазы попытки: spawn воркера, окно работы воркера (между
// подтверждённым spawn/feedback и следующей приёмкой), детерминированные
// гейты (L1 local, tamper, L3 visual), L2 critic, арбитр и total. Замер других
// фаз (например worker_feedback) попадает в журнал, но не в компактную сводку.
export const TELEMETRY_PHASES = ['spawn', 'worker', 'l1_local', 'l1_proof', 'tamper', 'l3_visual', 'l2_critic', 'arbiter', 'total'];
const ROLES = ['worker', 'critic', 'arbiter'];
const NOTE_LIMIT = 16;
// Лимит компактной квитанции Board.complete — строка телеметрии влезает
// только вместе с квитанцией; не влезла — квитанция уходит без неё.
const EMBED_LIMIT = 1000;

const pick = (raw, keys) => {
  for (const key of keys) {
    const value = token(raw?.[key]);
    if (value !== null) return value;
  }
  return null;
};

// Нормализация usage провайдера в { input, output, cached }: agy/anthropic
// (input_tokens, cache_read_input_tokens), openai (prompt_tokens,
// completion_tokens, cached_tokens, вложенный prompt_tokens_details) и
// camelCase/pi-варианты (input, output, cacheRead).
export function normalizeUsage(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const input = pick(raw, ['input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens', 'input']);
  const output = pick(raw, ['output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens', 'output']);
  const cached = pick(raw, ['cache_read_input_tokens', 'cacheReadInputTokens', 'cached_tokens',
    'cachedTokens', 'cache_read_tokens', 'cached_input_tokens', 'cachedInputTokens', 'cached', 'cacheRead']) ??
    pick(raw?.prompt_tokens_details, ['cached_tokens']);
  const usage = { input, output, cached,
    ...(token(raw.cacheWrite) !== null ? { cacheWrite: raw.cacheWrite } : {}),
    cacheHitPct: token(raw.cacheHitPct), sidekickSharePct: token(raw.sidekickSharePct),
    peakRamMiB: token(raw.peakRamMiB), ciMinutes: token(raw.ciMinutes), quotaDeltaPct: token(raw.quotaDeltaPct) };
  return Object.values(usage).some(value => value !== null) ? usage : null;
}

function mergeGauge(prev, usage, key, weight) {
  const a = prev?.[key], b = usage[key];
  if (a == null || b == null || a === b) return b ?? a;
  const x = weight(prev), y = weight(usage);
  return x > 0 && y > 0 ? a * (x / (x + y)) + b * (y / (x + y)) : null;
}

function mergeTokens(prev, usage) {
  const merged = { input: sumTokens(prev?.input, usage.input),
    output: sumTokens(prev?.output, usage.output), cached: sumTokens(prev?.cached, usage.cached) };
  // Keep legacy token-only receipts compact. Minutes and quota deltas accrue;
  // percentages with different values need denominators, not a simple mean.
  for (const [key, value] of Object.entries({
    cacheWrite: sumTokens(prev?.cacheWrite, usage.cacheWrite),
    ciMinutes: sumTokens(prev?.ciMinutes, usage.ciMinutes),
    quotaDeltaPct: sumTokens(prev?.quotaDeltaPct, usage.quotaDeltaPct),
    peakRamMiB: usage.peakRamMiB === null ? prev?.peakRamMiB : Math.max(prev?.peakRamMiB ?? 0, usage.peakRamMiB),
    cacheHitPct: mergeGauge(prev, usage, 'cacheHitPct', u => u.input),
    sidekickSharePct: mergeGauge(prev, usage, 'sidekickSharePct', u => sumTokens(u.input, u.output)),
  })) if (value != null) merged[key] = value;
  return merged;
}

// Суммарный usage нескольких ходов/раундов (pi-транскрипт, повторные вызовы);
// ни одного числового значения — null.
export function sumUsages(raws, { perTurn = false } = {}) {
  if (!Array.isArray(raws)) return null;
  let totals = null, incomplete = false;
  for (const raw of raws) {
    const usage = normalizeUsage(raw);
    if (perTurn && (!usage || usage.input === null || usage.output === null || usage.cached === null)) incomplete = true;
    if (!usage) continue;
    totals = mergeTokens(totals ?? { input: null, output: null, cached: null }, usage);
  }
  // A reported total can have all three numbers and still omit a model call.
  if (totals && incomplete) totals.incomplete = true;
  return totals;
}

// Стоимость в USD: принимаются только конечные неотрицательные числа;
// отсутствие данных от провайдера — строго null, никогда не выдуманный 0.
export function normalizeCost(raw) {
  if (typeof raw === 'number') return token(raw);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const direct = pick(raw, ['cost_usd', 'costUsd', 'total_cost_usd', 'totalCostUsd', 'cost']);
  if (direct !== null) return direct;
  if (raw.usage !== null && typeof raw.usage === 'object' && !Array.isArray(raw.usage)) {
    return pick(raw.usage, ['cost_usd', 'costUsd', 'total_cost_usd', 'totalCostUsd', 'cost']);
  }
  return null;
}

// Суммирование стоимости: null остаётся null, пока не появится хотя бы одно число.
export function sumCosts(values) {
  if (!Array.isArray(values)) return null;
  let total = null;
  for (const raw of values) {
    const cost = normalizeCost(raw);
    if (cost === null) continue;
    total = (total ?? 0) + cost;
  }
  return total;
}

// Медиана конечных числовых значений; пустой набор — null.
export function computeMedian(values) {
  if (!Array.isArray(values)) return null;
  const sorted = values.filter(v => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}


// API-equivalent catalog prices in USD per million tokens. Cached input is
// priced separately so estimates apply the provider cache discount instead of
// treating cached tokens as free or full-price input.
export const MODEL_PRICING_USD_PER_MTOK = Object.freeze({
  'swe-2-1': Object.freeze({ input: 3, output: 15, cached_input: 0.3 }),
  'swe-2-high': Object.freeze({ input: 6, output: 30, cached_input: 0.6 }),
  'gemini-4-neon': Object.freeze({ input: 2, output: 12, cached_input: 0.2 }),
  'gemini-2.5-pro': Object.freeze({ input: 1.25, output: 10, cached_input: 0.125 }),
  'gemini-2.5-flash': Object.freeze({ input: 0.3, output: 2.5, cached_input: 0.03 }),
  'deepseek-v4.1-flash': Object.freeze({ input: 0.28, output: 0.42, cached_input: 0.028 }),
  'claude-opus': Object.freeze({ input: 15, output: 75, cached_input: 1.5 }),
  'claude-sonnet': Object.freeze({ input: 3, output: 15, cached_input: 0.3 }),
  'gpt-6.2-sol': Object.freeze({ input: 2, output: 8, cached_input: 0.2 }),
  'gpt-5': Object.freeze({ input: 1.25, output: 10, cached_input: 0.125 }),
  'glm-5.3': Object.freeze({ input: 0.6, output: 2.2, cached_input: 0.06 }),
  'glm-5.3-flash': Object.freeze({ input: 0.2, output: 0.8, cached_input: 0.02 }),
});

const PRICE_RULES = Object.freeze([
  [/^swe-2-1(?:-|$)/, 'swe-2-1'],
  [/^swe-2-high(?:-|$)/, 'swe-2-high'],
  [/^gemini-4-neon(?:-|$)/, 'gemini-4-neon'],
  [/^gemini-2\.5-flash(?:-|$)/, 'gemini-2.5-flash'],
  [/^gemini-2\.5-(?:pro|flash-lite)?/, 'gemini-2.5-pro'],
  [/^deepseek-v4\.1-flash(?:-|$)/, 'deepseek-v4.1-flash'],
  [/^claude-opus(?:-|$)/, 'claude-opus'],
  [/^claude-sonnet(?:-|$)/, 'claude-sonnet'],
  [/^gpt-6\.2-sol(?:-|$)/, 'gpt-6.2-sol'],
  [/^gpt-5(?:[.-]|$)/, 'gpt-5'],
  [/^glm-5\.3-flash(?:-|$)/, 'glm-5.3-flash'],
  [/^glm-5\.3(?:-|$)/, 'glm-5.3'],
]);

function canonicalPricingModel(spec) {
  const raw = typeof spec === 'string' ? spec : spec?.model;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return raw.trim().toLowerCase().split('/').at(-1);
}

export function lookupModelPricing(spec) {
  const model = canonicalPricingModel(spec);
  if (model === null) return null;
  if (MODEL_PRICING_USD_PER_MTOK[model]) return MODEL_PRICING_USD_PER_MTOK[model];
  const rule = PRICE_RULES.find(([pattern]) => pattern.test(model));
  return rule ? MODEL_PRICING_USD_PER_MTOK[rule[1]] : null;
}

const VALID_BILLING_MODES = new Set(['subscription', 'metered_api']);
const SUBSCRIPTION_PROVIDERS = new Set([
  'acp-devin', 'agy', 'acp-antigravity-acp', 'zcode', 'acp-zcode-start', 'opencode-go',
  'codex', 'codex-pro', 'acp-codex-pro',
]);

function explicitBillingMode(billingModes, role, spec) {
  if (billingModes === null || typeof billingModes !== 'object' || Array.isArray(billingModes)) return null;
  const keys = [role, `${spec?.provider ?? ''}/${spec?.model ?? ''}`, spec?.provider, spec?.model, 'default'];
  for (const key of keys) {
    const value = typeof key === 'string' && key ? billingModes[key] : undefined;
    if (VALID_BILLING_MODES.has(value)) return value;
  }
  return null;
}

function inferredBillingMode(role, spec, billingModes) {
  const explicit = explicitBillingMode(billingModes, role, spec);
  if (explicit !== null) return explicit;
  const provider = typeof spec?.provider === 'string' ? spec.provider.toLowerCase() : '';
  const rawModel = typeof spec?.model === 'string' ? spec.model.toLowerCase() : '';
  const nestedProvider = provider === 'pi' && rawModel.includes('/') ? rawModel.split('/')[0] : '';
  const model = canonicalPricingModel(spec) ?? '';
  if (SUBSCRIPTION_PROVIDERS.has(provider) || SUBSCRIPTION_PROVIDERS.has(nestedProvider) ||
      (provider === 'openai' || nestedProvider === 'openai') && model.startsWith('gpt-6.2-sol') ||
      model.startsWith('gemini-4-')) {
    return 'subscription';
  }
  return 'metered_api';
}

function estimatedRoleCost(spec, usage) {
  const pricing = lookupModelPricing(spec);
  if (!pricing || !hasUsageCounts(usage)) return null;
  const input = Number.isFinite(usage.input) ? usage.input : 0;
  const output = Number.isFinite(usage.output) ? usage.output : 0;
  const cached = Number.isFinite(usage.cached) ? Math.min(usage.cached, input) : 0;
  return ((input - cached) * pricing.input + cached * pricing.cached_input +
    output * pricing.output) / 1_000_000;
}

// Dual accounting: API-equivalent values every measured token at catalog API
// prices (including subscription seats), while pocket USD is the actual billed
// exposure. Flat subscriptions cost zero pocket money; metered usage uses the
// provider bill when present and otherwise its priced token estimate.
export function estimateDualCost({ models = {}, tokens = {}, costUsd = null, billingModes = null } = {}) {
  const billed = Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : null;
  const roles = [...new Set([...Object.keys(models ?? {}), ...Object.keys(tokens ?? {})])];
  const active = roles.filter(role => hasUsageCounts(tokens?.[role]));
  const evidenceRoles = active.length ? active : roles.filter(role => models?.[role] !== null && typeof models?.[role] === 'object');
  if (!active.length && billed === null) return null;
  const estimates = new Map();
  let unknownUsage = false;
  for (const role of active) {
    const estimate = estimatedRoleCost(models?.[role], tokens?.[role]);
    if (estimate === null) unknownUsage = true;
    else estimates.set(role, estimate);
  }
  const modes = new Set(evidenceRoles.map(role => inferredBillingMode(role, models?.[role], billingModes)));
  const billingMode = modes.size > 1 ? 'mixed' : modes.has('subscription') ? 'subscription' : 'metered_api';
  const sumFor = predicate => {
    let total = 0;
    let seen = false;
    for (const [role, value] of estimates.entries()) {
      if (!predicate(role)) continue;
      total += value;
      seen = true;
    }
    return seen ? total : null;
  };
  const subscriptionEstimate = sumFor(role => inferredBillingMode(role, models?.[role], billingModes) === 'subscription');
  const meteredEstimate = sumFor(role => inferredBillingMode(role, models?.[role], billingModes) === 'metered_api');
  const totalEstimate = sumFor(() => true);
  let apiEquivalent = null;
  if (!unknownUsage && totalEstimate !== null) apiEquivalent = totalEstimate;
  else if (billed !== null && ![...active].some(role =>
      inferredBillingMode(role, models?.[role], billingModes) === 'subscription' && !estimates.has(role))) {
    apiEquivalent = (subscriptionEstimate ?? 0) + billed;
  } else if (billed !== null && totalEstimate === null) {
    apiEquivalent = billed;
  }
  let pocket = null;
  if (modes.size > 0 && !modes.has('metered_api')) pocket = 0;
  else if (billed !== null) pocket = billed;
  else pocket = meteredEstimate;
  return { api_equivalent_usd: apiEquivalent, pocket_usd: pocket, billing_mode: billingMode };
}

// Разбор JSONL-строк журнала телеметрии с подсчётом битых строк.
export function parseTelemetryLines(lines) {
  const entries = [];
  let corrupt = 0;
  if (!Array.isArray(lines)) return { entries, corrupt };
  for (const line of lines) {
    if (typeof line !== 'string' || !line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { corrupt += 1; continue; }
    if (entry?.kind !== 'attempt_summary' || entry?.schema !== TELEMETRY_SCHEMA) continue;
    entries.push(entry);
  }
  return { entries, corrupt };
}

// usage из снимков bb/pi: защита от неизвестных форм — ищем usage в известных
// местах снимка потока/треда; нет — провайдер не отдал, остаётся null.
export function threadUsage(snapshot) {
  if (snapshot === null || typeof snapshot !== 'object') return null;
  return normalizeUsage(snapshot.usage) ?? normalizeUsage(snapshot.thread?.usage) ??
    normalizeUsage(snapshot.event?.usage) ?? normalizeUsage(snapshot.context?.usage) ??
    normalizeUsage(snapshot.data?.usage);
}


function usageCounts(raw) {
  const normalized = normalizeUsage(raw);
  if (!normalized) return null;
  const usage = { input: normalized.input, output: normalized.output, cached: normalized.cached };
  return Number.isFinite(usage.input) || Number.isFinite(usage.output) || Number.isFinite(usage.cached)
    ? usage : null;
}

const workerUsageUnavailable = () => ({ unavailable: true, reason: 'usage_unavailable' });

function jsonObject(value) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function stableJson(value) {
  try { return JSON.stringify(value); } catch { return null; }
}

function workerUsageSource(provider) {
  const key = typeof provider === 'string' ? provider.toLowerCase() : '';
  if (key.includes('agy') || key.includes('antigravity')) return 'agy_stream';
  if (key === 'pi' || key.includes('/pi') || key.includes('opencode')) return 'pi_stream';
  if (key.includes('codex')) return 'codex_output';
  if (key.includes('claude')) return 'claude_output';
  if (key.includes('devin')) return 'devin_output';
  return 'worker_output';
}

function mergeUsageCounts(total, usage) {
  return { input: sumTokens(total?.input ?? null, usage.input),
    output: sumTokens(total?.output ?? null, usage.output),
    cached: sumTokens(total?.cached ?? null, usage.cached) };
}

function collectUsageEvents({ text, events, terminal } = {}) {
  const collected = [];
  const seen = new Set();
  const push = value => {
    const object = jsonObject(value);
    if (!object) return;
    const key = stableJson(object);
    if (key !== null) {
      if (seen.has(key)) return;
      seen.add(key);
    }
    collected.push(object);
  };
  const pushText = value => {
    if (typeof value !== 'string' || !value.trim()) return;
    const trimmed = value.trim();
    const whole = jsonObject(trimmed);
    if (whole) return push(whole);
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.trim()) push(line.trim());
    }
  };
  if (Array.isArray(events)) for (const event of events) push(event);
  if (terminal !== null && typeof terminal === 'object' && !Array.isArray(terminal)) {
    push(terminal);
    if (Array.isArray(terminal.events)) for (const event of terminal.events) push(event);
    for (const key of ['text', 'stdout', 'stderr', 'output', 'tail']) pushText(terminal[key]);
  }
  if (text !== null && typeof text === 'object' && !Array.isArray(text)) {
    if (['text', 'stdout', 'stderr', 'output', 'tail'].some(key => typeof text[key] === 'string')) {
      for (const key of ['text', 'stdout', 'stderr', 'output', 'tail']) pushText(text[key]);
    } else {
      push(text);
    }
  } else {
    pushText(text);
  }
  return collected;
}

function usageCandidate(raw, index, extra = {}) {
  const usage = usageCounts(raw);
  return usage ? { usage, index, ...extra } : null;
}

function eventIdentity(object) {
  return object?.responseId ?? object?.response_id ?? object?.message_id ?? object?.turn_id ??
    object?.request_id ?? object?.id ?? null;
}

// ATIF final metrics describe the entire session. Never add individual
// steps on top of them. Use only actual agent steps as the fallback.
export function devinExportUsage(doc) {
  const metrics = doc?.final_metrics;
  const totals = metrics && {
    input: pick(metrics, ['total_prompt_tokens', 'prompt_tokens', 'input_tokens']),
    output: pick(metrics, ['total_completion_tokens', 'completion_tokens', 'output_tokens']),
    cached: pick(metrics, ['total_cached_tokens', 'cached_tokens', 'cache_read_input_tokens']),
  };
  if (hasUsageCounts(totals)) return totals;
  if (!Array.isArray(doc?.steps)) return null;
  return sumUsages(doc.steps.filter(step => step?.source === 'agent').map(step => step.metrics), { perTurn: true });
}

// Best-effort parser for worker CLI usage evidence. It understands complete
// JSON documents and NDJSON event streams; terminal/cumulative results win over
// per-step usage, while independent Pi message_end events are summed by their
// response identity. Exact stdout/stderr copies are deduplicated before parsing.
export function parseWorkerUsageOutput({ text = null, events = null, terminal = null, provider = null } = {}) {
  const parsedEvents = collectUsageEvents({ text, events, terminal });
  const source = workerUsageSource(provider ?? terminal?.labels?.['darkfactory.executor']);
  const pi = [];
  const results = [];
  const steps = [];
  const generic = [];
  parsedEvents.forEach((event, index) => {
    if (source === 'devin_output' && event.agent?.name === 'devin' && event.schema_version === 'ATIF-v1.7') {
      const candidate = usageCandidate(devinExportUsage(event), index);
      if (candidate) results.push(candidate);
      return;
    }
    if (event.type === 'message_end') {
      const message = event.message ?? event.data?.message;
      if ((message?.role === undefined || message.role === 'assistant') && message?.usage) {
        const candidate = usageCandidate(message.usage, index, {
          identity: eventIdentity(message) ?? eventIdentity(message.usage) ?? `message:${index}` });
        if (candidate) pi.push(candidate);
      }
    }
    if (event.event === 'result' || event.type === 'result') {
      const candidate = usageCandidate(event.result?.usage ?? event.usage, index);
      if (candidate) results.push(candidate);
    }
    if (event.event === 'step_update' || event.type === 'step_update') {
      const step = event.step_update ?? event.step ?? {};
      const identity = [step.conversation_id ?? event.conversation_id ?? 'conversation',
        Number.isSafeInteger(step.step_index) ? step.step_index : `index:${index}`].join(':');
      const candidate = usageCandidate(step.usage, index, { identity });
      if (candidate) steps.push(candidate);
    }
    const containers = [
      [event.usage, 'usage'], [event.result?.usage, 'result'], [event.step_update?.usage, 'step_update'],
      [event.message?.usage, 'message'], [event.data?.usage, 'data'], [event.event?.usage, 'event'],
      [event.response?.usage, 'response'], [event, 'direct'],
    ];
    for (const [raw, path] of containers) {
      const candidate = usageCandidate(raw, index, {
        identity: eventIdentity(event) ?? stableJson(raw) ?? `${path}:${index}`,
        additive: ['message_end', 'turn.completed', 'turn_end', 'agent_end'].includes(event.type),
        eventType: event.type ?? event.event ?? null,
      });
      if (candidate) {
        generic.push(candidate);
        break;
      }
    }
  });
  const sourceOf = fallback => source === 'worker_output' ? fallback : source;
  if (results.length) {
    return { ...results.at(-1).usage, source: sourceOf(results.at(-1).eventType === 'result' ? 'worker_result' : source) };
  }
  if (pi.length) {
    const unique = new Map();
    for (const candidate of pi) if (!unique.has(candidate.identity)) unique.set(candidate.identity, candidate);
    let total = null;
    for (const candidate of unique.values()) total = mergeUsageCounts(total, candidate.usage);
    return { ...total, source: sourceOf('pi_stream') };
  }
  if (steps.length) {
    const unique = new Map();
    for (const candidate of steps) if (!unique.has(candidate.identity)) unique.set(candidate.identity, candidate);
    let total = null;
    for (const candidate of unique.values()) total = mergeUsageCounts(total, candidate.usage);
    return { ...total, source: sourceOf('agy_stream') };
  }
  if (generic.length) {
    const unique = new Map();
    for (const candidate of generic) if (!unique.has(candidate.identity)) unique.set(candidate.identity, candidate);
    const candidates = [...unique.values()];
    if (candidates.some(candidate => candidate.additive)) {
      let total = null;
      for (const candidate of candidates.filter(candidate => candidate.additive)) {
        total = mergeUsageCounts(total, candidate.usage);
      }
      return { ...total, source };
    }
    return { ...candidates.at(-1).usage, source };
  }
  return workerUsageUnavailable();
}

// Причина возврата на доработку → гейт раунда: те же соответствия, что и в
// worker-selector (GATE_BY_REASON) плюс L2/арбитр.
export function roundGateOf(reason) {
  if (reason === 'local_checks_failed') return 'l1';
  if (reason === 'tamper_gate_failed') return 'tamper';
  if (reason === 'visual_gate_failed') return 'l3';
  if (reason === 'scope_fence_violation') return 'scope_fence';
  if (typeof reason === 'string' && reason.startsWith('review_verdict:')) return 'l2';
  if (reason === 'arbiter_directed_rework') return 'arbiter';
  return null;
}

const fmtSec = ms => `${(ms / 1000).toFixed(1)}s`;
const fmtTokens = usage => usage === null || typeof usage !== 'object' || usage.unavailable === true ? '-' :
  `${usage.input ?? '-'} / ${usage.output ?? '-'} / ${usage.cached ?? '-'}`;

// Компактная строка-сводка попытки: только тайминги, раунды и токены.
// Без секретов, worktree, тредов и сырых логов; не измеренное — не печатается.
export function formatTelemetrySummary(record) {
  if (record === null || typeof record !== 'object') return null;
  const parts = [];
  const phases = record.phases_ms ?? {};
  for (const phase of TELEMETRY_PHASES) {
    if (Number.isFinite(phases[phase])) parts.push(`${phase}=${fmtSec(phases[phase])}`);
  }
  const rounds = record.rounds ?? {};
  if (Number.isFinite(rounds.total)) {
    parts.push(`rounds=${rounds.total}`, `rw=${rounds.rework ?? 0}`, `pass=${rounds.pass ?? 0}`);
    if (rounds.open) parts.push(`open=${rounds.open}`);
    if (rounds.arbitration) parts.push(`arb_rounds=${rounds.arbitration}`);
  }
  for (const role of ROLES) {
    parts.push(`tok[${role}]=${fmtTokens(record.tokens?.[role])}`);
  }
  return parts.join(' ');
}

// Preserve the legacy estimate for untyped readers. If measured seats cannot
// be normalized, withhold an aggregate prediction rather than invent a bill.
function measuredCost(samples, legacy) {
  if (!samples.length || samples.every(s => s.basis === 'unknown' && s.source === 'worker_output')) {
    return estimateDualCost(legacy);
  }
  if (samples.some(s => s.logical_input === null || s.output === null || s.incomplete_output || s.incomplete_cache || !s.provider || !s.model)) return null;
  const models = {}, tokens = {};
  for (const [i, sample] of samples.entries()) {
    models[i] = { provider: sample.provider, model: sample.model };
    tokens[i] = { input: sample.logical_input, cached: sample.cached, output: sample.output };
  }
  return estimateDualCost({ models, tokens, costUsd: legacy.costUsd });
}

export function createTelemetryRecorder({ journal, file = 'telemetry.jsonl', clock = Date.now,
  models = {}, subject = null, maxBytes = TELEMETRY_MAX_BYTES,
  maxRotations = TELEMETRY_MAX_ROTATIONS } = {}) {
  const path = typeof journal === 'string' && journal ? join(journal, file) : null;
  // Лимиты ротации: только конечные положительные значения; невалидное
  // конфигурирование fail-closed откатывается к безопасному дефолту.
  const rotationMaxBytes = Number.isFinite(maxBytes) && maxBytes > 0
    ? Math.floor(maxBytes) : TELEMETRY_MAX_BYTES;
  const rotationMaxRotations = Number.isSafeInteger(maxRotations) && maxRotations >= 1
    ? maxRotations : TELEMETRY_MAX_ROTATIONS;
  let events = 0;
  let startedAt = null;
  let endedAt = null;
  let finished = false;
  let lastResult = null;
  let spawnSeen = false;
  let workerResumeAt = null;
  let workerMs = 0;
  let workerSeen = false;
  let fallbackWorkerMs = 0;
  let fallbackWorkerSeen = false;
  let notes = [];
  const phases = new Map();
  const rounds = { total: 0, rework: 0, pass: 0, arbitration: 0, open: 0 };
  const gateCounts = new Map();
  const tokens = { worker: null, critic: null, arbiter: null };
  const samples = new Map();
  const prepared = new Map();
  const identity = { task_id: null, attempt_id: null, epoch: null, bb_thread_id: null };
  const roleModels = { worker: null, critic: null, arbiter: null };
  // Метаданные субъекта попытки: repo_id и метки разреза (size/domain) —
  // основа bucketing в adaptiveGates/model-scorecard; отсутствующее — null,
  // не выдуманное значение.
  const meta = { repo_id: null, size: null, domain: null };
  // Суммарная стоимость попытки в USD: null, пока не записано ни одного
  // валидного числа — отсутствие данных не превращается в выдуманный 0.
  let costUsd = null;

  // Модели из доверенной политики: фактические переопределяются при spawn.
  for (const role of ROLES) {
    if (models?.[role] !== null && typeof models?.[role] === 'object' &&
        typeof models[role].provider === 'string' && models[role].provider &&
        typeof models[role].model === 'string' && models[role].model) {
      roleModels[role] = { provider: models[role].provider, model: models[role].model };
    }
  }

  // Fail-open каркас: внутренние сбои телеметрии — заметка, не ошибка.
  const note = text => {
    notes = [...notes.slice(0, NOTE_LIMIT - 1), String(text).slice(0, 200)];
  };
  const guarded = (fn, label) => {
    try { return fn(); } catch (error) { note(`telemetry_internal_error:${label}:${error?.code ?? error?.message ?? ''}`); }
  };
  const now = () => {
    const value = clock();
    return Number.isFinite(value) ? value : null;
  };
  const observe = subject => {
    if (subject === null || typeof subject !== 'object') return;
    if (typeof subject.task_id === 'string' && subject.task_id) identity.task_id = subject.task_id;
    if (typeof subject.attempt_id === 'string' && subject.attempt_id) identity.attempt_id = subject.attempt_id;
    if (Number.isSafeInteger(subject.epoch)) identity.epoch = subject.epoch;
    const threadId = subject.bb_thread_id ?? subject.thread_id;
    if (typeof threadId === 'string' && threadId) identity.bb_thread_id = threadId;
    // repo_id и метки разреза: labels {size, domain} либо верхнеуровневые
    // поля субъекта; принимаются только trimmed непустые строки.
    const repoId = subject.repo_id ?? subject.repoId;
    if (typeof repoId === 'string' && repoId.trim()) meta.repo_id = repoId.trim();
    const size = subject.labels?.size ?? subject.size;
    if (typeof size === 'string' && size.trim()) meta.size = size.trim();
    const domain = subject.labels?.domain ?? subject.domain;
    if (typeof domain === 'string' && domain.trim()) meta.domain = domain.trim();
    // На восстановленной попытке окна spawn нет; источник модели — WAL, не дефолт политики.
    model('worker', subject.executor);
  };
  const model = (role, spec) => {
    if (!ROLES.includes(role) || spec === null || typeof spec !== 'object' ||
        typeof spec.provider !== 'string' || !spec.provider ||
        typeof spec.model !== 'string' || !spec.model) return;
    roleModels[role] = { provider: spec.provider, model: spec.model };
  };
  const closePhase = (name, start, ok) => {
    const at = now();
    if (at === null || start === null) return;
    if (startedAt === null || start < startedAt) startedAt = start;
    const entry = phases.get(name) ?? { ms: 0, n: 0, fail: 0, lastOk: null };
    entry.ms += Math.max(0, at - start);
    entry.n += 1;
    if (!ok) entry.fail += 1;
    // Последний исход фазы: перезапуск после сбоя перекрывает fail → ok.
    entry.lastOk = Boolean(ok);
    phases.set(name, entry);
    events += 1;
  };
  if (subject !== null && typeof subject === 'object') observe(subject);

  return {
    observe(subject) { guarded(() => observe(subject), 'observe'); },

    // Фактическая модель роли (динамический роутинг #1263): pinned триада
    // может отличаться от заявленной в политике — журнал пишет факт.
    recordModel(role, spec) { guarded(() => model(role, spec), 'record_model'); },

    // Длительность шага эффектов: длительность фиксируется и при отказе,
    // сама ошибка шага проходит без изменений (fail-open). Окно работы
    // воркера закрывается в НАЧАЛЕ приёмки — следующий шаг гейта исключает
    // время самого гейта из окна воркера.
    async phase(name, fn, { workerWindow = false, subject = null, worker = null } = {}) {
      const start = guarded(now, `phase_start:${name}`);
      guarded(() => {
        if (workerWindow && workerResumeAt !== null) {
          const at = now();
          if (at !== null) {
            workerMs += Math.max(0, at - workerResumeAt);
            workerSeen = true;
          }
          workerResumeAt = null;
        }
        if (subject !== null) observe(subject);
        if (worker !== null) model('worker', worker);
      }, `phase_open:${name}`);
      let ok = false;
      try {
        const value = await fn();
        ok = true;
        return value;
      } finally {
        guarded(() => {
          if (start !== null) closePhase(name, start, ok);
          // Попытка начата в этом процессе: рестарт без spawn помечается partial.
          if (name === 'spawn' && ok) spawnSeen = true;
        }, `phase_end:${name}`);
      }
    },

    // Порт приёмки с замером фазы (порты L1/tamper/L3/L2).
    port(name, fn, options = {}) {
      return (...args) => this.phase(name, () => fn(...args), { workerWindow: true, ...options });
    },

    // Окно работы воркера открыто: spawn подтверждён или feedback доставлен.
    workerResume({ subject: next = null, worker = null } = {}) {
      guarded(() => {
        const at = now();
        if (at === null) return;
        workerResumeAt = at;
        if (next !== null) observe(next);
        if (worker !== null) model('worker', worker);
      }, 'worker_resume');
    },

    // Provider-attested turn duration is only a fallback for attempts whose
    // spawn/feedback window was not measured in this controller process.
    recordWorkerDuration(ms) {
      return guarded(() => {
        if (!Number.isFinite(ms) || ms < 0 || workerSeen) return null;
        fallbackWorkerMs += ms;
        fallbackWorkerSeen = true;
        events += 1;
        return ms;
      }, 'record_worker_duration') ?? null;
    },

    // Раунд приёмки начался (verify): квитанция complete внутри acceptHeld
    // видит текущий раунд как открытый, а не пропущенный.
    roundStart() {
      guarded(() => {
        rounds.total += 1;
        rounds.open += 1;
        events += 1;
      }, 'round_start');
    },

    // Раунд приёмки завершён с исходом acceptHeld.
    recordRound({ outcome = null, reason = null } = {}) {
      guarded(() => {
        rounds.open = Math.max(0, rounds.open - 1);
        if (outcome === 'rework') rounds.rework += 1;
        if (outcome === 'verified') rounds.pass += 1;
        events += 1;
        const gate = roundGateOf(reason);
        if (gate !== null) gateCounts.set(gate, (gateCounts.get(gate) ?? 0) + 1);
      }, 'record_round');
    },

    // Арбитраж: фактическое решение арбитра получено.
    recordArbitration() {
      guarded(() => {
        rounds.arbitration += 1;
        events += 1;
      }, 'record_arbitration');
    },

    recordPrepared(kind, bytes) {
      guarded(() => {
        if (!PREPARED_KINDS.includes(kind) ||
            !Number.isSafeInteger(bytes) || bytes < 0) return;
        const old = prepared.get(kind);
        prepared.set(kind, { count: (old?.count ?? 0) + 1, bytes: (old?.bytes ?? 0) + bytes });
      }, 'prepared');
    },

    recordUsage(role, raw, source = null, spec = null, elapsedMs = null) {
      return guarded(() => {
        if (!ROLES.includes(role)) return null;
        const embeddedSource = typeof raw?.source === 'string' && raw.source ? raw.source : null;
        const sourceName = source ?? embeddedSource ?? tokens[role]?.source;
        const usage = raw?.unavailable ? null : normalizeUsage(raw);
        if (usage && raw?.incomplete) usage.incomplete = true;
        if (spec || usage || raw?.unavailable) {
          addSample(samples, role, spec ?? roleModels[role], sourceName ?? null, usage, elapsedMs);
        }
        if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && raw.unavailable === true) {
          if (!hasUsageCounts(tokens[role])) {
            tokens[role] = { unavailable: true,
              reason: typeof raw.reason === 'string' && raw.reason ? raw.reason : 'usage_unavailable',
              ...(typeof sourceName === 'string' && sourceName ? { source: sourceName } : {}) };
            events += 1;
          }
          return null;
        }
        if (usage) {
          const numericBase = hasUsageCounts(tokens[role]) ? tokens[role] : null;
          const mixed = numericBase?.source && sourceName !== numericBase.source;
          tokens[role] = {
            ...mergeTokens(numericBase, usage),
            ...(typeof sourceName === 'string' && sourceName ? { source: mixed ? 'mixed' : sourceName } : {}),
          };
          events++;
        }
        return usage;
      }, 'record_usage') ?? null;
    },

    // Стоимость в USD: оба соглашения — recordCost(0.12) и
    // recordCost('critic', { cost_usd: 0.12 }); числа вызовов суммируются.
    // Невалидный/отсутствующий ввод fail-open игнорируется: без валидных
    // чисел cost_usd в сводке отсутствует, никогда не выдуманный 0.
    recordCost(roleOrCost, rawCost) {
      return guarded(() => {
        const raw = rawCost !== undefined ? rawCost : roleOrCost;
        const value = normalizeCost(raw);
        if (value === null) return null;
        costUsd = (costUsd ?? 0) + value;
        return value;
      }, 'record_cost') ?? null;
    },

    // Текущий снимок записи попытки: null там, где фаза/токены не измерены.
    summary() {
      return guarded(() => {
        const at = endedAt ?? now();
        const total = startedAt !== null && at !== null ? Math.max(0, at - startedAt) : null;
        const phasesMs = {};
        for (const phase of TELEMETRY_PHASES) {
          if (phase === 'total') { phasesMs.total = total; continue; }
          // Окно воркера ни разу не закрыто — фаза не измерена, null вместо 0.
          if (phase === 'worker') {
            phasesMs.worker = workerSeen ? workerMs : fallbackWorkerSeen ? fallbackWorkerMs : null;
            continue;
          }
          const measured = phases.get(phase);
          phasesMs[phase] = measured ? measured.ms : null;
        }
        for (const [name, measured] of phases.entries()) {
          if (!TELEMETRY_PHASES.includes(name)) phasesMs[name] = measured.ms;
        }
        // Статус последнего исхода каждой измеренной фазы: 'ok'/'fail'.
        // Неизмеренные фазы опускаются — потребитель отличает passed-фазу
        // от failed-фазы (например l2_critic с review_error против pass).
        // Окно воркера без понятия отказа: 'ok', когда окно было закрыто.
        const phasesStatus = {};
        for (const phase of TELEMETRY_PHASES) {
          if (phase === 'total') continue;
          if (phase === 'worker') {
            if (workerSeen) phasesStatus.worker = 'ok';
            continue;
          }
          const measured = phases.get(phase);
          if (measured) phasesStatus[phase] = measured.lastOk ? 'ok' : 'fail';
        }
        for (const [name, measured] of phases.entries()) {
          if (!TELEMETRY_PHASES.includes(name)) phasesStatus[name] = measured.lastOk ? 'ok' : 'fail';
        }
        const sources = [...samples.values()].map(row => ({ ...row }));
        const dualCost = measuredCost(sources, { models: roleModels, tokens, costUsd });
        return {
          task_id: identity.task_id,
          attempt_id: identity.attempt_id,
          epoch: identity.epoch,
          ...(identity.bb_thread_id !== null ? { bb_thread_id: identity.bb_thread_id } : {}),
          ...(meta.repo_id !== null ? { repo_id: meta.repo_id } : {}),
          ...(meta.size !== null || meta.domain !== null ? { labels: {
            ...(meta.size !== null ? { size: meta.size } : {}),
            ...(meta.domain !== null ? { domain: meta.domain } : {}),
          } } : {}),
          phases_ms: phasesMs,
          phases_status: phasesStatus,
          rounds: { ...rounds,
            ...(gateCounts.size ? { gates: Object.fromEntries([...gateCounts.entries()].sort()) } : {}) },
          models: { ...roleModels },
          tokens: { ...tokens },
          ...(sources.length ? { usage_by_source: sources } : {}),
          ...(prepared.size ? { prepared: Object.fromEntries(prepared) } : {}),
          ...(costUsd !== null ? { cost_usd: costUsd } : {}),
          ...(dualCost !== null ? { cost: dualCost } : {}),
          partial: !spawnSeen && events > 0,
          notes_count: notes.length,
          ...(startedAt !== null ? { started_at: new Date(startedAt).toISOString() } : {}),
          ...(at !== null ? { ended_at: new Date(at).toISOString() } : {}),
        };
      }, 'summary');
    },

    summaryLine() {
      return guarded(() => formatTelemetrySummary(this.summary()), 'summary_line');
    },

    // Квитанция закрытия карточки со строкой телеметрии: детерминированное
    // ужатие — полная строка, затем краткая, затем исходная квитанция.
    // Пустая телеметрия квитанцию не меняет. На момент complete текущий раунд
    // закрывается успехом: открытый раунд отражается как pass, а не как
    // открытый (финальная запись журнала закрывает его тем же recordRound).
    embed(evidence) {
      try {
        if (!events || evidence === null || typeof evidence !== 'object' ||
            Array.isArray(evidence)) return evidence;
        // T4 reconciles the entire typed receipt by digest after native complete.
        if (evidence.schema === 'darkfactory.release-receipt.v1') return evidence;
        const record = this.summary() ?? {};
        const rounds = record.rounds ?? {};
        const open = rounds.open ?? 0;
        const projected = open > 0 ? { ...record, rounds: { ...rounds,
          pass: (rounds.pass ?? 0) + open, open: 0 } } : record;
        const full = formatTelemetrySummary(projected);
        if (!full) return evidence;
        const mini = `rounds=${projected.rounds?.total ?? 0} tok[critic]=${fmtTokens(projected.tokens?.critic)}`;
        for (const telemetry of [full, mini]) {
          const candidate = { ...evidence, telemetry };
          if (JSON.stringify(candidate).length <= EMBED_LIMIT) return candidate;
        }
        return evidence;
      } catch {
        return evidence;
      }
    },

    // Итог попытки: одна строка в приватном JSONL-журнале. Пустая телеметрия
    // (простой очереди) файл не создаёт; повторный finish возвращает кэш.
    async finish({ outcome = null, reason = null, open = false } = {}) {
      if (finished) return lastResult;
      finished = true;
      endedAt = now();
      if (!events) return { record: null, summary: null };
      const record = this.summary();
      if (record === null || typeof record !== 'object') return { record: null, summary: null };
      record.outcome = typeof outcome === 'string' && outcome ? outcome : null;
      record.reason = typeof reason === 'string' && reason ? reason : null;
      record.open = Boolean(open);
      lastResult = { record, summary: formatTelemetrySummary(record) };
      if (path) {
        try {
          const line = { kind: 'attempt_summary', schema: TELEMETRY_SCHEMA, ...record };
          if (notes.length) line.notes = [...notes];
          await appendRecord(path, line, rotationMaxBytes, rotationMaxRotations);
        } catch (error) {
          note(`telemetry_write_failed:${error?.code ?? error?.message ?? 'unknown'}`);
        }
      }
      return lastResult;
    },
  };
}

function emptyFactoryScorecardBucket() {
  return {
    attempts: 0, closed: 0, merged: 0, firstPass: 0,
    groups: new Map(), prepared: {}, cacheIncomplete: false, legacyInput: 0, legacyCached: 0,
    rounds: [], totalMs: [], workerMs: [],
    tokens: Object.fromEntries(ROLES.map(role => [role,
      { attempts_with_usage: 0, input: null, output: null, cached: null }])),
    cost: { api_equivalent_usd: null, pocket_usd: null },
  };
}

function addFiniteCost(target, cost) {
  if (cost === null || typeof cost !== 'object') return;
  for (const key of ['api_equivalent_usd', 'pocket_usd']) {
    if (Number.isFinite(cost[key])) target[key] = (target[key] ?? 0) + cost[key];
  }
}

function addFactoryScorecardEntry(bucket, entry) {
  bucket.attempts += 1;
  addAccounting(bucket, entry, ROLES);
  const closed = entry.open !== true;
  if (closed) {
    bucket.closed += 1;
    if (entry.outcome === 'done') bucket.merged += 1;
    if (entry.outcome === 'done' && (entry.rounds?.rework ?? 0) === 0) bucket.firstPass += 1;
    if (Number.isFinite(entry.rounds?.total)) bucket.rounds.push(entry.rounds.total);
    if (Number.isFinite(entry.phases_ms?.total)) bucket.totalMs.push(entry.phases_ms.total);
    if (Number.isFinite(entry.phases_ms?.worker)) bucket.workerMs.push(entry.phases_ms.worker);
  }
  for (const role of ROLES) {
    const usage = entry.tokens?.[role];
    if (!hasUsageCounts(usage)) continue;
    const slot = bucket.tokens[role];
    slot.attempts_with_usage += 1;
    slot.input = sumTokens(slot.input, Number.isFinite(usage.input) ? usage.input : null);
    slot.output = sumTokens(slot.output, Number.isFinite(usage.output) ? usage.output : null);
    slot.cached = sumTokens(slot.cached, Number.isFinite(usage.cached) ? usage.cached : null);
  }
  addFiniteCost(bucket.cost, entry.cost);
}

function finalizeFactoryScorecardBucket(bucket) {
  return {
    attempts: bucket.attempts,
    merged: bucket.merged,
    first_pass_pct: bucket.closed > 0 ? bucket.firstPass / bucket.closed * 100 : null,
    median_rounds: computeMedian(bucket.rounds),
    median_total_ms: computeMedian(bucket.totalMs),
    median_worker_ms: computeMedian(bucket.workerMs),
    tokens: Object.fromEntries(ROLES.map(role => [role, { ...bucket.tokens[role] }])),
    ...summarizeAccounting(bucket),
    cost: { ...bucket.cost },
  };
}

// Одна строка журнала → запись; чужие/битые строки отбрасываются отчётом.
export function aggregateTelemetry(lines, { task = null, since = null, open = null, unreadable = 0 } = {}) {
  const aggregate = {
    attempts: 0, open_attempts: 0, outcomes: Object.create(null), corrupt: 0,
    phases_ms: Object.create(null), rounds: { total: 0, rework: 0, pass: 0, arbitration: 0, open: 0 },
    tokens: {}, models: {}, first: null, last: null, cost_usd: null,
    cost: { api_equivalent_usd: null, pocket_usd: null },
  };
  const sinceTs = Number.isFinite(since) ? since : null;
  const intake = emptyFactoryScorecardBucket();
  const entries = [], intakes = [];
  let unsupported = 0;
  for (const line of lines) {
    let entry;
    try { entry = JSON.parse(line); } catch { aggregate.corrupt += 1; continue; }
    if (entry?.schema !== TELEMETRY_SCHEMA || !['attempt_summary', 'intake_summary'].includes(entry.kind)) {
      unsupported++;
      continue;
    }
    if (entry.kind === 'intake_summary') {
      if (task !== null || open !== null || sinceTs !== null && !(Date.parse(entry.started_at) >= sinceTs)) continue;
      intakes.push(entry);
      intake.attempts++;
      if (entry.completed === true) intake.closed++;
      addAccounting(intake, entry, ['lead']);
      continue;
    }
    if (task !== null && String(entry.task_id ?? '') !== String(task)) continue;
    if (open !== null && Boolean(entry.open) !== open) continue;
    if (sinceTs !== null) {
      const started = Date.parse(entry.started_at ?? '');
      if (!Number.isFinite(started) || started < sinceTs) continue;
    }
    entries.push(entry);
    aggregate.attempts += 1;
    if (entry.open) aggregate.open_attempts += 1;
    else {
      const outcome = typeof entry.outcome === 'string' && entry.outcome ? entry.outcome : 'unknown';
      aggregate.outcomes[outcome] = (aggregate.outcomes[outcome] ?? 0) + 1;
    }
    for (const [phase, ms] of Object.entries(entry.phases_ms ?? {})) {
      if (!Number.isFinite(ms)) continue;
      const slot = aggregate.phases_ms[phase] ?? { n: 0, sum: 0, max: 0 };
      slot.n += 1;
      slot.sum += ms;
      slot.max = Math.max(slot.max, ms);
      aggregate.phases_ms[phase] = slot;
    }
    for (const key of ['total', 'rework', 'pass', 'arbitration', 'open']) {
      aggregate.rounds[key] += Number.isFinite(entry.rounds?.[key]) ? entry.rounds[key] : 0;
    }
    for (const role of ROLES) {
      const usage = entry.tokens?.[role];
      if (hasUsageCounts(usage)) {
        const slot = aggregate.tokens[role] ?? { attempts_with_usage: 0, input: null, output: null, cached: null };
        slot.attempts_with_usage += 1;
        for (const key of ['input', 'output', 'cached']) slot[key] = sumTokens(slot[key], token(usage[key]));
        aggregate.tokens[role] = slot;
      }
      const model = entry.models?.[role];
      if (model !== null && typeof model === 'object' &&
          typeof model.provider === 'string' && typeof model.model === 'string') {
        const name = `${model.provider}/${model.model}`;
        const slot = aggregate.models[role] ?? {};
        slot[name] = (slot[name] ?? 0) + 1;
        aggregate.models[role] = slot;
      }
    }
    // Стоимость: сумма finite cost_usd; ни одного числа — null, не 0.
    if (Number.isFinite(entry.cost_usd)) {
      aggregate.cost_usd = (aggregate.cost_usd ?? 0) + entry.cost_usd;
    }
    addFiniteCost(aggregate.cost, entry.cost);
    const started = Date.parse(entry.started_at ?? '');
    if (Number.isFinite(started)) {
      aggregate.first = aggregate.first === null ? started : Math.min(aggregate.first, started);
      aggregate.last = aggregate.last === null ? started : Math.max(aggregate.last, started);
    }
  }
  for (const slot of Object.values(aggregate.phases_ms)) slot.mean = slot.n > 0 ? slot.sum / slot.n : 0;
  aggregate.outcomes = { ...aggregate.outcomes };
  aggregate.phases_ms = { ...aggregate.phases_ms };
  aggregate.coverage = usageCoverage(entries, intakes, { corrupt: aggregate.corrupt, unsupported, unreadable });
  const factory = emptyFactoryScorecardBucket();
  const repos = new Map();
  for (const entry of entries) {
    addFactoryScorecardEntry(factory, entry);
    const repoId = typeof entry.repo_id === 'string' && entry.repo_id.trim() ? entry.repo_id.trim() :
      typeof entry.repoId === 'string' && entry.repoId.trim() ? entry.repoId.trim() : 'unknown';
    if (!repos.has(repoId)) repos.set(repoId, emptyFactoryScorecardBucket());
    addFactoryScorecardEntry(repos.get(repoId), entry);
  }
  if (intake.attempts) aggregate.intake = { calls: intake.attempts, completed: intake.closed, ...summarizeAccounting(intake) };
  aggregate.scorecard = finalizeFactoryScorecardBucket(factory);
  aggregate.scorecard.repos = Object.fromEntries([...repos.entries()]
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([repo, bucket]) => [repo, finalizeFactoryScorecardBucket(bucket)]));
  return aggregate;
}

const fmtMoney = value => Number.isFinite(value) ? `$${value.toFixed(4)}` : '-';
const fmtPct = value => Number.isFinite(value) ? `${value.toFixed(1)}%` : '-';
const fmtMedian = value => Number.isFinite(value) ? `${Math.round(value * 10) / 10}` : '-';
const fmtScoreTokens = usage => usage === null || typeof usage !== 'object' || usage.attempts_with_usage === 0
  ? '-' : `${usage.input ?? '-'} / ${usage.output ?? '-'} / ${usage.cached ?? '-'}`;

// One-screen factory efficiency scorecard over the same filtered journal set.
export function formatFactoryScorecard(aggregate) {
  const scorecard = aggregate?.scorecard;
  if (scorecard === null || typeof scorecard !== 'object') return 'Factory scorecard: unavailable';
  const lines = [
    `Factory scorecard: attempts=${scorecard.attempts} done=${scorecard.merged} ` +
      `first-pass=${fmtPct(scorecard.first_pass_pct)}`,
    `Timing: median rounds=${fmtMedian(scorecard.median_rounds)} ` +
      `total=${Number.isFinite(scorecard.median_total_ms) ? fmtSec(scorecard.median_total_ms) : '-'} ` +
      `worker=${Number.isFinite(scorecard.median_worker_ms) ? fmtSec(scorecard.median_worker_ms) : '-'}`,
    `Tokens: worker=${fmtScoreTokens(scorecard.tokens?.worker)} ` +
      `critic=${fmtScoreTokens(scorecard.tokens?.critic)} arbiter=${fmtScoreTokens(scorecard.tokens?.arbiter)}`,
    `Cost: cache-hit=${fmtPct(scorecard.cache_hit_pct)} ` +
      `api-equivalent=${fmtMoney(scorecard.cost?.api_equivalent_usd)} pocket=${fmtMoney(scorecard.cost?.pocket_usd)}`,
  ];
  if (aggregate.coverage) lines.push(coverageSummary(aggregate.coverage));
  if (aggregate.intake) lines.push(intakeSummary(aggregate.intake));
  const repos = Object.entries(scorecard.repos ?? {});
  if (repos.length) {
    lines.push('Repos:');
    for (const [repo, slot] of repos) {
      lines.push(`  ${repo}: attempts=${slot.attempts} done=${slot.merged} ` +
        `first-pass=${fmtPct(slot.first_pass_pct)} rounds=${fmtMedian(slot.median_rounds)} ` +
        `api-equivalent=${fmtMoney(slot.cost?.api_equivalent_usd)} pocket=${fmtMoney(slot.cost?.pocket_usd)}`);
    }
  }
  return lines.join('\n');
}

function coverageSummary(c) {
  const gaps = Object.entries(c.gaps).map(([k, n]) => `${k}=${n}`).join(' ');
  return `Observed window: metered=${c.covered}/${c.rows} distinct-done=${c.done_cards} ` +
    `tokens/done=${fmtMedian(c.tokens_per_done_card)}` + (gaps ? ` gaps: ${gaps}` : '');
}

function intakeSummary(intake) {
  return `Managed intake calls=${intake.calls} plan-responses=${intake.completed} bytes=${intake.prepared?.lead?.bytes ?? '-'}`;
}

export function formatTelemetryReport(aggregate) {
  const lines = [`VS-3 telemetry: ${aggregate.attempts} attempts` +
    ` (${aggregate.open_attempts} open), corrupt lines: ${aggregate.corrupt}`];
  const outcomes = Object.entries(aggregate.outcomes)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  if (outcomes.length) {
    lines.push(`Outcomes: ${outcomes.map(([outcome, count]) => `${outcome}=${count}`).join(' ')}`);
  }
  const phases = Object.entries(aggregate.phases_ms)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  if (phases.length) {
    lines.push('Phases (mean/max/n):');
    for (const [phase, slot] of phases) {
      lines.push(`  ${phase} ${fmtSec(slot.mean)} / ${fmtSec(slot.max)} / n=${slot.n}`);
    }
  }
  const rounds = aggregate.rounds;
  const meanRounds = aggregate.attempts > 0 ? (rounds.total / aggregate.attempts).toFixed(2) : '0';
  lines.push(`Rounds: total=${rounds.total} (mean ${meanRounds}/attempt), ` +
    `rework=${rounds.rework}, pass=${rounds.pass}, arbitration=${rounds.arbitration}` +
    (rounds.open ? `, open=${rounds.open}` : ''));
  const tokenRoles = Object.entries(aggregate.tokens);
  if (tokenRoles.length) {
    lines.push('Raw counters (sum of observed fields, conventions vary by adapter):');
    for (const [role, slot] of tokenRoles) {
      lines.push(`  ${role}: in ${slot.input ?? '-'} / out ${slot.output ?? '-'} / cached ${slot.cached ?? '-'}` +
        ` (attempts with usage: ${slot.attempts_with_usage})`);
    }
  } else {
    lines.push('Tokens: unavailable (null — провайдер не отдал usage)');
  }
  if (aggregate.coverage) lines.push(coverageSummary(aggregate.coverage));
  if (aggregate.intake) lines.push(intakeSummary(aggregate.intake));
  const groups = [...aggregate.intake?.usage_by_source ?? [], ...aggregate.scorecard?.usage_by_source ?? []];
  if (groups.length) {
    lines.push('Provider samples (logical input counts cache reads once, - means unknown):');
    for (const g of groups) lines.push(`  ${g.role} ${g.provider ?? '-'}/${g.model ?? '-'} ${g.source ?? '-'}` +
      ` logical-in=${g.logical_input ?? '-'} read=${g.incomplete_cache ? '-' : g.cached} write=${g.cache_write ?? '-'}` +
      ` samples=${g.samples} missing=${g.missing}`);
  }
  const prepared = Object.entries(aggregate.scorecard?.prepared ?? {});
  if (prepared.length) lines.push('Prepared prompt bytes: ' +
    prepared.map(([kind, s]) => `${kind}=${s.bytes} (n=${s.count})`).join(', '));
  const models = Object.entries(aggregate.models);
  if (models.length) {
    lines.push(`Models: ${models.map(([role, slot]) =>
      `${role} ${Object.entries(slot).map(([name, count]) => `${name} x${count}`).join(', ')}`).join('; ')}`);
  }
  if (aggregate.first !== null) {
    lines.push(`Window: ${new Date(aggregate.first).toISOString()} — ${new Date(aggregate.last).toISOString()}`);
  }
  return lines.join('\n');
}

// Read a regular journal through the checked descriptor. The CLI reports
// errors as coverage gaps so a missing slot cannot improve tokens/card.
export async function readTelemetryLines(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    if (!(await file.stat()).isFile()) throw new Error('regular_journal_required');
    return (await file.readFile('utf8')).split('\n').filter(line => line.trim() !== '');
  } finally { await file.close(); }
}
