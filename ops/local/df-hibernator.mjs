#!/usr/bin/env node
// Conservative local hibernator for declarative cloud-worker roles. Every
// ambiguity is a veto; there is no remote shell, cwd-only session guess, raw
// PID fallback, or app-server dependency.

import { execFile, spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { constants as fsConstants, realpathSync } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, readlink, realpath, rename, rm, stat } from 'node:fs/promises';
import { hostname, homedir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { kernelLock } from '../../board_pipeline/slot.mjs';
import { selectHibernatableRoles } from '../../board_pipeline/resource-steward.mjs';
import { loadRoles, rolesForSpace } from '../herdr/roles-registry.mjs';

const execFileAsync = promisify(execFile);
const sha256 = value => createHash('sha256').update(value).digest('hex');
const SESSION_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ADDRESS = /^t[0-9a-z]{1,12}$/;
const SLOT_RECORD = /^[a-f0-9]{64}\.json$/;
const SCOPE_RECORD = /^scope-[a-f0-9]{64}\.json$/;
const RUNTIME_NAME = /^(?:thr_[a-z0-9]+|df-[a-z0-9_-]{1,12}-[a-f0-9]{10}|subproc-[a-f0-9]{12})$/;
const MACHINE = 'cloud-worker';
const stripMachine = value => typeof value === 'string' && value.startsWith(`${MACHINE}/`) ? value.slice(MACHINE.length + 1) : value;
const normName = value => String(value ?? '').trim().toLowerCase();
const nowOf = env => typeof env.now === 'function' ? env.now() : Date.now();

function typed(code, message = code, cause) {
  return Object.assign(new Error(message, cause ? { cause } : undefined), { code });
}

function parseCli(argv) {
  if (!Array.isArray(argv)) throw typed('hibernator_argv_invalid');
  const key = JSON.stringify(argv);
  if (key === '[]' || key === '["--dry-run"]') return { mode: 'dry-run' };
  if (key === '["--apply"]') return { mode: 'apply' };
  if (key === '["list"]') return { mode: 'list' };
  if (argv[0] === 'claim' && argv.length === 5) return { mode: 'claim', spaceId: argv[1], roleId: argv[2], ticket: argv[3], folder: argv[4] };
  if (argv[0] === 'ack' && argv.length === 4) return { mode: 'ack', spaceId: argv[1], roleId: argv[2], ticket: argv[3] };
  throw typed('hibernator_argv_invalid');
}

function environment(overrides) {
  const home = overrides.home ?? homedir();
  const stateHome = overrides.stateHome ?? process.env.XDG_STATE_HOME ?? join(home, '.local', 'state');
  const configHome = overrides.configHome ?? process.env.XDG_CONFIG_HOME ?? join(home, '.config');
  const runtimeDir = process.env.XDG_RUNTIME_DIR ?? join('/run/user', String(userInfo().uid));
  return {
    home, stateHome, configHome,
    proc: overrides.proc ?? '/proc',
    // Production deliberately ignores inherited HC_SOCKET: the inspected local
    // pathname is exactly the pathname pinned into the hc environment below.
    socket: overrides.socket ?? join(runtimeDir, 'herdr-core', 'default.sock'),
    worker: overrides.worker,
    now: overrides.now ?? (() => Date.now()),
    hc: overrides.hc,
    signal: overrides.signal,
    env: overrides.env ?? process.env,
  };
}

async function productionWorker(env) {
  if (env.worker !== undefined) return env.worker === true;
  if (hostname() === MACHINE) return true;
  let machineId;
  try { machineId = (await readFile('/etc/machine-id', 'utf8')).trim(); }
  catch { return false; }
  const pinned = String(env.env.DF_HIBERNATOR_WORKER_ID ?? '').trim();
  return Boolean(pinned && machineId && pinned === machineId && /^[a-f0-9]{32}$/i.test(machineId));
}

function defaultHc(env) {
  return async args => {
    if (env.env.HC && !isAbsolute(env.env.HC)) throw typed('hc_path_invalid');
    const { stdout } = await execFileAsync(env.env.HC || 'hc', args, {
      timeout: 7000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, ...env.env, HC_SOCKET: env.socket, HC_SESSION: 'default' },
    });
    return JSON.parse(stdout);
  };
}

async function defaultSignal(target) {
  // pidfd is opened first; all proc evidence is then re-read through /proc and
  // explicitly checked before pidfd_send_signal. There is deliberately no
  // fallback if any guard or pidfd support is unavailable.
  const script = `
import os,signal,sys,hashlib
pid=int(sys.argv[1]); fd=os.pidfd_open(pid)
raw=open(f'/proc/{pid}/stat','rb').read().decode()
start=int(raw[raw.rindex(')')+2:].split()[19])
if start != int(sys.argv[2]): raise SystemExit(2)
cmd=open(f'/proc/{pid}/cmdline','rb').read()
if hashlib.sha256(cmd).hexdigest() != sys.argv[3]: raise SystemExit(3)
boot=open('/proc/sys/kernel/random/boot_id').read().strip()
if boot != sys.argv[4]: raise SystemExit(4)
cwd=os.readlink(f'/proc/{pid}/cwd')
if hashlib.sha256(os.path.realpath(cwd).encode()).hexdigest() != sys.argv[5]: raise SystemExit(5)
tasks=os.listdir(f'/proc/{pid}/task')
if not tasks: raise SystemExit(6)
for task in tasks:
    if open(f'/proc/{pid}/task/{task}/children').read().strip(): raise SystemExit(7)
sock=sys.argv[6]; listeners=0
for line in open('/proc/net/unix'):
    if sock not in line: continue
    fields=line.split()
    if not fields or fields[-1] != sock: raise SystemExit(8)
    if fields[3]=='00010000' and fields[4]=='0001' and fields[5]=='01': listeners += 1
    else: raise SystemExit(8)
if listeners != 1: raise SystemExit(8)
signal.pidfd_send_signal(fd,signal.SIGTERM)`;
  await execFileAsync('/usr/bin/python3', ['-I', '-c', script,
    String(target.pid), String(target.startTicks), String(target.cmdlineHash), String(target.bootId), String(target.folderHash), String(target.socket),
  ], { timeout: 5000 });
}

async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { throw typed('hibernator_json_invalid', 'hibernator_json_invalid', error); }
}

function terminalsFrom(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.terminals)) return payload.terminals;
  throw typed('hc_list_unusable');
}

async function hcList(env) {
  try { return terminalsFrom(await env.hc(['ls', '--all', '--json'])); }
  catch (error) { throw typed('hc_list_unusable', 'hc_list_unusable', error); }
}
const hcRead = async (env, address) => {
  try { return await env.hc(['read', '--json', '--lines', '0', '--', address]); }
  catch { return null; }
};
const hcGet = async (env, address) => {
  try { return await env.hc(['get', '--json', '--', address]); }
  catch { return null; }
};

