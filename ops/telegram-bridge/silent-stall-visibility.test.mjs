import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createAlertsRouter } from './v1/alerts-router.mjs';
import { openStore } from './store.mjs';
import { chronicleEvents, healthyDaemonProgress, silentStallAlerts } from './v1/silent-stall-visibility.mjs';

const iso = ms => new Date(ms).toISOString();
const tickError = (ms, code, project = 'darkfactory') => ({ ts: iso(ms), kind: 'daemon.tick_error', project,
  detail: { code } });
const tick = (ms, project = 'darkfactory') => ({ ts: iso(ms), kind: 'daemon.tick', project, phase: 'working' });

test('level 0 emits no notice for healthy working and checking ticks', () => {
  const snapshot = { ts: iso(100_000), eventsTail: [tick(0), tick(60_000)], boardExplorer: { projects: [] }, telemetry: { attempts: [] } };
  assert.deepEqual(silentStallAlerts(snapshot, { nowMs: 100_000 }), []);
  assert.deepEqual(chronicleEvents(snapshot), []);
});

test('healthy daemon progress requires the latest bounded daemon event and normalizes project keys', () => {
  const failure = [tick(0), tickError(10_000, 'integration_seed_mismatch')];
  assert.equal(healthyDaemonProgress({ eventsTail: failure }, 'darkfactory', { nowMs: 320_000 }), false);
  const recovered = [...failure, tick(320_000)];
  assert.equal(healthyDaemonProgress({ eventsTail: recovered }, 'darkfactory', { nowMs: 320_000 }), true);
  const futureOnly = [tickError(10_000, 'integration_seed_mismatch'), tick(321_000)];
  assert.equal(healthyDaemonProgress({ eventsTail: futureOnly }, 'darkfactory', { nowMs: 320_000 }), false);
  const otherDaemonState = [...recovered, { ts: iso(330_000), kind: 'daemon.notice', project: 'darkfactory' }];
  assert.equal(healthyDaemonProgress({ eventsTail: otherDaemonState }, 'darkfactory', { nowMs: 330_000 }), false);
  for (const [channel, wanted] of [['darkfactory/pilot', 'darkfactory'], ['iva_bot', 'iva-bot']]) {
    const snapshot = { eventsTail: [{ ts: iso(320_000), kind: 'daemon.tick', project: 'proj_df01', channel }] };
    assert.equal(healthyDaemonProgress(snapshot, wanted, { nowMs: 320_000 }), true);
  }
});

test('level 1 chronicles completion and automatic transient recovery once with silent notification shape', () => {
  const snapshot = {
    eventsTail: [
      { ts: iso(1000), kind: 'completed', project: 'darkfactory', task_id: '44', attempt_id: 'a', epoch: 2, detail: { sha: 'abc' } },
      { ts: iso(2000), kind: 'transient_recovery', project: 'darkfactory', task_id: '44', attempt_id: 'a', epoch: 2,
        detail: { phase: 'resume', attempt: 2, maxAttempts: 3, reason_code: 'provider_transient', outcome: 'recovered' } },
    ],
    telemetry: { attempts: [] },
  };
  const rows = chronicleEvents(snapshot);
  assert.deepEqual(rows.map(row => [row.level, row.kind]), [[1, 'task_completed'], [1, 'transient_recovery']]);
  assert.equal(rows[0].disable_notification, true);
  assert.equal(rows[1].text.includes('attempt 2/3'), true);
  assert.equal(rows[1].text.includes('provider_transient'), true);
  assert.deepEqual(chronicleEvents(snapshot).map(row => row.dedupeKey), rows.map(row => row.dedupeKey));
  const direct = chronicleEvents({ eventsTail: [{ kind: 'transient_recovery', project: 'darkfactory', task_id: '45',
    attempt_id: 'b', epoch: 1, phase: 'l2_review', attempt: 1, maxAttempts: 3,
    reason_code: 'provider_quota_exhausted', outcome: 'cooldown_scheduled' }] });
  assert.equal(direct.length, 1);
  assert.match(direct[0].text, /phase=l2_review|l2_review/);
  assert.match(direct[0].text, /attempt 1\/3/);
  assert.match(direct[0].text, /reason_code provider_quota_exhausted/);
  assert.match(direct[0].text, /outcome cooldown_scheduled/);
});

