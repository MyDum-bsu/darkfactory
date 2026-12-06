import { createHash } from 'node:crypto';
import { normalizeProjectKey } from './project-key.mjs';

const TICK_ERROR_STALL_MS = 5 * 60 * 1000;
const READY_STALL_MS = 10 * 60 * 1000;

function ms(value) {
  if (Number.isFinite(value)) return value;
  const parsed = Date.parse(value ?? '');
  return Number.isFinite(parsed) ? parsed : null;
}
function clean(value, limit = 180) {
  return String(value ?? '').replace(/[^\x20-\x7E]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit);
}
function projectOf(event) {
  const project = clean(event?.project ?? event?.detail?.project ?? '', 80);
  const fallback = clean(event?.channel ?? event?.repo_id ?? event?.repoId ??
    event?.detail?.channel ?? event?.detail?.repo_id ?? event?.detail?.repoId ?? '', 80);
  // Controller project identifiers are internal proj_* ids, not Telegram route
  // slugs. The enrolled channel/repo id is the owner-visible project route.
  if (/^proj_[a-z0-9]+$/.test(project) && fallback) return fallback;
  return project || fallback || null;
}
function hash(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 24);
}
function laneRows(project, lane) {
  return Array.isArray(project?.lanes?.[lane]) ? project.lanes[lane] : [];
}
function projectRunning(project) {
  return ['running', 'claimed', 'working', 'checking'].some(lane => laneRows(project, lane).length > 0);
}
function daemonEventName(event) {
  if (typeof event?.kind === 'string' && event.kind.startsWith('daemon.')) return event.kind.slice('daemon.'.length);
  if (typeof event?.event === 'string') return event.event;
  return null;
}

export function healthyDaemonProgress(snapshot, project, { nowMs = ms(snapshot?.ts) ?? Date.now() } = {}) {
  const wanted = normalizeProjectKey(project);
  if (!wanted) return false;
  const events = Array.isArray(snapshot?.eventsTail) ? snapshot.eventsTail : [];
  let latest = null;
  for (const [index, event] of events.entries()) {
    const at = ms(event?.ts ?? event?.at ?? event?.timestamp);
    if (at === null || at > nowMs) continue;
    const name = daemonEventName(event);
    if (name === null || normalizeProjectKey(projectOf(event)) !== wanted) continue;
    if (!latest || at > latest.at || (at === latest.at && index > latest.index)) latest = { at, index, name };
  }
  return latest?.name === 'tick';
}