function flattenLayout(root, out = []) {
  if (!root || typeof root !== 'object') return out;
  if (typeof root.content?.terminal === 'string') out.push(root.content.terminal);
  for (const child of Array.isArray(root.children) ? root.children : []) flattenLayout(child, out);
  return out;
}

async function loadWorkspace(env) {
  const docs = await readJson(join(env.stateHome, 'herdr-core', 'default', 'docs.json'));
  const rawSpaces = docs?.['herdr-app']?.value?.spaces;
  if (!Array.isArray(rawSpaces)) throw typed('workspace_unusable');
  const used = new Map(), ids = new Set(), names = new Set();
  const spaces = rawSpaces.map(raw => {
    if (!raw || typeof raw.id !== 'string' || !raw.id || typeof raw.name !== 'string' || !raw.name ||
        typeof raw.folder !== 'string' || !isAbsolute(raw.folder) || !Array.isArray(raw.tabs)) throw typed('workspace_unusable');
    if (raw.machine !== undefined && (typeof raw.machine !== 'string' || !raw.machine)) throw typed('workspace_unusable');
    const prefixedMachine = /^([a-z][a-z0-9-]*)\//.exec(raw.id)?.[1];
    const foreignMachine = raw.machine && raw.machine !== MACHINE ? raw.machine :
      prefixedMachine && prefixedMachine !== MACHINE ? prefixedMachine : null;
    const id = stripMachine(raw.id), name = normName(raw.name);
    if (ids.has(id) || names.has(name)) throw typed('workspace_unusable');
    ids.add(id); names.add(name);
    if (raw.tabs.some(tab => !tab || typeof tab.id !== 'string' || !tab.id || typeof tab.name !== 'string' || !tab.root) ||
        new Set(raw.tabs.map(tab => tab.id)).size !== raw.tabs.length) throw typed('workspace_unusable');
    // Herdr may leave non-role tabs unnamed. They fall back to their stable id
    // instead of making the entire workspace unusable. Role attestation is not
    // weakened: a blank name never matched a role tabName, and the id was
    // already an accepted terminal label binding for the same tab.
    const tabs = raw.tabs.map(tab => tab.name === '' ? { ...tab, name: tab.id } : tab);
    for (const tab of tabs) for (const address of flattenLayout(tab.root)) used.set(address, (used.get(address) ?? 0) + 1);
    return { ...raw, id, machine: foreignMachine ?? raw.machine ?? MACHINE, tabs };
  });
  return { spaces, addressUses: used };
}

async function loadRoleRegistry(env) {
  const configured = env.env.DF_HERDR_ROLES_PATH;
  if (configured !== undefined && !isAbsolute(configured)) throw typed('invalid_roles_path');
  const path = configured ?? join(env.configHome, 'darkfactory', 'roles.json');
  return await loadRoles(path, {
    HUB_HOME: env.env.DF_HUB_HOME,
    WORKER_HOME: env.env.DF_WORKER_HOME ?? env.home,
  }) ?? { schemaVersion: 1, roles: [] };
}

const canonical = async path => {
  if (typeof path !== 'string' || !isAbsolute(path)) throw typed('path_invalid');
  return realpath(path);
};
const procPath = (env, ...parts) => join(env.proc, ...parts);

async function readProcIdentity(env, pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw typed('process_identity_invalid');
  const base = procPath(env, String(pid));
  const owner = await lstat(base);
  if (!owner.isDirectory() || owner.uid !== process.getuid()) throw typed('process_identity_invalid');
  const [statText, cmdline, cwdLink, bootId] = await Promise.all([
    readFile(join(base, 'stat'), 'utf8'), readFile(join(base, 'cmdline')), readlink(join(base, 'cwd')),
    readFile(procPath(env, 'sys/kernel/random/boot_id'), 'utf8'),
  ]);
  const close = statText.lastIndexOf(')');
  if (close < 0) throw typed('process_identity_invalid');
  const startTicks = Number(statText.slice(close + 2).split(/\s+/)[19]);
  if (!Number.isSafeInteger(startTicks) || startTicks < 0) throw typed('process_identity_invalid');
  const argv = cmdline.toString('utf8').split('\0').filter(Boolean);
  const cwd = await canonical(cwdLink);
  const boot = bootId.trim();
  if (!boot || boot.length > 128) throw typed('process_identity_invalid');
  return { pid, startTicks, argv, cwd, bootId: boot, cmdlineHash: sha256(cmdline) };
}

async function processStoreRoots(env, pid) {
  let raw;
  try { raw = await readFile(procPath(env, String(pid), 'environ')); }
  catch { throw typed('process_environment_unreadable'); }
  const vars = new Map();
  for (const part of raw.toString('utf8').split('\0')) {
    const index = part.indexOf('=');
    if (index > 0 && ['HOME', 'CODEX_HOME'].includes(part.slice(0, index))) vars.set(part.slice(0, index), part.slice(index + 1));
  }
  const home = vars.get('HOME') ?? env.home;
  if (home !== env.home) throw typed('session_store_nondefault');
  const codexHome = vars.get('CODEX_HOME') ?? join(home, '.codex');
  if (codexHome !== join(env.home, '.codex')) throw typed('session_store_nondefault');
  return { home, codexHome };
}

async function childrenFree(env, pid) {
  let tasks;
  try { tasks = await readdir(procPath(env, String(pid), 'task')); }
  catch { return false; }
  if (!tasks.length || tasks.length > 4096) return false;
  for (const task of tasks) {
    if (!/^\d+$/.test(task)) return false;
    try {
      if ((await readFile(procPath(env, String(pid), 'task', task, 'children'), 'utf8')).trim() !== '') return false;
    } catch { return false; }
  }
  return true;
}

async function socketQuiet(env) {
  let text;
  try { text = await readFile(procPath(env, 'net/unix'), 'utf8'); }
  catch { return false; }
  let listeners = 0;
  for (const line of text.split('\n')) {
    if (!line.includes(env.socket)) continue;
    const fields = line.trim().split(/\s+/);
    if (fields.at(-1) !== env.socket) return false;
    if (fields[3] === '00010000' && fields[4] === '0001' && fields[5] === '01') listeners++;
    else return false;
  }
  return listeners === 1;
}

