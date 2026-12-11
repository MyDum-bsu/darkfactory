import { constants, createReadStream } from 'node:fs';
import { lstat, open, readFile, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { DEFAULT_DOCS_PATH, resolveHerdrSpace } from '../../board_pipeline/herdr-spaces.mjs';
import { loadModelRegistry, registrySnapshot } from '../../board_pipeline/model-registry.mjs';
import { collectTelemetry } from '../../board_pipeline/telemetry-collector.mjs';
import { computeMedian, estimateDualCost, normalizeCost, normalizeUsage, parseTelemetryLines } from '../../board_pipeline/telemetry.mjs';
import { modelKey, normalizeDomain, normalizeSize, roleInvoked,
  SCORE_ROLES, SCORECARD_SCHEMA } from '../../board_pipeline/model-scorecard.mjs';
import { sanitizeTerminalText } from './origin-guard.mjs';
import { canonicalProjectForTask, firstText, taskRepoId, textValue, timeValue } from './board-observer.mjs';
import { normalizeCheckpoint } from '../../board_pipeline/checkpoint.mjs';

export const DEFAULT_TELEMETRY_DIR = join(
  process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'),
  'darkfactory', 'telemetry');
export const TELEMETRY_MAX_BYTES = 1024 * 1024;
export const TELEMETRY_MAX_FILES = 32;
export const DEFAULT_HILBERT_USAGE_PATH = '/var/lib/hilbert/data/usage.jsonl';
export const HILBERT_USAGE_MAX_BYTES = TELEMETRY_MAX_BYTES;

const finiteNumber = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
const firstNumber = (...values) => values.map(finiteNumber).find(value => value !== null) ?? null;
const measured = value => finiteNumber(value) !== null && value >= 0 ? value : null;
const sumMeasured = values => values.reduce((sum, n) => measured(n) === null ? sum : (sum ?? 0) + n, null);
const maxMeasured = values => values.reduce((max, n) => measured(n) === null ? max : Math.max(max ?? 0, n), null);

function copyUsage(raw) {
  const usage = normalizeUsage(raw);
  const total = measured(raw) ?? measured(raw?.total_tokens) ?? measured(raw?.totalTokens);
  if (!usage && total === null) return null;
  return { input: null, output: null, cached: null,
    ...Object.fromEntries(Object.entries(usage ?? {}).filter(([, value]) => value !== null)),
    ...(total === null ? {} : { totalTokens: total }) };
}

function copyModel(raw) {
  if (typeof raw === 'string' && raw.trim()) {
    const value = sanitizeTerminalText(raw.trim());
    const slash = value.indexOf('/');
    return slash > 0 && slash < value.length - 1
      ? { provider: value.slice(0, slash), model: value.slice(slash + 1) }
      : { provider: null, model: value };
  }
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const provider = textValue(raw.provider);
    const model = textValue(raw.model ?? raw.id ?? raw.model_id);
    if (provider || model) return { provider, model };
  }
  return { provider: null, model: null };
}

function compactTelemetryAttempt(entry) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const id = entry.task_id ?? entry.taskId ?? entry.id;
  const taskId = Number.isSafeInteger(id) ? String(id) : textValue(id);
  if (!taskId) return null;
  const startedMs = timeValue(entry.started_at ?? entry.startedAt ?? entry.created_at ?? entry.createdAt);
  const endedMs = timeValue(entry.ended_at ?? entry.endedAt ?? entry.completed_at ?? entry.completedAt);
  const objectValue = value => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
  const rawPhases = objectValue(entry.phases_ms) ?? objectValue(entry.phasesMs) ?? {};
  const phaseFailures = {};
  const phasesMs = Object.fromEntries(Object.entries(rawPhases)
    .map(([key, value]) => {
      if (value === null) return [key, null];
      const elapsed = finiteNumber(value) ?? finiteNumber(value?.ms) ?? finiteNumber(value?.elapsedMs);
      if (elapsed === null) return null;
      const failureMarker = marker => marker === true ||
        (typeof marker === 'string' && /fail|error|hold|rework/i.test(marker)) ||
        (finiteNumber(marker) ?? 0) > 0;
      const failed = value !== null && typeof value === 'object' && !Array.isArray(value) &&
        (failureMarker(value.failed) || failureMarker(value.fail) || failureMarker(value.failures) ||
          failureMarker(value.status) || failureMarker(value.outcome));
      if (failed) phaseFailures[key] = true;
      return [key, Number(elapsed)];
    })
    .filter(Boolean));
  for (const source of [entry.phase_failures, entry.phaseFailures, entry.failed_phases, entry.failedPhases]) {
    if (Array.isArray(source)) {
      for (const key of source) if (typeof key === 'string') phaseFailures[key] = true;
    } else if (objectValue(source)) {
      for (const [key, value] of Object.entries(source)) {
        if (value === true || (typeof value === 'string' && /fail|error|hold|rework/i.test(value)) ||
            (finiteNumber(value) ?? 0) > 0) phaseFailures[key] = true;
      }
    }
  }
  const rawPhasesStatus = objectValue(entry.phases_status) ?? objectValue(entry.phasesStatus) ?? {};
  const phasesStatus = Object.fromEntries(Object.entries(rawPhasesStatus)
    .map(([key, value]) => {
      const phase = textValue(key);
      const status = textValue(value);
      return phase === null || status === null ? null : [phase, status];
    })
    .filter(Boolean));
  const rawRounds = objectValue(entry.rounds);
  const rounds = rawRounds
    ? {
        total: finiteNumber(rawRounds.total),
        rework: finiteNumber(rawRounds.rework),
        pass: finiteNumber(rawRounds.pass),
        arbitration: finiteNumber(rawRounds.arbitration),
        open: finiteNumber(rawRounds.open),
        gates: objectValue(rawRounds.gates) ? { ...rawRounds.gates } : {},
      }
    : { total: null, rework: null, pass: null, arbitration: null, open: null, gates: {} };
  const reworkRounds = finiteNumber(rounds.rework) ?? firstNumber(entry.rework_rounds, entry.reworkRounds);
  if (rounds.rework === null) rounds.rework = reworkRounds;
  const costs = Object.fromEntries(SCORE_ROLES.map(role =>
    [role, normalizeCost(entry.costs?.[role]) ?? normalizeCost(objectValue(entry.tokens?.[role]))]));
  const labels = entry.labels !== null && typeof entry.labels === 'object' && !Array.isArray(entry.labels)
    ? entry.labels : {};
  const models = {
    worker: copyModel(entry.models?.worker),
    critic: copyModel(entry.models?.critic),
    arbiter: copyModel(entry.models?.arbiter),
  };
  const tokens = {
    worker: copyUsage(entry.tokens?.worker),
    critic: copyUsage(entry.tokens?.critic),
    arbiter: copyUsage(entry.tokens?.arbiter),
  };
  const costUsd = normalizeCost(entry) ?? sumMeasured(Object.values(costs));
  const modelForDual = m => (m && (m.provider || m.model)) ? m : null;
  const dualFromUsage = estimateDualCost({
    models: {
      worker: modelForDual(models.worker),
      critic: modelForDual(models.critic),
      arbiter: modelForDual(models.arbiter),
    },
    tokens,
    costUsd,
  });
  const rawCost = objectValue(entry.cost);
  const cost = rawCost
    ? {
        api_equivalent_usd: measured(rawCost.api_equivalent_usd ?? rawCost.apiEquivalentUsd) ?? dualFromUsage?.api_equivalent_usd ?? null,
        pocket_usd: measured(rawCost.pocket_usd ?? rawCost.pocketUsd) ?? dualFromUsage?.pocket_usd ?? null,
        billing_mode: firstText(rawCost.billing_mode, rawCost.billingMode) ?? dualFromUsage?.billing_mode ?? null,
      }
    : dualFromUsage;
  return {
    taskId,
    attemptId: firstText(entry.attempt_id, entry.attemptId),
    epoch: Number.isSafeInteger(entry.epoch) ? entry.epoch : null,
    channel: firstText(entry.channel, entry.project, labels.channel),
    title: firstText(entry.title),
    repoId: firstText(entry.repo_id, entry.repoId, labels.repo_id, labels.project),
    outcome: firstText(entry.outcome),
    open: entry.open === true,
    partial: entry.partial === true,
    startedAt: startedMs === null ? null : new Date(startedMs).toISOString(),
    endedAt: endedMs === null ? null : new Date(endedMs).toISOString(),
    elapsedMs: finiteNumber(phasesMs.total) ?? firstNumber(entry.elapsed_ms, entry.elapsedMs) ??
      (startedMs !== null && endedMs !== null && endedMs >= startedMs ? endedMs - startedMs : null),
    phasesMs,
    phasesStatus,
    phaseFailures,
    rounds,
    reworkRounds,
    reason: firstText(entry.reason),
    models,
    tokens,
    costUsd,
    cost,
    costs,
    peakRamMiB: measured(entry.peakRamMiB),
    ciMinutes: measured(entry.ciMinutes),
    threadId: firstText(entry.thread_id, entry.bb_thread_id, entry.threadId, entry.bbThreadId),
  };
}

async function readTailText(path, maxBytes, size) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0 || !Number.isFinite(size) || size <= 0) return '';
  const bytes = Math.floor(maxBytes);
  if (bytes <= 0) return '';
  const start = Math.max(0, size - bytes);
  const chunks = [];
  const stream = createReadStream(path, { start: start > 0 ? start - 1 : 0, end: size - 1 });
  for await (const chunk of stream) chunks.push(chunk);
  let buffer = Buffer.concat(chunks);
  if (start > 0) {
    const precededByNewline = buffer[0] === 10;
    buffer = buffer.subarray(1);
    let text = buffer.toString('utf8');
    if (!precededByNewline) {
      const firstBreak = /\r?\n/.exec(text);
      if (!firstBreak) return '';
      text = text.slice(firstBreak.index + firstBreak[0].length);
    }
    return text;
  }
  return buffer.toString('utf8');
}

// Entries-only analogue of aggregateScorecard(lines, { seed: [] }). Telemetry
// JSONL is parsed exactly once by createTelemetryProvider; collector,
// scorecard and compact attempts all share the same parsed entries instead of
// reparsing the same strings for every snapshot.
function telemetryFirstPassOf(entry) {
  return entry.open !== true && entry.outcome === 'done' && (entry.rounds?.rework ?? 0) === 0;
}

function telemetryIsClosed(entry) {
  return entry.open !== true;
}

function telemetryTokensPerRound(entry, role) {
  const usage = entry.tokens?.[role];
  const rounds = entry.rounds?.total;
  if (usage === null || typeof usage !== 'object' ||
      !Number.isFinite(rounds) || rounds < 1) return null;
  if (usage.input == null && usage.output == null) return null;
  const sum = (usage.input ?? 0) + (usage.output ?? 0);
  return Number.isFinite(sum) ? sum / rounds : null;
}

const emptyTelemetryScoreCell = () => ({
  n: 0, seed_n: 0,
  pass_n: 0, first_pass: 0,
  rounds_sum: 0, rounds_n: 0,
  wall_sum: 0, wall_n: 0,
  token_sum: 0, token_n: 0,
  catch_n: 0, caught: 0,
});

function addTelemetryScore(cell, { firstPass, rounds, wallMs, tokens, caught }) {
  cell.n += 1;
  if (firstPass !== null) { cell.pass_n += 1; if (firstPass) cell.first_pass += 1; }
  if (Number.isFinite(rounds)) { cell.rounds_sum += rounds; cell.rounds_n += 1; }
  if (Number.isFinite(wallMs)) { cell.wall_sum += wallMs; cell.wall_n += 1; }
  if (Number.isFinite(tokens)) { cell.token_sum += tokens; cell.token_n += 1; }
  if (caught !== null) { cell.catch_n += 1; if (caught) cell.caught += 1; }
}

function finalizeTelemetryScore(cell, meta) {
  const rate = (num, den) => den > 0 ? num / den : null;
  return {
    ...meta,
    observations: cell.n,
    seed_observations: cell.seed_n,
    measured: cell.n - cell.seed_n,
    first_pass_rate: rate(cell.first_pass, cell.pass_n),
    avg_rounds: rate(cell.rounds_sum, cell.rounds_n),
    avg_wall_ms: rate(cell.wall_sum, cell.wall_n),
    token_efficiency: rate(cell.token_sum, cell.token_n),
    defect_catch_rate: rate(cell.caught, cell.catch_n),
  };
}

