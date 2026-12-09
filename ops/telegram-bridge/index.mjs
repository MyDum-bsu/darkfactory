import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadRoles } from '../herdr/roles-registry.mjs';
import { loadConfig } from './config.mjs';
import { createHerdrQuizRelay } from './herdr-quiz-relay.mjs';
import { createNeedsYouSync } from './needs-you-sync.mjs';
import { createRouter } from './router.mjs';
import { openStore } from './store.mjs';
import { TelegramApi, registerMenu } from './telegram-api.mjs';
import { createCockpit } from './cockpit.mjs';
import { acquireOwnerLock } from './quiet-digest.mjs';
import { createInboxIntake, createAsrTranscriber } from './inbox.mjs';
import { createAlertsRouter, seedTopicRoutes } from './alerts-router.mjs';
import { createMissionPin } from './mission-pin.mjs';
import { createHilbertHandoffServer } from './hilbert-handoff.mjs';
import { createTelegramEcosystemTriage } from './ecosystem-triage.mjs';

export async function pollOnce(store, api, signal) {
  const updates = await api.call('getUpdates', {
    offset: store.offset(),
    timeout: 30,
    allowed_updates: ['message', 'callback_query'],
  }, signal);
  if (!Array.isArray(updates)) throw Object.assign(new Error('telegram_unavailable'), { code: 'telegram_unavailable' });
  store.ingest(updates);
}

export async function dispatchOnce(store, api, signal) {
  const job = store.nextOutbox();
  if (!job) return false;
  if (!store.validOutboxJob(job)) {
    store.markFailed(job, { code: 'telegram_rejected' });
    return true;
  }
  if (store.claimPreviewSend?.(job) === false) return true;
  const cardGate = store.needsYou?.prepareDispatch?.(job);
  if (cardGate?.card && !cardGate.send) return true;
  const quizGate = store.herdrQuiz?.prepareDispatch?.(job);
  if (quizGate?.card && !quizGate.send) return true;
  try {
    const result = await api.call(job.method, job.params, signal);
    store.markSent(job, result);
    return true;
  } catch (error) {
    if (error?.code === 'telegram_rejected') {
      store.markFailed(job, error);
      return true;
    }
    if ((store.needsYou?.isCardSendJobKey?.(job.job_key) || job.job_key.startsWith('local:owner-preview:')) && error?.code === 'telegram_unavailable') {
      store.markFailed(job, error);
      return true;
    }
    throw error;
  }
}

async function pollLoop(store, api, router, signal) {
  while (!signal.aborted) {
    try {
      await pollOnce(store, api, signal);
      await router.processInbound(store, api, signal);
    } catch (error) {
      if (signal.aborted) break;
      if (error?.code !== 'telegram_unavailable') throw error;
      console.error('telegram_poll_unavailable');
      await delay(3000, undefined, { signal }).catch(() => {});
    }
  }
}

async function dispatchLoop(store, api, signal) {
  while (!signal.aborted) {
    try {
      const sent = await dispatchOnce(store, api, signal);
      if (!sent) await delay(500, undefined, { signal }).catch(() => {});
    } catch (error) {
      if (signal.aborted) break;
      if (error?.code !== 'telegram_unavailable') throw error;
      console.error('telegram_dispatch_unavailable');
      await delay(3000, undefined, { signal }).catch(() => {});
    }
  }
}

function emptyRoles() {
  return { schemaVersion: 1, roles: [] };
}

function probeWorkerImpl(url) {
  return async () => {
    if (!url) return false;
    try {
      const response = await fetch(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(5000) });
      const status = Number(response?.status);
      return Number.isSafeInteger(status) && status >= 200 && status < 300;
    } catch {
      return false;
    }
  };
}

function wakeWorkerImpl(instance, zone) {
  return async () => {
    if (!instance || !zone) throw Object.assign(new Error('wake is not configured'), { code: 'wake_unconfigured' });
    await new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn('gcloud', ['compute', 'instances', 'start', instance, '--zone', zone], { stdio: 'ignore' });
      } catch {
        reject(Object.assign(new Error('wake failed'), { code: 'wake_failed' }));
        return;
      }
      child.once('error', () => reject(Object.assign(new Error('wake failed'), { code: 'wake_failed' })));
      child.once('close', code => {
        if (code === 0) resolve();
        else reject(Object.assign(new Error('wake failed'), { code: 'wake_failed' }));
      });
    });
  };
}

function snapshotImplFor(path) {
  return () => {
    if (!path) return null;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };
}

