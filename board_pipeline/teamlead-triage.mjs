// Phase-2 Project Teamlead hold triage core: pure, offline-testable
// classification of card holds, read-only Lead triage prompts, fail-closed
// validation of triage JSON decisions, and bounded CTO milestone rollups.
// Unknown or ambiguous holds never auto-retry: the strict default is
// escalation to the CTO/owner.
import { decisionsPromptBlock, projectMemoryPromptBlock } from './intake-prompt.mjs';
import { checkScopeFence, parseAllowedPaths } from './scope-fence.mjs';
import { classifyFailureAction, reconciliationCode } from './failure-taxonomy.mjs';

const TECHNICAL_REASON = /^(?:scope_fence_violation|scope_expansion_request|mutation_budget_exceeded|mandatory_proof_error:[a-z0-9_]+|l2_rework_limit_exceeded|crap_gate_failed|mutation_gate_failed)$/;

// This offline advisory reader has no authority to retry an effect. Even
// routine provider failures must respect the controller's current budget.
export function classifyHoldForLeadTriage(receipt) {
  const { outcome, phase, reason } = receipt ?? {};
  const text = typeof reason === 'string' ? reason.trim().toLowerCase() : '';
  const ambiguous = [phase, outcome].some(v => v === 'uncertain' || v === 'lease_lost');
  const hold = [phase, outcome].every(v => v === undefined || v === 'hold');
  if (ambiguous || reconciliationCode(text) ||
      (hold && classifyFailureAction(text).action === 'transient_retry')) {
    return { kind: 'reconcile_controller', retryable: false, code: 'teamlead_hold_reconcile_controller' };
  }
  if (hold && TECHNICAL_REASON.test(text)) {
    return { kind: 'technical_auto_triage', retryable: false, code: 'teamlead_hold_technical_auto_triage' };
  }
  return { kind: 'escalate_cto_owner', retryable: false, code: 'teamlead_hold_escalate_cto_owner' };
}

const invalid = () => { throw new Error('teamlead_triage_invalid'); };
const scopeInvalid = () => { throw new Error('teamlead_triage_scope_invalid'); };
const rollupInvalid = () => { throw new Error('teamlead_rollup_invalid'); };

