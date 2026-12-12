// Invoked only by the enrolled local gateway. The HTTP server never receives
// its Board write credential, executable path, project folder or terminal.
import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { ASTRA_EFFORT, ASTRA_MODEL } from '../../board_pipeline/astra-responses.mjs';
import { resolveHerdrSpace } from '../../board_pipeline/herdr-spaces.mjs';
import { displayLabels } from '../../board_pipeline/status-7501.mjs';
import { createBoardObserver, normalizeBoardBaseUrl, writerAvailable } from './board-observer.mjs';
import { hash, token } from './telegram-contract.mjs';

const fail = code => { throw Error(code); };
const exec = promisify(execFile);
const channelName = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/;
const absolute = path => typeof path === 'string' && isAbsolute(path) && !/[\p{C}]/u.test(path);

function endpoint(url, secret) {
  if (typeof secret !== 'string' || !/^[!-~]+$/.test(secret)) fail('missing_intake_credential');
  const origin = new URL(url);
  if (origin.username || origin.password || origin.search || origin.hash ||
      (origin.protocol !== 'https:' && !(origin.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)))) fail('invalid_intake_origin');
  return normalizeBoardBaseUrl(url);
}

// Use a separate, non-dispatch channel. In particular, never post a Telegram
// message to an automatically consumed requests channel or to a worker PTY.
async function postIntent({ base, secret, fetchImpl }, request, policy) {
  const { payload, payloadDigest, idempotencyKey } = request;
  const channel = 'tg-intake/' + policy.project;
  const task = payload.route === 'board';
  const text = JSON.stringify({ schema: 'darkfactory.intake.v1', ...payload, payloadDigest,
    idempotencyKey, policyDigest: policy.policyDigest });
  const response = await fetchImpl(base + (task ? '/tasks' : '/messages'), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { 'content-type': 'application/json', accept: 'application/json',
      authorization: 'Bearer ' + secret, 'x-board-profile': 'df-intake', 'x-board-can': channel + '=read,post' },
    body: JSON.stringify({ channel, text, noSync: true, id: 'tg-' + idempotencyKey }),
  });
  if (!response.ok) fail('intake_board_unconfirmed');
  const reply = await response.json();
  const row = task ? reply?.task : reply?.message;
  if (typeof row?.id !== 'string' || !/^[1-9]\d{0,14}$/.test(row.id) || row.channel !== channel ||
      row.re !== null || row.text !== text || row.deleted !== false || row.noSync !== true ||
      row.editedAt != null || (task ? row.task?.state !== 'ready' : row.task != null)) {
    fail('intake_board_unconfirmed');
  }
  return row.id;
}

async function prepareSession(enrollment, docsPath) {
  const { project, cwd, space, codex } = enrollment;
  if (!absolute(cwd) || !absolute(codex) || !token(space) || await realpath(cwd) !== cwd ||
      !['codex', 'codex.js'].includes(basename(codex))) fail('invalid_intake_session');
  const program = await realpath(codex);
  const s = await stat(program);
  if (!s.isFile() || !(s.mode & 0o111) || (s.mode & 0o022) || ![0, process.getuid()].includes(s.uid)) {
    fail('invalid_intake_program');
  }
  await resolveHerdrSpace({ repo_id: project, repo_dir: cwd, herdrSpaceId: space }, { docsPath });
  return program;
}

async function openSession({ cwd, space }, program, key, boardId, run) {
  const name = 'df-in-' + key.slice(0, 20);
  const labels = displayLabels(space, { role: 'intake', taskId: boardId });
  const options = { timeout: 15_000, maxBuffer: 64 * 1024, env: {
    HOME: homedir(), PATH: '/usr/local/bin:/usr/bin:/bin',
    ...Object.fromEntries(['HC_SESSION', 'XDG_RUNTIME_DIR', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME']
      .filter(k => process.env[k]).map(k => [k, process.env[k]])),
  } };
  const hc = async args => JSON.parse((await run('hc', args, options)).stdout);
  // No prompt or batch command. Only an owner can type into this session.
  const argv = ['/usr/bin/env', '-i', 'HOME=' + homedir(), 'PATH=' + options.env.PATH,
    'TERM=xterm-256color', program, '--no-daemon', '--model', ASTRA_MODEL,
    '--sandbox', 'read-only', '--ask-for-approval', 'never',
    '-c', 'model_provider="openai"', '-c', 'model_reasoning_effort="' + ASTRA_EFFORT + '"'];
  const terminal = await hc(['run', '--bg', '--no-parent', '--no-notify', '--rm', '--json', '--cwd', cwd,
    '--name', name, ...labels, '--label', 'darkfactory.intake=' + key, '--', ...argv]);
  const address = terminal?.address;
  if (typeof address !== 'string' || !/^t[a-z0-9]{1,12}$/.test(address)) {
    fail('intake_session_unconfirmed');
  }
  const info = await hc(['get', '--json', '--', address]);
  if (info?.state !== 'live' || info.address !== address || info.name !== name || info.cwd !== cwd ||
      JSON.stringify(info.argv) !== JSON.stringify(argv) || !Number.isSafeInteger(info.pid) || info.pid < 1 ||
      info.reason === 'spawn_pending' || info.keep !== false || info.labels?.['darkfactory.intake'] !== key ||
      info.labels['darkfactory.task'] !== boardId || info.labels['darkfactory.space'] !== space ||
      info.labels['darkfactory.role'] !== 'intake') fail('intake_session_unconfirmed');
  return name;
}

export async function deliverIntake(port, key, enrollment, {
  url = process.env.DF_TELEGRAM_BOARD_URL, secret = process.env.DF_TELEGRAM_BOARD_TOKEN,
  fetchImpl = fetch, run = exec, docsPath,
} = {}) {
  if (!hash(key)) fail('invalid_intake_key');
  const grant = port.handoffs().find(h => h.receipt.idempotencyKey === key);
  if (!grant || grant.delivery || grant.request.operation !== 'intake') fail('intake_not_deliverable');
  const { request, policy } = grant;
  const { route, project } = request.payload;
  const channel = enrollment?.channel;
  if (enrollment?.project !== project || enrollment.policyDigest !== policy.policyDigest ||
      typeof channel !== 'string' || !channelName.test(channel) || channel.startsWith('tg-intake/') ||
      Object.keys(enrollment).some(k => !['project', 'channel', 'policyDigest', 'space', 'cwd', 'codex'].includes(k))) {
    fail('invalid_intake_enrollment');
  }
  const base = endpoint(url, secret);
  const program = route === 'herdr' ? await prepareSession(enrollment, docsPath) : null;
  const projects = [{ repo_id: project, channel }];
  const observe = createBoardObserver({ boardUrl: base, channels: [channel], token: secret, fetchImpl });
  const checkWriter = async () => {
    const result = await observe.fetchAdmission(project, projects);
    if (!result.ok || (route !== 'backlog' && !writerAvailable(result.tasks, project, projects))) {
      fail('intake_writer_unconfirmed');
    }
  };
  try {
    await checkWriter();
    port.reserveIntake(key, request.payloadDigest);
    const boardId = await postIntent({ base, secret, fetchImpl }, request, policy);
    let externalRef = 'board-' + boardId;
    if (program) {
      await checkWriter();
      if (await prepareSession(enrollment, docsPath) !== program) fail('intake_session_changed');
      port.reserveIntake(key, request.payloadDigest, boardId);
      externalRef += '.' + await openSession(enrollment, program, key, boardId, run);
    }
    return port.settle({ idempotencyKey: key, payloadDigest: request.payloadDigest, status: 'applied', externalRef });
  } finally { observe.close(); }
}