export function silentStallAlerts(snapshot, { nowMs = ms(snapshot?.ts) ?? Date.now() } = {}) {
  const rows = [];
  const events = Array.isArray(snapshot?.eventsTail) ? snapshot.eventsTail : [];
  const errors = new Map();
  const ordered = events.map(event => ({ event, at: ms(event?.ts ?? event?.at ?? event?.timestamp) }))
    .filter(row => row.at !== null && row.at <= nowMs)
    .sort((a, b) => a.at - b.at);
  for (const { event, at } of ordered) {
    const project = projectOf(event);
    if (!project) continue;
    const daemonEvent = daemonEventName(event);
    if (daemonEvent === null) continue;
    if (daemonEvent === 'tick_error') {
      const row = errors.get(project) ?? { first: at, last: at, count: 0, code: null };
      row.count += 1;
      row.last = at;
      row.code = clean(event.detail?.code ?? event.code ?? event.reason ?? 'tick_error', 120) || 'tick_error';
      errors.set(project, row);
    } else {
      errors.delete(project);
    }
  }
  for (const [project, row] of errors) {
    if (row.count < 2) continue;
    if (row.last - row.first <= TICK_ERROR_STALL_MS) continue;
    rows.push({ level: 2, kind: 'silent_stall', cause: 'repeated_tick_error', project,
      code: row.code, sinceMs: row.first,
      dedupeKey: `silent-stall:tick-error:${project}:${row.code}`,
      title: `Silent stall: repeated tick_error in ${project}`,
      message: `daemon tick_error repeated for more than 5 minutes; cause ${row.code}` });
  }

  const activeTrees = Array.isArray(snapshot?.activeTrees) ? snapshot.activeTrees : [];
  for (const project of Array.isArray(snapshot?.boardExplorer?.projects) ? snapshot.boardExplorer.projects : []) {
    if (!project || snapshot?.killSwitch === true || project.paused === true || projectRunning(project)) continue;
    const projectId = clean(project.id ?? project.project ?? project.repo_id ?? '', 80);
    if (!projectId) continue;
    if (activeTrees.some(tree => {
      const status = String(tree?.status ?? tree?.phase ?? 'running').toLowerCase();
      const live = !['done', 'hold', 'pass', 'completed', 'failed', 'terminal'].includes(status);
      const repo = clean(tree?.project ?? tree?.repo_id ?? tree?.repoId ?? tree?.slot?.repo_id ?? tree?.slot?.repoId ?? '', 80);
      return live && repo === projectId;
    })) continue;
    let oldest = null;
    for (const task of laneRows(project, 'ready')) {
      const at = ms(task?.updatedAt ?? task?.updated_at ?? task?.createdAt ?? task?.created_at);
      if (at !== null) oldest = oldest === null ? at : Math.min(oldest, at);
    }
    if (oldest === null || nowMs - oldest <= READY_STALL_MS) continue;
    rows.push({ level: 2, kind: 'silent_stall', cause: 'ready_without_progress', project: projectId,
      code: 'ready_without_progress', sinceMs: oldest,
      dedupeKey: `silent-stall:ready:${projectId}`,
      title: `Silent stall: ready tasks have no worker in ${projectId}`,
      message: 'ready tasks have had no claimed or working progress for more than 10 minutes' });
  }
  rows.sort((a, b) => a.dedupeKey < b.dedupeKey ? -1 : a.dedupeKey > b.dedupeKey ? 1 : 0);
  return rows;
}

export function chronicleEvents(snapshot) {
  const rows = [];
  const seen = new Set();
  for (const event of Array.isArray(snapshot?.eventsTail) ? snapshot.eventsTail : []) {
    if (!event || typeof event !== 'object') continue;
    const project = projectOf(event) ?? 'cross-project';
    const taskId = clean(event.task_id ?? event.detail?.task_id ?? '', 80);
    const epoch = Number.isSafeInteger(event.epoch) ? event.epoch : null;
    const attempt = clean(event.attempt_id ?? event.detail?.attempt_id ?? '', 120);
    if (event.kind === 'completed') {
      const sha = clean(event.detail?.sha ?? event.sha ?? '', 80);
      const dedupeKey = `completed:${project}:${taskId}:${epoch}:${attempt}:${sha}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      rows.push({ level: 1, kind: 'task_completed', project, taskId, epoch, dedupeKey,
        disable_notification: true,
        text: clean(`completed task #${taskId || '?'} epoch ${epoch ?? '?'} sha ${sha || 'unknown'}`) });
    }
    if (event.kind === 'transient_recovery') {
      const detail = event.detail && typeof event.detail === 'object' ? event.detail : {};
      const numberField = key => Number.isSafeInteger(detail[key]) ? detail[key]
        : Number.isSafeInteger(event[key]) ? event[key] : null;
      const attemptNo = numberField('attempt') ?? 1;
      const maxAttempts = numberField('maxAttempts') ?? 3;
      const reason = clean(detail.reason_code ?? event.reason_code ?? event.reason ?? 'transient', 80) || 'transient';
      const outcome = clean(detail.outcome ?? event.outcome ?? 'recovered', 60) || 'recovered';
      const phase = clean(detail.phase ?? event.phase ?? 'resume', 60) || 'resume';
      const dedupeKey = `recovery:${project}:${taskId}:${epoch}:${attempt}:${phase}:${attemptNo}:${reason}:${outcome}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      rows.push({ level: 1, kind: 'transient_recovery', project, taskId, epoch, dedupeKey,
        disable_notification: true,
        text: clean(`auto recovery ${phase}; attempt ${attemptNo}/${maxAttempts}; reason_code ${reason}; outcome ${outcome}`) });
    }
  }
  for (const row of rows) row.fingerprint = hash(row.dedupeKey);
  return rows;
}
