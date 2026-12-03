import { DatabaseSync } from 'node:sqlite';
import { dirname } from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import { inside } from './fs-safe.mjs';
import { openSqliteLedgerJournal } from './decision-ledger.mjs';
import { readActiveUnifiedRows } from './unified-ledger.mjs';

export const ALWAYS_OWNER = 'ALWAYS_OWNER';
const OUTCOMES = new Set(['RESOLVED', 'INVALID_QUESTION', 'NEW']);
const MODES = new Set(['shadow', 'live']);
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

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

const normalized = text => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ');
export function alwaysOwnerGate(text) {
  const input = normalized(text);
  return ownerGates.find(([, pattern]) => pattern.test(input))?.[0] ?? null;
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

async function ledgerBoundary(dbPath, worktree) {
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
  for (const [gram, n] of v) v.set(gram, n / norm);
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
      insert.run(i + 1, row.topic, row.decision);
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
  if (!verbatimQuote.trim() || !UUID.test(row.id ?? '') || !validApprovalDate(row.approved_at)) return null;
  const sources = rows.filter(candidate => candidate.id === row.id);
  if (sources.length !== 1 || sources[0] !== row || sources[0].decision !== verbatimQuote) return null;
  return { verbatim_quote: verbatimQuote, source_id: row.id, date: row.approved_at };
}

/** Answer a product question only from an exact, active owner decision.
 * The result union is strict: RESOLVED, INVALID_QUESTION, or NEW. `shadow`
 * is the default mode and means the strict answer is advisory evidence only;
 * automation must explicitly use `live` before treating RESOLVED as authority.
 * Every RESOLVED citation is verified against the authoritative journal rows
 * in this process; any verification failure downgrades fail-closed to NEW.
 */
export async function judgeOwnerQuestion({ kind, prompt, evidence = '', context = '', projectId,
  principal, dbPath, worktree, mode = 'shadow' } = {}) {
  if (!MODES.has(mode)) return invalid(mode, 'invalid_mode');
  if (kind !== 'product') return invalid(mode, 'invalid_kind');
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 260) return invalid(mode, 'invalid_prompt');
  if (typeof evidence !== 'string') return invalid(mode, 'invalid_evidence');
  if (typeof context !== 'string') return invalid(mode, 'invalid_context');

  const input = `${projectId ?? ''} ${context} ${prompt} ${evidence}`;
  const inputGate = alwaysOwnerGate(input);
  if (inputGate) return alwaysOwner(mode, inputGate);
  if (!dbPath || typeof dbPath !== 'string' || !principal || typeof principal !== 'string') {
    return fresh(mode, 'no_owner_citation');
  }
  try {
    if (!await ledgerBoundary(dbPath, worktree)) return fresh(mode, 'untrusted_ledger');
    const rows = readActiveUnifiedRows(dbPath).filter(row => row.scope === 'global' ||
      (projectId && row.scope === `project:${projectId}`));
    const row = hybridSearch(rows, prompt).find(candidate => candidate.topic.trim() === prompt.trim());
    // An equally applicable decision outside the retrieval window is still a conflict.
    if (!row || rows.some(candidate => candidate !== row && candidate.topic.trim() === row.topic.trim())) {
      return fresh(mode, 'no_unique_match');
    }
    if (row.applicability === 'always_owner') return alwaysOwner(mode, 'decision_applicability');
    const rowGate = alwaysOwnerGate(`${row.decision} ${row.applicability} ${row.rationale}`);
    if (rowGate) return alwaysOwner(mode, rowGate);
    if (!['reversible', 'matching'].includes(row.applicability) || row.approved_by !== principal) {
      return fresh(mode, 'no_owner_citation');
    }
    const citation = verifiedCitation(row, rows);
    if (!citation) return fresh(mode, 'citation_unverified');
    return { outcome: 'RESOLVED', mode, citation };
  } catch {
    return fresh(mode, 'ledger_unavailable');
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
