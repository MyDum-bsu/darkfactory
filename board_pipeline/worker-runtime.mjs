import { execFile, spawn as nodeSpawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { open, realpath, rename, stat, unlink, writeFile, readFile as readFileDefault } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { MAX_COOLDOWN_MS } from './transient-recovery.mjs';
import { retiredModelViolation } from './model-retirement.mjs';
import { astraEffort, isAstra } from './astra-responses.mjs';
import { workerSpace } from './herdr-spaces.mjs';
import { workerDisplayState } from './status-7501.mjs';
import { startStatusView } from './herdr-status-view.mjs';
import { fileURLToPath } from 'node:url';
import { gitIdentityEnv, resolveGitIdentity, workerGuardEnv } from './cmd-guard.mjs';
export { resolveGitIdentity };
import { parseWorkerUsageOutput } from './telemetry.mjs';
import { createHcUsageMeter } from './worker-session-usage.mjs';
import detector from './loop-detector.cjs';
import agyStream from './agy-stream.cjs';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const execFileAsync = promisify(execFile);
const TAIL_LIMIT = 8192;
const WORKER_OUTPUT_LIMIT = 64 * 1024;

export function workerProgress({ tail, turn } = {}) {
  return {
    ...(typeof tail === 'string' && tail
      ? { tail: createHash('sha256').update(tail.slice(-TAIL_LIMIT)).digest('hex') } : {}),
    ...(Number.isSafeInteger(turn) && turn >= 0 ? { turn } : {}),
  };
}
export const isFreshLaunchId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const MAX_TERMINAL_SUBPROC_SESSIONS = 32;
// Короткое подтверждение фактического выхода процесса после сигнала: SIGTERM
// даёт писателю шанс завершиться штатно, SIGKILL — uncatchable, его ожидание
// строго короче. stopped: true выписывается только по событию exit, не по
// факту отправки сигнала.
export const SUBPROC_STOP_TERM_GRACE_MS = 1500;
export const SUBPROC_STOP_KILL_GRACE_MS = 1000;

export const EXECUTOR_COMMANDS = Object.freeze({
  'acp-devin': 'devin',
  devin: 'devin',
  pi: 'pi',
  'acp-antigravity-acp': 'agy',
  agy: 'agy',
  'acp-zcode-start': 'zcode',
  zcode: 'zcode',
});

function fail(code) { throw new Error(code); }

function text(value, code) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) fail(code);
  return value;
}

function token(value, code) {
  if (typeof value !== 'string' || !/^[^\s\x00-\x1f\x7f]+$/.test(value)) fail(code);
  return value;
}

function absolutePath(value, code) {
  if (typeof value !== 'string' || !value || value.includes('\0') || !isAbsolute(value)) fail(code);
  return value;
}

export function normalizeExecutor(executor) {
  let source = executor;
  if (typeof source === 'string') {
    const slash = source.indexOf('/');
    source = slash < 0 ? { provider: source } : { provider: source.slice(0, slash), model: source.slice(slash + 1) };
  }
  if (source === null || typeof source !== 'object' || Array.isArray(source)) fail('executor_invalid');
  if (retiredModelViolation(source)) fail('model_retired');
  const provider = token(source.provider, 'executor_invalid');
  const command = EXECUTOR_COMMANDS[provider];
  if (command === undefined) fail('executor_unsupported');
  const model = token(source.model, 'executor_model_invalid');
  const requested = source.effort ?? source.reasoningLevel;
  const effort = isAstra(source) ? astraEffort(requested) : requested;
  return Object.freeze({ provider, command, model,
    ...(effort === undefined ? {} : { effort: token(effort, 'executor_effort_invalid') }) });
}

function validatePermissionMode(permissionMode) {
  if (permissionMode === undefined) return undefined;
  if (!['full', 'accept-edits'].includes(permissionMode)) fail('permission_mode_invalid');
  return permissionMode;
}

function permissionArguments(spec, permissionMode) {
  const mode = validatePermissionMode(permissionMode);
  // ZCode's headless default is yolo; do not grant it without an explicit full mode.
  if (spec.command === 'zcode') return ['--mode', mode === 'full' ? 'yolo' : mode === 'accept-edits' ? 'edit' : 'guarded'];
  if (mode === undefined) return [];
  if (spec.command === 'devin') {
    return ['--permission-mode', mode === 'full' ? 'dangerous' : 'accept-edits',
      '--respect-workspace-trust', 'false'];
  }
  if (spec.command === 'agy') {
    return mode === 'full' ? ['--dangerously-skip-permissions'] : ['--mode', 'accept-edits'];
  }
  if (spec.command === 'pi') {
    return ['--approve'];
  }
  return [];
}

function promptArguments(spec, { prompt, promptFile } = {}) {
  if (spec.command === 'devin' && promptFile !== undefined) {
    return ['--prompt-file', text(promptFile, 'prompt_file_invalid')];
  }
  if (spec.command === 'zcode') return [text(prompt, 'worker_prompt_invalid')];
  return ['--', text(prompt, 'worker_prompt_invalid')];
}

function effortArguments(spec) {
  if (spec.command === 'pi' && spec.effort !== undefined) return ['--thinking', spec.effort];
  if ((spec.command === 'agy' || spec.command === 'zcode') && spec.effort !== undefined) return ['--effort', spec.effort];
  return [];
}

const ZCODE_MODELS = new Map([['glm-5.3-flash', 'GLM-5.3-Flash'], ['glm-5.3', 'GLM-5.3']]);
const ZCODE_ACCOUNTS = new Set(['account:zai-start-plan', 'account:zai-individual-coding-plan']);

function zcodeModel(spec) {
  const slash = spec.model.indexOf('/');
  if (slash < 0) {
    const id = ZCODE_MODELS.get(spec.model.toLowerCase());
    if (!id) fail('executor_model_invalid');
    const account = spec.provider === 'acp-zcode-start' ? 'account:zai-start-plan' : 'account:zai-individual-coding-plan';
    return `${account}/${id}`;
  }
  const account = spec.model.slice(0, slash).toLowerCase();
  const id = ZCODE_MODELS.get(spec.model.slice(slash + 1).toLowerCase());
  if (!ZCODE_ACCOUNTS.has(account) || !id) fail('executor_model_invalid');
  return `${account}/${id}`;
}

function buildCommand(spec, { prompt, promptFile, permissionMode, interactive = true }, continuation) {
  let model = spec.model;
  if (spec.command === 'zcode') model = zcodeModel(spec);
  const argv = ['--model', model, ...effortArguments(spec), ...permissionArguments(spec, permissionMode), ...continuation];
  if (spec.command === 'pi') argv.push('--no-extensions');
  const args = promptArguments(spec, { prompt, promptFile });
  let initialInput;
  if (spec.command === 'zcode') {
    // Positional text is a TUI subcommand. Herdr delivers the initial turn to the launched PTY instead.
    if (interactive) initialInput = args[0];
    else if (args[0].startsWith('-')) argv.push(`-p${args[0]}`);
    else argv.push('-p', ...args);
  } else if (spec.command === 'agy') {
    // agy 1.5+ rejects positional prompts after `--`; bind via `=` if leading `-` to stay literal.
    const promptValue = text(prompt, 'worker_prompt_invalid');
    const flag = interactive ? '--prompt-interactive' : '--print';
    if (promptValue.startsWith('-')) argv.push(`${flag}=${promptValue}`);
    else argv.push(flag, promptValue);
  } else {
    if (!interactive) argv.push('--print');
    argv.push(...args);
  }
  return Object.freeze({ command: spec.command, argv: Object.freeze(argv), executor: spec,
    ...(initialInput === undefined ? {} : { initialInput }) });
}

