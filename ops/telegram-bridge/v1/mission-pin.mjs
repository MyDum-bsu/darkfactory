import { createHash } from 'node:crypto';
import { loadTopicRoutes, normalizeProjectKey, resolveBoundTopic } from './alerts-router.mjs';
import { escapeHtml } from '../format.mjs';
import { sanitizeIntakeText } from './inbox.mjs';

export const MISSION_PROJECTS = Object.freeze([
  'darkfactory',
  'hilbert',
  'lh-coach',
  'personal-intel',
  'optimization',
  'autoresearcher',
  'music-restoration',
  'armwrestling',
]);

function typed(code, message) {
  return Object.assign(new Error(message), { code });
}

function clean(value, limit = 120) {
  return sanitizeIntakeText(String(value ?? ''), limit).replaceAll('\n', ' ').trim();
}

function cmpId(a, b) {
  const left = String(a);
  const right = String(b);
  const numeric = /^\d+$/.test(left) && /^\d+$/.test(right);
  if (numeric && left.length !== right.length) return left.length - right.length;
  if (numeric && left !== right) return left < right ? -1 : 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizedKeys(values) {
  const keys = [];
  for (const value of values) {
    const key = normalizeProjectKey(value);
    if (key && !keys.includes(key)) keys.push(key);
  }
  return keys;
}

function uniqueTasks(tasks) {
  const seen = new Set();
  const output = [];
  for (const task of tasks) {
    const id = clean(task?.id ?? task?.taskId ?? task?.task_id, 80);
    if (id) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    output.push(task);
  }
  return output;
}

function projectRows(snapshot, project, projectKeys = null) {
  const keys = normalizedKeys([project, ...(Array.isArray(projectKeys) ? projectKeys : [])]);
  const projects = Array.isArray(snapshot?.boardExplorer?.projects) ? snapshot.boardExplorer.projects : [];
  const boards = projects.filter(row => keys.includes(normalizeProjectKey(row?.id)));
  if (boards.some(board => board?.lanes)) {
    const lane = name => uniqueTasks(boards.flatMap(board => Array.isArray(board?.lanes?.[name]) ? board.lanes[name] : []));
    return {
      active: lane('running'),
      ready: lane('ready'),
      blocked: uniqueTasks([...lane('blocked'), ...lane('needsOwner')]),
    };
  }
  const projectOf = row => {
    const labels = row?.labels && typeof row.labels === 'object' ? row.labels : {};
    return row?.project ?? row?.repoId ?? row?.repo_id ?? labels.repo_id ?? labels.repoId ?? labels.project
      ?? row?.channel ?? labels.channel ?? '';
  };
  const matches = row => keys.includes(normalizeProjectKey(projectOf(row)));
  const rows = key => uniqueTasks((Array.isArray(snapshot?.[key]) ? snapshot[key] : []).filter(matches));
  return {
    active: rows('running'),
    ready: rows('queued'),
    blocked: rows('needsOwner'),
  };
}

function taskId(task) {
  return clean(task?.id ?? task?.taskId ?? task?.task_id, 80);
}

function dependencies(task) {
  const values = [];
  const blocked = task?.blocked && typeof task.blocked === 'object' ? task.blocked : {};
  for (const value of [blocked.dependency, task?.dependency]) {
    if (value !== undefined && value !== null) values.push(value);
  }
  for (const list of [blocked.dependencies, task?.dependencies, task?.depends_on, task?.dependsOn, task?.needs]) {
    if (Array.isArray(list)) {
      values.push(...list.map(value => value && typeof value === 'object' ? value.key ?? value.id ?? value.task_id : value));
    }
  }
  const labels = task?.labels && typeof task.labels === 'object' ? task.labels : {};
  for (const key of ['depends_on', 'dependencies']) {
    if (typeof labels[key] === 'string') values.push(...labels[key].split(','));
  }
  return [...new Set(values.map(value => clean(value, 80)).filter(Boolean))].sort(cmpId);
}

function taskLine(prefix, task) {
  const id = taskId(task);
  const title = clean(task?.title, 64) || 'untitled';
  return `${prefix} #${escapeHtml(id)} ${escapeHtml(title)}`;
}

function missionFor(project, snapshot, route, projectKeys = null) {
  const keys = normalizedKeys([project, ...(Array.isArray(projectKeys) ? projectKeys : [])]);
  const candidates = [route?.mission];
  for (const key of keys) {
    candidates.push(snapshot?.missions?.[key], snapshot?.projectMissions?.[key]);
  }
  const boards = Array.isArray(snapshot?.boardExplorer?.projects) ? snapshot.boardExplorer.projects : [];
  for (const key of keys) candidates.push(boards.find(row => normalizeProjectKey(row?.id) === key)?.mission);
  const snapshotProjects = Array.isArray(snapshot?.projects) ? snapshot.projects : [];
  for (const key of keys) {
    candidates.push(snapshotProjects.find(row => [row?.id, row?.project, row?.repo_id]
      .some(value => normalizeProjectKey(value) === key))?.mission);
  }
  for (const candidate of candidates) {
    const value = clean(candidate, 300);
    if (value) return value;
  }
  return 'mission not configured';
}

export function renderMissionAnchor(project, snapshot, route = {}, projectKeys = null) {
  const key = normalizeProjectKey(project);
  if (!key) throw new TypeError('project must be a nonempty project key');
  const keys = normalizedKeys([key, ...(Array.isArray(projectKeys) ? projectKeys : [])]);
  const rows = projectRows(snapshot, key, keys);
  const active = [...rows.active].sort((a, b) => cmpId(taskId(a), taskId(b)));
  const ready = [...rows.ready].sort((a, b) => cmpId(taskId(a), taskId(b)));
  const blocked = [...rows.blocked].sort((a, b) => cmpId(taskId(a), taskId(b)));
  const all = [...active, ...ready, ...blocked];
  const known = new Set(all.map(taskId).filter(Boolean));
  const edges = [];
  for (const task of all) {
    const id = taskId(task);
    if (!id) continue;
    for (const dependency of dependencies(task)) {
      if (known.has(dependency)) edges.push(`#${id} depends on #${dependency}`);
    }
  }
  const uniqueEdges = [...new Set(edges)].sort().slice(0, 4);
  const title = key.split('-').map(part => part ? part[0].toUpperCase() + part.slice(1) : part).join(' ');
  const boardUnavailable = snapshot?.boardStatus?.ok === false;
  const lines = [
    `<b>Mission anchor · ${escapeHtml(title)}</b>`,
    `Mission: ${escapeHtml(missionFor(key, snapshot, route, keys))}`,
    boardUnavailable
      ? 'Board DAG: unavailable — Board read failed'
      : `Board DAG: active ${active.length} · ready ${ready.length} · blocked ${blocked.length}`,
  ];
  if (!boardUnavailable && uniqueEdges.length > 0) lines.push(`Dependencies: ${escapeHtml(uniqueEdges.join(' · '))}`);
  if (!boardUnavailable) {
    for (const task of active.slice(0, 3)) lines.push(taskLine('Active', task));
    for (const task of ready.slice(0, 3)) lines.push(taskLine('Ready', task));
    for (const task of blocked.slice(0, 3)) lines.push(taskLine('Blocked', task));
  }
  return lines.join('\n');
}

export function missionDigest(rendered) {
  if (typeof rendered !== 'string' || rendered.length === 0) throw new TypeError('rendered mission anchor must be nonempty');
  return createHash('sha256').update(rendered, 'utf8').digest('hex');
}

function anchorKeys(configured, topic, preferred) {
  const routed = normalizedKeys(Object.keys(configured).filter(project => configured[project]?.topic === topic));
  const keys = normalizedKeys([...(routed.length ? routed : [preferred]), preferred]);
  const canonical = MISSION_PROJECTS.find(project => keys.includes(project)) ?? (keys.includes(preferred) ? preferred : keys[0]);
  return [canonical, ...keys.filter(project => project !== canonical).sort()];
}

function topicBinding(store, topic) {
  const row = resolveBoundTopic(store, topic);
  if (!row) throw typed('mission_topic_unbound', `mission topic is not bound: ${topic}`);
  return { chatId: row.chatId, threadId: row.threadId };
}

export function createMissionPin({ routesPath = null, now = Date.now } = {}) {
  if (typeof now !== 'function') throw new TypeError('now must be a function');

  function routes() {
    return loadTopicRoutes(routesPath);
  }

  async function refreshProject(store, api, snapshot, project) {
    const key = normalizeProjectKey(project);
    const configured = routes();
    const route = key ? configured[key] : null;
    if (!route?.topic) throw typed('mission_topic_unbound', `mission topic is not configured: ${project}`);
    const keys = anchorKeys(configured, route.topic, key);
    const canonicalKey = keys[0];
    const canonicalRoute = configured[canonicalKey] ?? route;
    const routeMission = keys.map(projectKey => configured[projectKey]?.mission).find(value => typeof value === 'string' && value.trim());
    const anchorRoute = { ...canonicalRoute, ...(routeMission ? { mission: routeMission } : {}) };
    const frozenThreadIds = [...new Set(keys
      .map(projectKey => configured[projectKey]?.threadId)
      .filter(candidate => Number.isSafeInteger(candidate) && candidate > 0))];
    if (frozenThreadIds.length > 1) throw typed('mission_topic_conflict', `mission topic frozen threads conflict: ${key}`);
    const frozenThreadId = frozenThreadIds[0] ?? null;
    let target = null;
    try {
      target = topicBinding(store, route.topic);
    } catch (error) {
      if (frozenThreadId !== null && error?.code === 'mission_topic_unbound') {
        return { project: canonicalKey, status: 'skipped', reason: 'mission_topic_unbound' };
      }
      throw error;
    }
    if (frozenThreadId !== null && target.threadId !== frozenThreadId) {
      throw typed('mission_topic_conflict', `mission topic binding conflicts with configured thread: ${key}`);
    }
    const rendered = renderMissionAnchor(canonicalKey, snapshot, anchorRoute, keys);
    const digest = missionDigest(rendered);
    const anchorKey = route.topic;
    const existing = store.missionPin(anchorKey);
    const at = now();
    if (existing) {
      if (existing.chat_id !== target.chatId || existing.message_thread_id !== target.threadId) {
        throw typed('mission_topic_conflict', `mission topic binding changed: ${key}`);
      }
      const digestChanged = existing.digest !== digest;
      if (digestChanged) {
        await api.call('editMessageText', {
          chat_id: existing.chat_id,
          message_id: existing.message_id,
          text: rendered,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        });
        store.upsertMissionPin({
          project: anchorKey,
          chatId: target.chatId,
          threadId: target.threadId,
          messageId: existing.message_id,
          digest,
          pinned: existing.pinned,
          updatedAt: at,
        });
      }
      if (!existing.pinned) {
        const pinned = await api.call('pinChatMessage', {
          chat_id: existing.chat_id,
          message_id: existing.message_id,
          disable_notification: true,
        });
        if (pinned !== true) throw typed('mission_pin_unconfirmed', 'mission anchor pin was not confirmed');
        store.upsertMissionPin({
          project: anchorKey,
          chatId: target.chatId,
          threadId: target.threadId,
          messageId: existing.message_id,
          digest,
          pinned: true,
          updatedAt: now(),
        });
        return { project: canonicalKey, status: digestChanged ? 'edited' : 'pinned', messageId: existing.message_id, digest };
      }
      if (digestChanged) return { project: canonicalKey, status: 'edited', messageId: existing.message_id, digest };
      return { project: canonicalKey, status: 'unchanged', messageId: existing.message_id, digest };
    }
    const sent = await api.call('sendMessage', {
      chat_id: target.chatId,
      message_thread_id: target.threadId,
      text: rendered,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });
    if (!Number.isSafeInteger(sent?.message_id) || sent.message_id <= 0) throw typed('mission_anchor_unconfirmed', 'mission anchor send was not confirmed');
    store.upsertMissionPin({
      project: anchorKey,
      chatId: target.chatId,
      threadId: target.threadId,
      messageId: sent.message_id,
      digest,
      pinned: false,
      updatedAt: at,
    });
    const pinned = await api.call('pinChatMessage', {
      chat_id: target.chatId,
      message_id: sent.message_id,
      disable_notification: true,
    });
    if (pinned !== true) throw typed('mission_pin_unconfirmed', 'mission anchor pin was not confirmed');
    store.upsertMissionPin({
      project: anchorKey,
      chatId: target.chatId,
      threadId: target.threadId,
      messageId: sent.message_id,
      digest,
      pinned: true,
      updatedAt: now(),
    });
    return { project: canonicalKey, status: 'pinned', messageId: sent.message_id, digest };
  }

  async function refresh(store, api, snapshot) {
    const configured = routes();
    const seenTopics = new Set();
    const results = [];
    const errors = [];
    for (const project of MISSION_PROJECTS) {
      const topic = configured[project]?.topic;
      if (!topic || seenTopics.has(topic)) continue;
      seenTopics.add(topic);
      try {
        results.push(await refreshProject(store, api, snapshot, project));
      } catch (error) {
        errors.push({ project, code: error?.code ?? 'mission_pin_failed' });
      }
    }
    return { results, errors };
  }

  return { refreshProject, refresh, routes };
}
