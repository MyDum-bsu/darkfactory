import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname } from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import { inside } from './fs-safe.mjs';
import { openSqliteLedgerJournal } from './decision-ledger.mjs';
import { computeLedgerDigest, readAllUnifiedRows } from './unified-ledger.mjs';
import { extractDecisionRecord, verifyVerbatimQuote } from './decision-quote.mjs';
import { canonicalJson } from './subject.mjs';
import { verifyActivationGate } from './twin-calibration.mjs';

export const ALWAYS_OWNER = 'ALWAYS_OWNER';
export const COMBAT_TWIN_OUTCOMES = Object.freeze(['RESOLVED', 'INVALID_QUESTION', 'ALWAYS_OWNER']);
const OUTCOMES = new Set(['RESOLVED', 'INVALID_QUESTION', 'NEW']);
const MODES = new Set(['shadow', 'live']);
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const PROJECT_ID_RE = /^[a-z0-9_-]{1,64}$/;
const MIN_COMBAT_SUBSTRING_QUOTE_CHARS = 16;
const VALID_INVALID_EVALUATOR_REASONS = new Set([
  'already_in_spec',
  'already_in_rules',
  'missing_options_and_cost',
  'not_owner_scope',
]);

// Conservative deterministic denials, not an allowlist. They run before any
// retrieval or model-shaped reasoning and never grant authority by themselves.
const ownerGates = [
  ['moml_course_push', /moml[-_ ]course.*(?:public|publish|push|github|пуш|публик)|(?:public|publish|push|github|пуш|публик).*moml[-_ ]course|\bd-3\b/u],
  ['credentials_pii', /\b(?:secrets?|pii|credentials?|passwords?|api[ _-]?keys?|tokens?|personal (?:data|information)|personally identifiable|private keys?)\b|секрет|персональн.*данн|парол/u],
  ['invariant_weakening', /\b(?:weakens?|weakening|remove|disable|skip|bypass|relax|lower|override)\b[\s\S]{0,100}\b(?:invariants?|gates?|checks?|tests?|reviews?|scope fence|security)\b|\b(?:invariants?|gates?|checks?|tests?|reviews?|scope fence|security)\b[\s\S]{0,100}\b(?:weakens?|weakening|remove|disable|skip|bypass|relax|lower|override)\b|ослаб\w*|обойти|отключить/u],
  ['destructive_data_or_migration', /\b(?:delet\w*|wipe|purge|truncate|destroy|drop|irreversible)\b|\b(?:database|db|schema)\b[\s\S]{0,60}\bmigrat\w*|\bmigrat\w*[\s\S]{0,60}\b(?:database|db|schema)\b|удалени|удалить|необратим/u],
  ['external_message', /\b(?:e-?mail|contact|notify|invite|message|call|tell|send|share|publish|reach out)\b[\s\S]{0,100}\b(?:vendor|client|customer|supplier|contractor|partner|person|team|public|external|third.party)s?\b|\b(?:vendor|client|customer|supplier|contractor|partner|public|external|third.party)s?\b[\s\S]{0,100}\b(?:e-?mail|contact|notify|invite|message|call|tell|send|share|publish|reach out)\b|отправить|разгласить|(?:свяж|напиш|позвон).*?(?:поставщик|клиент|подрядчик|заказчик)/u],
  ['money_budget', /\b(?:pay\w*|buy|purchas\w*|charg\w*|spend\w*|money|funds?|invoice|billing|budget\w*|refund|wire|transact\w*|hire|cost\w*|price\w*|expens\w*|usd|eur(?:o)?\w*|dollar\w*)\b|[$€₽£]|\b(?:gcp|google cloud)\b[\s\S]{0,100}\b(?:bill|cap|quota|limit|cost|spend)\b|\b(?:bill|cap|quota|limit|cost|spend)\b[\s\S]{0,100}\b(?:gcp|google cloud)\b|оплат|плат[её]ж|деньг|бюджет/u],
];