export function buildExecutorCommand(executor, options = {}) {
  const spec = normalizeExecutor(executor);
  const followUp = options.interactive === false && options.followUp;
  return buildCommand(spec, options, followUp ? [spec.command === 'zcode' ? '-c' : '--continue'] : []);
}

export function buildResumeCommand(executor, options = {}) {
  const spec = normalizeExecutor(executor);
  const { sessionId } = options;
  const continuation = [];
  if (spec.command === 'devin') {
    if (sessionId !== undefined) continuation.push('-r', token(sessionId, 'session_id_invalid'));
  } else if (spec.command === 'pi') continuation.push('--continue');
  else if (spec.command === 'agy' || spec.command === 'zcode') {
    if (sessionId === undefined) continuation.push(spec.command === 'zcode' ? '-c' : '--continue');
    else continuation.push('--resume', token(sessionId, 'session_id_invalid'));
  }
  return buildCommand(spec, options, continuation);
}

export function buildFollowUpMessage({ taskId, attemptId, message }) {
  return 'Darkfactory structured follow-up turn.\n' +
    `task_id: ${token(taskId, 'task_id_invalid')}\n` +
    `attempt_id: ${token(attemptId, 'attempt_id_invalid')}\n\n` +
    `${text(message, 'feedback_message_invalid')}\n`;
}

function parseJson(result, code) {
  const stdout = typeof result === 'string' ? result : result?.stdout;
  try {
    return JSON.parse(String(stdout ?? '').trim());
  } catch {
    fail(code);
  }
}

function confirmedProbeRefusal(reason) {
  return { status: 'confirmed_refusal', activeBackgroundAgentCount: 0, reason };
}

function probeFailure(command, error) {
  const detail = `${error?.stderr ?? ''}\n${error?.message ?? ''}`.toLowerCase();
  if (error?.code === 'ENOENT' || error?.errno === 'ENOENT' || detail.includes('not found')) {
    return confirmedProbeRefusal(`${command}_not_found`);
  }
  if (typeof error?.code === 'number') return confirmedProbeRefusal(`${command}_probe_failed`);
  return { status: 'unknown_outcome', reason: `${command}_probe_unknown` };
}

function appendTail(session, chunk) {
  session.tail = `${session.tail}${chunk}`.slice(-TAIL_LIMIT);
}

function appendWorkerOutput(session, channel, chunk) {
  const text = typeof chunk === 'string' ? chunk : String(chunk);
  session[channel] = `${session[channel]}${text}`.slice(-WORKER_OUTPUT_LIMIT);
}

function parseSessionUsage(session) {
  const executor = normalizeExecutor(session.executor);
  return parseWorkerUsageOutput({
    text: `${session.stdoutText}\n${session.stderrText}`,
    provider: executor.provider,
  });
}

export function isWorkerThreadId(value) {
  return typeof value === 'string' &&
    /^(?:thr_[a-z0-9]+|df-[a-z0-9_-]{1,12}-[a-f0-9]{10}|subproc-[a-f0-9]{12})$/.test(value);
}

export function deterministicRuntimeId(kind, taskId, attemptId) {
  const task = token(taskId, 'task_id_invalid');
  const attempt = token(attemptId, 'attempt_id_invalid');
  const hash = createHash('sha256').update(`${task}:${attempt}`).digest('hex');
  if (kind === 'hc') {
    const safe = task.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 12) || 'task';
    return `df-${safe}-${hash.slice(0, 10)}`.slice(0, 32);
  }
  if (kind === 'subproc') return `subproc-${hash.slice(0, 12)}`;
  fail('worker_runtime_kind_invalid');
}

function freshRuntimeId(kind) {
  const hex = randomUUID().replaceAll('-', '');
  if (kind === 'hc') return `df-r${hex.slice(0, 8)}-${hex.slice(8, 18)}`;
  if (kind === 'subproc') return `subproc-${hex.slice(0, 12)}`;
  fail('worker_runtime_kind_invalid');
}

// Секреты и привилегированные каналы контроллера никогда не наследуются
// дочерним процессом воркера (defense-in-depth): воркеру нужен лишь его
// собственный CLI/env, а не ssh-agent, токены Board или HMAC-ключ памяти.
const CONTROLLER_SENSITIVE_ENV = new Set([
  'DF_QUOTA_STATE_PATH', 'NODE_OPTIONS', 'LD_PRELOAD', 'LD_LIBRARY_PATH',
  'SSH_AUTH_SOCK',
  'BOARD_TOKEN',
  'VB_TOKEN',
  'DF_PROJECT_MEMORY_HMAC_KEY',
  'DF_CONTROL_ROOM_WRITE_TOKEN', 'OSC7577_TOKEN',
  'TELEGRAM_OPS_PORT_TOKEN', 'HERDR_OPS_PORT_TOKEN', 'DF_TELEGRAM_BOARD_TOKEN', 'DF_RADAR_BOARD_TOKEN',
]);

// Best-effort atomic helper: ensures `worktreePath` is trusted in Agy CLI
// settings so headless workers never block on interactive workspace trust prompts.
export async function ensureAgyTrustedWorkspace(worktreePath, { settingsPath, homeDir } = {}) {
  if (typeof worktreePath !== 'string' || !worktreePath || worktreePath.includes('\0')) return false;
  const resolved = resolve(worktreePath);
  const filePath = settingsPath ?? join(homeDir || homedir(), '.gemini', 'antigravity-cli', 'settings.json');
  try {
    const [raw, info] = await Promise.all([readFileDefault(filePath, 'utf8'), stat(filePath)]);
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const existing = Array.isArray(parsed.trustedWorkspaces) ? parsed.trustedWorkspaces : [];
    if (existing.includes(resolved)) return true;
    const updated = { ...parsed, trustedWorkspaces: [...existing, resolved] };
    const tmpPath = join(dirname(filePath), `.settings.json.${process.pid}.${randomUUID()}.tmp`);
    try {
      await writeFile(tmpPath, `${JSON.stringify(updated, null, 2)}\n`, {
        encoding: 'utf8',
        mode: info.mode & 0o777,
      });
      await rename(tmpPath, filePath);
    } catch (error) {
      await unlink(tmpPath).catch(() => {});
      throw error;
    }
    return true;
  } catch {
    return false;
  }
}

export function scrubbedWorkerChildEnv(env, gitAuthor) {
  const clean = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (!CONTROLLER_SENSITIVE_ENV.has(key)) clean[key] = value;
  }
  const identity = resolveGitIdentity({ gitAuthor, env });
  return identity === null ? clean : { ...clean, ...gitIdentityEnv(identity) };
}

function terminalExitCode(terminal) {
  return Number.isSafeInteger(terminal?.exit_code) ? terminal.exit_code : undefined;
}

function terminalDurationMs(terminal) {
  if (Number.isFinite(terminal?.started_ms) && Number.isFinite(terminal?.finished_ms) &&
      terminal.finished_ms >= terminal.started_ms) {
    return terminal.finished_ms - terminal.started_ms;
  }
  return Number.isFinite(terminal?.duration_ms) && terminal.duration_ms >= 0
    ? terminal.duration_ms : undefined;
}

