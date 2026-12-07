import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { recordDigest, resolveActiveDecisions } from './decision-ledger.mjs';
import * as unifiedLedger from './unified-ledger.mjs';
import { legacyRuleSummary, openUnifiedLedger, readUnifiedDecisionSlice } from './unified-ledger.mjs';
import { revokeDecision } from './owner-twin.mjs';
import { teamleadIntakePrompt } from './intake-prompt.mjs';

test('portfolio import keeps full long decisions and publishes a bounded checksummed v1 view', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'long-owner-rule-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = join(dir, 'unified-ledger.db'), out = join(dir, 'view.jsonl'), from = join(dir, 'portfolio.md');
  const topic = 'Release';
  const prefix = `${topic}: `;
  const rule = 'a'.repeat(998 - prefix.length) + '🙂'.repeat(2000) + ' keep this suffix';
  const titleOnly = 'portfolio '.repeat(110).trim();
  await writeFile(from, `1. **${topic}**: ${rule}\n2. **${titleOnly}**\n`);
  const args = [join(import.meta.dirname, '../ops/local/import-owner-decisions.mjs'), '--from', from,
    '--db', db, '--approved-by', 'owner', '--export-jsonl', out];
  for (const imported of [2, 0]) {
    assert.equal(JSON.parse(execFileSync(process.execPath, args)).imported, imported);
  }
  const legacy = await resolveActiveDecisions({ ledgerPath: out });
  assert.equal(legacy.items.length, 2);
  const summary = legacy.items[0].rule;
  assert.ok(summary.length <= 1000 && summary.endsWith('…') && summary.isWellFormed());
  const ledger = openUnifiedLedger(db);
  try {
    const [decision, second] = ledger.queryRelevantDecisions();
    assert.equal(second.decision, titleOnly);
    assert.equal(decision.id, legacy.ids[0]);
    assert.equal(decision.decision, rule);
  } finally { ledger.close(); }
});

test('v1 summaries leave the inclusive 1000-unit boundary intact', () => {
  for (const length of [999, 1000, 1001]) {
    const decision = 'x'.repeat(length);
    assert.equal(legacyRuleSummary({ topic: decision, decision }), length <= 1000 ? decision : `${'x'.repeat(999)}…`);
  }
});

test('Teamlead and Owner Twin intake see only their repo, before budgeting or hashing the hc slice', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'controller-decisions-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'unified-ledger.db');
  const ledger = openUnifiedLedger(dbPath);
  const decision = 'sqlite-only '.repeat(110).trim();
  try {
    for (const [scope, rule] of [['global', 'Portfolio project: unrelated'], ['project:proj_xy', 'Чужое'],
      ['area:other', 'Not repo-specific'], ['project:proj_x', 'Always run bb thread create --provider old --model obsolete'],
      ['project:proj_x', decision]]) {
      const prop = ledger.proposeDecision(proposal({ scope, decision: rule }));
      ledger.approveProposal(prop.proposal_id, { approvedBy: 'owner' });
    }
    ledger.proposeDecision(proposal({ scope: 'project:proj_x', decision: 'not approved' }));
    const twin = { repo_id: 'proj_x', runtime: 'hc', areas: ['other'] };
    const rows = ledger.queryRelevantDecisions(twin);
    assert.deepEqual(rows.map(row => row.decision), [decision]);
    assert.deepEqual(ledger.exportMarkdown(twin).ids, rows.map(row => row.id));
    for (const options of [{ ...twin, projectId: 'proj_xy' }, { repo_id: undefined }, { runtime: 'hc' }]) {
      assert.throws(() => ledger.queryRelevantDecisions(options), /unified_ledger_input_invalid/);
      assert.throws(() => ledger.exportMarkdown(options), /unified_ledger_input_invalid/);
    }
  } finally { ledger.close(); }
  const slice = readUnifiedDecisionSlice({ dbPath, projectId: 'proj_x' }); // Teamlead's enrolled repo_id
  assert.deepEqual(slice, readUnifiedDecisionSlice({ dbPath, repo_id: 'proj_x', runtime: 'hc' }));
  assert.equal(slice.total, 1);
  assert.ok(slice.items[0].rule.endsWith(decision));
  const prompt = teamleadIntakePrompt({ requestBlock: 'Plan it.', decisions: slice,
    memory: { text: '', ids: [], digest: 'a'.repeat(64) } });
  assert.ok(prompt.includes(slice.text));
  assert.doesNotMatch(prompt, /Portfolio|Чужое|bb thread create|Not repo-specific/);
  assert.equal(readUnifiedDecisionSlice({ dbPath, repo_id: 'proj_x', runtime: 'bb' }).total, 2);
  assert.equal(readUnifiedDecisionSlice({ dbPath, repo_id: 'unused' }).total, 0);
  for (const options of [{}, { repo_id: '' }, { repo_id: null }, { repo_id: 'proj_x', projectId: 'proj_xy' }]) {
    assert.throws(() => readUnifiedDecisionSlice({ dbPath, ...options }), /unified_ledger_input_invalid/);
  }
});

function proposal(overrides = {}) {
  return {
    scope: 'global',
    topic: 'release policy',
    decision: 'release only on owner approval',
    rationale: 'owner gate is mandatory',
    applicability: 'all releases',
    proposedBy: 'cto',
    ...overrides,
  };
}

test('proposeDecision stays invisible to queryRelevantDecisions until approved', () => {
  const ledger = openUnifiedLedger(':memory:');
  try {
    const prop = ledger.proposeDecision(proposal());
    assert.equal(prop.status, 'pending');
    assert.equal(ledger.queryRelevantDecisions({}).length, 0);
    assert.equal(ledger.queryRelevantDecisions({ projectId: 'anyproj' }).length, 0);
    ledger.approveProposal(prop.proposal_id, { approvedBy: 'owner' });
    const rows = ledger.queryRelevantDecisions({});
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'active');
    assert.equal(rows[0].decision, 'release only on owner approval');
    assert.equal(rows[0].approved_by, 'owner');
  } finally { ledger.close(); }
});

