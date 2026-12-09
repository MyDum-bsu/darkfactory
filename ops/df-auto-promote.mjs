// Idle-safe local branch promotion with secret scanning, smoke-check rollback,
// and fail-closed allowlisted push. Pure Node 22 ESM, zero external deps.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const ALLOWLIST_REMOTE_RE = /^git@github\.com:MyDum-bsu\/([A-Za-z0-9._-]+)$/;
const BLOCKED_REPOS = new Set(['moml-course', 'optimization']);
const SAFE_GIT_TOKEN_RE = /^(?!-)[^\s\x00-\x1f\x7f]+$/;
const SHA_RE = /^[0-9a-f]{40}$/i;
const GIT_LOCK_FILES = Object.freeze(['index.lock', 'MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD']);
const NON_BLOCKING_STATUSES = new Set(['up_to_date', 'deferred_busy', 'promoted', 'promoted_and_pushed', 'dry_run']);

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

export function scanDiffForSecrets(diffText) {
  if (typeof diffText !== 'string') return { ok: false, matches: ['invalid_diff_input'] };
  if (diffText.length === 0) return { ok: true, matches: [] };
  const matches = [];
  const lines = diffText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith('+') || line === '+++' || line.startsWith('+++ ')) continue;
    const body = line.slice(1);
    for (const { name, re } of SECRET_PATTERNS) {
      if (re.test(body)) matches.push(`${name}:line_${i + 1}`);
    }
  }
  return { ok: matches.length === 0, matches };
}

function invalidSpec(message) {
  return Object.assign(new TypeError(`invalid_spec: ${message}`), { code: 'invalid_spec' });
}

function validateCmd(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    if (!value.trim()) throw invalidSpec(`${field} must be a non-empty string`);
    return value;
  }
  if (Array.isArray(value) && value.length > 0 && value.every(s => typeof s === 'string' && s.length > 0)) {
    return [...value];
  }
  throw invalidSpec(`${field} must be a non-empty string or string array`);
}

function validateGitToken(value, field) {
  if (typeof value !== 'string' || !SAFE_GIT_TOKEN_RE.test(value) || value.includes('..')) {
    throw invalidSpec(`${field} must be a safe git ref or remote name`);
  }
  return value;
}

function normalizeSpec(spec) {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
    throw invalidSpec('spec must be a plain object');
  }
  if (typeof spec.name !== 'string' || !spec.name.trim()) throw invalidSpec('name is required');
  if (typeof spec.repoDir !== 'string' || !spec.repoDir.trim()) throw invalidSpec('repoDir is required');
  if (spec.pushAllowed !== undefined && typeof spec.pushAllowed !== 'boolean') {
    throw invalidSpec('pushAllowed must be a boolean');
  }
  return {
    name: spec.name.trim(),
    repoDir: spec.repoDir.trim(),
    integrationRef: validateGitToken(spec.integrationRef ?? 'darkfactory/integration', 'integrationRef'),
    targetBranch: validateGitToken(spec.targetBranch ?? 'main', 'targetBranch'),
    deployCmd: validateCmd(spec.deployCmd, 'deployCmd'),
    smokeCmd: validateCmd(spec.smokeCmd, 'smokeCmd'),
    rollbackCmd: validateCmd(spec.rollbackCmd, 'rollbackCmd'),
    pushRemote: validateGitToken(spec.pushRemote ?? 'origin', 'pushRemote'),
    pushAllowed: spec.pushAllowed ?? false,
  };
}

function formatTimestamp(nowFn) {
  const value = nowFn();
  return typeof value === 'string' ? value : new Date(value).toISOString();
}

function errDetail(res, fallback) {
  return String(res?.stderr?.trim() || res?.error || res?.stdout?.trim() || fallback).slice(0, 240);
}

async function runExec(bin, args, cwd, maxBuffer, timeout) {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, { cwd, encoding: 'utf8', maxBuffer, timeout });
    return { ok: true, code: 0, stdout, stderr };
  } catch (err) {
    return {
      ok: false,
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: typeof err.stdout === 'string' ? err.stdout : '',
      stderr: typeof err.stderr === 'string' ? err.stderr : err.message,
    };
  }
}

