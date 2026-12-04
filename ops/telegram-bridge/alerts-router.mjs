import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sanitizeIntakeText } from './inbox.mjs';
import { chronicleEvents, healthyDaemonProgress, silentStallAlerts } from './silent-stall-visibility.mjs';

export const DEFAULT_TOPIC_ROUTES = Object.freeze({
  darkfactory: 'darkfactory',
  'iva-bot': 'hilbert',
  hilbert: 'hilbert',
  'personal-intel': 'personal-intel',
  optimization: 'optimization',
  autoresearcher: 'autoresearcher',
  'music-restoration': 'music-restoration',
  armwrestling: 'armwrestling',
});

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
function typed(code, message) {
  return Object.assign(new Error(message), { code });
}

function clean(value, limit = 240) {
  return sanitizeIntakeText(String(value ?? ''), limit).replaceAll('\n', ' ').trim();
}

export function normalizeProjectKey(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().toLowerCase().replaceAll('_', '-').replaceAll(' ', '-');
  if (!cleaned) return null;
  return cleaned.split('/')[0].trim() || null;
}

function topicSlug(value) {
  if (typeof value !== 'string') return null;
  const slug = value.trim().replace(/^#/, '').trim().toLowerCase().replaceAll('_', '-').replace(/\s+/g, '-');
  return SLUG.test(slug) ? slug : null;
}

function mergeRoute(target, key, value) {
  const project = normalizeProjectKey(key);
  if (!project) throw typed('topic_routes_invalid', 'topic route project key is invalid');
  const entry = typeof value === 'string' ? { topic: value } : value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  const topic = topicSlug(entry?.topic ?? entry?.route ?? entry?.title ?? entry?.name);
  if (!entry || !topic) throw typed('topic_routes_invalid', 'topic route target is invalid');
  const merged = { topic };
  if (entry.mission !== undefined) {
    const mission = clean(entry.mission, 500);
    if (!mission) throw typed('topic_routes_invalid', 'topic route mission is invalid');
    merged.mission = mission;
  }
  target[project] = merged;
}

function readExplicitTopicRoutes(path, routes) {
  if (typeof path !== 'string' || path.length === 0) return routes;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return routes;
    throw typed('topic_routes_invalid', 'telegram topic routes are unreadable');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw typed('topic_routes_invalid', 'telegram topic routes must be an object');
  const nested = ['routes', 'topics', 'projects']
    .map(key => parsed[key])
    .find(value => value && typeof value === 'object' && !Array.isArray(value));
  const source = nested ?? parsed;
  for (const [key, value] of Object.entries(source)) {
    if (['version', 'missions'].includes(key)) continue;
    mergeRoute(routes, key, value);
  }
  if (parsed.missions && typeof parsed.missions === 'object' && !Array.isArray(parsed.missions)) {
    for (const [key, mission] of Object.entries(parsed.missions)) {
      const project = normalizeProjectKey(key);
      if (!project || typeof mission !== 'string' || !clean(mission, 500)) throw typed('topic_routes_invalid', 'topic route mission is invalid');
      if (!routes[project]) throw typed('topic_routes_invalid', 'mission project has no topic route');
      routes[project] = { ...routes[project], mission: clean(mission, 500) };
    }
  }
  return routes;
}

export function loadExplicitTopicRoutes(path) {
  return readExplicitTopicRoutes(path, {});
}

export function loadTopicRoutes(path = null) {
  const routes = {};
  for (const [project, topic] of Object.entries(DEFAULT_TOPIC_ROUTES)) mergeRoute(routes, project, topic);
  if (path === null || path === undefined) return routes;
  return readExplicitTopicRoutes(path, routes);
}

function epochKey(epoch) {
  if (epoch === null || epoch === undefined || epoch === '') return 'none';
  if (Number.isSafeInteger(epoch) && epoch >= 0) return String(epoch);
  const value = clean(String(epoch), 80);
  return value || 'none';
}

function alertParts(input) {
  if (!input || typeof input !== 'object') throw new TypeError('alert must be an object');
  let taskId = clean(input.taskId ?? input.task_id, 160);
  let epoch = input.epoch ?? input.epochKey ?? input.attemptEpoch ?? null;
  let state = clean(input.state ?? input.status ?? (input.host || input.hostname || input.scope === 'host' || input.hostLevel === true ? 'host-alert' : 'blocked'), 80).toLowerCase();
  const host = clean(input.host ?? input.hostname ?? '', 120);
  const hostLevel = host.length > 0 || input.scope === 'host' || input.hostLevel === true;
  if (!taskId && hostLevel) {
    taskId = `host:${host || 'host'}`;
    epoch = clean(input.code ?? input.kind ?? 'host', 80) || 'host';
    state = state || 'host-alert';
  }
  if (!taskId) throw typed('alert_invalid', 'alert taskId is required');
  if (!state) throw typed('alert_invalid', 'alert state is required');
  return { taskId, epochKey: epochKey(epoch), state };
}

function normalizeAlert(input) {
  const parts = alertParts(input);
  const project = normalizeProjectKey(input.project ?? input.repoId ?? input.repo_id ?? input.channel ?? null);
  const channel = clean(input.channel ?? '', 160) || null;
  const title = clean(input.title ?? input.prompt ?? input.kind ?? 'Factory alert', 220) || 'Factory alert';
  const message = clean(input.message ?? input.evidence ?? input.prompt ?? title, 700) || title;
  const hostLevel = Boolean(input.host || input.hostname || input.scope === 'host' || input.hostLevel === true);
  const fingerprint = createHash('sha256').update(JSON.stringify({
    taskId: parts.taskId,
    epoch: parts.epochKey,
    state: parts.state,
    project,
    channel,
    title,
    message,
  })).digest('hex');
  return { ...parts, project, channel, hostLevel, title, message, fingerprint };
}

function activeKeys(alerts) {
  return new Set(alerts.map(alert => `${alert.taskId}\u0000${alert.epochKey}\u0000${alert.state}`));
}

function keyOf(row) {
  return `${row.task_id}\u0000${row.epoch_key}\u0000${row.state}`;
}

function rowProject(row) {
  const labels = row?.labels && typeof row.labels === 'object' ? row.labels : {};
  const candidates = [
    row?.project, row?.repoId, row?.repo_id, labels.repo_id, labels.repoId, labels.project, row?.channel, labels.channel,
  ].filter(value => value !== null && value !== undefined && value !== '');
  return candidates.find(value => {
    const key = normalizeProjectKey(value);
    return key && key !== 'unassigned';
  }) ?? candidates[0] ?? null;
}

function rowChannel(row) {
  const labels = row?.labels && typeof row.labels === 'object' ? row.labels : {};
  return row?.channel ?? labels.channel ?? null;
}

function collectBoardExplorer(snapshot) {
  const rows = [];
  for (const project of Array.isArray(snapshot?.boardExplorer?.projects) ? snapshot.boardExplorer.projects : []) {
    for (const lane of ['blocked', 'needsOwner']) {
      for (const task of Array.isArray(project?.lanes?.[lane]) ? project.lanes[lane] : []) {
        rows.push({
          source: 'boardExplorer',
          taskId: task.id,
          epoch: task.epoch,
          state: task.state ?? lane,
          project: project.id ?? task.project,
          repoId: task.repoId ?? task.repo_id,
          channel: task.channel,
          labels: task.labels,
          title: task.title,
          message: task.reason ?? task.question ?? task.title,
        });
      }
    }
  }
  return rows;
}

function collectNeedsRows(snapshot) {
  const rows = [];
  for (const key of ['needsYou', 'needsOwner']) {
    if (!Array.isArray(snapshot?.[key])) continue;
    for (const row of snapshot[key]) {
      if (!row || typeof row !== 'object' || row.taskId === undefined && row.task_id === undefined) continue;
      rows.push({
        source: key,
        taskId: row.taskId ?? row.task_id,
        epoch: row.epoch,
        state: row.state,
        project: row.project,
        repoId: row.repoId ?? row.repo_id,
        channel: row.channel,
        labels: row.labels,
        title: row.title,
        message: row.prompt ?? row.question ?? row.evidence ?? row.title,
      });
    }
  }
  return rows;
}

function present(value) {
  return value !== null && value !== undefined && value !== '';
}

function prioritizedValues(rows, sources, pick) {
  const values = [];
  for (const source of sources) {
    for (const row of rows) {
      if (row.source !== source) continue;
      const value = pick(row);
      if (present(value)) values.push(value);
    }
  }
  return values;
}

function firstPrioritized(rows, sources, pick, fallback = null) {
  const values = prioritizedValues(rows, sources, pick);
  return values.length ? values[0] : fallback;
}

function boardProject(rows) {
  const candidates = prioritizedValues(rows, ['needsYou', 'needsOwner', 'boardExplorer'], rowProject);
  return candidates.find(value => {
    const key = normalizeProjectKey(value);
    return key && key !== 'unassigned';
  }) ?? candidates[0] ?? null;
}

function mergeBoardAlertGroup(taskId, rows) {
  const state = firstPrioritized(rows, ['needsOwner', 'boardExplorer', 'needsYou'], row => row.state, 'blocked');
  const epoch = firstPrioritized(rows, ['needsOwner', 'boardExplorer', 'needsYou'], row => row.epoch);
  return {
    taskId,
    epoch,
    state,
    project: boardProject(rows),
    channel: firstPrioritized(rows, ['needsOwner', 'boardExplorer', 'needsYou'], rowChannel),
    title: firstPrioritized(rows, ['needsYou', 'needsOwner', 'boardExplorer'], row => row.title),
    message: firstPrioritized(rows, ['needsYou', 'needsOwner', 'boardExplorer'], row => row.message),
  };
}

function boardAlertRows(snapshot) {
  const groups = new Map();
  for (const row of [...collectNeedsRows(snapshot), ...collectBoardExplorer(snapshot)]) {
    const taskId = clean(row.taskId, 160);
    if (!taskId) continue;
    if (!groups.has(taskId)) groups.set(taskId, []);
    groups.get(taskId).push(row);
  }
  return [...groups.entries()].map(([taskId, rows]) => mergeBoardAlertGroup(taskId, rows));
}

function mergeDuplicateAlert(existing, incoming) {
  return normalizeAlert({
    taskId: existing.taskId,
    epoch: existing.epochKey === 'none' ? null : existing.epochKey,
    state: existing.state,
    project: existing.project ?? incoming.project,
    channel: existing.channel ?? incoming.channel,
    hostLevel: existing.hostLevel || incoming.hostLevel,
    title: existing.title || incoming.title,
    message: existing.message || incoming.message,
  });
}

function dedupeNormalizedAlerts(rows) {
  const deduped = new Map();
  for (const row of rows) {
    try {
      const normalized = normalizeAlert(row);
      const key = `${normalized.taskId}\u0000${normalized.epochKey}\u0000${normalized.state}`;
      const existing = deduped.get(key);
      deduped.set(key, existing ? mergeDuplicateAlert(existing, normalized) : normalized);
    } catch {}
  }
  return [...deduped.values()];
}

export function snapshotAlerts(snapshot, { nowMs } = {}) {
  const rows = [];
  if (Array.isArray(snapshot?.alerts)) rows.push(...snapshot.alerts.filter(row => row && typeof row === 'object'));
  for (const anomaly of Array.isArray(snapshot?.fleetTelemetry?.anomalies) ? snapshot.fleetTelemetry.anomalies : []) {
    if (!anomaly || typeof anomaly !== 'object') continue;
    rows.push({
      scope: 'host',
      host: anomaly.host ?? 'fleet',
      kind: anomaly.kind,
      code: anomaly.kind,
      state: 'host-alert',
      title: clean(anomaly.kind ?? 'fleet anomaly', 120) || 'fleet anomaly',
      message: anomaly.message,
    });
  }
  for (const alert of Array.isArray(snapshot?.finops?.alerts) ? snapshot.finops.alerts : []) {
    if (!alert || typeof alert !== 'object') continue;
    rows.push({
      taskId: `finops:${clean(alert.resourceId ?? 'finops', 100).replace(/\s+/g, '-') || 'finops'}`,
      scope: 'host',
      host: 'finops',
      kind: alert.code,
      code: alert.code,
      state: 'finops-alert',
      title: clean(alert.code ?? 'finops alert', 120) || 'finops alert',
      message: alert.message,
    });
  }
  for (const stall of silentStallAlerts(snapshot, { ...(nowMs === undefined ? {} : { nowMs }) })) {
    rows.push({
      taskId: `stall:${clean(stall.project, 80)}:${stall.cause}`,
      epoch: stall.cause,
      state: 'silent-stall',
      project: stall.project,
      title: stall.title,
      message: stall.message,
    });
  }
  rows.push(...boardAlertRows(snapshot));
  return dedupeNormalizedAlerts(rows);
}

export function resolveBoundTopic(store, topic) {
  const group = store.kvGet('group_chat_id');
  if (!Number.isSafeInteger(group) || !validTopicOrSlug(topic)) return null;
  const rows = store.routesForChat(group);
  const exact = rows.find(candidate => candidate.route === topic);
  if (exact) return { chatId: group, threadId: exact.message_thread_id, route: exact.route };
  const matches = [];
  for (const creation of store.sentTopicCreations()) {
    const match = /^local:topic:create:(-?\d+):([a-z0-9][a-z0-9-]{0,62}):([a-z0-9][a-z0-9-]{0,62})$/.exec(creation.jobKey);
    if (!match || Number(match[1]) !== group || match[2] !== topic) continue;
    const row = rows.find(candidate => candidate.route === match[3] && candidate.message_thread_id === creation.threadId);
    if (row) matches.push({ chatId: group, threadId: row.message_thread_id, route: row.route });
  }
  const unique = [...new Map(matches.map(row => [`${row.chatId}:${row.threadId}:${row.route}`, row])).values()];
  return unique.length === 1 ? unique[0] : null;
}

function validTopicOrSlug(topic) {
  return typeof topic === 'string' && SLUG.test(topic);
}

export function createAlertsRouter({ routesPath = null, now = Date.now } = {}) {
  if (typeof now !== 'function') throw new TypeError('now must be a function');

  function routes() {
    return loadTopicRoutes(routesPath);
  }

  function resolveTopic(input = {}) {
    const hostLevel = input.host || input.hostname || input.scope === 'host' || input.hostLevel === true;
    const rawProject = input.project ?? input.channel ?? null;
    const project = normalizeProjectKey(rawProject);
    if (hostLevel || project === 'cross-project' || project === 'host' || String(rawProject).includes(',')) return 'alerts';
    if (!project) throw typed('alert_project_unrouted', 'alert has no project or channel for topic routing');
    const topic = routes()[project]?.topic;
    if (!topic) throw typed('alert_project_unrouted', `alert project has no configured topic route: ${project}`);
    return topic;
  }

  function binding(store, topic) {
    const row = resolveBoundTopic(store, topic);
    if (!row) throw typed('alert_topic_unbound', `telegram topic is not bound: ${topic}`);
    return { chatId: row.chatId, threadId: row.threadId };
  }

  function enqueueAlert(store, topic, record) {
    const target = binding(store, topic);
    const keyHash = createHash('sha256').update(`${record.task_id}\0${record.epoch_key}\0${record.state}\0${record.incident}`).digest('hex').slice(0, 32);
    store.enqueue(`alert:${keyHash}`, 'sendMessage', {
      chat_id: target.chatId,
      message_thread_id: target.threadId,
      blocks: [{ kind: 'text', text: `Alert: ${record.title}\n${record.message}\nTask #${record.task_id} · epoch ${record.epoch_key} · ${record.state}` }],
    });
  }

  function enqueueResolved(store, row) {
    const target = binding(store, row.topic);
    const keyHash = createHash('sha256').update(`resolved\0${row.task_id}\0${row.epoch_key}\0${row.state}\0${row.resolved_at}`).digest('hex').slice(0, 32);
    store.enqueue(`alert-resolved:${keyHash}`, 'sendMessage', {
      chat_id: target.chatId,
      message_thread_id: target.threadId,
      text: `Resolved: #${row.task_id} · epoch ${row.epoch_key} · ${row.state}`,
    });
  }

  function enqueueChronicle(store, event) {
    const topic = resolveTopic({ project: event.project });
    const target = binding(store, topic);
    const keyHash = createHash('sha256').update(`chronicle\0${event.dedupeKey}`).digest('hex').slice(0, 32);
    return store.enqueue(`chronicle:${keyHash}`, 'sendMessage', {
      chat_id: target.chatId,
      message_thread_id: target.threadId,
      text: event.text,
      disable_notification: true,
    });
  }

  function syncAlerts(store, inputs, { complete = true, preserveMissing = null } = {}) {
    if (!Array.isArray(inputs)) throw new TypeError('alerts must be an array');
    const normalized = new Map();
    for (const input of inputs) {
      const alert = normalizeAlert(input);
      normalized.set(`${alert.taskId}\u0000${alert.epochKey}\u0000${alert.state}`, alert);
    }
    const alerts = [...normalized.values()];
    const at = now();
    let sent = 0;
    let resolved = 0;
    let active = 0;
    const errors = [];
    for (const alert of alerts) {
      try {
        const topic = resolveTopic(alert);
        binding(store, topic);
        const activation = store.activateAlert({ ...alert, topic, at });
        active += 1;
        if (!activation.send) continue;
        enqueueAlert(store, topic, activation.record);
        sent += 1;
      } catch (error) {
        errors.push({ taskId: alert.taskId, code: error?.code ?? 'alert_failed' });
      }
    }
    if (complete) {
      const current = activeKeys(alerts);
      for (const row of store.activeAlerts()) {
        if (current.has(keyOf(row))) continue;
        if (preserveMissing?.(row) === true) continue;
        const closed = store.resolveAlert({ taskId: row.task_id, epochKey: row.epoch_key, state: row.state }, at);
        if (!closed) continue;
        enqueueResolved(store, closed);
        resolved += 1;
      }
    }
    return { sent, resolved, active, errors };
  }

  function processSnapshot(store, snapshot) {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw typed('alert_snapshot_unavailable', 'control room snapshot is unavailable');
    if (snapshot.boardStatus?.ok === false) {
      const detail = [snapshot.boardStatus.code, snapshot.boardStatus.status]
        .filter(value => value !== null && value !== undefined && value !== '').join(' · ');
      return syncAlerts(store, [{
        taskId: 'board:control-room',
        epoch: 'board',
        state: 'board-unavailable',
        project: 'cross-project',
        title: 'Board unavailable',
        message: detail ? `Board read failed: ${detail}` : 'Board read failed',
      }], { complete: false });
    }
    const result = syncAlerts(store, snapshotAlerts(snapshot, { nowMs: now() }), {
      complete: true,
      preserveMissing: row => row.state === 'silent-stall' && row.epoch_key === 'repeated_tick_error' &&
        (!row.project || !healthyDaemonProgress(snapshot, row.project)),
    });
    let chronicled = 0;
    const chronicleErrors = [];
    const chronicles = chronicleEvents(snapshot);
    for (const event of chronicles) {
      try {
        if (enqueueChronicle(store, event) > 0) chronicled += 1;
      } catch (error) {
        chronicleErrors.push({ project: event.project, code: error?.code ?? 'chronicle_failed' });
      }
    }
    if (!chronicles.length && !chronicleErrors.length) return result;
    return { ...result, chronicled, chronicleErrors };
  }

  return { resolveTopic, syncAlerts, processSnapshot, routes };
}