function aggregateTelemetryScorecardEntries(entries, corrupt = 0) {
  const buckets = new Map();
  const report = { schema: SCORECARD_SCHEMA, corrupt, entries: 0, cells: {} };
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry?.kind !== 'attempt_summary') continue;
    report.entries += 1;
    const domain = normalizeDomain(entry?.labels?.domain ?? entry?.domain);
    const size = normalizeSize(entry?.labels?.size ?? entry?.size);
    const firstPass = telemetryFirstPassOf(entry);
    const rounds = Number.isFinite(entry.rounds?.total) ? entry.rounds.total : null;
    const wallMs = Number.isFinite(entry.phases_ms?.total) ? entry.phases_ms.total : null;
    for (const role of SCORE_ROLES) {
      const model = entry.models?.[role];
      const key = modelKey(model);
      if (key === null || !roleInvoked(entry, role)) continue;
      const phaseKey = role === 'critic' ? 'l2_critic' : role === 'arbiter' ? 'arbiter' : null;
      const roleWallMs = phaseKey !== null && Number.isFinite(entry.phases_ms?.[phaseKey])
        ? entry.phases_ms[phaseKey] : wallMs;
      const id = `${key}|${role}|${domain}|${size}`;
      const slot = buckets.get(id) ?? { cell: emptyTelemetryScoreCell(),
        meta: { model: { provider: model.provider, model: model.model }, role, domain, size } };
      addTelemetryScore(slot.cell, {
        firstPass: telemetryIsClosed(entry) ? firstPass : null,
        rounds,
        wallMs: roleWallMs,
        tokens: telemetryTokensPerRound(entry, role),
        caught: role === 'critic' ? (entry.rounds?.gates?.l2 ?? 0) > 0 : null,
      });
      buckets.set(id, slot);
    }
  }
  for (const [id, slot] of [...buckets.entries()].sort(([a], [b]) => a < b ? -1 : 1)) {
    report.cells[id] = finalizeTelemetryScore(slot.cell, slot.meta);
  }
  return report;
}

function boundedCacheSet(map, key, value, maxEntries) {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) map.delete(map.keys().next().value);
}

const DAY_MS = 86_400_000;
const attemptTime = row => timeValue(row.endedAt) ?? timeValue(row.startedAt);
const tokenTotal = usage => measured(usage?.totalTokens) ?? sumMeasured([usage?.input, usage?.output]);

function weightedPercentage(usages, percentage, weight) {
  const samples = usages.filter(Boolean).map(u => ({ pct: percentage(u), weight: weight(u) }))
    .filter(s => s.pct !== null);
  if (!samples.length) return null;
  if (samples.every(s => s.pct === samples[0].pct)) return samples[0].pct;
  if (!samples.every(s => s.weight > 0)) return null;
  const total = sumMeasured(samples.map(s => s.weight));
  return samples.reduce((sum, s) => sum + s.pct * (s.weight / total), 0);
}

// Pair numerator and denominator within each observation. An input-only
// record isn't evidence of a cache miss and must not dilute the hit rate.
const cachePercentage = usages => weightedPercentage(usages, u => measured(u.cacheHitPct) ??
  (u.input > 0 && measured(u.cached) !== null && u.cached <= u.input ? 100 * (u.cached / u.input) : null), u => u.input);

function resourceAttribution(rows, at) {
  const groups = new Map(), projects = new Map(), taskRepos = new Map();
  for (const r of rows) {
    // Without an attempt or epoch there is no identity for deduplication.
    const key = r.attemptId || r.epoch !== null ? JSON.stringify([r.taskId, r.attemptId, r.epoch]) : r;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  let expires = Infinity;
  for (const copies of groups.values()) {
    const repos = copies.map(r => canonicalProjectForTask(r));
    const named = new Set(repos.filter(repo => repo !== 'unassigned'));
    const latest = new Map();
    copies.forEach((r, i) => {
      const repo = repos[i] === 'unassigned' && named.size === 1 ? [...named][0] : repos[i];
      const prev = latest.get(repo);
      if (!prev || (attemptTime(r) ?? -Infinity) >= (attemptTime(prev) ?? -Infinity)) latest.set(repo, r);
    });
    for (const [repo, r] of latest) {
      if (!projects.has(repo)) projects.set(repo, new Map());
      const tasks = projects.get(repo);
      if (!tasks.has(r.taskId)) tasks.set(r.taskId, []);
      tasks.get(r.taskId).push(r);
      if (!taskRepos.has(r.taskId)) taskRepos.set(r.taskId, repo);
      else if (taskRepos.get(r.taskId) !== repo) taskRepos.set(r.taskId, null);
      const ts = attemptTime(r);
      if (ts !== null) for (const boundary of [ts, ts + DAY_MS + 1, ts + 7 * DAY_MS + 1]) {
        if (boundary > at) expires = Math.min(expires, boundary);
      }
    }
  }

  const taskUsage = Object.create(null), projectUsage = Object.create(null);
  const usages = row => SCORE_ROLES.map(role => row.tokens[role]);
  const ci = row => row.ciMinutes ?? sumMeasured(usages(row).map(u => u?.ciMinutes));
  const totals = attempts => ({
    tokens: sumMeasured(attempts.flatMap(usages).map(tokenTotal)),
    usd: sumMeasured(attempts.map(a => a.costUsd)),
    elapsedMs: sumMeasured(attempts.map(a => a.elapsedMs)),
    ciMinutes: sumMeasured(attempts.map(ci)),
  });
  function window(attempts) {
    // A partial worker window can prove rework, but not its absence.
    const closed = attempts.filter(a => !a.open && a.outcome && (a.outcome !== 'done' ||
      (measured(a.reworkRounds) !== null && (a.reworkRounds > 0 || !a.partial))));
    return { tasks: new Set(attempts.map(a => a.taskId)).size,
      firstPassRate: closed.length ? closed.filter(telemetryFirstPassOf).length / closed.length : null,
      ...totals(attempts) };
  }
  for (const [repo, tasks] of projects) {
    for (const [taskId, attempts] of tasks) {
      // Project totals stay distinct when two projects have the same task
      // ID. A task-only lookup cannot safely identify either one.
      if (taskRepos.get(taskId) === null) continue;
      const allUsage = attempts.flatMap(usages);
      const roles = Object.fromEntries(SCORE_ROLES.map(role => {
        const items = attempts.map(a => a.tokens[role]);
        return [role, { tokens: sumMeasured(items.map(tokenTotal)),
          cachedTokens: sumMeasured(items.map(u => u?.cached)), cacheHitPct: cachePercentage(items),
          usd: sumMeasured(attempts.map(a => a.costs[role])), peakRamMiB: maxMeasured(items.map(u => u?.peakRamMiB)),
          sidekickSharePct: weightedPercentage(items, u => measured(u.sidekickSharePct), tokenTotal),
          ciMinutes: sumMeasured(items.map(u => u?.ciMinutes)), quotaDeltaPct: sumMeasured(items.map(u => u?.quotaDeltaPct)) }];
      }));
      taskUsage[taskId] = { repoId: repo === 'unassigned' ? null : repo, attempts: attempts.length,
        ...totals(attempts), cachedTokens: sumMeasured(allUsage.map(u => u?.cached)),
        cacheHitPct: cachePercentage(allUsage),
        quotaDeltaPct: sumMeasured(allUsage.map(u => u?.quotaDeltaPct)),
        peakRamMiB: maxMeasured([...attempts.map(a => a.peakRamMiB), ...allUsage.map(u => u?.peakRamMiB)]), roles };
    }
    const attempts = [...tasks.values()].flat();
    const within = days => attempts.filter(a => {
      const ts = attemptTime(a);
      return ts !== null && ts <= at && ts >= at - days * DAY_MS;
    });
    projectUsage[repo] = { '24h': window(within(1)), '7d': window(within(7)), all: window(attempts) };
  }
  return { expires, taskUsage, projectUsage };
}

// Safe read-only telemetry provider. It reads only regular telemetry*.jsonl and
// worker-*.jsonl files, caps both file count and per-file tail bytes, ignores corrupt JSONL
// rows, and returns null when no valid run record exists. Missing directories
// and filesystem races are observation gaps, never server failures.
// Parsed file tails are cached by path+mtime+size; unchanged rotated journals
// are not parsed again on every 5s poll.
export function createTelemetryProvider({
  telemetryDir,
  stateDirs = [],
  maxBytes = TELEMETRY_MAX_BYTES,
  maxFiles = TELEMETRY_MAX_FILES,
  now = () => Date.now(),
} = {}) {
  const fileCache = new Map();
  const resultCache = new Map();
  return async () => {
    try {
      const validDirectory = async dir => {
        if (typeof dir !== 'string' || !dir) return false;
        const dirStat = await lstat(dir).catch(() => null);
        return Boolean(dirStat?.isDirectory() && !dirStat.isSymbolicLink());
      };
      const explicitTelemetryDir = telemetryDir !== undefined;
      const primaryDir = telemetryDir ?? process.env.DF_TELEMETRY_DIR ?? DEFAULT_TELEMETRY_DIR;
      const directories = [];
      if (await validDirectory(primaryDir)) directories.push(primaryDir);
      // Без явного telemetryDir дефолт — только первый кандидат: stateDirs
      // остаются источниками даже если общий дефолт существует. Явно заданный
      // путь использует stateDirs только когда сам missing/invalid.
      if (!explicitTelemetryDir || !directories.length) {
        for (const dir of Array.isArray(stateDirs) ? stateDirs : []) {
          if (await validDirectory(dir) && !directories.includes(dir)) directories.push(dir);
        }
      }
      if (!directories.length) return null;

      const files = [];
      for (const dir of directories) {
        const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
          if (entry.isFile() && /\.jsonl(?:\.\d+)?$/.test(entry.name) &&
              (entry.name.startsWith('telemetry') || entry.name.startsWith('worker-'))) {
            const generation = /\.jsonl\.(\d+)$/.exec(entry.name);
            files.push({ dir, name: entry.name, base: join(dir, entry.name.replace(/(\.jsonl)\.\d+$/, '$1')),
              generation: Number(generation?.[1] ?? 0) });
          }
        }
      }
      files.sort((a, b) => a.base.localeCompare(b.base) || b.generation - a.generation);
      const numericMaxFiles = Number(maxFiles);
      const fileLimit = Number.isFinite(numericMaxFiles)
        ? Math.max(0, Math.floor(numericMaxFiles)) : TELEMETRY_MAX_FILES;
      const selected = fileLimit ? files.slice(-fileLimit) : [];
      if (!selected.length) return null;

      const parsedFiles = [];
      let latestMtimeMs = 0;
      for (const file of selected) {
        const path = join(file.dir, file.name);
        const fileStat = await lstat(path).catch(() => null);
        if (!fileStat?.isFile() || fileStat.isSymbolicLink()) continue;
        latestMtimeMs = Math.max(latestMtimeMs, fileStat.mtimeMs);
        const signature = `${fileStat.mtimeMs}:${fileStat.size}`;
        let cached = fileCache.get(path);
        if (!cached || cached.signature !== signature) {
          const text = await readTailText(path, maxBytes, fileStat.size).catch(() => '');
          const lines = [];
          for (const line of text.split(/\r?\n/)) if (line.trim()) lines.push(line);
          const parsed = parseTelemetryLines(lines);
          cached = { signature, entries: parsed.entries, corrupt: parsed.corrupt,
            mtimeMs: fileStat.mtimeMs, size: fileStat.size };
        }
        boundedCacheSet(fileCache, path, cached, Math.max(fileLimit, 8));
        parsedFiles.push({ path, ...cached });
      }
      if (!parsedFiles.length) return null;

      const cacheKey = parsedFiles.map(file =>
        `${file.path}:${file.mtimeMs}:${file.size}`).join('\n');
      const at = nowMilliseconds(now);
      const cachedResult = resultCache.get(cacheKey);
      if (cachedResult && cachedResult.at <= at && at < cachedResult.expires) return cachedResult.result;

      const entries = parsedFiles.flatMap(file => file.entries);
      const corrupt = parsedFiles.reduce((sum, file) => sum + file.corrupt, 0);
      const collected = await collectTelemetry({ telemetryRuns: entries, clock: () => at });
      if (!collected.sources.telemetry_runs) {
        boundedCacheSet(resultCache, cacheKey, { result: null, at, expires: Infinity }, 8);
        return null;
      }
      const scorecard = aggregateTelemetryScorecardEntries(entries, corrupt);
      const attempts = entries.map(compactTelemetryAttempt).filter(Boolean);
      const { taskUsage, projectUsage, expires: resourceExpires } = resourceAttribution(attempts, at);
      const d = new Date(at);
      const nextUtcMonthMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
      const expires = Math.min(resourceExpires, nextUtcMonthMs);
      const factoryWindows = computeFactoryScorecardWindows(attempts, at, expires);
      const utcMonth = new Date(at).toISOString().slice(0, 7);
      const result = {
        runs: collected.sources.telemetry_runs,
        attempts: attempts.slice(-128),
        taskUsage, projectUsage,
        factoryWindows,
        monthCost: {
          month: utcMonth,
          api_equivalent_usd: factoryWindows.month.api_equivalent_usd,
          pocket_usd: factoryWindows.month.pocket_usd,
        },
        firstRoundPassRate: collected.portfolio.first_round_pass_rate,
        avgReworkRounds: collected.portfolio.avg_rework_rounds,
        medianWallClockMs: collected.portfolio.median_wall_clock_ms,
        models: scorecard.cells,
        updatedAt: latestMtimeMs
          ? new Date(latestMtimeMs).toISOString()
          : collected.generated_at,
      };
      boundedCacheSet(resultCache, cacheKey, { result, at, expires }, 8);
      return result;
    } catch {
      return null;
    }
  };
}

