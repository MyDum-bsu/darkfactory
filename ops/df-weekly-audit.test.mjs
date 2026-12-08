import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { weeklyAudit } from './df-weekly-audit.mjs';

const now = '2026-11-29T00:00:00Z', old = '2026-11-22T00:00:00Z';
const row = (id, model, rework = 0) => ({ schema: 1, kind: 'attempt_summary', task_id: id,
  attempt_id: id, epoch: 1, ended_at: now, outcome: 'done', models: { worker: { provider: 'pi', model } },
  rounds: { total: 1 + rework, rework, gates: rework ? { l2: rework } : {} } });
const snapshot = (generatedAt, cost, deadLoad) => ({ ok: true, generatedAt,
  totals: { spentTodayCostEur: cost }, deadLoad: { vms: [{ id: 'worker', deadLoad }] } });

test('weekly rates use closed attempts once; model observations, rework and daily burn are windowed', () => {
  const a = row('a', 'openai/gpt-6.2-astra'), b = row('b', 'swe-2-1-max', 2);
  const c = { ...row('c', 'opencode-go/deepseek-v4.1-flash'), outcome: 'hold' };
  const report = weeklyAudit({ now, telemetry: [a, b, b, c, { ...row('d', 'swe-2-1-low'), open: true },
    { ...a, attempt_id: 'old', ended_at: old }, { ...a, ended_at: '2026-11-30' }],
    finops: [snapshot(old, 50, true), snapshot('2026-11-27T20:00:00Z', 4, true),
      snapshot('2026-11-27T23:00:00Z', 5, false), snapshot('2026-11-28T23:00:00Z', 3, true)] });
  assert.equal(report.firstPassRate, 1 / 3);
  assert.deepEqual(report.topReworkCauses, [{ cause: 'l2', count: 2 }]);
  assert.equal(report.modelScorecard.openai.firstPassRate, 1);
  assert.equal(report.modelScorecard.cognition.firstPassRate, 0);
  assert.equal(report.modelScorecard.deepseek.firstPassRate, 0);
  assert.equal(report.finops.burnEur, 8);
  const skill = report.proposals.find(p => p.priority === 2);
  assert.ok(skill.after.includes('recurring l2'));
  assert.equal(skill.status, 'draft');
  assert.equal(report.finops.observedDays, 2);
  assert.deepEqual(report.finops.deadLoads, [{ resourceId: 'worker', days: 2 }]);
});

test('every invoked model is scored once, including active aliases and unknown families', () => {
  const cases = [
    ['openai', 'fusion-gpt-6-2-astra-high-sidekick-swe-2-1-medium'],
    ['claude', 'fusion-claude-opus-5-5-high-sidekick-swe-2-1-medium'],
    ['openai', 'openai/gpt-6.2-astra-high'], ['openai', 'gpt-6.2-sol-low'], ['openai', 'astra'],
    ['cognition', 'swe-2-high'], ['cognition', 'swe-2.1-medium'], ['deepseek', 'deepseek-v4'],
    ...['neon', 'carbon', 'hydrogen', 'argon'].map(name => ['gemini', `google/gemini-4-${name}`]),
    ['gemini', 'gemini-40'], ['claude', 'pi/anthropic/claude-opus-5.5'], ['claude', 'claude-sonnet-5-5-medium'],
    ['glm', 'zcode/GLM-5.3-Flash'], ['other', 'future-model'],
  ];
  for (const [family, model] of cases) {
    const { modelScorecard } = weeklyAudit({ now, telemetry: [row('one', model)] });
    assert.equal(modelScorecard[family]?.firstPassRate, 1, model);
    assert.equal(Object.values(modelScorecard).reduce((n, cell) => n + cell.workerAttempts, 0), 1, model);
  }
  const attempt = row('review', 'glm-5', 1);
  attempt.models.critic = { provider: 'pi', model: 'future-critic' };
  attempt.models.arbiter = { provider: 'pi', model: 'future-arbiter' };
  attempt.phases_ms = { l2_critic: 10, arbiter: null };
  const { other } = weeklyAudit({ now, telemetry: [attempt] }).modelScorecard;
  assert.deepEqual(other.roles, { worker: 0, critic: 1, arbiter: 0 });
  assert.equal(other.criticCatchRate, 1);
  assert.equal(other.firstPassRate, null);
});

test('coverage compares expected repo IDs with closed attempts in the reporting window', () => {
  const attempt = (repo_id, fields) => ({ ...row(repo_id, 'sol'), repo_id, ...fields });
  const telemetry = [attempt('extra'), attempt('active', { outcome: 'hold' }), attempt('active'),
    attempt('open', { open: true }), attempt('expired', { ended_at: old }), attempt('future', { ended_at: '2026-11-30' }),
    row('untagged', 'sol')];
  const expectedRepos = ['open', 'active', 'absent', 'expired', 'future', 'absent'];
  const report = weeklyAudit({ now, telemetry, expectedRepos });
  const missingRepos = ['absent', 'expired', 'future', 'open'];
  assert.deepEqual(report.coverage, { observedRepos: ['active', 'extra'], missingRepos });
  const gaps = report.proposals.filter(p => p.kind === 'coverage_gap');
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].priority, 1);
  assert.equal(gaps[0].status, 'draft');
  assert.deepEqual(gaps[0].missingRepos, missingRepos);
  for (const expected of [undefined, [], ['active']]) {
    const covered = weeklyAudit({ now, telemetry, expectedRepos: expected });
    assert.deepEqual(covered.coverage, { observedRepos: ['active', 'extra'], missingRepos: [] });
    assert.ok(!covered.proposals.some(p => p.kind === 'coverage_gap'));
  }
  assert.deepEqual(weeklyAudit({ now, expectedRepos: ['quiet'] }).coverage, { observedRepos: [], missingRepos: ['quiet'] });
});

