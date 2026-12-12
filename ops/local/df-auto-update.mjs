#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir as osHomedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { compareVersions, defaultCommandExists, defaultPathExists, defaultRunner, managedNpmInstall,
  minorAlert, NPM_PREFIX, parseSemver, withQueueLock } from '../tool-inventory.mjs';
import { captureSnapshot, latestVersion, radarAlerts } from '../tool-capability-radar.mjs';
import { recordSnapshots } from '../tool-radar-store.mjs';
export { compareVersions, defaultRunner, managedNpmInstall, parseSemver };

const ROLES = new Set(['laptop', 'brain', 'hub', 'worker']);
const DEFAULT_STATE = '.local/state/darkfactory/auto-update.json';
const AGENT_PATTERNS = Object.freeze({
  '@openai/codex': /(?:^|[/\s])codex(?:\.js)?(?:\s|$)|@openai\/codex\//,
  agy: /(^|[/\s])agy(?:\s|$)/,
  devin: /(^|[/\s])devin(?:\s|$)/,
  pi: /(?:^|[/\s])pi(?:\s|$)|pi-acp/,
});
const RUNTIME_PATTERNS = Object.freeze([
  /run-isolated\.mjs(?:\s|$)/,
  /factory-run\.mjs(?:\s|$)/,
  /factory-benchmark\.mjs(?:\s|$)/,
  /board_pipeline\/daemon\.mjs(?:\s|$)/,
  /(^|[/\s])(?:hc|herdr-core|herdr-app|vb)(?:\s|$)/,
  /(?:^|\/)@vercel\/board\/dist\/cli(?:-embedded)?\.mjs(?:\s|$)/,
  /(?:^|[/\s])@vercel\/board(?:\s|$)/,
]);
const STRICT_MANAGED = new Set(['@vercel/board', '@openai/codex', 'herdr-core', 'herdr-app']);
const RESTART_DEFERRED_BUSY = 'restart_deferred_busy';
const UPDATE_AND_RESTART_DEFERRED_BUSY = 'update_and_restart_deferred_busy';
const SCOPE_PATTERNS = Object.freeze([
  ...Object.entries(AGENT_PATTERNS),
  ...RUNTIME_PATTERNS.map(pattern => ['runtime', pattern]),
]);

function busyScope(line) {
  let first = Infinity;
  let scope = null;
  for (const [name, pattern] of SCOPE_PATTERNS) {
    const index = line.search(pattern);
    if (index >= 0 && index < first) {
      first = index;
      scope = name;
    }
  }
  return scope;
}

const CONTROLLER_DAEMON_PATTERN = /(?:run-isolated|factory-run)\.mjs(?:\s|$)/;
const DAEMON_FLAG_PATTERN = /(?:^|\s)--daemon(?:\s|$)/;

function defaultHome(deps) {
  return deps.homedir ?? osHomedir();
}

function expandHome(path, home) {
  if (typeof path !== 'string' || !path) return path;
  if (path === '~') return home;
  return path.startsWith('~/') ? join(home, path.slice(2)) : path;
}

function outputVersion(output) {
  const line = String(output ?? '').split('\n').map(x => x.trim()).find(Boolean);
  return line ? line.slice(0, 200) : null;
}

function commandLine(command, args) {
  return [command, ...args].join(' ');
}

function failure(command, args, result) {
  const detail = (result.stderr || result.stdout || `exit ${result.code}`).trim().slice(0, 500);
  return new Error(`${commandLine(command, args)} failed: ${detail}`);
}

async function mustRun(ctx, command, args, options) {
  const result = await ctx.runner(command, args, options);
  if (result.code !== 0) throw failure(command, args, result);
  return result;
}

export function findBusyProcesses(processText) {
  return String(processText ?? '').split('\n')
    .map(line => line.trim())
    .filter(line => line && busyScope(line) !== null);
}

export function isControllerDaemonLine(line) {
  const text = String(line ?? '');
  return CONTROLLER_DAEMON_PATTERN.test(text) && DAEMON_FLAG_PATTERN.test(text);
}

export function controllerDaemonStateDir(line) {
  if (!isControllerDaemonLine(line)) return null;
  const match = /(?:^|\s)--state(?:=([^\s]+)|\s+([^\s]+))/.exec(String(line));
  return match?.[1] ?? match?.[2] ?? null;
}

export function attemptRecordBusy(record) {
  if (record === null || record === undefined) return false;
  return record?.phase !== 'idle';
}

export async function controllerDaemonBusy(line, deps = {}) {
  const stateDir = controllerDaemonStateDir(line);
  if (!stateDir || !isAbsolute(stateDir)) return true;
  const readAttempt = deps.readAttemptFile ?? deps.readFile ?? readFile;
  let raw;
  try {
    raw = await readAttempt(join(stateDir, 'attempt.json'), 'utf8');
  } catch (error) {
    return error?.code !== 'ENOENT';
  }
  try {
    return attemptRecordBusy(JSON.parse(raw));
  } catch {
    return true;
  }
}

