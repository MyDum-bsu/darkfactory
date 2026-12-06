'use strict';

const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const { lstat, readFile, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { isDeepStrictEqual, promisify } = require('node:util');
const { checkSnapshotTool, isSnapshotTool, KNOWN_AGY_TOOLS, KNOWN_TOOL_KEYS } = require('./agy-tools.cjs');
const { createStreamLoopGuard, createWorkerBreaker } = require('./loop-detector.cjs');
const { classifyProviderFailure, copyProviderEvidence, PROVIDER_REASONS } = require('./provider-failure.cjs');
const APPROVED_AGY_CRITICS = Object.freeze(
  ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-argon',
    'claude-sonnet-5.5', 'claude-opus-5.5'].flatMap(model => ['medium', 'high'].map(reasoningLevel =>
      Object.freeze({ provider: model.startsWith('claude-') ? 'agy' : 'google', model, reasoningLevel }))));
const NEON_CRITIC = APPROVED_AGY_CRITICS[0];
function approvedCritic(spec) {
  return APPROVED_AGY_CRITICS.find(pin => pin.provider === spec?.provider &&
    pin.model === spec.model && pin.reasoningLevel === spec.reasoningLevel);
}
function requestedCritic({ provider = NEON_CRITIC.provider, model = NEON_CRITIC.model, effort = NEON_CRITIC.reasoningLevel } = {}) {
  const pin = approvedCritic({ provider, model, reasoningLevel: effort });
  if (!pin) throw error('review_profile_not_approved');
  return pin;
}
function cliModel(pin) { return pin === NEON_CRITIC ? pin.model : `${pin.model.replace('.', '-')}-${pin.reasoningLevel}`; }
const MIN_AGY_VERSION = [1, 5, 14];
const ATTESTED_AGY_VERSIONS = new Set(['1.5.14', '1.5.15', '1.5.16']);
function isSupportedAgyVersion(raw) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(String(raw ?? '').trim());
  if (!match) return false;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  for (let i = 0; i < 3; i += 1) {
    if (parts[i] > MIN_AGY_VERSION[i]) return true;
    if (parts[i] < MIN_AGY_VERSION[i]) return false;
  }
  return true;
}
const LIMIT = 2 * 1024 * 1024;
const FORBIDDEN_PREFIX = 'review_tool_use_forbidden ';
const FORBIDDEN_LIMIT = 4096;
const FORBIDDEN_MAX_KEYS = 32;
const DEFAULT_IDLE_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_WALL_MS = 1_800_000;
const MAX_TIMER_MS = 2_147_483_647;
const STEP_FIELDS = new Set(['conversation_id', 'step_index', 'state', 'step_type',
  'text_delta', 'duration_seconds', 'usage', 'tool_name', 'tool_info']);
const SAFE_STEPS = new Set(['user_input', 'agent_response', 'checkpoint', 'system_message']);
const INIT_FIELDS = new Set(['model', 'cwd', 'tools', 'permission_mode', 'agent', 'json_schema']);
const RESULT_FIELDS = new Set(['conversation_id', 'status', 'response', 'duration_seconds', 'num_turns', 'usage',
  'error', 'finished_reason', 'structured_output', 'json_schema']);
const settings = (cwd, snapshotTools) => JSON.stringify({ toolPermission: 'request-review',
  ...(snapshotTools ? { trustedWorkspaces: [cwd] } : {}), permissions: { deny: [
    ...(!snapshotTools ? ['read_file(*)'] : []), 'write_file(*)', 'command(*)', 'mcp(*)',
    'read_url(*)', 'execute_url(*)', 'download_url(*)',
  ] } });

function error(reason) { return Object.assign(new Error(reason), { reason }); }

function providerError(classification) {
  return copyProviderEvidence(error(classification.reason), classification);
}

function timeoutValue(raw) {
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_TIMER_MS) throw error('agy_timeout_config_invalid');
  return value;
}

