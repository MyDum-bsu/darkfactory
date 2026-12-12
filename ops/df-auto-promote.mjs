// Idle-safe local branch promotion with secret scanning, smoke-check rollback,
// and fail-closed allowlisted push. Pure Node 22 ESM, zero external deps.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ALLOWLIST_REMOTE_RE = /^git@github\.com:MyDum-bsu\/([A-Za-z0-9._-]+)$/;
const BLOCKED_REPOS = new Set(['moml-course', 'optimization', 'personal-intel']);
const SAFE_GIT_TOKEN_RE = /^(?!-)[^\s\x00-\x1f\x7f]+$/;
const INVALID_GIT_REF_CHARS_RE = /[~^:?*\[\\]/;
const SHA_RE = /^[0-9a-f]{40}$/i;
const GIT_LOCK_FILES = Object.freeze(['index.lock', 'MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD']);
const NON_BLOCKING_STATUSES = new Set(['up_to_date', 'deferred_busy', 'deferred_fetch_unreachable', 'promoted', 'promoted_and_pushed', 'dry_run']);
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const SECRET_PATTERNS = Object.freeze([
  { name: 'google_api_key', re: /AIza[0-9A-Za-z_-]{20,}/ },
  { name: 'sk_secret_key', re: /sk-[A-Za-z0-9_-]{16,}/ },
  { name: 'github_pat', re: /ghp_[A-Za-z0-9]{20,}/ },
  { name: 'private_key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'slack_token', re: /xox[baprs]-[A-Za-z0-9-]+/ },
]);

export function isAllowlistedPushRemote(remoteUrl) {
  if (typeof remoteUrl !== 'string') return false;
  const match = ALLOWLIST_REMOTE_RE.exec(remoteUrl);
  if (!match) return false;
  const raw = match[1];
  const repo = raw.endsWith('.git') ? raw.slice(0, -4) : raw;
  if (!repo || repo === '.' || repo === '..' || repo.endsWith('.git')) return false;
  return !BLOCKED_REPOS.has(repo.toLowerCase());
}

function parseHunk(state, line) {
  const hunk = HUNK_HEADER_RE.exec(line);
  if (!hunk) return false;
  state.inHunk = true;
  state.oldRem = Number(hunk[2] ?? 1);
  state.newRem = Number(hunk[4] ?? 1);
  return true;
}

function stepInHunk(state, line) {
  const ch = line[0];
  if (ch === '+') { state.newRem = Math.max(0, state.newRem - 1); return true; }
  if (ch === '-') {
    if (state.oldRem === 0 && state.newRem === 0 && line.startsWith('--- ')) state.inHunk = false;
    else state.oldRem = Math.max(0, state.oldRem - 1);
    return false;
  }
  if (ch === ' ') { state.oldRem = Math.max(0, state.oldRem - 1); state.newRem = Math.max(0, state.newRem - 1); }
  else if (line !== '' && ch !== '\\') state.inHunk = false;
  return false;
}

export function scanDiffForSecrets(diffText) {
  if (typeof diffText !== 'string') return { ok: false, matches: ['invalid_diff_input'] };
  if (diffText.length === 0) return { ok: true, matches: [] };
  const matches = [];
  const state = { inHunk: false, oldRem: 0, newRem: 0 };
  const lines = diffText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (parseHunk(state, line)) continue;
    const isAdded = state.inHunk ? stepInHunk(state, line) : line.startsWith('+') && line !== '+++' && !line.startsWith('+++ ');
    if (!isAdded) continue;
    const body = line.slice(1);
    for (const { name, re } of SECRET_PATTERNS) if (re.test(body)) matches.push(`${name}:line_${i + 1}`);
  }
  return { ok: matches.length === 0, matches };
}

const invalidSpec = message => Object.assign(new TypeError(`invalid_spec: ${message}`), { code: 'invalid_spec' });

function validateCmd(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    if (!value.trim()) throw invalidSpec(`${field} must be a non-empty string`);
    return value;
  }
  if (Array.isArray(value) && value.length > 0 && value.every(s => typeof s === 'string' && s.length > 0)) return [...value];
  throw invalidSpec(`${field} must be a non-empty string or string array`);
}