// --- Hilbert usage.jsonl & Unified Scorecard ----------------------------------

const round2 = value => Number(value.toFixed(2));
const round4 = value => Number(value.toFixed(4));
const SUCCESS_OUTCOMES = new Set(['done', 'completed', 'merged', 'verified', 'deployed']);
const isSuccessOutcome = outcome =>
  typeof outcome === 'string' && SUCCESS_OUTCOMES.has(outcome.trim().toLowerCase());

const INFRA_HOLD_REASON_RE = /^(?:transient_recovery_|worker_idle_timeout|local_error:|mandatory_proof_error:|review_error:|attempt_not_terminal|board_http_|worker_launch_outcome_unknown|spot_)/i;

export function isInfraHoldReason(reason, outcome) {
  const outcomeText = textValue(outcome)?.toLowerCase() ?? null;
  if (outcomeText !== null && SUCCESS_OUTCOMES.has(outcomeText)) return false;
  if (outcomeText === 'lease_lost' || outcomeText === 'working') return true;
  const reasonText = textValue(reason);
  return reasonText !== null && INFRA_HOLD_REASON_RE.test(reasonText);
}

const scorecardObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  ? value : null;

function scorecardModel(raw) {
  const copied = copyModel(raw);
  const key = modelKey(copied);
  if (key === null) return null;
  if (copied.provider === 'pi' && typeof copied.model === 'string' && copied.model.includes('/')) {
    const slash = copied.model.indexOf('/');
    return { provider: copied.model.slice(0, slash), model: copied.model.slice(slash + 1), key };
  }
  return { provider: copied.provider, model: copied.model, key };
}

const addMeasured = (total, value) => measured(value) === null ? total : (total ?? 0) + value;

function usageHasTokenEvidence(usage) {
  return usage !== null && typeof usage === 'object' &&
    [usage.input, usage.output, usage.cached, usage.totalTokens].some(value => measured(value) !== null);
}

function roleUsage(attempt, role) {
  return copyUsage(scorecardObject(attempt?.tokens)?.[role]);
}

function attemptPhases(attempt) {
  return scorecardObject(attempt?.phasesMs) ?? scorecardObject(attempt?.phases_ms) ?? {};
}

function attemptRounds(attempt) {
  return scorecardObject(attempt?.rounds) ?? {};
}

function attemptCost(attempt) {
  const cost = scorecardObject(attempt?.cost);
  const billingMode = textValue(cost?.billing_mode ?? cost?.billingMode)?.toLowerCase() ?? null;
  return {
    apiEquivalentUsd: measured(cost?.api_equivalent_usd ?? cost?.apiEquivalentUsd),
    pocketUsd: billingMode === 'subscription'
      ? 0
      : measured(cost?.pocket_usd ?? cost?.pocketUsd),
  };
}

function criticCost(attempt) {
  const costs = scorecardObject(attempt?.costs);
  // Object-shaped usage can carry an explicitly labeled provider bill; a bare
  // numeric total is a token count and never reaches normalizeCost.
  const usage = scorecardObject(scorecardObject(attempt?.tokens)?.critic);
  return normalizeCost(costs?.critic) ?? normalizeCost(usage);
}

function criticInvoked(attempt, usage, cost) {
  const phases = scorecardObject(attempt?.phasesMs) ?? scorecardObject(attempt?.phases_ms);
  if (phases === null || !Object.hasOwn(phases, 'l2_critic')) return true;
  const rounds = attemptRounds(attempt);
  const phasesStatus = scorecardObject(attempt?.phasesStatus) ?? scorecardObject(attempt?.phases_status);
  return measured(phases.l2_critic) !== null ||
    (measured(rounds.gates?.l2) ?? 0) > 0 ||
    phasesStatus?.l2_critic != null ||
    usageHasTokenEvidence(usage) ||
    cost !== null;
}

function newWorkerAggregate(model) {
  return {
    key: model.key,
    provider: model.provider,
    model: model.model,
    attempts: 0,
    done: 0,
    infraHolds: 0,
    firstPassEligible: 0,
    firstPass: 0,
    rounds: [],
    workerMs: [],
    totalMs: [],
    workerTokensAvailable: false,
    tokens: null,
    apiEquivalentUsd: null,
    pocketUsd: null,
  };
}

function finalizeWorkerAggregate(slot) {
  const effectiveAttempts = slot.attempts - slot.infraHolds;
  const medianWorkerMs = computeMedian(slot.workerMs);
  const medianTotalMs = computeMedian(slot.totalMs);
  return {
    key: slot.key,
    provider: slot.provider,
    model: slot.model,
    attempts: slot.attempts,
    done: slot.done,
    infra_holds: slot.infraHolds,
    raw_done_pct: round2(100 * slot.done / slot.attempts),
    model_success_pct: effectiveAttempts > 0 ? round2(100 * slot.done / effectiveAttempts) : null,
    first_pass_pct: slot.firstPassEligible > 0 ? round2(100 * slot.firstPass / slot.firstPassEligible) : null,
    avg_rounds: slot.rounds.length > 0
      ? round2(slot.rounds.reduce((sum, value) => sum + value, 0) / slot.rounds.length)
      : null,
    median_worker_ms: medianWorkerMs,
    median_total_ms: medianTotalMs,
    worker_tokens_available: slot.workerTokensAvailable,
    tokens: slot.tokens,
    api_equivalent_usd: slot.apiEquivalentUsd === null ? null : round4(slot.apiEquivalentUsd),
    pocket_usd: slot.pocketUsd === null ? null : round4(slot.pocketUsd),
  };
}

function newCriticAggregate(model) {
  return {
    key: model.key,
    provider: model.provider,
    model: model.model,
    reviews: 0,
    l2Rejects: 0,
    l2Ms: [],
    costUsd: null,
    costSamples: 0,
  };
}

function finalizeCriticAggregate(slot) {
  return {
    key: slot.key,
    provider: slot.provider,
    model: slot.model,
    reviews: slot.reviews,
    l2_rejects: slot.l2Rejects,
    l2_reject_pct: slot.reviews > 0 ? round2(100 * slot.l2Rejects / slot.reviews) : null,
    median_l2_ms: computeMedian(slot.l2Ms),
    avg_usd: slot.costSamples > 0 ? round4(slot.costUsd / slot.costSamples) : null,
    total_usd: slot.costUsd === null ? null : round4(slot.costUsd),
  };
}

function attemptOutcomeFacts(attempt) {
  const outcome = textValue(attempt.outcome)?.toLowerCase() ?? null;
  const closed = attempt.open !== true;
  const done = closed && isSuccessOutcome(outcome);
  return {
    outcome,
    closed,
    done,
    infraHold: !done && isInfraHoldReason(textValue(attempt.reason), outcome),
    rounds: attemptRounds(attempt),
    phases: attemptPhases(attempt),
  };
}

function accumulateFirstPass(slot, facts, attempt) {
  if (facts.infraHold || !facts.closed || facts.outcome === null) return;
  if (!facts.done) {
    slot.firstPassEligible += 1;
    return;
  }
  const rework = measured(facts.rounds.rework ?? attempt.reworkRounds ?? attempt.rework_rounds);
  if (rework === null || (rework === 0 && attempt.partial)) return;
  slot.firstPassEligible += 1;
  if (rework === 0) slot.firstPass += 1;
}

function accumulateWorkerMetrics(slot, attempt, facts) {
  const roundsTotal = measured(facts.rounds.total);
  if (roundsTotal !== null) slot.rounds.push(roundsTotal);
  const workerMs = measured(facts.phases.worker);
  if (workerMs !== null) slot.workerMs.push(workerMs);
  const totalMs = measured(attempt.elapsedMs ?? attempt.elapsed_ms ?? facts.phases.total);
  if (totalMs !== null) slot.totalMs.push(totalMs);
  const usage = roleUsage(attempt, 'worker');
  if (usageHasTokenEvidence(usage)) slot.workerTokensAvailable = true;
  const tokens = tokenTotal(usage);
  if (tokens !== null) slot.tokens = (slot.tokens ?? 0) + tokens;
  const cost = attemptCost(attempt);
  slot.apiEquivalentUsd = addMeasured(slot.apiEquivalentUsd, cost.apiEquivalentUsd);
  slot.pocketUsd = addMeasured(slot.pocketUsd, cost.pocketUsd);
}

function accumulateWorkerAttempt(workers, attempt, facts) {
  const workerModel = scorecardModel(scorecardObject(attempt.models)?.worker);
  if (workerModel === null) return;
  const slot = workers.get(workerModel.key) ?? newWorkerAggregate(workerModel);
  slot.attempts += 1;
  if (facts.done) slot.done += 1;
  if (facts.infraHold) slot.infraHolds += 1;
  accumulateFirstPass(slot, facts, attempt);
  accumulateWorkerMetrics(slot, attempt, facts);
  workers.set(workerModel.key, slot);
}

function accumulateCriticMetrics(slot, facts, cost) {
  slot.reviews += 1;
  if ((measured(facts.rounds.gates?.l2) ?? 0) > 0) slot.l2Rejects += 1;
  const l2Ms = measured(facts.phases.l2_critic);
  if (l2Ms !== null) slot.l2Ms.push(l2Ms);
  if (cost === null) return;
  slot.costUsd = (slot.costUsd ?? 0) + cost;
  slot.costSamples += 1;
}

function accumulateCriticAttempt(critics, attempt, facts) {
  const criticModel = scorecardModel(scorecardObject(attempt.models)?.critic);
  if (criticModel === null) return;
  const usage = roleUsage(attempt, 'critic');
  const cost = criticCost(attempt);
  if (!criticInvoked(attempt, usage, cost)) return;
  const slot = critics.get(criticModel.key) ?? newCriticAggregate(criticModel);
  accumulateCriticMetrics(slot, facts, cost);
  critics.set(criticModel.key, slot);
}