function explicitSession(argv) {
  if (!Array.isArray(argv) || !argv.length) return null;
  const harness = basename(argv[0]);
  if (!['agy', 'codex'].includes(harness)) return null;
  if (argv.slice(1).some(arg => ['--continue', '--last', '--project', '--remote'].includes(arg))) return { denied: true };
  if (harness === 'codex') {
    if (argv.length === 1) return { harness, sessionId: null, agySkipPermissions: false };
    return argv[1] === 'resume' && argv.length === 3 && SESSION_ID.test(argv[2] ?? '')
      ? { harness, sessionId: argv[2], agySkipPermissions: false } : { denied: true };
  }
  let sessionId = null, count = 0, agySkipPermissions = false;
  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--') break;
    if (arg === '--dangerously-skip-permissions') { agySkipPermissions = true; continue; }
    if (['--resume', '--conversation', '-r'].includes(arg)) {
      count++; sessionId = argv[index + 1]; index++; continue;
    }
    if (['-i', '--prompt'].includes(arg) && index + 1 < argv.length) { index++; continue; }
    return { denied: true };
  }
  if (count > 1 || (count === 1 && !SESSION_ID.test(sessionId ?? ''))) return { denied: true };
  return { harness, sessionId: count ? sessionId : null, agySkipPermissions };
}

async function secureArtifactFd(path, maxBytes) {
  const parent = dirname(path);
  try {
    if (await realpath(parent) !== parent) throw typed('session_artifact_unreadable');
    const parentInfo = await lstat(parent);
    if (!parentInfo.isDirectory() || parentInfo.uid !== process.getuid()) throw typed('session_artifact_unreadable');
  } catch (error) {
    throw typed('session_artifact_unreadable', 'session_artifact_unreadable', error);
  }
  let info;
  try { info = await lstat(path); }
  catch (error) {
    if (error?.code === 'ENOENT') throw typed('session_artifact_missing');
    throw typed('session_artifact_unreadable', 'session_artifact_unreadable', error);
  }
  if (!info.isFile() || info.uid !== process.getuid() || info.size <= 0 || info.size > maxBytes ||
      await realpath(path).catch(() => null) !== path) {
    throw typed('session_artifact_invalid');
  }
  let fd;
  try {
    fd = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
    const opened = await fd.stat();
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) throw typed('session_artifact_invalid');
    return { fd, info };
  } catch (error) {
    try { await fd?.close(); } catch {}
    if (error?.code === 'ENOENT') throw typed('session_artifact_missing');
    if (error?.code?.startsWith('session_artifact')) throw error;
    throw typed('session_artifact_unreadable', 'session_artifact_unreadable', error);
  }
}

async function validateAgyArtifact(env, sessionId, expectedPath = null) {
  if (!UUID.test(sessionId)) throw typed('session_artifact_invalid');
  const rel = join('.gemini', 'antigravity-cli', 'conversations', `${sessionId}.db`);
  if (expectedPath !== null && expectedPath !== rel) throw typed('session_artifact_mismatch');
  const path = join(env.home, rel);
  const { fd, info } = await secureArtifactFd(path, 256 * 1024 * 1024);
  let db;
  try {
    const head = Buffer.alloc(16);
    let headBytes = 0;
    while (headBytes < 16) {
      const { bytesRead } = await fd.read(head, headBytes, 16 - headBytes, headBytes);
      if (!bytesRead) break;
      headBytes += bytesRead;
    }
    if (headBytes !== 16 || head.toString('latin1') !== 'SQLite format 3\0') throw typed('session_artifact_corrupt');
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(`/proc/self/fd/${fd.fd}`, { readOnly: true });
    db.exec('PRAGMA trusted_schema=OFF');
    const tableTypes = new Map(db.prepare('select name, type from pragma_table_list').all().map(row => [row.name, row.type]));
    if (tableTypes.get('trajectory_meta') !== 'table' || tableTypes.get('steps') !== 'table') throw typed('session_artifact_corrupt');
    const columns = new Set(db.prepare("select name from pragma_table_info('trajectory_meta')").all().map(row => row.name));
    let bound = false;
    if (columns.has('trajectory_id')) {
      bound ||= Boolean(db.prepare('SELECT 1 FROM trajectory_meta WHERE trajectory_id = ? LIMIT 1').get(sessionId));
    }
    if (!bound && columns.has('cascade_id')) {
      bound = Boolean(db.prepare('SELECT 1 FROM trajectory_meta WHERE cascade_id = ? LIMIT 1').get(sessionId));
    }
    if (!bound) throw typed('session_artifact_corrupt');
    if (!db.prepare('SELECT 1 FROM steps LIMIT 1').get()) throw typed('session_artifact_corrupt');
    const after = await fd.stat();
    if (after.dev !== info.dev || after.ino !== info.ino) throw typed('session_artifact_invalid');
  } catch (error) {
    if (error?.code?.startsWith('session_artifact')) throw error;
    throw typed('session_artifact_corrupt', 'session_artifact_corrupt', error);
  } finally {
    try { db?.close(); } catch {}
    await fd.close();
  }
  return { kind: 'agy-db', path: rel };
}

async function fixedSessionDir(path) {
  let info;
  try { info = await lstat(path); }
  catch (error) { throw typed(error?.code === 'ENOENT' ? 'session_artifact_missing' : 'session_artifact_unreadable'); }
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid()) throw typed('session_artifact_unreadable');
  try { return await readdir(path); }
  catch { throw typed('session_artifact_unreadable'); }
}