// Resolve the progress-aware watchdog while preserving the legacy timeoutMs
// test seam: small legacy values cap both timers, while production-sized
// legacy values never lower the 30-minute zombie ceiling.
function resolveAgyTimeouts({ timeoutMs, idleTimeoutMs, maxWallMs, env = process.env } = {}) {
  const configuredIdle = timeoutValue(idleTimeoutMs !== undefined ? idleTimeoutMs : env?.DF_AGY_IDLE_TIMEOUT_MS);
  const configuredWall = timeoutValue(maxWallMs !== undefined ? maxWallMs : env?.DF_AGY_MAX_WALL_MS);
  const legacy = timeoutValue(timeoutMs);
  let wall = configuredWall ?? DEFAULT_MAX_WALL_MS;
  if (configuredWall === undefined && legacy !== undefined) {
    wall = legacy < DEFAULT_IDLE_TIMEOUT_MS ? legacy : Math.max(legacy, DEFAULT_MAX_WALL_MS);
  }
  let idle = configuredIdle ?? DEFAULT_IDLE_TIMEOUT_MS;
  if (configuredIdle === undefined && legacy !== undefined) idle = Math.min(idle, legacy);
  return { idleTimeoutMs: idle, maxWallMs: wall };
}

function snapshotSignature(name, checked, args) {
  const startLine = args.StartLine ?? args.startLine ?? null;
  const endLine = args.EndLine ?? args.endLine ?? null;
  const pattern = args.Pattern ?? args.pattern ?? args.Query ?? args.query ?? null;
  return JSON.stringify([name, checked.path, startLine, endLine, pattern]);
}

// Shared by the read-only reviewer and the L0 stream-json writer. Only a completed
// step contributes evidence; ACTIVE deltas and replayed indices do not increment counters.
function createAgyStepBreaker(maxCompactions) {
  const breaker = createWorkerBreaker(maxCompactions);
  const seen = new Set();
  return step => {
    const type = step?.step_type;
    if (!['tool', 'checkpoint', 'compaction'].includes(type) || !['DONE', 'FAILED'].includes(step.state)) return null;
    if (!Number.isSafeInteger(step.step_index) || step.step_index < 0 || typeof step.conversation_id !== 'string') throw error('worker_event_stream_invalid');
    const key = JSON.stringify([step.conversation_id, step.step_index]);
    if (seen.has(key)) return null;
    seen.add(key);
    if (type !== 'tool') return breaker.compact();
    return breaker.tool(step.tool_name, step.tool_info?.parameters, step.tool_info?.error ?? (step.state === 'FAILED' ? 'tool_failed' : null));
  };
}

function trackSnapshotReads(cwd, enabled, checkStep) {
  const pending = new Map();
  const reads = new Map();
  const successful = new Set();
  const signatures = new Map();
  const sequence = [];
  return {
    push(step) {
      const { step_index: index, tool_name: name, tool_info: info } = step;
      if (!enabled || !isSnapshotTool(name) || reads.has(index) ||
          (info?.name !== undefined && info.name !== name)) throw error('review_tool_use_forbidden');
      const prior = pending.get(index);
      if (prior && prior.name !== name) throw error('review_tool_use_forbidden');
      const args = info?.parameters;
      const checked = args === undefined ? null : checkSnapshotTool(cwd, name, args);
      if (prior?.path !== undefined && checked && prior.path !== checked.path) throw error('review_tool_use_forbidden');
      if (step.state === 'ACTIVE') {
        pending.set(index, checked ?? prior ?? { name });
        return;
      }
      if (!checked) throw error('review_tool_use_forbidden');
      const reason = checkStep(step);
      if (reason) throw error(reason);
      pending.delete(index);
      reads.set(index, { stepIdx: index, ...checked });
      const signature = snapshotSignature(name, checked, args);
      const count = (signatures.get(signature) ?? 0) + 1;
      signatures.set(signature, count);
      sequence.push(signature);
      if (count >= 4) throw error('agy_tool_loop_detected');
      if (sequence.length >= 6) {
        const tail = sequence.slice(-6);
        if (tail[0] !== tail[1] && tail[0] === tail[2] && tail[2] === tail[4] &&
            tail[1] === tail[3] && tail[3] === tail[5]) throw error('agy_tool_loop_detected');
      }
      if (step.state === 'DONE' && info.error == null) successful.add(index);
    },
    finish() {
      if (pending.size) throw error('agy_incomplete_turn');
      if (enabled && !successful.size) throw error('agy_snapshot_unread');
      const recorded = [...reads.values()];
      return { reads: recorded, verifiedReads: recorded.filter(read => successful.has(read.stepIdx)) };
    },
  };
}

