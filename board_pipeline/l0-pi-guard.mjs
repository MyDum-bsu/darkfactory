import { checkCommand, guardedWorkerPath } from './cmd-guard.mjs';
import { registerAstraResponses } from './astra-responses.mjs';
import detector from './loop-detector.cjs';

// Explicitly loaded alongside --no-extensions: no worktree extension participates.
export default function l0Guard(pi) {
  registerAstraResponses(pi);
  const root = process.env.DF_GUARD_WORKTREE;
  const breaker = detector.createWorkerBreaker(Number(process.env.DF_GUARD_MAX_COMPACTIONS));
  const pending = new Map();
  const stop = reason => { if (reason) process.exit(detector.breakerExits[reason]); };
  pi.on('session_before_compact', () => stop(breaker.compact()));
  pi.on('tool_call', (event, ctx) => {
    const { toolName, input } = event;
    pending.set(event.toolCallId, input);
    if (toolName === 'bash') {
      const result = checkCommand(input.command, { worktree: root, cwd: ctx.cwd });
      if (typeof input.command !== 'string' || result.decision !== 'allow') return { block: true, reason: result.rule };
    } else if (typeof input.path === 'string') {
      const reason = guardedWorkerPath(input.path, root, ctx.cwd);
      if (reason) return { block: true, reason };
    }
  });
  pi.on('tool_execution_end', event => {
    const args = pending.get(event.toolCallId);
    pending.delete(event.toolCallId);
    stop(breaker.tool(event.toolName, args, event.isError ? event.result?.content ?? 'tool_failed' : null));
  });
}