const WORKER_COMMANDS = new Set(Object.values(EXECUTOR_COMMANDS));
const SHELL_NAMES = new Set(['bash', 'sh', 'zsh']);
const SHELL_COMMANDS = new Set([...SHELL_NAMES].flatMap(name => [name, `/bin/${name}`, `/usr/bin/${name}`]));
function isRespawnedWorkerShell(terminal) {
  const foreground = terminal?.foreground;
  return terminal?.state === 'live' && terminal.keep === true &&
    WORKER_COMMANDS.has(terminal.labels?.['darkfactory.executor']) &&
    Array.isArray(terminal.argv) && terminal.argv.length === 1 && SHELL_COMMANDS.has(terminal.argv[0]) &&
    foreground !== null && typeof foreground === 'object' && !Array.isArray(foreground) &&
    typeof foreground.name === 'string' && SHELL_NAMES.has(foreground.name) &&
    Array.isArray(foreground.argv) && foreground.argv.length === 1 && SHELL_COMMANDS.has(foreground.argv[0]);
}

function argvBeforePrompt(argv) {
  if (!Array.isArray(argv)) return null;
  const end = argv.indexOf('--');
  return end === -1 ? argv : argv.slice(0, end);
}

function executableName(value) {
  return typeof value === 'string' ? value.split('/').pop() : '';
}

export function hcCleanPrefix() {
  return ['/usr/bin/env', ...[...CONTROLLER_SENSITIVE_ENV].flatMap(key => ['-u', key])];
}
function hcGuardPrefix(worktree, maxCompactions, gitAuthor) {
  return [...hcCleanPrefix(),
    ...Object.entries(workerGuardEnv(worktree, maxCompactions, gitAuthor)).map(([key, value]) => `${key}=${value}`)];
}

// The only trusted session source is argv of the bound executable itself,
// before the prompt separator. Terminal text, worker files and "latest"
// provider state are never identity evidence.
function sessionFromArgv(argv, command, maxCompactions, gitAuthor) {
  let args = argvBeforePrompt(argv);
  if (args?.[0] === '/usr/bin/env') {
    // Accept only our exact run prefix, never search arbitrary wrapper argv for an executor.
    const key = 'DF_GUARD_WORKTREE=';
    const tree = args.find(arg => typeof arg === 'string' && arg.startsWith(key))?.slice(key.length);
    if (!tree || !isAbsolute(tree)) return null;
    const prefix = hcGuardPrefix(tree, maxCompactions, gitAuthor);
    if (!prefix.every((arg, i) => args[i] === arg) || args[prefix.length] !== command) return null;
    args = args.slice(prefix.length);
  }
  if (!args?.length || executableName(args[0]) !== command) return null;
  let session = null;
  for (let index = 1; index < args.length; index += 1) {
    if (['--resume', '-r', '--conversation'].includes(args[index])) {
      const value = index + 1 < args.length ? args[index + 1] : null;
      if (session !== null || typeof value !== 'string' ||
          !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)) return null;
      session = value;
      index += 1;
      continue;
    }
  }
  return session;
}

function boundHcTerminal(terminal, input) {
  const labels = terminal?.labels;
  if (input?.taskId === undefined || input?.attemptId === undefined ||
      labels === null || typeof labels !== 'object') return false;
  return labels['darkfactory.task'] === String(input.taskId) &&
    labels['darkfactory.attempt'] === String(input.attemptId) &&
    WORKER_COMMANDS.has(labels['darkfactory.executor']) &&
    (input.expectedCommand === undefined || input.expectedCommand === labels['darkfactory.executor']);
}

function trustedSessionId(terminal, input, maxCompactions, gitAuthor) {
  if (!boundHcTerminal(terminal, input)) return undefined;
  const command = terminal.labels['darkfactory.executor'];
  // pi resumes through --continue in this adapter; an argv token is not a
  // durable named-session capability and must lead to clean reclaim instead.
  if (command === 'pi') return undefined;
  return sessionFromArgv(terminal?.foreground?.argv, command, maxCompactions, gitAuthor) ??
    sessionFromArgv(terminal?.argv, command, maxCompactions, gitAuthor) ?? undefined;
}

function providerFailureEvidence(terminal, tail) {
  const status = terminal?.status;
  const statusObject = status !== null && typeof status === 'object' ? status : {};
  const typed = [terminal?.code, terminal?.reason, statusObject.code, statusObject.reason]
    .find(value => ['provider_auth_or_billing', 'provider_quota_exhausted', 'provider_transient',
      'quota_exhausted', 'rate_limited', 'upstream_empty_response'].includes(value));
  const typedReason = typed === 'quota_exhausted' || typed === 'rate_limited' || typed === 'provider_quota_exhausted'
    ? 'provider_quota_exhausted'
    : typed === 'provider_auth_or_billing'
      ? 'provider_auth_or_billing'
      : typed === 'provider_transient' || typed === 'upstream_empty_response'
        ? 'provider_transient'
        : null;
  const messages = [terminal?.provider_error, terminal?.error?.message,
    typeof status === 'string' ? status : statusObject.message ?? statusObject.msg]
    .filter(value => typeof value === 'string' && value !== '');
  let evidenceText = messages.join('\n');
  if (evidenceText === '' && typeof tail === 'string') {
    // Terminal-only provider failure fallback: a whole final diagnostic line,
    // never prose or a prompt merely quoting that diagnostic.
    const lines = tail.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (['Model returned no response', 'HTTP 429'].includes(lines.at(-1))) evidenceText = lines.at(-1);
  }
  const http = terminal?.http_status ?? terminal?.status_code ?? statusObject.status ?? statusObject.http_status;
  const retryAfterMs = terminal?.retryAfterMs ?? statusObject.retryAfterMs;
  const resetAtMs = terminal?.resetAtMs ?? terminal?.reset_at_ms ?? statusObject.resetAtMs ?? statusObject.reset_at_ms ??
    terminal?.until ?? terminal?.reset_at ?? statusObject.until ?? statusObject.reset_at;
  const classification = agyStream.classifyProviderFailure({
    stderr: evidenceText,
    ...(http === undefined ? {} : { http_status: http }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(resetAtMs === undefined ? {} : { resetAtMs }),
  }, { defaultProvider: typedReason !== null });
  const reason = typedReason ?? classification?.reason;
  if (!reason) return {};
  return {
    reason,
    ...(classification?.status === undefined ? {} : { status: classification.status }),
    ...(classification?.retryAfterMs === undefined ? {} : { retryAfterMs: classification.retryAfterMs }),
    ...(classification?.resetAtMs === undefined ? {} : { resetAtMs: classification.resetAtMs }),
  };
}

function hcAttestedFinished(terminal) {
  return terminal?.state === 'finished' ||
    Number.isSafeInteger(terminal?.finished_ms) && terminal.finished_ms >= 0 ||
    terminalExitCode(terminal) !== undefined ||
    terminal?.reason === 'killed';
}

function hcState(terminal) {
  if (hcAttestedFinished(terminal)) {
    return 'exited';
  }
  const reported = typeof terminal?.status === 'string' ? terminal.status : terminal?.status?.state;
  if (['working', 'idle', 'done', 'blocked'].includes(reported)) return reported;
  if (reported === 'error') return 'blocked';
  return terminal?.state === 'live' ? 'working' : 'exited';
}

function validateSpawnInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) fail('worker_spawn_invalid');
  if (input.launchId !== undefined && !isFreshLaunchId(input.launchId)) fail('worker_launch_id_invalid');
  return Object.freeze({
    ...(input.launchId === undefined ? {} : { launchId: input.launchId }),
    taskId: token(input.taskId, 'task_id_invalid'),
    attemptId: token(input.attemptId, 'attempt_id_invalid'),
    worktree: absolutePath(input.worktree, 'worktree_invalid'),
    promptFile: absolutePath(input.promptFile, 'prompt_file_invalid'),
    executor: input.executor,
    ...(input.spaceLabel === undefined ? {} : { spaceLabel: text(input.spaceLabel, 'space_label_invalid') }),
    ...(input.tabLabel === undefined ? {} : { tabLabel: text(input.tabLabel, 'tab_label_invalid') }),
    ...(input.runtimeId === undefined ? {} : { runtimeId: token(input.runtimeId, 'runtime_id_invalid') }),
    ...(input.permissionMode === undefined ? {} : { permissionMode: validatePermissionMode(input.permissionMode) }),
  });
}

