import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { resolveActiveDecisions } from '../../board_pipeline/decision-ledger.mjs';
import { openUnifiedLedger } from '../../board_pipeline/unified-ledger.mjs';
import { parsePortfolio } from './import-owner-decisions.mjs';

const local = import.meta.dirname;
const cli = join(local, 'import-owner-decisions.mjs');
const sync = join(local, 'df-telemetry-sync.sh');
const ingest = join(local, 'df-archive-ingest.sh');
const text = path => readFileSync(path, 'utf8');
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'df-local-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function invoke(exe, args, env = {}, status = 0) {
  const result = spawnSync(exe, args, { encoding: 'utf8', env: { ...process.env, ...env } });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr);
  return result;
}

test('parse numbered bold entries with metadata and exact multi-line source quotes', () => {
  const md = ['# Owner portfolio', '1. unrelated list', '1. **Signing** (date: 2026-11-20, applicability: reversible): Use offline keys',
    '   for releases.', '', '```md', '2. **Not approved**', '```', '12. **Keep backups**'];
  assert.deepEqual(parsePortfolio(md.join('\r\n')), [
    { portfolio_id: 'D-1', scope: 'global', topic: 'Signing', decision: 'Use offline keys\nfor releases.',
      date: '2026-11-20', applicability: 'reversible', supersedes: null, source_quote: 'Use offline keys\nfor releases.' },
    { portfolio_id: 'D-12', scope: 'global', topic: 'Keep backups', decision: 'Keep backups',
      date: null, applicability: 'matching', supersedes: null, source_quote: 'Keep backups' },
  ]);
});

test('parse structured portfolio entries, newest corrections first, without dropping long rules', t => {
  const longRule = `Use private cloud first.\n${'resource-first '.repeat(90).trim()}\nNever depend on removable drives.`;
  const md = [
    '## D-31 — Baseline cloud rule',
    '- scope: project:darkfactory',
    '- date: 2026-11-20',
    '- applicability: matching',
    '',
    'Use the laptop first.',
    '',
    '## D-32 — Cloud correction',
    '- scope: project:darkfactory',
    '- date: 2026-11-26',
    '- applicability: reversible',
    '- supersedes: D-31',
    '- source_quote: |',
    ...longRule.split('\n').map(line => `  ${line}`),
    '',
    '## D-33 — Owner-only push rule',
    '- scope: project:moml-course',
    '- date: 2026-11-26',
    '- applicability: always_owner',
    '',
    'Never push raw moml-course material to public GitHub.',
  ].join('\n');
  const entries = parsePortfolio(md);
  assert.equal(entries.length, 3);
  assert.deepEqual(entries.map(entry => entry.portfolio_id), ['D-33', 'D-32', 'D-31']);
  const correction = entries[1];
  assert.equal(correction.scope, 'project:darkfactory');
  assert.equal(correction.date, '2026-11-26');
  assert.equal(correction.applicability, 'reversible');
  assert.equal(correction.supersedes, 'D-31');
  assert.equal(correction.source_quote, longRule);
  assert.equal(correction.decision, longRule);
  assert.equal(entries[0].applicability, 'always_owner');
});

test('explicit global scope stays global and metadata-like prose remains rule body', () => {
  const [globalRule] = parsePortfolio('## D-1 — Global rule\n- scope: global\n- date: 2026-11-20\n- applicability: reversible\n\nAlways use UTF-8.');
  assert.equal(globalRule.scope, 'global');
  const [fence] = parsePortfolio('## D-15 — Scope fence\n- date: 2026-11-20\n- applicability: matching\n\nDo not widen scope: report external findings in handoff notes.');
  assert.equal(fence.scope, 'global');
  assert.equal(fence.decision, 'Do not widen scope: report external findings in handoff notes.');
});

test('structured corrections supersede their target once and repeat imports are idempotent', t => {
  const dir = fixture(t);
  const db = join(dir, 'unified-ledger.db'), from = join(dir, 'portfolio.md');
  writeFileSync(from, [
    '## D-1 — Diagnostics format',
    '- scope: project:test',
    '- date: 2026-11-20',
    '- applicability: matching',
    '',
    'Use CSV.  Preserve whitespace.',
    '',
    '## D-2 — Diagnostics format correction',
    '- scope: project:test',
    '- date: 2026-11-21',
    '- applicability: reversible',
    '- supersedes: D-1',
    '',
    'Use YAML.\n  Preserve indentation.',
  ].join('\n'));
  const args = [cli, '--db', db, '--from', from, '--approved-by', 'owner'];
  assert.deepEqual(JSON.parse(invoke(process.execPath, args).stdout), { imported: 2, skipped: 0 });
  assert.deepEqual(JSON.parse(invoke(process.execPath, args).stdout), { imported: 0, skipped: 2 });
  const ledger = openUnifiedLedger(db);
  try {
    const rows = ledger.queryRelevantDecisions({ projectId: 'test' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].decision, 'Use YAML.\n  Preserve indentation.');
    assert.equal(rows[0].applicability, 'reversible');
    const provenance = JSON.parse(rows[0].rationale);
    assert.equal(provenance.portfolio_id, 'D-2');
    assert.equal(provenance.date, '2026-11-21');
    assert.equal(provenance.supersedes, 'D-1');
  } finally { ledger.close(); }
});