test('approveProposal is atomic and supersedes the old decision', () => {
  const ledger = openUnifiedLedger(':memory:');
  try {
    const first = ledger.proposeDecision(proposal({ decision: 'old rule' }));
    const active1 = ledger.approveProposal(first.proposal_id, { approvedBy: 'owner' });
    const second = ledger.proposeDecision(proposal({ decision: 'new rule' }));
    const active2 = ledger.approveProposal(second.proposal_id,
      { approvedBy: 'owner', supersedesId: active1.id });
    const rows = ledger.queryRelevantDecisions({});
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, active2.id);
    assert.equal(rows[0].decision, 'new rule');
    // the old decision is tombstoned, not deleted
    const all = ledger.queryRelevantDecisions({ query: 'old rule' });
    assert.equal(all.length, 0);
    // supersede of a non-active or missing decision is rejected fail-closed
    const third = ledger.proposeDecision(proposal({ decision: 'third rule' }));
    assert.throws(() => ledger.approveProposal(third.proposal_id,
      { approvedBy: 'owner', supersedesId: active1.id }), /^Error: unified_ledger_supersedes_invalid$/);
    assert.throws(() => ledger.approveProposal(third.proposal_id,
      { approvedBy: 'owner', supersedesId: 'missing-id' }), /^Error: unified_ledger_supersedes_invalid$/);
    // failed approvals leave the proposal pending — no partial state
    assert.equal(ledger.approveProposal(third.proposal_id, { approvedBy: 'owner' }).status, 'active');
  } finally { ledger.close(); }
});

test('approveProposal supports overrideDecision text', () => {
  const ledger = openUnifiedLedger(':memory:');
  try {
    const prop = ledger.proposeDecision(proposal({ decision: 'draft text' }));
    const active = ledger.approveProposal(prop.proposal_id,
      { approvedBy: 'owner', overrideDecision: 'final text' });
    assert.equal(active.decision, 'final text');
    assert.throws(() => ledger.approveProposal(ledger.proposeDecision(proposal()).proposal_id,
      { approvedBy: 'owner', overrideDecision: '  ' }), /^Error: unified_ledger_input_invalid$/);
  } finally { ledger.close(); }
});

test('rejectProposal marks the proposal rejected and it can never be approved', () => {
  const ledger = openUnifiedLedger(':memory:');
  try {
    const prop = ledger.proposeDecision(proposal());
    const rejected = ledger.rejectProposal(prop.proposal_id, { rejectedBy: 'owner', reason: 'out of scope' });
    assert.equal(rejected.status, 'rejected');
    assert.equal(rejected.rejected_by, 'owner');
    assert.equal(rejected.rejection_reason, 'out of scope');
    assert.equal(ledger.queryRelevantDecisions({}).length, 0);
    assert.throws(() => ledger.approveProposal(prop.proposal_id, { approvedBy: 'owner' }),
      /^Error: unified_ledger_proposal_not_pending$/);
    assert.throws(() => ledger.rejectProposal(prop.proposal_id, { rejectedBy: 'owner' }),
      /^Error: unified_ledger_proposal_not_pending$/);
  } finally { ledger.close(); }
});

test('missing proposals and empty approvedBy are rejected fail-closed', () => {
  const ledger = openUnifiedLedger(':memory:');
  try {
    const prop = ledger.proposeDecision(proposal());
    for (const bad of ['', '   ', undefined, null]) {
      assert.throws(() => ledger.approveProposal(prop.proposal_id, { approvedBy: bad }),
        /^Error: unified_ledger_approver_required$/, JSON.stringify(bad));
    }
    assert.throws(() => ledger.approveProposal('no-such-id', { approvedBy: 'owner' }),
      /^Error: unified_ledger_proposal_not_found$/);
    assert.throws(() => ledger.rejectProposal('no-such-id', { rejectedBy: 'owner' }),
      /^Error: unified_ledger_proposal_not_found$/);
    // double approval is impossible
    ledger.approveProposal(prop.proposal_id, { approvedBy: 'owner' });
    assert.throws(() => ledger.approveProposal(prop.proposal_id, { approvedBy: 'owner' }),
      /^Error: unified_ledger_proposal_not_pending$/);
  } finally { ledger.close(); }
});

test('queryRelevantDecisions filters scopes strictly: global + project:X, never project:Y', () => {
  const ledger = openUnifiedLedger(':memory:');
  try {
    for (const [scope, topic] of [
      ['global', 'g-topic'],
      ['project:proj_x', 'x-topic'],
      ['project:proj_y', 'y-secret-topic'],
      ['area:finops', 'area-topic'],
    ]) {
      const prop = ledger.proposeDecision(proposal({ scope, topic }));
      ledger.approveProposal(prop.proposal_id, { approvedBy: 'owner' });
    }
    const x = ledger.queryRelevantDecisions({ projectId: 'proj_x' });
    assert.deepEqual(x.map(r => r.topic).sort(), ['g-topic', 'x-topic']);
    const xWithArea = ledger.queryRelevantDecisions({ projectId: 'proj_x', areas: ['finops'] });
    assert.deepEqual(xWithArea.map(r => r.topic).sort(), ['area-topic', 'g-topic', 'x-topic']);
    const globalOnly = ledger.queryRelevantDecisions({});
    assert.deepEqual(globalOnly.map(r => r.topic), ['g-topic']);
    const y = ledger.queryRelevantDecisions({ projectId: 'proj_y' });
    assert.equal(y.length, 2);
    assert.ok(!xWithArea.some(r => r.topic === 'y-secret-topic'));
  } finally { ledger.close(); }
});

test('queryRelevantDecisions applies keyword query and limit deterministically', () => {
  const ledger = openUnifiedLedger(':memory:');
  try {
    for (const topic of ['alpha one', 'beta two', 'alpha three']) {
      const prop = ledger.proposeDecision(proposal({ topic, decision: `body of ${topic}` }));
      ledger.approveProposal(prop.proposal_id, { approvedBy: 'owner' });
    }
    const alpha = ledger.queryRelevantDecisions({ query: 'ALPHA' });
    assert.equal(alpha.length, 2);
    assert.deepEqual(alpha.map(r => r.topic), ['alpha one', 'alpha three']);
    const limited = ledger.queryRelevantDecisions({ limit: 2 });
    assert.equal(limited.length, 2);
    assert.deepEqual(limited.map(r => r.topic), ['alpha one', 'beta two']);
    // deterministic across repeated calls
    assert.deepEqual(ledger.queryRelevantDecisions({}), ledger.queryRelevantDecisions({}));
  } finally { ledger.close(); }
});

