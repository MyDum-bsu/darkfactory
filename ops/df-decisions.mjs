#!/usr/bin/env node
// df-decisions — operator CLI for the approval-gated Unified Owner Decision Ledger.

import { randomUUID } from 'node:crypto';
import { chmod, lstat, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { openUnifiedLedger } from '../board_pipeline/unified-ledger.mjs';
import { verifyVerbatimQuote } from '../board_pipeline/decision-quote.mjs';
import { revokeDecision } from '../board_pipeline/owner-twin.mjs';

const USAGE = `usage:
  node ops/df-decisions.mjs propose --db PATH --scope SCOPE --topic TOPIC --decision DECISION [--rationale TEXT] [--applicability TEXT] --by ACTOR [--json]
  node ops/df-decisions.mjs approve --db PATH --id PROPOSAL_ID --by OWNER [--supersedes DECISION_ID] [--json]
  node ops/df-decisions.mjs reject --db PATH --id PROPOSAL_ID --by OWNER [--reason TEXT] [--json]
  node ops/df-decisions.mjs revoke --db PATH --id DECISION_ID --by OWNER [--worktree PATH] [--json]
  node ops/df-decisions.mjs verify-quote --db PATH --id DECISION_ID --quote TEXT [--project PROJECT] [--by OWNER] [--json]
  node ops/df-decisions.mjs query --db PATH [--project PROJECT] [--area NAME ...] [--q KEYWORD] [--json]
  node ops/df-decisions.mjs export --db PATH [--project PROJECT] [--area NAME ...] [--out MARKDOWN_PATH] [--json]
  node ops/df-decisions.mjs pending --db PATH [--json]`;

const COMMANDS = new Set(['propose', 'approve', 'reject', 'revoke', 'verify-quote', 'query', 'export', 'pending']);
const COMMAND_OPTIONS = {
  propose: new Set(['db', 'scope', 'topic', 'decision', 'rationale', 'applicability', 'by', 'json']),
  approve: new Set(['db', 'id', 'by', 'supersedes', 'json']),
  reject: new Set(['db', 'id', 'by', 'reason', 'json']),
  revoke: new Set(['db', 'id', 'by', 'worktree', 'json']),
  'verify-quote': new Set(['db', 'id', 'quote', 'project', 'by', 'json']),
  query: new Set(['db', 'project', 'area', 'q', 'json']),
  export: new Set(['db', 'project', 'area', 'out', 'json']),
  pending: new Set(['db', 'json']),
};
const BOOLEAN_OPTIONS = new Set(['json']);
const REPEATABLE_OPTIONS = new Set(['area']);
const PROJECT_NAME = /^[a-z0-9_-]+$/i;

function usageError(message) {
  return new Error(`df_decisions_usage: ${message}`);
}

function parseCommandArgs(args, command) {
  const allowed = COMMAND_OPTIONS[command];
  const values = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const body = token.slice(2);
    if (!body) throw usageError('empty option');
    const equals = body.indexOf('=');
    const key = equals === -1 ? body : body.slice(0, equals);
    const inlineValue = equals === -1 ? undefined : body.slice(equals + 1);
    if (!allowed.has(key)) throw usageError(`unknown option --${key} for command ${command}`);
    const repeatable = REPEATABLE_OPTIONS.has(key);
    if (!repeatable && Object.hasOwn(values, key)) throw usageError(`duplicate option --${key}`);
    if (BOOLEAN_OPTIONS.has(key)) {
      if (inlineValue !== undefined) throw usageError(`option --${key} does not take a value`);
      values[key] = true;
      continue;
    }
    let value = inlineValue;
    if (value === undefined) {
      i += 1;
      value = args[i];
      if (value === undefined || value.startsWith('--')) {
        throw usageError(`option --${key} requires a value`);
      }
    }
    if (value.trim() === '') throw usageError(`option --${key} requires a non-empty value`);
    if (repeatable) {
      if (values[key] === undefined) values[key] = [];
      values[key].push(value);
    } else {
      values[key] = value;
    }
  }
  if (positional.length) {
    throw usageError(`command ${command} does not accept positional arguments: ${positional.join(' ')}`);
  }
  return values;
}