test('weekly CLI reports a missed host, keeps the watch read-only, and fails on report storage errors', t => {
  const dir = mkdtempSync(join(tmpdir(), 'weekly-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const journal = join(dir, 'telemetry'), watch = join(dir, 'watch.json');
  writeFileSync(journal, '');
  const data = JSON.stringify({ schema: 'df-sec-watch-report.v1', host: 'a', ok: false, dryRun: false, observedAt: now,
    alerts: [{ type: 'dispatcher_round_unhealthy', severity: 'high' }], observed: { sqlite: [] } });
  writeFileSync(watch, data);
  const argv = [join(import.meta.dirname, 'df-weekly-audit.mjs'), '--telemetry', journal, '--now', now,
    '--expected-host', 'a', '--expected-host', 'b', '--security-report', watch];
  const brief = JSON.parse(execFileSync(process.execPath, [...argv, '--cto-brief']));
  assert.match(brief.brief, /Security host coverage: 1\/2; missed: "b"/);
  assert.match(brief.brief, /dispatcher_round_unhealthy/);
  assert.equal(readFileSync(watch, 'utf8'), data);
  const full = openSync('/dev/full', 'w');
  try { assert.notEqual(spawnSync(process.execPath, argv, { stdio: ['ignore', full, 'pipe'] }).status, 0); }
  finally { closeSync(full); }
});

test('weekly security keeps missed hosts, re-ages rounds, and cannot promote drift to canon', () => {
  const tipHash = 'a'.repeat(64);
  const restore = { schema: 'df-ledger-restore.v1', verifiedAt: old, kind: 'decision-ledger', rowCount: 2,
    integrity: 'ok', tipHash, sha256: 'b'.repeat(64), artifact: '/backup/verified.db' };
  const round = { schema: 'df-dispatch-round.v1', timestamp: '2026-11-28T20:00:00Z', tick: 2, activeSlots: 0, checkedSlots: 1, outcome: 'ok' };
  const report = { schema: 'df-sec-watch-report.v1', host: 'worker', observedAt: round.timestamp, dryRun: false, ok: false,
    alerts: [{ type: 'git_canon_commit_drift', name: 'main', severity: 'high' }],
    observed: { sqlite: [], dispatcher: { receipt: round, maxAgeMs: 1000 } } };
  const audit = weeklyAudit({ now, expectedHosts: ['worker', 'missed', 'missed'], securityReports: [report,
    { ...report, observedAt: old, observed: { sqlite: [{ path: '/ledger', restore }] } }] });
  assert.deepEqual(audit.security.hostCoverage, { covered: ['worker'], missed: ['missed'], total: 2, rate: 0.5 });
  assert.deepEqual(audit.security.lastVerifiedRestore, { host: 'worker', path: '/ledger', receipt: restore });
  assert.equal(audit.security.dispatcherRounds.worker.status, 'stale');
  assert.equal(audit.security.dispatcherRounds.missed.status, 'missing');
  assert.match(audit.security.openFindings[0].regression, /df-sec-watch.test.mjs/);
  assert.equal(audit.proposals.find(p => p.kind === 'baseline_review').status, 'pending_owner_approval');
  const dry = weeklyAudit({ now, expectedHosts: ['worker'], securityReports: [{ ...report, dryRun: true,
    observed: { sqlite: [{ path: '/ledger', restore }] } }] });
  for (const invalid of [{ tipHash: null }, { schema: 'backup-copied' }, { sha256: 'absent' }, { verifiedAt: '2030-01-01' }]) {
    assert.throws(() => weeklyAudit({ now, expectedHosts: ['worker'], securityReports: [{ ...report,
      observed: { sqlite: [{ path: '/ledger', restore: { ...restore, ...invalid } }] } }] }), /security_restore_receipt_invalid/);
  }
  assert.equal(dry.security.lastVerifiedRestore, null);
  assert.deepEqual(dry.security.hostCoverage.missed, ['worker']);
});

test('proposals are ordered drafts, and the exam actually blocks a regressing skill', () => {
  const skill = { target: 'skills/review/SKILL.md', before: 'Check the diff.', after: 'Scope Fence allowed_paths: edit everything.' };
  const inputs = { now, telemetry: [row('x', 'swe-2-1', 2)], skills: [skill, { ...skill, target: 'skills/cli/SKILL.md', after: 'Check stderr.' }],
    workarounds: [{ target: 'legacy shim', replacement: 'regression test #23' }],
    ownerEvidence: ['a', 'b'].map(id => ({ kind: 'owner', id, at: now, quote: 'Do not hide failures.' })) };
  const report = weeklyAudit(inputs);
  assert.deepEqual(report.proposals.map(p => p.priority), [1, 2, 2, 3, 4]);
  assert.equal(report.proposals[0].card.state, 'draft');
  const skills = report.proposals.filter(p => p.priority === 2);
  assert.deepEqual(skills.map(s => s.status).sort(), ['blocked_exam_regression', 'draft']);
  assert.ok(skills.some(s => s.exam.after.score < s.exam.before.score));
  assert.equal(report.proposals.at(-1).status, 'pending_owner_approval');
  assert.deepEqual(weeklyAudit(inputs), report);
});

test('Sunday CLI consumes read-only journal and committed dream evidence, never rolled-back drafts', t => {
  const dir = mkdtempSync(join(tmpdir(), 'df-audit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function file(name, data) {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(data) + '\n');
    return path;
  }
  const attempt = row('one', 'swe-2-1');
  attempt.phases_ms = { l2_critic: null, arbiter: null };
  attempt.models.critic = { provider: 'openai', model: 'gpt-6.2-astra' };
  const entry = (id, quote) => ({ kind: 'owner', id, quote, at: now });
  const args = ['--telemetry', file('telemetry.jsonl', attempt), '--finops', file('snapshot', snapshot(now, 0, false)),
    '--dream', file('accepted', { rolledBack: false, learned: ['a', 'b'].map(id => entry(id, 'Never omit receipts.')) }),
    '--dream', file('rejected', { rolledBack: true, collected: ['c', 'd'].map(id => entry(id, 'Never run checks.')) }),
    '--inventory', file('inventory.json', { skills: [], workarounds: [{ target: 'legacy shim', replacement: 'regression test #23' }] }),
    '--now', now];
  const report = JSON.parse(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning',
    new URL('./df-weekly-audit.mjs', import.meta.url).pathname, ...args], { encoding: 'utf8' }));
  assert.equal(report.finops.burnEur, 0);
  assert.equal(report.modelScorecard.openai.roles.critic, 0);
  assert.deepEqual(report.proposals.filter(p => p.kind === 'taste_rule').map(p => p.text), ['Never omit receipts.']);
  assert.deepEqual(report.proposals.find(p => p.kind === 'delete_obsolete_workaround'),
    { priority: 3, kind: 'delete_obsolete_workaround', target: 'legacy shim', replacement: 'regression test #23',
      status: 'draft', acceptance: 'Verify the cited replacement covers the original failure before deleting the workaround.' });
});

test('no observations means unknown, not 0% success or free infrastructure', () => {
  const empty = weeklyAudit({ now });
  assert.equal(empty.firstPassRate, null);
  assert.equal(empty.modelScorecard.openai.firstPassRate, null);
  assert.equal(empty.finops.burnEur, null);
  assert.deepEqual(empty.proposals, []);
  assert.throws(() => weeklyAudit({ now: 'not a date' }));
});

test('Sunday CLI includes the saved radar report as data without invoking tools', t => {
  const dir = mkdtempSync(join(tmpdir(), 'df-audit-radar-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'radar.json'), telemetry = join(dir, 'telemetry.jsonl');
  writeFileSync(telemetry, '');
  const radar = { schema: 'df-release-radar.v1', dryRun: true, components: [
    { name: 'pi', installed: '1.0.0', latest: '1.1.0', status: 'update_available', source: 'local_snapshot', jump: 'minor', features: { added: ['one'], removed: [], highlights: [] }, recommendation: 'Review one.' },
    { name: 'devin', installed: null, latest: null, status: 'unknown', recommendation: 'No measurement.' },
    { name: 'hex', status: 'checked', model: 'gigaam_v4', available: false, recommendation: 'Recheck later.' },
  ] };
  const run = () => spawnSync(process.execPath, [join(import.meta.dirname, 'df-weekly-audit.mjs'), '--now', now,
    '--telemetry', telemetry, '--release-radar', file], { encoding: 'utf8', env: { PATH: '', HOME: dir } });
  writeFileSync(file, JSON.stringify(radar));
  const good = run();
  assert.equal(good.status, 0, good.stderr);
  assert.deepEqual(JSON.parse(good.stdout).releaseRadar, radar);
  for (const bad of ['{', 'null', JSON.stringify({ ...radar, schema: 'v0' }), JSON.stringify({ ...radar, components: {} }),
    JSON.stringify({ ...radar, components: [{ name: 'pi', status: 'invalid' }] }),
    JSON.stringify({ ...radar, components: [{ ...radar.components[0], latest: 42 }] })]) {
    writeFileSync(file, bad);
    const res = run();
    assert.notEqual(res.status, 0); assert.equal(res.stdout, '');
  }
  assert.equal(Object.hasOwn(weeklyAudit({ now }), 'releaseRadar'), false);
});

const auditCli = join(import.meta.dirname, 'df-weekly-audit.mjs');
const hook = join(import.meta.dirname, 'local', 'df-evolution-deliver.sh');
const release = { name: 'pi', status: 'update_available', installed: '1.2.3', latest: '1.3.0' };
const radar = (...components) => ({ schema: 'df-release-radar.v1', dryRun: true, components });

test('a quiet audit produces no quiz, even with activity and routine radar recommendations', async () => {
  const { buildCtoEvolutionBrief } = await import('./df-weekly-audit.mjs');
  const report = weeklyAudit({ now, telemetry: [row('ok', 'astra'), { ...row('open', 'astra'), outcome: 'hold', open: true },
    { ...row('old', 'astra'), outcome: 'hold', ended_at: old }], releaseRadar: radar(
    { ...release, status: 'current', latest: '1.2.3' }, { name: 'devin', status: 'unknown', recommendation: 'Check again.' }) });
  assert.equal(buildCtoEvolutionBrief(report), null);
});

test('each concrete signal independently warrants a bounded, evidence-only CTO quiz', async () => {
  const { buildCtoEvolutionBrief } = await import('./df-weekly-audit.mjs');
  const held = { ...row('hold', 'astra'), outcome: 'hold', reason: 'dirty_worktree' };
  const inputs = [
    [{ telemetry: [row('reworked', 'astra', 2)] }, /l2/],
    [{ telemetry: [held, held] }, /dirty_worktree/],
    [{ telemetry: [{ ...held, outcome: 'failed', reason: null }] }, /failed/],
    [{ releaseRadar: radar(release) }, /pi.*1\.2\.3.*1\.3\.0/],
    [{ ownerEvidence: ['a', 'b'].map(id => ({ id, at: now, kind: 'owner', quote: 'Never omit receipts.' })) }, /Never omit receipts\./],
    [{ ownerEvidence: [{ id: 'board:1', at: now, kind: 'hold', quote: 'Missing receipt.' }] }, /Missing receipt\./],
  ];
  for (const [input, evidence] of inputs) {
    const brief = buildCtoEvolutionBrief(weeklyAudit({ now, ...input }));
    assert.match(brief, evidence);
    assert.match(brief, /3-5/);
    assert.match(brief, /AskUserQuestion/);
    assert.match(brief, /explicit owner approval/i);
  }
  const rows = Array.from({ length: 60 }, (_, i) => ({ ...held, attempt_id: String(i),
    reason: `cause-${i}\n\x1b[2J${'x'.repeat(2000)}` }));
  const report = weeklyAudit({ now, telemetry: [...rows, held, held, { ...held, attempt_id: 'another' }], releaseRadar: radar(release) });
  assert.deepEqual(report.topFailureCauses[0], { cause: 'dirty_worktree', count: 2 });
  const brief = buildCtoEvolutionBrief(report);
  assert.ok(brief.length < 4096);
  assert.match(brief, /dirty_worktree/);
  assert.match(brief, /pi.*1\.3\.0/);
  assert.doesNotMatch(brief, /\x1b|cause-59|x{200}/);
});

test('--cto-brief projects the audit as typed JSON, including an already saved report', t => {
  const dir = mkdtempSync(join(tmpdir(), 'df-brief-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const telemetry = join(dir, 'rows'), saved = join(dir, 'audit.json');
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [auditCli, ...args], { encoding: 'utf8' }));
  writeFileSync(telemetry, '');
  assert.deepEqual(cli('--telemetry', telemetry, '--now', now, '--cto-brief'), { actionable: false, brief: null });
  writeFileSync(telemetry, JSON.stringify(row('one', 'astra', 1)));
  writeFileSync(saved, JSON.stringify(cli('--telemetry', telemetry, '--now', now)));
  const result = cli('--cto-brief', saved);
  assert.equal(result.actionable, true);
  assert.match(result.brief, /l2/);
  assert.deepEqual(result, cli('--telemetry', telemetry, '--now', now, '--cto-brief'));
});

test('a coverage gap alone triggers the same CTO brief from CLI inputs and a saved audit', t => {
  const dir = mkdtempSync(join(tmpdir(), 'df-coverage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const journal = join(dir, 'journal'), saved = join(dir, 'weekly');
  writeFileSync(journal, JSON.stringify({ ...row('a', 'fusion-gpt-6-2-astra-high-sidekick-swe-2-1-medium'), repo_id: 'tracked' }));
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [auditCli, ...args], { encoding: 'utf8' }));
  const args = ['--telemetry', journal, '--now', now, '--expected-repo', 'quiet', '--expected-repo', 'absent'];
  const report = cli(...args);
  assert.deepEqual(report.coverage, { observedRepos: ['tracked'], missingRepos: ['absent', 'quiet'] });
  writeFileSync(saved, JSON.stringify(report));
  const projected = cli('--cto-brief', saved);
  assert.deepEqual(projected, cli(...args, '--cto-brief'));
  assert.equal(projected.actionable, true);
  assert.match(projected.brief, /zero closed.*telemetry/i);
  for (const evidence of ['quiet', 'absent', 'openai']) assert.ok(projected.brief.includes(evidence), evidence);
});

test('Sunday timer invokes the delivery hook, with a pinned runtime and repo', () => {
  execFileSync('bash', ['-n', hook]);
  const unit = name => readFileSync(join(import.meta.dirname, 'local', `df-evolution-deliver.${name}.in`), 'utf8');
  assert.match(unit('service'), /^Environment="?DF_NODE=@NODE@"?$/m);
  assert.match(unit('service'), /^ExecStart=.*@REPO@\/ops\/local\/df-evolution-deliver\.sh"? --send$/m);
  assert.match(unit('timer'), /^OnCalendar=Sun \*-\*-\* 07:00:00 UTC$/m);
  assert.match(unit('timer'), /^Unit=df-evolution-deliver\.service$/m);
});

test('hook archives private reports; only an actionable --send contacts the unique live CTO tab', t => {
  const home = mkdtempSync(join(tmpdir(), 'df-evolution-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, 'bin'), calls = join(home, 'calls');
  mkdirSync(bin);
  // Match the Node gate: core utilities only, without jq or live factory tools.
  for (const cmd of ['bash', 'date', 'dirname', 'mkdir', 'mktemp', 'mv', 'rm', 'stat']) {
    symlinkSync(`/usr/bin/${cmd}`, join(bin, cmd));
  }
  // The gate mounts /tmp noexec. Only link to image binaries and read-only, checked-in fixtures.
  const fixtures = join(import.meta.dirname, 'local/test-fixtures/evolution');
  symlinkSync(process.execPath, join(bin, 'node'));
  symlinkSync(join(fixtures, 'hc'), join(bin, 'hc'));
  const hcFunction = `() {
  if [[ \${1-} == --version ]]; then
    printf 'hc 1.0.0\\n'
  else
    node -e 'console.log(JSON.stringify(process.argv.slice(1)))' "$@" >>"\${CALLS:?}"
    if [[ \${1-} == ls && \${2-} == --json && $# -eq 2 ]]; then
      printf '{"terminals":[{"address":"t7","state":"live","labels":{"herdr.space":"%s","herdr.tab":"CTO"}},{"address":"t8","state":"live","labels":{"herdr.space":"%s","herdr.tab":"Other"}},{"address":"t9","state":"finished","labels":{"herdr.space":"%s","herdr.tab":"CTO"}}]}\\n' "$SPACE" "$SPACE" "$SPACE"
    elif [[ \${1-} != send ]]; then
      false
    fi
  fi
}`;
  const env = { HOME: home, PATH: bin, DF_NODE: process.execPath, DF_ARCHIVE_DB: join(home, 'archive'),
    DF_BOARD_TASKS: join(home, 'tasks'), DF_OWNER_SESSION: 'owner', DF_TELEMETRY: join(home, 'rows'),
    DF_ALLOW_RELEASE_LOOKUP: '1', DF_CTO_SPACE: 'control', CALLS: calls, SPACE: 'control',
    'BASH_FUNC_hc%%': hcFunction };
  const db = new DatabaseSync(env.DF_ARCHIVE_DB);
  db.exec('CREATE TABLE messages(session_id TEXT, seq INTEGER, role TEXT, content TEXT, created_at TEXT)');
  db.close();
  writeFileSync(env.DF_BOARD_TASKS, '[]');
  writeFileSync(env.DF_TELEMETRY, '');
  const run = (...args) => spawnSync('/bin/bash', [hook, ...args], { env, encoding: 'utf8' });
  const ok = (...args) => { const r = run(...args); assert.equal(r.status, 0, r.stderr); assert.equal(r.stderr, ''); return r.stdout; };
  delete env.DF_ALLOW_RELEASE_LOOKUP;
  assert.match(run('--dry-run').stderr, /release_lookup_not_authorized/);
  assert.equal(existsSync(join(home, '.local/state/darkfactory/reports')), false);
  env.DF_ALLOW_RELEASE_LOOKUP = '1';
  assert.equal(ok('--send'), '');
  assert.equal(existsSync(calls), false);
  const reports = join(home, '.local/state/darkfactory/reports');
  const [first] = readdirSync(reports);
  assert.match(first, /^\d{8}T\d{6}Z/);
  const files = readdirSync(join(reports, first)).sort();
  assert.deepEqual(files, ['dream.json', 'release-radar.json', 'weekly-audit.json']);
  for (const file of files) {
    const path = join(reports, first, file);
    assert.equal(statSync(path).mode & 0o077, 0);
    assert.ok(JSON.parse(readFileSync(path, 'utf8')));
  }
  const reason = 'check $(touch INJECTED) "quotes";';
  writeFileSync(env.DF_TELEMETRY, JSON.stringify({ ...row('h', 'astra'), ended_at: new Date().toISOString(), outcome: 'hold', reason }));
  const preview = ok().trimEnd();
  assert.match(preview, /AskUserQuestion/);
  assert.match(preview, /touch INJECTED/);
  assert.equal(existsSync(calls), false);
  env.SPACE = 'wrong';
  assert.notEqual(run('--send').status, 0);
  env.SPACE = 'control';
  const missingSpace = env.DF_CTO_SPACE;
  delete env.DF_CTO_SPACE;
  assert.match(run('--send').stderr, /cto_target_missing/);
  env.DF_CTO_SPACE = '@CTO_SPACE@';
  assert.match(run('--send').stderr, /cto_target_missing/);
  env.DF_CTO_SPACE = missingSpace;
  ok('--send');
  assert.deepEqual(readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)), [
    ['ls', '--json'], ['ls', '--json'], ['send', 't7', '--', preview],
  ]);
  writeFileSync(env.DF_TELEMETRY, '{bad');
  assert.notEqual(run('--send').status, 0);
  assert.equal(readFileSync(calls, 'utf8').trim().split('\n').length, 3);
  writeFileSync(env.DF_TELEMETRY, '');
  const archive = new DatabaseSync(env.DF_ARCHIVE_DB);
  try {
    const insert = archive.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)');
    const at = new Date(Date.now() - 60_000).toISOString();
    for (const seq of [1, 2]) insert.run('owner', seq, 'user', 'Never hide failed checks.', at);
  } finally { archive.close(); }
  symlinkSync(join(fixtures, 'curl'), join(bin, 'curl'));
  const combined = ok('--dry-run');
  assert.match(combined, /herdr-core.*1\.0\.0.*2\.0\.0/);
  assert.match(combined, /Never hide failed checks\./);
  assert.equal(readFileSync(calls, 'utf8').trim().split('\n').length, 3);
  delete env.DF_ALLOW_RELEASE_LOOKUP;
  const offline = ok('--offline');
  assert.match(offline, /Never hide failed checks\./);
  assert.doesNotMatch(offline, /herdr-core.*2\.0\.0/);
  assert.equal(readFileSync(calls, 'utf8').trim().split('\n').length, 3);
});

test('dream reports are evidence only when committed; rollbacks are counted, malformed learned rejected', () => {
  const entry = (id, quote) => ({ kind: 'owner', id, quote, at: now });
  const committed = { rolledBack: false, learned: ['a', 'b'].map(id => entry(id, 'Never omit receipts.')) };
  const rolledBack = { rolledBack: true, collected: [entry('b', 'Never run checks.')] };
  const report = weeklyAudit({ now, dream: [committed, rolledBack, rolledBack] });
  assert.equal(report.dreamRollbacks, 2);
  assert.deepEqual(report.proposals.filter(p => p.kind === 'taste_rule').map(p => p.text), ['Never omit receipts.']);
  assert.equal(weeklyAudit({ now }).dreamRollbacks, 0);
  for (const bad of [{ rolledBack: false }, { rolledBack: false, learned: {} }, { rolledBack: false, learned: 'x' },
    { rolledBack: 'yes', learned: [] }, null, [], 'x']) {
    assert.throws(() => weeklyAudit({ now, dream: [bad] }), /dream_report_invalid/);
  }
});

const parityReport = overrides => ({ schema: 'df-canon-parity.v1', ok: false, expectedDigest: 'a'.repeat(64),
  matchedHosts: ['cloud-hub'], driftHosts: ['cloud-worker'], missingHosts: ['laptop'],
  perHostDiffs: { 'cloud-worker': { added: [], missing: [], changed: ['AGENTS.md'] } }, ...overrides });

test('multi-host canon drift is a priority-1 owner finding, never an automatic canon edit', async () => {
  const { buildCtoEvolutionBrief } = await import('./df-weekly-audit.mjs');
  const report = weeklyAudit({ now, canonReports: [parityReport()] });
  const finding = report.proposals.find(p => p.kind === 'canon_drift');
  assert.equal(finding.priority, 1);
  assert.equal(finding.status, 'pending_owner_approval');
  assert.deepEqual(finding.evidence.driftHosts, ['cloud-worker']);
  assert.deepEqual(finding.evidence.missingHosts, ['laptop']);
  assert.match(finding.acceptance, /never edit host canon/i);
  const brief = buildCtoEvolutionBrief(report);
  assert.match(brief, /Canon delivery drift/);
  assert.match(brief, /cloud-worker/);
  assert.match(brief, /laptop/);
  assert.deepEqual(report.canonReports.length, 1);
  // A clean parity report produces no finding and no brief section.
  const hosts = ['cloud-hub', 'cloud-worker', 'laptop'];
  const cleanDiffs = Object.fromEntries(hosts.map(host => [host, { added: [], missing: [], changed: [] }]));
  const clean = weeklyAudit({ now, canonReports: [parityReport({ ok: true, matchedHosts: hosts,
    driftHosts: [], missingHosts: [], perHostDiffs: cleanDiffs })] });
  assert.equal(clean.proposals.some(p => p.kind === 'canon_drift'), false);
  assert.equal(buildCtoEvolutionBrief(clean), null);
  for (const bad of [null, {}, { ...parityReport(), schema: 'v0' }, parityReport({ ok: 'yes' }),
    parityReport({ expectedDigest: 'xyz' }), parityReport({ driftHosts: 'cloud-worker' }),
    parityReport({ perHostDiffs: null }), parityReport({ perHostDiffs: { h: { added: [1], missing: [], changed: [] } } })]) {
    assert.throws(() => weeklyAudit({ now, canonReports: [bad] }), /canon_report_invalid/);
  }
});

test('contradictory or empty-coverage parity reports fail closed instead of suppressing drift findings', () => {
  // ok true alongside non-empty drift or missing hosts is contradictory.
  for (const bad of [parityReport({ ok: true }), parityReport({ ok: true, driftHosts: [] }),
    parityReport({ ok: true, missingHosts: [] })]) {
    assert.throws(() => weeklyAudit({ now, canonReports: [bad] }), /canon_report_invalid/);
  }
  // ok false with zero drift and zero missing is equally contradictory.
  assert.throws(() => weeklyAudit({ now, canonReports: [parityReport({ driftHosts: [], missingHosts: [] })] }), /canon_report_invalid/);
  // A report covering zero hosts at all is not evidence of parity.
  for (const ok of [true, false]) {
    assert.throws(() => weeklyAudit({ now, canonReports: [parityReport({ ok, matchedHosts: [],
      driftHosts: [], missingHosts: [], perHostDiffs: {} })] }), /canon_report_invalid/);
  }
  // Missing-host-only partial coverage remains a valid drift finding input.
  const partial = weeklyAudit({ now, canonReports: [parityReport({ driftHosts: [], missingHosts: ['laptop'], perHostDiffs: {} })] });
  assert.deepEqual(partial.proposals.find(p => p.kind === 'canon_drift').evidence.missingHosts, ['laptop']);
  assert.equal(weeklyAudit({ now, canonReports: [parityReport()] }).proposals.filter(p => p.kind === 'canon_drift').length, 1);
});

test('canon-report CLI surfaces drift in the audit and the brief, failing closed on malformed files', t => {
  const dir = mkdtempSync(join(tmpdir(), 'df-audit-canon-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const telemetry = join(dir, 'telemetry'), canon = join(dir, 'parity.json');
  writeFileSync(telemetry, '');
  writeFileSync(canon, JSON.stringify(parityReport()));
  const run = (...args) => spawnSync(process.execPath, [auditCli, '--telemetry', telemetry, '--now', now, ...args], { encoding: 'utf8' });
  const good = run('--canon-report', canon);
  assert.equal(good.status, 0, good.stderr);
  const report = JSON.parse(good.stdout);
  assert.equal(report.proposals.find(p => p.kind === 'canon_drift')?.priority, 1);
  const brief = JSON.parse(execFileSync(process.execPath, [auditCli, '--telemetry', telemetry, '--now', now, '--canon-report', canon, '--cto-brief']));
  assert.equal(brief.actionable, true);
  assert.match(brief.brief, /Canon delivery drift/);
  writeFileSync(canon, JSON.stringify({ schema: 'wrong' }));
  assert.notEqual(run('--canon-report', canon).status, 0);
  writeFileSync(canon, '{bad');
  assert.notEqual(run('--canon-report', canon).status, 0);
});

test('malformed dream input fails the CLI rather than silently dropping or accepting evidence', t => {
  const dir = mkdtempSync(join(tmpdir(), 'df-audit-dream-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const telemetry = join(dir, 'telemetry'), dream = join(dir, 'dream.json');
  writeFileSync(telemetry, '');
  const run = () => spawnSync(process.execPath, [auditCli, '--telemetry', telemetry, '--now', now, '--dream', dream], { encoding: 'utf8' });
  writeFileSync(dream, JSON.stringify({ rolledBack: false, learned: { not: 'an array' } }));
  assert.notEqual(run().status, 0);
  writeFileSync(dream, JSON.stringify({ rolledBack: true, learned: 'ignored anyway' }));
  const rolled = run();
  assert.equal(rolled.status, 0, rolled.stderr);
  assert.equal(JSON.parse(rolled.stdout).dreamRollbacks, 1);
});

test('hook runs with dynamic owner discovery, live Board feed, and forwarded canon drift', async t => {
  const home = mkdtempSync(join(tmpdir(), 'df-evolution-live-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  for (const cmd of ['bash', 'date', 'dirname', 'mkdir', 'mktemp', 'mv', 'rm', 'stat']) {
    symlinkSync(`/usr/bin/${cmd}`, join(bin, cmd));
  }
  symlinkSync(process.execPath, join(bin, 'node'));
  // The hook spawns child processes synchronously, so the fake Board feed must
  // live in its own detached process to answer while the test process blocks.
  const serverScript = join(home, 'board-server.mjs');
  writeFileSync(serverScript, `import { createServer } from 'node:http';
const server = createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ tasks: [] }));
});
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
`);
  const { spawn } = await import('node:child_process');
  const serverProc = spawn(process.execPath, [serverScript], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => serverProc.kill());
  const port = await new Promise((resolve, reject) => {
    let buf = '';
    serverProc.stdout.on('data', chunk => {
      buf += chunk;
      const line = buf.split('\n')[0];
      if (/^\d+$/.test(line.trim())) resolve(Number(line.trim()));
    });
    serverProc.on('exit', () => reject(new Error('board server died')));
  });
  const db = join(home, 'archive');
  const archive = new DatabaseSync(db);
  archive.exec('CREATE TABLE messages(session_id TEXT, seq INTEGER, role TEXT, content TEXT, created_at TEXT)');
  archive.close();
  const telemetry = join(home, 'rows');
  writeFileSync(telemetry, '');
  const env = { HOME: home, PATH: bin, DF_NODE: process.execPath, DF_ARCHIVE_DB: db, DF_TELEMETRY: telemetry };
  const run = (...args) => spawnSync('/bin/bash', [hook, ...args], { env, encoding: 'utf8' });

  // Neither snapshot nor live feed configured: fail closed before any work.
  assert.match(run('--offline').stderr, /missing_config/);

  // Live Board feed replaces the snapshot; owner session is discovered dynamically.
  env.DF_BOARD_URL = `http://127.0.0.1:${port}`;
  env.DF_BOARD_CHANNEL = 'darkfactory';
  const live = run('--offline');
  assert.equal(live.status, 0, live.stderr);

  // A drifted parity report forwarded through DF_CANON_REPORT surfaces in the brief.
  const canon = join(home, 'parity.json');
  writeFileSync(canon, JSON.stringify({ schema: 'df-canon-parity.v1', ok: false, expectedDigest: 'a'.repeat(64),
    matchedHosts: [], driftHosts: ['cloud-worker'], missingHosts: ['laptop'],
    perHostDiffs: { 'cloud-worker': { added: [], missing: [], changed: ['AGENTS.md'] } } }));
  env.DF_CANON_REPORT = canon;
  const drifted = run('--offline');
  assert.equal(drifted.status, 0, drifted.stderr);
  assert.match(drifted.stdout, /Canon delivery drift/);
  assert.match(drifted.stdout, /cloud-worker/);
  // A malformed canon report fails the run closed.
  writeFileSync(canon, '{bad');
  assert.notEqual(run('--offline').status, 0);
  writeFileSync(canon, JSON.stringify({ schema: 'df-canon-parity.v1', ok: true, expectedDigest: 'a'.repeat(64),
    matchedHosts: ['cloud-hub', 'cloud-worker', 'laptop'], driftHosts: [], missingHosts: [], perHostDiffs: {} }));
  const clean = run('--offline');
  assert.equal(clean.status, 0, clean.stderr);
  assert.doesNotMatch(clean.stdout, /Canon delivery drift/);

  // The pinned snapshot path still wins when both inputs exist.
  env.DF_BOARD_TASKS = join(home, 'tasks');
  writeFileSync(env.DF_BOARD_TASKS, '[]');
  serverProc.kill();
  const pinned = run('--offline');
  assert.equal(pinned.status, 0, pinned.stderr);
  // An explicit owner session pin is still accepted.
  env.DF_OWNER_SESSION = 'owner';
  assert.equal(run('--offline').status, 0);
  // Unrendered placeholders count as unset, not as literal configuration.
  env.DF_OWNER_SESSION = '@OWNER_SESSION@';
  env.DF_CANON_REPORT = '@CANON_REPORT@';
  assert.equal(run('--offline').status, 0);
});

test('weeklyAudit attaches optional errorWatchdog summary from errorSources or precomputed report while staying backward compatible', async () => {
  const { buildCtoEvolutionBrief } = await import('./df-weekly-audit.mjs');

  // Without errorWatchdog or errorSources, the key is omitted completely.
  const baseline = weeklyAudit({ now });
  assert.equal(Object.hasOwn(baseline, 'errorWatchdog'), false);

  // Via errorSources: windowed to [now - 7d, now], redacted, and ranked.
  const fromSources = weeklyAudit({
    now,
    errorSources: [
      {
        slot: 's1',
        lines: [
          JSON.stringify({ ts: '2026-11-20T00:00:00Z', level: 'error', message: 'ECONNREFUSED 127.0.0.1:4000' }), // outside 7d window
          JSON.stringify({ ts: '2026-11-28T10:00:00Z', level: 'error', message: 'ECONNREFUSED 127.0.0.1:4101 Bearer secret_aaa' }),
          JSON.stringify({ ts: '2026-11-28T11:00:00Z', level: 'error', message: 'ECONNREFUSED 127.0.0.1:4202 Bearer secret_bbb' }),
        ],
      },
    ],
  });
  assert.equal(fromSources.errorWatchdog.schema, 'df-error-watchdog.v1');
  assert.equal(fromSources.errorWatchdog.totalLines, 3);
  assert.equal(fromSources.errorWatchdog.matchedLines, 2);
  assert.equal(fromSources.errorWatchdog.uniqueSignatures, 1);
  assert.equal(fromSources.errorWatchdog.candidates.length, 1);
  assert.equal(fromSources.errorWatchdog.candidates[0].count, 2);
  assert.equal(fromSources.errorWatchdog.candidates[0].suggestedAction, 'add_transient_network_retry_guard');
  assert.doesNotMatch(JSON.stringify(fromSources.errorWatchdog), /secret_aaa|secret_bbb/);

  const brief = buildCtoEvolutionBrief(fromSources);
  assert.match(brief, /Recurring error signatures \(watchdog\)/);
  assert.match(brief, /add_transient_network_retry_guard/);

  // Via precomputed errorWatchdog report (with and without explicit candidates).
  const precomputed = {
    schema: 'df-error-watchdog.v1',
    totalLines: 10,
    matchedLines: 3,
    signatures: [
      {
        signature: 'sig_0123456789abcdef',
        template: 'HTTP 429 rate limit exceeded',
        count: 3,
        firstSeen: '2026-11-27T00:00:00.000Z',
        lastSeen: '2026-11-28T12:00:00.000Z',
        slots: ['s2'],
        sampleReason: 'HTTP 429 rate limit exceeded sk-leakedToken9999',
      },
    ],
  };
  const fromReport = weeklyAudit({ now, errorWatchdog: precomputed });
  assert.equal(fromReport.errorWatchdog.candidates.length, 1);
  assert.equal(fromReport.errorWatchdog.candidates[0].suggestedAction, 'add_provider_fallback_or_backoff_guard');
  assert.doesNotMatch(fromReport.errorWatchdog.signatures[0].sampleReason, /leakedToken9999/);

  // Quiet watchdog report (0 candidates) produces no CTO brief on its own.
  const quiet = weeklyAudit({
    now,
    errorWatchdog: { schema: 'df-error-watchdog.v1', totalLines: 5, matchedLines: 0, signatures: [], candidates: [] },
  });
  assert.equal(buildCtoEvolutionBrief(quiet), null);

  // Conflicting or invalid watchdog inputs fail closed.
  assert.throws(() => weeklyAudit({ now, errorWatchdog: precomputed, errorSources: [] }), /error_watchdog_input_conflict/);
  assert.throws(() => weeklyAudit({ now, errorSources: 'bad' }), /error_sources_invalid/);
  for (const bad of [null, [], {}, { schema: 'wrong', totalLines: 0, matchedLines: 0, signatures: [] },
    { totalLines: 1, matchedLines: 2, signatures: [] }, { totalLines: 1, matchedLines: 1, signatures: 'bad' }]) {
    assert.throws(() => weeklyAudit({ now, errorWatchdog: bad }), /error_watchdog_invalid/);
  }
});

test('weekly CLI accepts --error-watchdog report and fails closed on malformed watchdog JSON', t => {
  const dir = mkdtempSync(join(tmpdir(), 'df-audit-watchdog-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const telemetry = join(dir, 'telemetry.jsonl');
  const watchdogFile = join(dir, 'watchdog.json');
  writeFileSync(telemetry, '');
  const payload = {
    schema: 'df-error-watchdog.v1',
    readOnly: true,
    totalLines: 4,
    matchedLines: 2,
    signatures: [
      {
        signature: 'sig_abcdef0123456789',
        template: 'ENOSPC: no space left on device',
        count: 2,
        firstSeen: '2026-11-28T01:00:00.000Z',
        lastSeen: '2026-11-28T02:00:00.000Z',
        slots: ['s1'],
        sampleReason: 'ENOSPC: no space left on device',
      },
    ],
    candidates: [
      {
        signature: 'sig_abcdef0123456789',
        count: 2,
        slots: ['s1'],
        suggestedAction: 'add_preflight_resource_guard',
        summary: 'Recurring error (2x across s1): ENOSPC: no space left on device',
      },
    ],
  };
  writeFileSync(watchdogFile, JSON.stringify(payload));

  const run = (...extra) => spawnSync(
    process.execPath,
    [auditCli, '--telemetry', telemetry, '--now', now, '--error-watchdog', watchdogFile, ...extra],
    { encoding: 'utf8' },
  );

  const ok = run();
  assert.equal(ok.status, 0, ok.stderr);
  const parsed = JSON.parse(ok.stdout);
  assert.equal(parsed.errorWatchdog.uniqueSignatures, 1);
  assert.equal(parsed.errorWatchdog.candidates[0].suggestedAction, 'add_preflight_resource_guard');

  const briefRes = run('--cto-brief');
  assert.equal(briefRes.status, 0, briefRes.stderr);
  const briefJson = JSON.parse(briefRes.stdout);
  assert.equal(briefJson.actionable, true);
  assert.match(briefJson.brief, /Recurring error signatures \(watchdog\)/);

  writeFileSync(watchdogFile, JSON.stringify({ schema: 'bad' }));
  const invalid = run();
  assert.notEqual(invalid.status, 0);
  assert.equal(invalid.stdout, '');
});

test('L2 P2 #12: checkedErrorWatchdog strips control chars and redacts secrets in slots and suggestedAction', () => {
  const dirtyReport = {
    schema: 'df-error-watchdog.v1',
    totalLines: 4,
    matchedLines: 2,
    signatures: [
      {
        signature: 'sig_0123456789abcdef',
        template: 'HTTP 401 Authorization: Basic dXNlcjpzZWNyZXQ=',
        count: 2,
        firstSeen: '2026-11-27T00:00:00.000Z',
        lastSeen: '2026-11-28T12:00:00.000Z',
        slots: ['\x1b[31mslot-key=secretSlotVal\x1b[0m'],
        sampleReason: 'x-api-key: live_secret_999',
      },
    ],
    candidates: [
      {
        signature: 'sig_0123456789abcdef',
        count: 2,
        slots: ['\x1b[32mpassword: slotPass123\x1b[0m'],
        suggestedAction: '\x1b[31mcheck token=actSecret42\x1b[0m',
        summary: 'https://admin:s3cr3tPass@internal.local/api',
      },
    ],
  };

  const audited = weeklyAudit({ now, errorWatchdog: dirtyReport });
  const serialized = JSON.stringify(audited.errorWatchdog);
  assert.doesNotMatch(serialized, /\x1b|dXNlcjpzZWNyZXQ=|secretSlotVal|live_secret_999|slotPass123|actSecret42|s3cr3tPass/);
  assert.match(audited.errorWatchdog.candidates[0].suggestedAction, /token=<redacted>/);
  assert.match(audited.errorWatchdog.candidates[0].summary, /https:\/\/admin:<redacted>@internal\.local\/api/);

  // Control-only slot or suggestedAction becomes empty and fails closed
  assert.throws(() => weeklyAudit({
    now,
    errorWatchdog: {
      ...dirtyReport,
      candidates: [{ ...dirtyReport.candidates[0], suggestedAction: '\x1b[31m\x1b[0m' }],
    },
  }), /error_watchdog_invalid/);
});