const streamDiagnostics = new WeakMap();
const eventSchemas = new Map([['init', INIT_FIELDS], ['step_update', STEP_FIELDS], ['result', RESULT_FIELDS]]);
const schemaNames = new Set(['event', ...eventSchemas.keys(), ...INIT_FIELDS, ...STEP_FIELDS, ...RESULT_FIELDS]);
const enumName = (value, names) => value == null ? null : names.has(value) ? value : 'unknown';

const schemaKey = key => schemaNames.has(key) ? key : 'unknown';
function describeLine(reason, event, line, rejectedKeys = []) {
  const eventType = enumName(event?.event, eventSchemas);
  const step = eventType === 'step_update' ? event.step_update : null;
  const envelope = new Set(['event', 'conversation_id', eventType]);
  const extra = (obj, allowed) => obj && typeof obj === 'object' ? Object.keys(obj).filter(k => !allowed.has(k)) : [];
  const outer = extra(event, envelope);
  const fields = eventSchemas.get(eventType);
  const inner = fields ? extra(event[eventType], fields) : [];
  // Even a single syntactically valid identifier can be an API key or a name.
  if (step && step.step_type !== 'tool') {
    for (const k of ['tool_name', 'tool_info']) if (Object.hasOwn(step, k)) inner.push(k);
  }
  const unexpectedKeys = [...new Set([...outer, ...inner, ...rejectedKeys].map(schemaKey))].sort();
  return { reason, stage: event === undefined ? 'parse' : outer.length || !fields ? 'envelope' : eventType,
    eventType, stepType: enumName(step?.step_type, new Set([...SAFE_STEPS, 'tool', 'error_message'])),
    stepState: enumName(step?.state, new Set(['ACTIVE', 'DONE', 'FAILED', 'CANCELLED', 'PENDING'])),
    unexpectedKeys, lineBytes: Buffer.byteLength(line) };
}

function guardedLine(accept) {
  return line => {
    let event;
    try {
      try { event = JSON.parse(line); } catch { throw error('agy_stream_corrupt'); }
      accept(event);
    } catch (cause) {
      if (['agy_stream_corrupt', 'review_tool_use_forbidden', 'agy_init_unattested'].includes(cause.reason)) {
        // Nested snapshot validation errors also carry rejected argument names.
        if (Array.isArray(cause.keys)) cause.keys = [...new Set(cause.keys.map(schemaKey))].sort();
        cause.diagnostic = describeLine(cause.reason, event, line, cause.keys);
        streamDiagnostics.set(cause, cause.diagnostic);
      }
      throw cause;
    }
  };
}