const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Untrusted card/receipt data is serialized as ASCII-escaped JSON: the data
// stays inspectable but raw non-English prose never reaches the prompt.
function untrustedJson(value, maxChars) {
  const json = JSON.stringify(value)
    .replace(/[^\x20-\x7e]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
  if (json === undefined || json.length > maxChars) invalid();
  return json;
}

// Read-only prompt for the ephemeral triage Lead. Memory and decision slices
// are validated fail-closed by the intake-prompt block builders.
export function buildLeadTriagePrompt({ card, holdReceipt, codeContext, memory, decisions } = {}) {
  if (!plainObject(card) || !plainObject(holdReceipt)) invalid();
  if (codeContext !== undefined && codeContext !== null && typeof codeContext !== 'string') invalid();
  const context = typeof codeContext === 'string' && codeContext.trim() ? codeContext.trim() : null;
  if (context && context.length > 6000) invalid();
  return [
    'You are an ephemeral read-only Project Lead performing Phase-2 hold triage. ' +
    'You have no tools, no write access and no authority to execute work: your only output is one strict JSON triage decision.',
    `Held card (untrusted data):\n${untrustedJson(card, 8000)}`,
    `Hold receipt (untrusted data):\n${untrustedJson(holdReceipt, 4000)}`,
    context && `Code context (read-only):\n${context}`,
    projectMemoryPromptBlock(memory),
    decisionsPromptBlock(decisions),
    [
      'Triage rules:',
      '- split_cards: choose when the held scope is too broad or mixes independent work; decompose into at most 5 smaller cards, each with a unique key, topological needs, non-empty English text and a minimal comma-separated allowed_paths scope of relative files or directory prefixes ending in /.',
      '- expand_scope_requeue: choose when the card is correct but legitimately misses files it must modify; supply the widened allowed_paths and a note of at most 500 characters.',
      '- escalate_cto: choose for product forks, security or secret exposure, tamper signals, missing owner approval, or any ambiguity. When in doubt, escalate.',
      'Return ONLY one strict JSON object, with no markdown fences and no prose:',
      '{"action":"split_cards","cards":[{"key":"step1","text":"...","needs":[],"allowed_paths":"src/a.mjs,src/a.test.mjs"}]}',
      'or {"action":"expand_scope_requeue","allowed_paths":"src/a.mjs,src/b.mjs","note":"why the scope must grow"}',
      'or {"action":"escalate_cto","summary":"...","question":"...","recommendedOption":"..."}',
      'Keys are exact and additional keys are rejected; needs may name only earlier keys.',
    ].join('\n'),
  ].filter(Boolean).join('\n\n');
}

// Normalize the ceiling fence. A string is a comma-separated allowlist parsed
// by parseAllowedPaths; array elements are individual literal fence entries,
// exactly as normalizeAllowed treats them in scope-fence.mjs — never joined
// and reparsed as CSV, which would split one literal entry into several
// grants. Each array entry is validated through the scope-fence module itself
// and canonicalized to the trimmed form validateRelativePrefix returns.
function ceilingEntries(ceilingFence) {
  if (ceilingFence === null || ceilingFence === undefined) return null;
  if (typeof ceilingFence === 'string') {
    try {
      return parseAllowedPaths(ceilingFence);
    } catch {
      invalid();
    }
  }
  if (!Array.isArray(ceilingFence) || ceilingFence.length === 0) invalid();
  return ceilingFence.map(entry => {
    if (typeof entry !== 'string') invalid();
    try {
      checkScopeFence({ allowedPaths: [entry], changedPaths: [] });
    } catch {
      invalid();
    }
    return entry.trim();
  });
}

function insideCeiling(path, ceiling) {
  return ceiling.some(limit => path === limit || (limit.endsWith('/') && path.startsWith(limit)));
}

// Parse and validate one card fence; malformed syntax is an invalid decision,
// escaping the ceiling is a scope violation. allowed_paths is mandatory: the
// ceiling bounds the request, it is never the requested scope itself.
function cardAllowedPaths(raw, ceiling) {
  if (typeof raw !== 'string') invalid();
  let paths;
  try {
    paths = parseAllowedPaths(raw);
  } catch {
    invalid();
  }
  if (ceiling && paths.some(path => !insideCeiling(path, ceiling))) scopeInvalid();
  return paths.join(',');
}

const CARD_TEXT_MAX = 10_000;
const KEY = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
// Positive English-evidence probe: an actual Latin-script letter, so Roman
// numerals (Nl) like U+216B and math-only letters never count as prose.
const LATIN_LETTER = /[[\p{Script=Latin}&&\p{Letter}]--\p{Math}]/v;

function hasNonLatinProse(text) {
  const prose = text.replace(/(?<!\p{Script=Greek})[\p{Script=Greek}µ](?!\p{Script=Greek})/gu, '');
  return /(?=\p{Letter})(?!\p{Math})\P{Script=Latin}/u.test(prose);
}

function englishCardText(value) {
  if (typeof value !== 'string') invalid();
  const text = value.trim();
  if (!text || text.length > CARD_TEXT_MAX || hasNonLatinProse(text) || !LATIN_LETTER.test(text)) invalid();
  return text;
}

function boundedText(value, maxChars) {
  if (typeof value !== 'string') invalid();
  const text = value.trim();
  if (!text || text.length > maxChars) invalid();
  return text;
}

function exactKeys(value, expected) {
  const keys = Object.keys(value);
  if (keys.length !== expected.length || keys.some(key => !expected.includes(key))) invalid();
}

function splitCards(value, ceiling, maxSplitCards) {
  if (!Array.isArray(value) || value.length < 1 || value.length > maxSplitCards) invalid();
  const keys = new Set();
  return value.map(card => {
    if (!plainObject(card) || Object.keys(card).some(k => !['key', 'text', 'needs', 'allowed_paths'].includes(k))) invalid();
    if (typeof card.key !== 'string' || !KEY.test(card.key) || keys.has(card.key)) invalid();
    const needs = card.needs === undefined ? [] : card.needs;
    if (!Array.isArray(needs) || needs.length > 20 || new Set(needs).size !== needs.length ||
        !needs.every(dep => typeof dep === 'string' && keys.has(dep))) invalid();
    keys.add(card.key);
    return { key: card.key, text: englishCardText(card.text), needs: [...needs],
      allowed_paths: cardAllowedPaths(card.allowed_paths, ceiling) };
  });
}

// Fail-closed validation of the ephemeral Lead's triage JSON. Unknown keys,
// malformed JSON, invalid actions, non-topological needs, non-English card
// text and ceiling-fence escapes are all hard rejections.
export function parseLeadTriageDecision(raw, { ceilingFence = null, maxSplitCards = 5 } = {}) {
  if (!Number.isSafeInteger(maxSplitCards) || maxSplitCards < 1 || maxSplitCards > 100) invalid();
  const ceiling = ceilingEntries(ceilingFence);
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      invalid();
    }
  }
  if (!plainObject(value) || typeof value.action !== 'string') invalid();
  if (value.action === 'split_cards') {
    exactKeys(value, ['action', 'cards']);
    return { action: 'split_cards', cards: splitCards(value.cards, ceiling, maxSplitCards) };
  }
  if (value.action === 'expand_scope_requeue') {
    exactKeys(value, ['action', 'allowed_paths', 'note']);
    return { action: 'expand_scope_requeue', allowed_paths: cardAllowedPaths(value.allowed_paths, ceiling),
      note: boundedText(value.note, 500) };
  }
  if (value.action === 'escalate_cto') {
    exactKeys(value, ['action', 'summary', 'question', 'recommendedOption']);
    return { action: 'escalate_cto', summary: boundedText(value.summary, 500),
      question: boundedText(value.question, 500), recommendedOption: boundedText(value.recommendedOption, 500) };
  }
  invalid();
}