function baseComponent(name) {
  return { name, status: 'skipped_missing', before: null, after: null, durationMs: 0, error: null };
}

function finished(result, status, before, after, extra = {}) {
  return { ...result, status, before: before ?? null, after: after ?? null, ...extra };
}

async function toolVersion(ctx, command) {
  if (!await ctx.commandExists(command)) return null;
  const result = await ctx.runner(command, ['--version'], { timeoutMs: 15_000 });
  return result.code === 0 ? outputVersion(result.stdout) ?? outputVersion(result.stderr) : null;
}

async function strictlyBusy(ctx, name) {
  if (ctx.blocked(name)) return true;
  try { return (await ctx.checkManagedBusy()) !== false || ctx.blocked(name); } catch { return true; }
}

async function simpleToolComponent(ctx, name, command, guarded = false) {
  const result = baseComponent(name);
  if (!await ctx.commandExists(command)) return result;
  if (ctx.blocked(name)) return finished(result, 'deferred_busy', null, null);
  const before = await toolVersion(ctx, command);
  if (guarded && !before) throw new Error(`${command} --version failed before update`);
  const planned = [commandLine(command, ['update'])];
  if (guarded && await strictlyBusy(ctx, name)) return finished(result, 'deferred_busy', before, before);
  if (ctx.dryRun) return finished(result, 'dry_run', before, before, { planned });
  if (command === 'devin' && await ctx.commandExists('script')) {
    await mustRun(ctx, 'script', ['-qefc', 'devin update', '/dev/null'], {
      timeoutMs: 10 * 60_000,
      env: { ...ctx.env, TERM: 'dumb', CI: '1', NO_COLOR: '1' },
    });
  } else {
    await mustRun(ctx, command, ['update'], { timeoutMs: 10 * 60_000 });
  }
  const after = await toolVersion(ctx, command);
  if (guarded && !after) return finished(result, 'failed', before, null, { error: `${command} --version failed after update` });
  return finished(result, before && after && before !== after ? 'updated' : 'already_current', before, after);
}

async function bbComponent(ctx) {
  const result = baseComponent('bb');
  if (!['laptop', 'hub'].includes(ctx.role)) return finished(result, 'skipped_role', null, null);
  if (!await ctx.commandExists('bb')) return result;
  if (ctx.blocked('bb')) return finished(result, 'deferred_busy', null, null);
  const before = await toolVersion(ctx, 'bb');
  const args = ['plugin', 'update', '--all', '--yes'];
  const planned = [commandLine('bb', args)];
  if (ctx.dryRun) return finished(result, 'dry_run', before, before, { planned });
  const run = await ctx.runner('bb', args, { timeoutMs: 10 * 60_000 });
  const after = await toolVersion(ctx, 'bb');
  if (run.code !== 0) return finished(result, 'failed', before, after, { error: failure('bb', args, run).message });
  return finished(result, before && after && before !== after ? 'updated' : 'already_current', before, after);
}

// Conformance posts messages and changes grants. Never inherit the operator's
// Board URL, credentials, working directory or home, even for local checks.
async function withScratchBoard(vb, check, spawnBoard) {
  const dir = await mkdtemp(join(tmpdir(), 'df-vb-smoke-'));
  const env = { PATH: process.env.PATH, HOME: dir };
  let child, closed, timer;
  try {
    child = spawnBoard(vb, ['serve', '--port', '0', '--dir', dir, '--no-open', '--no-inspect'],
      { env: { ...env }, cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] });
    closed = new Promise(resolve => child.once('close', resolve));
    const url = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('scratch Board startup timed out')), 20_000);
      child.once('error', reject);
      child.once('exit', () => reject(new Error('scratch Board exited before startup')));
      let banner = '';
      child.stdout.on('data', chunk => {
        banner = (banner + chunk).slice(-8192);
        const match = /serving a local board at (http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/api\/board)/.exec(banner);
        if (match && Number(match[2]) <= 65535 && match[2] !== '44100') resolve(match[1]);
      });
    });
    await check(url, { env: { ...env }, cwd: dir });
  } finally {
    clearTimeout(timer);
    child?.kill('SIGKILL');
    await closed;
    await rm(dir, { recursive: true, force: true });
  }
}