function validateResumeInput(input) {
  const base = validateSpawnInput(input);
  return Object.freeze({ ...base,
    ...(input.sessionId === undefined ? {} : { sessionId: token(input.sessionId, 'session_id_invalid') }) });
}

function validateRuntimeId(runtimeId) {
  return text(runtimeId, 'runtime_id_invalid');
}

export const isQuotaReason = reason => ['quota_exhausted', 'rate_limited', 'provider_quota_exhausted'].includes(reason);
const quotaKey = /^[a-z0-9][a-z0-9._:-]*\/[a-z0-9][a-z0-9._:/-]{0,191}$/i;
const quotaMaxBytes = 64 * 1024;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Operator-owned flat map: { "provider/model": { cooldownUntilMs, reason } }.
async function assertQuotaPath(path) {
  if (!isAbsolute(path) || resolve(path) !== path || await realpath(dirname(path)) !== dirname(path)) fail('quota_state_path_invalid');
  const parent = await stat(dirname(path));
  if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o022)) fail('quota_state_directory_untrusted');
}

async function readQuotaState(path) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o022) || stat.size > quotaMaxBytes) fail('quota_state_invalid');
    const bytes = Buffer.alloc(quotaMaxBytes + 1);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead > quotaMaxBytes || bytesRead !== stat.size) fail('quota_state_invalid');
    const data = JSON.parse(bytes.toString('utf8', 0, bytesRead));
    if (!object(data) || !Object.entries(data).every(([key, row]) => quotaKey.test(key) && object(row) &&
        Object.keys(row).length === 2 && isQuotaReason(row.reason) && Number.isSafeInteger(row.cooldownUntilMs) && row.cooldownUntilMs >= 0)) fail('quota_state_invalid');
    return data;
  } finally { await file.close(); }
}

// Serialize the read/merge/rename across slots. Brief contention can drain;
// never steal an orphaned lock on the assumption its owner has stopped.
export async function recordQuotaCooldown(path, spec, { now, cooldownUntilMs, reason }) {
  const key = `${spec.provider}/${spec.model}`;
  if (!quotaKey.test(key) || !isQuotaReason(reason) || !Number.isSafeInteger(now) || now < 0 ||
      !Number.isSafeInteger(cooldownUntilMs) || cooldownUntilMs <= now || cooldownUntilMs - now > MAX_COOLDOWN_MS) fail('quota_cooldown_invalid');
  await assertQuotaPath(path);
  const lock = `${path}.lock`;
  let handle;
  for (let retry = 0; !handle; retry++) {
    try { handle = await open(lock, 'wx', 0o600); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (retry === 10) fail('quota_state_locked');
      await delay(20);
    }
  }
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    const data = await readQuotaState(path);
    for (const [k, row] of Object.entries(data)) if (row.cooldownUntilMs <= now) delete data[k];
    if (!(data[key]?.cooldownUntilMs >= cooldownUntilMs)) data[key] = { cooldownUntilMs, reason };
    const json = JSON.stringify(data);
    if (Buffer.byteLength(json) > quotaMaxBytes) fail('quota_state_full');
    await writeFile(tmp, json, { mode: 0o600, flag: 'wx' });
    await rename(tmp, path);
  } finally {
    await unlink(tmp).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await handle.close();
    await unlink(lock);
  }
}

const piHook = fileURLToPath(new URL('./l0-pi-guard.mjs', import.meta.url));
function guardedArgs(built, headless = false, flags = []) {
  if (headless && built.command === 'agy') {
    const i = built.argv.indexOf('--');
    return [...built.argv.slice(0, i), '--output-format', 'stream-json', ...built.argv.slice(i)];
  }
  if (built.command === 'pi') return ['--extension', piHook, ...flags, ...built.argv];
  // The shared Devin daemon does not inherit this launch's guard environment.
  if (built.command === 'devin') return ['--process-model', 'in-process', ...flags, ...built.argv];
  return built.argv;
}
const breakerReason = code => Object.keys(detector.breakerExits).find(key => detector.breakerExits[key] === code);

export const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
export const MIN_PROBE_TIMEOUT_MS = 5_000;
export const MAX_PROBE_TIMEOUT_MS = 30_000;

// Resolve bounded CLI probe timeout for cold Spot disk startups.
export function resolveProbeTimeoutMs(env = process.env, explicitTimeoutMs) {
  const raw = explicitTimeoutMs !== undefined ? explicitTimeoutMs : env?.DF_WORKER_PROBE_TIMEOUT_MS;
  let value;
  if (typeof raw === 'number') {
    value = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return DEFAULT_PROBE_TIMEOUT_MS;
    value = Number(trimmed);
  } else {
    return DEFAULT_PROBE_TIMEOUT_MS;
  }
  if (!Number.isSafeInteger(value) || value < MIN_PROBE_TIMEOUT_MS || value > MAX_PROBE_TIMEOUT_MS) {
    return DEFAULT_PROBE_TIMEOUT_MS;
  }
  return value;
}

