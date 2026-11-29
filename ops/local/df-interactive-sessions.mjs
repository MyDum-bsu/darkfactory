#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { kernelLock, saveState } from '../../board_pipeline/slot.mjs';

const execFileAsync = promisify(execFile);
export const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const LOCAL_ADDRESS = /^t[0-9a-z]{1,12}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const BASH_ARGV = new Set(['bash', '/bin/bash', '/usr/bin/bash']);

const cwdHash = value => createHash('sha256').update(value).digest('hex');
const executable = value => typeof value === 'string' ? basename(value) : '';
const labels = terminal => terminal?.labels && typeof terminal.labels === 'object' && !Array.isArray(terminal.labels)
  ? terminal.labels : {};

function beforePrompt(argv) {
  if (!Array.isArray(argv)) return null;
  const end = argv.indexOf('--');
  return end === -1 ? argv : argv.slice(0, end);
}

function agySession(argv) {
  const args = beforePrompt(argv);
  if (!args?.length || executable(args[0]) !== 'agy' || !args.includes('--dangerously-skip-permissions')) return null;
  let session = null;
  for (let index = 1; index < args.length; index += 1) {
    if (['--resume', '-r', '--conversation'].includes(args[index])) {
      if (session !== null || typeof args[index + 1] !== 'string' || !SAFE_ID.test(args[index + 1])) return null;
      session = args[index + 1];
      index += 1;
    }
  }
  return session;
}

function shellOnly(argv) {
  return Array.isArray(argv) && argv.length === 1 && BASH_ARGV.has(argv[0]);
}

function liveBoundTerminal(terminal) {
  const ls = labels(terminal);
  return terminal && typeof terminal === 'object' &&
    typeof terminal.address === 'string' && LOCAL_ADDRESS.test(terminal.address) &&
    terminal.state === 'live' && terminal.keep === true &&
    typeof terminal.cwd === 'string' && terminal.cwd.length > 0 &&
    Number.isSafeInteger(terminal.pid) && terminal.pid > 0 &&
    Number.isSafeInteger(terminal.created_ms) && terminal.created_ms >= 0 &&
    typeof ls['herdr.space'] === 'string' && ls['herdr.space'].length > 0 &&
    typeof ls['herdr.tab'] === 'string' && ls['herdr.tab'].length > 0 &&
    !Object.hasOwn(ls, 'darkfactory.task') &&
    terminal.foreground && typeof terminal.foreground === 'object' &&
    typeof terminal.foreground.cwd === 'string' && terminal.foreground.cwd.length > 0;
}

export function snapshotRoles(terminals, nowMs, bootId) {
  const result = { at: nowMs, bootId, roles: [] };
  if (!Array.isArray(terminals) || !Number.isSafeInteger(nowMs) || nowMs < 0 ||
      typeof bootId !== 'string' || !SAFE_ID.test(bootId)) return result;
  for (const terminal of terminals) {
    if (!liveBoundTerminal(terminal)) continue;
    const foregroundSession = agySession(terminal.foreground.argv);
    if (foregroundSession === null || executable(terminal.foreground.name) !== 'agy') continue;
    const top = executable(terminal.argv?.[0]);
    if (!(top === 'agy' || shellOnly(terminal.argv))) continue;
    result.roles.push({
      address: terminal.address,
      space: labels(terminal)['herdr.space'],
      role: labels(terminal)['herdr.tab'],
      sessionId: foregroundSession,
      cwdHash: cwdHash(terminal.cwd),
      foregroundCwdHash: cwdHash(terminal.foreground.cwd),
      created_ms: terminal.created_ms,
    });
  }
  return result;
}

export function revivedSession(snapshot, terminal, { nowMs, bootId, shellPid, space } = {}) {
  if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.roles) ||
      !Number.isSafeInteger(nowMs) || typeof bootId !== 'string' || !SAFE_ID.test(bootId) ||
      !Number.isSafeInteger(snapshot.at) || !Number.isSafeInteger(shellPid) ||
      typeof space !== 'string' || !liveBoundTerminal(terminal)) return null;
  if (typeof snapshot.bootId !== 'string' || !SAFE_ID.test(snapshot.bootId) || snapshot.bootId === bootId ||
      snapshot.at < 0 || nowMs < snapshot.at || nowMs - snapshot.at > DAY_MS) return null;
  const role = snapshot.roles.find(candidate => candidate.address === terminal.address);
  const ls = labels(terminal);
  if (!role || role.space !== space || ls['herdr.space'] !== role.space || ls['herdr.tab'] !== role.role ||
      cwdHash(terminal.cwd) !== role.cwdHash || cwdHash(terminal.foreground.cwd) !== role.foregroundCwdHash ||
      terminal.created_ms !== role.created_ms) return null;
  if (!shellOnly(terminal.argv) || !shellOnly(terminal.foreground.argv) ||
      executable(terminal.foreground.name) !== 'bash' ||
      terminal.pid !== shellPid || terminal.foreground.pid !== shellPid) return null;
  return typeof role.sessionId === 'string' && SAFE_ID.test(role.sessionId) ? role.sessionId : null;
}

function defaultStateDir() {
  const base = process.env.XDG_STATE_HOME?.startsWith('/')
    ? process.env.XDG_STATE_HOME : join(homedir(), '.local', 'state');
  return join(base, 'darkfactory', 'interactive-sessions');
}

function option(args, name) {
  const index = args.indexOf(name);
  return index !== -1 && index + 1 < args.length ? args[index + 1] : undefined;
}

async function prepareStateDir(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o700 ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
      await realpath(dir) !== dir) throw new Error('unsafe state directory');
  return dir;
}