async function validateCodexArtifact(env, sessionId, folder, expectedPath = null) {
  const root = join(env.home, '.codex', 'sessions');
  const storeEntries = async path => {
    try { return await fixedSessionDir(path); }
    catch (error) {
      if (error?.code === 'session_artifact_missing') throw typed('session_artifact_unreadable');
      throw error;
    }
  };
  await storeEntries(join(env.home, '.codex'));
  let path, rel;
  if (expectedPath !== null) {
    const exact = /^(\.codex\/sessions\/\d{4}\/\d{2}\/\d{2}\/rollout-[^\n/]+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl)$/i.exec(expectedPath);
    if (!exact || exact[2] !== sessionId) throw typed('session_artifact_mismatch');
    rel = exact[1];
    path = join(env.home, rel);
  } else {
    const suffix = `-${sessionId}.jsonl`;
    const matches = [];
    let scanned = 0;
    for (const year of await storeEntries(root)) {
      if (!/^\d{4}$/.test(year)) continue;
      for (const month of await fixedSessionDir(join(root, year))) {
        if (!/^\d{2}$/.test(month)) continue;
        for (const day of await fixedSessionDir(join(root, year, month))) {
          if (!/^\d{2}$/.test(day)) continue;
          const dir = join(root, year, month, day);
          for (const name of await fixedSessionDir(dir)) {
            if (++scanned > 4096) throw typed('session_artifact_unreadable');
            if (name.startsWith('rollout-') && name.endsWith(suffix)) matches.push(join(dir, name));
          }
        }
      }
    }
    if (!matches.length) throw typed('session_artifact_missing');
    if (matches.length !== 1) throw typed('session_artifact_ambiguous');
    [path] = matches;
    rel = relative(env.home, path);
  }
  const { fd } = await secureArtifactFd(path, 64 * 1024 * 1024);
  try {
    const size = Math.min(1024 * 1024, (await fd.stat()).size);
    const buffer = Buffer.alloc(size);
    let bytes = 0;
    while (bytes < size && !buffer.subarray(0, bytes).includes(10)) {
      const { bytesRead } = await fd.read(buffer, bytes, size - bytes, bytes);
      if (!bytesRead) break;
      bytes += bytesRead;
    }
    const meta = JSON.parse(buffer.subarray(0, bytes).toString('utf8').split('\n', 1)[0]);
    if (meta?.type !== 'session_meta' || meta.payload?.id !== sessionId) throw typed('session_artifact_corrupt');
    if (await canonical(meta.payload?.cwd) !== await canonical(folder)) throw typed('session_artifact_corrupt');
  } catch (error) {
    if (error?.code?.startsWith('session_artifact')) throw error;
    throw typed('session_artifact_corrupt', 'session_artifact_corrupt', error);
  } finally {
    await fd.close();
  }
  return { kind: 'codex-jsonl', path: rel };
}

const validateSessionArtifact = (env, harness, sessionId, folder, expectedPath = null) => {
  if (!SESSION_ID.test(sessionId ?? '')) throw typed('session_artifact_invalid');
  return harness === 'agy' ? validateAgyArtifact(env, sessionId, expectedPath)
    : harness === 'codex' ? validateCodexArtifact(env, sessionId, folder, expectedPath)
    : Promise.reject(typed('session_artifact_invalid'));
};

async function fdArtifactIds(env, pid, harness) {
  const roots = await processStoreRoots(env, pid);
  let names;
  try { names = await readdir(procPath(env, String(pid), 'fd')); }
  catch { return null; }
  if (names.length > 1024) return null;
  const found = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) return null;
    let target;
    try { target = await readlink(procPath(env, String(pid), 'fd', name)); }
    catch { return null; }
    if (harness === 'agy') {
      const store = join(roots.home, '.gemini', 'antigravity-cli', 'conversations');
      const base = basename(target);
      if (dirname(target) === store && base.endsWith('.db') && UUID.test(base.slice(0, -3))) found.push(base.slice(0, -3));
    } else {
      const root = join(roots.codexHome, 'sessions');
      const rel = relative(root, target);
      const match = /^(\d{4})\/(\d{2})\/(\d{2})\/rollout-[^\n/]+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(rel);
      if (match && !rel.startsWith('..')) found.push(match[4]);
    }
  }
  return [...new Set(found)];
}

async function sessionProof(env, identity, folder, expectedPath = null) {
  const parsed = explicitSession(identity.argv);
  if (!parsed || parsed.denied) return null;
  const fdIds = await fdArtifactIds(env, identity.pid, parsed.harness).catch(() => null);
  if (fdIds === null || fdIds.length > 1) return null;
  let bound;
  if (parsed.sessionId) {
    // An explicit resume is invalid if the live process positively holds a
    // different conversation artifact; zero open artifacts is not proof either way.
    if (fdIds.length === 1 && fdIds[0] !== parsed.sessionId) return null;
    bound = parsed;
  } else {
    if (fdIds.length !== 1) return null;
    bound = { ...parsed, sessionId: fdIds[0] };
  }
  if (!SESSION_ID.test(bound.sessionId)) return null;
  try {
    const artifact = await validateSessionArtifact(env, bound.harness, bound.sessionId, folder, expectedPath);
    return { harness: bound.harness, sessionId: bound.sessionId, verified: true, artifact,
      agySkipPermissions: parsed.agySkipPermissions === true };
  } catch { return null; }
}

async function probeExistingLock(path) {
  let handle;
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) return true;
    handle = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    return true;
  }
  try {
    const child = spawn('flock', ['-n', '/proc/self/fd/3', 'true'], { stdio: ['ignore', 'ignore', 'ignore', handle.fd] });
    const [code] = await once(child, 'close');
    return code !== 0;
  } finally { await handle.close(); }
}

function folderChain(folder) {
  const out = [];
  for (let current = folder;; current = dirname(current)) {
    out.push(current);
    if (dirname(current) === current) break;
  }
  return out;
}

async function readWal(stateDir) {
  let real;
  try {
    real = await realpath(stateDir);
    if (real !== stateDir) throw typed('slot_state_not_real');
    const info = await stat(real);
    if (!info.isDirectory() || info.uid !== process.getuid()) throw typed('slot_state_insecure');
  } catch (error) {
    if (error?.code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'malformed' };
  }
  let attempt = null;
  try {
    const path = join(real, 'attempt.json');
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid()) throw typed('slot_attempt_insecure');
    attempt = JSON.parse(await readFile(path, 'utf8'));
    if (attempt !== null && (typeof attempt !== 'object' || Array.isArray(attempt))) throw typed('slot_attempt_malformed');
  } catch (error) {
    if (error?.code === 'ENOENT') return { kind: 'inactive' };
    return { kind: 'malformed' };
  }
  if (attempt === null || ['idle', 'done'].includes(attempt.phase)) return { kind: 'inactive' };
  if (typeof attempt.phase !== 'string' || !attempt.phase) return { kind: 'malformed' };
  const refs = ['threadId', 'runtimeId', 'worker_thread_id', 'address', 'terminalAddress']
    .map(key => attempt[key]).filter(value => typeof value === 'string' && value).map(stripMachine);
  return { kind: 'active', refs, phase: attempt.phase };
}

