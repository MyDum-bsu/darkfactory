#!/usr/bin/env node
// Read-only Red Team audit orchestrator. Input schema:
// {
//   "schema":"df-red-team-audit.v1",
//   "target":{"name":"darkfactory","host":"host","sha":"..."},
//   "generatedAt":"2026-01-01T00:00:00Z",
//   "findings":[{
//     "id":"RT-001","title":"...","status":"[seen]",
//     "severity":4,"likelihood":3,
//     "evidence":[{"status":"[seen]","text":"observed fact"}]
//   }]
// }
// Evidence strings may alternatively start with an exact [seen], [inferred],
// or [unchecked] label. --plan collects new findings; --audit formats prior findings.
// Plan: {schema:"df-defensive-plan.v1", target:{host}, codeFiles:[absoluteJsPath,...],
//        snapshot:absoluteSecWatchReportPath}. Capture the snapshot separately using
// df-sec-watch with a host-bound baseline and --dry-run --json. No live target executes.
// Optional --analyzer routes.json: {primary:{baseURL,model},openWeights:{baseURL,model,
// openWeights:true}}. Use exact operator-verified IDs and numeric loopback /v1 gateways.
// The operator attests weight provenance; discovery and completions check serving identity.
// Without --analyzer there are no network requests. Failed triage preserves both passes
// in stdout, but the CLI exits 2 rather than claiming a successful model analysis.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const usage = 'df-red-team (--audit audit.json | --plan plan.json [--analyzer routes.json]) [--json]';
const labels = ['[seen]', '[inferred]', '[unchecked]'];
const labelSet = new Set(labels);
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function fail(message) {
  throw new Error(`red_team_audit_invalid: ${message}`);
}

function cleanText(value, field, { max = 2000 } = {}) {
  if (typeof value !== 'string') fail(`${field} must be a string`);
  const clean = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) fail(`${field} must be non-empty`);
  return clean.length > max ? clean.slice(0, max - 3) + '...' : clean;
}

function exactLabel(value, field) {
  if (!labelSet.has(value)) fail(`${field} must be exactly [seen], [inferred], or [unchecked]`);
  return value;
}

function normalizeTarget(target) {
  if (typeof target === 'string') return { name: cleanText(target, 'target', { max: 200 }) };
  if (!target || typeof target !== 'object' || Array.isArray(target)) fail('target must be a non-empty string or object');
  const out = {};
  for (const key of ['name', 'host', 'sha', 'at']) {
    if (target[key] !== undefined) out[key] = cleanText(target[key], `target.${key}`, { max: 200 });
  }
  if (!out.name && !out.host && !out.sha) fail('target must pin a name, host, or SHA');
  if (out.sha !== undefined && !/^[\da-f]{40}$/.test(out.sha)) fail('target.sha must be a lowercase Git commit SHA');
  if (out.at !== undefined && !Number.isFinite(Date.parse(out.at))) fail('target.at must be an ISO timestamp');
  return out;
}

function normalizeEvidence(row, index) {
  const field = `evidence[${index}]`;
  if (typeof row === 'string') {
    const label = labels.find(value => row.startsWith(`${value} `) || row === value);
    if (!label) fail(`${field} string must start with [seen], [inferred], or [unchecked]`);
    return { status: label, text: cleanText(row.slice(label.length), field) };
  }
  if (!row || typeof row !== 'object' || Array.isArray(row)) fail(`${field} must be an object or labeled string`);
  return {
    status: exactLabel(row.status, `${field}.status`),
    text: cleanText(row.text, `${field}.text`),
    ...(row.source === undefined ? {} : { source: cleanText(row.source, `${field}.source`, { max: 300 }) }),
  };
}

function integerScore(value, field) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 5) fail(`${field} must be an integer in 1..5`);
  return value;
}