async function coreComponent(ctx) {
  const name = 'herdr-core';
  const result = baseComponent(name);
  const row = ctx.inventory?.[name];
  if (!row && !await ctx.commandExists('hc')) return result;
  const before = row?.installed, latest = row?.latest;
  if (await strictlyBusy(ctx, name)) return finished(result, 'deferred_busy', before, before, { latest });
  const from = parseSemver(before), to = parseSemver(latest);
  // hc update --version is a lower bound. Never use it as an exact pin.
  if (!from || !to) return finished(result, 'review_required', before, before,
    { latest, reason: 'core_version_unverified' });
  if (!compareVersions(latest, before)) return finished(result, 'already_current', before, before, { latest });
  if (to.prerelease || from.core[0] !== to.core[0] || minorAlert(name, before, latest)) {
    return finished(result, 'review_required', before, before, { latest });
  }
  const applied = await simpleToolComponent(ctx, name, 'hc', true);
  if (applied.status === 'updated' || applied.status === 'already_current') {
    if (!applied.after?.trim().split(/\s+/).includes(latest)) {
      return finished(result, 'failed', before, applied.after, { latest, error: 'unexpected_core_version' });
    }
  }
  return { ...applied, latest };
}

// Preserve the updater's longer fallback timeout without reading a local
// npm login, project config or leaking its diagnostics to the fleet report.
async function registryVersion(ctx, component, name = component) {
  const row = ctx.inventory?.[component];
  if (row?.latest) return row.latest;
  const version = await latestVersion({ packages: [name] }, { env: ctx.env, runner: ctx.runner, timeoutMs: 60_000 });
  if (!version) throw new Error('registry_version_unavailable');
  // Record the successful retry in the same pre-install observation. The
  // digest must see an advisory even when the first metadata lookup failed.
  if (row) {
    row.latest = version;
    row.unavailable = row.unavailable.filter(part => part !== 'latest');
  }
  return version;
}

async function managedPackageComponent(ctx, name, command) {
  const result = baseComponent(name);
  const layout = await managedNpmInstall(ctx.home, name, command, ctx.pathExists);
  if (!layout) {
    if (name === 'herdr-app') return simpleToolComponent(ctx, name, command, true);
    const row = ctx.inventory?.[name];
    if (!row) return result;
    return finished(result, 'review_required', row.installed, row.installed,
      { latest: row.latest, reason: 'unmanaged_installation' });
  }
  const { file, prefix, global, bin } = layout;
  const before = await readPackageVersion(ctx, file);
  if (await strictlyBusy(ctx, name)) return finished(result, 'deferred_busy', before, before);
  const latest = await registryVersion(ctx, name);
  const from = parseSemver(before), to = parseSemver(latest);
  if (!from || !to) throw new Error(`invalid installed or registry ${name} version`);
  if (!compareVersions(latest, before)) return finished(result, 'already_current', before, before, { latest });
  // A 0.x minor can break the protocol just as a stable major can.
  if (from.core[0] !== to.core[0] || (from.core[0] === '0' && from.core[1] !== to.core[1]) || to.prerelease) {
    return finished(result, 'review_required', before, before, { latest });
  }
  const args = ['install', ...(global ? ['-g'] : ['--save-exact']), `${name}@${latest}`, '--prefix', prefix];
  if (ctx.dryRun) return finished(result, 'dry_run', before, before,
    { latest, planned: [commandLine('npm', args), `${bin} --version`, ...(command === 'vb' ? [`${bin} conformance --url <scratch>`] : [])] });
  if (await strictlyBusy(ctx, name)) return finished(result, 'deferred_busy', before, before, { latest });
  await mustRun(ctx, 'npm', args, { timeoutMs: 10 * 60_000 });
  const after = await readPackageVersion(ctx, file);
  try {
    if (after !== latest) throw new Error(`${name} install did not produce the pinned version`);
    const version = await mustRun(ctx, bin, ['--version'], { timeoutMs: 20_000 });
    if (!version.stdout.trim().split(/\s+/).includes(latest)) throw new Error(`${command} --version did not report ${latest}`);
    if (command === 'vb') await withScratchBoard(bin, (url, isolation) => mustRun(ctx, bin, ['conformance', '--url', url],
      { ...isolation, timeoutMs: 120_000 }), ctx.spawnBoard);
  } catch (error) {
    return finished(result, 'failed', before, after, { latest, error: error.message });
  }
  return finished(result, 'updated', before, after, { latest });
}

export async function probeHex(runner) {
  const args = ['models', 'list'];
  const run = await runner('hex', args, { timeoutMs: 15_000 });
  if (run.code !== 0) throw failure('hex', args, run);
  return { model: 'gigaam_v4', available: /(?:^|[^\w.-])gigaam_v4(?=$|[^\w.-])/.test(run.stdout) };
}

async function hexComponent(ctx) {
  const result = baseComponent('hex');
  if (ctx.role !== 'laptop') return finished(result, 'skipped_role', null, null);
  if (!await ctx.commandExists('hex')) return result;
  if (ctx.blocked('hex')) return finished(result, 'deferred_busy', null, null);
  return finished(result, 'checked', null, null, await probeHex(ctx.runner));
}