function validateGitToken(value, field) {
  if (typeof value !== 'string' || !SAFE_GIT_TOKEN_RE.test(value) || value.includes('..')) throw invalidSpec(`${field} must be a safe git ref or remote name`);
  return value;
}

function validateGitRef(value, field) {
  const ref = validateGitToken(value, field);
  const components = ref.split('/');
  if (
    INVALID_GIT_REF_CHARS_RE.test(ref)
    || ref === '@'
    || ref === 'HEAD'
    || ref.startsWith('/')
    || ref.endsWith('/')
    || ref.endsWith('.')
    || ref.includes('//')
    || ref.includes('@{')
    || ref.startsWith('+')
    || components.some(part => !part || part.startsWith('.') || part.endsWith('.lock'))
  ) {
    throw invalidSpec(`${field} must be an unambiguous git ref`);
  }
  return ref;
}

function validateGitBranch(value, field) {
  const branch = validateGitRef(value, field);
  if (branch.startsWith('refs/')) throw invalidSpec(`${field} must be an unambiguous git branch name`);
  return branch;
}

function normalizeSpec(spec) {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) throw invalidSpec('spec must be a plain object');
  if (typeof spec.name !== 'string' || !spec.name.trim()) throw invalidSpec('name is required');
  if (typeof spec.repoDir !== 'string' || !spec.repoDir.trim()) throw invalidSpec('repoDir is required');
  if (spec.pushAllowed !== undefined && typeof spec.pushAllowed !== 'boolean') throw invalidSpec('pushAllowed must be a boolean');
  const pushAllowed = spec.pushAllowed ?? false;
  const targetBranchInput = spec.targetBranch ?? 'main';
  const targetBranch = pushAllowed ? validateGitRef(targetBranchInput, 'targetBranch') : validateGitToken(targetBranchInput, 'targetBranch');
  return {
    name: spec.name.trim(),
    repoDir: spec.repoDir.trim(),
    integrationRef: validateGitToken(spec.integrationRef ?? 'darkfactory/integration', 'integrationRef'),
    targetBranch,
    deployCmd: validateCmd(spec.deployCmd, 'deployCmd'),
    smokeCmd: validateCmd(spec.smokeCmd, 'smokeCmd'),
    rollbackCmd: validateCmd(spec.rollbackCmd, 'rollbackCmd'),
    fetchRemote: spec.fetchRemote == null ? null : validateGitToken(spec.fetchRemote, 'fetchRemote'),
    pushRemote: validateGitToken(spec.pushRemote ?? 'origin', 'pushRemote'),
    pushBranch: spec.pushBranch == null ? targetBranch : validateGitBranch(spec.pushBranch, 'pushBranch'),
    pushAllowed,
  };
}

const errDetail = (res, fallback) => (res.stderr.trim() || res.stdout.trim() || fallback).slice(0, 240);

async function runExec(bin, args, cwd, maxBuffer, timeout) {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, { cwd, encoding: 'utf8', maxBuffer, timeout });
    return { ok: true, code: 0, stdout, stderr };
  } catch (err) {
    return { ok: false, code: 1, stdout: err.stdout || '', stderr: err.stderr || err.message };
  }
}

const defaultExecGit = (repoDir, args) => runExec('git', args, repoDir, 16 * 1024 * 1024, 60_000);
const defaultRunCmd = (repoDir, cmd) => Array.isArray(cmd)
  ? runExec(cmd[0], cmd.slice(1), repoDir, 8 * 1024 * 1024, 120_000)
  : runExec('/bin/sh', ['-c', cmd], repoDir, 8 * 1024 * 1024, 120_000);