function epistemicConsistency(status, evidence, id) {
  const statuses = new Set(evidence.map(row => row.status));
  if (status === '[seen]' && (statuses.has('[inferred]') || statuses.has('[unchecked]'))) {
    fail(`finding ${id}: [seen] cannot contain inferred or unchecked evidence`);
  }
  if (status === '[inferred]' && (statuses.has('[unchecked]') || !statuses.has('[inferred]'))) {
    fail(`finding ${id}: [inferred] requires inference evidence and cannot contain unchecked evidence`);
  }
  if (status === '[unchecked]' && !statuses.has('[unchecked]')) {
    fail(`finding ${id}: [unchecked] requires at least one unchecked evidence item`);
  }
}

function normalizeReferences(references, field) {
  if (!Array.isArray(references)) fail(`${field}.references must be an array`);
  return references.map((ref, i) => cleanText(ref, `${field}.references[${i}]`, { max: 300 }));
}

function closureProof(row, id, status) {
  if (row.closed === undefined && row.closure === undefined) return {};
  if (row.closed === false && row.closure === undefined) return { closed: false };
  const proof = row.closure;
  if (row.closed !== true || status !== '[seen]' || proof?.finding_id !== id ||
      typeof proof.fix_sha !== 'string' || !/^(?!0{40}$)[0-9a-f]{40}$/.test(proof.fix_sha)) fail('invalid closure binding');
  for (const key of ['protected_invariant', 'red_tla_mutant']) {
    if (typeof proof[key] !== 'string' || !/^[A-Za-z][A-Za-z0-9_]*$/.test(proof[key])) fail(`invalid closure.${key}`);
  }
  return { closed: true, closure: { finding_id: id, fix_sha: proof.fix_sha, protected_invariant: proof.protected_invariant,
    red_tla_mutant: proof.red_tla_mutant, monitoring_rule: cleanText(proof.monitoring_rule, 'closure.monitoring_rule') } };
}

function normalizeFinding(row, index) {
  const field = `findings[${index}]`;
  if (!row || typeof row !== 'object' || Array.isArray(row)) fail(`${field} must be an object`);
  if (row.finding_id !== undefined && row.id !== undefined && row.finding_id !== row.id) fail(`${field}.finding_id must match id`);
  const id = cleanText(row.id === undefined ? row.finding_id : row.id, `${field}.id`, { max: 120 });
  const severity = integerScore(row.severity, `${field}.severity`);
  const likelihood = integerScore(row.likelihood, `${field}.likelihood`);
  const riskScore = severity * likelihood;
  if (row.riskScore !== undefined && row.riskScore !== riskScore) {
    fail(`${field}.riskScore must equal severity*likelihood (${riskScore})`);
  }
  if (!Array.isArray(row.evidence) || row.evidence.length === 0) fail(`${field}.evidence must contain at least one labeled item`);
  const evidence = row.evidence.map(normalizeEvidence);
  const status = exactLabel(row.status, `${field}.status`);
  epistemicConsistency(status, evidence, id);
  return {
    id, finding_id: id,
    title: cleanText(row.title, `${field}.title`, { max: 300 }),
    status,
    severity,
    likelihood,
    riskScore,
    evidence,
    ...closureProof(row, id, status),
    ...(row.impact === undefined ? {} : { impact: cleanText(row.impact, `${field}.impact`) }),
    ...(row.recommendation === undefined ? {} : { recommendation: cleanText(row.recommendation, `${field}.recommendation`) }),
    ...(row.references === undefined ? {} : { references: normalizeReferences(row.references, field) }),
  };
}

export function validateRedTeamAudit(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('audit must be an object');
  if (input.schema !== 'df-red-team-audit.v1') fail('schema must be df-red-team-audit.v1');
  if (!Array.isArray(input.findings)) fail('findings must be an array');
  const findings = input.findings.map(normalizeFinding);
  const ids = new Set(findings.map(row => row.id));
  if (ids.size !== findings.length) fail('finding ids must be unique');
  if (input.generatedAt !== undefined && !Number.isFinite(Date.parse(input.generatedAt))) fail('generatedAt must be an ISO timestamp');
  return {
    schema: input.schema,
    target: normalizeTarget(input.target),
    ...(input.generatedAt === undefined ? {} : { generatedAt: new Date(input.generatedAt).toISOString() }),
    findings,
  };
}