test('exportMarkdown renders deterministic markdown with stable digest', () => {
  const ledger = openUnifiedLedger(':memory:');
  try {
    const g = ledger.proposeDecision(proposal({ scope: 'global', topic: 'g', decision: 'global rule' }));
    ledger.approveProposal(g.proposal_id, { approvedBy: 'owner' });
    const x = ledger.proposeDecision(proposal({ scope: 'project:proj_x', topic: 'x', decision: 'project rule' }));
    ledger.approveProposal(x.proposal_id, { approvedBy: 'owner' });
    const first = ledger.exportMarkdown({ projectId: 'proj_x' });
    const second = ledger.exportMarkdown({ projectId: 'proj_x' });
    assert.equal(first.markdown, second.markdown);
    assert.equal(first.digest, second.digest);
    assert.match(first.digest, /^[a-f0-9]{64}$/);
    assert.match(first.markdown, /^# Owner Decision Ledger/);
    assert.match(first.markdown, /## global/);
    assert.match(first.markdown, /## project:proj_x/);
    assert.match(first.markdown, /global rule/);
    assert.equal(first.truncated, false);
    assert.equal(first.total, 2);
    // different project view — different digest
    const other = ledger.exportMarkdown({ projectId: 'proj_y' });
    assert.notEqual(other.digest, first.digest);
    // bounded truncation
    const tiny = ledger.exportMarkdown({ projectId: 'proj_x', maxChars: 200 });
    assert.ok(tiny.markdown.length <= 200);
    assert.equal(tiny.truncated, true);
    assert.match(tiny.digest, /^[a-f0-9]{64}$/);
  } finally { ledger.close(); }
});

test('ledger persists across close and reopen on a file-backed database', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'unified-ledger-'));
  try {
    const dbPath = join(dir, 'ledger.sqlite');
    const ledger = openUnifiedLedger(dbPath);
    const prop = ledger.proposeDecision(proposal({ topic: 'persisted' }));
    const active = ledger.approveProposal(prop.proposal_id, { approvedBy: 'owner' });
    const before = ledger.exportMarkdown({});
    ledger.close();

    const reopened = openUnifiedLedger(dbPath);
    const rows = reopened.queryRelevantDecisions({});
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, active.id);
    assert.equal(rows[0].topic, 'persisted');
    const after = reopened.exportMarkdown({});
    assert.equal(after.digest, before.digest);
    assert.equal(after.markdown, before.markdown);
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('v1 SQL rows seed the checksummed journal exactly once without changing IDs or pending order', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-v1-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'v1.sqlite');
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec(`CREATE TABLE decision_proposals (proposal_id TEXT PRIMARY KEY, scope TEXT, topic TEXT,
    decision TEXT, rationale TEXT, applicability TEXT, proposed_by TEXT, status TEXT, rejected_by TEXT,
    rejection_reason TEXT, created_at TEXT);
    INSERT INTO decision_proposals VALUES ('b','global','first','B','','','p','pending',NULL,NULL,'2020-01-01'),
    ('a','global','second','A','','','p','pending',NULL,NULL,'2020-01-01');
    CREATE TABLE decisions (id TEXT PRIMARY KEY, scope TEXT, topic TEXT, decision TEXT, rationale TEXT,
    applicability TEXT, status TEXT, superseded_by TEXT, approved_by TEXT, approved_at TEXT, created_at TEXT);
    INSERT INTO decisions VALUES ('old','global','prior','original','','','active',NULL,'owner','2019','2019');`);
  const pending = db.prepare('SELECT * FROM decision_proposals ORDER BY rowid').all();
  const active = db.prepare('SELECT * FROM decisions').all();
  const ledger = openUnifiedLedger(path);
  t.after(() => ledger.close());
  assert.deepEqual(ledger.listPendingProposals(), pending);
  assert.deepEqual(ledger.queryRelevantDecisions(), active);
  const newer = ledger.approveProposal('b', { approvedBy: 'owner', supersedesId: 'old' });
  ledger.close();
  const reopened = openUnifiedLedger(path);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.listPendingProposals(), pending.slice(1));
  assert.deepEqual(reopened.queryRelevantDecisions(), [newer]);
  assert.deepEqual(db.prepare('SELECT * FROM decisions WHERE id=?').get(newer.id), newer);
  const lines = db.prepare('SELECT line FROM ledger_records ORDER BY rowid').all();
  assert.equal(lines.length, 6, 'three baseline rows plus three atomic approval changes');
  for (const { line } of lines) {
    assert.ok(line.endsWith('\n'));
    const row = JSON.parse(line);
    assert.equal(row.sha256, recordDigest(row));
  }
});

test('a failed SQL projection rolls back the journal; a modified journal record fails closed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-integrity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'ledger.sqlite');
  const ledger = openUnifiedLedger(path);
  t.after(() => ledger.close());
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  const prop = ledger.proposeDecision(proposal());
  db.exec(`CREATE TRIGGER refuse_approval BEFORE UPDATE ON decision_proposals
    BEGIN SELECT RAISE(ABORT, 'projection refused'); END`);
  assert.throws(() => ledger.approveProposal(prop.proposal_id, { approvedBy: 'owner' }), /projection refused/);
  assert.deepEqual(ledger.listPendingProposals(), [prop]);
  assert.deepEqual(ledger.queryRelevantDecisions(), []);
  assert.equal(db.prepare('SELECT count(*) AS n FROM ledger_records').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM decisions').get().n, 0);
  db.exec('DROP TRIGGER refuse_approval');
  db.exec(`UPDATE ledger_records SET line=json_set(line, '$.row.decision', 'altered') || char(10)`);
  assert.throws(() => ledger.listPendingProposals(), /decision_ledger_tampered/);
  assert.throws(() => ledger.approveProposal(prop.proposal_id, { approvedBy: 'owner' }), /decision_ledger_tampered/);
});

test('invalid input is rejected fail-closed and closed ledger refuses operations', () => {
  const ledger = openUnifiedLedger(':memory:');
  assert.throws(() => ledger.proposeDecision(proposal({ scope: 'project:' })),
    /^Error: unified_ledger_scope_invalid$/);
  assert.throws(() => ledger.proposeDecision(proposal({ scope: 'bogus' })),
    /^Error: unified_ledger_scope_invalid$/);
  assert.throws(() => ledger.proposeDecision(proposal({ topic: '' })),
    /^Error: unified_ledger_input_invalid$/);
  assert.throws(() => ledger.proposeDecision(proposal({ decision: '' })),
    /^Error: unified_ledger_input_invalid$/);
  assert.throws(() => ledger.proposeDecision(proposal({ proposedBy: '' })),
    /^Error: unified_ledger_input_invalid$/);
  assert.throws(() => openUnifiedLedger(''), /^Error: unified_ledger_path_invalid$/);
  ledger.close();
  assert.throws(() => ledger.queryRelevantDecisions({}), /^Error: unified_ledger_closed$/);
  assert.throws(() => ledger.proposeDecision(proposal()), /^Error: unified_ledger_closed$/);
});

