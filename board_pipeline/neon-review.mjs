import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { workerSpace } from './herdr-spaces.mjs';
import { displayLabels, status7501 } from './status-7501.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual, promisify } from 'node:util';
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { prepareReviewSnapshot, verifiedPatchRead } from './review-evidence.mjs';
import { assertCrossFamily, hasValidFinding, parseReviewVerdict, ReviewDenied, runInReadOnlySandbox,
  worktreeFingerprint } from './review-runner.mjs';
import { applySeverityGating, isAgyReview, NEON_ISOLATION,
  buildReviewInstruction } from './review-policy.mjs';
import { hostAgyTransport } from './agy-transport.mjs';
import agyStream from './agy-stream.cjs';

const exec = promisify(execFile);
const SHA = /^[a-f0-9]{40}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const PROMPT_LIMIT = 64 * 1024;
const hash = text => createHash('sha256').update(text).digest('hex');

function neonVerdict(response, digest) {
  // Headless stdout is attested by the watchdog; parse the
  // model's verdict independently of the stream protocol.
  let text = /^\s*```(?:json)?\s+([\s\S]*?)```\s*$/i.exec(response)?.[1];
  if (text === undefined) {
    const fences = [...String(response).matchAll(/(?:^|\n)```(?:json)?[ \t]*\n([\s\S]*?)\n```/gi)];
    text = fences.length === 1 && !String(response).slice(fences[0].index + fences[0][0].length).trim()
      ? fences[0][1] : response;
  }
  let verdict;
  try { verdict = JSON.parse(text); } catch (cause) {
    throw new ReviewDenied('review_verdict_invalid', { cause });
  }
  if (!['PASS', 'REWORK', 'ESCALATE'].includes(verdict?.verdict) || typeof verdict.summary !== 'string' ||
      !Array.isArray(verdict.findings) || !Array.isArray(verdict.checked_invariants) ||
      (verdict.verdict === 'REWORK' && !hasValidFinding(verdict.findings))) {
    throw new ReviewDenied('review_verdict_invalid');
  }
  if (verdict.subject_digest !== digest) throw new ReviewDenied('review_verdict_subject_mismatch');
  return parseReviewVerdict(text);
}

export function neonBody(binding, prompt, files, captures, options) {
  return buildReviewInstruction({ binding, prompt, files, captures, transport: 'agy', ...options });
}

async function freshScratch(worktree) {
  const tempRoot = await realpath(tmpdir());
  const worker = await realpath(worktree);
  const relation = relative(worker, tempRoot);
  if (!relation || (!isAbsolute(relation) && relation !== '..' && !relation.startsWith('../'))) {
    throw new ReviewDenied('review_snapshot_inside_worktree');
  }
  return mkdtemp(join(tempRoot, 'neon-review-'));
}

async function reviewerSpace(herdr, binding, position) {
  if (herdr === undefined) {
    const visible = process.env.DF_REVIEW_HERDR_VISIBLE === '1' ||
      (Boolean(process.env.DF_HERDR_PROJECT?.trim()) && process.env.DF_REVIEW_HERDR_VISIBLE !== '0');
    if (!visible) return null;
  } else if (herdr === null || herdr === false) return null;
  const task = binding.task_id;
  let space = herdr?.spaceId ?? process.env.DF_REVIEW_HERDR_SPACE;
  if (process.env.DF_HERDR_PROJECT) {
    space = await workerSpace({ worktree: binding.worktree, spaceLabel: space },
      { project: JSON.parse(process.env.DF_HERDR_PROJECT) });
  }
  if (typeof space !== 'string' || !space.trim() || /[\x00-\x1f\x7f]/.test(space) || !/^[1-9]\d{0,14}$/.test(task) ||
    (herdr?.taskId !== undefined && String(herdr.taskId) !== String(task))) throw new ReviewDenied('review_herdr_scope_invalid');
  const tab = herdr?.tabLabel ?? `L2 #${task}`;
  if (tab !== `L2 #${task}`) throw new ReviewDenied('review_herdr_scope_invalid');
  const identity = { role: 'critic', taskId: String(task), ...(position && {
    seat: position.seat, round: binding.review_round, retry: position.retry }) };
  return { space, identity, hcExec: herdr?.hcExec ?? exec };
}

const send = (socket, data) => socket.write(JSON.stringify(data) + '\n');
function messages(socket) {
  const reader = createInterface({ input: socket });
  // Local destroy (abort) emits close, not necessarily end. Wake next()
  // even when a live terminal has never sent a single line.
  socket.once('close', () => reader.close());
  return reader[Symbol.asyncIterator]();
}
async function receive(lines) {
  const { value, done } = await lines.next();
  if (done) throw new ReviewDenied('review_herdr_disconnected');
  return JSON.parse(value);
}