function requireOptions(values, keys, command) {
  for (const key of keys) {
    if (values[key] === undefined) throw usageError(`${command} requires --${key}`);
  }
}

function requireDb(values, defaultDbPath, command) {
  const dbPath = values.db ?? defaultDbPath;
  if (typeof dbPath !== 'string' || dbPath.trim() === '') {
    throw usageError(`${command} requires --db`);
  }
  return dbPath;
}

function projectOption(values) {
  if (values.project !== undefined && !PROJECT_NAME.test(values.project)) {
    throw usageError('--project must match /^[a-z0-9_-]+$/i');
  }
  return values.project;
}

async function writeFileAtomic(path, content) {
  const fullPath = resolve(path);
  const parentDir = dirname(fullPath);
  let canonicalParent;
  try {
    canonicalParent = await realpath(parentDir);
  } catch {
    throw new Error('df_decisions_out_parent_invalid');
  }
  if (canonicalParent !== parentDir) {
    throw new Error('df_decisions_out_symlink_parent');
  }
  try {
    const existing = await lstat(fullPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error('df_decisions_out_symlink_target');
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const temporary = join(
    parentDir,
    `.${basename(fullPath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  try {
    await chmod(temporary, 0o600);
    await rename(temporary, fullPath);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
  return fullPath;
}

function withLedger(dbPath, operation) {
  const ledger = openUnifiedLedger(dbPath);
  try {
    return operation(ledger);
  } finally {
    ledger.close();
  }
}

function propose(values, defaultDbPath) {
  requireOptions(values, ['scope', 'topic', 'decision', 'by'], 'propose');
  const dbPath = requireDb(values, defaultDbPath, 'propose');
  return withLedger(dbPath, ledger => ledger.proposeDecision({
    scope: values.scope,
    topic: values.topic,
    decision: values.decision,
    rationale: values.rationale,
    applicability: values.applicability,
    proposedBy: values.by,
  }));
}

function approve(values, defaultDbPath) {
  requireOptions(values, ['id', 'by'], 'approve');
  const dbPath = requireDb(values, defaultDbPath, 'approve');
  return withLedger(dbPath, ledger => ledger.approveProposal(values.id, {
    approvedBy: values.by,
    supersedesId: values.supersedes,
  }));
}

function reject(values, defaultDbPath) {
  requireOptions(values, ['id', 'by'], 'reject');
  const dbPath = requireDb(values, defaultDbPath, 'reject');
  return withLedger(dbPath, ledger => ledger.rejectProposal(values.id, {
    rejectedBy: values.by,
    reason: values.reason,
  }));
}

function query(values, defaultDbPath) {
  const dbPath = requireDb(values, defaultDbPath, 'query');
  return withLedger(dbPath, ledger => ledger.queryRelevantDecisions({
    projectId: projectOption(values),
    areas: values.area,
    query: values.q,
  }));
}

async function exportLedger(values, defaultDbPath) {
  const dbPath = requireDb(values, defaultDbPath, 'export');
  const projectId = projectOption(values);
  // The ledger's own renderer is the single source of truth for export:
  // it truncates strictly on whole decision-entry boundaries and reports
  // exactly which decision ids made it into the emitted markdown. A second
  // renderer here previously diverged and could slice entries mid-sentence.
  const exported = withLedger(dbPath, ledger => ledger.exportMarkdown({
    projectId,
    areas: values.area,
  }));
  if (values.out === undefined) return exported;
  const outPath = await writeFileAtomic(values.out, exported.markdown);
  return { ...exported, outPath };
}

function pending(values, defaultDbPath) {
  const dbPath = requireDb(values, defaultDbPath, 'pending');
  withLedger(dbPath, () => {});
  const db = new DatabaseSync(dbPath);
  try {
    return db.prepare(`SELECT * FROM decision_proposals
      WHERE status = 'pending'
      ORDER BY created_at ASC, rowid ASC`).all();
  } finally {
    db.close();
  }
}

async function revoke(values, defaultDbPath) {
  requireOptions(values, ['id', 'by'], 'revoke');
  const dbPath = requireDb(values, defaultDbPath, 'revoke');
  const worktree = values.worktree ?? process.cwd();
  return revokeDecision({
    dbPath: resolve(dbPath),
    id: values.id,
    revokedBy: values.by,
    worktree: resolve(worktree),
  });
}

function verifyQuote(values, defaultDbPath) {
  requireOptions(values, ['id', 'quote'], 'verify-quote');
  const dbPath = requireDb(values, defaultDbPath, 'verify-quote');
  return verifyVerbatimQuote({
    dbPath,
    decisionId: values.id,
    quote: values.quote,
    projectId: projectOption(values),
    principal: values.by,
  });
}

async function executeDecisionsCli(argv, { defaultDbPath } = {}) {
  if (!Array.isArray(argv) || argv.some(value => typeof value !== 'string')) {
    throw usageError('argv must be an array of strings');
  }
  const [command, ...rest] = argv;
  if (command === undefined) throw usageError('missing command');
  if (!COMMANDS.has(command)) throw usageError(`unknown command: ${command}`);
  const values = parseCommandArgs(rest, command);
  let payload;
  if (command === 'propose') payload = propose(values, defaultDbPath);
  else if (command === 'approve') payload = approve(values, defaultDbPath);
  else if (command === 'reject') payload = reject(values, defaultDbPath);
  else if (command === 'revoke') payload = await revoke(values, defaultDbPath);
  else if (command === 'verify-quote') payload = verifyQuote(values, defaultDbPath);
  else if (command === 'query') payload = query(values, defaultDbPath);
  else if (command === 'pending') payload = pending(values, defaultDbPath);
  else payload = await exportLedger(values, defaultDbPath);
  return { command, values, payload };
}

export async function runDecisionsCli(argv, { defaultDbPath } = {}) {
  const { payload } = await executeDecisionsCli(argv, { defaultDbPath });
  return payload;
}

function oneLine(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
}

function humanOutput(command, payload) {
  if (command === 'propose') return `proposal ${payload.proposal_id} pending\n`;
  if (command === 'approve') return `decision ${payload.id} active\n`;
  if (command === 'reject') return `proposal ${payload.proposal_id} rejected\n`;
  if (command === 'revoke') return `decision ${payload.id} revoked\n`;
  if (command === 'verify-quote') {
    if (payload.ok) {
      return `verified ${payload.decisionId} (${payload.matchType}) sha256=${payload.sha256}\n`;
    }
    const suffix = payload.supersededBy ? ` superseded_by=${payload.supersededBy}` : '';
    return `unverified: ${payload.reason}${suffix}\n`;
  }
  if (command === 'query') {
    if (!payload.length) return 'no active decisions\n';
    return `${payload.map(row =>
      `- [${row.scope}] ${oneLine(row.topic)}: ${oneLine(row.decision)} (${row.id})`)
      .join('\n')}\n`;
  }
  if (command === 'pending') {
    if (!payload.length) return 'no pending proposals\n';
    return `${payload.map(row =>
      `- [${row.scope}] ${oneLine(row.topic)}: ${oneLine(row.decision)} (${row.proposal_id})`)
      .join('\n')}\n`;
  }
  if (payload.outPath !== undefined) {
    return `exported ${payload.total} decisions to ${payload.outPath}\ndigest: ${payload.digest}\n`;
  }
  return payload.markdown;
}

async function cli(argv) {
  try {
    if (argv[0] === 'help' || argv[0] === '--help' || argv[0] === '-h') {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    }
    const { command, values, payload } = await executeDecisionsCli(argv);
    process.stdout.write(values.json
      ? `${JSON.stringify(payload, null, 2)}\n`
      : humanOutput(command, payload));
    if (command === 'verify-quote' && payload.ok === false) return 1;
    return 0;
  } catch (error) {
    process.stderr.write(`df-decisions: ${error.message}\n`);
    return 2;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await cli(process.argv.slice(2));
}