const byScorecardVolume = field => (a, b) => (b[field] - a[field]) ||
  (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

export function computeModelScorecard(attempts) {
  const workers = new Map();
  const critics = new Map();
  for (const attempt of Array.isArray(attempts) ? attempts : []) {
    if (scorecardObject(attempt) === null) continue;
    const facts = attemptOutcomeFacts(attempt);
    accumulateWorkerAttempt(workers, attempt, facts);
    accumulateCriticAttempt(critics, attempt, facts);
  }
  return {
    workers: [...workers.values()].map(finalizeWorkerAggregate).sort(byScorecardVolume('attempts')),
    critics: [...critics.values()].map(finalizeCriticAggregate).sort(byScorecardVolume('reviews')),
  };
}

const modelAttemptTime = row => attemptTime(row) ??
  timeValue(row?.ended_at ?? row?.endedAt ?? row?.completed_at ?? row?.completedAt) ??
  timeValue(row?.started_at ?? row?.startedAt ?? row?.created_at ?? row?.createdAt);

function hasModelAttemptTaskId(raw) {
  const id = raw?.taskId ?? raw?.task_id ?? raw?.id;
  return Number.isSafeInteger(id) || (typeof id === 'string' && id.trim().length > 0);
}

function modelScorecardWindowsFromUnique(unique, at) {
  const within = days => unique.filter(a => {
    const ts = modelAttemptTime(a);
    return ts !== null && ts <= at && ts >= at - days * DAY_MS;
  });
  return {
    '24h': computeModelScorecard(within(1)),
    '7d': computeModelScorecard(within(7)),
    all: computeModelScorecard(unique),
  };
}

function computeFactoryByModelWindows(attempts, at) {
  const rows = (Array.isArray(attempts) ? attempts : []).filter(scorecardObject);
  const identified = rows.filter(hasModelAttemptTaskId);
  const anonymous = rows.filter(row => !hasModelAttemptTaskId(row));
  return modelScorecardWindowsFromUnique([...deduplicateAttempts(identified), ...anonymous], at);
}

function cloneModelScorecard(scorecard) {
  return {
    workers: Array.isArray(scorecard?.workers) ? scorecard.workers.map(row => ({ ...row })) : [],
    critics: Array.isArray(scorecard?.critics) ? scorecard.critics.map(row => ({ ...row })) : [],
  };
}

function cloneFactoryByModel(byModel) {
  if (scorecardObject(byModel) === null) return null;
  return {
    '24h': cloneModelScorecard(byModel['24h']),
    '7d': cloneModelScorecard(byModel['7d']),
    all: cloneModelScorecard(byModel.all),
  };
}

function emptyHilbertBucket() {
  return {
    turns: 0,
    tokens: null,
    inputTokens: null,
    outputTokens: null,
    cachedTokens: null,
    pairedInput: 0,
    pairedCached: 0,
    toolCalls: null,
    apiEquivalentUsd: null,
    pocketUsd: null,
  };
}

function addHilbertTurn(bucket, turn) {
  bucket.turns += 1;
  if (turn.total !== null) bucket.tokens = (bucket.tokens ?? 0) + turn.total;
  if (turn.input !== null) bucket.inputTokens = (bucket.inputTokens ?? 0) + turn.input;
  if (turn.output !== null) bucket.outputTokens = (bucket.outputTokens ?? 0) + turn.output;
  if (turn.cached !== null) bucket.cachedTokens = (bucket.cachedTokens ?? 0) + turn.cached;
  if (turn.input !== null && turn.input > 0 && turn.cached !== null && turn.cached <= turn.input) {
    bucket.pairedInput += turn.input;
    bucket.pairedCached += turn.cached;
  }
  if (turn.toolCalls !== null) {
    bucket.toolCalls = (bucket.toolCalls ?? 0) + turn.toolCalls;
  }
  if (turn.apiEquivalentUsd !== null) {
    bucket.apiEquivalentUsd = (bucket.apiEquivalentUsd ?? 0) + turn.apiEquivalentUsd;
  }
  if (turn.pocketUsd !== null) {
    bucket.pocketUsd = (bucket.pocketUsd ?? 0) + turn.pocketUsd;
  }
}

function finalizeHilbertBucket(bucket) {
  if (bucket.turns === 0) {
    return {
      turns: 0,
      tokens: 0,
      input_tokens: 0,
      output_tokens: 0,
      cached_tokens: 0,
      cache_hit_pct: null,
      tool_calls: 0,
      api_equivalent_usd: 0,
      pocket_usd: 0,
    };
  }
  return {
    turns: bucket.turns,
    tokens: bucket.tokens,
    input_tokens: bucket.inputTokens,
    output_tokens: bucket.outputTokens,
    cached_tokens: bucket.cachedTokens,
    cache_hit_pct: bucket.pairedInput > 0 ? round2(bucket.pairedCached / bucket.pairedInput * 100) : null,
    tool_calls: bucket.toolCalls,
    api_equivalent_usd: bucket.apiEquivalentUsd === null ? null : round4(bucket.apiEquivalentUsd),
    pocket_usd: bucket.pocketUsd === null ? null : round4(bucket.pocketUsd),
  };
}

function parseHilbertRow(row) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return null;
  const tsMs = timeValue(row.ts ?? row.timestamp ?? row.ended_at ?? row.started_at);
  if (tsMs === null) return null;
  const provider = textValue(row.provider);
  const model = textValue(row.model);
  const rawIn = measured(row.in ?? row.input ?? row.input_tokens ?? row.prompt_tokens);
  const rawOut = measured(row.out ?? row.output ?? row.output_tokens ?? row.completion_tokens);
  const rawCacheRead = measured(row.cacheRead ?? row.cache_read ?? row.cached ??
    row.cache_read_input_tokens ?? row.cached_tokens);
  const rawTotal = measured(row.total ?? row.total_tokens ?? row.totalTokens);
  const rawToolCount = measured(row.request?.toolCount ?? row.request?.tool_count ??
    row.toolCount ?? row.tool_calls);
  if (!provider && !model && rawIn === null && rawOut === null && rawTotal === null && rawToolCount === null) {
    return null;
  }
  let input = rawIn;
  let cached = rawCacheRead;
  if (rawIn !== null && rawCacheRead !== null &&
      (rawCacheRead > rawIn ||
        (rawTotal !== null && rawCacheRead > 0 && rawIn + (rawOut ?? 0) + rawCacheRead === rawTotal &&
          rawIn + (rawOut ?? 0) !== rawTotal))) {
    input = rawIn + rawCacheRead;
    cached = rawCacheRead;
  }
  const output = rawOut;
  const total = rawTotal ?? (input !== null || output !== null ? (input ?? 0) + (output ?? 0) : null);
  const toolCalls = rawToolCount;

  const explicitCost = row.cost !== null && typeof row.cost === 'object' && !Array.isArray(row.cost) ? row.cost : null;
  const explicitBillingMode = typeof (row.billing_mode ?? row.billingMode ?? explicitCost?.billing_mode) === 'string'
    ? String(row.billing_mode ?? row.billingMode ?? explicitCost?.billing_mode).trim().toLowerCase()
    : null;
  const billingModes = explicitBillingMode === 'subscription' || explicitBillingMode === 'metered_api'
    ? { assistant: explicitBillingMode }
    : null;
  const modelSpec = provider || model ? { provider: provider ?? '', model: model ?? '' } : null;
  const usageSpec = input !== null || output !== null || cached !== null ? { input, output, cached } : null;
  const dual = estimateDualCost({
    models: modelSpec ? { assistant: modelSpec } : {},
    tokens: usageSpec ? { assistant: usageSpec } : {},
    costUsd: normalizeCost(row),
    billingModes,
  });
  const apiEquivalentUsd = measured(explicitCost?.api_equivalent_usd ?? explicitCost?.apiEquivalentUsd) ??
    measured(dual?.api_equivalent_usd);
  const pocketUsd = explicitBillingMode === 'subscription'
    ? 0
    : (measured(explicitCost?.pocket_usd ?? explicitCost?.pocketUsd) ?? measured(dual?.pocket_usd));

  return {
    tsMs,
    input,
    output,
    cached,
    total,
    toolCalls,
    apiEquivalentUsd,
    pocketUsd,
  };
}

// Parse Hilbert usage.jsonl lines into 24h, 7d, and current-UTC-month buckets.
// Future timestamps beyond nowMs are excluded; corrupt lines are counted and skipped.
export function parseHilbertUsageLines(lines, nowMs = Date.now()) {
  const at = nowMilliseconds(nowMs);
  const utcMonth = new Date(at).toISOString().slice(0, 7);
  const bucket24h = emptyHilbertBucket();
  const bucket7d = emptyHilbertBucket();
  const bucketMonth = emptyHilbertBucket();
  let turns = 0;
  let corrupt = 0;
  let latestTsMs = null;

  const list = Array.isArray(lines)
    ? lines
    : (typeof lines === 'string' ? lines.split(/\r?\n/) : []);
  for (const line of list) {
    if (typeof line !== 'string' || !line.trim()) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      corrupt += 1;
      continue;
    }
    const turn = parseHilbertRow(parsed);
    if (!turn) continue;
    turns += 1;
    if (turn.tsMs <= at && (latestTsMs === null || turn.tsMs > latestTsMs)) {
      latestTsMs = turn.tsMs;
    }
    if (turn.tsMs > at) continue;
    if (turn.tsMs >= at - DAY_MS) addHilbertTurn(bucket24h, turn);
    if (turn.tsMs >= at - 7 * DAY_MS) addHilbertTurn(bucket7d, turn);
    if (new Date(turn.tsMs).toISOString().slice(0, 7) === utcMonth) {
      addHilbertTurn(bucketMonth, turn);
    }
  }

  return {
    turns,
    corrupt,
    '24h': finalizeHilbertBucket(bucket24h),
    '7d': finalizeHilbertBucket(bucket7d),
    month: { month: utcMonth, ...finalizeHilbertBucket(bucketMonth) },
    updatedAt: latestTsMs !== null ? new Date(latestTsMs).toISOString() : null,
  };
}

// Bounded, symlink-rejecting tail reader for optional Hilbert usage.jsonl.
// Returns null when absent, symlinked, non-regular, empty, or without valid turns.
export function createHilbertTelemetryProvider({
  hilbertUsagePath,
  maxBytes = HILBERT_USAGE_MAX_BYTES,
  now = () => Date.now(),
} = {}) {
  let cached = null;
  return async () => {
    const envHilbert = typeof process.env.DF_HILBERT_USAGE_PATH === 'string' &&
      process.env.DF_HILBERT_USAGE_PATH.trim()
      ? process.env.DF_HILBERT_USAGE_PATH.trim()
      : null;
    const resolvedPath = hilbertUsagePath === null || hilbertUsagePath === ''
      ? null
      : (hilbertUsagePath ?? envHilbert ?? DEFAULT_HILBERT_USAGE_PATH);
    if (typeof resolvedPath !== 'string' || !resolvedPath) return null;
    const lst = await lstat(resolvedPath).catch(() => null);
    if (!lst || lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0) return null;
    let fd = null;
    try {
      fd = await open(resolvedPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const st = await fd.stat();
      if (!st.isFile() || st.size <= 0) return null;
      const numericMax = Number(maxBytes);
      const byteLimit = Number.isFinite(numericMax) && numericMax > 0
        ? Math.floor(numericMax)
        : HILBERT_USAGE_MAX_BYTES;
      const signature = `${resolvedPath}:${st.mtimeMs}:${st.size}:${byteLimit}`;
      let lines;
      if (cached && cached.signature === signature) {
        lines = cached.lines;
      } else {
        const start = Math.max(0, st.size - byteLimit);
        const readFrom = start > 0 ? start - 1 : 0;
        const length = st.size - readFrom;
        const buf = Buffer.alloc(length);
        let offset = 0;
        while (offset < length) {
          const { bytesRead } = await fd.read(buf, offset, length - offset, readFrom + offset);
          if (bytesRead <= 0) break;
          offset += bytesRead;
        }
        let slice = buf.subarray(0, offset);
        let text = '';
        if (start > 0) {
          const precededByNewline = slice[0] === 10;
          slice = slice.subarray(1);
          text = slice.toString('utf8');
          if (!precededByNewline) {
            const firstBreak = /\r?\n/.exec(text);
            text = firstBreak ? text.slice(firstBreak.index + firstBreak[0].length) : '';
          }
        } else {
          text = slice.toString('utf8');
        }
        lines = text.split(/\r?\n/).filter(line => line.trim());
        cached = { signature, lines };
      }
      const at = nowMilliseconds(now);
      const parsed = parseHilbertUsageLines(lines, at);
      if (parsed.turns === 0) return null;
      return {
        ...parsed,
        updatedAt: parsed.updatedAt ?? new Date(st.mtimeMs).toISOString(),
      };
    } catch {
      return null;
    } finally {
      await fd?.close().catch(() => {});
    }
  };
}

function normalizeScorecardAttempt(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.taskId !== undefined && raw.models !== undefined && raw.tokens !== undefined && raw.cost !== undefined) {
    return raw;
  }
  return compactTelemetryAttempt(raw);
}