function controlSnapshotImpl(config) {
  if (config.TELEGRAM_CONTROL_SNAPSHOT) return snapshotImplFor(config.TELEGRAM_CONTROL_SNAPSHOT);
  if (!config.DF_CONTROL_ROOM_URL) return async () => null;
  return async () => {
    const response = await fetch(new URL('/api/snapshot', config.DF_CONTROL_ROOM_URL), {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (Number(response?.status) !== 200) return null;
    const parsed = await response.json().catch(() => null);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  };
}

export async function automationPass(store, api, alertsRouter, missionPin, snapshotImpl, { alertsEnabled = true } = {}) {
  const snapshot = await snapshotImpl();
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return false;
  if (alertsEnabled !== false) {
    try {
      const alerts = alertsRouter.processSnapshot(store, snapshot);
      for (const failure of alerts.errors ?? []) console.error(`telegram_alert_skipped:${failure.taskId}:${failure.code}`);
    } catch (error) {
      console.error(`telegram_alerts_skipped:${error?.code ?? 'unknown'}`);
    }
  }
  try {
    const result = await missionPin.refresh(store, api, snapshot);
    for (const failure of result.errors) console.error(`telegram_mission_skipped:${failure.project}:${failure.code}`);
  } catch (error) {
    console.error(`telegram_mission_skipped:${error?.code ?? 'unknown'}`);
  }
  return true;
}

export async function automationLoop(store, api, alertsRouter, missionPin, snapshotImpl, signal, { alertsEnabled = true } = {}) {
  while (!signal.aborted) {
    try {
      await automationPass(store, api, alertsRouter, missionPin, snapshotImpl, { alertsEnabled });
    } catch (error) {
      if (!signal.aborted) console.error(`telegram_automation_unavailable:${error?.code ?? 'unknown'}`);
    }
    await delay(30000, undefined, { signal }).catch(() => {});
  }
}

export function rolesLoader(env) {
  return async path => {
    try {
      const loaded = await loadRoles(path, {
        HUB_HOME: env.DF_HUB_HOME ?? homedir(),
        WORKER_HOME: env.DF_WORKER_HOME ?? homedir(),
      });
      return loaded ?? emptyRoles();
    } catch {
      return emptyRoles();
    }
  };
}

export async function main(env = process.env) {
  let config;
  try {
    config = loadConfig(env);
  } catch {
    console.error('config_insecure_or_missing');
    process.exitCode = 78;
    return;
  }
  let store, release;
  try {
    if (typeof env.TELEGRAM_DB_PATH !== 'string' || !isAbsolute(env.TELEGRAM_DB_PATH)) {
      throw Object.assign(new Error('invalid database path'), { code: 'store_insecure_or_missing' });
    }
    release = acquireOwnerLock(dirname(env.TELEGRAM_DB_PATH));
    store = openStore(env.TELEGRAM_DB_PATH, config);
  } catch (error) {
    release?.();
    if (error?.code === 'owner_busy') {
      console.error('telegram_owner_busy');
      process.exitCode = 1;
    } else if (['owner_lock_insecure', 'store_insecure_or_missing'].includes(error?.code)) {
      console.error('config_insecure_or_missing');
      process.exitCode = 78;
    } else {
      console.error('telegram_bridge_failed');
      process.exitCode = 1;
    }
    return;
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    await runBridge(env, config, store, controller);
  } catch {
    console.error('telegram_bridge_failed');
    process.exitCode = 1;
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    try { store.close(); } finally { release(); }
  }
}

export async function runBridge(env, config, store, controller) {
  const api = new TelegramApi(config.token);
  const needsYouSync = config.DF_CONTROL_ROOM_URL ? createNeedsYouSync({
    store,
    baseUrl: config.DF_CONTROL_ROOM_URL,
    ownerWriteToken: config.DF_CONTROL_ROOM_WRITE_TOKEN,
    ownerId: config.ownerId,
    questionsOnly: config.TELEGRAM_NEEDS_YOU_QUESTIONS_ONLY === true,
  }) : null;
  const herdrQuizRelay = config.TELEGRAM_HERDR_QUIZ_HOSTS ? createHerdrQuizRelay({
    store,
    api,
    hosts: config.TELEGRAM_HERDR_QUIZ_HOSTS,
    ownerId: config.ownerId,
  }) : null;
  const configHome = env.XDG_CONFIG_HOME ?? join(homedir(), '.config');
  const stateHome = env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state');
  const rolesPath = config.TELEGRAM_ROLES_JSON ?? join(configHome, 'darkfactory', 'roles.json');
  const loadRolesImpl = rolesLoader(env);
  const cockpit = createCockpit({
    store, api, signal: controller.signal,
    baseUrl: config.DF_CONTROL_ROOM_URL,
    actionUrl: config.DF_CONTROL_ROOM_ACTION_URL,
    writeToken: config.DF_CONTROL_ROOM_WRITE_TOKEN,
    timeZone: config.TELEGRAM_DIGEST_TZ,
    snapshotImpl: config.TELEGRAM_CONTROL_SNAPSHOT ? snapshotImplFor(config.TELEGRAM_CONTROL_SNAPSHOT) : undefined,
    loadRegistry: () => loadRolesImpl(rolesPath),
  });
  const asrUrl = config.TELEGRAM_ASR_URL ?? 'http://127.0.0.1:44130/v1/audio/transcriptions';
  const downloadFileImpl = async (telegramApi, fileId) => {
    const info = await telegramApi.call('getFile', { file_id: fileId });
    return telegramApi.download(info.file_path);
  };
  const inboxIntake = createInboxIntake({
    stateDir: dirname(env.TELEGRAM_DB_PATH),
    downloadFileImpl,
    transcribeImpl: createAsrTranscriber({ asrUrl }),
  });
  const ecosystemTriage = createTelegramEcosystemTriage({
    store,
    stateDir: dirname(env.TELEGRAM_DB_PATH),
    ownerId: config.ownerId,
  });
  const topicRoutesPath = config.TELEGRAM_TOPIC_ROUTES_JSON ?? join(configHome, 'darkfactory', 'telegram-topic-routes.json');
  seedTopicRoutes(store, topicRoutesPath);
  const router = createRouter({
    cockpit, needsYouSync,
    herdrQuizRelay,
    inboxIntake,
    ecosystemTriage,
    rolesPath,
    hibernatedPath: join(stateHome, 'darkfactory', 'hibernator', 'hibernated-sessions.json'),
    inboxDir: config.TELEGRAM_INBOX_DIR ?? join(stateHome, 'darkfactory', 'telegram-inbox'),
    asrUrl,
    downloadFileImpl,
    probeWorker: probeWorkerImpl(config.TELEGRAM_WORKER_PROBE_URL),
    wakeWorker: wakeWorkerImpl(config.TELEGRAM_WORKER_GCE_INSTANCE, config.TELEGRAM_WORKER_GCE_ZONE),
    snapshotImpl: snapshotImplFor(config.TELEGRAM_CONTROL_SNAPSHOT),
    workerSshHost: config.TELEGRAM_WORKER_SSH_HOST ?? null,
    topicRoutesPath,
    hilbertBotUsername: config.DF_HILBERT_BOT_USERNAME,
    loadRolesImpl,
  });
  const alertsRouter = createAlertsRouter({ routesPath: topicRoutesPath });
  const missionPin = createMissionPin({ routesPath: topicRoutesPath });
  const automationSnapshot = controlSnapshotImpl(config);
  const { signal } = controller;
  const running = [registerMenu(api, config, signal), pollLoop(store, api, router, signal),
    dispatchLoop(store, api, signal), cockpit.digest.run(signal),
    automationLoop(store, api, alertsRouter, missionPin, automationSnapshot, signal, {
      alertsEnabled: config.TELEGRAM_ALERTS_ENABLED !== false,
    })];
  if (config.DF_HILBERT_HANDOFF_PORT !== undefined) {
    running.push((async () => {
      const handoff = await createHilbertHandoffServer({
        host: '127.0.0.1',
        port: config.DF_HILBERT_HANDOFF_PORT,
        token: config.DF_HILBERT_HANDOFF_TOKEN,
        store,
        stateDir: dirname(env.TELEGRAM_DB_PATH),
        topicRoutesPath,
        publishImpl: payload => api.call('sendMessage', payload, signal),
        snapshotImpl: automationSnapshot,
        signal,
      });
      await handoff.finished;
    })());
  }
  if (needsYouSync) running.push(needsYouSync.run(signal));
  if (herdrQuizRelay) running.push(herdrQuizRelay.run(signal));
  try {
    await Promise.all(running);
  } finally {
    controller.abort();
    router.close();
    await Promise.allSettled(running);
  }
}

if (import.meta.main) {
  main().catch(() => {
    console.error('telegram_bridge_failed');
    process.exitCode = 1;
  });
}