test('prose, header text, quoted blocks and code examples cannot authorize a replacement', () => {
  for (const body of ['This replaces D-1.', '> supersedes: D-1', '```\nsupersedes: D-1\n```',
    '- source_quote: |\n  supersedes: D-1']) {
    const [entry] = parsePortfolio(`## D-2 — Header mentions supersedes: D-1\n${body}`);
    assert.equal(entry.supersedes, null);
  }
});

test('dependency order wins over dates and IDs', t => {
  const dir = fixture(t), from = join(dir, 'in.md'), db = join(dir, 'ledger.db');
  writeFileSync(from, '## D-1 — Correction\nsupersedes: D-2\nUse YAML\n## D-2 — Original\nUse CSV');
  const args = [cli, '--db', db, '--from', from, '--approved-by', 'owner'];
  assert.deepEqual(JSON.parse(invoke(process.execPath, args).stdout), { imported: 2, skipped: 0 });
  assert.deepEqual(JSON.parse(invoke(process.execPath, args).stdout), { imported: 0, skipped: 2 });
});

test('a late bad reference or topic conflict leaves no new approvals or pending proposals', t => {
  for (const [body, error] of [
    ['scope: project:other\nsupersedes: D-1', /scope/],
    ['supersedes: D-404', /unresolved/],
    ['supersedes: D-2', /cycle/],
    ['scope: global', /owner_portfolio_topic_conflict/],
  ]) {
    const dir = fixture(t), from = join(dir, 'in.md'), db = join(dir, 'ledger.db');
    writeFileSync(from, `## D-1 — Format\nOld\n## D-2 — Format\n${body}\nNew`);
    const args = [cli, '--db', db, '--from', from, '--approved-by', 'owner'];
    assert.match(invoke(process.execPath, args, {}, 1).stderr, error);
    const ledger = openUnifiedLedger(db);
    try {
      assert.deepEqual(ledger.queryRelevantDecisions(), []);
      assert.deepEqual(ledger.listPendingProposals(), []);
    } finally { ledger.close(); }
  }
});

test('missing, valueless or whitespace-only approval fails before any file access', t => {
  const dir = fixture(t);
  const db = join(dir, 'unified-ledger.db');
  for (const approval of [[], ['--approved-by'], ['--approved-by', '   ']]) {
    const { stderr } = invoke(process.execPath, [cli, '--from', join(dir, 'absent.md'), '--db', db, ...approval], {}, 2);
    assert.match(stderr, /approved-by/);
    assert.equal(existsSync(db), false);
  }
});

function approve(ledger, scope, topic, decision, supersedesId) {
  const proposal = ledger.proposeDecision({ scope, topic, decision, proposedBy: 'operator' });
  return ledger.approveProposal(proposal.proposal_id, { approvedBy: 'owner', supersedesId });
}

test('repeat import adds zero; private JSONL snapshot preserves all active project and global IDs', async t => {
  const dir = fixture(t);
  const db = join(dir, 'unified-ledger.db'), from = join(dir, 'portfolio.md'), out = join(dir, 'sync.jsonl');
  const ledger = openUnifiedLedger(db);
  const old = approve(ledger, 'project:test', 'Launch', 'not yet');
  const current = approve(ledger, 'project:test', 'Launch', 'ready', old.id);
  approve(ledger, 'global', ' Old   rule ', 'Keep it');
  ledger.proposeDecision({ scope: 'global', topic: 'Pending', decision: 'Not approved', proposedBy: 'operator' });
  ledger.close();
  writeFileSync(from, '1. **old rule**: Keep it\n2. **Launch**: Review first\n3. **Back up**\n4. **BACK  UP**\n');
  const args = [cli, '--db', db, '--from', from, '--approved-by', 'Owner One', '--export-jsonl', out];
  assert.deepEqual(JSON.parse(invoke(process.execPath, args).stdout), { imported: 2, skipped: 2 });
  const snapshot = text(out);
  assert.deepEqual(JSON.parse(invoke(process.execPath, args).stdout), { imported: 0, skipped: 4 });
  assert.equal(text(out), snapshot);
  assert.equal(statSync(out).mode & 0o777, 0o600);
  const rows = snapshot.trimEnd().split('\n').map(line => JSON.parse(line));
  assert.equal(rows.filter(r => r.approved_by === 'Owner One').length, 2);
  const slice = await resolveActiveDecisions({ ledgerPath: out, projectId: 'test' });
  assert.equal(slice.total, 4);
  assert.ok(slice.ids.includes(current.id));
  assert.ok(!slice.ids.includes(old.id));
  assert.ok(slice.items.some(item => item.scope === 'global' && item.rule === 'Launch: Review first'));
  assert.ok(slice.items.some(item => item.rule.endsWith('Keep it')));
  assert.equal((await resolveActiveDecisions({ ledgerPath: out })).total, 3);

  // An area has no v1 scope equivalent. Never publish a partial or broader export.
  const updated = openUnifiedLedger(db);
  approve(updated, 'area:legal', 'Legal decision', 'Restricted');
  updated.close();
  assert.match(invoke(process.execPath, args, {}, 1).stderr, /cannot represent scope area:legal/);
  assert.equal(text(out), snapshot);
});