function deduplicateAttempts(attempts) {
  const groups = new Map();
  const anonymous = [];
  for (const raw of Array.isArray(attempts) ? attempts : []) {
    const attempt = normalizeScorecardAttempt(raw);
    if (!attempt) continue;
    if (attempt.attemptId || attempt.epoch !== null) {
      const key = JSON.stringify([attempt.taskId, attempt.attemptId ?? null, attempt.epoch ?? null]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(attempt);
    } else {
      anonymous.push(attempt);
    }
  }
  const unique = [];
  for (const copies of groups.values()) {
    const repos = copies.map(r => canonicalProjectForTask(r));
    const named = new Set(repos.filter(repo => repo !== 'unassigned'));
    const latest = new Map();
    copies.forEach((r, i) => {
      const repo = repos[i] === 'unassigned' && named.size === 1 ? [...named][0] : repos[i];
      const prev = latest.get(repo);
      if (!prev || (attemptTime(r) ?? -Infinity) >= (attemptTime(prev) ?? -Infinity)) {
        latest.set(repo, r);
      }
    });
    for (const [repo, r] of latest.entries()) {
      unique.push(repo !== 'unassigned' && canonicalProjectForTask(r) === 'unassigned'
        ? { ...r, repoId: repo }
        : r);
    }
  }
  return [...unique, ...anonymous];
}

function summarizeFactoryWindow(attempts) {
  if (!attempts.length) {
    return {
      attempts: 0,
      merged: 0,
      first_pass_pct: null,
      avg_rounds: null,
      median_duration_ms: null,
      tokens: 0,
      input_tokens: 0,
      output_tokens: 0,
      cached_tokens: 0,
      cache_hit_pct: null,
      api_equivalent_usd: 0,
      pocket_usd: 0,
    };
  }
  const mergedTaskIds = new Set();
  let anonymousMerged = 0;
  let firstPassEligible = 0;
  let firstPassCount = 0;
  const roundCounts = [];
  const durations = [];
  let totalTokens = null;
  let inputTokens = null;
  let outputTokens = null;
  let cachedTokens = null;
  const roleUsages = [];
  let apiEquivalentUsd = null;
  let pocketUsd = null;

  for (const a of attempts) {
    const closed = a.open !== true;
    const success = isSuccessOutcome(a.outcome);
    if (closed && a.outcome) {
      if (success) {
        if (a.taskId) mergedTaskIds.add(JSON.stringify([canonicalProjectForTask(a), a.taskId]));
        else anonymousMerged += 1;
        const rework = measured(a.rounds?.rework ?? a.reworkRounds);
        // Require measured rework evidence for success attempts; a partial window
        // can prove rework (> 0), but not its absence.
        if (rework !== null && (rework > 0 || !a.partial)) {
          firstPassEligible += 1;
          if (rework === 0) firstPassCount += 1;
        }
      } else {
        firstPassEligible += 1;
      }
    }
    const roundsTotal = measured(a.rounds?.total);
    if (roundsTotal !== null) roundCounts.push(roundsTotal);
    const dur = measured(a.elapsedMs ?? a.phasesMs?.total);
    if (dur !== null) durations.push(dur);

    for (const role of SCORE_ROLES) {
      const usage = a.tokens?.[role];
      if (!usage || typeof usage !== 'object') continue;
      roleUsages.push(usage);
      const tok = tokenTotal(usage);
      if (tok !== null) totalTokens = (totalTokens ?? 0) + tok;
      if (measured(usage.input) !== null) inputTokens = (inputTokens ?? 0) + usage.input;
      if (measured(usage.output) !== null) outputTokens = (outputTokens ?? 0) + usage.output;
      if (measured(usage.cached) !== null) cachedTokens = (cachedTokens ?? 0) + usage.cached;
    }

    const cost = a.cost;
    if (cost && typeof cost === 'object') {
      const apiEq = measured(cost.api_equivalent_usd ?? cost.apiEquivalentUsd);
      const pocket = cost.billing_mode === 'subscription'
        ? 0
        : measured(cost.pocket_usd ?? cost.pocketUsd);
      if (apiEq !== null) apiEquivalentUsd = (apiEquivalentUsd ?? 0) + apiEq;
      if (pocket !== null) pocketUsd = (pocketUsd ?? 0) + pocket;
    }
  }

  const cacheHit = cachePercentage(roleUsages);
  const medianDuration = computeMedian(durations);
  return {
    attempts: attempts.length,
    merged: mergedTaskIds.size + anonymousMerged,
    first_pass_pct: firstPassEligible > 0 ? round2(firstPassCount / firstPassEligible * 100) : null,
    avg_rounds: roundCounts.length > 0
      ? round2(roundCounts.reduce((sum, n) => sum + n, 0) / roundCounts.length)
      : null,
    median_duration_ms: medianDuration === null ? null : Math.round(medianDuration),
    tokens: totalTokens,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cached_tokens: cachedTokens,
    cache_hit_pct: cacheHit === null ? null : round2(cacheHit),
    api_equivalent_usd: apiEquivalentUsd === null ? null : round4(apiEquivalentUsd),
    pocket_usd: pocketUsd === null ? null : round4(pocketUsd),
  };
}

function computeFactoryScorecardWindows(attempts, at, expires = at + 1000) {
  const unique = deduplicateAttempts(attempts);
  const utcMonth = new Date(at).toISOString().slice(0, 7);
  const within = days => unique.filter(a => {
    const ts = attemptTime(a);
    return ts !== null && ts <= at && ts >= at - days * DAY_MS;
  });
  const inMonth = unique.filter(a => {
    const ts = attemptTime(a);
    return ts !== null && ts <= at && new Date(ts).toISOString().slice(0, 7) === utcMonth;
  });
  return {
    at,
    expires,
    '24h': summarizeFactoryWindow(within(1)),
    '7d': summarizeFactoryWindow(within(7)),
    month: summarizeFactoryWindow(inMonth),
    byModel: computeFactoryByModelWindows(attempts, at),
  };
}

function cloneHilbertWindow(win) {
  if (win === null || typeof win !== 'object' || Array.isArray(win)) return null;
  return {
    turns: measured(win.turns) ?? 0,
    tokens: measured(win.tokens),
    input_tokens: measured(win.input_tokens),
    output_tokens: measured(win.output_tokens),
    cached_tokens: measured(win.cached_tokens),
    cache_hit_pct: measured(win.cache_hit_pct),
    tool_calls: measured(win.tool_calls),
    api_equivalent_usd: measured(win.api_equivalent_usd),
    pocket_usd: measured(win.pocket_usd),
  };
}

function combineWindowTotals(factoryWin, hilbertWin) {
  if (!factoryWin && !hilbertWin) return null;
  const sumOrNull = (a, b) => {
    const x = measured(a);
    const y = measured(b);
    if (x === null && y === null) return null;
    return (x ?? 0) + (y ?? 0);
  };
  const api = sumOrNull(factoryWin?.api_equivalent_usd, hilbertWin?.api_equivalent_usd);
  const pocket = sumOrNull(factoryWin?.pocket_usd, hilbertWin?.pocket_usd);
  return {
    tokens: sumOrNull(factoryWin?.tokens, hilbertWin?.tokens),
    api_equivalent_usd: api === null ? null : round4(api),
    pocket_usd: pocket === null ? null : round4(pocket),
  };
}

function precomputedFactoryExpires(precomputed) {
  if (Number.isFinite(precomputed?.expires)) return precomputed.expires;
  return Number.isFinite(precomputed?.at) ? precomputed.at + 1000 : -Infinity;
}

function usablePrecomputedFactoryWindows(precomputed, at) {
  if (scorecardObject(precomputed) === null) return false;
  return Number.isFinite(precomputed.at) &&
    at >= precomputed.at &&
    at < precomputedFactoryExpires(precomputed) &&
    Boolean(precomputed['24h']) &&
    Boolean(precomputed['7d']);
}

function precomputedFactoryScorecard(precomputed, attempts, at) {
  return {
    '24h': { ...precomputed['24h'] },
    '7d': { ...precomputed['7d'] },
    byModel: cloneFactoryByModel(precomputed.byModel) ??
      computeFactoryByModelWindows(attempts ?? [], at),
  };
}

function buildFactoryScorecard(telemetry, at) {
  if (scorecardObject(telemetry) === null) return null;
  const precomputed = telemetry.factoryWindows;
  if (usablePrecomputedFactoryWindows(precomputed, at)) {
    return precomputedFactoryScorecard(precomputed, telemetry.attempts, at);
  }
  const windows = computeFactoryScorecardWindows(telemetry.attempts ?? [], at);
  return { '24h': windows['24h'], '7d': windows['7d'], byModel: windows.byModel };
}

function buildHilbertScorecard(hilbertTelemetry) {
  if (scorecardObject(hilbertTelemetry) === null) return null;
  const w24 = cloneHilbertWindow(hilbertTelemetry['24h']);
  const w7d = cloneHilbertWindow(hilbertTelemetry['7d']);
  if (!w24 && !w7d) return null;
  return { '24h': w24, '7d': w7d };
}

// Pure unified Factory + Hilbert scorecard across 24h and 7d rolling windows.
export function buildUnifiedScorecard({ telemetry = null, hilbertTelemetry = null, now = () => Date.now() } = {}) {
  const at = nowMilliseconds(now);
  const factory = buildFactoryScorecard(telemetry, at);
  const hilbert = buildHilbertScorecard(hilbertTelemetry);
  return {
    generated_at: new Date(at).toISOString(),
    factory,
    hilbert,
    combined: {
      '24h': combineWindowTotals(factory?.['24h'], hilbert?.['24h']),
      '7d': combineWindowTotals(factory?.['7d'], hilbert?.['7d']),
    },
  };
}

// --- fleet telemetry -----------------------------------------------------------

export const FLEET_STALE_MS = 900_000;
export const FLEET_MAX_FILE_BYTES = 64 * 1024;
const FLEET_NUMERIC_FIELDS = ['uptimeSec', 'cpuCores', 'load1m', 'memTotalMb',
  'memUsedMb', 'memPct', 'diskTotalGb', 'diskUsedGb', 'diskPct'];

const nowMilliseconds = now => {
  const value = typeof now === 'function' ? now() : now;
  if (value instanceof Date) return value.getTime();
  return timeValue(value) ?? Date.now();
};

const roundMetric = value => Number(value.toFixed(4));

// Normalize one collector record. Records with missing, non-finite, negative,
// or semantically impossible core fields are observation noise and are dropped
// by the caller; a partial host object must never become a confident metric.
export function normalizeFleetHost(raw, nowMs = Date.now()) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const host = textValue(raw.host);
  if (!host || typeof raw.ts !== 'string' || !raw.ts.trim()) return null;
  const tsMs = timeValue(raw.ts);
  if (tsMs === null) return null;
  const metrics = {};
  for (const field of FLEET_NUMERIC_FIELDS) {
    const value = finiteNumber(raw[field]);
    if (value === null || value < 0) return null;
    metrics[field] = value;
  }
  if (!Number.isSafeInteger(metrics.cpuCores) || metrics.cpuCores <= 0 ||
      metrics.memTotalMb <= 0 || metrics.diskTotalGb <= 0) return null;
  if (metrics.memPct > 100 || metrics.diskPct > 100) return null;
  if (metrics.memUsedMb > metrics.memTotalMb || metrics.diskUsedGb > metrics.diskTotalGb) return null;

  const ageMs = nowMs - tsMs;
  const ageSec = Math.floor(ageMs / 1000);
  const stale = ageMs > FLEET_STALE_MS;
  const loadThreshold = metrics.cpuCores * 1.5;
  const alerts = [];
  if (metrics.memPct >= 85) alerts.push(`memory usage ${metrics.memPct}% >= 85%`);
  if (metrics.diskPct >= 85) alerts.push(`disk usage ${metrics.diskPct}% >= 85%`);
  if (metrics.load1m >= loadThreshold) {
    alerts.push(`load1m ${metrics.load1m} >= ${roundMetric(loadThreshold)} (cpuCores * 1.5)`);
  }
  if (stale) alerts.push(`host telemetry stale: age ${ageSec}s > 900s`);

  return {
    host,
    ts: textValue(raw.ts) ?? new Date(tsMs).toISOString(),
    ageSec,
    stale,
    uptimeSec: metrics.uptimeSec,
    cpuCores: metrics.cpuCores,
    load1m: metrics.load1m,
    memTotalMb: metrics.memTotalMb,
    memUsedMb: metrics.memUsedMb,
    memPct: metrics.memPct,
    diskTotalGb: metrics.diskTotalGb,
    diskUsedGb: metrics.diskUsedGb,
    diskPct: metrics.diskPct,
    alerts,
  };
}

// Read bounded regular *.json files only. Missing directories, symlinks,
// malformed JSON, oversized files, and filesystem races all degrade to skipped
// records because fleet telemetry is observational, never a control-plane input.
export async function readFleetTelemetryFiles(fleetDir, {
  maxFileBytes = FLEET_MAX_FILE_BYTES } = {}) {
  if (typeof fleetDir !== 'string' || !fleetDir) return [];
  const dirStat = await lstat(fleetDir).catch(() => null);
  if (!dirStat?.isDirectory() || dirStat.isSymbolicLink()) return [];
  const entries = await readdir(fleetDir, { withFileTypes: true }).catch(() => []);
  const names = entries
    .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
    .map(entry => entry.name)
    .sort();
  const records = [];
  for (const name of names) {
    const path = join(fleetDir, name);
    const fileStat = await lstat(path).catch(() => null);
    if (!fileStat?.isFile() || fileStat.isSymbolicLink() || fileStat.size > maxFileBytes) continue;
    try {
      records.push(JSON.parse(await readFile(path, 'utf8')));
    } catch { /* malformed host snapshot is ignored */ }
  }
  return records;
}

export function createFleetHostsProvider({ fleetDir = null, now = () => Date.now(),
  maxFileBytes = FLEET_MAX_FILE_BYTES } = {}) {
  return async () => {
    const nowMs = nowMilliseconds(now);
    const records = await readFleetTelemetryFiles(fleetDir, { maxFileBytes });
    return records
      .map(record => normalizeFleetHost(record, nowMs))
      .filter(Boolean)
      .sort((a, b) => a.host.localeCompare(b.host));
  };
}

function hostFleetAnomalies(host) {
  const anomalies = [];
  const push = (kind, message, metric, threshold) => anomalies.push({
    kind, severity: 'warn', host: host.host, message, metric, threshold });
  if (host.memPct >= 85) {
    push('memory_pressure', `${host.host}: memory usage ${host.memPct}% >= 85%`, host.memPct, 85);
  }
  if (host.diskPct >= 85) {
    push('disk_pressure', `${host.host}: disk usage ${host.diskPct}% >= 85%`, host.diskPct, 85);
  }
  const loadThreshold = roundMetric(host.cpuCores * 1.5);
  if (host.load1m >= host.cpuCores * 1.5) {
    push('load_pressure', `${host.host}: load1m ${host.load1m} >= ${loadThreshold}`,
      host.load1m, loadThreshold);
  }
  if (host.stale) {
    push('host_stale', `${host.host}: telemetry age ${host.ageSec}s exceeds 900s`,
      host.ageSec, 900);
  }
  return anomalies;
}