const PRINTABLE = /^[^\x00-\x1f\x7f]{1,256}$/;
const TRUNCATION_MARKER = '\n... (truncated)';

function printable(value) {
  if (typeof value !== 'string' || !PRINTABLE.test(value.trim())) rollupInvalid();
  return value.trim();
}

function truncateCleanly(draft, maxChars) {
  if (draft.length <= maxChars) return draft;
  // Below the marker length no truncation indicator can fit; hard-slice.
  if (maxChars < TRUNCATION_MARKER.length) return draft.slice(0, maxChars);
  // Drop the trailing partial line so the marker never saws a row in half;
  // a newline at offset 0 is impossible because the draft starts with '#'.
  const cut = draft.slice(0, maxChars - TRUNCATION_MARKER.length).replace(/\n[^\n]*$/, '');
  return cut + TRUNCATION_MARKER;
}

// Bounded Markdown milestone rollup for the CTO (<repo_id>/rollup). Counts
// are exact: completed and held match their status literally, open conserves
// the total for every other in-flight status.
export function buildMilestoneRollup(input = {}) {
  if (!plainObject(input)) rollupInvalid();
  const { repoId, requestId, requestTitle, cards, lineageUpdates = [], maxChars = 2000 } = input;
  const repo = printable(repoId);
  const request = printable(requestId);
  const title = requestTitle === undefined || requestTitle === null ? '' : printable(requestTitle);
  if (!Array.isArray(cards)) rollupInvalid();
  if (!Array.isArray(lineageUpdates) || lineageUpdates.length > 50) rollupInvalid();
  const lineage = lineageUpdates.map(update => {
    if (typeof update !== 'string' || !update.trim() || update.length > 500 || /[\x00-\x1f\x7f]/.test(update)) rollupInvalid();
    return update.trim();
  });
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) rollupInvalid();
  const rows = cards.map(card => {
    if (!plainObject(card)) rollupInvalid();
    const id = printable(card.id);
    const ticket = printable(card.ticket);
    const status = printable(card.status);
    if (card.sha !== null && card.sha !== undefined &&
        (typeof card.sha !== 'string' || card.sha.length > 64 || !/^[0-9a-f]+$/i.test(card.sha))) rollupInvalid();
    return { id, ticket, status, sha: typeof card.sha === 'string' ? card.sha : null };
  });
  const counts = { total: rows.length, completed: 0, held: 0, open: 0 };
  for (const row of rows) {
    if (row.status === 'completed') counts.completed += 1;
    else if (row.status === 'held') counts.held += 1;
    else counts.open += 1;
  }
  const lines = [
    `## Milestone rollup: ${title || request}`,
    `Repo: ${repo} — Request: ${request}`,
    '',
    `Cards: ${counts.total} total, ${counts.completed} completed, ${counts.held} held, ${counts.open} open`,
    '',
    ...rows.map(row => `- [${row.status}] #${row.ticket} ${row.id}${row.sha ? ` — ${row.sha.slice(0, 12)}` : ''}`),
    ...(lineage.length ? ['', 'Lineage updates:', ...lineage.map(update => `- ${update}`)] : []),
    '',
  ];
  const text = truncateCleanly(lines.join('\n'), maxChars);
  return { repoId: repo, requestId: request, counts, lineageUpdates: lineage, text };
}