const defaultIsBusy = async spec => GIT_LOCK_FILES.some(name => existsSync(join(spec.repoDir, '.git', name)));

async function invokeTool(fn, repoDir, arg) {
  try {
    const res = await fn(repoDir, arg);
    if (typeof res === 'string') return { ok: true, stdout: res, stderr: '' };
    if (res && typeof res === 'object') return { ok: Boolean(res.ok), stdout: res.stdout || '', stderr: res.stderr || '' };
    return { ok: false, stdout: '', stderr: 'invalid_tool_result' };
  } catch (err) {
    return { ok: false, stdout: '', stderr: err.message || String(err) };
  }
}

async function isRemoteAllowlisted(execGit, repoDir, pushRemote) {
  const res = await invokeTool(execGit, repoDir, ['remote', 'get-url', '--push', '--all', pushRemote]);
  const urls = res.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  return res.ok && urls.length > 0 && urls.every(isAllowlistedPushRemote);
}

async function fetchInputRefs(ctx) {
  const { execGit, spec, timestamp } = ctx;
  const { name, repoDir, fetchRemote, pushAllowed, pushRemote, pushBranch } = spec;
  if (!fetchRemote) return null;
  const fetchRes = await invokeTool(execGit, repoDir, ['fetch', fetchRemote]);
  if (!fetchRes.ok) return { name, status: 'deferred_fetch_unreachable', timestamp };
  if (pushAllowed) await invokeTool(execGit, repoDir, ['fetch', pushRemote, pushBranch]);
  return null;
}

async function resolveTargetShas(ctx) {
  const { execGit, spec, timestamp } = ctx;
  const { name, repoDir, targetBranch, integrationRef } = spec;
  const statusRes = await invokeTool(execGit, repoDir, ['status', '--porcelain']);
  if (!statusRes.ok) return { done: { name, status: 'error', error: errDetail(statusRes, 'git_status_failed'), timestamp } };
  if (statusRes.stdout.trim().length > 0) return { done: { name, status: 'blocked_dirty_worktree', timestamp } };
  const oldRes = await invokeTool(execGit, repoDir, ['rev-parse', '--verify', targetBranch]);
  const oldSha = oldRes.stdout.trim();
  if (!oldRes.ok || !SHA_RE.test(oldSha)) return { done: { name, status: 'error', error: errDetail(oldRes, 'invalid_target_ref'), timestamp } };
  const newRes = await invokeTool(execGit, repoDir, ['rev-parse', '--verify', integrationRef]);
  const newSha = newRes.stdout.trim();
  if (!newRes.ok || !SHA_RE.test(newSha)) return { done: { name, status: 'error', error: errDetail(newRes, 'invalid_integration_ref'), timestamp } };
  if (oldSha === newSha) return { oldSha, newSha, alreadyIntegrated: true };
  return { oldSha, newSha };
}

async function checkFfAndSecrets(ctx, oldSha, newSha) {
  const { execGit, spec, timestamp } = ctx;
  const { name, repoDir } = spec;
  const ancRes = await invokeTool(execGit, repoDir, ['merge-base', '--is-ancestor', oldSha, newSha]);
  if (!ancRes.ok) return { name, status: 'blocked_non_ff', oldSha, newSha, timestamp };
  const diffRes = await invokeTool(execGit, repoDir, ['diff', `${oldSha}..${newSha}`]);
  if (!diffRes.ok) return { name, status: 'error', oldSha, newSha, error: errDetail(diffRes, 'git_diff_failed'), timestamp };
  const scan = scanDiffForSecrets(diffRes.stdout);
  if (!scan.ok) return { name, status: 'blocked_secret_scan', oldSha, newSha, matches: scan.matches, timestamp };
  return null;
}