function liveFactoryBurnRate(activeTrees, telemetry) {
  const direct = firstNumber(telemetry?.burnRatePerHrUsd, telemetry?.hourlyBurnUsd,
    telemetry?.liveFactory?.burnRatePerHrUsd, telemetry?.liveFactoryBurnRatePerHrUsd);
  if (direct !== null && direct >= 0) return roundMetric(direct);
  const liveTrees = (Array.isArray(activeTrees) ? activeTrees : [])
    .filter(tree => ['running', 'rework'].includes(tree?.status));
  return roundMetric(liveTrees.reduce((sum, tree) =>
    sum + (finiteNumber(tree?.burnRatePerHr) ?? 0), 0));
}

function recentReworkStats(telemetry) {
  const attempts = Array.isArray(telemetry?.attempts) ? telemetry.attempts : [];
  const runCount = finiteNumber(telemetry?.runs) ?? attempts.length;
  if (runCount < 3) return null;
  const direct = firstNumber(telemetry?.reworkRatio, telemetry?.reworkRate,
    telemetry?.rework_rate, telemetry?.recentReworkRatio);
  if (direct !== null && direct >= 0 && direct <= 1) return { ratio: direct, runCount };
  let evaluatedRuns = 0;
  let reworkedRuns = 0;
  for (const attempt of attempts.slice(-32)) {
    const rework = finiteNumber(attempt?.rounds?.rework);
    if (rework === null) continue;
    evaluatedRuns += 1;
    if (rework > 0) reworkedRuns += 1;
  }
  if (evaluatedRuns < 3) return null;
  return { ratio: reworkedRuns / evaluatedRuns, runCount: evaluatedRuns };
}

// Pure fleet/cost anomaly composition, kept separate from filesystem reads so
// boundary values and repeated invocation are deterministic under test.
export function buildFleetTelemetry({ hosts = [], telemetry = null, activeTrees = [] } = {}) {
  const normalizedHosts = (Array.isArray(hosts) ? hosts : [])
    .filter(host => host !== null && typeof host === 'object')
    .sort((a, b) => String(a.host ?? '').localeCompare(String(b.host ?? '')));
  const anomalies = normalizedHosts.flatMap(hostFleetAnomalies);

  const hourlyBurnUsd = liveFactoryBurnRate(activeTrees, telemetry);
  if (hourlyBurnUsd !== null && hourlyBurnUsd > 2.0) {
    anomalies.push({ kind: 'burn_rate_high', severity: 'bad', host: null,
      message: `factory burn rate $${hourlyBurnUsd}/h exceeds $2/h`,
      metric: hourlyBurnUsd, threshold: 2.0 });
  }

  const rework = recentReworkStats(telemetry);
  if (rework && rework.ratio > 0.5) {
    const ratio = roundMetric(rework.ratio);
    anomalies.push({ kind: 'high_rework_rate', severity: 'warn', host: null,
      message: `recent telemetry rework ratio ${ratio} exceeds 0.5 across ${rework.runCount} runs`,
      metric: ratio, threshold: 0.5 });
  }

  return {
    hosts: normalizedHosts,
    anomalies,
    summary: {
      hostCount: normalizedHosts.length,
      healthyCount: normalizedHosts.filter(host => Array.isArray(host.alerts) && host.alerts.length === 0).length,
      alertCount: anomalies.length,
      hourlyBurnUsd,
      projectedDailyUsd: hourlyBurnUsd === null ? null : roundMetric(hourlyBurnUsd * 24),
    },
  };
}

// --- чтение хвоста events.ndjson ----------------------------------------------

export const EVENTS_TAIL_CHUNK_BYTES = 64 * 1024;
export const EVENTS_TAIL_MAX_BYTES_PER_FILE = 4 * 1024 * 1024;

function eventFileGeneration(name) {
  if (name === 'events.ndjson') return 0;
  const rotated = /^events\.(\d+)\.ndjson$/.exec(name);
  if (rotated) return Number(rotated[1]);
  return /^events(?:\..+)?\.ndjson$/.test(name) ? Number.MAX_SAFE_INTEGER : null;
}

function countNewlines(buffer) {
  let count = 0;
  for (const byte of buffer) if (byte === 10) count += 1;
  return count;
}

// Читает только хвост файла bounded chunks с конца к началу. Первый фрагмент
// в середине файла всегда отбрасывается как потенциально неполная строка;
// чтение останавливается, как только набрано достаточно завершённых строк,
// либо по жёсткому байтовому потолку. Ротированный журнал объёмом сотни MiB
// никогда не загружается в память целиком.
async function readNdjsonTailLines(path, needed, {
  chunkBytes = EVENTS_TAIL_CHUNK_BYTES,
  maxBytes = EVENTS_TAIL_MAX_BYTES_PER_FILE,
} = {}) {
  if (!Number.isSafeInteger(needed) || needed <= 0) return [];
  const handle = await open(path, 'r').catch(() => null);
  if (!handle) return [];
  try {
    const st = await handle.stat().catch(() => null);
    if (!st?.isFile() || st.size <= 0) return [];
    const chunkLimit = Math.max(1024, Math.floor(chunkBytes));
    const byteLimit = Math.max(chunkLimit, Math.floor(maxBytes));
    let position = st.size;
    let scanned = 0;
    let newlineCount = 0;
    const parts = [];
    while (position > 0 && scanned < byteLimit && newlineCount <= needed) {
      const amount = Math.min(chunkLimit, position, byteLimit - scanned);
      position -= amount;
      const buffer = Buffer.alloc(amount);
      const { bytesRead } = await handle.read(buffer, 0, amount, position);
      if (bytesRead <= 0) break;
      const chunk = bytesRead === amount ? buffer : buffer.subarray(0, bytesRead);
      parts.unshift(chunk);
      scanned += bytesRead;
      newlineCount += countNewlines(chunk);
    }
    let text = Buffer.concat(parts).toString('utf8');
    if (position > 0) {
      const firstBreak = /\r?\n/.exec(text);
      if (!firstBreak) return [];
      text = text.slice(firstBreak.index + firstBreak[0].length);
    }
    return text.split(/\r?\n/).filter(line => line.trim()).slice(-needed);
  } finally {
    await handle.close().catch(() => {});
  }
}

async function listEventFilesNewestFirst(dir) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const files = [];
  for (const entry of entries) {
    const generation = eventFileGeneration(entry.name);
    if (generation === null) continue;
    const path = join(dir, entry.name);
    const st = await lstat(path).catch(() => null);
    if (!st?.isFile() || st.isSymbolicLink()) continue;
    files.push({ path, generation, name: entry.name });
  }
  files.sort((a, b) => a.generation - b.generation || a.name.localeCompare(b.name));
  return files.map(file => file.path);
}

export async function readEventsTail(stateDirs, limit) {
  const cap = Math.max(0, Math.floor(limit));
  if (!cap) return [];
  const events = [];
  for (const dir of Array.isArray(stateDirs) ? stateDirs : []) {
    const collected = [];
    for (const path of await listEventFilesNewestFirst(dir)) {
      if (collected.length >= cap) break;
      const fileEvents = [];
      for (const line of await readNdjsonTailLines(path, cap - collected.length)) {
        try {
          const event = JSON.parse(line);
          if (event && typeof event === 'object' && !Array.isArray(event)) fileEvents.push(event);
        } catch { /* пропуск битой строки */ }
      }
      // Файлы обходятся newest→oldest только ради раннего stop; в журнале
      // события остаются в хронологическом порядке даже без ts.
      collected.unshift(...fileEvents);
    }
    events.push(...collected);
  }
  events.sort((a, b) => String(a.ts ?? '').localeCompare(String(b.ts ?? '')));
  return events.slice(-cap);
}

// Read-only провайдер модельного реестра. Любая ошибка конфигурации —
// fail-open для Control Room: snapshot живёт, но видит явный models.ok=false.
export function createModelsProvider({ catalogPath, policyPath, configDir, now, quotas } = {}) {
  return async () => {
    try {
      const at = typeof now === 'function' ? now() : now ?? new Date();
      const registry = await loadModelRegistry({ catalogPath, policyPath, configDir, now: at });
      return { ok: true, ...registrySnapshot(registry, { now: at, quotas }) };
    } catch (error) {
      return { ok: false, error: sanitizeTerminalText(error.message) };
    }
  };
}

const TREE_STAGE_ORDER = ['l1_local', 'tamper', 'scope_fence', 'l2_critic', 'arbiter'];
const ACTIVE_TREE_STATES = new Set(['claimed', 'working', 'blocked', 'awaiting_answer', 'hold',
  'completed', 'done']);

function canonicalStageKind(raw) {
  const value = String(raw ?? '').toLowerCase();
  if (!value) return null;
  if (value.includes('scope')) return 'scope_fence';
  if (value.includes('tamper')) return 'tamper';
  if (value.includes('arbiter') || value.includes('arbitr')) return 'arbiter';
  if (value.includes('l2') || value.includes('critic') || value.includes('review')) return 'l2_critic';
  if (value.includes('l1') || value.includes('local') || value.includes('docker')) return 'l1_local';
  return null;
}

function eventTime(event, fallback = 0) {
  return timeValue(event?.ts) ?? (Number.isSafeInteger(event?.seq) ? event.seq : fallback);
}

function latestEvent(events) {
  return events.length ? events[events.length - 1] : null;
}

function eventModelParts(raw) {
  const model = copyModel(raw);
  return model;
}

function stageVerdictStatus(value) {
  const verdict = String(value ?? '').trim().toLowerCase();
  if (!verdict) return null;
  if (['pass', 'passed', 'ok', 'success', 'done', 'completed'].includes(verdict)) return 'pass';
  if (['skip', 'skipped', 'not_applicable', 'disabled'].includes(verdict)) return 'skipped';
  if (['fail', 'failed', 'rework', 'blocked', 'hold', 'error'].includes(verdict)) return 'fail';
  if (['running', 'started', 'pending'].includes(verdict)) return verdict;
  return null;
}

const FAILED_ATTEMPT_OUTCOMES = new Set(['hold', 'fail', 'failed', 'error', 'provider_error',
  'crashed', 'timeout', 'aborted', 'uncertain', 'lease_lost', 'rework']);

function telemetryFailedStages(telemetry) {
  const failed = new Set();
  const outcome = String(telemetry?.outcome ?? '').trim().toLowerCase();
  if (!FAILED_ATTEMPT_OUTCOMES.has(outcome) &&
      !/(hold|fail|error|crash|timeout|abort|uncertain|lease_lost|rework|blocked|needs_input)/.test(outcome)) return failed;
  const add = raw => {
    const kind = canonicalStageKind(raw);
    if (kind) failed.add(kind);
  };
  for (const key of Object.keys(telemetry?.phaseFailures ?? {})) add(key);
  for (const key of Object.keys(telemetry?.rounds?.gates ?? {})) add(key);
  const reason = String(telemetry?.reason ?? '').toLowerCase();
  if (/review|critic|\bl2\b/.test(reason)) failed.add('l2_critic');
  if (/local_checks|\bl1\b/.test(reason)) failed.add('l1_local');
  if (/tamper/.test(reason)) failed.add('tamper');
  if (/scope/.test(reason)) failed.add('scope_fence');
  if (/arbiter|arbitration/.test(reason)) failed.add('arbiter');
  return failed;
}

