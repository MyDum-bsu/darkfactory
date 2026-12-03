import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBoardTaskTemplate, formatRedTeamReport, orchestrateRedTeamAudit, validateRedTeamAudit } from './df-red-team.mjs';

const cli = fileURLToPath(new URL('./df-red-team.mjs', import.meta.url));
const target = { name: 'darkfactory', sha: 'a'.repeat(40) };
const base = findings => ({ schema: 'df-red-team-audit.v1', target, findings });
const finding = (overrides = {}) => ({ id: 'RT-001', title: 'Public port exposes control plane', status: '[seen]', severity: 4, likelihood: 3,
  evidence: [{ status: '[seen]', text: 'tcp4 0.0.0.0:44110 is listening', source: 'df-sec-watch' }], ...overrides });
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'df-red-team-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('two passes inspect code and a host snapshot without writing or sending raw evidence', async t => {
  const root = await fixture(t), code = join(root, 'service.mjs'), snapshot = join(root, 'host.json');
  const host = 'worker', observedAt = '2026-01-01T00:00:00.000Z';
  await writeFile(code, 'import { exec } from "node:child_process"; // PRIVATE_MARKER\n');
  await writeFile(snapshot, JSON.stringify({ schema: 'df-sec-watch-report.v1', host, observedAt, ok: false,
    alerts: [{ type: 'service_path_writable', severity: 'high', path: '/PRIVATE_MARKER' }] }));
  const plan = { schema: 'df-defensive-plan.v1', target: { host }, codeFiles: [code], snapshot };
  const planPath = join(root, 'plan.json');
  await writeFile(planPath, JSON.stringify(plan));
  const contents = async () => Promise.all((await readdir(root)).sort().map(async p => [p, await readFile(join(root, p), 'utf8')]));
  const before = await contents();
  const plain = JSON.parse(execFileSync(process.execPath, [cli, '--plan', planPath, '--json']));
  assert.deepEqual(plain.passes.map(p => [p.name, p.findings]), [['code', 1], ['host', 1]]);
  assert.equal(plain.findings.length, 2);
  assert.deepEqual(plain.findings.map(f => f.finding_id), plain.findings.map(f => f.id));
  assert.equal(validateRedTeamAudit(base([finding({ id: undefined, finding_id: 'RT-alias' })])).findings[0].id, 'RT-alias');
  assert.throws(() => validateRedTeamAudit(base([finding({ finding_id: 'wrong-id' })])), /finding_id/);
  assert.ok(plain.boardTasks.every(task => task.requiredVerification.secWatchRule));
  const { runDefensiveAudit } = await import('./df-red-team.mjs');
  for (const reason of ['refused', 'unavailable']) {
    const calls = [];
    const analyzed = await runDefensiveAudit(plan, { analyze: async (route, summary) => {
      calls.push(route);
      assert.ok(!JSON.stringify(summary).includes('PRIVATE_MARKER'));
      return route === 'primary' ? { status: reason } : { status: 'ok', priority: 'review' };
    } });
    assert.deepEqual(calls, ['primary', 'openWeights', 'primary', 'openWeights']);
    assert.deepEqual(analyzed.findings, plain.findings);
    assert.deepEqual(analyzed.passes[1].analysis, { route: 'openWeights', status: 'ok', priority: 'review', primaryStatus: reason });
  }
  const routes = { primary: { baseURL: 'http://127.0.0.1:8001/v1', model: 'commercial-fixture' },
    openWeights: { baseURL: 'http://127.0.0.1:8002/v1', model: 'open-fixture', openWeights: true } };
  const calls = [];
  const request = async (url, options) => {
    const primary = url.startsWith(routes.primary.baseURL), model = primary ? routes.primary.model : routes.openWeights.model;
    assert.equal(options.redirect, 'error');
    calls.push(url);
    if (url.endsWith('/models')) return Response.json({ data: [{ id: model }] });
    assert.ok(url.endsWith('/chat/completions'));
    const payload = JSON.parse(options.body);
    assert.equal(payload.model, model);
    assert.equal(payload.tools, undefined);
    assert.ok(!options.body.includes('PRIVATE_MARKER') && !options.body.includes(root));
    return Response.json({ model, choices: [{ message: primary ? { refusal: 'refused' } : { content: '{"priority":"review"}' } }] });
  };
  const routed = await runDefensiveAudit(plan, { routes, request });
  assert.equal(calls.length, 8);
  assert.deepEqual(routed.passes[0].analysis, { status: 'ok', route: 'openWeights', model: 'open-fixture', priority: 'review', primaryStatus: 'refused' });
  await assert.rejects(runDefensiveAudit(plan, { routes: { ...routes, openWeights: { ...routes.openWeights, baseURL: 'http://example.com/v1' } }, request }), /invalid openWeights/);
  const unavailable = await runDefensiveAudit(plan, { routes, request: async () => Response.json({ data: [] }) });
  assert.equal(unavailable.passes[0].analysis.status, 'unavailable');
  assert.deepEqual(unavailable.findings, plain.findings);
  await assert.rejects(runDefensiveAudit({ ...plan, target: { host: 'other' } }), /snapshot/);
  assert.deepEqual(await contents(), before);
});

