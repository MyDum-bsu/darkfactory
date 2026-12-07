// Deterministic verbatim quote verifier and latest-amendment resolver for the
// Unified Owner Decision Ledger. Rejects paraphrased, hallucinated, revoked,
// superseded, out-of-scope, ambiguous, cyclic, or digest-corrupted citations
// fail-closed without any whitespace, case, or Unicode relaxation.

import { createHash } from 'node:crypto';
import { readAllUnifiedRows } from './unified-ledger.mjs';

const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PORTFOLIO_ID_RE = /^d-(\d+)$/i;
const PROJECT_ID_RE = /^[a-z0-9_-]{1,64}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_QUOTE_CHARS = 4000;

const STATUS_REASONS = Object.freeze({
  not_found: 'decision_not_found',
  revoked: 'decision_revoked',
  ambiguous: 'decision_ambiguous',
  cycle: 'supersede_cycle',
  corrupt: 'digest_mismatch',
});

function cleanStr(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function idKey(id) {
  return UUID_RE.test(id) ? id.toLowerCase() : id;
}

function normalizePortfolioId(value) {
  const cleaned = cleanStr(value);
  if (cleaned === null) return null;
  const match = PORTFOLIO_ID_RE.exec(cleaned);
  return match ? `D-${match[1]}` : null;
}

function normalizeSupersedesRef(value) {
  const cleaned = cleanStr(value);
  if (cleaned === null) return null;
  return normalizePortfolioId(cleaned) ?? idKey(cleaned);
}

function parseProvenance(rationale) {
  const cleaned = cleanStr(rationale);
  if (!cleaned?.startsWith('{')) return null;
  try {
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

function isScopeAllowed(scope, projectId) {
  return scope === 'global' ||
    (typeof projectId === 'string' && PROJECT_ID_RE.test(projectId) && scope === `project:${projectId}`);
}

function parseDateMs(value) {
  if (!value || !ISO_DATE_RE.test(value)) return null;
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(ms) ? ms : null;
}

function parseApprovedMs(value) {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function compareNums(left, right) {
  return left > right ? 1 : left < right ? -1 : 0;
}

function compareRecency(left, right) {
  const dateLeft = parseDateMs(left.date);
  const dateRight = parseDateMs(right.date);
  if (dateLeft !== null && dateRight !== null && dateLeft !== dateRight) {
    return compareNums(dateLeft, dateRight);
  }
  const approvedLeft = parseApprovedMs(left.approved_at);
  const approvedRight = parseApprovedMs(right.approved_at);
  if (approvedLeft !== null && approvedRight !== null) {
    return compareNums(approvedLeft, approvedRight);
  }
  return 0;
}

function pickNewestRecord(candidates) {
  const best = candidates.find(cand => candidates.every(other => other === cand || compareRecency(cand, other) > 0));
  return best ? { ok: true, record: best } : { ok: false };
}

export function decisionTextSha256(text) {
  if (typeof text !== 'string') throw new TypeError('decision_text_invalid');
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function extractDecisionRecord(row) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return null;
  const prov = parseProvenance(row.rationale);
  const hasText = typeof row.decision === 'string';
  const text = hasText ? row.decision : '';
  const sha256 = hasText ? decisionTextSha256(text) : null;
  const rawStored = prov?.sha256 ?? null;
  const stored_sha256 = rawStored === null ? null : String(rawStored);
  const digest_ok = hasText && (rawStored === null || rawStored === sha256);
  return {
    id: cleanStr(row.id),
    portfolio_id: normalizePortfolioId(prov?.portfolio_id ?? row.portfolio_id),
    date: cleanStr(prov?.date) ?? cleanStr(row.date),
    scope: cleanStr(row.scope),
    applicability: row.applicability ?? '',
    supersedes: normalizeSupersedesRef(prov?.supersedes ?? row.supersedes),
    superseded_by: cleanStr(row.superseded_by),
    status: cleanStr(row.status),
    text,
    sha256,
    stored_sha256,
    digest_ok,
    approved_at: cleanStr(row.approved_at),
    approved_by: cleanStr(row.approved_by),
  };
}

function indexRecords(rows) {
  const records = [];
  const byId = new Map();
  const duplicateIds = new Set();
  for (const row of rows) {
    const rec = extractDecisionRecord(row);
    if (rec?.id) {
      records.push(rec);
      const key = idKey(rec.id);
      if (byId.has(key)) duplicateIds.add(key);
      else byId.set(key, rec);
    }
  }
  return { records, byId, duplicateIds };
}

function matchesSupersedesTarget(candidate, target) {
  if (candidate === target || candidate.supersedes === null) return false;
  if (candidate.supersedes === idKey(target.id)) return true;
  if (target.portfolio_id === null || candidate.supersedes !== target.portfolio_id) return false;
  return candidate.portfolio_id !== target.portfolio_id || compareRecency(candidate, target) > 0;
}

function findSupersedingStep(cur, records, byId, duplicateIds, scopeMatches) {
  if (cur.superseded_by !== null) {
    const refKey = idKey(cur.superseded_by);
    if (duplicateIds.has(refKey)) return { kind: 'ambiguous' };
    const next = byId.get(refKey);
    return next ? { kind: 'next', record: next } : { kind: 'dangling', ref: cur.superseded_by };
  }
  const viaMeta = records.filter(r => scopeMatches(r) && matchesSupersedesTarget(r, cur));
  if (viaMeta.length === 1) return { kind: 'next', record: viaMeta[0] };
  if (viaMeta.length > 1) {
    const activeMeta = viaMeta.filter(r => r.status === 'active');
    return activeMeta.length === 1 ? { kind: 'next', record: activeMeta[0] } : { kind: 'ambiguous' };
  }
  if (cur.portfolio_id !== null) {
    const peers = records.filter(r => r !== cur && r.status === 'active' &&
      r.portfolio_id === cur.portfolio_id && scopeMatches(r));
    if (peers.length > 0) {
      const group = cur.status === 'active' ? [cur, ...peers] : peers;
      const picked = pickNewestRecord(group);
      if (!picked.ok) return { kind: 'ambiguous' };
      if (picked.record !== cur && (cur.status === 'superseded' || compareRecency(picked.record, cur) > 0)) {
        return { kind: 'next', record: picked.record };
      }
    }
  }
  return { kind: 'none' };
}

function selectPortfolioStart(records, portfolioId, projectId) {
  const all = records.filter(r => r.portfolio_id === portfolioId);
  if (all.length === 0) return { kind: 'not_found' };
  const inScope = all.filter(r => isScopeAllowed(r.scope, projectId));
  const pool = inScope.length > 0 ? inScope : all;
  const activePool = pool.filter(r => r.status === 'active');
  if (activePool.length > 0) {
    const picked = pickNewestRecord(activePool);
    return picked.ok ? { kind: 'found', record: picked.record } : { kind: 'ambiguous' };
  }
  const poolIds = new Set(pool.map(r => idKey(r.id)));
  const heads = pool.filter(r => r.superseded_by === null || !poolIds.has(idKey(r.superseded_by)));
  if (heads.length === 0) return { kind: 'found', record: pool[0] };
  const picked = pickNewestRecord(heads);
  return picked.ok ? { kind: 'found', record: picked.record } : { kind: 'ambiguous' };
}

function followDecisionChain(start, records, byId, duplicateIds, projectId) {
  const startInScope = isScopeAllowed(start.scope, projectId);
  const scopeMatches = r => (startInScope ? isScopeAllowed(r.scope, projectId) : r.scope === start.scope);
  const chain = [start];
  const visited = new Set([idKey(start.id)]);
  let cur = start;
  for (;;) {
    const step = findSupersedingStep(cur, records, byId, duplicateIds, scopeMatches);
    if (step.kind === 'none') break;
    if (step.kind === 'ambiguous') {
      return { status: 'ambiguous', original: start, latest: null, supersededBy: null, chain };
    }
    if (step.kind === 'dangling') {
      return { status: 'superseded', original: start, latest: null, supersededBy: step.ref, chain };
    }
    const next = step.record;
    const nextKey = idKey(next.id);
    if (visited.has(nextKey)) {
      return { status: 'cycle', original: start, latest: null, supersededBy: next.id, chain };
    }
    visited.add(nextKey);
    chain.push(next);
    cur = next;
  }
  if (cur !== start) {
    const status = cur.status === 'revoked' ? 'revoked' : 'superseded';
    return { status, original: start, latest: cur, supersededBy: cur.id, chain };
  }
  if (cur.status === 'revoked') return { status: 'revoked', original: start, latest: cur, supersededBy: null, chain };
  if (cur.status === 'superseded') return { status: 'superseded', original: start, latest: null, supersededBy: cur.superseded_by, chain };
  if (cur.status !== 'active' || !cur.digest_ok) return { status: 'corrupt', original: start, latest: cur, supersededBy: null, chain };
  return { status: 'active', original: start, latest: cur, supersededBy: null, chain };
}

export function resolveLatestDecision(rows, decisionId, { projectId } = {}) {
  const empty = status => ({ status, original: null, latest: null, supersededBy: null, chain: [] });
  if (!Array.isArray(rows)) return empty('not_found');
  const raw = cleanStr(decisionId);
  if (raw === null) return empty('not_found');
  const { records, byId, duplicateIds } = indexRecords(rows);
  const portfolioId = normalizePortfolioId(raw);
  let start;
  if (portfolioId !== null) {
    const selected = selectPortfolioStart(records, portfolioId, projectId);
    if (selected.kind !== 'found') return empty(selected.kind);
    start = selected.record;
  } else {
    const key = idKey(raw);
    if (duplicateIds.has(key)) return empty('ambiguous');
    start = byId.get(key) ?? null;
    if (start === null) return empty('not_found');
  }
  return followDecisionChain(start, records, byId, duplicateIds, projectId);
}

export function verifyVerbatimQuote({ rows, dbPath, decisionId, quote, projectId, principal } = {}) {
  if (typeof quote !== 'string' || quote.trim() === '' || quote.length > MAX_QUOTE_CHARS) {
    return { ok: false, reason: 'invalid_quote' };
  }
  if (typeof decisionId !== 'string' || decisionId.trim() === '') {
    return { ok: false, reason: 'invalid_decision_id' };
  }
  const sourceRows = rows !== undefined ? rows : (cleanStr(dbPath) !== null ? readAllUnifiedRows(dbPath) : []);
  const resolved = resolveLatestDecision(sourceRows, decisionId, { projectId });
  if (resolved.status === 'superseded') {
    return { ok: false, reason: 'decision_superseded', supersededBy: resolved.supersededBy };
  }
  if (resolved.status !== 'active') {
    return { ok: false, reason: STATUS_REASONS[resolved.status] };
  }
  const record = resolved.latest;
  if (!isScopeAllowed(record.scope, projectId)) return { ok: false, reason: 'scope_mismatch' };
  if (principal !== undefined && principal !== null && record.approved_by !== principal) {
    return { ok: false, reason: 'principal_mismatch' };
  }
  if (!record.text.includes(quote)) return { ok: false, reason: 'quote_not_verbatim' };
  return {
    ok: true,
    decisionId: record.id,
    portfolioId: record.portfolio_id,
    quote,
    date: record.date ?? record.approved_at,
    scope: record.scope,
    applicability: record.applicability,
    sha256: record.sha256,
    approvedAt: record.approved_at,
    matchType: record.text === quote ? 'exact' : 'substring',
  };
}
