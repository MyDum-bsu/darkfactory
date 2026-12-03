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
import { legacyRuleSummary, openUnifiedLedger, readActiveUnifiedRows } from '../../board_pipeline/unified-ledger.mjs';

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

function parseSupersedes(value, block) {
  const explicit = value ?? /(?:^|\b)(?:supersedes|replaces|corrects|заменяет|отменяет)\s+(D-\d+)\b/i.exec(block)?.[1] ?? null;
  if (explicit === null) return null;
  const match = /(D-\d+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/i.exec(explicit);
  return match ? match[1].replace(/^d-/i, 'D-') : explicit.trim().replace(/^`|`$/g, '') || null;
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
      if (META_LINE.test(line)) break;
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
  const supersedes = parseSupersedes(metadataValue(lines, 'supersedes', block), rawText);
  const explicit = extractExplicitQuote(lines);
  const body = [];
  for (let i = 0; i < lines.length; i++) {
    if (explicit.consumed.has(i) || META_LINE.test(lines[i])) continue;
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

const normalize = value => value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
const topicKey = row => JSON.stringify([normalize(row.scope), normalize(row.topic)]);
const exactKey = row => JSON.stringify([normalize(row.scope), normalize(row.topic), normalize(row.decision)]);

function portfolioIdOf(row) {
  try {
    const provenance = JSON.parse(row.rationale);
    return provenance?.source === 'owner-portfolio' ? provenance.portfolio_id : null;
  } catch { return null; }
}

function readAllUnifiedRows(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return openSqliteLedgerJournal(db).entries('decisions').map(record => record.row);
  } finally { db.close(); }
}

function provenance(entry) {
  return JSON.stringify({ source: 'owner-portfolio', portfolio_id: entry.portfolio_id,
    date: entry.date, supersedes: entry.supersedes });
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

function resolveSupersede(entry, activeRows, portfolioIds) {
  if (!entry.supersedes) return null;
  const wanted = entry.supersedes;
  let target = null;
  if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(wanted)) {
    target = activeRows.find(row => row.id === wanted);
  } else if (/^D-\d+$/.test(wanted)) {
    const id = portfolioIds.get(wanted);
    target = id && activeRows.find(row => row.id === id);
  }
  if (!target) {
    target = activeRows.find(row => row.scope === entry.scope && normalize(row.topic) === normalize(wanted));
  }
  if (!target) throw new Error(`owner_portfolio_supersedes_unresolved:${wanted}`);
  return target.id;
}

async function run(options) {
  const actor = options['approved-by'].trim();
  const entries = parsePortfolio(await readFile(options.from, 'utf8'));
  const db = await canonicalTarget(options.db);
  const out = options['export-jsonl'] && resolve(options['export-jsonl']);
  if (out) {
    const target = await canonicalTarget(out);
    if ([db, `${db}-wal`, `${db}-shm`, `${db}-journal`, await realpath(options.from)].includes(target)) {
      throw new Error('--export-jsonl must be separate from the portfolio and database');
    }
  }
  const ledger = openUnifiedLedger(db);
  let imported = 0;
  let skipped = 0;
  try {
    const activeRows = readActiveUnifiedRows(db);
    const allRows = readAllUnifiedRows(db);
    const portfolioIds = new Map();
    const index = () => {
      const exact = new Set(allRows.map(exactKey));
      const topics = new Map();
      portfolioIds.clear();
      for (const row of allRows) {
        const portfolioId = portfolioIdOf(row);
        if (portfolioId) portfolioIds.set(portfolioId, row.id);
      }
      for (const row of activeRows) {
        const key = topicKey(row);
        if (!topics.has(key)) topics.set(key, []);
        topics.get(key).push(row);
      }
      return { exact, topics };
    };
    // parsePortfolio returns newest corrections first for consumers. Approval
    // must walk the same chain backwards so a supersede target already exists.
    for (const entry of [...entries].reverse()) {
      const state = index();
      if (state.exact.has(exactKey(entry))) {
        skipped++;
        continue;
      }
      const supersedesId = resolveSupersede(entry, activeRows, portfolioIds);
      if (!supersedesId && state.topics.has(topicKey(entry))) {
        // A same-topic text without an explicit correction is not evidence of
        // replacement authority. Keep the existing decision and skip it.
        skipped++;
        continue;
      }
      const proposal = ledger.proposeDecision({ scope: entry.scope, topic: entry.topic,
        decision: entry.decision, applicability: entry.applicability,
        rationale: provenance(entry), proposedBy: 'import-owner-decisions' });
      const approved = ledger.approveProposal(proposal.proposal_id, { approvedBy: actor, supersedesId });
      if (supersedesId) {
        const at = activeRows.findIndex(row => row.id === supersedesId);
        if (at !== -1) activeRows.splice(at, 1);
      }
      activeRows.push(approved);
      allRows.push(approved);
      portfolioIds.set(entry.portfolio_id, approved.id);
      imported++;
    }
    if (out) await exportSnapshot(db, out);
  } finally {
    ledger.close();
  }
  return { imported, skipped };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let values;
  try {
    ({ values } = parseArgs({ options: Object.fromEntries(
      ['from', 'db', 'approved-by', 'export-jsonl'].map(name => [name, { type: 'string' }])) }));
    for (const name of new Set(['approved-by', 'from', 'db', ...Object.keys(values)])) {
      if (!values[name]?.trim()) throw new Error(`expected non-empty --${name}`);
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