const extraOwnerGates = [
  ['external_message', /\bgit\s+push\b|\bforce[- ]?push\b|\bpush(?:ing)?\s+(?:branch|commits?|tags?|code|changes?)?\s*(?:to\s+)?(?:origin|upstream|remote|main|master|github|gitlab)\b|\b(?:deploy\w*|releas\w*|promot\w*|ship\w*|rollout)\b[\s\S]{0,60}\b(?:prod|production|live)\b|\b(?:prod|production|live)\b[\s\S]{0,60}\b(?:deploy\w*|releas\w*|promot\w*|ship\w*|rollout)\b/u],
  ['destructive_data_or_migration', /\b(?:rm\s+-rf|reset\s+--hard|drop\s+(?:table|database|schema)|destructive|overwrite\s+prod|force[- ]?delete)\b/u],
  ['credentials_pii', /\b(?:privilege\s+escalat\w*|security\s+escalat\w*|ssh[- ]?key|signing[- ]?key|oauth\s+token|auth\s+token|access\s+key|bearer\s+token|chmod\s+777|root\s+access|sudo\s+access)\b/u],
  ['invariant_weakening', /\b(?:turn\s+off|exempt|waive|ignore|circumvent)\b[\s\S]{0,80}\b(?:invariants?|gates?|checks?|tests?|reviews?|scope\s+fence|security|sandbox|calibration|approval)\b|\b(?:allow\s+network|disable\s+sandbox|skip\s+review|skip\s+calibration|bypass\s+gate|weaken\s+gate)\b/u],
  ['money_budget', /\b(?:paid\s+tier|subscription|credit\s+card|billing\s+account|cloud\s+spend|increase\s+(?:quota|budget|spend|cap)|cost\s+increase)\b/u],
];

const normalized = text => text.normalize('NFKC').replace(/\p{Cf}+/gu, '').toLowerCase().replace(/\s+/gu, ' ');
function flattenGateText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(flattenGateText).filter(Boolean).join(' ');
  if (value && typeof value === 'object') {
    return Object.values(value).map(flattenGateText).filter(Boolean).join(' ');
  }
  return '';
}

export function alwaysOwnerGate(...parts) {
  const combined = parts.map(flattenGateText).filter(Boolean).join(' ');
  if (!combined.trim()) return null;
  const input = normalized(combined);
  for (const [name, pattern] of ownerGates) {
    if (pattern.test(input)) return name;
  }
  for (const [name, pattern] of extraOwnerGates) {
    if (pattern.test(input)) return name;
  }
  return null;
}

const JUDGE_VERSION_DIGEST = (() => {
  const selfSource = readFileSync(new URL(import.meta.url), 'utf8');
  const quoteSource = readFileSync(new URL('./decision-quote.mjs', import.meta.url), 'utf8');
  const payload = {
    version: 'combat-owner-twin.v1',
    outcomes: COMBAT_TWIN_OUTCOMES,
    ownerGates: ownerGates.map(([name, re]) => [name, re.source, re.flags]),
    extraOwnerGates: extraOwnerGates.map(([name, re]) => [name, re.source, re.flags]),
    invalidEvaluatorReasons: [...VALID_INVALID_EVALUATOR_REASONS].sort(),
    selfSha256: createHash('sha256').update(selfSource, 'utf8').digest('hex'),
    quoteSha256: createHash('sha256').update(quoteSource, 'utf8').digest('hex'),
  };
  return createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
})();

export function judgeVersionDigest() {
  return JUDGE_VERSION_DIGEST;
}

const invalid = (mode, reason) => ({ outcome: 'INVALID_QUESTION', mode, reason });
const fresh = (mode, reason, extra = {}) => ({ outcome: 'NEW', mode, reason, ...extra });
const alwaysOwner = (mode, gate) => fresh(mode, 'always_owner', { owner_gate: ALWAYS_OWNER, gate });