async function readJson(path, fallback = null) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error?.code === 'ENOENT') return fallback; throw error; }
}

async function withStateLock(dir, fn) {
  let unlock;
  try { unlock = await kernelLock(join(dir, '.lock')); }
  catch { throw new Error('state busy'); }
  try { return await fn(); }
  finally { await unlock(); }
}

async function hcJson(hc, args) {
  const { stdout } = await execFileAsync(hc, args, { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
  return JSON.parse(stdout);
}

function terminalList(value) {
  return Array.isArray(value) ? value : Array.isArray(value?.terminals) ? value.terminals : [];
}

async function bootIdFromSystem(injected) {
  if (typeof injected === 'string' && SAFE_ID.test(injected)) return injected;
  return (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
}

function cliNowMs(args) {
  const raw = option(args, '--now-ms');
  if (raw === undefined) return Date.now();
  if (!/^\d+$/.test(raw)) throw new Error('invalid now');
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new Error('invalid now');
  return value;
}

function pinnedScope(args) {
  const space = option(args, '--space');
  const roles = option(args, '--role')?.split(',').map(role => role.trim()).filter(Boolean);
  if (typeof space !== 'string' || !space || !roles?.length) throw new Error('space and role pins are required');
  return { space, roles };
}

async function snapshotCommand(args) {
  const stateDir = await prepareStateDir(option(args, '--state-dir') ?? defaultStateDir());
  const hc = option(args, '--hc');
  if (typeof hc !== 'string' || !hc.startsWith('/')) throw new Error('absolute hc path is required');
  const { space, roles: pinnedRoles } = pinnedScope(args);
  const nowMs = cliNowMs(args);
  const bootId = await bootIdFromSystem(option(args, '--boot-id'));
  const listed = await hcJson(hc, ['ls', '--json']);
  const snapshot = snapshotRoles(terminalList(listed), nowMs, bootId);
  snapshot.roles = snapshot.roles.filter(role => role.space === space && pinnedRoles.includes(role.role));
  await withStateLock(stateDir, async () => {
    // Snapshot state is rolling inventory only. It never mutates armed.json,
    // so a later empty snapshot cannot rearm or erase postboot recovery claims.
    await saveState(join(stateDir, 'snapshot.json'), snapshot);
  });
}

async function postbootCommand(args) {
  const stateDir = await prepareStateDir(option(args, '--state-dir') ?? defaultStateDir());
  const bootId = await bootIdFromSystem(option(args, '--boot-id'));
  await withStateLock(stateDir, async () => {
    const path = join(stateDir, 'armed.json');
    const existing = await readJson(path);
    if (existing?.bootId === bootId) return;
    const snapshot = await readJson(join(stateDir, 'snapshot.json'));
    if (!snapshot || snapshot.bootId === bootId || !Array.isArray(snapshot.roles)) return;
    // No HC call is possible before core startup. Arm the immutable prior-boot
    // snapshot; every live terminal check happens later in the shell claim.
    await saveState(path, { bootId, snapshot, consumed: [] });
  });
}

function positionalArgs(args) {
  const valued = new Set(['--state-dir', '--hc', '--boot-id', '--now-ms', '--space', '--role']);
  const out = [];
  for (let index = 0; index < args.length; index += 1) {
    if (valued.has(args[index])) index += 1;
    else if (!args[index].startsWith('--')) out.push(args[index]);
  }
  return out;
}

async function claimCommand(args) {
  const [shellPidText, address, space, role] = positionalArgs(args);
  const shellPid = Number(shellPidText);
  if (!Number.isSafeInteger(shellPid) || shellPid <= 0 || !LOCAL_ADDRESS.test(address ?? '') ||
      typeof space !== 'string' || !space || typeof role !== 'string' || !role ||
      role.length > 128 || /[\x00-\x1f\x7f]/.test(role)) throw new Error('invalid claim');
  const stateDir = await prepareStateDir(option(args, '--state-dir') ?? defaultStateDir());
  const hc = option(args, '--hc');
  if (typeof hc !== 'string' || !hc.startsWith('/')) throw new Error('absolute hc path is required');
  const nowMs = cliNowMs(args);
  const bootId = await bootIdFromSystem(option(args, '--boot-id'));
  return withStateLock(stateDir, async () => {
    const path = join(stateDir, 'armed.json');
    const armed = await readJson(path);
    if (!armed || armed.bootId !== bootId || !Array.isArray(armed.consumed) || armed.consumed.includes(address)) return 1;
    const entry = armed.snapshot?.roles?.find(candidate => candidate.address === address &&
      candidate.space === space && candidate.role === role);
    if (typeof entry?.sessionId !== 'string' || !SAFE_ID.test(entry.sessionId)) return 1;
    let terminal;
    try { terminal = await hcJson(hc, ['get', '--json', '--', address]); }
    catch { return 1; }
    if (terminal?.address !== address) return 1;
    if (revivedSession(armed.snapshot, terminal, { nowMs, bootId, shellPid, space }) !== entry.sessionId) return 1;
    await saveState(path, { ...armed, consumed: [...armed.consumed, address] });
    process.stdout.write(`${entry.sessionId}\n`);
    return 0;
  });
}

async function main(argv) {
  const [command, ...args] = argv;
  if (!['snapshot', 'postboot', 'claim'].includes(command)) throw new Error('invalid command');
  if (command === 'snapshot') return await snapshotCommand(args) ?? 0;
  if (command === 'postboot') return await postbootCommand(args) ?? 0;
  return await claimCommand(args);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(() => {
    console.error('df-interactive-sessions failed');
    process.exitCode = 2;
  });
}