async function slotEvidence(env, folder, terminal, { probeLocks = true } = {}) {
  const registry = join(env.stateHome, 'darkfactory-lab', 'slots');
  const keys = new Set(folderChain(folder).map(sha256));
  const nameset = [terminal.name, terminal.address, stripMachine(terminal.name)].filter(Boolean).map(stripMachine);
  let names;
  try {
    const info = await lstat(registry);
    if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0 || await realpath(registry) !== registry) throw typed('slot_registry_insecure');
    names = await readdir(registry);
  } catch { return { attemptFree: false, lockBusy: true, registry, keys }; }
  let attemptFree = true;
  for (const name of names) {
    if (name.endsWith('.lock') || SCOPE_RECORD.test(name)) continue;
    if (!SLOT_RECORD.test(name)) { attemptFree = false; continue; }
    const key = name.slice(0, -5);
    let record;
    try {
      const path = join(registry, name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid()) throw typed('slot_record_insecure');
      record = JSON.parse(await readFile(path, 'utf8'));
      if (typeof record?.state !== 'string' || !isAbsolute(record.state) ||
          !Number.isSafeInteger(record.device) || !Number.isSafeInteger(record.inode)) throw typed('slot_record_malformed');
      let real;
      try { real = await realpath(record.state); }
      catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        real = null;
      }
      if (real === null) {
        if (await probeExistingLock(join(registry, `${key}.lock`))) attemptFree = false;
        continue;
      }
      const identity = await stat(real);
      if (real !== record.state || identity.dev !== record.device || identity.ino !== record.inode || !identity.isDirectory()) {
        throw typed('slot_state_mismatch');
      }
    } catch { attemptFree = false; continue; }
    const wal = await readWal(record.state);
    if (wal.kind === 'missing') {
      if (await probeExistingLock(join(registry, `${key}.lock`))) attemptFree = false;
      continue;
    }
    if (wal.kind === 'malformed') { attemptFree = false; continue; }
    if (wal.kind !== 'active') continue;
    const refHit = wal.refs.some(ref => nameset.includes(ref));
    if (!wal.refs.length || refHit || keys.has(key)) attemptFree = false;
  }
  for (const dir of String(env.env.DF_FACTORY_SLOT_DIRS ?? '').split(':').filter(Boolean)) {
    if (!isAbsolute(dir)) { attemptFree = false; continue; }
    const wal = await readWal(dir);
    if (wal.kind === 'malformed') { attemptFree = false; continue; }
    if (wal.kind !== 'active') continue;
    if (!wal.refs.length || wal.refs.some(ref => nameset.includes(ref))) attemptFree = false;
  }
  let lockBusy = false;
  if (probeLocks) for (const key of keys) if (await probeExistingLock(join(registry, `${key}.lock`))) { lockBusy = true; break; }
  return { attemptFree, lockBusy, registry, keys };
}

function labelsCompatible(labels, space, tab) {
  if (!labels || typeof labels !== 'object' || Array.isArray(labels) || Object.hasOwn(labels, 'darkfactory.task')) return false;
  const spaceLabel = stripMachine(labels['herdr.space']), tabLabel = stripMachine(labels['herdr.tab']);
  if (labels['herdr.space'] !== undefined && spaceLabel !== space.id) return false;
  if (labels['herdr.tab'] !== undefined && ![stripMachine(tab.id), tab.name].includes(tabLabel)) return false;
  return true;
}

function preeligible(role, terminal, nowMs) {
  return role?.machine === MACHINE && role.id !== 'cto' && Number.isSafeInteger(role.hibernateAfterMin) && role.hibernateAfterMin > 0 &&
    terminal?.state === 'live' && ADDRESS.test(terminal.address ?? '') && !RUNTIME_NAME.test(terminal.name ?? '') &&
    !terminal.parent && !terminal.parentAddress && terminal.status?.state === 'idle' && terminal.screen === 'exact' &&
    Number.isSafeInteger(terminal.created_ms) && Number.isSafeInteger(terminal.status_ms) &&
    terminal.created_ms >= 0 && terminal.status_ms >= terminal.created_ms && terminal.status_ms <= nowMs && nowMs - terminal.status_ms >= role.hibernateAfterMin * 60_000 &&
    !terminal.pinned && !terminal.focused && !terminal.active && !terminal.attached && !terminal.hasFocus &&
    !terminal.status?.pinned && !terminal.status?.focused && !terminal.status?.attached;
}

async function evidenceForRoute(env, workspace, terminals, space, role, nowMs, probeLocks) {
  let tabs = (space.tabs ?? []).filter(tab => normName(tab?.name) === normName(role.tabName));
  if (tabs.length > 1) {
    tabs = tabs.filter(tab => {
      const addresses = flattenLayout(tab.root);
      if (addresses.length !== 1) return true;
      const bound = terminals.filter(terminal => terminal?.address === addresses[0]);
      return !(bound.length === 1 && bound[0].state === 'finished');
    });
  }
  if (tabs.length !== 1) return null;
  const [tab] = tabs;
  const addresses = flattenLayout(tab.root);
  if (addresses.length !== 1 || workspace.addressUses.get(addresses[0]) !== 1) return null;
  const matching = terminals.filter(terminal => terminal?.address === addresses[0]);
  if (matching.length !== 1) return null;
  const [terminal] = matching;
  if (!preeligible(role, terminal, nowMs) || !labelsCompatible(terminal.labels, space, tab) ||
      terminal.pid !== terminal.foreground?.pid) return null;
  let folder, identity;
  try {
    folder = await canonical(role.folder ?? space.folder);
    if (await canonical(terminal.cwd) !== folder || await canonical(terminal.foreground.cwd) !== folder) return null;
    identity = await readProcIdentity(env, terminal.pid);
    if (identity.cwd !== folder || JSON.stringify(identity.argv) !== JSON.stringify(terminal.foreground.argv) ||
        !['agy', 'codex'].includes(basename(identity.argv[0] ?? ''))) return null;
    await processStoreRoots(env, terminal.pid);
  } catch { return null; }
  const read = await hcRead(env, terminal.address);
  const sockFree = await socketQuiet(env); // after read returns: our own read client is gone
  const [childFree, slots, session] = await Promise.all([
    childrenFree(env, terminal.pid), slotEvidence(env, folder, terminal, { probeLocks }), sessionProof(env, identity, folder),
  ]);
  return {
    role, terminal, read, session,
    attemptFree: slots.attemptFree,
    unfocused: sockFree,
    childFree,
    slotFree: !slots.lockBusy,
    internal: { space, tab, folder, identity, registryPath: slots.registry, registryKeys: slots.keys },
  };
}

async function gatherCandidates(env, probeLocks = true) {
  const [registry, workspace, terminals] = await Promise.all([loadRoleRegistry(env), loadWorkspace(env), hcList(env)]);
  const rows = [], nowMs = nowOf(env);
  for (const space of workspace.spaces) {
    for (const role of rolesForSpace(registry, space)) {
      const row = await evidenceForRoute(env, workspace, terminals, space, role, nowMs, probeLocks);
      if (row) rows.push(row);
    }
  }
  return { rows, nowMs, registry, workspace, terminals };
}

