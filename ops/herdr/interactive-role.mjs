#!/usr/bin/env node
// The desktop passes two identifiers. The worker decides what they mean.
// This outer PTY is for a human Lead only. No controller, Board or raw send.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ASTRA_MODEL, ASTRA_EFFORT } from '../../board_pipeline/astra-responses.mjs';
import { resolveHerdrSpace } from '../../board_pipeline/herdr-spaces.mjs';
import { kernelLock } from '../../board_pipeline/slot.mjs';
import { status7501, workerDisplayState } from '../../board_pipeline/status-7501.mjs';
import { ROLE_GUARD } from './app/mods/spaces/roles.js';
import { interactiveRecovery } from './resume-7577.mjs';
import { loadRoles } from './roles-registry.mjs';

const execute = promisify(execFile);
const deny = () => { throw Error('lead_registration_denied'); };
const trusted = info => [0, process.getuid()].includes(info.uid) && !(info.mode & 0o022);
const own = info => trusted(info) && info.uid === process.getuid();
const pathEnv = '/usr/local/bin:/usr/bin:/bin';
const project = Object.freeze({ role: 'lead' });

async function program(path) {
  const file = await stat(path);
  if (!file.isFile() || !trusted(file) || !(file.mode & 0o111)) deny();
  return path;
}

async function leadLock(home, cwd) {
  const dir = join(home, '.local/state/darkfactory/lead-locks');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory() || !own(info) || (info.mode & 0o077) || await realpath(dir) !== dir) deny();
  return kernelLock(join(dir, createHash('sha256').update(cwd).digest('hex') + '.lock'));
}