test('host findings keep canon names distinct at the same path and stable across report ordering', async t => {
  const root = await fixture(t), code = join(root, 'service.mjs'), snapshot = join(root, 'snapshot.json');
  const host = 'worker', observedAt = '2026-01-01T00:00:00Z';
  const alerts = ['release', 'build'].map(name => ({ type: 'git_canon_commit_drift', severity: 'high', name, path: '/canon', ref: 'HEAD' }));
  await writeFile(code, '');
  const { runDefensiveAudit } = await import('./df-red-team.mjs');
  const ids = async rows => {
    await writeFile(snapshot, JSON.stringify({ schema: 'df-sec-watch-report.v1', host, observedAt, ok: false, alerts: rows }));
    const report = await runDefensiveAudit({ schema: 'df-defensive-plan.v1', target: { host }, codeFiles: [code], snapshot });
    return report.findings.map(f => f.finding_id);
  };
  const first = await ids(alerts);
  assert.equal(new Set(first).size, 2);
  assert.deepEqual(await ids([...alerts].reverse()), [...first].reverse());
});

test('empty audit is valid, read-only, deterministic, and target identity is pinned', () => {
  const input = base([]);
  const report = orchestrateRedTeamAudit(input);
  assert.deepEqual(report, {
    schema: 'df-red-team-report.v1', readOnly: true, target,
    summary: { findings: 0, byStatus: { '[seen]': 0, '[inferred]': 0, '[unchecked]': 0 }, highRisk: 0, maxRiskScore: null },
    findings: [], boardTasks: [],
  });
  assert.deepEqual(orchestrateRedTeamAudit(input), report);
  for (const change of [{ schema: 'other' }, { target: null }, { target: {} }, { findings: null },
    { target: { sha: 'not-a-sha' } }, { target: { name: 'darkfactory', at: 'not-a-date' } }]) {
    assert.throws(() => validateRedTeamAudit({ ...input, ...change }), /red_team_audit_invalid/);
  }
});

test('labels are exact and evidence strings may use bracketed form', () => {
  const input = base([finding({ evidence: ['[seen] observed on the host'] })]);
  const [row] = validateRedTeamAudit(input).findings;
  assert.deepEqual(row.evidence, [{ status: '[seen]', text: 'observed on the host' }]);
  for (const evidence of [
    ['seen without brackets'],
    ['[assumed] observed on the host'],
    [{ status: 'seen', text: 'observed' }],
    [{ status: '[seen]', text: '' }],
  ]) assert.throws(() => validateRedTeamAudit(base([finding({ evidence })])), /red_team_audit_invalid/);
});