function buildStageNodes(events, telemetry, nowMs) {
  const nodes = new Map(TREE_STAGE_ORDER.map(kind => [kind, {
    kind, status: 'pending', model: null, round: null, elapsedMs: null, reason: null,
  }]));
  const telemetryPhases = telemetry?.phasesMs ?? {};
  const telemetryHasAttempt = telemetry !== null && telemetry !== undefined;
  const telemetryFailures = telemetryFailedStages(telemetry);
  for (const kind of ['l1_local', 'tamper', 'l2_critic', 'arbiter']) {
    if (!Object.hasOwn(telemetryPhases, kind)) continue;
    const node = nodes.get(kind);
    const elapsed = finiteNumber(telemetryPhases[kind]);
    if (elapsed !== null) {
      node.status = telemetryFailures.has(kind) ? 'fail' : 'pass';
      node.elapsedMs = elapsed;
      if (telemetryFailures.has(kind)) node.reason = textValue(telemetry?.reason);
    } else if (telemetryHasAttempt) {
      node.status = telemetryFailures.has(kind) ? 'fail' : 'skipped';
    }
  }
  const gateRound = (node, keys) => {
    const gates = telemetry?.rounds?.gates ?? {};
    for (const key of keys) {
      const value = finiteNumber(gates[key]);
      if (value !== null) node.round = value;
    }
  };
  gateRound(nodes.get('l1_local'), ['l1', 'l1_local', 'local']);
  gateRound(nodes.get('tamper'), ['tamper']);
  gateRound(nodes.get('scope_fence'), ['scope', 'scope_fence']);
  gateRound(nodes.get('l2_critic'), ['l2', 'l2_critic', 'critic']);
  gateRound(nodes.get('arbiter'), ['arbiter', 'arbitration']);
  if (!nodes.get('arbiter').round) {
    nodes.get('arbiter').round = finiteNumber(telemetry?.rounds?.arbitration);
  }
  const criticModel = telemetry?.models?.critic?.model ?? null;
  const arbiterModel = telemetry?.models?.arbiter?.model ?? null;
  if (criticModel) nodes.get('l2_critic').model = criticModel;
  if (arbiterModel) nodes.get('arbiter').model = arbiterModel;

  const started = new Map();
  for (const event of events) {
    if (String(event?.kind ?? '').toLowerCase() === 'adaptive_gate_decision') continue;
    const detail = event?.detail !== null && typeof event?.detail === 'object' ? event.detail : {};
    const kind = [detail.stage, detail.kind, event.role, event.phase, event.kind]
      .map(canonicalStageKind).find(value => value !== null) ?? null;
    if (!kind) continue;
    const node = nodes.get(kind);
    const at = eventTime(event);
    const eventKind = String(event.kind ?? '').toLowerCase();
    const explicit = stageVerdictStatus(detail.status ?? detail.verdict ?? detail.outcome ?? event.reason);
    if (event.model) {
      const model = eventModelParts(event.model).model;
      if (model) node.model = model;
    }
    if (Number.isFinite(event.round)) node.round = event.round;
    if (event.reason) node.reason = textValue(event.reason);
    if (detail.reason) node.reason = textValue(detail.reason);
    if (eventKind.includes('started') || eventKind.includes('start')) {
      started.set(kind, at);
      node.status = 'running';
      node.elapsedMs = Math.max(0, nowMs - at);
    } else if (eventKind.includes('completed') || eventKind.includes('finished') || explicit) {
      node.status = explicit ?? (eventKind.includes('completed') ? 'pass' : 'running');
      const began = started.get(kind);
      if (began !== undefined && at >= began) node.elapsedMs = at - began;
      if (detail.verdict) node.reason = textValue(detail.verdict);
    } else if (event.phase === kind || eventKind === kind) {
      node.status = explicit ?? 'running';
      node.elapsedMs = Math.max(0, nowMs - at);
    }
  }
  return TREE_STAGE_ORDER.map(kind => nodes.get(kind));
}

function threadMatchesTask(thread, taskId, threadId) {
  if (!thread || typeof thread !== 'object') return false;
  if (threadId && [thread.id, thread.threadId, thread.thread_id].some(id => String(id ?? '') === String(threadId))) return true;
  return [thread.task_id, thread.taskId, thread.card_id, thread.cardId].some(id => String(id ?? '') === String(taskId));
}

function treeStatus(boardState, telemetry, last, reworkRounds) {
  const phase = String(last?.phase ?? '').toLowerCase();
  const outcome = String(telemetry?.outcome ?? '').toLowerCase();
  const board = String(boardState ?? '').toLowerCase();
  if (['completed', 'done'].includes(board) || ['completed', 'done'].includes(phase) ||
      ['completed', 'done', 'verified', 'deployed'].includes(outcome)) return 'done';
  if (['blocked', 'awaiting_answer', 'hold'].includes(board) ||
      ['hold', 'uncertain', 'lease_lost', 'awaiting_answer', 'blocked', 'blocking'].includes(phase) ||
      ['hold', 'blocked', 'uncertain', 'lease_lost'].includes(outcome)) return 'hold';
  if (String(last?.kind ?? '').toLowerCase() === 'rework' || reworkRounds > 0) return 'rework';
  return 'running';
}

function buildTreeForTask(taskId, { boardTask, events, telemetry, threads, nowMs }) {
  const allEvents = Array.isArray(events) ? events : [];
  events = allEvents.filter(event => String(event?.kind ?? '').toLowerCase() !== 'checkpoint');
  const last = latestEvent(events);
  const first = events[0] ?? null;
  const labels = boardTask?.labels !== null && typeof boardTask?.labels === 'object' ? boardTask.labels : {};
  const detail = last?.detail !== null && typeof last?.detail === 'object' ? last.detail : {};
  const detailValue = (...keys) => {
    for (const event of [...events].reverse()) {
      const item = event?.detail !== null && typeof event?.detail === 'object' ? event.detail : {};
      for (const key of keys) {
        if (item[key] !== undefined && item[key] !== null) return item[key];
      }
    }
    return null;
  };
  const startedMs = timeValue(telemetry?.startedAt) ?? timeValue(first?.ts);
  const terminal = ['done', 'hold'].includes(treeStatus(boardTask?.state, telemetry, last,
    finiteNumber(telemetry?.rounds?.rework) ?? events.filter(e => String(e.kind ?? '').toLowerCase() === 'rework').length));
  const endedMs = terminal
    ? timeValue(telemetry?.endedAt) ?? timeValue(last?.ts) ?? startedMs
    : nowMs;
  const elapsedMs = finiteNumber(telemetry?.elapsedMs) ??
    (startedMs !== null && endedMs !== null ? Math.max(0, endedMs - startedMs) : null);
  const reworkRounds = finiteNumber(telemetry?.rounds?.rework) ??
    events.filter(e => String(e.kind ?? '').toLowerCase() === 'rework').length;
  const eventRounds = events.map(e => finiteNumber(e.round)).filter(v => v !== null);
  const rounds = finiteNumber(telemetry?.rounds?.total) ??
    (eventRounds.length ? Math.max(...eventRounds) : null) ??
    (events.length ? reworkRounds + 1 : null);
  const estCostUsd = finiteNumber(telemetry?.costUsd);
  const burnRatePerHr = estCostUsd !== null && elapsedMs !== null && elapsedMs > 0
    ? Number((estCostUsd / (elapsedMs / 3_600_000)).toFixed(4)) : null;
  const threadId = firstText(detailValue('threadId', 'thread_id'), last?.bb_thread_id,
    telemetry?.threadId, boardTask?.thread_id, boardTask?.bb_thread_id);
  const thread = (Array.isArray(threads) ? threads : []).find(item => threadMatchesTask(item, taskId, threadId)) ?? null;
  const telemetryWorker = telemetry?.models?.worker ?? { provider: null, model: null };
  const workerEvent = [...events].reverse().find(event =>
    event?.role === 'worker' || event?.phase === 'working' ||
    (event?.model && !canonicalStageKind(event?.detail?.stage ?? event?.role))) ?? last;
  const parsedEventModel = copyModel(workerEvent?.model);
  const provider = firstText(telemetryWorker.provider, parsedEventModel.provider,
    thread?.provider, thread?.providerId, thread?.provider_id);
  const model = firstText(telemetryWorker.model, parsedEventModel.model,
    thread?.model, thread?.modelId, thread?.model_id, boardTask?.executor?.model);
  const eventTokens = [...events].reverse().map(event => finiteNumber(event?.tokens))
    .find(value => value !== null) ?? null;
  const workerTokens = copyUsage(telemetry?.tokens?.worker) ??
    copyUsage(thread?.usage) ?? eventTokens;
  const contextPct = firstNumber(detailValue('contextPct', 'context_pct', 'contextPercent',
    'context_usage_pct'), thread?.contextPct, thread?.context_pct, thread?.context?.pct,
    thread?.context?.percent, thread?.context?.usagePct);
  const workerElapsedMs = finiteNumber(telemetry?.phasesMs?.worker) ?? elapsedMs;
  const usageCache = workerTokens !== null && typeof workerTokens === 'object'
    ? finiteNumber(workerTokens.cached) : null;
  const cacheStatus = firstText(detailValue('cacheStatus', 'cache_status'),
    thread?.cacheStatus, thread?.cache_status) ??
    (usageCache !== null ? (usageCache > 0 ? 'hit' : 'miss') : null);
  const status = treeStatus(boardTask?.state, telemetry, last, reworkRounds);
  const attemptId = firstText(last?.attempt_id, telemetry?.attemptId, boardTask?.attempt_id, boardTask?.attemptId);
  const epoch = firstNumber(last?.epoch, telemetry?.epoch, boardTask?.epoch);
  const transitionIndex = allEvents.findLastIndex(event => event?.role === 'controller' &&
    ['phase', 'completed', 'hold', 'uncertain', 'lease_lost', 'question_blocked'].includes(event.kind));
  const transition = transitionIndex >= 0 ? allEvents[transitionIndex] : null;
  const sameIdentity = (a, b) => (a ?? null) === (b ?? null);
  const checkpointEvent = transition ? allEvents.slice(transitionIndex + 1).reverse().find(event => {
    if (event?.role !== 'controller' || String(event?.kind ?? '').toLowerCase() !== 'checkpoint') return false;
    if (event.task_id === undefined || String(event.task_id) !== String(taskId)) return false;
    if (!sameIdentity(event.attempt_id, transition.attempt_id) || !sameIdentity(event.epoch, transition.epoch)) return false;
    if (!sameIdentity(event.project, transition.project) || !sameIdentity(event.channel, transition.channel)) return false;
    if (event.phase !== transition.phase) return false;
    return normalizeCheckpoint(event.checkpoint, event.phase) !== null;
  }) : null;
  const checkpoint = checkpointEvent ? normalizeCheckpoint(checkpointEvent.checkpoint, checkpointEvent.phase) : null;
  return {
    taskId: String(taskId),
    attemptId,
    epoch,
    ...(checkpoint ? { checkpoint } : {}),
    title: firstText(boardTask?.title, telemetry?.title) ?? '',
    channel: firstText(last?.channel, telemetry?.channel, boardTask?.channel, labels.channel) ?? 'unassigned',
    repoId: firstText(telemetry?.repoId, taskRepoId(boardTask ?? {}), detailValue('repoId', 'repo_id')),
    status,
    elapsedMs,
    rounds,
    reworkRounds,
    estCostUsd,
    burnRatePerHr,
    worker: {
      threadId,
      provider,
      model,
      branch: firstText(detailValue('branch', 'worktreeBranch'), thread?.branch, thread?.currentBranch,
        thread?.gitBranch, labels.branch),
      phase: firstText(last?.phase, boardTask?.state) ?? null,
      elapsedMs: workerElapsedMs,
      contextPct,
      cacheStatus,
      tokens: workerTokens,
    },
    stages: buildStageNodes(events, telemetry, nowMs),
  };
}

export function buildActiveTrees({ events = [], tasks = [], telemetryAttempts = [], threads = [],
  now = () => Date.now(), limit = 100 } = {}) {
  const nowValue = now();
  const nowMs = timeValue(nowValue) ?? (nowValue instanceof Date ? nowValue.getTime() : Date.now());
  const boardById = new Map();
  for (const task of Array.isArray(tasks) ? tasks : []) {
    const id = task?.task_id ?? task?.id;
    if (id !== undefined && id !== null) boardById.set(String(id), task);
  }
  const telemetryByTask = new Map();
  for (const raw of Array.isArray(telemetryAttempts) ? telemetryAttempts : []) {
    const compact = compactTelemetryAttempt(raw);
    if (!compact) continue;
    if (!telemetryByTask.has(compact.taskId)) telemetryByTask.set(compact.taskId, []);
    telemetryByTask.get(compact.taskId).push(compact);
  }
  const telemetryTime = entry => timeValue(entry?.endedAt) ?? timeValue(entry?.startedAt) ?? 0;
  for (const list of telemetryByTask.values()) {
    list.sort((a, b) => telemetryTime(a) - telemetryTime(b));
  }
  const groups = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.task_id === undefined || event?.task_id === null) continue;
    const taskId = String(event.task_id);
    const key = [taskId, event.attempt_id ?? '', event.epoch ?? ''].join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(event);
  }
  const latestGroupByTask = new Map();
  for (const group of groups.values()) {
    group.sort((a, b) => eventTime(a) - eventTime(b));
    const last = group.findLast(event => String(event?.kind ?? '').toLowerCase() !== 'checkpoint');
    if (!last) continue;
    const taskId = String(last.task_id);
    const currentMax = eventTime(last);
    const previous = latestGroupByTask.get(taskId);
    const previousLast = previous?.findLast(event => String(event?.kind ?? '').toLowerCase() !== 'checkpoint');
    const previousMax = previousLast ? eventTime(previousLast) : -Infinity;
    if (!previous || currentMax >= previousMax) latestGroupByTask.set(taskId, group);
  }
  const groupIdentity = group => {
    const withAttempt = [...(group ?? [])].reverse().find(event =>
      String(event?.kind ?? '').toLowerCase() !== 'checkpoint' && textValue(event?.attempt_id));
    const withEpoch = [...(group ?? [])].reverse().find(event =>
      String(event?.kind ?? '').toLowerCase() !== 'checkpoint' && Number.isSafeInteger(event?.epoch));
    return {
      attemptId: textValue(withAttempt?.attempt_id),
      epoch: Number.isSafeInteger(withEpoch?.epoch) ? withEpoch.epoch : null,
    };
  };
  const telemetryForGroup = (taskId, group) => {
    const list = telemetryByTask.get(taskId) ?? [];
    if (!list.length) return null;
    const latest = list[list.length - 1];
    if (!group?.length) return latest;
    const identity = groupIdentity(group);
    if (!identity.attemptId && identity.epoch === null) return latest;
    const matches = list.filter(entry => {
      if (identity.attemptId && entry.attemptId !== identity.attemptId) return false;
      if (identity.epoch !== null && entry.epoch !== identity.epoch) return false;
      return true;
    });
    return matches.length ? matches[matches.length - 1] : null;
  };
  const ids = new Set([...latestGroupByTask.keys(), ...telemetryByTask.keys()]);
  for (const [taskId, task] of boardById) {
    if (ACTIVE_TREE_STATES.has(String(task?.state ?? '').toLowerCase())) ids.add(taskId);
  }
  const trees = [...ids].map(taskId => buildTreeForTask(taskId, {
    boardTask: boardById.get(taskId) ?? null,
    events: latestGroupByTask.get(taskId) ?? [],
    telemetry: telemetryForGroup(taskId, latestGroupByTask.get(taskId)),
    threads,
    nowMs,
  }));
  const rank = { running: 0, rework: 1, hold: 2, done: 3 };
  trees.sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9) ||
    String(a.taskId).localeCompare(String(b.taskId), undefined, { numeric: true }));
  return trees.slice(0, limit);
}