// Trusted hc entry point. The terminal owns the watchdog and its Landlocked
// child, not an interactive shell or an alternate (unattested) agy invocation.
// Only the watchdog sees this one-shot channel; none of its fds reach agy.
async function runTerminalWatchdog(path) {
  const socket = connect(path);
  let identity;
  const report = (state, phase) => {
    try { if (identity) process.stdout.write(status7501(identity, { state, phase })); } catch { /* PTY only. */ }
  };
  try {
    await once(socket, 'connect');
    const lines = messages(socket);
    send(socket, await readFile(path + '.key', 'utf8'));
    const packet = await receive(lines);
    identity = packet.identity;
    const options = packet.options;
    const call = async op => {
      send(socket, { op });
      if (await receive(lines) !== 'ok') throw new Error('critic authorization refused');
    };
    agyStream.requestedCritic(options);
    report('working', 'review');
    const result = await agyStream.runAgy({ ...options, beforeEffect: () => call('check'),
      onProgress: () => {
        try { send(socket, { op: 'progress' }); } catch { socket.destroy(); }
      },
      sealBootstrap: () => call('seal'), publishSnapshot: async () => {
        await call('publish');
        report('working', 'snapshot');
      } });
    if (result.code === 0) report('done', 'review');
    else report('error', 'failed');
    socket.end(JSON.stringify({ op: 'result', result }) + '\n');
  } catch (error) {
    report('error', 'failed');
    socket.destroy();
    throw error;
  }
}

// Keep the proxy, credential revocation, lease checks and publication in the
// controller. Cross the PTY only with a private socket path, never credentials,
// model input or evidence parsed from a possibly clipped terminal screen.
async function visibleTransport(scope, scratch, transport, request) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, ...(request.signal ? [request.signal] : [])]);
  const timeouts = agyStream.resolveAgyTimeouts({ timeoutMs: request.timeoutMs,
    idleTimeoutMs: request.idleTimeoutMs, maxWallMs: request.maxWallMs });
  let idleTimer;
  const wallTimer = setTimeout(() => controller.abort(new ReviewDenied('agy_timeout')), timeouts.maxWallMs);
  const resetIdle = () => {
    clearTimeout(idleTimer);
    if (!signal.aborted) {
      idleTimer = setTimeout(() => controller.abort(new ReviewDenied('agy_idle_timeout')), timeouts.idleTimeoutMs);
    }
  };
  resetIdle();
  const hc = args => scope.hcExec('hc', args, { timeout: 10_000, maxBuffer: 1024 * 1024 });
  let criticTerminal, stopping;
  const stopTerminal = () => {
    if (!criticTerminal || stopping) return;
    stopping = Promise.resolve().then(() => hc(['kill', '--json', '--', criticTerminal]));
    stopping.catch(() => {}); // awaited after the guarded transport unwinds
  };
  signal.addEventListener('abort', stopTerminal, { once: true });
  async function launch({ beforeEffect, sealBootstrap, publishSnapshot, ...options }) {
    const server = createServer();
    const path = join(scratch, 'watchdog.sock');
    let socket;
    const close = () => { server.close(); socket?.destroy(); };
    try {
      signal.throwIfAborted();
      // A socket pathname (also visible in hc metadata) is not a credential.
      // The key stays outside the snapshot and agy's Landlock allowlist.
      const key = randomUUID();
      await writeFile(path + '.key', key, { mode: 0o600, flag: 'wx' });
      signal.throwIfAborted();
      server.listen(path);
      await once(server, 'listening', { signal });
      const connected = once(server, 'connection', { signal });
      connected.catch(() => {}); // abort may race the spawn acknowledgement
      server.once('connection', peer => {
        socket = peer;
        socket.on('error', () => socket.destroy()); // may disconnect before run returns its address
        server.close();
      });
      signal.addEventListener('abort', close, { once: true });
      await beforeEffect?.();
      signal.throwIfAborted();
      const { stdout } = await hc(['run', '--bg', '--no-parent', '--no-notify', '--json', '--cwd', options.cwd,
        ...displayLabels(scope.space, scope.identity), '--', '/usr/bin/env', '-i',
        `DF_LOOP_GATE_MODE=${options.loopMode ?? process.env.DF_LOOP_GATE_MODE ?? 'abort'}`, process.execPath,
        fileURLToPath(import.meta.url), '--hc-watchdog', path]);
      const { address } = JSON.parse(stdout);
      if (typeof address !== 'string' || !/^t[a-z0-9]+$/.test(address)) throw new ReviewDenied('review_herdr_launch_unattested');
      criticTerminal = address;
      if (signal.aborted) stopTerminal(); // abort raced spawn acknowledgement
      signal.throwIfAborted();
      await connected;
      if (socket.destroyed) throw new ReviewDenied('review_herdr_disconnected');
      const lines = messages(socket);
      if (await receive(lines) !== key) throw new ReviewDenied('review_herdr_peer_invalid');
      signal.throwIfAborted();
      send(socket, { identity: scope.identity, options });
      let sealed = false;
      for (;;) {
        const msg = await receive(lines);
        signal.throwIfAborted();
        switch (msg.op) {
          case 'check': await beforeEffect?.(); break;
          case 'seal': await sealBootstrap(); sealed = true; break;
          case 'publish':
            if (!sealed) throw new ReviewDenied('agy_init_unattested');
            await publishSnapshot(); break;
          case 'progress': resetIdle(); continue;
          case 'result': return msg.result;
          default: throw new ReviewDenied('review_herdr_protocol_invalid');
        }
        signal.throwIfAborted();
        send(socket, 'ok');
      }
    } catch (error) {
      // Activate hostAgyTransport's existing process-group cleanup as well:
      // hc kill alone is not sufficient for the watchdog's detached child.
      controller.abort(error);
      signal.throwIfAborted();
    } finally {
      signal.removeEventListener('abort', close);
      close();
    }
  }
  try {
    signal.throwIfAborted();
    const result = await transport({ ...request, signal, launch });
    signal.throwIfAborted();
    if (!criticTerminal) throw new ReviewDenied('review_herdr_launch_unattested');
    return { ...result, criticTerminal };
  } catch (error) {
    stopTerminal();
    await stopping;
    throw error;
  } finally {
    signal.removeEventListener('abort', stopTerminal);
    clearTimeout(idleTimer);
    clearTimeout(wallTimer);
  }
}