async function pushAlreadyIntegrated(ctx, localSha) {
  const { execGit, spec, timestamp } = ctx;
  const { name, repoDir, pushAllowed, pushRemote, pushBranch } = spec;
  const upToDate = { name, status: 'up_to_date', sha: localSha, timestamp };
  if (!pushAllowed) return upToDate;
  const remoteRes = await invokeTool(execGit, repoDir, ['rev-parse', '--verify', `refs/remotes/${pushRemote}/${pushBranch}`]);
  if (!remoteRes.ok) return upToDate;
  const remoteSha = remoteRes.stdout.trim();
  if (!SHA_RE.test(remoteSha)) return { name, status: 'error', error: 'invalid_remote_ref', timestamp };
  if (remoteSha === localSha) return upToDate;

  const blocked = await checkFfAndSecrets(ctx, remoteSha, localSha);
  if (blocked) return blocked;
  if (ctx.dryRun) {
    if (!await isRemoteAllowlisted(execGit, repoDir, pushRemote)) return { name, status: 'blocked_remote_not_allowlisted', oldSha: remoteSha, newSha: localSha, timestamp };
    return { name, status: 'dry_run', oldSha: remoteSha, newSha: localSha, wouldPush: true, timestamp };
  }
  return finalizePush(ctx, remoteSha, localSha);
}

async function fastForwardTarget(ctx, oldSha, newSha) {
  const { execGit, spec, timestamp } = ctx;
  const { name, repoDir, targetBranch } = spec;
  const headRes = await invokeTool(execGit, repoDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!headRes.ok) return { name, status: 'error', oldSha, newSha, error: errDetail(headRes, 'git_head_failed'), timestamp };
  if (headRes.stdout.trim() !== targetBranch) {
    const coRes = await invokeTool(execGit, repoDir, ['checkout', targetBranch]);
    if (!coRes.ok) return { name, status: 'error', oldSha, newSha, error: errDetail(coRes, 'git_checkout_failed'), timestamp };
  }
  const ffRes = await invokeTool(execGit, repoDir, ['merge', '--ff-only', newSha]);
  if (!ffRes.ok) return { name, status: 'error', oldSha, newSha, error: errDetail(ffRes, 'git_ff_failed'), timestamp };
  return null;
}

async function rollbackTarget(ctx, oldSha, newSha, error) {
  const { execGit, runCmd, spec, timestamp } = ctx;
  const { name, repoDir, rollbackCmd } = spec;
  const resetRes = await invokeTool(execGit, repoDir, ['reset', '--hard', oldSha]);
  if (!resetRes.ok) return { name, status: 'rollback_failed', oldSha, newSha, error, rollbackError: errDetail(resetRes, 'git_reset_failed'), timestamp };
  if (rollbackCmd) {
    const rbRes = await invokeTool(runCmd, repoDir, rollbackCmd);
    if (!rbRes.ok) return { name, status: 'rollback_failed', oldSha, newSha, error, rollbackError: errDetail(rbRes, 'rollback_cmd_failed'), timestamp };
  }
  return { name, status: 'rolled_back', oldSha, newSha, error, timestamp };
}

async function deployAndSmoke(ctx, oldSha, newSha) {
  const { runCmd, spec } = ctx;
  if (spec.deployCmd) {
    const depRes = await invokeTool(runCmd, spec.repoDir, spec.deployCmd);
    if (!depRes.ok) return rollbackTarget(ctx, oldSha, newSha, errDetail(depRes, 'deploy_failed'));
  }
  if (spec.smokeCmd) {
    const smkRes = await invokeTool(runCmd, spec.repoDir, spec.smokeCmd);
    if (!smkRes.ok) return rollbackTarget(ctx, oldSha, newSha, errDetail(smkRes, 'smoke_failed'));
  }
  return null;
}