async function revalidateCandidate(env, candidate) {
  try {
    const [registry, workspace, terminals] = await Promise.all([loadRoleRegistry(env), loadWorkspace(env), hcList(env)]);
    const space = workspace.spaces.find(item => item.id === candidate.internal.space.id);
    if (!space) return false;
    const roles = rolesForSpace(registry, space).filter(role => role.id === candidate.role.id);
    if (roles.length !== 1 || JSON.stringify(roles[0]) !== JSON.stringify(candidate.role)) return false;
    const nowMs = nowOf(env);
    const row = await evidenceForRoute(env, workspace, terminals, space, roles[0], nowMs, false);
    if (!row || !selectHibernatableRoles([row], nowMs).length) return false;
    const fresh = await hcGet(env, candidate.terminal.address);
    if (!fresh || fresh.address !== candidate.terminal.address || fresh.created_ms !== candidate.terminal.created_ms ||
        fresh.state !== 'live' || fresh.pid !== candidate.internal.identity.pid || fresh.pid !== fresh.foreground?.pid ||
        fresh.focused || fresh.attached || fresh.active || fresh.pinned || fresh.hasFocus ||
        JSON.stringify(fresh.labels ?? {}) !== JSON.stringify(candidate.terminal.labels ?? {}) ||
        JSON.stringify(fresh.foreground?.argv ?? []) !== JSON.stringify(candidate.terminal.foreground?.argv ?? [])) return false;
    try {
      if (await canonical(fresh.cwd) !== candidate.internal.folder || await canonical(fresh.foreground.cwd) !== candidate.internal.folder) return false;
    } catch { return false; }
    if (!preeligible(roles[0], fresh, nowMs) || !labelsCompatible(fresh.labels, space, row.internal.tab) ||
        !selectHibernatableRoles([{ ...row, terminal: fresh }], nowMs).length) return false;
    return row.terminal.address === candidate.terminal.address && row.terminal.pid === candidate.internal.identity.pid &&
      row.terminal.created_ms === candidate.terminal.created_ms &&
      row.internal.tab.id === candidate.internal.tab.id && row.internal.folder === candidate.internal.folder &&
      row.internal.identity.startTicks === candidate.internal.identity.startTicks &&
      row.internal.identity.bootId === candidate.internal.identity.bootId &&
      row.internal.identity.cmdlineHash === candidate.internal.identity.cmdlineHash &&
      row.session?.harness === candidate.session.harness && row.session.sessionId === candidate.session.sessionId &&
      row.session.artifact?.path === candidate.session.artifact?.path;
  } catch { return false; }
}

async function ensurePrivateState(env, create) {
  const dir = join(env.stateHome, 'darkfactory', 'hibernator');
  if (create) await mkdir(dir, { recursive: true, mode: 0o700 });
  let info;
  try { info = await lstat(dir); }
  catch (error) {
    if (!create && error?.code === 'ENOENT') return null;
    throw typed('hibernator_state_insecure', 'hibernator_state_insecure', error);
  }
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0 || await realpath(dir) !== dir) throw typed('hibernator_state_insecure');
  return dir;
}

const ENTRY_KEYS = new Set(['spaceId', 'roleId', 'tabId', 'address', 'ticket', 'pid', 'startTicks', 'bootId', 'created_ms', 'terminalCreated_ms', 'folderHash', 'harness', 'sessionId', 'artifact', 'agySkipPermissions', 'leaseUntil']);
const shortText = (value, max = 160) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
const validArtifact = artifact => artifact && typeof artifact === 'object' && !Array.isArray(artifact) &&
  Object.keys(artifact).every(key => ['kind', 'path'].includes(key)) && ['agy-db', 'codex-jsonl'].includes(artifact.kind) &&
  typeof artifact.path === 'string' && artifact.path.length > 0 && artifact.path.length < 512 &&
  !isAbsolute(artifact.path) && !artifact.path.split('/').includes('..');
function validEntry(entry) {
  return entry && typeof entry === 'object' && !Array.isArray(entry) && Object.keys(entry).every(key => ENTRY_KEYS.has(key)) &&
    shortText(entry.spaceId) && shortText(entry.roleId, 80) && shortText(entry.tabId, 80) && ADDRESS.test(entry.address ?? '') &&
    UUID.test(entry.ticket ?? '') && Number.isSafeInteger(entry.pid) && entry.pid > 0 &&
    Number.isSafeInteger(entry.startTicks) && entry.startTicks >= 0 && shortText(entry.bootId, 80) &&
    Number.isSafeInteger(entry.created_ms) && entry.created_ms >= 0 &&
    Number.isSafeInteger(entry.terminalCreated_ms) && entry.terminalCreated_ms >= 0 &&
    /^[a-f0-9]{64}$/.test(entry.folderHash ?? '') && ['agy', 'codex'].includes(entry.harness) &&
    SESSION_ID.test(entry.sessionId ?? '') && validArtifact(entry.artifact) && typeof entry.agySkipPermissions === 'boolean' &&
    (entry.leaseUntil === undefined || (Number.isSafeInteger(entry.leaseUntil) && entry.leaseUntil >= 0));
}

function validateLedger(entries) {
  if (!Array.isArray(entries) || entries.length > 1024 || !entries.every(validEntry) ||
      new Set(entries.map(entry => entry.ticket)).size !== entries.length ||
      new Set(entries.map(entry => entry.address)).size !== entries.length ||
      new Set(entries.map(entry => `${entry.spaceId}\0${entry.roleId}`)).size !== entries.length) {
    const duplicateRole = Array.isArray(entries) &&
      new Set(entries.map(entry => `${entry?.spaceId}\0${entry?.roleId}`)).size !== entries.length;
    throw typed(duplicateRole ? 'hibernator_duplicate_receipt' : 'hibernator_ledger_corrupt');
  }
  return entries;
}

async function writeLedger(path, entries) {
  validateLedger(entries);
  const encoded = JSON.stringify({ version: 1, entries });
  if (Buffer.byteLength(encoded, 'utf8') > 1024 * 1024) throw typed('hibernator_ledger_corrupt');
  const tmp = `${path}.${randomUUID()}.tmp`;
  const fd = await open(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
  try {
    await fd.writeFile(encoded);
    await fd.sync();
    await fd.close();
    await rename(tmp, path);
    const dir = await open(dirname(path), 'r');
    try { await dir.sync(); } finally { await dir.close(); }
  } catch (error) {
    try { await fd.close(); } catch {}
    try { await rm(tmp, { force: true }); } catch {}
    throw typed('hibernator_ledger_write_failed', 'hibernator_ledger_write_failed', error);
  }
}

async function readLedger(env) {
  const dir = await ensurePrivateState(env, false);
  if (!dir) return { dir: null, path: null, entries: [] };
  const path = join(dir, 'hibernated-sessions.json');
  let text;
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0 || info.size > 1024 * 1024) throw typed('hibernator_ledger_insecure');
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { dir, path, entries: [] };
    if (error?.code === 'hibernator_ledger_insecure') throw error;
    throw typed('hibernator_ledger_unreadable', 'hibernator_ledger_unreadable', error);
  }
  let parsed;
  try { parsed = JSON.parse(text); }
  catch (error) { throw typed('hibernator_ledger_corrupt', 'hibernator_ledger_corrupt', error); }
  if (!parsed || parsed.version !== 1) throw typed('hibernator_ledger_corrupt');
  return { dir, path, entries: validateLedger(parsed.entries) };
}