function monitorAgy(cwd, { snapshotTools = false, loopMode, maxCompactions, provider, model, effort, agent } = {}) {
  const pin = requestedCritic({ provider, model, effort });
  const checkStep = createAgyStepBreaker(maxCompactions);
  const reader = trackSnapshotReads(cwd, snapshotTools, checkStep);
  // Rolling 32-word n-gram loop protection for the model stream.
  // DF_LOOP_GATE_MODE may explicitly select observe, abort, or off;
  // the fail-safe default is abort.
  const mode = loopMode ?? (['observe', 'abort', 'off'].includes(process.env.DF_LOOP_GATE_MODE)
    ? process.env.DF_LOOP_GATE_MODE : 'abort');
  const loopGuard = createStreamLoopGuard({ mode });
  let conversation;
  let result;
  let usage = null;
  let prompts = 0;
  let answered = false;
  return {
    push: guardedLine(event => {
      if (result) throw error('agy_stream_extra_result');
      if (event === null || typeof event !== 'object' || Array.isArray(event) ||
          Object.keys(event).some(key => !['event', 'conversation_id', event.event].includes(key))) {
        throw error('review_tool_use_forbidden');
      }
      switch (event.event) {
        case 'init': {
          const { init } = event;
          if (conversation || typeof event.conversation_id !== 'string' || !event.conversation_id ||
              init?.model !== cliModel(pin) || init.cwd !== cwd || init.permission_mode !== 'request-review' ||
              (agent !== undefined && (typeof agent !== 'string' || !agent.trim() || init.agent !== agent)) ||
              !Array.isArray(init.tools) || !init.tools.every(tool => typeof tool === 'string') ||
              Object.keys(init).some(key => !INIT_FIELDS.has(key))) {
            throw error('agy_init_unattested');
          }
          conversation = event.conversation_id;
          break;
        }
        case 'step_update': {
          const step = event.step_update;
          if (!conversation || step?.conversation_id !== conversation ||
              Object.keys(step).some(key => !STEP_FIELDS.has(key))) throw error('review_tool_use_forbidden');
          const toolError = step.step_type === 'tool' && step.state === 'ERROR' && step.tool_info?.error != null;
          if (!Number.isSafeInteger(step.step_index) || step.step_index < 0 ||
              (!['ACTIVE', 'DONE'].includes(step.state) && !toolError)) throw error('agy_stream_corrupt');
          if (step.step_type === 'tool') { reader.push(step); break; }
          if (step.step_type === 'error_message') {
            throw providerError(classifyProviderFailure(step, { defaultProvider: true }));
          }
          // Agy emits a checkpoint for a summarized conversation segment.
          if (['checkpoint', 'compaction'].includes(step.step_type) && !Object.hasOwn(step, 'tool_name') && !Object.hasOwn(step, 'tool_info')) {
            const reason = checkStep(step);
            if (reason) throw error(reason);
            break;
          }
          if (!SAFE_STEPS.has(step.step_type) || Object.hasOwn(step, 'tool_name') || Object.hasOwn(step, 'tool_info')) {
            throw error('review_tool_use_forbidden');
          }
          if (step.step_type === 'user_input' && step.state === 'DONE' && ++prompts !== 1) {
            throw error('agy_stream_extra_turn');
          }
          if (step.step_type === 'agent_response' && step.state === 'DONE') answered = true;
          if (step.step_type === 'agent_response' && typeof step.text_delta === 'string') {
            const loop = loopGuard.push('content', step.text_delta);
            if (loop.looped && loopGuard.mode === 'abort') throw error('loop_detected');
          }
          break;
        }
        case 'result': {
          const reply = event.result;
          if (reply && Object.keys(reply).some(key => !RESULT_FIELDS.has(key))) {
            throw error('review_tool_use_forbidden');
          }
          if (!conversation || reply?.conversation_id !== conversation || prompts !== 1 || !answered ||
              reply.status !== 'SUCCESS' || reply.num_turns !== 1 ||
              typeof reply.response !== 'string' || !reply.response.trim()) throw error('agy_incomplete_turn');
          result = reply.response;
          // VS-3: usage провайдера проходит ту же валидацию RESULT_FIELDS;
          // его отсутствие остаётся явным null (fail-open телеметрии).
          usage = reply.usage ?? null;
          break;
        }
        default:
          throw error('review_tool_use_forbidden');
      }
    }),
    finish() {
      if (!result) throw error('agy_incomplete_turn');
      return { text: result, ...reader.finish(), actual: pin,
        evidence: { model: 'agy_stream_init', effort: 'agy_cli_request' }, usage,
        loopGuard: loopGuard.finish() };
    },
  };
}

function parseAgyStream(stream, cwd, options) {
  const monitor = monitorAgy(cwd, options);
  if (Buffer.byteLength(stream) > LIMIT) throw error('agy_stream_too_large');
  for (const line of stream.trimEnd().split('\n')) monitor.push(line);
  return monitor.finish();
}

async function superviseAgy(child, settled, { cwd, onInit, emit, snapshotTools, provider, model, effort, agent,
  timeoutMs, idleTimeoutMs, maxWallMs, loopMode, maxCompactions, onProgress, env,
  kill = () => child.kill('SIGKILL') }) {
  const monitor = monitorAgy(cwd, { snapshotTools, provider, model, effort, agent, loopMode, maxCompactions });
  const timeouts = resolveAgyTimeouts({ timeoutMs, idleTimeoutMs, maxWallMs, env });
  let timeoutReason;
  const timeoutKill = reason => {
    timeoutReason ??= reason;
    kill();
  };
  const wallTimer = setTimeout(() => timeoutKill('agy_timeout'), timeouts.maxWallMs);
  let idleTimer;
  const resetIdle = () => {
    if (timeoutReason) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => timeoutKill('agy_idle_timeout'), timeouts.idleTimeoutMs);
  };
  resetIdle();
  let pending = '';
  let bytes = 0;
  let initialized = false;
  const acceptLine = async line => {
    monitor.push(line);
    resetIdle();
    onProgress?.();
    emit(`${line}\n`);
    if (!initialized) {
      initialized = true;
      await onInit?.();
    }
  };
  try {
    child.stdout.setEncoding('utf8');
    for await (const chunk of child.stdout) {
      bytes += Buffer.byteLength(chunk);
      if (bytes > LIMIT) throw error('agy_stream_too_large');
      pending += chunk;
      let end;
      while ((end = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        await acceptLine(line);
      }
    }
    if (pending) await acceptLine(pending);
    if ((await settled)[0] !== 0) throw error('agy_process_failed');
    return monitor.finish();
  } catch (cause) {
    kill();
    await settled.catch(() => {});
    if (timeoutReason) throw error(timeoutReason);
    throw cause;
  } finally {
    clearTimeout(idleTimer);
    clearTimeout(wallTimer);
  }
}

