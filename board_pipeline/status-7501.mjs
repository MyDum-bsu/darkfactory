// Terminal output only. Never pass frames to hc send, a model pipe, Board or a
// verdict parser. The public vocabulary contains no card or provider prose.
const apps = Object.freeze({
  worker: ['dfworker', 'W'], critic: ['dfcritic', 'L2'], arbiter: ['dfarb', 'Arb'],
  intake: ['dfintake', 'Intake'], lead: ['dflead', 'Lead'], studio: ['dfstudio', 'Studio'],
});
const phases = Object.freeze({
  working: { start: 'Starting', running: 'Working', feedback: 'Rework', resumed: 'Resumed',
    review: 'Reviewing', snapshot: 'Reviewing evidence', arbitration: 'Arbitrating', plan: 'Planning', checks: 'Checks' },
  idle: { ready: 'Ready' },
  blocked: { decision: 'Need decision', permission: 'Need permission', auth: 'Sign in required', waiting: 'Waiting for input' },
  done: { returned: 'Result returned', turn: 'Turn finished', exit: 'Process exited', planned: 'Planner exited',
    review: 'Review returned', stopped: 'Stopped' },
  error: { failed: 'Execution failed', lost: 'Process lost', transport: 'Transport lost', launch: 'Launch failed' },
});
const reject = () => { throw Error('invalid_herdr_status'); };
const ordinal = value => Number.isSafeInteger(value) && value >= 1 && value <= 9999;
const base64 = str => Buffer.from(str, 'utf8').toString('base64');

export function statusTitle({ role, taskId, seat, round, retry }) {
  if (!Object.hasOwn(apps, role)) reject();
  let title = apps[role][1];
  if (taskId !== undefined) {
    if (typeof taskId !== 'string' || !/^[1-9]\d{0,14}$/.test(taskId)) reject();
    title += ' #' + taskId;
  } else if (['worker', 'critic', 'arbiter'].includes(role)) reject();
  if (seat !== undefined) {
    if (!ordinal(seat) || role !== 'critic') reject();
    title += ' s' + seat;
  }
  if (round !== undefined) {
    if (!ordinal(round)) reject();
    title += ' r' + round;
  }
  if (retry !== undefined && retry !== 0) {
    if (!ordinal(retry)) reject();
    title += ' +' + retry;
  }
  if (Buffer.byteLength(title) > 64) reject();
  return title;
}

export function status7501(identity, { state, phase, completed, total }) {
  const title = statusTitle(identity);
  if (!Object.hasOwn(phases, state) || !Object.hasOwn(phases[state], phase)) reject();
  let message = phases[state][phase];
  const fields = ['state=' + state];
  if (state === 'blocked' && phase !== 'waiting') fields.push('kind=' + (phase === 'decision' ? 'question' : phase));
  if (completed !== undefined || total !== undefined) {
    if (!['working', 'blocked'].includes(state) || !ordinal(total) ||
        !Number.isSafeInteger(completed) || completed < 0 || completed > total) reject();
    fields.push('progress=' + Math.floor(100 * completed / total));
    message += ' ' + completed + '/' + total;
  }
  fields.push('app=' + apps[identity.role][0], 'title=' + base64(title), 'msg=' + base64(message));
  return Buffer.from('\x1b]0;' + title + '\x1b\\\x1b]7501;' + fields.join(':') + '\x1b\\');
}

const stateGlyph = Object.freeze({
  working: '\x1b[33m●\x1b[0m',
  idle: '\x1b[2m○\x1b[0m',
  blocked: '\x1b[33m▲\x1b[0m',
  done: '\x1b[32m✓\x1b[0m',
  error: '\x1b[31m✗\x1b[0m',
});

export function statusPanelLine(identity, { state, phase, completed, total }, { header = false, now = Date.now() } = {}) {
  const title = statusTitle(identity);
  if (!Object.hasOwn(phases, state) || !Object.hasOwn(phases[state], phase)) reject();
  let message = phases[state][phase];
  if (completed !== undefined || total !== undefined) {
    if (!['working', 'blocked'].includes(state) || !ordinal(total) ||
        !Number.isSafeInteger(completed) || completed < 0 || completed > total) reject();
    const pct = Math.floor(100 * completed / total);
    const filled = Math.round(pct / 10);
    message += ` ${completed}/${total} [${'█'.repeat(filled)}${'░'.repeat(10 - filled)}] ${pct}%`;
  }
  const ts = new Date(Number.isFinite(now) ? now : Date.now()).toISOString().slice(11, 19);
  let out = '';
  if (header) {
    const parts = [identity.role];
    if (identity.taskId !== undefined) parts.push('task #' + identity.taskId);
    if (identity.seat !== undefined) parts.push('seat ' + identity.seat);
    if (identity.round !== undefined) parts.push('round ' + identity.round);
    if (identity.retry !== undefined && identity.retry !== 0) parts.push('retry +' + identity.retry);
    out += '\x1b[2J\x1b[H\x1b[1mDarkfactory · Read-Only Status View\x1b[0m\r\n' +
      '\x1b[2m─────────────────────────────────────────────\x1b[0m\r\n' +
      `Target : \x1b[1m${title}\x1b[0m \x1b[2m(${parts.join(' · ')})\x1b[0m\r\n` +
      'Mode   : \x1b[2misolated read-only status indicator\x1b[0m\r\n\r\n';
  }
  out += `\x1b[2m[${ts} UTC]\x1b[0m ${stateGlyph[state]} ${state.padEnd(7)}  ${message}\r\n`;
  return Buffer.from(out, 'utf8');
}

// The compatibility desktop uses the adoption pair. Virtual tabs must be
// enabled in concert with the desktop so ephemeral work cannot adopt keep.
export function displayLabels(space, identity, { virtual = process.env.DF_HERDR_VIRTUAL_TABS === '1' } = {}) {
  if (typeof space !== 'string' || !space.trim() || Buffer.byteLength(space) > 160 ||
      /[\p{Cc}\p{Cf}]/u.test(space)) reject();
  const title = statusTitle(identity);
  return ['darkfactory.space=' + space, 'darkfactory.role=' + identity.role,
    ...(virtual ? [] : ['herdr.space=' + space, 'herdr.tab=' + title]),
    ...(identity.taskId ? ['darkfactory.task=' + identity.taskId] : []),
    ...(identity.seat ? ['darkfactory.seat=' + identity.seat] : [])].flatMap(label => ['--label', label]);
}

export function workerDisplayState(state, terminal = {}) {
  const reported = typeof terminal.status === 'string' ? terminal.status : terminal.status?.state;
  if (state === 'exited') return terminal.exit_code === 0
    ? { state: 'done', phase: 'exit' } : { state: 'error', phase: 'failed' };
  if (reported === 'error') return { state: 'error', phase: 'failed' };
  if (state === 'blocked') {
    const kind = terminal.status?.kind;
    return { state, phase: kind === 'question' ? 'decision' : ['auth', 'permission'].includes(kind) ? kind : 'waiting' };
  }
  if (state === 'idle') return { state, phase: 'ready' };
  if (state === 'done') return { state, phase: 'turn' };
  return { state: 'working', phase: 'running' };
}