async function acquireFolderLocks(registryPath, keys) {
  const releases = [];
  try {
    for (const key of [...keys].sort()) releases.push(await kernelLock(join(registryPath, `${key}.lock`)));
    return async () => { for (const release of releases.splice(0).reverse()) { try { await release(); } catch {} } };
  } catch (error) {
    for (const release of releases.splice(0).reverse()) { try { await release(); } catch {} }
    throw typed('hibernator_slot_lock_busy', 'hibernator_slot_lock_busy', error);
  }
}

const publicEntry = entry => ({ spaceId: entry.spaceId, roleId: entry.roleId, tabId: entry.tabId, address: entry.address, ticket: entry.ticket });
const shellName = value => ['sh', 'bash', 'zsh', 'fish'].flatMap(name => [name, `/bin/${name}`, `/usr/bin/${name}`]).includes(value);

async function verifiedKeptShell(env, terminal, entry, folder, space, tab) {
  if (!terminal || terminal.state !== 'live' || terminal.keep !== true ||
      !['signaled', 'recovered_lost', 'lost'].includes(terminal.reason) ||
      terminal.created_ms !== entry.terminalCreated_ms || terminal.pid !== terminal.foreground?.pid) return false;
  const argv = terminal.foreground.argv;
  if (!Array.isArray(argv) || argv.length !== 1 || !shellName(argv[0])) return false;
  const status = typeof terminal.status === 'string' ? terminal.status : terminal.status?.state;
  if (!(terminal.status === null || status === 'idle')) return false;
  if (!terminal.labels || Object.hasOwn(terminal.labels, 'darkfactory.task') ||
      stripMachine(terminal.labels['herdr.space']) !== space.id ||
      ![stripMachine(tab.id), tab.name].includes(stripMachine(terminal.labels['herdr.tab']))) return false;
  try {
    if (await canonical(terminal.cwd) !== folder || await canonical(terminal.foreground.cwd) !== folder) return false;
    const identity = await readProcIdentity(env, terminal.pid);
    if (identity.cwd !== folder || JSON.stringify(identity.argv) !== JSON.stringify(argv)) return false;
  } catch { return false; }
  return childrenFree(env, terminal.pid);
}

async function receiptLifecycle(env, entry) {
  let registry, workspace, terminals;
  try { [registry, workspace, terminals] = await Promise.all([loadRoleRegistry(env), loadWorkspace(env), hcList(env)]); }
  catch { return 'ambiguous'; }
  const space = workspace.spaces.find(item => item.id === stripMachine(entry.spaceId));
  if (!space) return 'ambiguous';
  const roles = rolesForSpace(registry, space).filter(role => role.id === entry.roleId && role.machine === MACHINE && role.id !== 'cto' && Number.isSafeInteger(role.hibernateAfterMin) && role.hibernateAfterMin > 0);
  if (roles.length !== 1) return 'ambiguous';
  let folder;
  try { folder = await canonical(roles[0].folder ?? space.folder); }
  catch { return 'ambiguous'; }
  if (sha256(folder) !== entry.folderHash) return 'ambiguous';
  const allMatchingTabs = (space.tabs ?? []).filter(tab => normName(tab.name) === normName(roles[0].tabName));
  const matchingTabs = allMatchingTabs.filter(tab => stripMachine(tab.id) === stripMachine(entry.tabId) || tab.status !== 'finished');
  if (matchingTabs.some(tab => stripMachine(tab.id) !== stripMachine(entry.tabId))) return 'ambiguous';
  const tab = matchingTabs.find(item => stripMachine(item.id) === stripMachine(entry.tabId));
  if (matchingTabs.length > 1 || (matchingTabs.length === 1 && !tab)) return 'ambiguous';
  if (tab) {
    const addresses = flattenLayout(tab.root);
    if (addresses.length !== 1 || addresses[0] !== entry.address || workspace.addressUses.get(addresses[0]) !== 1) return 'ambiguous';
  }
  if (!tab) {
    // A missing original tab is acceptable only when the same terminal address
    // was not re-mounted under another tab.
    for (const other of workspace.spaces.flatMap(item => item.tabs ?? [])) {
      if (other.status === 'finished' && stripMachine(other.id) === stripMachine(entry.tabId)) continue;
      if (flattenLayout(other.root).includes(entry.address)) return 'ambiguous';
    }
  }
  const same = terminals.filter(terminal => terminal?.address === entry.address);
  if (same.length > 1) return 'ambiguous';
  const terminal = same[0];
  const exactReplacement = terminals.some(item => item?.state === 'live' && item.address !== entry.address &&
    ['agy', 'codex'].includes(basename(item.foreground?.argv?.[0] ?? '')) &&
    stripMachine(item.labels?.['herdr.space']) === space.id && [entry.tabId, tab?.id, tab?.name, roles[0].tabName].filter(Boolean).map(stripMachine).includes(stripMachine(item.labels?.['herdr.tab'])));
  if (exactReplacement) return 'ambiguous';
  let processRunning = false, sameProcess = false, processError = null;
  try {
    const identity = await readProcIdentity(env, entry.pid);
    sameProcess = identity.startTicks === entry.startTicks && identity.bootId === entry.bootId;
    processRunning = sameProcess && ['agy', 'codex'].includes(basename(identity.argv[0] ?? ''));
  } catch (error) { processError = error; }
  if (!terminal) {
    if (processRunning) return 'running';
    if (sameProcess || (processError && !['ENOENT', 'ESRCH'].includes(processError.code))) return 'ambiguous';
    return 'asleep';
  }
  if (terminal.created_ms !== entry.terminalCreated_ms || Object.hasOwn(terminal.labels ?? {}, 'darkfactory.task')) return 'ambiguous';
  if (tab && terminal.labels != null && !labelsCompatible(terminal.labels, space, tab)) return 'ambiguous';
  if (terminal.state === 'finished') return 'asleep';
  if (terminal.state !== 'live' || !tab) return 'ambiguous';
  if (processRunning && terminal.pid === entry.pid) return 'running';
  if (await verifiedKeptShell(env, terminal, entry, folder, space, tab)) return 'asleep';
  return 'ambiguous';
}