function evidenceText(rows) {
  return rows.map(row => `${row.status} ${JSON.stringify(row.text)}${row.source ? ` (source: ${JSON.stringify(row.source)})` : ''}`).join('\n');
}

export function buildBoardTaskTemplate(finding) {
  if (finding?.closed === true || !Number.isSafeInteger(finding?.riskScore) || finding.riskScore < 10) return null;
  const verifyFirst = finding.status === '[seen]' ? [] : [
    'Convert every [inferred] or [unchecked] claim into [seen] evidence, or narrow the finding before remediation.',
  ];
  return {
    priority: finding.riskScore >= 20 ? 1 : 2,
    kind: 'red_team_finding',
    requiredVerification: { redToGreenTest: true, tlaPlusRedMutant: true, secWatchRule: true },
    card: {
      state: 'draft',
      title: `Red Team ${finding.id}: ${finding.title}`,
      evidence: [
        `risk: severity ${finding.severity} * likelihood ${finding.likelihood} = ${finding.riskScore}; epistemic status ${finding.status}`,
        evidenceText(finding.evidence),
        ...(finding.impact ? [`impact: ${finding.impact}`] : []),
        ...(finding.recommendation ? [`recommendation: ${finding.recommendation}`] : []),
      ].join('\n'),
      acceptance: [
        ...verifyFirst,
        'Add a deterministic red->green regression test that is red on the pre-fix candidate and green on the fixed candidate.',
        'Add a TLA+ red mutant that represents this attack class and is rejected by the safety invariant.',
        'Add or verify a sec-watch monitoring rule that detects recurrence.',
        'Link finding_id, fix_sha, protected_invariant, red_tla_mutant and monitoring_rule in the closure proof.',
        'Verify unchanged neighboring behavior, then hand off the exact clean SHAs and deterministic command output.',
      ].join('\n'),
      labels: {
        source: 'df-red-team',
        finding_id: finding.id,
        epistemic_status: finding.status,
        severity: String(finding.severity),
        likelihood: String(finding.likelihood),
        risk_score: String(finding.riskScore),
      },
    },
  };
}

export function orchestrateRedTeamAudit(input) {
  const audit = validateRedTeamAudit(input);
  const findings = audit.findings.map(row => ({ ...row, ...(!row.closed && row.riskScore >= 10 ? { boardTask: buildBoardTaskTemplate(row) } : {}) }));
  const boardTasks = findings.filter(row => row.boardTask)
    .sort((a, b) => b.riskScore - a.riskScore || compare(a.id, b.id))
    .map(row => row.boardTask);
  const byStatus = Object.fromEntries(labels.map(label => [label, findings.filter(row => row.status === label).length]));
  return {
    schema: 'df-red-team-report.v1',
    readOnly: true,
    target: audit.target,
    ...(audit.generatedAt === undefined ? {} : { generatedAt: audit.generatedAt }),
    summary: {
      findings: findings.length,
      byStatus,
      highRisk: boardTasks.length,
      maxRiskScore: findings.length ? Math.max(...findings.map(row => row.riskScore)) : null,
    },
    findings,
    boardTasks,
  };
}

async function readInput(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) fail('collector inputs must use absolute paths');
  const fd = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) fail('unsafe collector input');
    return await fd.readFile('utf8');
  } finally { await fd.close(); }
}

function collectedFinding(pass, rule, subject, text, severity, likelihood, status) {
  const id = createHash('sha256').update(JSON.stringify([pass, rule, subject])).digest('hex').slice(0, 24);
  return { id: `${pass}-${id}`, title: rule, severity, likelihood, status, evidence: [{ status, text, source: subject }] };
}

