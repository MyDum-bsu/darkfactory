#!/usr/bin/env node
// Import the owner decision portfolio without dropping multi-line rules or
// correction metadata. The parser is deterministic: explicit metadata wins,
// legacy numbered entries stay accepted, and ambiguous applicability remains
// conservative instead of silently widening authority.
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { open, readFile, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { appendLedgerRecord, LEDGER_SCHEMA, openSqliteLedgerJournal, resolveActiveDecisions } from '../../board_pipeline/decision-ledger.mjs';
import { computeLedgerDigest, legacyRuleSummary, openUnifiedLedger, readActiveUnifiedRows } from '../../board_pipeline/unified-ledger.mjs';
import { decisionTextSha256 } from '../../board_pipeline/decision-quote.mjs';

const APPLICABILITY = new Set(['reversible', 'matching', 'always_owner']);
const PORTFOLIO_SCOPE = /^(global|project:[a-z0-9_-]{1,64}|area:[a-z0-9_-]{1,64})$/;
const BARE_SCOPE = /^[a-z0-9_-]{1,64}$/;
const META_LINE = /^\s*(?:[-*+]\s*)?(scope|date|applicability|supersedes|source_quote)\s*[:=]\s*(.*)$/i;

function structuredStart(line) {
  const match = /^ {0,3}(#{1,6})?\s*D-(\d+)(?:\s*[-—:]\s*|\s+)(.+?)\s*$/.exec(line);
  if (!match) return null;
  return { structured: true, number: Number(match[2]), portfolioId: `D-${match[2]}`,
    level: match[1]?.length ?? 0,
    topic: match[3].replace(/^\*\*|\*\*$/g, '').replace(/[\s:]+$/u, '').trim(), rest: '' };
}

function legacyStart(line) {
  const match = /^ {0,3}(\d{1,3})[.)]\s+\*\*(.+?)\*\*(.*)$/.exec(line);
  if (!match) return null;
  return { structured: false, number: Number(match[1]), portfolioId: `D-${match[1]}`,
    topic: match[2].trim(), rest: match[3] ?? '' };
}

function startOf(line) {
  return structuredStart(line) ?? legacyStart(line);
}

function scanBlocks(markdown) {
  const lines = markdown.split(/\r?\n/);
  const blocks = [];
  let entry = null;
  let fence = null;
  const finish = () => {
    if (entry) blocks.push(entry);
    entry = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (entry) entry.raw.push(line);
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = null;
      continue;
    }
    if (marker) {
      fence = marker[1];
      if (entry) entry.raw.push(line);
      continue;
    }
    const start = startOf(line);
    if (start) {
      finish();
      entry = { ...start, raw: [line] };
      continue;
    }
    if (!entry) continue;
    if (entry.structured) {
      const heading = /^ {0,3}(#{1,6})\s+/.exec(line);
      if (heading && (entry.level === 0 || heading[1].length <= entry.level)) finish();
      else entry.raw.push(line);
      continue;
    }
    if (/^\s+\S/.test(line)) {
      entry.raw.push(line);
    } else if (!line.trim() && /^\s+\S/.test(lines[i + 1] ?? '')) {
      entry.raw.push(line);
    } else {
      finish();
    }
  }
  finish();
  return blocks;
}

const dedent = line => line.replace(/^ {1,4}/, '');

function metaLineValue(lines, key) {
  for (const line of lines) {
    const match = META_LINE.exec(line);
    if (match && match[1].toLowerCase() === key) return match[2].trim();
  }
  return null;
}

function inlineMetaValue(text, key) {
  const match = new RegExp(`\\b${key}\\s*[:=]\\s*([^\\n\\],)]+)`, 'i').exec(text);
  return match?.[1]?.trim() || null;
}

function metadataValue(lines, key, block) {
  // Inline metadata belongs to the entry header (including its parenthesized
  // legacy metadata). Explicit metadata lines are handled above; prose in a
  // multi-line decision must never be reinterpreted as metadata.
  return metaLineValue(lines, key) ?? inlineMetaValue(block.raw[0] ?? '', key);
}

function validDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === date;
}