async function validReceipts(env, entries) {
  const out = [];
  for (const entry of entries) if (await receiptLifecycle(env, entry) === 'asleep') out.push(entry);
  return out;
}

async function applyHibernation(env, dryRun) {
  if (!dryRun && !await productionWorker(env)) throw typed('hibernator_not_worker');
  const gathered = await gatherCandidates(env, true);
  const selected = selectHibernatableRoles(gathered.rows, gathered.nowMs);
  if (dryRun) return { eligible: selected.length, dryRun: true };
  const stateDir = await ensurePrivateState(env, true);
  const stateRelease = await kernelLock(join(stateDir, 'hibernator.lock'));
  let hibernated = 0;
  try {
    const ledger = await readLedger(env);
    for (const candidate of selected) {
      const previousEntries = structuredClone(ledger.entries);
      const same = ledger.entries.find(entry => entry.spaceId === candidate.internal.space.id && entry.roleId === candidate.role.id);
      if (same && (same.pid !== candidate.terminal.pid || same.startTicks !== candidate.internal.identity.startTicks || same.bootId !== candidate.internal.identity.bootId)) continue;
      let releaseFolder;
      try { releaseFolder = await acquireFolderLocks(candidate.internal.registryPath, candidate.internal.registryKeys); }
      catch { continue; }
      try {
        if (!await revalidateCandidate(env, candidate)) continue;
        const entry = {
          spaceId: candidate.internal.space.id, roleId: candidate.role.id, tabId: candidate.internal.tab.id,
          address: candidate.terminal.address, ticket: same?.ticket ?? randomUUID(), pid: candidate.terminal.pid,
          startTicks: candidate.internal.identity.startTicks, bootId: candidate.internal.identity.bootId,
          created_ms: nowOf(env), terminalCreated_ms: candidate.terminal.created_ms,
          folderHash: sha256(candidate.internal.folder), harness: candidate.session.harness,
          sessionId: candidate.session.sessionId, artifact: candidate.session.artifact,
          agySkipPermissions: candidate.session.agySkipPermissions === true,
        };
        const nextEntries = [...ledger.entries.filter(item => item !== same), entry];
        await writeLedger(ledger.path, nextEntries);
        // Publication can take time. Revalidate once more after fsync; a veto
        // restores the pre-candidate ledger and no signal is attempted.
        if (!await revalidateCandidate(env, candidate) || !await socketQuiet(env)) {
          await writeLedger(ledger.path, previousEntries);
          continue;
        }
        await env.signal({
          pid: entry.pid, startTicks: entry.startTicks, bootId: entry.bootId,
          cmdlineHash: candidate.internal.identity.cmdlineHash, folderHash: entry.folderHash, socket: env.socket,
        });
        ledger.entries = nextEntries;
        hibernated++;
      } finally { await releaseFolder(); }
    }
  } finally { await stateRelease(); }
  return { eligible: selected.length, hibernated, dryRun: false };
}

async function listHibernation(env) {
  const { entries } = await readLedger(env);
  if (!entries.length) return [];
  return (await validReceipts(env, entries)).map(publicEntry);
}

async function claimHibernation(env, request) {
  if (!UUID.test(request.ticket ?? '') || typeof request.folder !== 'string' || !isAbsolute(request.folder)) throw typed('hibernator_claim_invalid');
  const stateDir = await ensurePrivateState(env, false);
  if (!stateDir) throw typed('hibernator_claim_unknown');
  const release = await kernelLock(join(stateDir, 'hibernator.lock'));
  try {
    const ledger = await readLedger(env);
    const nowMs = nowOf(env);
    const entry = ledger.entries.find(item => item.spaceId === stripMachine(request.spaceId) && item.roleId === request.roleId && item.ticket === request.ticket);
    if (!entry || !validEntry(entry)) throw typed('hibernator_claim_unknown');
    if ((entry.leaseUntil ?? 0) > nowMs) throw typed('hibernator_claim_duplicate');
    if (await receiptLifecycle(env, entry) !== 'asleep') throw typed('hibernator_claim_stale');
    const folder = await canonical(request.folder);
    if (sha256(folder) !== entry.folderHash) throw typed('hibernator_claim_folder');
    entry.leaseUntil = nowMs + 60_000;
    await writeLedger(ledger.path, ledger.entries);
    try {
      await validateSessionArtifact(env, entry.harness, entry.sessionId, folder, entry.artifact.path);
      return { status: 'resume', harness: entry.harness, sessionId: entry.sessionId, agySkipPermissions: entry.agySkipPermissions };
    } catch (error) {
      if (error?.code === 'session_artifact_missing') return { status: 'expired' };
      throw error;
    }
  } finally { await release(); }
}

async function ackHibernation(env, request) {
  if (!UUID.test(request.ticket ?? '')) throw typed('hibernator_ack_invalid');
  const stateDir = await ensurePrivateState(env, false);
  if (!stateDir) throw typed('hibernator_ack_unknown');
  const release = await kernelLock(join(stateDir, 'hibernator.lock'));
  try {
    const ledger = await readLedger(env);
    const nowMs = nowOf(env);
    const entry = ledger.entries.find(item => item.spaceId === stripMachine(request.spaceId) &&
      item.roleId === request.roleId && item.ticket === request.ticket && Number.isSafeInteger(item.leaseUntil) && item.leaseUntil >= nowMs - 60_000);
    if (!entry) throw typed('hibernator_ack_unknown');
    await writeLedger(ledger.path, ledger.entries.filter(item => item !== entry));
    return { status: 'acked' };
  } finally { await release(); }
}

export async function runHibernator(argv, overrides = {}) {
  const request = parseCli(argv);
  const env = environment(overrides);
  env.hc ??= defaultHc(env);
  env.signal ??= defaultSignal;
  if (['list', 'claim', 'ack'].includes(request.mode) && !await productionWorker(env)) throw typed('hibernator_not_worker');
  if (request.mode === 'list') return listHibernation(env);
  if (request.mode === 'claim') return claimHibernation(env, request);
  if (request.mode === 'ack') return ackHibernation(env, request);
  return applyHibernation(env, request.mode === 'dry-run');
}

async function main() {
  try {
    process.stdout.write(`${JSON.stringify(await runHibernator(process.argv.slice(2)))}\n`);
  } catch (error) {
    const code = typeof error?.code === 'string' && /^[a-z0-9_]+$/.test(error.code) ? error.code : 'hibernator_error';
    process.stdout.write(`${JSON.stringify({ ok: false, error: { code } })}\n`);
    process.exitCode = 1;
  }
}

const here = realpathSync(fileURLToPath(import.meta.url));
const invoked = process.argv[1] ? realpathSync(process.argv[1]) : '';
if (invoked === here) await main();