// reserveWorktree persists <tree hash>.json = {state,device,inode}; scopeLockedBoard
// persists scope-<repo hash>.json = [{slot: state,repoId,taskId,...}]. Neither a
// durable reservation nor a lock file alone proves a controller is working.
async function readSlotJson(path) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!fd) return null;
  try {
    const st = await fd.stat();
    if (!st.isFile() || st.size > TELEMETRY_MAX_BYTES) return null;
    const buf = Buffer.alloc(st.size);
    const { bytesRead } = await fd.read(buf, 0, buf.length, 0);
    return JSON.parse(buf.toString('utf8', 0, bytesRead));
  } catch { return null; } finally { await fd.close(); }
}

const slotTaskId = value => Number.isSafeInteger(value) ? String(value) : textValue(value);

async function discoverSlotDirectories(registry, stateDirs, projects) {
  const dirs = new Map(stateDirs.filter(d => typeof d === 'string' && d).map(d => [resolve(d), null]));
  for (const project of projects) {
    if (typeof project?.state !== 'string' || !isAbsolute(project.state)) continue;
    dirs.set(project.state, project);
  }
  const locks = new Map();
  const privateRegistry = registry && await lstat(registry).catch(() => null);
  if (privateRegistry?.isDirectory() && !(privateRegistry.mode & 0o077) && privateRegistry.uid === process.getuid() &&
      await realpath(registry).catch(() => null) === registry) {
    const files = await readdir(registry, { withFileTypes: true }).catch(() => []);
    for (const file of files) {
      if (!file.isFile() || !/^(scope-)?[0-9a-f]{64}\.json$/.test(file.name)) continue;
      const data = await readSlotJson(join(registry, file.name));
      if (file.name.startsWith('scope-')) {
        for (const row of Array.isArray(data) ? data : []) {
          if (typeof row?.slot === 'string' && slotTaskId(row.taskId)) locks.set(row.slot, row);
        }
      } else if (typeof data?.state === 'string' && isAbsolute(data.state) && !dirs.has(data.state)) {
        const st = await lstat(data.state).catch(() => null);
        if (st?.isDirectory() && st.dev === data.device && st.ino === data.inode) dirs.set(data.state, null);
      }
    }
  }
  return { dirs, locks };
}

// Native verified-completion queues execute inline: this slot can contribute
// at most one candidate, between acceptHeld's complete intent and its receipt.
// Do not count every checking slot (it may still be running L1 or L2).
async function nativeQueueDepth(dir, wal, project) {
  if (wal.phase !== 'checking') return ['claiming', 'launching', 'working', 'blocking', 'returning', 'awaiting_answer'].includes(wal.phase) ? 0 : null;
  if (!project?.policy || !/^[\w-]+$/.test(wal.attemptId ?? '') || !Number.isSafeInteger(wal.epoch) ||
      !/^[0-9a-f]{40}$/.test(wal.sha ?? '')) return null;
  const policy = await readSlotJson(project.policy);
  if (!policy?.route || policy.route.repoId !== project.repo_id) return null;
  if (policy.route.finish !== 'verified' || policy.route.taskId != null) return 0;
  if (policy.dynamicBase === false && policy.route.base !== 'HEAD' && !policy.integrationBranch && !policy.route.integrationBranch) return 0;
  const receipt = await readSlotJson(join(dir, `integration-${wal.attemptId}-${wal.epoch}.json`));
  if (receipt?.candidate === wal.sha && receipt.status === 'merged') return 0;
  const prefix = `run-${wal.taskId}.${wal.attemptId}.${wal.epoch}-${wal.sha}-v`;
  const names = (await readdir(dir, { withFileTypes: true }).catch(() => []))
    .filter(f => {
      if (!f.isFile() || !f.name.startsWith(prefix)) return false;
      const tail = /(?:-r(\d+))?-h[a-f0-9]{16}\.jsonl$/.exec(f.name);
      return tail && Number(tail[1] ?? 0) === (wal.recoverySeq ?? 0);
    });
  if (names.length !== 1) return null; // absent, compacted or ambiguous journal
  const lines = await readNdjsonTailLines(join(dir, names[0].name), 1);
  try {
    const last = JSON.parse(lines[0]);
    return last.kind === 'intent' && last.phase === 'complete' ? 1 : 0;
  } catch { return null; }
}

export async function readControllerSlots({ registry, stateDirs, projects, tasks, events, threads, telemetryAttempts, now,
  herdrDocsPath = DEFAULT_DOCS_PATH }) {
  const { dirs, locks } = await discoverSlotDirectories(registry, stateDirs, projects);
  const projectByRepo = new Map(projects.map(p => [p.repo_id, p]));
  let docs;
  async function spaceFor(repo, project) {
    if (project) return resolveHerdrSpace(project, { docsPath: herdrDocsPath }).catch(() => null);
    if (!repo) return null;
    docs ??= readSlotJson(herdrDocsPath);
    const spaces = (await docs)?.['herdr-app']?.value?.spaces;
    if (!Array.isArray(spaces)) return null;
    const matches = spaces.filter(s => (s?.repo_id ?? (typeof s?.folder === 'string' ? basename(s.folder) : null)) === repo);
    return matches.length === 1 ? textValue(matches[0].id) : null;
  }
  const slots = [], trees = [];
  for (const [dir, registered] of [...dirs].sort(([a], [b]) => a.localeCompare(b))) {
    if (await realpath(dir).catch(() => null) !== dir) continue;
    const wal = await readSlotJson(join(dir, 'attempt.json'));
    const phase = textValue(wal?.phase);
    if (!phase || ['idle', 'done', 'hold', 'uncertain', 'lease_lost', 'completed'].includes(phase)) continue;
    const lock = locks.get(dir);
    const taskId = slotTaskId(wal.taskId);
    const repo = firstText(registered?.repo_id, wal.contract?.repo_id, wal.repo_id, lock?.repoId);
    const boardTask = tasks.find(t => String(t.task_id ?? t.id) === taskId && (!repo || !taskRepoId(t) || taskRepoId(t) === repo));
    const repoId = repo ?? taskRepoId(boardTask);
    const project = registered ?? projectByRepo.get(repoId);
    const space = firstText(project?.herdrSpaceId, wal.herdrSpaceId) ?? await spaceFor(repoId, project) ??
      firstText(boardTask?.herdrSpaceId, boardTask?.labels?.herdrSpaceId);
    // Queue implementations without a depth observation report unknown, never an invented zero.
    const queue = await readSlotJson(join(dir, 'merge-queue.json'));
    const depth = Array.isArray(queue) ? queue.length : queue?.depth ?? wal.mergeQueueDepth ?? await nativeQueueDepth(dir, wal, project);
    const checkpoint = normalizeCheckpoint(wal.checkpoint, phase);
    const slot = { slotId: textValue(basename(dir)), repo_id: repoId, herdrSpaceId: space, taskId,
      attemptId: textValue(wal.attemptId), epoch: Number.isSafeInteger(wal.epoch) ? wal.epoch : null, phase,
      scopeLockOwner: lock ? slotTaskId(lock.taskId) : null,
      mergeQueueDepth: Number.isSafeInteger(depth) && depth >= 0 ? depth : null,
      ...(checkpoint ? { checkpoint } : {}) };
    const matches = e => slot.attemptId && e?.attempt_id === slot.attemptId &&
      (!taskId || String(e.task_id) === taskId) && (wal.epoch == null || wal.epoch === e.epoch);
    const local = (await readEventsTail([dir], 128)).filter(matches);
    const pushed = events.filter(matches);
    const journal = [...new Map([...local, ...pushed].map(e => [JSON.stringify([e.seq, e.ts, e.kind]), e])).values()]
      .sort((a, b) => eventTime(a) - eventTime(b));
    const telemetry = telemetryAttempts.find(a => slot.attemptId && (a.attemptId ?? a.attempt_id) === slot.attemptId);
    const tree = buildTreeForTask(taskId ?? '—', { boardTask: { ...boardTask, thread_id: textValue(wal.threadId) ?? boardTask?.thread_id },
      events: journal, telemetry: compactTelemetryAttempt(telemetry), threads,
      nowMs: nowMilliseconds(now) });
    tree.repoId = repoId;
    tree.status = phase === 'awaiting_answer' ? 'hold' : phase === 'returning' ? 'rework' : 'running';
    tree.worker.phase = phase;
    tree.attemptId = slot.attemptId ?? tree.attemptId;
    tree.epoch = slot.epoch ?? tree.epoch;
    if (checkpoint) tree.checkpoint = checkpoint;
    else delete tree.checkpoint;
    tree.worker.threadId = firstText(wal.threadId, tree.worker.threadId);
    tree.worker.model = firstText(wal.executor?.model, tree.worker.model);
    tree.worker.provider = firstText(wal.executor?.provider, tree.worker.provider);
    const thread = threads.find(t => tree.worker.threadId && t?.id === tree.worker.threadId);
    tree.worker.teamlead = firstText(thread?.lead_session_id, thread?.leadSessionId, thread?.parentThreadId);
    tree.channel = firstText(project?.channel, tree.channel);
    tree.slot = slot;
    slots.push(slot);
    trees.push(tree);
  }
  return { slots, trees };
}

export function projectRunningCheckpoints(running = [], activeTrees = []) {
  const liveStatuses = new Set(['running', 'working', 'active', 'in_progress', 'rework']);
  return (Array.isArray(running) ? running : []).map(row => {
    const taskId = String(row?.task_id ?? row?.taskId ?? '');
    if (!taskId) return row;
    const rowRepo = taskRepoId(row);
    const matches = (Array.isArray(activeTrees) ? activeTrees : []).filter(tree => {
      if (String(tree?.taskId ?? tree?.task_id ?? '') !== taskId) return false;
      if (!liveStatuses.has(String(tree?.status ?? '').toLowerCase())) return false;
      const treeRepo = firstText(tree?.repoId, tree?.repo_id, tree?.slot?.repo_id, tree?.slot?.repoId);
      if (rowRepo && treeRepo !== rowRepo) return false;
      const treeEpoch = Number.isSafeInteger(tree?.epoch) ? tree.epoch :
        (Number.isSafeInteger(tree?.slot?.epoch) ? tree.slot.epoch : null);
      if (row?.epoch != null && treeEpoch !== row.epoch) return false;
      return true;
    });
    if (matches.length !== 1) return row;
    const tree = matches[0];
    const checkpoint = normalizeCheckpoint(tree.checkpoint, tree.slot?.phase ?? tree.worker?.phase);
    return checkpoint ? { ...row, checkpoint } : row;
  });
}

export function buildRepoSlots(trees = []) {
  const counts = new Map();
  for (const tree of Array.isArray(trees) ? trees : []) {
    if (!['running', 'rework'].includes(tree?.status)) continue;
    const repoId = textValue(tree.repoId);
    if (!repoId) continue;
    counts.set(repoId, (counts.get(repoId) ?? 0) + 1);
  }
  const activeByRepo = Object.fromEntries(counts);
  const multiWriterWarnings = Object.entries(activeByRepo)
    .filter(([, count]) => count > 1)
    .map(([repoId, count]) =>
      `repo_id ${repoId} has ${count} active writers (default max 1); parallelize across repos instead`);
  return { defaultMaxPerRepo: 1, activeByRepo, multiWriterWarnings };
}