async function readPackageVersion(ctx, file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    return typeof parsed.version === 'string' ? parsed.version : null;
  } catch {
    return null;
  }
}

async function isActiveHubBusy(ctx) {
  let busy = true;
  try {
    busy = (await ctx.checkActiveBusy()) !== false;
  } catch {
    // The initial busy value already fails closed.
  }
  return busy;
}

async function restartHubServices(ctx, services) {
  if (await isActiveHubBusy(ctx)) {
    return {
      restart: 'deferred_busy',
      note: 'restart deferred: active work detected after install',
    };
  }
  await mustRun(ctx, 'systemctl', ['--user', 'restart', ...services], { timeoutMs: 30_000 });
  return { restart: 'restarted' };
}

async function npmPackageComponent(ctx, spec) {
  const result = baseComponent(spec.name);
  if (!spec.roles.includes(ctx.role)) return finished(result, 'skipped_role', null, null);
  const prefix = join(ctx.home, NPM_PREFIX);
  const packageNames = Array.isArray(spec.packageName) ? spec.packageName : [spec.packageName];
  let packageName = null;
  let packageFile = null;
  for (const candidate of packageNames) {
    const file = join(prefix, 'lib', 'node_modules', ...candidate.split('/'), 'package.json');
    if (await ctx.pathExists(file)) {
      packageName = candidate;
      packageFile = file;
      break;
    }
  }
  if (packageName === null) {
    if (spec.name === 'pi' && await ctx.pathExists(join(ctx.home, '.pi/agent/install/current-version'))) {
      return simpleToolComponent(ctx, 'pi', 'pi');
    }
    return result;
  }
  const before = await readPackageVersion(ctx, packageFile);
  if (ctx.blocked(spec.name)) return finished(result, 'deferred_busy', before, before);
  const restartServices = spec.restartServices ?? (spec.restartService ? [spec.restartService] : []);
  const restartArgs = ['--user', 'restart', ...restartServices];
  const restartPlan = commandLine('systemctl', restartArgs);
  const restartReason = spec.name === 'bb-app' ? ctx.items['bb-app']?.reason : null;
  const restartOwed = [RESTART_DEFERRED_BUSY, UPDATE_AND_RESTART_DEFERRED_BUSY].includes(restartReason);
  const canRestart = restartServices.length > 0 && ctx.role === 'hub';

  if (ctx.drainOnly && restartReason === RESTART_DEFERRED_BUSY && canRestart) {
    if (ctx.dryRun) return finished(result, 'dry_run', before, before, { planned: [restartPlan] });
    const restart = await restartHubServices(ctx, restartServices);
    return finished(result, 'already_current', before, before, restart);
  }

  const viewArgs = ['view', packageName, 'version'];
  const latest = await registryVersion(ctx, spec.name, packageName);
  if (!compareVersions(latest, before)) {
    if (ctx.dryRun) {
      const planned = [commandLine('npm', viewArgs)];
      if (restartOwed && canRestart) planned.push(restartPlan);
      return finished(result, 'dry_run', before, before, { planned });
    }
    let extra = { latest };
    if (restartOwed && canRestart) extra = { ...extra, ...await restartHubServices(ctx, restartServices) };
    return finished(result, 'already_current', before, before, extra);
  }
  const installArgs = ['install', '-g', `${packageName}@${latest}`, '--prefix', prefix];
  if (ctx.dryRun) {
    const planned = [commandLine('npm', viewArgs), commandLine('npm', installArgs)];
    if (canRestart) planned.push(restartPlan);
    return finished(result, 'dry_run', before, before, { planned });
  }
  if (canRestart && await isActiveHubBusy(ctx)) {
    return finished(result, 'deferred_busy', before, before, {
      latest,
      restart: 'deferred_busy',
      note: 'install deferred: active work detected before install',
    });
  }
  await mustRun(ctx, 'npm', installArgs, { timeoutMs: 10 * 60_000 });
  const after = await readPackageVersion(ctx, packageFile);

  if (spec.smokeCommand) {
    const binary = join(prefix, 'bin', spec.smokeCommand);
    if (await ctx.pathExists(binary)) {
      await mustRun(ctx, binary, ['--version'], { timeoutMs: 20_000 });
    } else {
      await mustRun(ctx, 'npm', ['ls', '-g', packageName, '--prefix', prefix], { timeoutMs: 30_000 });
    }
  }
  let extra = { latest };
  if (canRestart && (before !== after || restartOwed)) {
    extra = { ...extra, ...await restartHubServices(ctx, restartServices) };
  }
  return finished(result, before !== after ? 'updated' : 'already_current', before, after, extra);
}