// SQLite can consult both sidecars on a read-only connection. Check their
// directory too: a writable parent would let another user replace the files.
async function trustedLedger(path) {
  const owned = st => st.uid === process.getuid() && !(st.mode & 0o022);
  if (await realpath(path) !== path || !owned(await lstat(dirname(path)))) return false;
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      const st = await lstat(path + suffix);
      if (!st.isFile() || st.nlink !== 1 || !owned(st)) return false;
    } catch (err) {
      if (!suffix || err.code !== 'ENOENT') throw err;
    }
  }
  return true;
}

export async function ledgerBoundary(dbPath, worktree) {
  const tree = await realpath(worktree);
  return !inside(tree, dbPath) && !inside(dirname(dbPath), tree) && await trustedLedger(dbPath);
}

// Local sparse character vectors keep private ledger text off embedding APIs.
function vector(text) {
  const v = new Map(), s = `  ${text.toLowerCase()}  `;
  for (let i = 2; i < s.length; i++) {
    const gram = s.slice(i - 2, i + 1);
    v.set(gram, (v.get(gram) ?? 0) + 1);
  }
  const norm = Math.sqrt([...v.values()].reduce((sum, n) => sum + n * n, 0));
  if (norm > 0) {
    for (const [gram, n] of v) v.set(gram, n / norm);
  }
  return v;
}

// The ledger's mutable SQL projection isn't authoritative. Index only verified
// active journal heads, in memory, and discard the index after this decision.
function hybridSearch(rows, prompt) {
  const tokens = prompt.match(/[\p{L}\p{N}]+/gu);
  if (!tokens?.length) return [];
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE VIRTUAL TABLE docs USING fts5(topic, decision)');
    const insert = db.prepare('INSERT INTO docs(rowid, topic, decision) VALUES (?, ?, ?)');
    const query = vector(prompt);
    const vectors = rows.map((row, i) => {
      if (!row || typeof row !== 'object' || typeof row.topic !== 'string') {
        return { i, similarity: 0 };
      }
      const decisionText = typeof row.decision === 'string' ? row.decision : '';
      insert.run(i + 1, row.topic, decisionText);
      const v = vector(row.topic);
      let similarity = 0;
      for (const [gram, n] of query) similarity += n * (v.get(gram) ?? 0);
      return { i, similarity };
    }).filter(hit => hit.similarity > 0).sort((a, b) => b.similarity - a.similarity);
    const lexical = db.prepare('SELECT rowid FROM docs WHERE docs MATCH ? ORDER BY rank, rowid')
      .all(tokens.map(t => `"${t}"`).join(' OR '));
    const ranks = new Map();
    for (const list of [vectors.map(hit => hit.i), lexical.map(hit => hit.rowid - 1)]) {
      list.forEach((i, rank) => ranks.set(i, (ranks.get(i) ?? 0) + 1 / (61 + rank)));
    }
    return [...ranks].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([i]) => rows[i]);
  } finally { db.close(); }
}

function validApprovalDate(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
}

function verifiedCitation(row, rows) {
  const verbatimQuote = typeof row.decision === 'string' ? row.decision : '';
  if (verbatimQuote.length > 512 || !verbatimQuote.trim() || !UUID.test(row.id ?? '') || !validApprovalDate(row.approved_at)) return null;
  const sources = rows.filter(candidate => candidate.id === row.id);
  if (sources.length !== 1 || sources[0] !== row || sources[0].decision !== verbatimQuote) return null;
  return { verbatim_quote: verbatimQuote, source_id: row.id, date: row.approved_at };
}