const defaultExecGit = (repoDir, args) => runExec('git', args, repoDir, 16 * 1024 * 1024, 60_000);
const defaultRunCmd = (repoDir, cmd) => Array.isArray(cmd)
  ? runExec(cmd[0], cmd.slice(1), repoDir, 8 * 1024 * 1024, 120_000)
  : runExec('/bin/sh', ['-c', cmd], repoDir, 8 * 1024 * 1024, 120_000);
const defaultIsBusy = async spec => GIT_LOCK_FILES.some(name => existsSync(join(spec.repoDir, '.git', name)));

async function callGit(execGit, repoDir, args) {
  try {
    const res = await execGit(repoDir, args);
    if (typeof res === 'string') return { ok: true, code: 0, stdout: res, stderr: '' };
    if (res && typeof res === 'object') {
      const ok = typeof res.ok === 'boolean' ? res.ok : (res.code ?? res.status ?? 0) === 0;
      return { ok, code: res.code ?? res.status ?? (ok ? 0 : 1), stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
    }
    return { ok: false, code: 1, stdout: '', stderr: 'invalid_exec_git_result' };
  } catch (err) {
    return { ok: false, code: typeof err?.code === 'number' ? err.code : 1, stdout: '', stderr: err?.message ?? String(err) };
  }
}

async function callCmd(runCmd, repoDir, cmd) {
  try {
    const res = await runCmd(repoDir, cmd);
    if (res === undefined || res === true) return { ok: true, code: 0, stdout: '', stderr: '' };
    if (res && typeof res === 'object') {
      const ok = typeof res.ok === 'boolean' ? res.ok : (res.code ?? res.status ?? 0) === 0;
      return { ok, code: res.code ?? res.status ?? (ok ? 0 : 1), stdout: res.stdout ?? '', stderr: res.stderr ?? '', error: res.error };
    }
    return { ok: false, code: 1, stdout: '', stderr: 'invalid_run_cmd_result' };
  } catch (err) {
    return { ok: false, code: 1, stdout: '', stderr: err?.message ?? String(err) };
  }
}

async function isRemoteAllowlisted(execGit, repoDir, pushRemote) {
  const res = await callGit(execGit, repoDir, ['remote', 'get-url', '--push', '--all', pushRemote]);
  const urls = res.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  return res.ok && urls.length > 0 && urls.every(isAllowlistedPushRemote);
}

export async function promoteProject(rawSpec, deps = {}) {
  const spec = normalizeSpec(rawSpec);
  const execGit = deps?.execGit ?? defaultExecGit;
  const runCmd = deps?.runCmd ?? defaultRunCmd;
  const isBusy = deps?.isBusy ?? defaultIsBusy;
  const now = typeof deps?.now === 'function' ? deps.now : () => Date.now();
  const dryRun = deps?.dryRun === true;
  const timestamp = formatTimestamp(now);
  const { name, repoDir, integrationRef, targetBranch, deployCmd, smokeCmd, rollbackCmd, pushRemote, pushAllowed } = spec;

  try {
    if (await isBusy(spec)) return { name, status: 'deferred_busy', timestamp };
  } catch (err) {
    return { name, status: 'error', error: `busy_check_failed: ${err?.message ?? String(err)}`, timestamp };
  }

  const statusRes = await callGit(execGit, repoDir, ['status', '--porcelain']);
  if (!statusRes.ok) return { name, status: 'error', error: errDetail(statusRes, 'git_status_failed'), timestamp };
  if (statusRes.stdout.trim().length > 0) return { name, status: 'blocked_dirty_worktree', timestamp };

  const oldRes = await callGit(execGit, repoDir, ['rev-parse', '--verify', targetBranch]);
  const oldSha = oldRes.stdout.trim();
  if (!oldRes.ok || !SHA_RE.test(oldSha)) return { name, status: 'error', error: errDetail(oldRes, 'invalid_target_ref'), timestamp };

  const newRes = await callGit(execGit, repoDir, ['rev-parse', '--verify', integrationRef]);
  const newSha = newRes.stdout.trim();
  if (!newRes.ok || !SHA_RE.test(newSha)) return { name, status: 'error', error: errDetail(newRes, 'invalid_integration_ref'), timestamp };

  if (oldSha === newSha) return { name, status: 'up_to_date', sha: oldSha, timestamp };

  const ancRes = await callGit(execGit, repoDir, ['merge-base', '--is-ancestor', oldSha, newSha]);
  if (!ancRes.ok) return { name, status: 'blocked_non_ff', oldSha, newSha, timestamp };

  const diffRes = await callGit(execGit, repoDir, ['diff', `${oldSha}..${newSha}`]);
  if (!diffRes.ok) return { name, status: 'error', oldSha, newSha, error: errDetail(diffRes, 'git_diff_failed'), timestamp };

  const scan = scanDiffForSecrets(diffRes.stdout);
  if (!scan.ok) return { name, status: 'blocked_secret_scan', oldSha, newSha, matches: scan.matches, timestamp };

  if (dryRun) {
    if (pushAllowed && !await isRemoteAllowlisted(execGit, repoDir, pushRemote)) {
      return { name, status: 'blocked_remote_not_allowlisted', oldSha, newSha, timestamp };
    }
    return { name, status: 'dry_run', oldSha, newSha, wouldPush: pushAllowed, timestamp };
  }

  const headRes = await callGit(execGit, repoDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!headRes.ok) return { name, status: 'error', oldSha, newSha, error: errDetail(headRes, 'git_head_failed'), timestamp };
  if (headRes.stdout.trim() !== targetBranch) {
    const coRes = await callGit(execGit, repoDir, ['checkout', targetBranch]);
    if (!coRes.ok) return { name, status: 'error', oldSha, newSha, error: errDetail(coRes, 'git_checkout_failed'), timestamp };
  }

  const ffRes = await callGit(execGit, repoDir, ['merge', '--ff-only', newSha]);
  if (!ffRes.ok) return { name, status: 'error', oldSha, newSha, error: errDetail(ffRes, 'git_ff_failed'), timestamp };

  const rollback = async error => {
    const resetRes = await callGit(execGit, repoDir, ['reset', '--hard', oldSha]);
    if (!resetRes.ok) {
      return { name, status: 'rollback_failed', oldSha, newSha, error, rollbackError: errDetail(resetRes, 'git_reset_failed'), timestamp };
    }
    if (rollbackCmd) {
      const rbRes = await callCmd(runCmd, repoDir, rollbackCmd);
      if (!rbRes.ok) {
        return { name, status: 'rollback_failed', oldSha, newSha, error, rollbackError: errDetail(rbRes, 'rollback_cmd_failed'), timestamp };
      }
    }
    return { name, status: 'rolled_back', oldSha, newSha, error, timestamp };
  };

  if (deployCmd) {
    const depRes = await callCmd(runCmd, repoDir, deployCmd);
    if (!depRes.ok) return rollback(errDetail(depRes, 'deploy_failed'));
  }
  if (smokeCmd) {
    const smkRes = await callCmd(runCmd, repoDir, smokeCmd);
    if (!smkRes.ok) return rollback(errDetail(smkRes, 'smoke_failed'));
  }

  if (pushAllowed) {
    if (!await isRemoteAllowlisted(execGit, repoDir, pushRemote)) {
      return { name, status: 'blocked_remote_not_allowlisted', oldSha, newSha, timestamp };
    }
    const pushRes = await callGit(execGit, repoDir, ['push', pushRemote, targetBranch]);
    if (!pushRes.ok) return { name, status: 'push_failed', oldSha, newSha, error: errDetail(pushRes, 'git_push_failed'), timestamp };
    return { name, status: 'promoted_and_pushed', oldSha, newSha, timestamp };
  }

  return { name, status: 'promoted', oldSha, newSha, timestamp };
}

async function runCli(argv) {
  const { values } = parseArgs({
    args: argv,
    options: { config: { type: 'string' }, 'dry-run': { type: 'boolean', default: false } },
    strict: true,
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
