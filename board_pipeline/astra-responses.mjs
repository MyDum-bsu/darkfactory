// This module is also mounted read-only as an explicit isolated Pi extension.
// No custom endpoint, credentials, filesystem access or tools.
import { createHash } from 'node:crypto';

export const ASTRA_MODEL = 'gpt-6.3-astra';
export const ASTRA_EFFORT = 'medium';
const levels = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const fail = code => { throw new Error(code); };
const digest = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');

export function isAstra(spec) {
  return (spec?.provider === 'openai' && spec.model === ASTRA_MODEL) ||
    (spec?.provider === 'pi' && spec.model === 'openai/' + ASTRA_MODEL);
}

export function astraEffort(level = ASTRA_EFFORT) {
  if (!levels.has(level)) fail('astra_invalid_effort');
  return level;
}

export function configurationUpdate(effort) {
  return { type: 'configuration_update', reasoning: { effort: astraEffort(effort) } };
}

// The trusted harness supplies the *whole* Responses input before its
// WebSocket delta encoding. Pin the original request-level effort. Preserve
// native positional items, or put our own updates after the last observed
// input. Keep hashes and indices only, never a second copy of the prompt.
export function createAstraSession({ positional = false, allowPersistent = false } = {}) {
  let initial, previous, length = 0, fingerprint, persistentSession = false;
  const changes = [];
  return (payload, { inFlight = 0 } = {}) => {
    if (payload?.model !== ASTRA_MODEL || !Array.isArray(payload.input) ||
        payload.messages !== undefined || payload.previous_response_id != null) fail('astra_responses_required');
    const { input, reasoning = {} } = payload;
    const native = input.filter(x => x?.type === 'configuration_update' && x.reasoning);
    const persistent = reasoning.experimental?.persistent;
    if (persistent !== undefined || native.some(x => x.reasoning.experimental?.persistent !== undefined)) {
      if (!allowPersistent || initial !== undefined || native.length || reasoning.effort !== undefined ||
          persistent?.deadline !== '24h' || !payload.tools?.some(t => t.type === 'clock')) fail('astra_persistent_conflict');
      persistentSession = true;
      return payload;
    }
    if (persistentSession) fail('astra_persistent_conflict');
    const requested = astraEffort(reasoning.effort);
    const last = native.findLast(x => x.reasoning.effort != null)?.reasoning.effort;
    for (const item of native) {
      if (item.reasoning.effort != null) astraEffort(item.reasoning.effort);
    }
    const active = last ?? requested;
    const continued = length > 0 && input.length >= length && digest(input.slice(0, length)) === fingerprint;
    if (previous !== undefined && active !== previous && inFlight !== 0) fail('astra_tools_not_drained');
    if (continued && native.length && inFlight !== 0 && input.slice(length).some(x => x?.type === 'configuration_update')) {
      fail('astra_tools_not_drained');
    }
    if (!continued) {
      // A fork or compaction starts a new prefix. Do not replay positional
      // changes from a different conversation into it.
      initial = requested;
      changes.length = 0;
    } else if (native.length) {
      if (changes.length || requested !== initial) fail('astra_effort_history_conflict');
    } else if (active !== previous) {
      if (!positional) fail('astra_positional_effort_unavailable');
      changes.push({ index: input.length, item: configurationUpdate(active) });
    }
    const output = { ...payload, reasoning: { ...reasoning, effort: initial } };
    if (changes.length) {
      output.input = input.slice();
      for (let i = changes.length - 1; i >= 0; i--) {
        const { index, item } = changes[i];
        output.input.splice(index, 0, item);
      }
    }
    previous = active;
    length = input.length;
    fingerprint = digest(input);
    return output;
  };
}

// Pi catches extension exceptions and sends the original payload. Terminate
// this invocation instead of silently falling through to an unsafe request.
// Native Pi already emits positional items for supporting provider variants.
// An older subscription route needs a positive capability probe before it
// can use the adapter's positional fallback.
export function registerAstraResponses(pi, { positional = process.env.DF_ASTRA_CONFIGURATION_UPDATE === '1',
  deny = () => process.exit(78) } = {}) {
  let session = createAstraSession({ positional });
  const running = new Set();
  pi.on('tool_execution_start', event => { running.add(event.toolCallId); });
  pi.on('tool_execution_end', event => { running.delete(event.toolCallId); });
  pi.on('session_start', () => { session = createAstraSession({ positional }); });
  pi.on('before_provider_request', ({ payload }, ctx) => {
    if (ctx.model?.id !== ASTRA_MODEL && payload?.model !== ASTRA_MODEL) return;
    try {
      if (!['openai-responses', 'openai-codex-responses'].includes(ctx.model?.api)) fail('astra_responses_required');
      return session(payload, { inFlight: running.size });
    } catch (error) {
      return deny(error.message);
    }
  });
}

export default function astraResponses(pi) { registerAstraResponses(pi); }
