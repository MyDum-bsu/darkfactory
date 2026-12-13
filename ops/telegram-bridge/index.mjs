import { existsSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { configSource, loadConfig } from './config.mjs';
import { acquireOwnerLock } from './owner-lock.mjs';

// Compatibility for v1 consumers. No legacy router or terminal driver is
// imported when running the dedicated forum bridge.
const legacy = () => import('./v1/bridge.mjs');
export const rolesLoader = env => async path => (await legacy()).rolesLoader(env)(path);
export const pollOnce = async (...args) => (await legacy()).pollOnce(...args);
export const dispatchOnce = async (...args) => (await legacy()).dispatchOnce(...args);
export const automationPass = async (...args) => (await legacy()).automationPass(...args);
export const automationLoop = async (...args) => (await legacy()).automationLoop(...args);
export const runBridge = async (...args) => (await legacy()).runBridge(...args);

export async function selectConfig(env) {
  const source = configSource(env);
  const version = source.TELEGRAM_OPS_VERSION ?? env.TELEGRAM_OPS_VERSION ?? '1';
  if (env.TELEGRAM_OPS_VERSION !== undefined && env.TELEGRAM_OPS_VERSION !== version) {
    throw new Error('version conflict');
  }
  if (version === '2' && env.TELEGRAM_ENV_FILE) {
    const { loadOpsConfig } = await import('./v2/config.mjs');
    return { version, config: loadOpsConfig(source) };
  }
  if (version !== '1' || source.TELEGRAM_OPS_USERNAME) throw new Error('invalid bridge version');
  return { version, config: loadConfig(source) };
}

export async function main(env = process.env, args = []) {
  let config, version, store, release;
  const db = env.TELEGRAM_DB_PATH;
  try {
    ({ config, version } = await selectConfig(env));
    if (args.length === 1 && args[0] === '--check-config' && version === '2') {
      console.log('telegram_ops_v2_config_ok');
      return;
    }
    if (typeof db !== 'string' || !isAbsolute(db)) throw new Error('invalid startup');
    if (args.length) {
      const inspect = args.length === 1 && ['--holds', '--intents'].includes(args[0]);
      const recover = args.length === 2 && ['--confirm-absent', '--confirm-unsent'].includes(args[0])
        && /^[0-9a-f]{64}$/.test(args[1]);
      if (version !== '2' || (!inspect && !recover) || !existsSync(db + '.ops-v2.sqlite')) {
        throw new Error('invalid recovery command');
      }
    }
  } catch {
    console.error('config_insecure_or_missing');
    process.exitCode = 78;
    return;
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    release = acquireOwnerLock(dirname(db));
    if (version === '2') {
      const { openState } = await import('./v2/state.mjs');
      store = openState(db + '.ops-v2.sqlite', config);
      if (args.length) {
        if (args[0] === '--holds') console.log(JSON.stringify(store.listHolds()));
        else if (args[0] === '--intents') console.log(JSON.stringify(store.listIntents()));
        else if (args[0] === '--confirm-absent' && store.confirmAbsent(args[1])) console.log('telegram_ops_v2_requeued');
        else if (args[0] === '--confirm-unsent' && store.confirmUnsent(args[1])) console.log('telegram_ops_v2_unsent_confirmed');
        else throw new Error('recovery not eligible');
        return;
      }
      const { bridge } = await import('./v2/bridge.mjs');
      await bridge({ config, state: store, signal: controller.signal }).run();
    } else {
      const { openStore } = await import('./store.mjs');
      store = openStore(db, config);
      await runBridge(env, config, store, controller);
    }
  } catch (err) {
    if (['owner_lock_insecure', 'store_insecure_or_missing', 'identity_mismatch', 'telegram_unauthorized'].includes(err.code)) {
      console.error('config_insecure_or_missing');
      process.exitCode = 78;
    } else {
      console.error(err.code === 'owner_busy' ? 'telegram_owner_busy' : 'telegram_bridge_failed');
      process.exitCode = 1;
    }
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    try { store?.close(); } finally { release?.(); }
  }
}

if (import.meta.main) {
  main(process.env, process.argv.slice(2)).catch(() => {
    console.error('telegram_bridge_failed');
    process.exitCode = 1;
  });
}