test('listPendingProposals returns only pending proposals oldest first', () => {
  const ledger = openUnifiedLedger(':memory:');
  try {
    assert.deepEqual(ledger.listPendingProposals(), []);
    const first = ledger.proposeDecision(proposal({ topic: 'first-in-queue' }));
    const second = ledger.proposeDecision(proposal({ topic: 'second-in-queue' }));
    const third = ledger.proposeDecision(proposal({ topic: 'third-in-queue' }));
    let pending = ledger.listPendingProposals();
    assert.deepEqual(pending.map(row => row.topic), ['first-in-queue', 'second-in-queue', 'third-in-queue']);
    assert.ok(pending.every(row => row.status === 'pending'));
    // created_at упорядочен по неубыванию — детерминированная очередь на аппрув.
    for (let i = 1; i < pending.length; i += 1) {
      assert.ok(pending[i - 1].created_at <= pending[i].created_at);
    }
    // Одобренные и отклонённые предложения выпадают из очереди навсегда.
    ledger.approveProposal(first.proposal_id, { approvedBy: 'owner' });
    ledger.rejectProposal(second.proposal_id, { rejectedBy: 'owner' });
    pending = ledger.listPendingProposals();
    assert.deepEqual(pending.map(row => row.topic), ['third-in-queue']);
    ledger.approveProposal(third.proposal_id, { approvedBy: 'owner' });
    assert.deepEqual(ledger.listPendingProposals(), []);
  } finally { ledger.close(); }
});