test('epistemic consistency rejects overstated or internally inconsistent findings', () => {
  const seen = { status: '[seen]', text: 'directly observed' };
  const inferred = { status: '[inferred]', text: 'inference from observation' };
  const unchecked = { status: '[unchecked]', text: 'not checked yet' };
  assert.equal(validateRedTeamAudit(base([finding({ evidence: [seen] })])).findings[0].status, '[seen]');
  assert.equal(validateRedTeamAudit(base([finding({ status: '[inferred]', evidence: [seen, inferred] })])).findings[0].status, '[inferred]');
  assert.equal(validateRedTeamAudit(base([finding({ status: '[unchecked]', evidence: [seen, unchecked] })])).findings[0].status, '[unchecked]');
  for (const [status, evidence] of [
    ['[seen]', [seen, inferred]],
    ['[seen]', [unchecked]],
    ['[inferred]', [seen]],
    ['[inferred]', [inferred, unchecked]],
    ['[unchecked]', [seen, inferred]],
  ]) assert.throws(() => validateRedTeamAudit(base([finding({ status, evidence })])), new RegExp(status.replace(/[[\]]/g, '\\$&')));
});

test('risk is exactly severity times likelihood at boundaries and supplied mismatches are rejected', () => {
  for (const [severity, likelihood, riskScore] of [[1, 1, 1], [1, 5, 5], [5, 1, 5], [5, 5, 25]]) {
    const row = validateRedTeamAudit(base([finding({ severity, likelihood })])).findings[0];
    assert.equal(row.riskScore, riskScore);
  }
  assert.equal(validateRedTeamAudit(base([finding({ riskScore: 12 })])).findings[0].riskScore, 12);
  for (const overrides of [{ severity: 0 }, { severity: 6 }, { severity: 1.5 }, { likelihood: 0 }, { likelihood: 6 }, { likelihood: null }, { riskScore: 11 }]) {
    assert.throws(() => validateRedTeamAudit(base([finding(overrides)])), /red_team_audit_invalid/);
  }
});

test('risk 9 has no Board task while risk 10 automatically requires red->green and TLA+ red mutant', () => {
  const lowInput = base([finding({ severity: 3, likelihood: 3 })]);
  const low = orchestrateRedTeamAudit(lowInput);
  assert.equal(low.findings[0].riskScore, 9);
  assert.equal(low.findings[0].boardTask, undefined);
  assert.deepEqual(low.boardTasks, []);

  const highInput = base([finding({ severity: 2, likelihood: 5 })]);
  const high = orchestrateRedTeamAudit(highInput);
  assert.equal(high.findings[0].riskScore, 10);
  assert.equal(high.boardTasks.length, 1);
  const task = high.findings[0].boardTask;
  assert.equal(task.priority, 2);
  assert.equal(task.requiredVerification.redToGreenTest, true);
  assert.equal(task.requiredVerification.tlaPlusRedMutant, true);
  assert.match(formatRedTeamReport(high), /red->green regression test.*TLA\+ red mutant.*sec-watch monitoring rule/);
  assert.match(task.card.acceptance, /red->green regression test/);
  assert.match(task.card.acceptance, /TLA\+ red mutant/);
  assert.match(task.card.evidence, /severity 2 \* likelihood 5 = 10/);
  assert.equal(task.card.state, 'draft');
  assert.equal(task.card.labels.risk_score, '10');
});

test('critical risk is priority one, Board tasks sort by score, and unchecked findings require evidence conversion first', () => {
  const rows = [
    finding({ id: 'RT-medium', severity: 2, likelihood: 5, title: 'medium' }),
    finding({ id: 'RT-critical', severity: 5, likelihood: 5, title: 'critical' }),
    finding({ id: 'RT-unchecked', status: '[unchecked]', severity: 3, likelihood: 4, title: 'unchecked',
      evidence: [{ status: '[unchecked]', text: 'token file rotation not checked' }] }),
  ];
  const report = orchestrateRedTeamAudit(base(rows));
  assert.deepEqual(report.boardTasks.map(task => task.card.labels.finding_id), ['RT-critical', 'RT-unchecked', 'RT-medium']);
  assert.equal(report.boardTasks[0].priority, 1);
  assert.match(report.boardTasks[1].card.acceptance, /^Convert every \[inferred\] or \[unchecked\] claim into \[seen\] evidence/);
  assert.equal(report.summary.highRisk, 3);
  assert.equal(report.summary.maxRiskScore, 25);
});

