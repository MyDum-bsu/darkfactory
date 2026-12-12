// Provider completion and identity checks shared by Pi critics, arbiters
// and the tool-less project lead. Each role enforces its own tool policy.
import { ReviewDenied } from './review-evidence.mjs';
import { sumUsages } from './telemetry.mjs';

const VALID_RAW_STOP_REASONS = new Set(['completed', 'stop', 'STOP', 'end_turn']);

export function parseReviewTranscript(ndjson) {
  const events = [];
  for (const line of String(ndjson).split('\n')) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      throw new ReviewDenied('review_transcript_corrupt');
    }
  }
  const tools = new Set();
  const noteTools = (list) => {
    if (Array.isArray(list)) {
      for (const t of list) tools.add(typeof t === 'string' ? t : t?.name);
    }
  };
  const seen = [];
  const usages = [];
  let hasError = false;
  let seenSettled = false;
  let aborted = null;
  for (const event of events) {
    noteTools(event?.toolsAdded);
    noteTools(event?.message?.toolsAdded);
    if (event?.type === 'session_info') noteTools(event.data?.toolsAdded);
    if (Array.isArray(event?.messages)) {
      for (const msg of event.messages) noteTools(msg?.toolsAdded);
    }
    if (event?.type === 'error' || event?.type === 'auto_retry_end' && event.success === false) {
      hasError = true;
    }
    if (event?.type === 'agent_settled') {
      seenSettled = true;
      // Missing abort status is not proof of completion.
      aborted = event.aborted;
    }
    if (event?.type !== 'message_end') continue;
    const message = event.message ?? event.data?.message;
    if (message?.role !== 'assistant') continue;
    if (message.usage !== null && typeof message.usage === 'object' &&
        !Array.isArray(message.usage)) {
      usages.push(message.usage);
    }
    const parts = Array.isArray(message.content) ? message.content : [];
    const text = parts.filter(p => p?.type === 'text').map(p => p.text).join('\n');
    seen.push({
      provider: message.provider,
      model: message.model,
      reasoningLevel: message.thinkingLevel,
      responseModel: message.responseModel ?? message.actualModel ??
        message.usage?.responseModel ?? message.metadata?.responseModel,
      effort: message.providerThinkingLevel ?? message.reasoningEffort ??
        message.usage?.providerThinkingLevel ?? message.metadata?.reasoningEffort,
      stopReason: message.stopReason,
      rawStopReason: message.rawStopReason,
      responseId: message.responseId,
      text,
    });
  }
  if (seen.length === 0) throw new ReviewDenied('review_transcript_empty');
  const actual = seen[0];
  for (const msg of seen) {
    if (msg.provider !== actual.provider || msg.model !== actual.model ||
        (msg.responseModel !== undefined && msg.responseModel !== actual.model) ||
        (actual.responseModel !== undefined && msg.responseModel !== undefined &&
          msg.responseModel !== actual.responseModel)) {
      throw new ReviewDenied('review_model_mismatch');
    }
    if (msg.reasoningLevel !== actual.reasoningLevel ||
        (msg.effort !== undefined && msg.effort !== actual.reasoningLevel)) {
      throw new ReviewDenied('review_effort_mismatch');
    }
  }
  const last = seen.at(-1);
  const toolsAdded = tools.size ? [...tools] : null;
  if (hasError || !seenSettled || aborted !== false || last.stopReason !== 'stop' ||
      (last.rawStopReason !== undefined && !VALID_RAW_STOP_REASONS.has(last.rawStopReason)) ||
      !last.text.trim()) {
    throw new ReviewDenied('review_incomplete_turn');
  }
  return {
    actual: { provider: actual.provider, model: actual.model,
      reasoningLevel: actual.reasoningLevel },
    seen, toolsAdded, finalText: last.text, responseId: last.responseId, events,
    usage: sumUsages(usages),
  };
}