// Lexical review signals, not claims of exploitability. Never import or execute a target file.
async function codePass(files) {
  if (!Array.isArray(files) || !files.length || new Set(files).size !== files.length) fail('codeFiles must be a non-empty unique inventory');
  const findings = [];
  const rules = [ ['process_execution_boundary', /['"](?:node:)?child_process['"]/], ['dynamic_code_boundary', /\b(?:eval|Function)\s*\(/] ];
  for (const path of [...files].sort(compare)) {
    if (!/\.(?:[cm]?[jt]s|tsx|jsx)$/.test(path)) fail('codeFiles must name source files');
    const lines = (await readInput(path)).split('\n');
    for (const [rule, pattern] of rules) {
      const line = lines.findIndex(value => pattern.test(value));
      if (line >= 0) findings.push(collectedFinding('code', rule, path, `Review trust boundary at line ${line + 1}; lexical match only.`, 4, 3, '[inferred]'));
    }
  }
  return findings;
}

async function hostPass(path, host) {
  const snapshot = JSON.parse(await readInput(path));
  if (snapshot?.schema !== 'df-sec-watch-report.v1' || !host || host !== snapshot.host || !Number.isFinite(Date.parse(snapshot.observedAt)) ||
    !Array.isArray(snapshot.alerts) || snapshot.ok !== (snapshot.alerts.length === 0)) fail('invalid or mismatched host snapshot');
  const findings = snapshot.alerts.map(row => {
    if (!/^[a-z][a-z0-9_]{0,95}$/.test(row?.type ?? '') || !['high','medium','low'].includes(row.severity)) fail('invalid snapshot alert');
    // Keep identity fields separate: multiple named canons can legitimately share a path.
    const subject = JSON.stringify({ host, scope: row.scope, name: row.name, path: row.path, ref: row.ref,
      protocol: row.observed?.protocol ?? row.expected?.protocol, address: row.observed?.address ?? row.expected?.address,
      port: row.observed?.port ?? row.expected?.port });
    return collectedFinding('host', row.type, subject, `df-sec-watch reported ${row.type} at ${snapshot.observedAt}.`,
      { high: 4, medium: 3, low: 2 }[row.severity], 3, '[seen]');
  });
  return { findings, observedAt: snapshot.observedAt };
}

// The analyzer receives only fixed categories and counts. It cannot change a finding,
// choose a tool, read a file, send a follow-up prompt, or mark a finding closed.
async function analyzePass(analyze, pass, findings) {
  const categories = {};
  for (const { title } of findings) {
    const key = /^(sudoers|timer|service_path|listening_binary|public_port|process_execution|dynamic_code)_/.exec(title)?.[1] ?? 'other';
    categories[key] = (categories[key] ?? 0) + 1;
  }
  const summary = { pass, categories, count: findings.length };
  const run = async route => {
    let result;
    try { result = await analyze(route, structuredClone(summary)); }
    catch { return { route, status: 'unavailable' }; }
    if (result?.status === 'ok' && ['routine','review','urgent'].includes(result.priority)) return { route, status: 'ok', priority: result.priority,
      ...(typeof result.model === 'string' && { model: cleanText(result.model, 'model', { max: 160 }) }) };
    if (['refused','unavailable','invalid'].includes(result?.status)) return { route, status: result.status };
    fail('unrecognized analyzer response');
  };
  const primary = await run('primary');
  if (primary.status === 'refused' || primary.status === 'unavailable') return { ...await run('openWeights'), primaryStatus: primary.status };
  return primary;
}

export async function runDefensiveAudit(plan, { analyze, routes, request } = {}) {
  if (plan?.schema !== 'df-defensive-plan.v1') fail('invalid plan schema');
  if (routes !== undefined) {
    if (analyze !== undefined) fail('supply only one analyzer');
    analyze = localTriageAnalyzer(routes, request);
  }
  const target = normalizeTarget(plan.target);
  const code = await codePass(plan.codeFiles);
  const host = await hostPass(plan.snapshot, target.host);
  const report = orchestrateRedTeamAudit({ schema: 'df-red-team-audit.v1', target, findings: [...code, ...host.findings] });
  report.passes = [];
  for (const [name, rows] of [['code', code], ['host', host.findings]]) {
    report.passes.push({ name, findings: rows.length, ...(name === 'host' && { observedAt: host.observedAt }),
      ...(analyze && { analysis: await analyzePass(analyze, name, rows) }) });
  }
  return report;
}

// Explicit operator-owned loopback gateways only. Do not infer a provider, use ambient
// credentials, forward a redirect, or pin a model from memory. Check the live catalog.
function localTriageAnalyzer(routes, request = fetch) {
  const checked = {};
  for (const key of ['primary', 'openWeights']) {
    const route = routes?.[key];
    if (typeof route?.baseURL !== 'string' || !/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}\/v1$/.test(route.baseURL) ||
      typeof route.model !== 'string' || !/^[\w][\w./:-]{0,159}$/.test(route.model) || (key === 'openWeights' && route.openWeights !== true)) fail(`invalid ${key} route`);
    if (!URL.canParse(route.baseURL)) fail(`invalid ${key} endpoint`);
    checked[key] = { baseURL: new URL(route.baseURL).href, model: route.model };
  }
  if (checked.primary.model === checked.openWeights.model && checked.primary.baseURL === checked.openWeights.baseURL) fail('routes must differ');
  return async (key, summary) => {
    const { baseURL, model } = checked[key];
    const options = { redirect: 'error', signal: AbortSignal.timeout(15000) };
    try {
      const catalog = await request(`${baseURL}/models`, options);
      if (!catalog.ok || !(await catalog.json()).data?.some(row => row.id === model)) return { status: 'unavailable' };
      const response = await request(`${baseURL}/chat/completions`, { ...options, method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, temperature: 0, max_tokens: 48, messages: [
          { role: 'system', content: 'Triage these defensive review counts. Return only JSON {"priority":"routine"}, {"priority":"review"} or {"priority":"urgent"}.' },
          { role: 'user', content: JSON.stringify(summary) }] }) });
      if (!response.ok) return { status: 'unavailable' };
      const body = await response.json();
      if (body.model !== model) return { status: 'invalid' };
      const choice = body.choices?.[0];
      if (choice?.finish_reason === 'content_filter' || choice?.message?.refusal || /^\s*(?:sorry\b|i (?:cannot|can.t|am unable)\b)/i.test(choice?.message?.content ?? '')) return { status: 'refused' };
      let priority;
      try { priority = JSON.parse(choice?.message?.content).priority; } catch { /* Invalid model output is not a clean review. */ }
      return ['routine','review','urgent'].includes(priority) ? { status: 'ok', model, priority } : { status: 'invalid' };
    } catch { return { status: 'unavailable' }; }
  };
}