async function gitRepoComponent(ctx) {
  const result = baseComponent('darkfactory');
  const repo = ctx.repo;
  if (!repo || !await ctx.pathExists(repo)) return result;
  if (ctx.blocked('darkfactory')) return finished(result, 'deferred_busy', null, null);
  const git = args => ctx.runner('git', ['-C', repo, ...args], { timeoutMs: 60_000 });
  const inside = await git(['rev-parse', '--is-inside-work-tree']);
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') return result;
  const beforeRun = await git(['rev-parse', 'HEAD']);
  const before = beforeRun.code === 0 ? beforeRun.stdout.trim() : null;
  const status = await git(['status', '--porcelain']);
  if (status.code !== 0) throw failure('git', ['-C', repo, 'status', '--porcelain'], status);
  if (status.stdout.trim()) return finished(result, 'skipped_dirty', before, before);
  const upstream = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  if (upstream.code !== 0 || !upstream.stdout.trim()) return finished(result, 'skipped_no_upstream', before, before);
  const planned = [
    commandLine('git', ['-C', repo, 'fetch', '--prune']),
    commandLine('git', ['-C', repo, 'pull', '--ff-only']),
  ];
  if (ctx.dryRun) return finished(result, 'dry_run', before, before, { planned, upstream: upstream.stdout.trim() });
  await mustRun(ctx, 'git', ['-C', repo, 'fetch', '--prune'], { timeoutMs: 10 * 60_000 });
  await mustRun(ctx, 'git', ['-C', repo, 'pull', '--ff-only'], { timeoutMs: 10 * 60_000 });
  const afterRun = await git(['rev-parse', 'HEAD']);
  const after = afterRun.code === 0 ? afterRun.stdout.trim() : before;
  return finished(result, before !== after ? 'updated' : 'already_current', before, after, { upstream: upstream.stdout.trim() });
}

async function indexState(ctx, root) {
  try {
    const meta = await stat(join(root, '.gitmark', 'index.db'));
    return `${meta.size}:${Math.trunc(meta.mtimeMs)}`;
  } catch {
    return null;
  }
}

async function gitmarkComponent(ctx) {
  const result = baseComponent('gitmark');
  const script = join(ctx.repo, 'ops/memory-index/gitmark.py');
  if (!ctx.repo || !await ctx.pathExists(script) || !await ctx.commandExists('python3')) return result;
  if (ctx.blocked('gitmark')) return finished(result, 'deferred_busy', null, null);
  const roots = [ctx.repo];
  if (ctx.hubDocs && await ctx.pathExists(ctx.hubDocs)) roots.push(ctx.hubDocs);
  const before = await indexState(ctx, ctx.repo);
  const planned = roots.map(root => commandLine('python3', [script, 'index', root]));
  if (ctx.dryRun) return finished(result, 'dry_run', before, before, { planned });
  const errors = [];
  for (const root of roots) {
    const run = await ctx.runner('python3', [script, 'index', root], { timeoutMs: 10 * 60_000 });
    if (run.code !== 0) errors.push(failure('python3', [script, 'index', root], run).message);
  }
  const after = await indexState(ctx, ctx.repo);
  if (errors.length) return finished(result, 'failed', before, after, { error: errors.join('; ') });
  return finished(result, before !== after ? 'updated' : 'already_current', before, after);
}

function componentSpecs(ctx) {
  return [
    ['agy', () => simpleToolComponent(ctx, 'agy', 'agy')],
    ['devin', () => simpleToolComponent(ctx, 'devin', 'devin')],
    ['bb', () => bbComponent(ctx)],
    ['bb-app', () => npmPackageComponent(ctx, {
      name: 'bb-app', packageName: 'bb-app', roles: ['laptop', 'hub'],
      smokeCommand: 'bb', restartServices: ['darkfactory-daemon*.service', 'control-room.service', 'bb-hub.service'],
    })],
    ['pi', () => npmPackageComponent(ctx, {
      name: 'pi', packageName: ['@mariozechner/pi-coding-agent', '@earendil-works/pi-coding-agent'], roles: ['laptop', 'brain', 'hub', 'worker'],
    })],
    ['@vercel/board', () => managedPackageComponent(ctx, '@vercel/board', 'vb')],
    ['@openai/codex', () => managedPackageComponent(ctx, '@openai/codex', 'codex')],
    ['herdr-core', () => coreComponent(ctx)],
    ['herdr-app', () => managedPackageComponent(ctx, 'herdr-app', 'herdr-app')],
    ['hex', () => hexComponent(ctx)],
    ['darkfactory', () => gitRepoComponent(ctx)],
    ['gitmark', () => gitmarkComponent(ctx)],
  ];
}

