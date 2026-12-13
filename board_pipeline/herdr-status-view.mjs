// Read-only representative for a guarded worker or a headless review seat.
// Linux abstract sockets vanish with the controller. Only public, enumerated
// states cross this channel. No identity or reply from a view is evidence.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { workerSpace } from './herdr-spaces.mjs';
import { displayLabels, status7501, statusPanelLine } from './status-7501.mjs';

const exec = promisify(execFile);
const self = fileURLToPath(import.meta.url);
const socketPath = ref => '\0df-status-' + ref;
const warn = () => console.error('herdr_status_view_unavailable');

async function render(ref) {
  if (!/^[a-f0-9]{32}$/.test(ref)) throw Error('invalid_view');
  const socket = connect(socketPath(ref));
  try {
    const lines = createInterface({ input: socket });
    let first = true;
    for await (const line of lines) {
      if (line.length > 512) throw Error('invalid_frame');
      const { identity, status } = JSON.parse(line);
      const chunk = Buffer.concat([status7501(identity, status), statusPanelLine(identity, status, { header: first })]);
      first = false;
      if (!process.stdout.write(chunk)) await once(process.stdout, 'drain');
    }
  } finally { socket.destroy(); }
}

if (process.argv[2] === '--view' && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { await render(process.argv[3]); } catch { process.exitCode = 1; }
}

// Opening the PTY must never stall a lease renewal or a gate. Do not send
// prompts, model output, filesystem paths or mutable argv through the view.
export function startStatusView({ identity, space, initial, launch = exec, notify = warn, timeoutMs = 10_000 }) {
  const ref = randomBytes(16).toString('hex');
  const labels = displayLabels(space, identity);
  const { role, taskId, round, seat, retry } = identity;
  const publicId = { role, taskId, round, seat, retry };
  const encode = ({ state, phase, completed, total }) => {
    const status = { state, phase, completed, total };
    status7501(publicId, status); // Validate before serialization on both sides.
    return JSON.stringify({ identity: publicId, status }) + '\n';
  };
  const first = encode(initial);
  let peer, last = first, ended = false, failed = false;
  const server = createServer(socket => {
    if (peer || failed) return socket.destroy();
    peer = socket;
    peer.unref();
    server.close();
    clearTimeout(deadline);
    peer.once('error', lost);
    peer.once('close', () => { if (!ended) lost(); });
    // No input protocol. Drop a misbehaving receiver before buffering more.
    peer.once('data', lost);
    peer.write(first);
    if (last !== first) peer.write(last);
    if (ended) peer.end();
  });
  function lost() {
    if (failed) return;
    failed = true;
    clearTimeout(deadline);
    if (server.listening) server.close();
    peer?.destroy();
    try { notify(); } catch { /* Observation only. */ }
  }
  const deadline = setTimeout(lost, timeoutMs).unref();
  server.once('error', lost);
  server.unref();
  server.listen(socketPath(ref), () => {
    if (failed) return server.close();
    const argv = ['run', '--bg', '--no-parent', '--no-notify', '--rm', '--json',
      '--cwd', '/', '--name', 'dfv-' + ref.slice(0, 24),
      ...labels, '--label', 'darkfactory.view=' + ref,
      '--', '/usr/bin/env', '-i', process.execPath, self, '--view', ref];
    const { OSC7577_TOKEN, ...env } = process.env;
    Promise.resolve().then(() => launch('hc', argv, { timeout: timeoutMs, maxBuffer: 65_536, env }))
      .then(({ stdout }) => {
        const result = JSON.parse(stdout);
        if (!/^t[a-z0-9]+$/.test(result.address ?? '') || result.keep === true) lost();
      }).catch(lost);
  });
  function update(status) {
    if (failed || ended) return;
    const next = encode(status);
    if (next === last) return;
    last = next;
    if (peer && !peer.write(next)) lost();
  }
  return {
    get disconnected() { return failed; },
    update,
    end(status) {
      if (ended) return;
      if (status) update(status);
      ended = true;
      peer?.end();
    },
  };
}

// A visibility failure cannot authorize, retry or veto a provider call.
export function createReviewStatus({ project, spaceLabel, docsPath, open = startStatusView, notify = warn } = {}) {
  return ({ role, binding, seat, retry, watchdog }) => {
    if (watchdog || process.env.DF_REVIEW_HERDR_VISIBLE === '0') return;
    const identity = { role, taskId: binding.task_id, round: binding.review_round, seat, retry };
    let view, finished;
    Promise.resolve().then(async () => {
      const owner = project ?? (process.env.DF_HERDR_PROJECT ? JSON.parse(process.env.DF_HERDR_PROJECT) : undefined);
      const space = await workerSpace({ worktree: binding.worktree, spaceLabel }, { project: owner, docsPath });
      if (finished) return;
      view = open({ identity, space, initial: { state: 'working', phase: role === 'arbiter' ? 'arbitration' : 'review' } });
    }).catch(() => { try { notify(); } catch { /* Observation only. */ } });
    return ok => {
      finished = true;
      view?.end(ok ? { state: 'done', phase: role === 'arbiter' ? 'returned' : 'review' }
        : { state: 'error', phase: 'failed' });
    };
  };
}