function parseScope(value) {
  if (value === null || value === undefined || value === '') return 'global';
  const clean = value.replace(/^[`'\s]+|[`'\s]+$/g, '');
  const scoped = clean === 'global' ? 'global' : BARE_SCOPE.test(clean) ? `project:${clean}` : clean;
  if (!PORTFOLIO_SCOPE.test(scoped)) throw new Error('owner_portfolio_scope_invalid');
  return scoped;
}

function parseDate(explicit, block) {
  if (explicit !== null && explicit !== undefined && explicit !== '') {
    const match = /\d{4}-\d{2}-\d{2}/.exec(explicit);
    if (!match || !validDate(match[0])) throw new Error('owner_portfolio_date_invalid');
    return match[0];
  }
  const dates = [...block.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)].map(match => match[0]).filter(validDate);
  return dates.length ? dates.sort().at(-1) : null;
}

function parseApplicability(value, block) {
  if (value !== null && value !== undefined && value !== '') {
    const clean = value.trim().replace(/^`|`$/g, '').toLowerCase();
    if (!APPLICABILITY.has(clean)) throw new Error('owner_portfolio_applicability_invalid');
    return clean;
  }
  // Absent metadata is not authorization to broaden reuse. Exact matching is
  // the safe default; owner-only wording in the source itself is stricter.
  return /moml[-_ ]course.*(?:push|github|пуш)|(?:push|github|пуш).*moml[-_ ]course|\b(?:secret|credential|pii|password|api[ _-]?key)\b|секрет|персональн|необратим/iu
    .test(block) ? 'always_owner' : 'matching';
}

function supersedesMetadata(lines, consumed, structured) {
  let target = null, fence = null;
  for (let i = structured ? 0 : 1; i < lines.length; i++) {
    if (consumed.has(i)) continue;
    const line = structured ? lines[i] : dedent(lines[i]);
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = null;
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    const match = /^ {0,3}(?:[-*+]\s+)?supersedes\s*:\s*(.*?)\s*$/i.exec(line);
    if (!match) continue;
    if (target !== null || !match[1]) throw new Error('owner_portfolio_supersedes_invalid');
    target = match[1].replace(/^`(.+)`$/, '$1').replace(/^d-(\d+)$/i, 'D-$1');
    consumed.add(i);
  }
  return target;
}

function extractExplicitQuote(lines) {
  const consumed = new Set();
  for (let i = 0; i < lines.length; i++) {
    const match = META_LINE.exec(lines[i]);
    if (!match || match[1].toLowerCase() !== 'source_quote') continue;
    consumed.add(i);
    let value = match[2].trim();
    if (value && value !== '|' && value !== '>') {
      return { quote: value.replace(/^['"]|['"]$/g, ''), consumed };
    }
    const quote = [];
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (META_LINE.test(line) && !/^\s{2,}/.test(line)) break;
      if (!line.trim()) {
        if (quote.length) quote.push('');
        consumed.add(j);
        continue;
      }
      if (!/^(?:\s{2,}|\s*>\s?)/.test(line)) break;
      quote.push(line.replace(/^\s{2}/, '').replace(/^\s*>\s?/, ''));
      consumed.add(j);
    }
    while (quote.length && quote.at(-1) === '') quote.pop();
    return { quote: quote.join('\n'), consumed };
  }
  return { quote: null, consumed };
}

function contentLines(block) {
  if (block.structured) return block.raw.slice(1);
  const first = block.rest
    .replace(/^\s*\([^)]*\b(?:scope|date|applicability|supersedes)\s*:[^)]*\)\s*/, '')
    .replace(/^\s*[:—–-]\s*/, '').trimEnd();
  return [first, ...block.raw.slice(1)];
}

function parseBlock(block) {
  const rawText = block.raw.join('\n');
  const lines = contentLines(block);
  const scope = parseScope(metadataValue(lines, 'scope', block));
  const date = parseDate(metadataValue(lines, 'date', block), rawText);
  const applicability = parseApplicability(metadataValue(lines, 'applicability', block), rawText);
  const explicit = extractExplicitQuote(lines);
  const supersedes = supersedesMetadata(lines, explicit.consumed, block.structured);
  const body = [];
  for (let i = 0; i < lines.length; i++) {
    const field = META_LINE.exec(lines[i])?.[1].toLowerCase();
    if (explicit.consumed.has(i) || (field && field !== 'supersedes')) continue;
    body.push(block.structured ? lines[i] : dedent(lines[i]));
  }
  while (body.length && !body[0].trim()) body.shift();
  while (body.length && !body.at(-1).trim()) body.pop();
  const text = explicit.quote ?? body.join('\n').trim();
  const decision = text || block.topic;
  return { portfolio_id: block.portfolioId, scope, topic: block.topic, decision,
    date, applicability, supersedes, source_quote: decision, number: block.number };
}

export function parsePortfolio(markdown) {
  const seen = new Set();
  const entries = scanBlocks(markdown).map(block => {
    const entry = parseBlock(block);
    if (seen.has(entry.portfolio_id)) throw new Error('owner_portfolio_duplicate_id');
    seen.add(entry.portfolio_id);
    return entry;
  });
  const time = entry => entry.date === null ? -1 : Date.parse(`${entry.date}T00:00:00.000Z`);
  return entries.sort((a, b) => (time(b) - time(a)) || (b.number - a.number))
    .map(({ number, ...entry }) => entry);
}

export function parsePortfolioEntries(markdown) {
  return parsePortfolio(markdown).map(entry => ({
    ...entry,
    id: entry.portfolio_id,
    text: entry.decision,
    sha256: decisionTextSha256(entry.decision),
  }));
}

const normalize = value => value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
const topicKey = row => JSON.stringify([normalize(row.scope), normalize(row.topic)]);
const exactKey = row => JSON.stringify([normalize(row.scope), normalize(row.topic), normalize(row.decision)]);

function portfolioIdOf(row) {
  try {
    const provenance = JSON.parse(row.rationale);
    return provenance?.source === 'owner-portfolio' ? provenance.portfolio_id : null;
  } catch { return null; }
}

function provenance(entry) {
  return JSON.stringify({
    source: 'owner-portfolio',
    portfolio_id: entry.portfolio_id,
    date: entry.date,
    supersedes: entry.supersedes,
    sha256: entry.sha256 ?? decisionTextSha256(entry.decision),
  });
}

async function exportSnapshot(db, path) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  const handle = await open(tmp, 'wx', 0o600);
  try {
    try {
      for (const row of readActiveUnifiedRows(db)) {
        // Never widen area decisions to global. The full decision stays in SQLite.
        if (row.scope.startsWith('area:')) throw new Error(`JSONL v1 cannot represent scope ${row.scope}`);
        const rule = legacyRuleSummary(row);
        // The portfolio has no Board card. Reserve "0" for an external source;
        // distinguish the recorder from the actual human approval attribution.
        await appendLedgerRecord({ schema: LEDGER_SCHEMA, id: row.id, scope: row.scope,
          rule, status: 'active', source_card: '0', timestamp: row.approved_at,
          recorded_by: 'import-owner-decisions', approved_by: row.approved_by }, line => handle.writeFile(line));
      }
    } finally {
      await handle.close();
    }
    // Validate the entire snapshot with its consumer before replacing the last good copy.
    await resolveActiveDecisions({ ledgerPath: tmp });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

async function canonicalTarget(path) {
  try { return await realpath(path); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return join(await realpath(dirname(path)), basename(path));
  }
}

function buildLedgerMaps(rows) {
  const exact = new Map();
  const portfolioLatest = new Map();
  const portfolioActive = new Map();
  const active = new Set();
  for (const row of rows) {
    if (row.status === 'active') active.add(row);
    else {
      exact.set(exactKey(row), row);
      const pid = portfolioIdOf(row);
      if (pid) portfolioLatest.set(pid, row);
    }
  }
  for (const row of active) {
    exact.set(exactKey(row), row);
    const pid = portfolioIdOf(row);
    if (pid) {
      portfolioLatest.set(pid, row);
      portfolioActive.set(pid, row);
    }
  }
  return { exact, portfolioLatest, portfolioActive, active };
}

function supersededByChain(target, successor, rowsById) {
  const successorPid = portfolioIdOf(successor);
  let cur = target;
  const seen = new Set();
  while (cur?.superseded_by) {
    if (cur.superseded_by === successor.id) return true;
    if (seen.has(cur.superseded_by)) return false;
    seen.add(cur.superseded_by);
    const next = rowsById.get(cur.superseded_by);
    if (!next || portfolioIdOf(next) !== successorPid) return false;
    cur = next;
  }
  return false;
}

function resolveSupersedesTarget(entry, ref, known, ctx) {
  if (/^D-\d+$/.test(ref)) {
    return ctx.incoming.has(ref) ? ctx.visit(ctx.incoming.get(ref)) : ctx.portfolioLatest.get(ref);
  }
  if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(ref)) {
    return ctx.rows.find(r => r.id === ref.toLowerCase());
  }
  const matches = r => r !== entry && r.scope === entry.scope && normalize(r.topic) === normalize(ref);
  const candidates = known && ctx.existingRows.has(known)
    ? ctx.rows.filter(r => supersededByChain(r, known, ctx.rowsById) && matches(r))
    : [...ctx.active].filter(matches);
  if (candidates.length > 1) throw new Error('owner_portfolio_topic_conflict');
  if (candidates[0]) return candidates[0];
  const deps = ctx.entries.filter(matches);
  if (deps.length > 1) throw new Error('owner_portfolio_topic_conflict');
  return deps.length ? ctx.visit(deps[0]) : undefined;
}

function classifyEntry(entry, state, allowAmendments) {
  const existingActive = state.portfolioActive.get(entry.portfolio_id) ?? null;
  const existingAny = state.portfolioLatest.get(entry.portfolio_id) ?? null;
  const entrySha = entry.sha256 ?? decisionTextSha256(entry.decision);
  const amending = existingActive !== null && decisionTextSha256(existingActive.decision) !== entrySha;
  if (amending && !allowAmendments) throw new Error('owner_portfolio_duplicate_id');
  const known = amending ? undefined : state.exact.get(exactKey(entry));
  if (!amending && existingAny !== null &&
      (existingAny !== known || decisionTextSha256(existingAny.decision) !== entrySha)) {
    throw new Error('owner_portfolio_duplicate_id');
  }
  return { amending, existingActive, known };
}

function recordPlannedEntry(entry, target, amended, state) {
  if ([...state.active].some(row => topicKey(row) === topicKey(entry))) {
    throw new Error('owner_portfolio_topic_conflict');
  }
  state.plan.push({ entry, target, amended });
  state.exact.set(exactKey(entry), entry);
  state.portfolioActive.set(entry.portfolio_id, entry);
  state.portfolioLatest.set(entry.portfolio_id, entry);
  state.active.add(entry);
}

// Visit dependencies before corrections regardless of dates or document order.
// Simulate the active heads so forks, cycles and collisions fail before approval.
function planImport(entries, rows, allowAmendments) {
  const incoming = new Map(entries.map(e => [e.portfolio_id, e]));
  const existingRows = new Set(rows);
  const rowsById = new Map(rows.map(r => [r.id, r]));
  const maps = buildLedgerMaps(rows);
  const done = new Map(), visiting = new Set(), plan = [];
  const state = { ...maps, plan };
  function visit(entry) {
    if (done.has(entry)) return done.get(entry);
    if (visiting.has(entry)) throw new Error('owner_portfolio_supersedes_cycle');
    visiting.add(entry);
    const { amending, existingActive, known } = classifyEntry(entry, state, allowAmendments);
    let target = null;
    const ref = entry.supersedes;
    if (ref) {
      target = resolveSupersedesTarget(entry, ref, amending ? existingActive : known,
        { incoming, portfolioLatest: state.portfolioLatest, rows, rowsById, existingRows, active: state.active, entries, visit });
      if (!target) throw new Error(`owner_portfolio_supersedes_unresolved:${ref}`);
      if (target.scope !== entry.scope) throw new Error('owner_portfolio_supersedes_scope_mismatch');
    }
    if (amending) {
      if (existingActive.scope !== entry.scope) throw new Error('owner_portfolio_supersedes_scope_mismatch');
      if (ref && !supersededByChain(target, existingActive, rowsById)) throw new Error('owner_portfolio_topic_conflict');
      state.active.delete(existingActive);
      recordPlannedEntry(entry, existingActive, true, state);
    } else if (known) {
      if (ref && (!existingRows.has(known) || !supersededByChain(target, known, rowsById))) throw new Error('owner_portfolio_topic_conflict');
    } else {
      if (target && !state.active.delete(target)) throw new Error(`owner_portfolio_supersedes_unresolved:${ref}`);
      recordPlannedEntry(entry, target, false, state);
    }
    visiting.delete(entry);
    done.set(entry, known ?? entry);
    return known ?? entry;
  }
  for (const entry of [...entries].reverse()) visit(entry);
  return plan;
}

// The approval API owns its transactions. Run it against a private SQLite
// in-memory batch, then publish only its appended journal and affected projections
// under the live BEGIN IMMEDIATE reservation taken before planning.
function applyBatch(dbPath, entries, actor, allowAmendments) {
  openUnifiedLedger(dbPath).close(); // Initialize or migrate via the ledger itself.
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
    const rows = openSqliteLedgerJournal(db).entries('decisions').map(r => r.row);
    const existingRows = new Set(rows);
    const plan = planImport(entries, rows, allowAmendments);
    if (plan.length) {
      const staged = `file:/owner-portfolio-${randomUUID()}?vfs=memdb`;
      const ledger = openUnifiedLedger(staged);
      try {
        const batch = new DatabaseSync(staged);
        let start;
        try {
          // Approvals consult the checksummed head, not the SQL projection.
          // Only existing supersede targets are needed for the dry-run ledger.
          const targets = new Set(plan.map(p => p.target).filter(r => existingRows.has(r)));
          openSqliteLedgerJournal(batch).write(append => {
            for (const row of targets) append({ collection: 'decisions', entity: row.id, row });
          });
          start = batch.prepare('SELECT coalesce(max(rowid),0) AS last FROM ledger_records').get().last;
          const ids = new Map();
          for (const { entry, target } of plan) {
            const proposal = ledger.proposeDecision({ ...entry, rationale: provenance(entry), proposedBy: 'import-owner-decisions' });
            const supersedesId = target ? (ids.get(target) ?? target.id) : undefined;
            const row = ledger.approveProposal(proposal.proposal_id, { approvedBy: actor, supersedesId });
            ids.set(entry, row.id);
          }
        } finally { batch.close(); }
        db.prepare('ATTACH DATABASE ? AS batch').run(staged);
        db.prepare('INSERT INTO main.ledger_records(line) SELECT line FROM batch.ledger_records WHERE rowid > ? ORDER BY rowid').run(start);
        db.prepare(`INSERT INTO main.decision_proposals SELECT * FROM batch.decision_proposals WHERE proposal_id IN
          (SELECT entity FROM batch.ledger_records WHERE rowid > ? AND collection='decision_proposals')`).run(start);
        db.prepare(`INSERT INTO main.decisions SELECT * FROM batch.decisions WHERE id IN
          (SELECT entity FROM batch.ledger_records WHERE rowid > ? AND collection='decisions')
          ON CONFLICT(id) DO UPDATE SET status=excluded.status, superseded_by=excluded.superseded_by`).run(start);
        db.exec('COMMIT');
      } finally { ledger.close(); }
    } else db.exec('COMMIT');
    const amended = plan.filter(p => p.amended).length;
    return { imported: plan.length - amended, amended, skipped: entries.length - plan.length };
  } finally { db.close(); } // An uncommitted transaction is rolled back on close.
}