test('control characters are stripped, long text bounded, references validated, and generatedAt canonicalized', () => {
  const input = { ...base([finding({ title: 'bad\u0007title\nwith controls', references: ['ops/df-sec-watch.mjs'] })]), generatedAt: '2026-01-01T01:00:00+01:00' };
  input.findings[0].evidence[0].text = 'line one\u001b[31m\nline two';
  const report = orchestrateRedTeamAudit(input);
  assert.equal(report.generatedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(report.findings[0].title, 'bad title with controls');
  assert.equal(report.findings[0].evidence[0].text, 'line one [31m line two');
  assert.deepEqual(report.findings[0].references, ['ops/df-sec-watch.mjs']);
  const long = validateRedTeamAudit(base([finding({ title: `-${'x'.repeat(400)}` })])).findings[0];
  assert.equal(long.title.length, 300);
  assert.equal(long.title.endsWith('...'), true);
  assert.equal(JSON.stringify(report).includes('\u0007'), false);
  assert.throws(() => validateRedTeamAudit({ ...input, generatedAt: 'not a date' }), /generatedAt/);
  assert.throws(() => validateRedTeamAudit(base([finding({ references: 'ops/x' })])), /references/);
});

test('confirmed closure retains each linked proof and cannot create another remediation draft', () => {
  const closure = { finding_id: 'RT-001', fix_sha: 'a'.repeat(40), protected_invariant: 'WriterHoldsLock',
    red_tla_mutant: 'ReleaseLiveWriter', monitoring_rule: 'alert-on-unlocked-writer' };
  const close = proof => orchestrateRedTeamAudit(base([finding({ closed: true, closure: proof })]));
  for (const key of Object.keys(closure)) assert.throws(() => close({ ...closure, [key]: undefined }), /closure/);
  for (const bad of [{ finding_id: 'RT-002' }, { fix_sha: 'HEAD' }, { monitoring_rule: ' ' }]) {
    assert.throws(() => close({ ...closure, ...bad }), /closure/);
  }
  assert.deepEqual(close(closure).findings[0].closure, closure);
  assert.deepEqual(close(closure).boardTasks, []);
});

test('duplicate ids are rejected and independent findings preserve input order', () => {
  assert.throws(() => validateRedTeamAudit(base([finding({ id: 'same' }), finding({ id: 'same' })])), /unique/);
  const report = orchestrateRedTeamAudit(base([finding({ id: 'b' }), finding({ id: 'a' })]));
  assert.deepEqual(report.findings.map(row => row.id), ['b', 'a']);
});

test('buildBoardTaskTemplate returns null below threshold and is deterministic at threshold', () => {
  assert.equal(buildBoardTaskTemplate({ riskScore: 9 }), null);
  const row = validateRedTeamAudit(base([finding({ severity: 2, likelihood: 5 })])).findings[0];
  assert.deepEqual(buildBoardTaskTemplate(row), buildBoardTaskTemplate(row));
});

test('CLI reads audit JSON without modifying it and emits deterministic JSON or text', async t => {
  const root = await fixture(t);
  const path = join(root, 'audit.json');
  const input = { ...base([finding({ severity: 2, likelihood: 5 })]), generatedAt: '2026-01-01T00:00:00Z' };
  await writeFile(path, JSON.stringify(input));
  const before = await readFile(path);
  const first = JSON.parse(execFileSync(process.execPath, [cli, '--audit', path, '--json'], { encoding: 'utf8' }));
  const second = JSON.parse(execFileSync(process.execPath, [cli, '--audit', path, '--json'], { encoding: 'utf8' }));
  assert.deepEqual(second, first);
  assert.equal(first.readOnly, true);
  assert.equal(first.boardTasks.length, 1);
  assert.deepEqual(await readFile(path), before);
  assert.equal(execFileSync(process.execPath, [cli, '--audit', path], { encoding: 'utf8' }).trimEnd(), formatRedTeamReport(first));

  const invalid = join(root, 'invalid.json');
  await writeFile(invalid, JSON.stringify(base([finding({ status: 'seen' })])));
  const failed = spawnSync(process.execPath, [cli, '--audit', invalid], { encoding: 'utf8' });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /red_team_audit_invalid/);
});