test('level 2 detects continuous repeated tick_error only after five minutes and clears on healthy progress', () => {
  const project = 'darkfactory';
  const events = [tickError(0, 'integration_seed_mismatch'), tickError(120_000, 'integration_seed_mismatch'), tickError(301_000, 'integration_seed_mismatch')];
  assert.equal(silentStallAlerts({ ts: iso(301_000), eventsTail: events, boardExplorer: { projects: [] } }, { nowMs: 301_000 }).length, 1);
  assert.equal(silentStallAlerts({ ts: iso(299_000), eventsTail: events, boardExplorer: { projects: [] } }, { nowMs: 299_000 }).length, 0);
  const recovered = [...events, tick(302_000, project)];
  assert.equal(silentStallAlerts({ ts: iso(302_000), eventsTail: recovered, boardExplorer: { projects: [] } }, { nowMs: 302_000 }).length, 0);
  const interrupted = [tickError(0, 'integration_seed_mismatch'), tick(60_000, project),
    tickError(120_000, 'integration_seed_mismatch'), tickError(301_000, 'integration_seed_mismatch')];
  assert.equal(silentStallAlerts({ ts: iso(301_000), eventsTail: interrupted, boardExplorer: { projects: [] } }, { nowMs: 301_000 }).length, 0);
  const exactBoundary = [tickError(0, 'integration_seed_mismatch'), tickError(300_000, 'integration_seed_mismatch')];
  assert.equal(silentStallAlerts({ ts: iso(300_000), eventsTail: exactBoundary, boardExplorer: { projects: [] } }, { nowMs: 300_000 }).length, 0);
  const sparseThenQuiet = [tickError(0, 'integration_seed_mismatch'), tickError(10_000, 'integration_seed_mismatch')];
  assert.equal(silentStallAlerts({ ts: iso(400_000), eventsTail: sparseThenQuiet, boardExplorer: { projects: [] } }, { nowMs: 400_000 }).length, 0);
  const controllerNoise = [tickError(0, 'integration_seed_mismatch'),
    { ts: iso(60_000), kind: 'phase', project, phase: 'working' }, tickError(301_000, 'integration_seed_mismatch')];
  assert.equal(silentStallAlerts({ ts: iso(301_000), eventsTail: controllerNoise, boardExplorer: { projects: [] } }, { nowMs: 301_000 }).length, 1);
  const journalRows = [0, 120_000, 301_000].map(at => ({ ts: iso(at), event: 'tick_error', code: 'integration_seed_mismatch', project }));
  assert.equal(silentStallAlerts({ ts: iso(301_000), eventsTail: journalRows, boardExplorer: { projects: [] } }, { nowMs: 301_000 }).length, 1);
});