export function normalizeOptions(options = {}, deps = {}) {
  const home = defaultHome(deps);
  const role = options.role;
  if (!ROLES.has(role)) throw new Error(`role must be one of: ${[...ROLES].join(', ')}`);
  const stateFile = expandHome(options.stateFile ?? join(home, DEFAULT_STATE), home);
  const pendingFile = options.pendingFile ?? join(dirname(stateFile), 'auto-update-pending.json');
  const repo = expandHome(options.repo ?? join(home, 'projects', 'darkfactory'), home);
  const hubDocs = options.hubDocs ? expandHome(options.hubDocs, home) : null;
  for (const [name, path] of [['state-file', stateFile], ['pending-file', pendingFile], ['repo', repo], ['hub-docs', hubDocs]]) {
    if (path !== null && !isAbsolute(path)) throw new Error(`${name} must be an absolute path`);
  }
  if (resolve(stateFile) === resolve(pendingFile)) throw new Error('state-file and pending-file must be different paths');
  return {
    role,
    dryRun: options.dryRun === true,
    force: options.force === true,
    drainOnly: options.drainOnly === true,
    json: options.json === true,
    stateFile,
    pendingFile,
    repo,
    hubDocs,
  };
}

// Counter in the temporary file name: a repeated or concurrent run in the
// same process and millisecond never shares one tmp path — otherwise
// concurrent writeFile calls could interleave content before rename.
let tmpFileCounter = 0;

async function writeStateAtomic(file, report) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  tmpFileCounter = (tmpFileCounter + 1) % Number.MAX_SAFE_INTEGER;
  const tmp = join(dirname(file),
    `.auto-update.${process.pid}.${Date.now()}.${tmpFileCounter}.tmp`);
  await writeFile(tmp, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  await rename(tmp, file);
}

async function scanBusyProcesses(ctx, deps, strict = false) {
  let processText = '';
  let processScanFailed = false;
  if (deps.processList !== undefined) {
    try {
      processText = typeof deps.processList === 'function' ? await deps.processList() : deps.processList;
    } catch {
      processScanFailed = true;
    }
  } else {
    try {
      const processes = await ctx.runner('ps', ['-eww', '-o', 'args='], { timeoutMs: 10_000 });
      processScanFailed = processes.code !== 0;
      processText = processes.stdout ?? '';
    } catch {
      processScanFailed = true;
    }
  }
  const busyProcesses = [];
  if (typeof processText !== 'string' || !processText.trim()) processScanFailed = true;
  for (const line of findBusyProcesses(processText)) {
    if (!strict && busyScope(line) === 'runtime' && isControllerDaemonLine(line)) {
      if (await controllerDaemonBusy(line, deps)) busyProcesses.push(line);
    } else {
      busyProcesses.push(line);
    }
  }
  if (processScanFailed) busyProcesses.unshift('process_scan_unavailable');
  return busyProcesses;
}

function pendingFileError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

async function readPending(file, names) {
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { items: {} };
    throw pendingFileError('pending_file_unreadable', `pending file is unreadable: ${error.message}`);
  }
  if (!raw.trim()) return { items: {} };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw pendingFileError('pending_file_invalid', 'pending file is not valid JSON');
  }
  if (!isPlainObject(parsed) || parsed.version !== 1 || !isPlainObject(parsed.items)) {
    throw pendingFileError('pending_file_invalid', 'pending file has an invalid queue envelope');
  }
  const items = {};
  for (const [name, entry] of Object.entries(parsed.items)) {
    if (!names.has(name) || !isPlainObject(entry) ||
        typeof entry.reason !== 'string' || typeof entry.queuedAt !== 'string') {
      throw pendingFileError('pending_file_invalid', 'pending file has an invalid queue item');
    }
    items[name] = { reason: entry.reason, queuedAt: entry.queuedAt };
  }
  return { items };
}

function pendingErrorReport(report, error) {
  report.status = 'partial_failure';
  report.ok = false;
  report.error = error.code ?? 'pending_file_invalid';
  return report;
}

function reconcilePendingItems(items, components, scopes, startedAt, drainOnly) {
  const resolved = new Set(['updated', 'already_current', 'skipped_missing', 'skipped_role', 'checked', 'review_required']);
  for (const component of components) {
    const prior = items[component.name];
    const deferred = component.status === 'deferred_busy' || component.restart === 'deferred_busy';
    if (deferred) {
      let reason;
      if (component.restart === 'deferred_busy' && component.status !== 'deferred_busy') {
        reason = RESTART_DEFERRED_BUSY;
      } else if (component.name === 'bb-app' &&
          [RESTART_DEFERRED_BUSY, UPDATE_AND_RESTART_DEFERRED_BUSY].includes(prior?.reason)) {
        reason = drainOnly && prior.reason === RESTART_DEFERRED_BUSY ?
          RESTART_DEFERRED_BUSY : UPDATE_AND_RESTART_DEFERRED_BUSY;
      } else {
        reason = scopes.has('process_scan_unavailable') ? 'process_scan_unavailable' : 'deferred_busy';
      }
      items[component.name] = {
        reason,
        queuedAt: prior?.queuedAt ?? startedAt,
      };
    } else if (resolved.has(component.status)) {
      delete items[component.name];
    }
  }
}