function childEnv(env, home) {
  const pass = ['TERM', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION', 'COLORTERM', 'LANG', 'LC_ALL',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'XDG_STATE_HOME', 'HC_SESSION', 'HC_TERMINAL_ID'];
  return { HOME: home, PATH: pathEnv, ...Object.fromEntries(pass.filter(k => env[k]).map(k => [k, env[k]])) };
}

// A registration service must independently verify the session, mission,
// program identity and boot claim. A status word alone never enables keep.
function recovery({ token, helper, binding, call, hc, write }) {
  const check = async (op, key) => {
    const result = await call(helper, [op, binding.ref, binding.roleId, binding.space,
      binding.address, String(binding.createdMs), String(process.pid)]);
    return result?.ref === binding.ref && result[key] === true;
  };
  return interactiveRecovery({ env: { OSC7577_TOKEN: token }, binding, helper, hc, write,
    verified: () => check('--verify', 'rebootQualified'),
    closeDurably: () => check('--close', 'closed') });
}

// Events only invalidate the exact local snapshot. No untrusted line is
// parsed, buffered, or turned into a command. A slow refresh repairs gaps.
export function watchLead(address, env, invalidate, launch = spawn) {
  let stream, closed = false;
  const subscribe = () => {
    if (closed || stream) return;
    const source = launch('hc', ['events', '--json', '--terminal', address],
      { env, stdio: ['ignore', 'pipe', 'ignore'] });
    stream = source;
    source.stdout.on('data', invalidate);
    source.once('error', () => {});
    source.once('close', () => { if (stream === source) stream = null; });
  };
  subscribe();
  return {
    reconnect: subscribe,
    close() {
      closed = true;
      stream?.stdout.off('data', invalidate);
      stream?.kill();
    },
  };
}

export async function interactiveLead(args, {
  env = process.env, home = homedir(), cwd = process.cwd(), pid = process.pid, docsPath,
  call, start = spawn, write = frame => process.stdout.write(frame), interval = 30_000, watch = watchLead,
  log = code => process.stderr.write(code + '\n'),
} = {}) {
  const token = env.OSC7577_TOKEN;
  delete env.OSC7577_TOKEN;
  const [id, space] = args;
  const address = env.HC_TERMINAL_ID;
  if (args.length !== 2 || !/^t[0-9a-z]{1,12}$/.test(address) || !isAbsolute(home) ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(space) || await realpath(cwd) !== cwd) deny();
  const registry = env.DF_HERDR_ROLES_PATH ?? join(env.XDG_CONFIG_HOME || join(home, '.config'), 'darkfactory/roles.json');
  if (!isAbsolute(registry) || await realpath(registry) !== registry || !own(await lstat(registry))) deny();
  const roles = await loadRoles(registry, { WORKER_HOME: home, HUB_HOME: env.DF_HUB_HOME });
  const role = roles?.roles.find(item => item.id === id);
  if (role?.interactive !== 'lead-codex' || role.folder !== cwd) deny();
  await resolveHerdrSpace({ repo_id: id, repo_dir: cwd, herdr_space_name: role.spaces[0], herdrSpaceId: space }, { docsPath });
  const safeEnv = childEnv(env, home);
  call ??= async (bin, argv) => JSON.parse((await execute(bin, argv, {
    env: safeEnv, timeout: 5000, maxBuffer: 128 * 1024,
  })).stdout);
  const hc = argv => call('hc', argv);
  const folder = join(home, '.local/bin');
  const launcher = join(folder, 'df-herdr-interactive');
  const codex = await program(join(folder, 'codex'));
  const ref = randomBytes(16).toString('hex');
  const release = await leadLock(home, cwd);
  let createdMs, recover, timer, polling, pending, stream, finished = false;
  const stopObserving = () => {
    if (finished) return;
    finished = true;
    clearInterval(timer);
    clearTimeout(pending);
    stream?.close();
  };
  const read = async bound => {
    const row = await hc(['get', '--json', '--', address]);
    if (row?.state !== 'live' || row.address !== address || row.pid !== pid || row.cwd !== cwd ||
        !Number.isSafeInteger(row.created_ms) || row.created_ms <= 0 || typeof row.keep !== 'boolean' ||
        JSON.stringify(row.argv) !== JSON.stringify([launcher, id, space]) ||
        (createdMs !== undefined && row.created_ms !== createdMs)) deny();
    if (bound && (row.labels?.['darkfactory.registration'] !== ref || row.labels['darkfactory.role'] !== 'lead' ||
        row.labels['darkfactory.space'] !== space || row.labels['herdr.space'] !== space ||
        row.labels['herdr.tab'] !== 'Lead')) deny();
    return row;
  };
  const report = status => write(status7501(project, status));
  try {
    const first = await read(false);
    createdMs = first.created_ms;
    if (first.labels?.['darkfactory.role'] || first.labels?.['darkfactory.registration'] ||
        (first.labels?.['herdr.space'] && first.labels['herdr.space'] !== space)) deny();
    if (first.keep) await hc(['keep', '--json', '--off', '--', address]);
    if ((await read(false)).keep) deny();
    await hc(['label', '--json', '--', address, 'darkfactory.role=lead', 'darkfactory.space=' + space,
      'darkfactory.registration=' + ref, 'herdr.space=' + space, 'herdr.tab=Lead']);
    if ((await read(true)).keep) deny();
    // Core does not forward arbitrary client environment variables.
    // Only the worker registry can opt this specific Lead into recovery.
    if (role.recovery === 'osc7577') {
      const helper = await program(join(folder, 'df-herdr-resume'));
      recover = recovery({ token, helper, call, hc, write,
        binding: { ref, roleId: id, role: 'lead', address, createdMs, space, cwd, rebootQualified: true } });
    }
    const prompt = role.prompt.includes(ROLE_GUARD) ? role.prompt : ROLE_GUARD + '\n' + role.prompt;
    await report({ state: 'working', phase: 'start' });
    const child = start(codex, ['--no-daemon', '--model', ASTRA_MODEL, '--sandbox', 'read-only',
      '--ask-for-approval', 'never', '-c', 'model_provider="openai"',
      '-c', 'model_reasoning_effort="' + ASTRA_EFFORT + '"', '--', prompt], { cwd, env: safeEnv, stdio: 'inherit' });
    const result = new Promise(resolve => {
      child.once('error', () => resolve(1));
      child.once('exit', code => resolve(Number.isInteger(code) ? code : 1));
    });
    // Re-project only explicit native words. No silence-based readiness,
    // model output scraping, synthetic progress or automatic input.
    const projectStatus = async () => {
      const { status } = await read(true);
      if (status?.app === 'dflead' || !['idle', 'working', 'blocked', 'error', 'done'].includes(status?.state)) return;
      await report(workerDisplayState(status.state, { status }));
      if (recover && ['idle', 'done'].includes(status.state)) await recover.refresh();
    };
    const refresh = () => {
      pending = null;
      if (finished) return;
      if (polling) return invalidate();
      polling = projectStatus().catch(() => log('lead_status_unconfirmed')).finally(() => { polling = null; });
    };
    const invalidate = () => { if (!finished) pending ??= setTimeout(refresh, 200); };
    try { stream = watch(address, safeEnv, invalidate); }
    catch { log('lead_watch_unavailable'); }
    timer = setInterval(() => {
      try { stream?.reconnect(); } catch { log('lead_watch_unavailable'); }
      if (!pending && !polling) refresh();
    }, interval);
    const code = await result;
    stopObserving();
    await polling;
    if (recover) await recover.close();
    // Core clears a program's status when its PTY exits. Confirm the last
    // frame on the same live terminal before returning the child's exit code.
    const final = code === 0 ? { state: 'done', phase: 'exit' } : { state: 'error', phase: 'failed' };
    await report(final);
    for (const pause of [0, 50, 150]) {
      if (pause) await delay(pause);
      const last = await read(true).catch(() => null);
      if (!last) break;
      if (last.reported === true && last.status?.app === 'dflead' && last.status.state === final.state) return code;
    }
    log('lead_final_status_unconfirmed');
    return code;
  } finally {
    stopObserving();
    await release();
  }
}

if (process.argv[1] && await realpath(process.argv[1]).catch(() => null) === fileURLToPath(import.meta.url)) {
  try {
    if (!process.stdin.isTTY || !process.stdout.isTTY) deny();
    process.exitCode = await interactiveLead(process.argv.slice(2));
  } catch {
    process.stdout.write(status7501(project, { state: 'error', phase: 'launch' }));
    process.exitCode = 78;
  }
}