async function finalizePush(ctx, oldSha, newSha) {
  const { execGit, spec, timestamp } = ctx;
  const { name, repoDir, pushRemote, pushBranch, targetBranch, pushAllowed } = spec;
  if (!pushAllowed) return { name, status: 'promoted', oldSha, newSha, timestamp };
  if (!await isRemoteAllowlisted(execGit, repoDir, pushRemote)) return { name, status: 'blocked_remote_not_allowlisted', oldSha, newSha, timestamp };
  const refspec = pushBranch === targetBranch ? targetBranch : `${targetBranch}:${pushBranch}`;
  const pushRes = await invokeTool(execGit, repoDir, ['push', pushRemote, refspec]);
  if (!pushRes.ok) return { name, status: 'push_failed', oldSha, newSha, error: errDetail(pushRes, 'git_push_failed'), timestamp };
  return { name, status: 'promoted_and_pushed', oldSha, newSha, timestamp };
}

function buildContext(rawSpec, deps) {
  const d = deps || {};
  const spec = normalizeSpec(rawSpec);
  const nowVal = typeof d.now === 'function' ? d.now() : Date.now();
  const timestamp = typeof nowVal === 'string' ? nowVal : new Date(nowVal).toISOString();
  return {
    spec, execGit: d.execGit || defaultExecGit, runCmd: d.runCmd || defaultRunCmd,
    isBusy: d.isBusy || defaultIsBusy, dryRun: d.dryRun === true, timestamp,
  };
}

export async function promoteProject(rawSpec, deps) {
  const ctx = buildContext(rawSpec, deps);
  const { spec, timestamp } = ctx;
  try {
    if (await ctx.isBusy(spec)) return { name: spec.name, status: 'deferred_busy', timestamp };
  } catch (err) {
    return { name: spec.name, status: 'error', error: `busy_check_failed: ${err.message || String(err)}`, timestamp };
  }
  const fetchDeferred = await fetchInputRefs(ctx);
  if (fetchDeferred) return fetchDeferred;
  const refs = await resolveTargetShas(ctx);
  if (refs.done) return refs.done;
  if (refs.alreadyIntegrated) return pushAlreadyIntegrated(ctx, refs.newSha);
  const blocked = await checkFfAndSecrets(ctx, refs.oldSha, refs.newSha);
  if (blocked) return blocked;
  if (ctx.dryRun) {
    if (spec.pushAllowed && !await isRemoteAllowlisted(ctx.execGit, spec.repoDir, spec.pushRemote)) return { name: spec.name, status: 'blocked_remote_not_allowlisted', oldSha: refs.oldSha, newSha: refs.newSha, timestamp };
    return { name: spec.name, status: 'dry_run', oldSha: refs.oldSha, newSha: refs.newSha, wouldPush: spec.pushAllowed, timestamp };
  }
  const ffErr = await fastForwardTarget(ctx, refs.oldSha, refs.newSha);
  if (ffErr) return ffErr;
  const deployErr = await deployAndSmoke(ctx, refs.oldSha, refs.newSha);
  if (deployErr) return deployErr;
  return finalizePush(ctx, refs.oldSha, refs.newSha);
}

async function runCli(argv) {
  const { values } = parseArgs({
    args: argv, strict: true,
    options: { config: { type: 'string' }, 'dry-run': { type: 'boolean', default: false } },
  });
  if (!values.config) throw new Error('usage: df-auto-promote --config <path.json> [--dry-run]');
  const parsed = JSON.parse(readFileSync(values.config, 'utf8'));
  const specs = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.projects) ? parsed.projects : null;
  if (!specs) throw new Error('config JSON must be an array or { projects: [...] }');
  specs.forEach(normalizeSpec);
  const results = [];
  for (const spec of specs) results.push(await promoteProject(spec, { dryRun: values['dry-run'] }));
  console.log(JSON.stringify(results, null, 2));
  if (results.some(r => !NON_BLOCKING_STATUSES.has(r.status))) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2)).catch(err => {
    console.error(`df-auto-promote: ${err.message}`);
    process.exitCode = 2;
  });
}