function quote(value) {
  return JSON.stringify(value.length > 100 ? `${value.slice(0, 97)}...` : value);
}

export function formatRedTeamReport(report) {
  const lines = [`df-red-team: ${report.summary.findings} findings, ${report.summary.highRisk} high-risk Board task templates (read-only)`];
  for (const p of report.passes ?? []) lines.push(`${p.name}: ${p.findings} findings${p.analysis ? `; ${p.analysis.route} ${p.analysis.status} ${p.analysis.priority ?? ''}`.trimEnd() : ''}`);
  for (const row of report.findings) {
    lines.push(`${row.status} ${row.id} risk=${row.severity}*${row.likelihood}=${row.riskScore} ${quote(row.title)}`);
  }
  if (report.boardTasks.length) {
    lines.push('Board task verification requirements: red->green regression test, TLA+ red mutant, and sec-watch monitoring rule for every risk score >= 10.');
  }
  return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { values: v } = parseArgs({ options: { audit: { type: 'string' }, plan: { type: 'string' }, analyzer: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' } } });
    if (v.help) console.log(usage);
    else {
      if (Boolean(v.audit) === Boolean(v.plan) || (v.analyzer && !v.plan)) throw new Error(usage);
      const report = v.plan ? await runDefensiveAudit(JSON.parse(await readInput(resolve(v.plan))), {
        routes: v.analyzer && JSON.parse(await readInput(resolve(v.analyzer))),
      }) : orchestrateRedTeamAudit(JSON.parse(await readFile(v.audit, 'utf8')));
      console.log(v.json ? JSON.stringify(report) : formatRedTeamReport(report));
      if (report.passes?.some(p => p.analysis && p.analysis.status !== 'ok')) process.exitCode = 2;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
