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