async function guardedReads(boundary, observed) {
  const path = join(boundary.events, 'reads.ndjson');
  const st = await lstat(path).catch(() => null);
  if (!st?.isFile() || st.size > LIMIT) throw error('agy_snapshot_tool_proof_missing');
  const entries = (await readFile(path, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  const byStep = (a, b) => a.stepIdx - b.stepIdx;
  if (!isDeepStrictEqual(entries.sort(byStep), [...observed].sort(byStep))) {
    throw error('agy_snapshot_tool_proof_mismatch');
  }
}

function normalizeForbiddenDiagnostic(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!Object.hasOwn(raw, 'tool') && !Object.hasOwn(raw, 'keys')) return null;
  let tool = null;
  if (raw.tool !== undefined && raw.tool !== null) {
    if (typeof raw.tool !== 'string') return null;
    tool = KNOWN_AGY_TOOLS.has(raw.tool) ? raw.tool : 'unknown';
  }
  let keys = [];
  if (raw.keys !== undefined) {
    if (!Array.isArray(raw.keys)) return null;
    keys = [...new Set(raw.keys.map(key =>
      typeof key === 'string' && KNOWN_TOOL_KEYS.has(key) ? key : 'unknown'))]
      .sort()
      .slice(0, FORBIDDEN_MAX_KEYS);
  }
  return { tool, keys };
}

async function readForbiddenDiagnostic(boundary) {
  const path = join(boundary.events, 'forbidden');
  const st = await lstat(path).catch(() => null);
  if (!st) return { present: false, forbidden: null };
  if (!st.isFile() || st.size > FORBIDDEN_LIMIT) return { present: true, forbidden: null };
  try {
    const raw = await readFile(path, 'utf8');
    if (Buffer.byteLength(raw) > FORBIDDEN_LIMIT) return { present: true, forbidden: null };
    const line = raw.replace(/\r?\n$/, '');
    if (line.includes('\n') || !line.startsWith(FORBIDDEN_PREFIX)) return { present: true, forbidden: null };
    const parsed = JSON.parse(line.slice(FORBIDDEN_PREFIX.length));
    return { present: true, forbidden: normalizeForbiddenDiagnostic(parsed) };
  } catch {
    return { present: true, forbidden: null };
  }
}

async function failureReason(cause, boundary, diagnostic) {
  if (boundary?.events) {
    const { present, forbidden } = await readForbiddenDiagnostic(boundary);
    if (present) return { reason: 'review_tool_use_forbidden', ...(forbidden ? { forbidden } : {}) };
  }
  if (diagnostic.split('\n').includes('agy_snapshot_sandbox_unavailable')) return { reason: 'agy_snapshot_sandbox_unavailable' };
  const reason = cause.reason ?? 'agy_transport_failed';
  if (PROVIDER_REASONS.includes(reason)) {
    return copyProviderEvidence({ reason }, cause);
  }
  if (['agy_incomplete_turn', 'agy_process_failed', 'agy_transport_failed', 'agy_auth_unavailable'].includes(reason)) {
    const provider = classifyProviderFailure({ stderr: diagnostic });
    if (provider) return provider;
    if (/authentication required|authentication failed/i.test(diagnostic)) {
      return { reason: 'provider_auth_or_billing' };
    }
  }
  return { reason };
}

async function deliverPrompt(child, { boundary, sealBootstrap, beforeEffect, publishSnapshot, prompt }) {
  // No candidate data is present in Agy's cwd while bootstrap is authorized.
  if (boundary) await writeFile(join(boundary.control, 'group'), String(child.pid), { mode: 0o400, flag: 'wx' });
  await sealBootstrap();
  await beforeEffect?.();
  if (boundary) {
    await publishSnapshot();
    await beforeEffect?.();
  }
  child.stdin.end(`${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`);
}

async function runAgy({ binary, cwd, env, prompt, timeoutMs, idleTimeoutMs, maxWallMs, loopMode, maxCompactions, onProgress,
  sealBootstrap, beforeEffect, boundary, publishSnapshot, provider, model, effort }) {
  const pin = requestedCritic({ provider, model, effort });
  const timeouts = resolveAgyTimeouts({ timeoutMs, idleTimeoutMs, maxWallMs, env });
  let version;
  try {
    version = await promisify(execFile)(binary, ['--version'], { cwd, env, timeout: 5000, maxBuffer: 4096 });
  } catch { throw error('agy_version_unattested'); }
  if (!isSupportedAgyVersion(version.stdout)) throw error('agy_version_unattested');
  await beforeEffect?.();
  const agent = typeof boundary?.agent === 'string' && boundary.agent.trim() !== '' ? boundary.agent : undefined;
  const args = ['--print', '', '--model', cliModel(pin), '--effort', pin.reasoningLevel,
    ...(agent ? ['--agent', agent] : []),
    '--mode', 'plan', '--disable-slash-commands', '--settings', settings(cwd, Boolean(boundary)),
    '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', '0s'];
  const command = boundary ? '/usr/bin/python3' : binary;
  const child = spawn(command, boundary ? [boundary.launcher, JSON.stringify({ ...boundary, binary }), ...args] : args,
    { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const settled = once(child, 'close');
  settled.catch(() => {});
  const kill = () => {
    if (!child.pid) return;
    try { process.kill(-child.pid, 'SIGKILL'); } catch (cause) { if (cause.code !== 'ESRCH') throw cause; }
  };
  let diagnostic = '';
  let stdout = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-4096); });
  child.stdin.on('error', kill);
  try {
    const observed = await superviseAgy(child, settled, { cwd, kill, snapshotTools: Boolean(boundary),
      provider: pin.provider, model: pin.model, effort: pin.reasoningLevel,
      ...(agent ? { agent } : {}),
      idleTimeoutMs: timeouts.idleTimeoutMs, maxWallMs: timeouts.maxWallMs, loopMode, maxCompactions, onProgress,
      emit: line => { stdout += line; },
      onInit: () => deliverPrompt(child, { boundary, sealBootstrap, beforeEffect, publishSnapshot, prompt }) });
    if (boundary) await guardedReads(boundary, observed.reads);
    return { code: 0, stdout, cwd };
  } catch (cause) {
    const failure = await failureReason(cause, boundary, diagnostic);
    const shape = streamDiagnostics.get(cause);
    const provider = PROVIDER_REASONS.includes(failure.reason)
      ? { provider: { reason: failure.reason,
          ...(failure.status === undefined ? {} : { status: failure.status }),
          ...(failure.retryAfterMs === undefined ? {} : { retryAfterMs: failure.retryAfterMs }),
          ...(failure.resetAtMs === undefined ? {} : { resetAtMs: failure.resetAtMs }) } }
      : {};
    return { code: 1, stdout: '', stderr: failure.reason, reason: failure.reason, cwd,
      ...(failure.retryAfterMs === undefined ? {} : { retryAfterMs: failure.retryAfterMs }),
      ...(failure.resetAtMs === undefined ? {} : { resetAtMs: failure.resetAtMs }),
      ...(failure.status === undefined ? {} : { providerStatus: failure.status }),
      ...(failure.forbidden === undefined ? {} : { forbidden: failure.forbidden }),
      ...provider,
      ...(shape?.reason === failure.reason ? { diagnostic: shape } : {}) };
  } finally {
    kill();
  }
}

module.exports = { parseAgyStream, monitorAgy, runAgy, superviseAgy, createAgyStepBreaker, resolveAgyTimeouts,
  classifyProviderFailure, normalizeForbiddenDiagnostic,
  DEFAULT_IDLE_TIMEOUT_MS, DEFAULT_MAX_WALL_MS, ATTESTED_AGY_VERSIONS, isSupportedAgyVersion,
  APPROVED_AGY_CRITICS, NEON_CRITIC, approvedCritic, requestedCritic };