test('rejectProposal is atomic across concurrent connections: approve+reject cannot split-brain', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'unified-ledger-race-'));
  try {
    const dbPath = join(dir, 'ledger.sqlite');
    const setup = openUnifiedLedger(dbPath);
    const prop = setup.proposeDecision(proposal());
    setup.close();

    // Два независимых подключения к одному файлу: оба видели предложение
    // pending, но только первый терминальный переход побеждает.
    const ledgerA = openUnifiedLedger(dbPath);
    const ledgerB = openUnifiedLedger(dbPath);
    const approved = ledgerA.approveProposal(prop.proposal_id, { approvedBy: 'owner' });
    assert.equal(approved.status, 'active');
    assert.throws(() => ledgerB.rejectProposal(prop.proposal_id, { rejectedBy: 'owner' }),
      /^Error: unified_ledger_proposal_not_pending$/);
    // Состояние не расщеплено: предложение approved, решение active.
    const final = openUnifiedLedger(dbPath);
    assert.equal(final.listPendingProposals().length, 0);
    const rows = final.queryRelevantDecisions({});
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, approved.id);
    // И обратная гонка: reject побеждает — approve невозможен.
    const second = final.proposeDecision(proposal({ topic: 'race two' }));
    final.close();
    const ledgerC = openUnifiedLedger(dbPath);
    const ledgerD = openUnifiedLedger(dbPath);
    ledgerC.rejectProposal(second.proposal_id, { rejectedBy: 'owner', reason: 'no' });
    assert.throws(() => ledgerD.approveProposal(second.proposal_id, { approvedBy: 'owner' }),
      /^Error: unified_ledger_proposal_not_pending$/);
    assert.equal(ledgerD.queryRelevantDecisions({ query: 'race two' }).length, 0);
    ledgerA.close();
    ledgerB.close();
    ledgerC.close();
    ledgerD.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ledger uses WAL journal mode on file-backed databases', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'unified-ledger-wal-'));
  try {
    const dbPath = join(dir, 'ledger.sqlite');
    const ledger = openUnifiedLedger(dbPath);
    ledger.close();
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(dbPath);
    assert.equal(raw.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    const index = raw.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_decisions_status_scope_created'").get();
    assert.equal(index.name, 'idx_decisions_status_scope_created');
    raw.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('exportMarkdown supports project alias and optional areas array', () => {
  const ledger = openUnifiedLedger(':memory:');
  try {
    for (const [scope, topic] of [
      ['global', 'g-topic'],
      ['project:proj_x', 'x-topic'],
      ['area:finops', 'finops-topic'],
    ]) {
      const prop = ledger.proposeDecision(proposal({ scope, topic }));
      ledger.approveProposal(prop.proposal_id, { approvedBy: 'owner' });
    }
    const byAlias = ledger.exportMarkdown({ project: 'proj_x' });
    const byLegacy = ledger.exportMarkdown({ projectId: 'proj_x' });
    assert.equal(byAlias.markdown, byLegacy.markdown);
    assert.equal(byAlias.digest, byLegacy.digest);
    assert.equal(byAlias.total, 2);
    assert.ok(!byAlias.markdown.includes('finops-topic'));

    const withAreas = ledger.exportMarkdown({ project: 'proj_x', areas: ['finops'] });
    assert.equal(withAreas.total, 3);
    assert.ok(withAreas.markdown.includes('finops-topic'));
    assert.ok(withAreas.markdown.includes('## area:finops'));
    assert.equal(withAreas.ids.length, 3);
    // areas с префиксом area: тоже принимаются.
    const prefixed = ledger.exportMarkdown({ project: 'proj_x', areas: ['area:finops'] });
    assert.equal(prefixed.markdown, withAreas.markdown);
    // Противоречивые project/projectId отклоняются fail-closed.
    assert.throws(() => ledger.exportMarkdown({ project: 'proj_x', projectId: 'proj_y' }),
      /^Error: unified_ledger_input_invalid$/);
  } finally { ledger.close(); }
});

test('exportMarkdown truncates strictly on whole decision entry boundaries', () => {
  const ledger = openUnifiedLedger(':memory:');
  try {
    const ids = [];
    for (let i = 0; i < 6; i += 1) {
      const prop = ledger.proposeDecision(proposal({
        topic: `topic number ${i}`,
        decision: `decision body ${i} with some additional payload text`,
      }));
      const active = ledger.approveProposal(prop.proposal_id, { approvedBy: 'owner' });
      ids.push(active.id);
    }
    const full = ledger.exportMarkdown({});
    assert.equal(full.truncated, false);
    assert.deepEqual(full.ids, ids);
    assert.equal(full.total, 6);
    // Подбираем бюджет, в который помещается строго часть записей.
    const fullLength = full.markdown.length;
    const budget = Math.floor(fullLength / 2);
    const cut = ledger.exportMarkdown({ maxChars: budget });
    assert.equal(cut.truncated, true);
    assert.ok(cut.markdown.length <= budget);
    assert.ok(cut.ids.length < 6);
    assert.ok(cut.ids.length >= 1);
    assert.equal(cut.total, 6);
    // ids — ровно те записи, что попали в markdown, в исходном порядке.
    assert.deepEqual(cut.ids, ids.slice(0, cut.ids.length));
    for (const id of cut.ids) {
      assert.ok(cut.markdown.includes(id), `included id ${id} must be in markdown`);
    }
    for (const id of ids.slice(cut.ids.length)) {
      assert.ok(!cut.markdown.includes(id), `omitted id ${id} must not leak into markdown`);
    }
    // Каждая показанная запись завершена целиком: нет среза посередине —
    // перед маркером последняя строка записи всегда заканчиваетcя меткой approved.
    const marker = `_Truncated: showing ${cut.ids.length} of 6 decision entries._`;
    assert.ok(cut.markdown.includes(marker));
    assert.ok(cut.markdown.endsWith('_\n'));
    const bodyBeforeMarker = cut.markdown.slice(0, cut.markdown.indexOf(marker));
    const lastLine = bodyBeforeMarker.trimEnd().split('\n').at(-1);
    assert.match(lastLine, /— approved by owner at \S+$/);
    // Детерминизм усечения.
    const again = ledger.exportMarkdown({ maxChars: budget });
    assert.equal(again.markdown, cut.markdown);
    assert.equal(again.digest, cut.digest);
    assert.deepEqual(again.ids, cut.ids);
  } finally { ledger.close(); }
});

test('exportMarkdown degenerate tiny budget keeps header and marker without mid-entry slices', () => {
  const ledger = openUnifiedLedger(':memory:');
  try {
    const prop = ledger.proposeDecision(proposal({
      topic: 'wide topic',
      decision: 'very long decision body '.repeat(30).trim(),
    }));
    ledger.approveProposal(prop.proposal_id, { approvedBy: 'owner' });
    const tiny = ledger.exportMarkdown({ maxChars: 120 });
    assert.equal(tiny.truncated, true);
    assert.equal(tiny.ids.length, 0);
    assert.equal(tiny.total, 1);
    assert.ok(tiny.markdown.length <= 120);
    assert.ok(tiny.markdown.startsWith('# Owner Decision Ledger'));
    assert.ok(tiny.markdown.includes('_Truncated: showing 0 of 1 decision entries._'));
    // Запись не срезана посередине — её просто нет в выводе.
    assert.ok(!tiny.markdown.includes('very long decision body'));
  } finally { ledger.close(); }
});

test('readAllUnifiedRows reads active, superseded, and revoked heads read-only without creating or migrating DB', async t => {
  assert.equal(typeof unifiedLedger.readAllUnifiedRows, 'function', 'readAllUnifiedRows must be exported');
  const { readAllUnifiedRows, readActiveUnifiedRows } = unifiedLedger;
  const dir = await mkdtemp(join(tmpdir(), 'unified-read-all-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const missing = join(dir, 'never-created.sqlite');
  assert.throws(() => readAllUnifiedRows(missing));
  assert.equal(existsSync(missing), false, 'readAllUnifiedRows must never create a missing database');

  // Unmigrated v1 SQLite database without ledger_records must fail closed without migrating.
  const v1Path = join(dir, 'v1-only.sqlite');
  const v1Db = new DatabaseSync(v1Path);
  v1Db.exec('CREATE TABLE decisions (id TEXT PRIMARY KEY, status TEXT)');
  v1Db.close();
  assert.throws(() => readAllUnifiedRows(v1Path));
  const checkV1 = new DatabaseSync(v1Path, { readOnly: true });
  try {
    assert.equal(checkV1.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ledger_records'").get(), undefined);
  } finally { checkV1.close(); }

  for (const invalidPath of ['', null, undefined, 42]) {
    assert.throws(() => readAllUnifiedRows(invalidPath), /unified_ledger_path_invalid/);
  }

  const vault = join(dir, 'vault');
  const worktree = join(dir, 'wt');
  await mkdir(vault, { mode: 0o700 });
  await mkdir(worktree, { mode: 0o700 });
  const dbPath = join(vault, 'ledger.sqlite');
  const ledger = openUnifiedLedger(dbPath);
  const p1 = ledger.proposeDecision(proposal({ topic: 'one', decision: 'first active then superseded' }));
  const r1 = ledger.approveProposal(p1.proposal_id, { approvedBy: 'owner' });
  const p2 = ledger.proposeDecision(proposal({ topic: 'one', decision: 'second active' }));
  const r2 = ledger.approveProposal(p2.proposal_id, { approvedBy: 'owner', supersedesId: r1.id });
  const p3 = ledger.proposeDecision(proposal({ topic: 'two', decision: 'to be revoked' }));
  const r3 = ledger.approveProposal(p3.proposal_id, { approvedBy: 'owner' });
  ledger.close();
  await revokeDecision({ dbPath, id: r3.id, revokedBy: 'owner', worktree });

  // Read-only permissions on file must still succeed.
  await chmod(dbPath, 0o400);
  t.after(() => chmod(dbPath, 0o600).catch(() => {}));
  const allFirst = readAllUnifiedRows(dbPath);
  const allSecond = readAllUnifiedRows(dbPath);
  assert.deepEqual(allFirst, allSecond);
  assert.equal(allFirst.length, 3);
  assert.deepEqual(allFirst.map(r => [r.id, r.status]), [
    [r1.id, 'superseded'],
    [r2.id, 'active'],
    [r3.id, 'revoked'],
  ]);
  assert.equal(allFirst[0].superseded_by, r2.id);
  assert.deepEqual(readActiveUnifiedRows(dbPath).map(r => r.id), [r2.id]);
});

test('computeLedgerDigest hashes canonical active rows sorted by id and ignores non-active rows', async t => {
  assert.equal(typeof unifiedLedger.computeLedgerDigest, 'function', 'computeLedgerDigest must be exported');
  const { computeLedgerDigest, readAllUnifiedRows } = unifiedLedger;
  const dir = await mkdtemp(join(tmpdir(), 'unified-digest-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'ledger.sqlite');
  const ledger = openUnifiedLedger(dbPath);
  const emptyDigest = computeLedgerDigest([]);
  assert.match(emptyDigest, /^[a-f0-9]{64}$/);
  assert.equal(computeLedgerDigest(dbPath), emptyDigest);

  const p1 = ledger.proposeDecision(proposal({ topic: 'alpha', decision: 'rule A' }));
  const r1 = ledger.approveProposal(p1.proposal_id, { approvedBy: 'owner' });
  const p2 = ledger.proposeDecision(proposal({ topic: 'beta', decision: 'rule B' }));
  const r2 = ledger.approveProposal(p2.proposal_id, { approvedBy: 'owner' });
  const p3 = ledger.proposeDecision(proposal({ topic: 'beta', decision: 'rule B v2' }));
  const r3 = ledger.approveProposal(p3.proposal_id, { approvedBy: 'owner', supersedesId: r2.id });
  ledger.close();

  const dbDigest = computeLedgerDigest(dbPath);
  const allRows = readAllUnifiedRows(dbPath);
  assert.equal(computeLedgerDigest(allRows), dbDigest);
  assert.equal(computeLedgerDigest([...allRows].reverse()), dbDigest);
  assert.equal(computeLedgerDigest([r3, r1]), dbDigest);
  assert.equal(computeLedgerDigest([r1, r3]), dbDigest);

  // Adding a revoked or superseded row does not alter the active ledger digest.
  assert.equal(computeLedgerDigest([r1, r3, { ...r2, status: 'revoked' }]), dbDigest);

  // Changing any canonical active field changes the digest.
  assert.notEqual(computeLedgerDigest([{ ...r1, decision: 'rule A changed' }, r3]), dbDigest);
  assert.notEqual(computeLedgerDigest([{ ...r1, rationale: 'changed' }, r3]), dbDigest);
  assert.notEqual(computeLedgerDigest([{ ...r1, approved_by: 'other' }, r3]), dbDigest);

  for (const invalid of [null, undefined, 123, {}, '']) {
    assert.throws(() => computeLedgerDigest(invalid));
  }
  assert.throws(() => computeLedgerDigest([null]), /unified_ledger_input_invalid/);
  assert.throws(() => computeLedgerDigest([[]]), /unified_ledger_input_invalid/);
});

test('unified ledger rows integrate end-to-end with verbatim quote verification and latest-amendment resolution', async t => {
  const quoteModulePath = fileURLToPath(new URL('./decision-quote.mjs', import.meta.url));
  assert.equal(existsSync(quoteModulePath), true, 'board_pipeline/decision-quote.mjs must exist');
  const { decisionTextSha256, extractDecisionRecord, resolveLatestDecision, verifyVerbatimQuote } = await import('./decision-quote.mjs');
  const { readAllUnifiedRows } = unifiedLedger;
  assert.equal(typeof readAllUnifiedRows, 'function');

  const dir = await mkdtemp(join(tmpdir(), 'unified-quote-int-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const vault = join(dir, 'vault');
  const worktree = join(dir, 'wt');
  await mkdir(vault, { mode: 0o700 });
  await mkdir(worktree, { mode: 0o700 });
  const dbPath = join(vault, 'ledger.sqlite');
  const ledger = openUnifiedLedger(dbPath);
  const prov = (id, date, text, supersedes = null) => JSON.stringify({
    source: 'owner-portfolio', portfolio_id: id, date, supersedes, sha256: decisionTextSha256(text),
  });
  const p1 = ledger.proposeDecision(proposal({
    scope: 'project:demo', topic: 'Format', decision: 'Use CSV.', rationale: prov('D-1', '2026-11-01', 'Use CSV.'), applicability: 'reversible',
  }));
  const r1 = ledger.approveProposal(p1.proposal_id, { approvedBy: 'owner' });
  const p2 = ledger.proposeDecision(proposal({
    scope: 'project:demo', topic: 'Format', decision: 'Use YAML.\n  Strict indent.', rationale: prov('D-1', '2026-11-10', 'Use YAML.\n  Strict indent.'), applicability: 'reversible',
  }));
  const r2 = ledger.approveProposal(p2.proposal_id, { approvedBy: 'owner', supersedesId: r1.id });
  const p3 = ledger.proposeDecision(proposal({
    scope: 'global', topic: 'Temp', decision: 'Allow temporary bypass.', rationale: prov('D-2', '2026-11-11', 'Allow temporary bypass.'), applicability: 'matching',
  }));
  const r3 = ledger.approveProposal(p3.proposal_id, { approvedBy: 'owner' });
  const p4 = ledger.proposeDecision(proposal({
    scope: 'global', topic: 'BadDigest', decision: 'Actual text.', rationale: JSON.stringify({
      source: 'owner-portfolio', portfolio_id: 'D-3', date: '2026-11-12', supersedes: null, sha256: '0'.repeat(64),
    }), applicability: 'matching',
  }));
  const r4 = ledger.approveProposal(p4.proposal_id, { approvedBy: 'owner' });
  ledger.close();
  await revokeDecision({ dbPath, id: r3.id, revokedBy: 'owner', worktree });

  const all = readAllUnifiedRows(dbPath);
  assert.equal(extractDecisionRecord(all[1]).digest_ok, true);
  assert.equal(extractDecisionRecord(all[3]).digest_ok, false);
  assert.equal(extractDecisionRecord(null), null);
  assert.throws(() => decisionTextSha256(null));

  // Latest amendment wins for D-1; old UUID is superseded; revoked and corrupt fail closed.
  const latest = resolveLatestDecision(all, 'd-1', { projectId: 'demo' });
  assert.equal(latest.status, 'active');
  assert.equal(latest.latest.id, r2.id);
  const okExact = verifyVerbatimQuote({ dbPath, decisionId: 'D-1', quote: 'Use YAML.\n  Strict indent.', projectId: 'demo', principal: 'owner' });
  assert.equal(okExact.ok, true);
  assert.equal(okExact.matchType, 'exact');
  assert.equal(okExact.decisionId, r2.id);
  const okSub = verifyVerbatimQuote({ dbPath, decisionId: r2.id, quote: 'Strict indent.', projectId: 'demo' });
  assert.equal(okSub.ok, true);
  assert.equal(okSub.matchType, 'substring');
  assert.deepEqual(verifyVerbatimQuote({ dbPath, decisionId: 'D-1', quote: 'Use CSV.', projectId: 'demo' }), { ok: false, reason: 'quote_not_verbatim' });
  assert.deepEqual(verifyVerbatimQuote({ dbPath, decisionId: r1.id, quote: 'Use CSV.', projectId: 'demo' }), { ok: false, reason: 'decision_superseded', supersededBy: r2.id });
  assert.deepEqual(verifyVerbatimQuote({ dbPath, decisionId: 'D-2', quote: 'Allow temporary bypass.' }), { ok: false, reason: 'decision_revoked' });
  assert.deepEqual(verifyVerbatimQuote({ dbPath, decisionId: 'D-3', quote: 'Actual text.' }), { ok: false, reason: 'digest_mismatch' });
  assert.deepEqual(verifyVerbatimQuote({ dbPath, decisionId: 'D-1', quote: 'Strict indent.', projectId: 'other' }), { ok: false, reason: 'scope_mismatch' });
  assert.deepEqual(verifyVerbatimQuote({ dbPath, decisionId: 'D-1', quote: 'Strict indent.' }), { ok: false, reason: 'scope_mismatch' });
  assert.deepEqual(verifyVerbatimQuote({ dbPath, decisionId: 'D-1', quote: 'Strict indent.', projectId: 'demo', principal: 'wrong' }), { ok: false, reason: 'principal_mismatch' });
  assert.deepEqual(verifyVerbatimQuote({ dbPath, decisionId: 'D-999', quote: 'x' }), { ok: false, reason: 'decision_not_found' });
  assert.deepEqual(verifyVerbatimQuote({ dbPath, decisionId: '', quote: 'x' }), { ok: false, reason: 'invalid_decision_id' });
  assert.deepEqual(verifyVerbatimQuote({ dbPath, decisionId: 'D-1', quote: '   ' }), { ok: false, reason: 'invalid_quote' });
  assert.deepEqual(verifyVerbatimQuote({ dbPath, decisionId: 'D-1', quote: 'a'.repeat(4001) }), { ok: false, reason: 'invalid_quote' });

  // Synthetic cycle, ambiguous tie, unlinked newer amendment, and supersedes link checks.
  const u1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const u2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const u3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const row = (id, portfolio_id, decision, extra = {}) => ({
    id, scope: 'global', topic: portfolio_id, decision, applicability: 'reversible', status: 'active',
    superseded_by: null, approved_by: 'owner', approved_at: '2026-11-20T00:00:00.000Z', created_at: '2026-11-20T00:00:00.000Z',
    rationale: JSON.stringify({ source: 'owner-portfolio', portfolio_id, date: extra.date ?? '2026-11-20', supersedes: extra.supersedes ?? null, sha256: decisionTextSha256(decision) }),
    ...extra,
  });
  assert.deepEqual(verifyVerbatimQuote({
    rows: [row(u1, 'D-1', 'A', { status: 'superseded', superseded_by: u2 }), row(u2, 'D-2', 'B', { status: 'superseded', superseded_by: u1 })],
    decisionId: 'D-1', quote: 'A',
  }), { ok: false, reason: 'supersede_cycle' });
  assert.deepEqual(verifyVerbatimQuote({
    rows: [row(u1, 'D-1', 'A'), row(u2, 'D-1', 'B')],
    decisionId: 'D-1', quote: 'A',
  }), { ok: false, reason: 'decision_ambiguous' });
  assert.deepEqual(verifyVerbatimQuote({
    rows: [row(u1, 'D-1', 'old', { date: '2026-11-01' }), row(u2, 'D-1', 'new', { date: '2026-11-10' })],
    decisionId: 'D-1', quote: 'new',
  }).decisionId, u2);
  assert.deepEqual(verifyVerbatimQuote({
    rows: [row(u1, 'D-1', 'old', { date: '2026-11-01' }), row(u2, 'D-2', 'replacement', { date: '2026-11-10', supersedes: 'D-1' })],
    decisionId: 'D-1', quote: 'old',
  }), { ok: false, reason: 'decision_superseded', supersededBy: u2 });
  assert.deepEqual(verifyVerbatimQuote({
    rows: [row(u1, 'D-1', 'base'), row(u2, 'D-2', 'fork1', { supersedes: 'D-1' }), row(u3, 'D-3', 'fork2', { supersedes: 'D-1' })],
    decisionId: 'D-1', quote: 'base',
  }), { ok: false, reason: 'decision_ambiguous' });
  assert.deepEqual(verifyVerbatimQuote({
    rows: [row(u1, 'D-1', 'A', { status: 'superseded', superseded_by: u2 })],
    decisionId: 'D-1', quote: 'A',
  }), { ok: false, reason: 'decision_superseded', supersededBy: u2 });
  assert.equal(resolveLatestDecision([row(u1, 'D-1', 'A', { approved_at: '2026-11-20T01:00:00.000Z' }), row(u2, 'D-1', 'B', { approved_at: '2026-11-20T05:00:00.000Z' })], 'D-1').latest.id, u2);
  assert.equal(resolveLatestDecision([row(u1, 'D-1', 'A', { date: '2026-11-01' }), row(u2, 'D-1', 'B', { date: '2026-11-10' })], u1).status, 'superseded');
  assert.equal(resolveLatestDecision([row(u1, 'D-1', 'A', { date: '2026-11-01' }), row(u2, 'D-2', 'B', { supersedes: u1 })], u1).supersededBy, u2);
  assert.equal(resolveLatestDecision([row(u1, 'D-1', 'A', { date: '2026-11-01' }), row(u2, 'D-2', 'B', { status: 'superseded', supersedes: 'D-1' }), row(u3, 'D-3', 'C', { supersedes: 'D-1' })], 'D-1').supersededBy, u3);
  assert.equal(resolveLatestDecision([row(u1, 'D-1', 'A', { status: 'superseded', superseded_by: u2 }), row(u2, 'D-1', 'B', { status: 'revoked' })], 'D-1').status, 'revoked');
  assert.equal(resolveLatestDecision([row(u1, 'D-1', 'A', { status: 'superseded', superseded_by: u2 }), row(u2, 'D-1', 'B', { status: 'superseded', superseded_by: u1 })], 'D-1').status, 'cycle');
  assert.equal(resolveLatestDecision([row(u1, 'D-1', 'A', { scope: 'project:alpha' }), row(u2, 'D-2', 'B', { scope: 'project:alpha', supersedes: 'D-1' })], 'D-1').status, 'superseded');
  assert.equal(resolveLatestDecision([row(u1, 'D-1', 'A', { rationale: 'plain text', applicability: undefined })], u1).latest.applicability, '');
  assert.equal(extractDecisionRecord({ ...row(u1, 'D-1', 'A'), rationale: '{invalid json' }).stored_sha256, null);
  assert.equal(extractDecisionRecord({ ...row(u1, 'D-1', 'A'), rationale: JSON.stringify({ sha256: 99 }) }).stored_sha256, '99');
  assert.equal(extractDecisionRecord({ ...row(u1, 'D-1', 'A'), decision: null }).digest_ok, false);
  assert.equal(extractDecisionRecord([]), null);
  assert.equal(verifyVerbatimQuote({ rows: [row(u1, 'D-1', 'a'.repeat(4000))], decisionId: 'D-1', quote: 'a'.repeat(4000) }).ok, true);
  assert.deepEqual(verifyVerbatimQuote({ rows: [row(u1, 'D-1', 'A', { scope: null })], decisionId: 'D-1', quote: 'A' }), { ok: false, reason: 'scope_mismatch' });
  assert.deepEqual(verifyVerbatimQuote({ rows: [row(u1, 'D-1', 'A')], decisionId: 'D-1', quote: 'A', principal: '' }), { ok: false, reason: 'principal_mismatch' });
  assert.equal(resolveLatestDecision(null, 'D-1').status, 'not_found');
  assert.equal(resolveLatestDecision([], 'D-1').status, 'not_found');
  assert.equal(resolveLatestDecision([null, { id: null }, row(u1, 'D-1', 'A', { status: 'unknown' })], 'D-1').status, 'corrupt');
  assert.equal(resolveLatestDecision([row(u1, 'D-1', 'A'), row(u1, 'D-1', 'B')], u1).status, 'ambiguous');

  // Regression coverage for explicit null sha256, duplicate UUID via D-N, and timestamp-tied explicit supersedes.
  const nullSha = row(u1, 'D-1', 'Use YAML.', { rationale: JSON.stringify({ portfolio_id: 'D-1', sha256: null }) });
  assert.equal(extractDecisionRecord(nullSha).stored_sha256, null);
  assert.equal(extractDecisionRecord(nullSha).digest_ok, false);
  assert.deepEqual(verifyVerbatimQuote({ rows: [nullSha], decisionId: 'D-1', quote: 'Use YAML.' }), { ok: false, reason: 'digest_mismatch' });
  const omittedSha = row(u1, 'D-1', 'Use YAML.', { rationale: JSON.stringify({ portfolio_id: 'D-1' }) });
  assert.equal(verifyVerbatimQuote({ rows: [omittedSha], decisionId: 'D-1', quote: 'Use YAML.' }).ok, true);

  const dupActiveRevoked = [row(u1, 'D-1', 'Use YAML.', { status: 'active' }), row(u1, 'D-1', 'Use YAML.', { status: 'revoked' })];
  assert.deepEqual(verifyVerbatimQuote({ rows: dupActiveRevoked, decisionId: u1, quote: 'Use YAML.' }), { ok: false, reason: 'decision_ambiguous' });
  assert.deepEqual(verifyVerbatimQuote({ rows: dupActiveRevoked, decisionId: 'D-1', quote: 'Use YAML.' }), { ok: false, reason: 'decision_ambiguous' });
  const dupTargetChain = [row(u1, 'D-1', 'Old'), row(u2, 'D-2', 'New', { supersedes: 'D-1', status: 'active' }), row(u2, 'D-2', 'New', { supersedes: 'D-1', status: 'revoked' })];
  assert.deepEqual(verifyVerbatimQuote({ rows: dupTargetChain, decisionId: 'D-1', quote: 'Old' }), { ok: false, reason: 'decision_ambiguous' });

  const tiedOrdered = [
    row(u1, 'D-1', 'Use CSV.', { status: 'active', date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    row(u2, 'D-1', 'Use YAML.', { status: 'active', supersedes: u1, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
  ];
  const verifiedTied = verifyVerbatimQuote({ rows: tiedOrdered, decisionId: 'D-1', quote: 'Use YAML.' });
  assert.equal(verifiedTied.ok, true);
  assert.equal(verifiedTied.decisionId, u2);
  assert.deepEqual(verifyVerbatimQuote({ rows: tiedOrdered, decisionId: u1, quote: 'Use CSV.' }), { ok: false, reason: 'decision_superseded', supersededBy: u2 });
  const tiedByPtr = [
    row(u1, 'D-1', 'Use CSV.', { status: 'active', superseded_by: u2, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    row(u2, 'D-1', 'Use YAML.', { status: 'active', date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
  ];
  assert.equal(verifyVerbatimQuote({ rows: tiedByPtr, decisionId: 'D-1', quote: 'Use YAML.' }).decisionId, u2);
  const tiedCycle = [
    row(u1, 'D-1', 'A', { status: 'active', supersedes: u2, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    row(u2, 'D-1', 'B', { status: 'active', supersedes: u1, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: tiedCycle, decisionId: 'D-1', quote: 'A' }), { ok: false, reason: 'supersede_cycle' });

  // P0 regression: newer amendment cycle (active or superseded) never hides behind an older active row.
  const newerCycleWithOlder = [
    row(u3, 'D-1', 'Use CSV.', { status: 'active', date: '2026-11-19', approved_at: '2026-11-19T10:00:00.000Z' }),
    row(u1, 'D-1', 'Use YAML.', { status: 'active', superseded_by: u2, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    row(u2, 'D-1', 'Use JSON.', { status: 'active', superseded_by: u1, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: newerCycleWithOlder, decisionId: 'D-1', quote: 'Use CSV.' }), { ok: false, reason: 'supersede_cycle' });
  assert.deepEqual(verifyVerbatimQuote({ rows: newerCycleWithOlder, decisionId: u3, quote: 'Use CSV.' }), { ok: false, reason: 'supersede_cycle' });

  const newerSupersededCycle = [
    row(u3, 'D-1', 'Use CSV.', { status: 'active', date: '2026-11-19', approved_at: '2026-11-19T10:00:00.000Z' }),
    row(u1, 'D-1', 'Use YAML.', { status: 'superseded', superseded_by: u2, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
    row(u2, 'D-1', 'Use JSON.', { status: 'superseded', superseded_by: u1, date: '2026-11-20', approved_at: '2026-11-20T10:00:00.000Z' }),
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: newerSupersededCycle, decisionId: 'D-1', quote: 'Use CSV.' }), { ok: false, reason: 'supersede_cycle' });
  assert.deepEqual(verifyVerbatimQuote({ rows: newerSupersededCycle, decisionId: u3, quote: 'Use CSV.' }), { ok: false, reason: 'supersede_cycle' });

  // P1 regression: older peer cycle never overrides a newer revoked decision verified by UUID.
  const u4 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const revokedNewerThanCycle = [
    row(u4, 'D-1', 'Revoked latest.', { status: 'revoked', date: '2026-11-21', approved_at: '2026-11-21T10:00:00.000Z' }),
    ...newerCycleWithOlder,
  ];
  assert.deepEqual(verifyVerbatimQuote({ rows: revokedNewerThanCycle, decisionId: u4, quote: 'Revoked latest.' }), { ok: false, reason: 'decision_revoked' });
});