if (process.argv[2] === '--hc-watchdog' && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { await runTerminalWatchdog(process.argv[3]); }
  catch { process.exitCode = 1; } // Never echo raw provider diagnostics to a terminal.
}

export function isolatedNeonReviewRunner({ journal, reviewContext, prompt = '', timeoutMs,
  idleTimeoutMs, maxWallMs, loopMode,
  sandbox = runInReadOnlySandbox, transport = hostAgyTransport, capturesDir, beforeEffect, signal, herdr, position }) {
  if (!isAbsolute(journal ?? '')) throw new ReviewDenied('review_runner_misconfigured');
  return async (binding, profile) => {
    if (!isAgyReview(profile?.review)) throw new ReviewDenied('review_profile_not_approved');
    const { provider, model, reasoningLevel } = profile.review;
    const pin = { provider, model, reasoningLevel };
    const modelOptions = { provider, model, effort: reasoningLevel };
    const families = assertCrossFamily(binding.executor ?? profile.executor, pin,
      { allowSameFamily: profile?.reviewPanel?.allowSameFamily === true });
    if (!SHA.test(binding.candidate_sha ?? '') || !SHA.test(binding.base_sha ?? '')) {
      throw new ReviewDenied('review_requires_full_sha');
    }
    if (!SHA256.test(binding.subject_digest ?? '')) throw new ReviewDenied('review_subject_missing');

    const scope = await reviewerSpace(herdr, binding, position);
    const scratch = await freshScratch(binding.worktree);
    try {
      const before = await worktreeFingerprint(binding.worktree);
      if (before.head !== binding.candidate_sha) throw new ReviewDenied('review_worktree_head_mismatch');
      const captureSource = capturesDir ?? profile.capturesDir ?? profile.capture_dir ?? profile.visualCaptures?.dir;
      const snapshot = await prepareReviewSnapshot({ binding, scratch, sandbox, beforeEffect, signal,
        capturesDir: captureSource, partition: Boolean(reviewContext), staged: true });
      const body = neonBody(binding, prompt, snapshot.files, snapshot.captures,
        { reviewContext, seat: pin, evidence: snapshot.evidence });
      if (Buffer.byteLength(body) > PROMPT_LIMIT) throw new ReviewDenied('review_neon_prompt_too_large');
      let live;
      try {
        const timeouts = agyStream.resolveAgyTimeouts({ timeoutMs, idleTimeoutMs, maxWallMs, env: process.env });
        const request = { prompt: body, snapshot: snapshot.view, publishSnapshot: snapshot.publish,
          timeoutMs, idleTimeoutMs: timeouts.idleTimeoutMs, maxWallMs: timeouts.maxWallMs,
          ...(loopMode !== undefined ? { loopMode } : {}), beforeEffect, signal, ...modelOptions };
        live = scope ? await visibleTransport(scope, scratch, transport, request) : await transport(request);
      } finally {
        await snapshot.verify();
        if (!isDeepStrictEqual(await worktreeFingerprint(binding.worktree), before)) {
          throw new ReviewDenied('worktree_drift_during_review');
        }
      }
      if (live.code !== 0) {
        const reason = (live.stderr ?? '').split('\n').find(line =>
          /^(?:agy_[a-z_]+|provider_(?:auth_or_billing|quota_exhausted|transient)|review_tool_use_forbidden|loop_detected)$/.test(line));
        const failure = new ReviewDenied(reason ?? 'agy_transport_failed');
        if (failure.reason === 'review_tool_use_forbidden') {
          const forbidden = agyStream.normalizeForbiddenDiagnostic(live.forbidden);
          if (forbidden) failure.forbidden = forbidden;
        }
        if (/^provider_/.test(failure.reason)) {
          if (Number.isSafeInteger(live.retryAfterMs) && live.retryAfterMs > 0) failure.retryAfterMs = live.retryAfterMs;
          if (Number.isSafeInteger(live.resetAtMs) && live.resetAtMs > 0) failure.resetAtMs = live.resetAtMs;
          if (Number.isSafeInteger(live.providerStatus)) {
            failure.providerStatus = live.providerStatus;
            failure.status = live.providerStatus;
          }
        }
        throw failure;
      }
      if (!snapshot.published() || live.cwd !== snapshot.view) throw new ReviewDenied('agy_init_unattested');
      const observed = agyStream.parseAgyStream(live.stdout, snapshot.view, { snapshotTools: true,
        ...(loopMode !== undefined ? { loopMode } : {}), ...modelOptions });
      if (!isDeepStrictEqual(observed.actual, pin)) throw new ReviewDenied('review_model_mismatch');
      if (scope) signal?.throwIfAborted();
      // parseAgyStream has already bound every event to this init conversation.
      const terminalEvidence = scope ? { criticTerminal: live.criticTerminal,
        threadId: live.criticTerminal, // attach target for existing Control Room / Factory Map readers
        sessionId: JSON.parse(live.stdout.slice(0, live.stdout.indexOf('\n'))).conversation_id } : {};
      const transcript = JSON.stringify({ ...observed.evidence, actual: observed.actual, ...terminalEvidence,
        requestSha256: hash(body), reads: observed.verifiedReads, stream: live.stdout });
      const transcript_sha256 = hash(transcript);
      const name = `review-${binding.candidate_sha}-${randomUUID()}.json`;
      await writeFile(join(journal, name), transcript, { mode: 0o600, flag: 'wx' });
      // Тот же severity-gating, что у Pi-раннера: P2/nit уходят в приватный
      // sidecar и не имеют права REVIEW_BLOCKED; PASS с блокирующей находкой
      // программно становится REWORK до возврата квитанции.
      const verdict = await applySeverityGating(neonVerdict(observed.text, binding.subject_digest),
        { journal, taskId: binding.task_id, candidateSha: binding.candidate_sha,
          round: binding.review_round ?? 1 });
      // Check the effective verdict: severity gating can promote a non-blocking review to PASS.
      if (verdict.status === 'PASS' && !verifiedPatchRead(snapshot.evidence,
        observed.verifiedReads.filter(r => !r.ranged && (r.name === 'read_file' || r.name === 'view_file')).map(r => r.path))) {
        throw new ReviewDenied('agy_diff_unread');
      }
      return { ...verdict, sidecar_findings: verdict.sidecar_findings ?? [],
        severity_gated: verdict.severity_gated === true,
        ...(families.sameFamily ? { same_family_review: true } : {}),
        task: binding.task_id, sha: binding.candidate_sha, tree_sha: before.tree, ...terminalEvidence,
        checkpoint: transcript_sha256.slice(0, 32), transcript_sha256, transcript_file: name,
        actual: observed.actual, attestation: observed.evidence, snapshot_reads: observed.verifiedReads.length, isolation: NEON_ISOLATION,
        captures: snapshot.captures ? { count: snapshot.captures.count, sha256: snapshot.captures.digest } : null,
        // VS-3: usage провайдера из потока agy; отсутствует — явный null.
        usage: observed.usage ?? null };
    } finally {
      await chmod(join(scratch, 'review'), 0o700).catch(cause => { if (cause.code !== 'ENOENT') throw cause; });
      await rm(scratch, { recursive: true, force: true });
    }
  };
}