export function createWorkerRuntime({ kind, exec = execFileAsync, env = process.env, maxCompactions = 5, quotaStatePath = env.DF_QUOTA_STATE_PATH,
  spawn: spawnProcess = nodeSpawn, readFile = readFileDefault, project, docsPath, gitAuthor, probeTimeoutMs,
  extractSessionUsage, homeDir, usageRoot,
  statusView = kind === 'hc' && exec === execFileAsync && env.DF_HERDR_STATUS === '1' ? startStatusView : null } = {}) {
  if (!['hc', 'subproc'].includes(kind)) fail('worker_runtime_kind_invalid');
  if (typeof exec !== 'function') fail('worker_runtime_exec_invalid');
  if (typeof spawnProcess !== 'function') fail('worker_runtime_spawn_invalid');

  detector.createWorkerBreaker(maxCompactions); // Validate policy before the first external effect.
  const resolvedGitAuthor = resolveGitIdentity({ gitAuthor, env }) ?? undefined;
  const resolvedProbeTimeoutMs = resolveProbeTimeoutMs(env, probeTimeoutMs);
  const sessions = new Map();
  const meterPort = createHcUsageMeter({ usageRoot, extractSessionUsage, homeDir });
  // View identities and PTY addresses never enter the worker transport. A
  // failed view is replaceable only after a fresh, owner-bound observation.
  const views = new Map();
  function display(id, event, { input, terminalId, end = false } = {}) {
    if (!statusView) return;
    try {
      let current = views.get(id);
      if (current && terminalId && current.address !== terminalId) {
        views.delete(id);
        current.view.end({ state: 'error', phase: 'lost' });
        current = undefined;
      }
      if (end) {
        views.delete(id);
        current?.view.end(event);
      } else if (current) {
        current.view.update(event);
      } else if (input?.spaceLabel && terminalId) {
        const view = statusView({ space: input.spaceLabel, identity: { role: 'worker', taskId: input.taskId },
          initial: event });
        views.set(id, { view, address: terminalId, started: Date.now() });
      }
    } catch { /* PTY projection cannot change execution. */ }
  }
  function reportOwned(id, input, terminal, state) {
    if (!statusView) return;
    const current = views.get(id);
    const event = workerDisplayState(state, terminal);
    if (state === 'exited') return display(id, event, { end: true });
    if (current?.address === terminal.address &&
        (!current.view.disconnected || Date.now() - current.started < 30_000)) return display(id, event);
    if (!input.worktree || !terminal.address) return;
    // A restarted controller owns no views. Resolve the folder again before
    // representing a surviving invocation. Never infer an owner from a label.
    const spaceLabel = terminal.labels?.['darkfactory.space'] ?? terminal.labels?.['herdr.space'];
    if (!spaceLabel || current?.pending) return;
    const pending = { address: terminal.address, pending: true, view: { update() {}, end() {} } };
    if (current) display(id, { state: 'error', phase: 'lost' }, { end: true });
    views.set(id, pending);
    bindSpace({ ...input, spaceLabel }).then(bound => {
      if (views.get(id) !== pending) return;
      views.delete(id);
      if (bound.spaceLabel === spaceLabel) display(id, event, { input: bound, terminalId: terminal.address });
    }).catch(() => { if (views.get(id) === pending) views.delete(id); });
  }

  const invoke = async (command, argv, options = {}) =>
    exec(command, argv, { env, timeout: 10_000, ...options });
  const hc = async (argv, options) => parseJson(await invoke('hc', argv, options), 'hc_output_invalid');

  async function probeOne(command) {
    try {
      await invoke(command, ['--version'], { timeout: resolvedProbeTimeoutMs });
      return null;
    } catch (error) {
      return probeFailure(command, error);
    }
  }

  async function probeAvailability(spec, { quotaStatePath: path = quotaStatePath, now = Date.now } = {}) {
    let executor;
    try {
      executor = normalizeExecutor(spec);
    } catch (error) {
      return confirmedProbeRefusal(error.message);
    }
    if (path !== undefined && path !== null) {
      try {
        const at = typeof now === 'function' ? now() : now;
        if (!Number.isSafeInteger(at) || at < 0) fail('quota_clock_invalid');
        await assertQuotaPath(path);
        const entry = (await readQuotaState(path))[`${executor.provider}/${executor.model}`];
        if (entry?.cooldownUntilMs > at) return confirmedProbeRefusal(entry.reason);
      } catch { return { status: 'unknown_outcome', reason: 'quota_state_invalid' }; }
    }
    if (kind === 'hc') {
      const transport = await probeOne('hc');
      if (transport) return transport;
    }
    return await probeOne(executor.command) ?? { status: 'available' };
  }

  async function promptFromFile(promptFile) {
    const data = await readFile(promptFile);
    return Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
  }

  async function runHc(input, built, { resumed = false } = {}) {
    const runtimeId = input.runtimeId ?? (resumed
      ? freshRuntimeId('hc') : deterministicRuntimeId('hc', input.taskId, input.attemptId));
    if (!/^[a-z0-9_-]{1,32}$/.test(runtimeId)) fail('runtime_id_invalid');
    // A continuation must retain Pi's original session selection.
    const meter = resumed && built.command === 'pi' ? null : meterPort.plan(runtimeId, built.command, randomUUID());
    // A post-launch PTY send (Zcode) cannot be attested by a launch label.
    const tagged = !resumed && built.initialInput === undefined && isFreshLaunchId(input.launchId);
    const labels = [
      ...(tagged ? [['darkfactory.fresh', input.launchId]] : []),
      ...(meter ? [['darkfactory.usage', meter.id]] : []),
      ['darkfactory.task', input.taskId],
      ['darkfactory.attempt', input.attemptId],
      ['darkfactory.executor', built.command],
      ...(resumed ? [['darkfactory.resumed', 'true']] : []),
      ['darkfactory.role', 'worker'],
      ...(input.spaceLabel === undefined ? [] : [['darkfactory.space', input.spaceLabel]]),
      // The executor is private when a status view owns the public tab.
      ...(statusView || input.spaceLabel === undefined ? [] : [['herdr.space', input.spaceLabel]]),
      ...(statusView || input.tabLabel === undefined ? [] : [['herdr.tab', input.tabLabel]]),
    ];
    const argv = ['run', '--bg', '--no-parent', '--no-notify', '--json', '--cwd', input.worktree,
      '--name', runtimeId];
    for (const [key, value] of labels) argv.push('--label', `${key}=${value}`);
    // hc starts the PTY in its server, not in this client. Scrub on the far side.
    const prefix = hcGuardPrefix(input.worktree, maxCompactions, resolvedGitAuthor);
    argv.push('--', ...prefix, built.command, ...guardedArgs(built, false, meter?.args));
    if (built.command === 'agy' && exec === execFileAsync) {
      await ensureAgyTrustedWorkspace(input.worktree, { homeDir: env?.HOME });
    }
    const launched = await hc(argv, { timeout: 30_000, env: scrubbedWorkerChildEnv(env, resolvedGitAuthor) });
    const terminalId = launched?.address;
    if (typeof terminalId !== 'string' || !terminalId) fail('hc_spawn_unattested');
    await meterPort.opened(runtimeId, meter);
    if (built.initialInput !== undefined) {
      // The TUI launch is a separate effect from sending its first prompt.
      // Never kill an unverified address or a process after an ambiguous send.
      const info = await hc(['get', '--json', '--', terminalId]);
      if (info?.state !== 'live' || info.address !== terminalId || hcState(info) === 'exited' ||
          !boundHcTerminal(info, { ...input, expectedCommand: built.command }) ||
          !(info.argv?.[0] === built.command || (prefix.every((arg, i) => info.argv?.[i] === arg) &&
            info.argv?.[prefix.length] === built.command))) fail('hc_prompt_target_mismatch');
      const initialSent = await feedbackHc(terminalId, built.initialInput, info);
      if (!initialSent.delivered) fail('hc_prompt_start_unconfirmed');
      // This post-send label lets recovery distinguish an acknowledged turn
      // from a bare TUI. A lost label response is reconciled by reading it.
      await hc(['label', '--json', '--', terminalId, 'darkfactory.input=started',
        ...(input.launchId ? ['darkfactory.fresh=' + input.launchId] : [])]);
    }
    display(runtimeId, { state: 'working', phase: resumed ? 'resumed' : 'running' }, { input, terminalId });
    return Object.freeze({ runtimeId, transport: 'hc', terminalId,
      ...(Number.isSafeInteger(launched.pid) ? { pid: launched.pid } : {}) });
  }

  async function bindSpace(input) {
    // Preserve the raw argv adapter for callers supplying BOTH their own I/O
    // ports (no host project). Replacing only the command runner, e.g. for
    // tracing, must not turn off host space validation.
    const encoded = env.DF_HERDR_PROJECT;
    if (encoded === undefined && project === undefined && docsPath === undefined &&
        exec !== execFileAsync && readFile !== readFileDefault && input.spaceLabel !== undefined) return input;
    let owner = project;
    if (encoded !== undefined && owner === undefined) {
      try { owner = JSON.parse(encoded); } catch { fail('herdr_space_mismatch'); }
      if (!owner || typeof owner !== 'object') fail('herdr_space_mismatch');
    }
    return { ...input, spaceLabel: await workerSpace(input, { project: owner, docsPath }) };
  }

  async function spawnHc(input, prompt) {
    const built = buildExecutorCommand(input.executor, { prompt, promptFile: input.promptFile,
      permissionMode: input.permissionMode, interactive: true });
    return runHc(await bindSpace(input), built);
  }

  function pruneTerminalSessions(protectRuntimeId) {
    const terminal = [...sessions.entries()].filter(([, session]) => session.state !== 'working');
    let excess = terminal.length - MAX_TERMINAL_SUBPROC_SESSIONS;
    for (const [runtimeId] of terminal) {
      if (excess <= 0) break;
      if (runtimeId === protectRuntimeId) continue;
      sessions.delete(runtimeId);
      excess -= 1;
    }
  }

  function watchChild(session, child) {
    session.child = child;
    session.state = 'working';
    session.exitCode = undefined;
    session.signal = undefined;
    session.breakerReason = undefined;
    session.durationMs = undefined;
    session.usage = undefined;
    session.stdoutText = '';
    session.stderrText = '';
    session.turnStartedAt = Date.now();
    const checkStep = normalizeExecutor(session.executor).command === 'agy' ? agyStream.createAgyStepBreaker(maxCompactions) : null;
    const decoder = new StringDecoder('utf8');
    let pending = '';
    child.stdout?.on?.('data', chunk => {
      appendTail(session, chunk);
      appendWorkerOutput(session, 'stdoutText', chunk);
      if (!checkStep || session.breakerReason) return;
      try {
        pending += typeof chunk === 'string' ? chunk : decoder.write(chunk);
        let end;
        while ((end = pending.indexOf('\n')) !== -1) {
          const line = pending.slice(0, end);
          pending = pending.slice(end + 1);
          if (line.length > 2 * 1024 * 1024) throw new Error();
          const event = JSON.parse(line);
          const reason = event.event === 'step_update' && checkStep(event.step_update);
          if (reason) { session.breakerReason = reason; break; }
        }
        if (pending.length > 2 * 1024 * 1024) throw new Error();
      } catch { session.breakerReason = 'worker_event_stream_invalid'; }
      if (session.breakerReason) child.kill('SIGKILL');
    });
    child.stderr?.on?.('data', chunk => {
      appendTail(session, chunk);
      appendWorkerOutput(session, 'stderrText', chunk);
    });
    const finishTurn = () => {
      if (session.activeTurn !== true) return;
      session.activeTurn = false;
      session.turn += 1;
      const endedAt = Date.now();
      if (Number.isFinite(session.turnStartedAt) && Number.isFinite(endedAt) && endedAt >= session.turnStartedAt) {
        session.durationMs = endedAt - session.turnStartedAt;
      }
      try {
        session.usage = parseSessionUsage(session);
      } catch {
        session.usage = { unavailable: true, reason: 'usage_unavailable' };
      }
    };
    session.activeTurn = true;
    child.on?.('error', () => {
      if (session.state === 'working') {
        finishTurn();
        session.state = 'exited';
        pruneTerminalSessions(session.runtimeId);
      }
    });
    child.on?.('exit', (code, signal) => {
      finishTurn();
      session.state = code === 0 && !session.breakerReason ? 'done' : 'exited';
      session.exitCode = Number.isSafeInteger(code) ? code : undefined;
      session.signal = signal ?? undefined;
      pruneTerminalSessions(session.runtimeId);
    });
  }

  function launchSubproc(session, built) {
    const child = spawnProcess(built.command, guardedArgs(built, true), {
      cwd: session.worktree,
      env: { ...scrubbedWorkerChildEnv(env, resolvedGitAuthor), ...workerGuardEnv(session.worktree, maxCompactions, resolvedGitAuthor) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    watchChild(session, child);
    return child;
  }

  function startSubprocSession(input, built, runtimeId, { replaceTerminal = false } = {}) {
    const existing = sessions.get(runtimeId);
    if (existing && !(replaceTerminal && existing.state !== 'working')) fail('worker_runtime_exists');
    if (existing) sessions.delete(runtimeId);
    pruneTerminalSessions(runtimeId);
    const session = { ...input, runtimeId, turn: 0, tail: '', state: 'working', child: null };
    sessions.set(runtimeId, session);
    try {
      const child = launchSubproc(session, built);
      return Object.freeze({ runtimeId, transport: 'subproc',
        ...(Number.isSafeInteger(child.pid) ? { pid: child.pid } : {}) });
    } catch (error) {
      sessions.delete(runtimeId);
      throw error;
    }
  }

  async function spawnSubproc(input, prompt) {
    const built = buildExecutorCommand(input.executor, { prompt, promptFile: input.promptFile,
      permissionMode: input.permissionMode, interactive: false });
    if (built.command === 'agy' && spawnProcess === nodeSpawn) {
      await ensureAgyTrustedWorkspace(input.worktree, { homeDir: env?.HOME });
    }
    const runtimeId = input.runtimeId ?? deterministicRuntimeId('subproc', input.taskId, input.attemptId);
    return startSubprocSession(input, built, runtimeId);
  }

  async function spawnWorker(rawInput) {
    const input = validateSpawnInput(rawInput);
    const prompt = text(await promptFromFile(input.promptFile), 'worker_prompt_invalid');
    return kind === 'hc' ? spawnHc(input, prompt) : spawnSubproc(input, prompt);
  }

  function hcProbeNotFound(error, runtimeId) {
    if (error?.killed || error?.signal || typeof error?.code === 'string') return false;
    // An exec timeout or a message like "no terminal response from daemon"
    // isn't proof that the addressed PTY is gone. Match hc's diagnostic, not
    // the echoed command line in execFile's error message.
    return [error?.stderr, error?.stdout, error?.message].some(detail => {
      const line = String(detail ?? '').trim().replace(/^(?:hc(?: get)?|error):\s*/i, '');
      if (line === 'not_found' || line === 'no terminal' || line === `no terminal ${runtimeId}` ||
          line === `no terminal ${JSON.stringify(runtimeId)}`) return true;
      try {
        const body = JSON.parse(line);
        return body?.error?.kind === 'not_found' || body?.error === 'not_found' || body === 'not_found';
      } catch {
        return false;
      }
    });
  }

  // Both recovery and fresh rework must retire the exact inspected PTY.
  // HC rm itself refuses a running terminal. Only fresh rework may displace
  // a live, bound worker. A finished PTY needs no signal.
  async function retireHc(runtimeId, owner, fresh = false, stoppedOnly = false) {
    let terminal;
    try {
      terminal = await hc(['get', '--json', '--', runtimeId]);
    } catch (error) {
      if ((!fresh || stoppedOnly) && hcProbeNotFound(error, runtimeId)) return;
      throw error;
    }
    if ((!fresh || stoppedOnly) && terminal?.error?.kind === 'not_found') return;
    if (!boundHcTerminal(terminal, owner) || typeof terminal.address !== 'string' || !terminal.address.trim()) {
      fail(fresh ? 'fresh_rework_identity_invalid' : 'worker_runtime_exists');
    }
    if (!hcAttestedFinished(terminal)) {
      if ((!fresh || stoppedOnly) && !isRespawnedWorkerShell(terminal)) fail('worker_runtime_exists');
      await stopHc(terminal.address);
    }
    await hc(['rm', '--json', '--', terminal.address], { timeout: 15_000 });
    display(runtimeId, { state: 'done', phase: 'stopped' }, { end: true });
    await meterPort.clear(runtimeId);
  }

  async function resumeWorker(rawInput) {
    const input = validateResumeInput(rawInput);
    const prompt = text(await promptFromFile(input.promptFile), 'worker_prompt_invalid');
    const built = buildResumeCommand(input.executor, { sessionId: input.sessionId, prompt,
      promptFile: input.promptFile, permissionMode: input.permissionMode,
      interactive: kind === 'hc' });
    if (kind === 'hc') {
      const bound = await bindSpace(input);
      if (input.runtimeId === undefined) return runHc(bound, built, { resumed: true });
      await retireHc(input.runtimeId, { ...input, expectedCommand: built.command });
      // Cleanup involves several hc round trips. Don't reuse an ID that lost
      // its folder/name binding while waiting for the old terminal to retire.
      return runHc(await bindSpace(bound), built, { resumed: true });
    }
    if (built.command === 'agy' && spawnProcess === nodeSpawn) {
      await ensureAgyTrustedWorkspace(input.worktree, { homeDir: env?.HOME });
    }
    const runtimeId = input.runtimeId ?? freshRuntimeId('subproc');
    return startSubprocSession(input, built, runtimeId, { replaceTerminal: true });
  }

  async function feedbackHc(runtimeId, message, inspected) {
    // A send may wait 60s for a person's draft. When the program reports
    // status, guard against changing from idle to working between get/send.
    const guard = inspected?.status == null ? [] : ['--if', 'idle'];
    const sent = await hc(['send', '--json', ...guard, '--', runtimeId, message], { timeout: 75_000 });
    // started=false means working wasn't observed. Text can still be in
    // the PTY. Neither that nor a null/absent field authorizes a replay.
    const delivered = sent?.started === true;
    return Object.freeze({ delivered,
      ...(delivered ? {} : { reason: 'hc_send_start_unconfirmed' }),
      ...(sent?.turn === undefined ? {} : { turn: sent.turn }),
      ...(sent?.started === undefined ? {} : { started: sent.started }),
      ...(sent?.status === undefined ? {} : { status: sent.status }) });
  }

  async function feedbackSubproc(runtimeId, message) {
    const session = sessions.get(runtimeId);
    if (!session) fail('worker_runtime_unknown');
    if (session.state === 'working') fail('worker_busy');
    const followUp = buildFollowUpMessage({ taskId: session.taskId, attemptId: session.attemptId, message });
    const built = buildExecutorCommand(session.executor, { prompt: followUp,
      permissionMode: session.permissionMode, interactive: false, followUp: true });
    const child = launchSubproc(session, built);
    return Object.freeze({ delivered: true, turn: session.turn,
      ...(Number.isSafeInteger(child.pid) ? { pid: child.pid } : {}) });
  }

  async function feedback({ runtimeId, message, ...owner } = {}) {
    const id = validateRuntimeId(runtimeId);
    const body = text(message, 'feedback_message_invalid');
    if (kind !== 'hc') return feedbackSubproc(id, body);
    if (owner.taskId === undefined && owner.attemptId === undefined) return feedbackHc(id, body);
    if (id !== deterministicRuntimeId('hc', owner.taskId, owner.attemptId)) fail('hc_feedback_target_mismatch');
    let terminal;
    try { terminal = await hc(['get', '--json', '--', id]); }
    catch (error) {
      if (!hcProbeNotFound(error, id)) throw error;
      return { delivered: false, unsent: true, workerStoppedEvidence: true };
    }
    if (!boundHcTerminal(terminal, owner)) fail('hc_feedback_target_mismatch');
    if (hcAttestedFinished(terminal) || isRespawnedWorkerShell(terminal)) return { delivered: false, unsent: true, workerStoppedEvidence: true };
    if (terminal.state !== 'live') fail('hc_feedback_target_mismatch');
    // Address the exact inspected terminal, never a reused human-readable name.
    const result = await feedbackHc(text(terminal.address, 'hc_feedback_target_mismatch'), body, terminal);
    if (result.delivered) display(id, { state: 'working', phase: 'feedback' });
    return result;
  }

  async function observeHc(runtimeId, input = {}) {
    let terminal;
    try {
      terminal = await hc(['get', '--json', '--', runtimeId]);
    } catch (error) {
      if (!hcProbeNotFound(error, runtimeId)) throw error;
      // hc is reachable, but the persisted worker no longer has a PTY. The
      // deterministic name is the exact hc identity; when the caller supplied
      // its owning task+attempt, explicit not_found is stopped proof. Without
      // that binding the missing field remains observational, not proof.
      const proved = input.taskId !== undefined && input.attemptId !== undefined &&
        runtimeId === deterministicRuntimeId('hc', input.taskId, input.attemptId);
      if (proved) display(runtimeId, { state: 'error', phase: 'lost' }, { end: true });
      return Object.freeze({ state: 'exited', exitCode: 137, missing: true,
        ...(input.taskId === undefined ? {} : { workerStoppedEvidence: proved }) });
    }
    if ((input.reconcile || input.expectedCommand !== undefined) &&
        !boundHcTerminal(terminal, input)) {
      display(runtimeId, { state: 'error', phase: 'lost' }, { end: true });
      return { workerBoundEvidence: false };
    }
    const state = hcState(terminal);
    if (state !== 'exited' && isRespawnedWorkerShell(terminal) &&
        (input.taskId === undefined || boundHcTerminal(terminal, input))) {
      // The worker is already gone even if the replacement shell races cleanup.
      if (!input.reconcile && boundHcTerminal(terminal, input) &&
          runtimeId === deterministicRuntimeId('hc', input.taskId, input.attemptId) &&
          typeof terminal.address === 'string' && terminal.address) {
        try { await stopHc(terminal.address); } catch { /* best effort */ }
      }
      display(runtimeId, { state: 'error', phase: 'lost' }, { end: true });
      return Object.freeze({ state: 'exited', exitCode: 137, missing: true, respawnedShell: true,
        ...(input.taskId === undefined ? {} : {
          workerStoppedEvidence: boundHcTerminal(terminal, input) &&
            runtimeId === deterministicRuntimeId('hc', input.taskId, input.attemptId) }) });
    }
    let read = null;
    try {
      const target = (input.reconcile || input.expectedCommand !== undefined) ? terminal.address : runtimeId;
      if (typeof target === 'string' && target) read = await hc(['read', '--json', '--lines', '40', '--', target]);
    } catch {
      read = null;
    }
    const exitCode = terminalExitCode(terminal);
    const tail = typeof read?.text === 'string' ? read.text.slice(-TAIL_LIMIT) : undefined;
    const bound = boundHcTerminal(terminal, input);
    const stopped = bound && (hcAttestedFinished(terminal) || isRespawnedWorkerShell(terminal));
    const sessionId = trustedSessionId(terminal, input, maxCompactions, resolvedGitAuthor);
    const durationMs = terminalDurationMs(terminal);
    const executor = terminal?.labels?.['darkfactory.executor'];
    const owned = bound && runtimeId === deterministicRuntimeId('hc', input.taskId, input.attemptId);
    if (owned) reportOwned(runtimeId, input, terminal, state);
    const sample = input.reconcile ? {} : await meterPort.observe({ owned, runtimeId, state, sessionId, input, terminal, executor, tail,
      args: argvBeforePrompt(terminal?.argv) });
    return Object.freeze({ state,
      ...(input.taskId === undefined ? {} : {
        workerBoundEvidence: owned }),
      ...(owned && input.reconcile && executor === 'zcode'
        ? { promptStarted: terminal.labels['darkfactory.input'] === 'started' } : {}),
      ...(owned && input.reconcile && (executor !== 'zcode' || terminal.labels['darkfactory.input'] === 'started') &&
          isFreshLaunchId(terminal.labels['darkfactory.fresh'])
        ? { launchId: terminal.labels['darkfactory.fresh'] } : {}),
      ...(Number.isSafeInteger(terminal?.turn) ? { turn: terminal.turn } : {}),
      ...(exitCode === undefined ? {} : { exitCode }),
      ...(durationMs === undefined ? {} : { durationMs }),
      ...sample,
      ...(tail === undefined || tail === '' ? {} : { tail }),
      ...(input.taskId === undefined ? {} : { workerStoppedEvidence: stopped }),
      ...(sessionId === undefined ? {} : { sessionId }),
      // Provider/session evidence belongs to the exact bound terminal only.
      // A tail line can corroborate an already-exited terminal, but must never
      // be the evidence that authorizes stopping a still-live blocked/idle agent.
      ...(bound ? providerFailureEvidence(terminal, state === 'exited' ? tail : undefined) : {}),
      ...(bound && state === 'exited' && terminal.labels['darkfactory.executor'] === 'pi' && breakerReason(exitCode)
        ? { reason: breakerReason(exitCode) } : {}) });
  }

  async function observe({ runtimeId, ...input } = {}) {
    const id = validateRuntimeId(runtimeId);
    if (kind === 'hc') return observeHc(id, input);
    const session = sessions.get(id);
    if (!session) return Object.freeze({ state: 'exited' });
    if (session.state !== 'working') pruneTerminalSessions(id);
    return Object.freeze({ state: session.state,
      ...(session.turn > 0 ? { turn: session.turn } : {}),
      ...(session.exitCode === undefined ? {} : { exitCode: session.exitCode }),
      ...(session.durationMs === undefined ? {} : { durationMs: session.durationMs }),
      ...(session.usage === undefined || session.usage?.unavailable === true && session.stdoutText === '' && session.stderrText === ''
        ? {} : { usage: session.usage }),
      ...(session.breakerReason ? { reason: session.breakerReason } : {}),
      ...(normalizeExecutor(session.executor).command === 'pi' && breakerReason(session.exitCode) ? { reason: breakerReason(session.exitCode) } : {}),
      ...(session.tail === '' ? {} : { tail: session.tail.slice(-TAIL_LIMIT) }) });
  }

  async function stopHc(runtimeId) {
    const terminal = await hc(['kill', '--json', '--', runtimeId], { timeout: 15_000 });
    const exitCode = terminalExitCode(terminal);
    return Object.freeze({ stopped: true, state: 'exited',
      ...(exitCode === undefined ? {} : { exitCode }) });
  }

  // Подтверждение фактического выхода subproc-писателя: stopped: true
  // выписывается только когда процесс реально завершился (событие exit уже
  // наблюдено для терминальной сессии или дождались его после сигнала).
  // Неизвестная сессия — stopped: false БЕЗ состояния exited: таблица
  // sessions живёт в памяти процесса, после рестарта контроллера писатель
  // может быть жив — «exited» был бы недоказанным утверждением.
  async function waitSubprocExit(session, graceMs) {
    const deadline = Date.now() + graceMs;
    while (session.state === 'working' && Date.now() < deadline) {
      await delay(10);
    }
    return session.state !== 'working';
  }

  function stoppedSubproc(session) {
    return Object.freeze({ stopped: true, state: session.state,
      ...(session.exitCode === undefined ? {} : { exitCode: session.exitCode }),
      ...(session.signal === undefined ? {} : { signal: session.signal }) });
  }

  async function stopSubproc(session) {
    if (session.state !== 'working') {
      pruneTerminalSessions(session.runtimeId);
      return stoppedSubproc(session);
    }
    session.child?.kill?.('SIGTERM');
    if (!await waitSubprocExit(session, SUBPROC_STOP_TERM_GRACE_MS)) {
      session.child?.kill?.('SIGKILL');
      await waitSubprocExit(session, SUBPROC_STOP_KILL_GRACE_MS);
    }
    if (session.state !== 'working') return stoppedSubproc(session);
    return Object.freeze({ stopped: false, state: session.state });
  }

  // A successful kill acknowledgement alone must never authorize resetting
  // the worktree. Address the inspected PTY, then check the name again. This
  // also reconciles a lost acknowledgement without sending another signal.
  async function stopOwnedHc(runtimeId, owner) {
    const unproved = { stopped: false, reason: 'hc_stop_unproved' };
    if (owner.taskId === undefined || owner.attemptId === undefined ||
        runtimeId !== deterministicRuntimeId('hc', owner.taskId, owner.attemptId)) return unproved;
    const current = async () => {
      try {
        const row = await hc(['get', '--json', '--', runtimeId]);
        if (!row || typeof row !== 'object') fail('hc_stop_probe_invalid');
        return row;
      }
      catch (error) {
        if (hcProbeNotFound(error, runtimeId)) return null;
        throw error;
      }
    };
    const first = await current();
    if (first !== null) {
      if (!boundHcTerminal(first, owner)) return unproved;
      if (!hcAttestedFinished(first)) {
        if (typeof first.address !== 'string' || !first.address.trim()) return unproved;
        try { await stopHc(first.address); } catch { /* proof below */ }
      }
    }
    const last = await current();
    if (last !== null && (!first || last.address !== first.address ||
        !boundHcTerminal(last, owner) || last.state === 'live' || !hcAttestedFinished(last))) return unproved;
    const exitCode = terminalExitCode(last ?? first ?? {});
    return { stopped: true, state: 'exited', ...(exitCode === undefined ? {} : { exitCode }) };
  }

  async function stop({ runtimeId, ...input } = {}) {
    const id = validateRuntimeId(runtimeId);
    if (kind === 'hc') {
      const result = await stopOwnedHc(id, input);
      if (result.stopped) {
        display(id, { state: 'done', phase: 'stopped' }, { end: true });
        await meterPort.clear(id);
      }
      return result;
    }
    const session = sessions.get(id);
    if (!session) return Object.freeze({ stopped: false });
    return stopSubproc(session);
  }

  // Independent read-only proof for stale lock recovery. It never stops or
  // removes a writer and exact true requires an hc terminal bound to the same
  // task+attempt that is either explicitly absent or actually finished.
  async function stoppedEvidence({ runtimeId, taskId, attemptId, allowMissing = false } = {}) {
    if (kind !== 'hc') return false;
    const id = validateRuntimeId(runtimeId);
    try {
      if (taskId !== undefined || attemptId !== undefined) {
        if (id !== deterministicRuntimeId('hc', taskId, attemptId)) return false;
      }
      const terminal = await hc(['get', '--json', '--', id]);
      if (!boundHcTerminal(terminal, { taskId, attemptId })) return false;
      return hcAttestedFinished(terminal) || isRespawnedWorkerShell(terminal);
    } catch (error) {
      return allowMissing === true && taskId !== undefined && attemptId !== undefined && hcProbeNotFound(error, id);
    }
  }

  async function retire({ runtimeId, taskId, attemptId, expectedCommand, stoppedOnly = false }) {
    if (runtimeId !== deterministicRuntimeId(kind, taskId, attemptId)) fail('fresh_rework_identity_invalid');
    if (kind === 'subproc') {
      const session = sessions.get(runtimeId);
      if (session?.taskId !== taskId || session.attemptId !== attemptId) fail('fresh_rework_identity_invalid');
      if (!(await stopSubproc(session)).stopped) fail('fresh_rework_stop_unconfirmed');
      sessions.delete(runtimeId);
    } else {
      await retireHc(runtimeId, { taskId, attemptId, expectedCommand }, true, stoppedOnly);
    }
  }
  return Object.freeze({ kind, probeAvailability, spawn: spawnWorker, retire, resume: resumeWorker,
    feedback, observe, stop, stoppedEvidence });
}