test('level 2 detects a ready project with no claimed or working progress after ten minutes', () => {
  const readyTask = { id: '50', state: 'ready', updatedAt: iso(0), title: 'stuck' };
  const project = { id: 'darkfactory', lanes: { ready: [readyTask], running: [], blocked: [], needsOwner: [], completed: [] } };
  const snapshot = { ts: iso(601_000), eventsTail: [], boardExplorer: { projects: [project] }, activeTrees: [] };
  const rows = silentStallAlerts(snapshot, { nowMs: 601_000 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cause, 'ready_without_progress');
  assert.equal(rows[0].project, 'darkfactory');
  assert.equal(silentStallAlerts({ ...snapshot, ts: iso(599_000) }, { nowMs: 599_000 }).length, 0);
  project.lanes.running = [{ id: '50', state: 'claimed' }];
  assert.equal(silentStallAlerts(snapshot, { nowMs: 601_000 }).length, 0);
});


test('ready stall honors kill switch and only live camelCase active trees suppress progress alerts', () => {
  const project = { id: 'darkfactory', paused: false, lanes: {
    ready: [{ id: '44', state: 'ready', updatedAt: iso(0) }], running: [], claimed: [], working: [] } };
  const snapshot = extra => ({ ts: iso(601_000), eventsTail: [], boardExplorer: { projects: [project] }, ...extra });
  assert.equal(silentStallAlerts(snapshot({ killSwitch: true, activeTrees: [] }), { nowMs: 601_000 }).length, 0);
  assert.equal(silentStallAlerts(snapshot({ killSwitch: false,
    activeTrees: [{ repoId: 'darkfactory', status: 'running' }] }), { nowMs: 601_000 }).length, 0);
  assert.equal(silentStallAlerts(snapshot({ killSwitch: false,
    activeTrees: [{ repoId: 'darkfactory', status: 'done' }] }), { nowMs: 601_000 }).length, 1);
});

test('alerts router sends loud deduplicated stall alerts and silent chronicles then resolves recovery', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'telegram-stall-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, { botId: '123456', ownerId: 12345, groupChatId: -10067890 });
  t.after(() => store.close());
  store.bindTopic('darkfactory', -10067890, 901);
  const events = [
    { ts: iso(0), kind: 'completed', project: 'darkfactory', task_id: '44', epoch: 2, attempt_id: 'a', detail: { sha: 'abc' } },
    { ts: iso(1), kind: 'transient_recovery', project: 'darkfactory', task_id: '44', epoch: 2, attempt_id: 'a',
      detail: { phase: 'resume', attempt: 1, maxAttempts: 3, reason_code: 'provider_transient', outcome: 'recovered' } },
    tickError(10_000, 'integration_seed_mismatch'), tickError(120_000, 'integration_seed_mismatch'), tickError(311_000, 'integration_seed_mismatch'),
  ];
  let clock = 311_000;
  const router = createAlertsRouter({ now: () => clock });
  const first = router.processSnapshot(store, { ts: iso(311_000), eventsTail: events, boardExplorer: { projects: [] } });
  assert.equal(first.sent, 1);
  assert.equal(first.chronicled, 2);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const rows = db.prepare('SELECT payload FROM outbox_queue WHERE method=? ORDER BY id').all('sendMessage')
    .map(row => JSON.parse(row.payload));
  db.close();
  assert.equal(rows.length, 3);
  assert.equal(rows.filter(row => row.disable_notification === true).length, 2);
  assert.equal(rows.filter(row => row.disable_notification !== true).length, 1);
  assert.match(rows.find(row => row.disable_notification !== true).text, /repeated tick_error/);

  const repeat = router.processSnapshot(store, { ts: iso(311_000), eventsTail: events, boardExplorer: { projects: [] } });
  assert.equal(repeat.sent, 0);
  assert.equal(repeat.chronicled, 0);
  const withoutEvidence = router.processSnapshot(store, { ts: iso(312_000), eventsTail: [], boardExplorer: { projects: [] } });
  assert.equal(withoutEvidence.resolved, 0, 'missing tail evidence alone is not proof of recovery');
  clock = 320_000;
  const healthy = { ts: iso(320_000), eventsTail: [tick(320_000)], boardExplorer: { projects: [] } };
  const cleared = router.processSnapshot(store, healthy);
  assert.equal(cleared.resolved, 1);
  const after = new DatabaseSync(dbPath, { readOnly: true });
  const resolved = after.prepare('SELECT payload FROM outbox_queue WHERE method=? ORDER BY id').all('sendMessage')
    .map(row => JSON.parse(row.payload)).at(-1);
  after.close();
  assert.match(resolved.text, /^Resolved: /);
});

test('alerts router uses its clock for stall thresholds and routes internal project ids through channel', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'telegram-stall-route-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openStore(join(dir, 'bridge.db'), { botId: '123456', ownerId: 12345, groupChatId: -10067890 });
  t.after(() => store.close());
  store.bindTopic('darkfactory', -10067890, 901);
  const earlyRouter = createAlertsRouter({ now: () => 120_000 });
  const early = earlyRouter.processSnapshot(store, { ts: iso(120_000),
    eventsTail: [tickError(0, 'integration_seed_mismatch'), tickError(60_000, 'integration_seed_mismatch')],
    boardExplorer: { projects: [] } });
  assert.equal(early.sent, 0);
  assert.equal(early.active, 0);

  const routedError = at => ({ ts: iso(at), kind: 'daemon.tick_error', project: 'proj_df01', channel: 'darkfactory/pilot',
    detail: { code: 'integration_seed_mismatch' } });
  const routedTick = at => ({ ts: iso(at), kind: 'daemon.tick', project: 'proj_df01', channel: 'darkfactory/pilot' });
  const productionEvents = [
    routedError(0), routedError(301_000),
    { ts: iso(302_000), kind: 'completed', project: 'proj_df01', channel: 'darkfactory/pilot', task_id: '44', epoch: 2, attempt_id: 'a', detail: { sha: 'abc' } },
  ];
  let clock = 302_000;
  const router = createAlertsRouter({ now: () => clock });
  const result = router.processSnapshot(store, { ts: iso(302_000), eventsTail: productionEvents, boardExplorer: { projects: [] } });
  assert.deepEqual(result.errors, []);
  assert.equal(result.sent, 1);
  assert.equal(result.chronicled, 1);

  clock = 312_000;
  const stillFailing = router.processSnapshot(store, { ts: iso(312_000),
    eventsTail: [routedTick(0), routedError(10_000)], boardExplorer: { projects: [] } });
  assert.equal(stillFailing.resolved, 0, 'a stale tick before the latest tick_error is not recovery');
  clock = 320_000;
  const recovered = router.processSnapshot(store, { ts: iso(320_000),
    eventsTail: [routedTick(320_000)], boardExplorer: { projects: [] } });
  assert.equal(recovered.resolved, 1, 'normalized project keys resolve on the latest healthy tick');
});