test('explicit topic references replay idempotently and cannot collide with a different active topic', t => {
  const dir = fixture(t), db = join(dir, 'ledger.db'), from = join(dir, 'in.md');
  const ledger = openUnifiedLedger(db);
  const old = approve(ledger, 'global', 'Diagnostics', 'Use CSV');
  const keep = approve(ledger, 'global', 'Keep this', 'Intact');
  ledger.close();
  const args = [cli, '--db', db, '--from', from, '--approved-by', 'owner'];
  writeFileSync(from, `## D-1 — Keep this\nsupersedes: ${old.id}\nNew text`);
  assert.match(invoke(process.execPath, args, {}, 1).stderr, /owner_portfolio_topic_conflict/);
  writeFileSync(from, '## D-2 — New format\nsupersedes: Diagnostics\nUse YAML');
  assert.deepEqual(JSON.parse(invoke(process.execPath, args).stdout), { imported: 1, skipped: 0 });
  assert.deepEqual(JSON.parse(invoke(process.execPath, args).stdout), { imported: 0, skipped: 1 });
  const result = openUnifiedLedger(db);
  try { assert.deepEqual(result.queryRelevantDecisions().map(r => r.decision).sort(), [keep.decision, 'Use YAML']); }
  finally { result.close(); }
});

test('a SQLite projection failure rolls back all journal and proposal changes', t => {
  const dir = fixture(t), db = join(dir, 'ledger.db'), from = join(dir, 'in.md');
  openUnifiedLedger(db).close();
  const raw = new DatabaseSync(db);
  try {
    raw.exec(`CREATE TRIGGER refuse BEFORE INSERT ON decisions WHEN NEW.topic='Second'
      BEGIN SELECT RAISE(ABORT, 'fixture projection failure'); END`);
    writeFileSync(from, '## D-1 — First\nOne\n## D-2 — Second\nTwo');
    assert.match(invoke(process.execPath, [cli, '--db', db, '--from', from, '--approved-by', 'owner'], {}, 1).stderr,
      /fixture projection failure/);
    for (const table of ['ledger_records', 'decisions', 'decision_proposals']) {
      assert.equal(raw.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
    }
  } finally { raw.close(); }
});

test('bash syntax for both scheduled scripts', () => {
  for (const script of [sync, ingest]) invoke('bash', ['-n', script]);
});

const canExecTmpStub = (() => {
  const probeDir = mkdtempSync(join(tmpdir(), 'df-exec-probe-'));
  try {
    const stub = join(probeDir, 'probe');
    writeFileSync(stub, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    return spawnSync(stub, [], { stdio: 'ignore', timeout: 5000 }).status === 0;
  } catch {
    return false;
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
})();

const stubTest = canExecTmpStub ? test : (name, fn) => test(name, { skip: 'noexec tmpdir cannot execute fixture stubs' }, fn);

stubTest('telemetry merges dynamic slots in order and contacts rclone only in upload mode', t => {
  const dir = fixture(t), out = join(dir, 'merged'), trace = join(dir, 'upload');
  const env = { PATH: `${dir}:${process.env.PATH}`, DF_STATE_ROOT: dir, TMPDIR: dir, TRACE: trace, DF_TELEMETRY_REMOTE: '' };
  writeFileSync(join(dir, 'rclone'), '#!/bin/sh\nprintf "%s\\n" "$1" "$2" "$4" > "$TRACE"\ncat "$3" >> "$TRACE"\n', { mode: 0o700 });
  invoke(sync, [], env); // No slot logs: do not overwrite a previous remote snapshot.
  assert.equal(existsSync(trace), false);
  const expected = '{"n":2}\n{"n":1}\n{"n":3}\n';
  for (const [slot, data] of [['-slot9', '{"n":1}\n{"n":3}\n'], ['', '{"n":2}\n\n{"n":1}\n{"n":2}']]) {
    const root = join(dir, `daemon-state${slot}`);
    mkdirSync(root);
    writeFileSync(join(root, 'telemetry.jsonl'), data);
  }
  invoke(sync, ['--dry-run', '--out', out], env);
  assert.equal(existsSync(out), false);
  invoke(sync, ['--out', out], env);
  assert.equal(text(out), expected);
  assert.equal(existsSync(trace), false);
  invoke(sync, [], env);
  assert.equal(text(trace), `copyto\n--checksum\ngdrive:darkfactory-telemetry/telemetry-worker-all.jsonl\n${expected}`);
  writeFileSync(join(dir, 'rclone'), '#!/bin/sh\nexit 17\n');
  invoke(sync, [], env, 17); // Upload failures must reach the caller.
});

test('archive ingests recent transcripts despite individual failures with embeddings disabled', t => {
  const dir = fixture(t), db = join(dir, 'archive.db');
  const agy = join(dir, 'agy transcripts'), pi = join(dir, 'pi');
  mkdirSync(agy); mkdirSync(pi);
  writeFileSync(join(agy, 'bad.jsonl'), 'invalid\n');
  writeFileSync(join(agy, 'agy.jsonl'), '{"type":"user_message","content":"archive this"}\n');
  writeFileSync(join(pi, 'pi.jsonl'), '{"type":"user","content":"archive this too"}\n');
  writeFileSync(join(pi, 'old.jsonl'), '{"type":"user","content":"not recent"}\n');
  utimesSync(join(pi, 'old.jsonl'), 1000, 1000);
  const repo = resolve(local, '../..');
  const env = { DF_REPO: repo, DF_ARCHIVE_DB: db, DF_ARCHIVE_AGY_DIRS: `${dir}/missing:${agy}`,
    DF_ARCHIVE_PI_DIRS: pi, DF_ARCHIVE_HOST: 'test-host', DF_ARCHIVE_PROJECT: 'test', DF_ARCHIVE_SKIP_EMBED: '1' };
  assert.match(invoke(ingest, ['--dry-run'], env).stdout, /Would ingest pi/);
  assert.equal(existsSync(db), false);
  assert.match(invoke(ingest, [], env).stderr, /Skipping failed agy transcript/);
  const stats = JSON.parse(invoke(process.execPath, [join(repo, 'ops/df-archive.mjs'), 'stats', '--db', db, '--json']).stdout);
  assert.equal(stats.sessions, 2);
  assert.equal(stats.embeddings, 0);
});

test('archive runs bounded best-effort embed batches after ingest unless disabled', t => {
  const dir = fixture(t), db = join(dir, 'archive db'), trace = join(dir, 'calls');
  const ops = join(dir, 'ops'), file = join(dir, 'session.jsonl');
  mkdirSync(ops);
  writeFileSync(file, '{}\n');
  writeFileSync(join(ops, 'df-archive.mjs'), `
    import { appendFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    appendFileSync(process.env.TRACE, JSON.stringify(args) + '\\n');
    if (args[0] === 'embed') {
      if (process.env.RESPONSE === 'fail') process.exit(2);
      console.log(process.env.RESPONSE);
    }
  `);
  const env = { DF_REPO: dir, DF_ARCHIVE_DB: db, DF_ARCHIVE_AGY_DIRS: '', DF_ARCHIVE_PI_DIRS: dir,
    DF_ARCHIVE_HOST: 'host', DF_ARCHIVE_PROJECT: 'project', DF_ARCHIVE_SKIP_EMBED: '0',
    DF_ARCHIVE_EMBED_MAX_BATCHES: '', TRACE: trace, RESPONSE: '{"embedded":1}' };
  const ingestArgs = ['ingest', '--db', db, '--harness', 'pi', '--file', file, '--host', 'host', '--project', 'project'];
  const embedArgs = ['embed', '--db', db, '--best-effort', '--json'];
  function check(args, overrides, expected) {
    writeFileSync(trace, '');
    invoke(ingest, args, { ...env, ...overrides });
    const calls = text(trace).split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.deepEqual(calls, expected);
  }
  check(['--dry-run'], {}, []);
  check([], { DF_ARCHIVE_SKIP_EMBED: '1' }, [ingestArgs]);
  check([], {}, [ingestArgs, ...Array(4).fill(embedArgs)]);
  check([], { DF_ARCHIVE_EMBED_MAX_BATCHES: '2' }, [ingestArgs, embedArgs, embedArgs]);
  check([], { DF_ARCHIVE_EMBED_MAX_BATCHES: '0' }, [ingestArgs]);
  check([], { DF_ARCHIVE_EMBED_MAX_BATCHES: 'invalid' }, [ingestArgs]);
  for (const RESPONSE of ['{"embedded":0}', '{"skipped":true,"embedded":1}', 'fail', 'not JSON']) {
    check([], { RESPONSE }, [ingestArgs, embedArgs]);
  }
});