export async function runAutoUpdate(options = {}, deps = {}) {
  const normalized = normalizeOptions(options, deps);
  const home = defaultHome(deps);
  const ctx = {
    ...normalized,
    home,
    env: deps.env ?? process.env,
    items: {},
    runner: deps.runner ?? defaultRunner,
    spawnBoard: deps.spawnBoard ?? spawn,
    pathExists: deps.pathExists ?? defaultPathExists,
    commandExists: deps.commandExists ?? (command => defaultCommandExists(command, deps.env ?? process.env)),
    nowMs: deps.nowMs ?? (() => Date.now()),
  };
  const specs = componentSpecs(ctx);
  const componentNames = new Set(specs.map(([name]) => name));
  const startedAt = new Date(ctx.nowMs()).toISOString();
  const report = {
    timestamp: startedAt,
    role: ctx.role,
    busy: false,
    busyProcesses: [],
    dryRun: ctx.dryRun,
    forced: ctx.force,
    drainOnly: ctx.drainOnly,
    status: 'ok',
    components: [],
    pending: [],
    ok: true,
  };

  if (ctx.drainOnly) {
    try {
      const early = await readPending(ctx.pendingFile, componentNames);
      if (Object.keys(early.items).length === 0) {
        report.status = 'noop_empty_queue';
        return report;
      }
    } catch (error) {
      return pendingErrorReport(report, error);
    }
  }

  return withQueueLock(ctx.pendingFile, async () => {
    let pending;
    try {
      pending = await readPending(ctx.pendingFile, componentNames);
    } catch (error) {
      return pendingErrorReport(report, error);
    }
    const items = pending.items;
    ctx.items = items;
    if (ctx.drainOnly && Object.keys(items).length === 0) {
      report.status = 'noop_empty_queue';
      return report;
    }

    const scopes = new Set();
    const observed = new Set();
    const scan = async (strict = false) => {
      const lines = await scanBusyProcesses(ctx, deps, strict);
      for (const line of lines) {
        const globallyRelevant = !strict || !isControllerDaemonLine(line);
        if (line === 'process_scan_unavailable') {
          scopes.add(line);
        } else {
          const scope = busyScope(line);
          if (scope !== null && globallyRelevant) {
            scopes.add(scope);
            observed.add(line);
          }
        }
      }
      return lines;
    };
    if (deps.checkActiveBusy == null) {
      ctx.checkManagedBusy = async () =>
        (await scan(true)).some(line => line === 'process_scan_unavailable' || busyScope(line) === 'runtime');
      ctx.checkActiveBusy = async () => (await scan()).length > 0;
    } else {
      ctx.checkManagedBusy = deps.checkActiveBusy;
      ctx.checkActiveBusy = deps.checkActiveBusy;
    }
    await scan();
    ctx.blocked = name => scopes.has('process_scan_unavailable') ||
      (scopes.has('runtime') && (STRICT_MANAGED.has(name) || !ctx.force && ['darkfactory', 'gitmark'].includes(name))) ||
      (scopes.has(name) && (!ctx.force || STRICT_MANAGED.has(name)));

    const selectedSpecs = ctx.drainOnly ? specs.filter(([name]) => Object.hasOwn(items, name)) : specs;
    // Only read installed help and release metadata. Before/after probes also
    // cover updates outside this job and hosts that are continuously busy.
    const tools = selectedSpecs.map(([name]) => name === 'bb' ? 'bb-app' : name)
      .filter(name => name !== 'bb-app' || ['hub', 'laptop'].includes(ctx.role));
    const capture = (tools, knownLatest) => captureSnapshot({ tools, knownLatest, now: new Date(ctx.nowMs()),
      runner: deps.radarRunner ?? ctx.runner, env: ctx.env, home, commandExists: ctx.commandExists,
      pathExists: ctx.pathExists });
    const before = await capture(tools);
    ctx.inventory = before.tools;
    const components = [];
    for (const [name, spec] of selectedSpecs) {
      const started = ctx.nowMs();
      let component;
      try {
        component = await spec();
      } catch (error) {
        component = { ...baseComponent(name), status: 'failed', error: error.message };
      }
      component.durationMs = Math.max(0, ctx.nowMs() - started);
      if (component.error === undefined) component.error = null;
      components.push(component);
    }

    const observedTools = before.tools;
    report.alerts = radarAlerts(before);
    for (const component of components) {
      const tool = component.name;
      const current = observedTools[tool];
      const latest = component.latest ?? current?.latest;
      const alert = minorAlert(tool, component.before ?? current?.installed, latest);
      if (alert && !report.alerts.some(x => x.tool === tool)) report.alerts.push(alert);
      const notice = report.alerts.find(x => x.tool === tool);
      if (notice) Object.assign(component, { alert: notice, latest: notice.latest });
    }
    try {
      const snapshots = [before];
      const refreshed = components.filter(row => ['updated', 'failed'].includes(row.status) ||
        (row.status === 'already_current' && ['agy', 'devin', 'pi', 'bb'].includes(row.name)))
        .map(row => row.name === 'bb' ? 'bb-app' : row.name);
      if (!ctx.dryRun && refreshed.length) {
        const known = Object.fromEntries(Object.entries(observedTools).map(([key, row]) => [key, row.latest]));
        snapshots.push(await capture(refreshed, known));
      }
      const dir = ctx.env.DF_TOOL_RADAR_DIR ?? join(dirname(ctx.stateFile), 'radars');
      if (resolve(dir) === resolve(dirname(ctx.pendingFile))) throw Error('radar_lock_collision');
      const { deltas } = await recordSnapshots(dir, snapshots, { dryRun: ctx.dryRun });
      report.radar = { status: ctx.dryRun ? 'dry_run' : 'recorded', deltas: deltas.map(row => row.id),
        unavailable: Object.fromEntries(Object.entries({ ...observedTools, ...snapshots.at(-1).tools })
          .filter(([, row]) => row.unavailable.length).map(([tool, row]) => [tool, row.unavailable])) };
    } catch {
      // Preserve update receipts and pending obligations even on a corrupt
      // radar store. No tool diagnostics or argv in this report.
      report.radar = { status: 'failed', reason: 'capability_radar_failed' };
    }

    if (!ctx.dryRun) reconcilePendingItems(items, components, scopes, startedAt, ctx.drainOnly);

    const failed = report.radar.status === 'failed' || components.some(component => component.status === 'failed');
    const anyDeferred = components.some(component => component.status === 'deferred_busy' || component.restart === 'deferred_busy');
    const anyCompletedApplicable = components.some(component =>
      ['updated', 'already_current', 'checked', 'review_required'].includes(component.status) &&
      component.restart !== 'deferred_busy');
    report.status = failed ? 'partial_failure' : ctx.dryRun ? 'dry_run' :
      anyDeferred ? (anyCompletedApplicable ? 'partial_deferred' : 'deferred_busy') : 'ok';
    report.busyProcesses = (scopes.has('process_scan_unavailable') ?
      ['process_scan_unavailable', ...observed] : [...observed]).slice(0, 20);
    report.busy = report.busyProcesses.length > 0;
    report.components = components;
    report.pending = Object.keys(items).sort();
    report.ok = !failed;

    if (!ctx.dryRun) {
      await writeStateAtomic(ctx.pendingFile, {
        version: 1,
        updatedAt: startedAt,
        items,
      });
    }
    await writeStateAtomic(ctx.stateFile, report);
    return report;
  });
}