function validateSyncOptions({ from, markdown, dbPath, approvedBy, allowAmendments }) {
  const hasFrom = from != null;
  const hasMarkdown = markdown != null;
  if (hasFrom && hasMarkdown) throw new Error('owner_portfolio_source_ambiguous');
  if (!hasFrom && !hasMarkdown) throw new Error('owner_portfolio_source_required');
  if (hasFrom && (typeof from !== 'string' || !from.trim())) throw new Error('owner_portfolio_source_required');
  if (hasMarkdown && typeof markdown !== 'string') throw new Error('owner_portfolio_source_required');
  if (typeof dbPath !== 'string' || !dbPath.trim()) throw new Error('unified_ledger_path_invalid');
  if (typeof approvedBy !== 'string' || !approvedBy.trim()) throw new Error('unified_ledger_approver_required');
  if (approvedBy.trim().length > 128) throw new Error('--approved-by exceeds ledger actor limit');
  if (typeof allowAmendments !== 'boolean') throw new Error('owner_portfolio_input_invalid');
  return { hasFrom, actor: approvedBy.trim() };
}

export async function syncPortfolioLedger({
  from, markdown, dbPath, approvedBy, allowAmendments = false, exportJsonl,
} = {}) {
  const { hasFrom, actor } = validateSyncOptions({ from, markdown, dbPath, approvedBy, allowAmendments });
  const sourceText = hasFrom ? await readFile(from, 'utf8') : markdown;
  const entries = parsePortfolioEntries(sourceText);
  const db = await canonicalTarget(dbPath);
  const out = exportJsonl ? resolve(exportJsonl) : null;
  if (out !== null) {
    const target = await canonicalTarget(out);
    const forbidden = [db, `${db}-wal`, `${db}-shm`, `${db}-journal`];
    if (hasFrom) forbidden.push(await realpath(from));
    if (forbidden.includes(target)) {
      throw new Error('--export-jsonl must be separate from the portfolio and database');
    }
  }
  const counts = applyBatch(db, entries, actor, allowAmendments);
  if (out !== null) await exportSnapshot(db, out);
  return { ...counts, total: entries.length, ledgerDigest: computeLedgerDigest(db) };
}

async function run(options) {
  const allowAmendments = Boolean(options['allow-amendments']);
  const result = await syncPortfolioLedger({
    from: options.from,
    dbPath: options.db,
    approvedBy: options['approved-by'],
    allowAmendments,
    exportJsonl: options['export-jsonl'],
  });
  return allowAmendments ? result : { imported: result.imported, skipped: result.skipped };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let values;
  try {
    const stringOptions = ['from', 'db', 'approved-by', 'export-jsonl'];
    ({ values } = parseArgs({
      options: {
        ...Object.fromEntries(stringOptions.map(name => [name, { type: 'string' }])),
        'allow-amendments': { type: 'boolean' },
      },
    }));
    for (const name of ['approved-by', 'from', 'db']) {
      if (!values[name]?.trim()) throw new Error(`expected non-empty --${name}`);
    }
    if (values['export-jsonl'] !== undefined && !values['export-jsonl'].trim()) {
      throw new Error('expected non-empty --export-jsonl');
    }
    if (values['approved-by'].trim().length > 128) throw new Error('--approved-by exceeds ledger actor limit');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
  if (!process.exitCode) {
    try { console.log(JSON.stringify(await run(values))); } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
