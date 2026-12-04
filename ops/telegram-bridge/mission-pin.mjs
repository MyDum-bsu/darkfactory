import { createHash } from 'node:crypto';
import { loadTopicRoutes, normalizeProjectKey, resolveBoundTopic } from './alerts-router.mjs';
import { escapeHtml } from './format.mjs';
import { sanitizeIntakeText } from './inbox.mjs';

export const MISSION_PROJECTS = Object.freeze([
  'darkfactory',
  'hilbert',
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

function projectRows(snapshot, project) {
  const board = Array.isArray(snapshot?.boardExplorer?.projects)
    ? snapshot.boardExplorer.projects.find(row => row?.id === project)
    : null;
  if (board?.lanes) {
    const lane = name => Array.isArray(board.lanes[name]) ? board.lanes[name] : [];
    return {
      active: lane('running'),
      ready: lane('ready'),
      blocked: [...lane('blocked'), ...lane('needsOwner')],
    };
  }
  const matches = row => normalizeProjectKey(row?.project ?? row?.repoId ?? row?.repo_id ?? row?.channel ?? '') === project;
  const rows = key => (Array.isArray(snapshot?.[key]) ? snapshot[key] : []).filter(matches);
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

function missionFor(project, snapshot, route) {
  const candidates = [
    route?.mission,
    snapshot?.missions?.[project],
    snapshot?.projectMissions?.[project],
    Array.isArray(snapshot?.boardExplorer?.projects)
      ? snapshot.boardExplorer.projects.find(row => row?.id === project)?.mission : null,
    Array.isArray(snapshot?.projects)
      ? snapshot.projects.find(row => row?.id === project || row?.project === project || row?.repo_id === project)?.mission : null,
  ];
  for (const candidate of candidates) {
    const value = clean(candidate, 300);
    if (value) return value;
  }
  return 'mission not configured';
}

export function renderMissionAnchor(project, snapshot, route = {}) {
  const key = normalizeProjectKey(project);
  if (!key) throw new TypeError('project must be a nonempty project key');
  const rows = projectRows(snapshot, key);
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
    `Mission: ${escapeHtml(missionFor(key, snapshot, route))}`,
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
    const route = key ? routes()[key] : null;
    if (!route?.topic) throw typed('mission_topic_unbound', `mission topic is not configured: ${project}`);
    const target = topicBinding(store, route.topic);
    const rendered = renderMissionAnchor(key, snapshot, route);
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
        return { project: key, status: digestChanged ? 'edited' : 'pinned', messageId: existing.message_id, digest };
      }
      if (digestChanged) return { project: key, status: 'edited', messageId: existing.message_id, digest };
      return { project: key, status: 'unchanged', messageId: existing.message_id, digest };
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
    return { project: key, status: 'pinned', messageId: sent.message_id, digest };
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