export function parseCli(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      role: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      'drain-only': { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
      'state-file': { type: 'string' },
      'pending-file': { type: 'string' },
      repo: { type: 'string' },
      'hub-docs': { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  });
  if (values.help) return { help: true };
  return {
    role: values.role,
    dryRun: values['dry-run'],
    drainOnly: values['drain-only'],
    force: values.force,
    stateFile: values['state-file'],
    pendingFile: values['pending-file'],
    repo: values.repo,
    hubDocs: values['hub-docs'],
    json: values.json,
  };
}

function printHuman(report) {
  console.log(`darkfactory auto-update: ${report.status} role=${report.role} busy=${report.busy}`);
  for (const component of report.components) {
    const versions = component.before || component.after ? ` ${component.before ?? '-'} -> ${component.after ?? '-'}` : '';
    const detail = component.model ? ` ${component.model}=${component.available ? 'available' : 'absent'}` :
      component.status === 'review_required' ? ` candidate=${component.latest}` : '';
    const error = component.error ? ` error=${component.error}` : '';
    console.log(`${component.name}: ${component.status}${versions}${detail}${error}`);
  }
  for (const alert of report.alerts ?? []) console.log(JSON.stringify(alert));
  if (report.radar?.status === 'failed') console.error(report.radar.reason);
  if (report.error) console.log(`error: ${report.error}; state not written`);
  else if (report.status === 'noop_empty_queue') console.log('state: not written (noop empty queue)');
  else console.log(`state: report written atomically`);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const options = parseCli(process.argv.slice(2));
    if (options.help) {
      console.log('usage: df-auto-update.mjs --role laptop|brain|hub|worker [--dry-run] [--drain-only] [--force] [--state-file PATH] [--pending-file PATH] [--repo PATH] [--hub-docs PATH] [--json]');
    } else {
      const report = await runAutoUpdate(options);
      if (options.json) console.log(JSON.stringify(report, null, 2));
      else printHuman(report);
      if (!report.ok) process.exitCode = 1;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