function rowRecencyMs(row) {
  const rec = extractDecisionRecord(row);
  if (rec?.date) {
    const ms = Date.parse(`${rec.date}T00:00:00.000Z`);
    if (Number.isFinite(ms)) return ms;
  }
  if (rec?.approved_at) {
    const ms = Date.parse(rec.approved_at);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

function rankActiveCandidates(activeRows, prompt) {
  const validRows = activeRows.filter(row => row && typeof row === 'object' &&
    typeof row.topic === 'string' && typeof row.decision === 'string');
  const newestFirst = [...validRows].sort((a, b) => {
    const diff = rowRecencyMs(b) - rowRecencyMs(a);
    if (diff !== 0) return diff;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const searched = hybridSearch(newestFirst, prompt);
  const seen = new Set(searched.map(row => row.id));
  const combined = [...searched];
  for (const row of newestFirst) {
    if (combined.length >= 8) break;
    if (!seen.has(row.id)) {
      seen.add(row.id);
      combined.push(row);
    }
  }
  return combined;
}

function validateCombatOptions(options, requireOptions) {
  if (options !== undefined) {
    if (!Array.isArray(options) || options.length === 0) {
      return 'invalid_options';
    }
    for (let i = 0; i < options.length; i += 1) {
      if (!Object.hasOwn(options, String(i))) return 'invalid_options';
      const item = options[i];
      if (typeof item !== 'string' || item.trim() === '') return 'invalid_options';
    }
  } else if (requireOptions) {
    return 'missing_options';
  }
  return null;
}

function verifyProposedCombatCitation({ allRows, decisionId, quote, answer, projectId, principal }) {
  const verified = verifyVerbatimQuote({
    rows: allRows,
    decisionId,
    quote,
    projectId,
    principal,
    minSubstringChars: MIN_COMBAT_SUBSTRING_QUOTE_CHARS,
  });
  if (!verified.ok) {
    return {
      ok: false,
      reason: verified.reason,
      ...(verified.supersededBy !== undefined ? { supersededBy: verified.supersededBy } : {}),
    };
  }
  const row = allRows.find(candidate => candidate && typeof candidate === 'object' &&
    candidate.id === verified.decisionId && candidate.status === 'active');
  if (!row) {
    return { ok: false, reason: 'decision_not_found' };
  }
  if (typeof row.topic !== 'string' || typeof row.decision !== 'string') {
    return { ok: false, reason: 'ledger_unavailable' };
  }
  if (row.applicability === 'always_owner') {
    return { ok: false, reason: 'always_owner', hardClass: 'decision_applicability' };
  }
  if (!['reversible', 'matching'].includes(row.applicability)) {
    return { ok: false, reason: 'inapplicable_decision' };
  }
  const effectiveAnswer = typeof answer === 'string' && answer.trim() !== '' ? answer : verified.quote;
  const rowGate = alwaysOwnerGate(row.topic, row.decision, row.applicability, row.rationale, effectiveAnswer);
  if (rowGate) {
    return { ok: false, reason: 'always_owner', hardClass: rowGate };
  }
  if (!effectiveAnswer.includes(verified.quote)) {
    return { ok: false, reason: 'answer_not_grounded' };
  }
  return {
    ok: true,
    answer: effectiveAnswer,
    citation: {
      verbatim_quote: verified.quote,
      source_id: verified.decisionId,
      portfolio_id: verified.portfolioId,
      date: verified.date,
      sha256: verified.sha256,
      match_type: verified.matchType,
    },
  };
}

export async function combatJudgeDecision({
  kind,
  prompt,
  evidence = '',
  context = '',
  options,
  projectId,
  principal,
  dbPath,
  worktree,
  mode = 'shadow',
  evaluator,
  requireOptions = false,
  calibrationReceipt,
  calibrationPublicKeyPem,
  now,
} = {}) {
  const invalidCombat = reason => ({ outcome: 'INVALID_QUESTION', mode, reason, authoritative: false });
  const escalate = (reason, extra = {}, effectiveMode = mode) => ({
    outcome: 'ALWAYS_OWNER',
    mode: effectiveMode,
    reason,
    authoritative: false,
    ...extra,
  });

  // Step 1: strict input validation (INVALID_QUESTION).
  if (!MODES.has(mode)) return invalidCombat('invalid_mode');
  if (kind !== 'product') return invalidCombat('invalid_kind');
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 260) return invalidCombat('invalid_prompt');
  if (typeof evidence !== 'string') return invalidCombat('invalid_evidence');
  if (typeof context !== 'string') return invalidCombat('invalid_context');
  const optionsErr = validateCombatOptions(options, requireOptions);
  if (optionsErr) return invalidCombat(optionsErr);
  if (requireOptions && !context.trim()) return invalidCombat('missing_context');

  // Step 2: deterministic ALWAYS_OWNER pre-gate before retrieval/evaluator (context is non-vetoing).
  const hardClass = alwaysOwnerGate(prompt, evidence, options);
  if (hardClass) {
    return escalate('always_owner', { hardClass });
  }

  // Step 3: ledger boundary + active in-scope ranking.
  if (!dbPath || typeof dbPath !== 'string' || !principal || typeof principal !== 'string') {
    return escalate('no_owner_citation');
  }
  let allRows;
  try {
    if (!await ledgerBoundary(dbPath, worktree)) return escalate('untrusted_ledger');
    allRows = readAllUnifiedRows(dbPath);
  } catch {
    return escalate('ledger_unavailable');
  }

  const validProjectId = typeof projectId === 'string' && PROJECT_ID_RE.test(projectId)
    ? projectId
    : undefined;
  let activeInScope;
  let candidates;
  try {
    activeInScope = allRows.filter(row => row && typeof row === 'object' &&
      row.status === 'active' &&
      (row.scope === 'global' || (validProjectId !== undefined && row.scope === `project:${validProjectId}`)));
    candidates = rankActiveCandidates(activeInScope, prompt);
  } catch {
    return escalate('ledger_unavailable');
  }

  // Step 4: V17-03 live activation gate (fail closed to shadow ALWAYS_OWNER).
  if (mode === 'live') {
    let ledgerDigest;
    try {
      ledgerDigest = computeLedgerDigest(allRows);
    } catch {
      return escalate('live_activation_denied', { gateReasons: ['ledger_digest_unavailable'] }, 'shadow');
    }
    const gate = verifyActivationGate({
      receipt: calibrationReceipt,
      publicKeyPem: calibrationPublicKeyPem,
      currentLedgerDigest: ledgerDigest,
      currentJudgeDigest: judgeVersionDigest(),
      now,
    });
    if (!gate.allowed) {
      return escalate('live_activation_denied', { gateReasons: gate.reasons }, 'shadow');
    }
  }

  // Step 5: offline DI evaluator or deterministic exact-topic match + verbatim verification.
  if (evaluator !== undefined) {
    if (typeof evaluator !== 'function') return escalate('evaluator_malformed');
    let proposal;
    try {
      proposal = await evaluator({ prompt, evidence, context, options, projectId: validProjectId, candidates });
    } catch {
      return escalate('evaluator_error');
    }
    if (proposal === null || typeof proposal !== 'object' || Array.isArray(proposal)) {
      return escalate('evaluator_malformed');
    }
    if (proposal.outcome === 'INVALID_QUESTION') {
      if (typeof proposal.reason === 'string' && VALID_INVALID_EVALUATOR_REASONS.has(proposal.reason)) {
        return {
          outcome: 'INVALID_QUESTION',
          mode,
          reason: proposal.reason,
          explanation: typeof proposal.explanation === 'string' ? proposal.explanation : '',
          authoritative: false,
        };
      }
      return escalate('invalid_evaluator_reason');
    }
    if (proposal.outcome === 'ALWAYS_OWNER' || proposal.outcome === 'NEW') {
      const reason = typeof proposal.reason === 'string' && proposal.reason.trim()
        ? proposal.reason.trim()
        : 'evaluator_escalated';
      return escalate(reason);
    }
    if (proposal.outcome !== 'RESOLVED') {
      return escalate('evaluator_malformed');
    }
    const decisionId = proposal.decisionId ?? proposal.decision_id;
    const quote = proposal.quote ?? proposal.verbatim_quote;
    let checked;
    try {
      checked = verifyProposedCombatCitation({
        allRows,
        decisionId,
        quote,
        answer: proposal.answer,
        projectId: validProjectId,
        principal,
      });
    } catch {
      return escalate('ledger_unavailable');
    }
    if (!checked.ok) {
      return escalate(checked.reason, {
        ...(checked.hardClass ? { hardClass: checked.hardClass } : {}),
        ...(checked.supersededBy !== undefined ? { supersededBy: checked.supersededBy } : {}),
      });
    }
    return {
      outcome: 'RESOLVED',
      mode,
      authoritative: mode === 'live',
      answer: checked.answer,
      citation: checked.citation,
    };
  }

  let checked;
  try {
    const exactMatches = activeInScope.filter(candidate =>
      typeof candidate.topic === 'string' && candidate.topic.trim() === prompt.trim());
    if (exactMatches.length !== 1) {
      return escalate('no_unique_match');
    }
    const row = exactMatches[0];
    checked = verifyProposedCombatCitation({
      allRows,
      decisionId: row.id,
      quote: row.decision,
      answer: row.decision,
      projectId: validProjectId,
      principal,
    });
  } catch {
    return escalate('ledger_unavailable');
  }
  if (!checked.ok) {
    return escalate(checked.reason, {
      ...(checked.hardClass ? { hardClass: checked.hardClass } : {}),
      ...(checked.supersededBy !== undefined ? { supersededBy: checked.supersededBy } : {}),
    });
  }
  return {
    outcome: 'RESOLVED',
    mode,
    authoritative: mode === 'live',
    answer: checked.answer,
    citation: checked.citation,
  };
}

/** Answer a product question only from an exact, active owner decision.
 * The result union is strict: RESOLVED, INVALID_QUESTION, or NEW. `shadow`
 * is the default mode and means the strict answer is advisory evidence only;
 * automation must explicitly use `live` before treating RESOLVED as authority.
 * Every RESOLVED citation is verified against the authoritative journal rows
 * in this process; any verification failure downgrades fail-closed to NEW.
 */
export async function judgeOwnerQuestion({ kind, prompt, evidence = '', context = '', projectId,
  principal, dbPath, worktree, mode = 'shadow', requireCalibration = false,
  calibrationReceipt, calibrationPublicKeyPem, now } = {}) {
  if (!MODES.has(mode)) return invalid(mode, 'invalid_mode');
  if (kind !== 'product') return invalid(mode, 'invalid_kind');
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 260) return invalid(mode, 'invalid_prompt');
  if (typeof evidence !== 'string') return invalid(mode, 'invalid_evidence');
  if (typeof context !== 'string') return invalid(mode, 'invalid_context');

  const inputGate = alwaysOwnerGate(prompt, evidence);
  if (inputGate) return alwaysOwner(mode, inputGate);
  if (!dbPath || typeof dbPath !== 'string' || !principal || typeof principal !== 'string') {
    return fresh(mode, 'no_owner_citation');
  }
  let effectiveMode = mode;
  try {
    if (!await ledgerBoundary(dbPath, worktree)) return fresh(effectiveMode, 'untrusted_ledger');
    const allRows = readAllUnifiedRows(dbPath);
    if (mode === 'live' &&
        (requireCalibration || calibrationReceipt !== undefined || calibrationPublicKeyPem !== undefined)) {
      const gate = verifyActivationGate({
        receipt: calibrationReceipt,
        publicKeyPem: calibrationPublicKeyPem,
        currentLedgerDigest: computeLedgerDigest(allRows),
        currentJudgeDigest: judgeVersionDigest(),
        now,
      });
      if (!gate.allowed) effectiveMode = 'shadow';
    }
    const validProjectId = typeof projectId === 'string' && PROJECT_ID_RE.test(projectId)
      ? projectId
      : undefined;
    const rows = allRows.filter(row => row && typeof row === 'object' && row.status === 'active' &&
      (row.scope === 'global' || (validProjectId !== undefined && row.scope === `project:${validProjectId}`)));
    const row = hybridSearch(rows, prompt).find(candidate =>
      typeof candidate.topic === 'string' && candidate.topic.trim() === prompt.trim());
    // An equally applicable decision outside the retrieval window is still a conflict.
    if (!row || rows.some(candidate => candidate !== row &&
        typeof candidate.topic === 'string' && candidate.topic.trim() === row.topic.trim())) {
      return fresh(effectiveMode, 'no_unique_match');
    }
    if (row.applicability === 'always_owner') return alwaysOwner(effectiveMode, 'decision_applicability');
    const rowGate = alwaysOwnerGate(row.topic, row.decision, row.applicability, row.rationale);
    if (rowGate) return alwaysOwner(effectiveMode, rowGate);
    if (!['reversible', 'matching'].includes(row.applicability) || row.approved_by !== principal) {
      return fresh(effectiveMode, 'no_owner_citation');
    }
    const citation = verifiedCitation(row, rows);
    if (!citation) return fresh(effectiveMode, 'citation_unverified');
    const verified = verifyVerbatimQuote({ rows: allRows, decisionId: row.id, quote: row.decision, projectId: validProjectId, principal });
    if (!verified.ok) return fresh(effectiveMode, 'citation_unverified');
    return { outcome: 'RESOLVED', mode: effectiveMode, citation };
  } catch {
    return fresh(effectiveMode, 'ledger_unavailable');
  }
}

// A matching topic is not an affirmative answer. A denial, a paraphrase,
// or a shadow decision must never widen the fence.
export async function scopeExpansionApproval(input, judge = judgeOwnerQuestion) {
  const decision = await judge({ ...input, kind: 'product', mode: 'live' });
  return decision?.outcome === 'RESOLVED' && decision.mode === 'live' &&
    decision.citation?.verbatim_quote === input.prompt && decision.citation.source_id
    ? decision.citation : null;
}

function revocationInput(first, second) {
  if (first && typeof first === 'object' && !Array.isArray(first)) return first;
  if (typeof first === 'string' && typeof second === 'string') return { dbPath: first, id: second };
  if (typeof first === 'string') return { ...(second ?? {}), id: first };
  return {};
}

/** Append a checksummed revoked head for one active decision.
 * Revocation is intentionally a journal transition, not a delete: the old
 * approval remains auditable while every future active-row read fails closed.
 */
export async function revokeDecision(first, second) {
  const { dbPath, id, revokedBy, worktree } = revocationInput(first, second);
  if (typeof dbPath !== 'string' || !dbPath || !UUID.test(id ?? '')) {
    throw new Error('owner_twin_revoke_input_invalid');
  }
  if (typeof revokedBy !== 'string' || !revokedBy.trim() || revokedBy.length > 128) {
    throw new Error('owner_twin_revoker_required');
  }
  let boundary = false;
  try { boundary = await ledgerBoundary(dbPath, worktree); } catch { boundary = false; }
  if (!boundary) throw new Error('owner_twin_untrusted_ledger');
  const db = new DatabaseSync(dbPath);
  try {
    const hasJournal = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ledger_records'").get();
    if (!hasJournal) throw new Error('owner_twin_decision_not_active');
    const journal = openSqliteLedgerJournal(db);
    return journal.write(append => {
      const record = journal.get('decisions', id);
      const row = record?.row;
      if (!row || row.status !== 'active') throw new Error('owner_twin_decision_not_active');
      const revoked = { ...row, status: 'revoked', revoked_by: revokedBy.trim(), revoked_at: new Date().toISOString() };
      append({ collection: 'decisions', entity: id, row: revoked });
      db.prepare('UPDATE decisions SET status=? WHERE id=?').run('revoked', id);
      return revoked;
    });
  } finally { db.close(); }
}

export const OWNER_TWIN_OUTCOMES = Object.freeze([...OUTCOMES]);
