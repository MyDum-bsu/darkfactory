import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from './config.mjs';
import { openStore } from './store.mjs';
import { TelegramApi } from './telegram-api.mjs';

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
    store.markFailed(job.id, { code: 'telegram_rejected' });
    return true;
  }
  try {
    const result = await api.call(job.method, job.params, signal);
    store.markSent(job.id, result);
    return true;
  } catch (error) {
    if (error?.code === 'telegram_rejected') {
      store.markFailed(job.id, error);
      return true;
    }
    throw error;
  }
}

async function pollLoop(store, api, signal) {
  while (!signal.aborted) {
    try {
      await pollOnce(store, api, signal);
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

export async function main(env = process.env) {
  let config;
  try {
    config = loadConfig(env);
  } catch {
    console.error('config_insecure_or_missing');
    process.exitCode = 78;
    return;
  }
  let store;
  try {
    store = openStore(env.TELEGRAM_DB_PATH, config);
  } catch (error) {
    if (error?.code === 'store_insecure_or_missing') {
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
  const api = new TelegramApi(config.token);
  try {
    const running = [pollLoop(store, api, controller.signal), dispatchLoop(store, api, controller.signal)];
    try {
      await Promise.all(running);
    } finally {
      controller.abort();
      await Promise.allSettled(running);
    }
  } catch {
    console.error('telegram_bridge_failed');
    process.exitCode = 1;
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    store.close();
  }
}

if (import.meta.main) {
  main().catch(() => {
    console.error('telegram_bridge_failed');
    process.exitCode = 1;
  });
}
