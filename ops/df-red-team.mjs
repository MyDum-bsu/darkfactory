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
// or [unchecked] label. The tool only reads the audit file and writes stdout.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const usage = 'df-red-team --audit audit.json [--json]';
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
  const id = cleanText(row.id, `${field}.id`, { max: 120 });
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
    id,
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
    requiredVerification: { redToGreenTest: true, tlaPlusRedMutant: true },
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

function quote(value) {
  return JSON.stringify(value.length > 100 ? `${value.slice(0, 97)}...` : value);
}

export function formatRedTeamReport(report) {
  const lines = [`df-red-team: ${report.summary.findings} findings, ${report.summary.highRisk} high-risk Board task templates (read-only)`];
  for (const row of report.findings) {
    lines.push(`${row.status} ${row.id} risk=${row.severity}*${row.likelihood}=${row.riskScore} ${quote(row.title)}`);
  }
  if (report.boardTasks.length) {
    lines.push('Board task verification requirement: red->green regression test plus TLA+ red mutant for every risk score >= 10.');
  }
  return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { values: v } = parseArgs({ options: { audit: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' } } });
    if (v.help) console.log(usage);
    else {
      if (!v.audit) throw new Error(usage);
      const audit = JSON.parse(await readFile(v.audit, 'utf8'));
      const report = orchestrateRedTeamAudit(audit);
      console.log(v.json ? JSON.stringify(report) : formatRedTeamReport(report));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
