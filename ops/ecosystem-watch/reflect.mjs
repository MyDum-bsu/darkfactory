#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parse as parseYaml } from 'yaml';
import { synthesizeDraftSpecs } from './draft-spec.mjs';
import { safeText, sha256Hex, stableStringify } from './json-stable.mjs';
import { openEcosystemStore } from './store.mjs';

export const WEEKLY_REFLECTION_SCHEMA = 'df-ecosystem-weekly-reflection.v1';
export const EVALUATOR_INPUT_SCHEMA = 'df-ecosystem-reflection-evaluator-input.v1';
export const MAX_ADOPT_NOW_HIGHLIGHTS = 5;

const REPO_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}){0,3}$/;
const SHA256 = /^[\da-f]{64}$/;
const CLASSIFICATIONS = new Set(['ADOPT_NOW', 'WATCH', 'IGNORE']);
const RISKS = new Set(['low', 'medium', 'high', 'unknown']);
const CONFIDENCE = new Set(['low', 'medium', 'high']);
const USAGE = `usage:
  node ops/ecosystem-watch/reflect.mjs --db PATH --portfolio PATH [--week-start ISO] [--week-end ISO] [--draft-dir PATH] [--json]
  node ops/ecosystem-watch/reflect.mjs --help

Read-only weekly ecosystem reflection. Portfolio files are precomputed metadata/capability summaries;
this command does not scan, mutate, or execute portfolio repositories.`;

function typed(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

function invalid(message) {
  throw typed('ecosystem_reflection_invalid', message);
}

function evaluatorInvalid(message) {
  throw typed('ecosystem_reflection_evaluator_invalid', message);
}

function isoDate(value, name) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) invalid(`${name} must be a valid timestamp`);
  return date.toISOString();
}

function resolveNow(options, deps) {
  const candidate = options.now ?? (typeof deps.now === 'function' ? deps.now() : deps.now) ?? new Date();
  return isoDate(candidate, 'generatedAt');
}

function resolveWeek(options, deps) {
  const generatedAt = resolveNow(options, deps);
  const end = isoDate(options.weekEnd ?? options.until ?? generatedAt, 'weekEnd');
  const start = isoDate(options.weekStart ?? options.since ?? new Date(Date.parse(end) - 7 * 24 * 60 * 60 * 1000), 'weekStart');
  if (Date.parse(end) <= Date.parse(start)) invalid('weekEnd must be after weekStart');
  return { weekStart: start, weekEnd: end, generatedAt };
}

function arrayText(value, field, maxItems = 20) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) invalid(`${field} must be an array`);
  return value.slice(0, maxItems).map((item, index) => {
    const clean = safeText(item, 120);
    if (!clean) invalid(`${field}[${index}] must be nonempty`);
    return clean;
  });
}

function normalizeRepo(row, index) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) invalid(`repos[${index}] must be an object`);
  const repoId = safeText(row.repoId ?? row.repo_id ?? row.id ?? row.name, 160);
  if (!repoId || !REPO_ID.test(repoId) || repoId.split('/').some(part => part === '.' || part === '..')) invalid(`repos[${index}].repoId invalid`);
  return Object.freeze({
    repoId,
    name: safeText(row.name ?? row.title ?? repoId, 160),
    capabilities: Object.freeze(arrayText(row.capabilities ?? row.capabilitySummary, `repos[${index}].capabilities`)),
    keywords: Object.freeze(arrayText(row.keywords ?? row.components ?? row.tags, `repos[${index}].keywords`)),
    allowedPaths: Object.freeze(arrayText(row.allowedPaths ?? row.allowed_paths ?? row.candidateAllowedPaths, `repos[${index}].allowedPaths`, 10)),
    notes: safeText(row.notes ?? row.summary, 500),
  });
}

export function normalizeRepoSummary(input) {
  const source = input?.repos ?? input?.portfolio?.repos ?? input?.portfolio ?? input;
  let rows;
  if (Array.isArray(source)) rows = source;
  else if (source && typeof source === 'object') rows = Object.values(source).filter(row => row && typeof row === 'object' && !Array.isArray(row));
  else if (source === undefined || source === null) rows = [];
  else invalid('repo metadata summary must be an array or object');
  const repos = rows.slice(0, 50).map(normalizeRepo);
  const unique = new Set(repos.map(row => row.repoId));
  if (unique.size !== repos.length) invalid('repo metadata summary contains duplicate repoId');
  return Object.freeze(repos);
}

function validHttpUrl(value) {
  if (typeof value !== 'string' || value.length > 1000 || /[\u0000-\u0020\u007f]/.test(value)) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function derivedEvidence(event) {
  const data = event.data && typeof event.data === 'object' && !Array.isArray(event.data) ? event.data : {};
  return [...new Set([data.url, data.link, data.html_url, data.htmlUrl].map(validHttpUrl).filter(Boolean))].slice(0, 4);
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

function cloneEvent(event) {
  let cloned;
  try { cloned = JSON.parse(JSON.stringify(event)); } catch { invalid('event is not JSON-serializable'); }
  if (!cloned || typeof cloned !== 'object' || Array.isArray(cloned)) invalid('event must be an object');
  if (cloned.schema !== 'df-ecosystem-event.v1' || cloned.trustBoundary !== 'DATA_ONLY' || cloned.executable !== false) invalid('event trust envelope invalid');
  for (const [field, max] of [['sourceId', 80], ['sourceType', 40], ['component', 80], ['releaseKey', 256], ['title', 240]]) {
    if (typeof cloned[field] !== 'string' || !cloned[field].trim() || cloned[field].length > max) invalid(`event ${field} invalid`);
  }
  if (!SHA256.test(cloned.contentSha256 ?? '')) invalid('event contentSha256 invalid');
  if (!Number.isFinite(Date.parse(cloned.collectedAt))) invalid('event collectedAt invalid');
  return deepFreeze(cloned);
}

function storeEvents(store, since, until) {
  if (!store || typeof store !== 'object') invalid('store is required');
  const list = typeof store.listEvents === 'function' ? store.listEvents({ since, until }) : null;
  if (!Array.isArray(list)) invalid('store does not expose listEvents');
  return list.filter(event => event?.collectedAt >= since && event?.collectedAt < until).map(cloneEvent);
}

function unseenEvents(store, weekly, since, until) {
  if (typeof store.listUnreflectedEvents === 'function') {
    const rows = store.listUnreflectedEvents({ since, until });
    if (!Array.isArray(rows)) invalid('store listUnreflectedEvents returned invalid rows');
    return rows.map(cloneEvent);
  }
  return weekly;
}

function normalizeClassification(value) {
  const clean = String(value ?? '').trim().toUpperCase().replaceAll('-', '_').replaceAll(' ', '_');
  if (!CLASSIFICATIONS.has(clean)) evaluatorInvalid('classification must be ADOPT_NOW, WATCH, or IGNORE');
  return clean;
}

function validRepoIdOrNull(value) {
  if (value === null) return null;
  const clean = safeText(value, 160);
  if (!clean) return null;
  if (!REPO_ID.test(clean) || clean.split('/').some(part => part === '.' || part === '..')) evaluatorInvalid('repoId is unsafe');
  return clean;
}

function normalizeEvidence(raw, event) {
  if (raw === undefined) return derivedEvidence(event);
  if (!Array.isArray(raw)) evaluatorInvalid('evidenceLinks must be an array');
  return raw.slice(0, 8).map((link, index) => {
    const clean = validHttpUrl(link);
    if (!clean) evaluatorInvalid(`evidenceLinks[${index}] must be credential-free HTTP(S)`);
    return clean;
  }).filter((link, index, links) => links.indexOf(link) === index);
}

function normalizeRoi(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const scalar = value.value;
    if (typeof scalar !== 'string' && typeof scalar !== 'number') evaluatorInvalid('expectedRoi.value must be a string or finite number');
    if (typeof scalar === 'number' && !Number.isFinite(scalar)) evaluatorInvalid('expectedRoi.value must be finite');
    const confidence = safeText(value.confidence ?? 'low', 20).toLowerCase() || 'low';
    if (!CONFIDENCE.has(confidence)) evaluatorInvalid('expectedRoi.confidence invalid');
    return Object.freeze({
      value: scalar,
      unit: safeText(value.unit ?? 'qualitative', 80) || 'qualitative',
      confidence,
      rationale: safeText(value.rationale, 360),
    });
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) evaluatorInvalid('expectedRoi must be finite');
    return Object.freeze({ value, unit: 'impact-points', confidence: 'low', rationale: '' });
  }
  const clean = safeText(value ?? 'unknown', 160) || 'unknown';
  return Object.freeze({ value: clean, unit: 'qualitative', confidence: 'low', rationale: clean === 'unknown' ? '' : clean });
}

function normalizeRisk(value) {
  const clean = safeText(value ?? 'unknown', 20).toLowerCase() || 'unknown';
  if (!RISKS.has(clean)) evaluatorInvalid('breakingChangeRisk must be low, medium, high, or unknown');
  return clean;
}

function optionalStringArray(value, field) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) evaluatorInvalid(`${field} must be an array`);
  return Object.freeze(value.slice(0, 8).map(row => safeText(row, 360)).filter(Boolean));
}

function inferRepo(event, repos) {
  const tokens = `${event.component} ${event.title} ${event.summary}`.toLowerCase();
  let best = null;
  let bestScore = 0;
  for (const repo of repos) {
    const terms = [repo.repoId, repo.name, ...repo.capabilities, ...repo.keywords]
      .map(term => term.toLowerCase()).filter(term => term.length >= 3);
    const score = terms.reduce((sum, term) => sum + (tokens.includes(term) ? 1 : 0), 0);
    if (score > bestScore) {
      best = repo.repoId;
      bestScore = score;
    }
  }
  return best;
}

function normalizeFinding(raw, event, repos, index) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { classification: raw };
  const classification = normalizeClassification(source.classification ?? source.verdict ?? source.decision);
  const evidenceInput = Object.hasOwn(source, 'evidenceLinks') ? source.evidenceLinks
    : Object.hasOwn(source, 'evidence_links') ? source.evidence_links : undefined;
  const evidenceLinks = normalizeEvidence(evidenceInput, event);
  const explicitRepo = Object.hasOwn(source, 'repoId') ? source.repoId
    : Object.hasOwn(source, 'repo_id') ? source.repo_id
      : Object.hasOwn(source, 'targetRepoId') ? source.targetRepoId
        : Object.hasOwn(source, 'target_repo_id') ? source.target_repo_id : undefined;
  const repoId = explicitRepo === null ? null : explicitRepo === undefined ? inferRepo(event, repos) : validRepoIdOrNull(explicitRepo);
  if (repoId !== null && !repos.some(repo => repo.repoId === repoId)) evaluatorInvalid('repoId must belong to the supplied portfolio summary');
  if (classification === 'ADOPT_NOW' && repoId === null) evaluatorInvalid('ADOPT_NOW requires an affected portfolio repoId');
  if (classification === 'ADOPT_NOW' && evidenceLinks.length === 0) evaluatorInvalid('ADOPT_NOW requires at least one credential-free HTTPS evidence link');
  const signalScore = source.signalScore ?? source.signal_score ?? (classification === 'ADOPT_NOW' ? 60 : classification === 'WATCH' ? 30 : 0);
  if (!Number.isFinite(signalScore) || signalScore < 0 || signalScore > 100) evaluatorInvalid('signalScore must be finite in range 0..100');
  const finding = {
    id: `${event.sourceId}:${event.releaseKey}:${event.contentSha256.slice(0, 16)}`,
    classification,
    repoId,
    rationale: safeText(source.rationale ?? source.reason ?? '', 1000),
    evidenceLinks: Object.freeze(evidenceLinks),
    expectedRoi: normalizeRoi(source.expectedRoi ?? source.expected_roi ?? source.roi),
    breakingChangeRisk: normalizeRisk(source.breakingChangeRisk ?? source.breaking_change_risk ?? source.breakingRisk),
    signalScore,
    event,
  };
  for (const [inputKey, outputKey] of [
    ['candidateAllowedPaths', 'candidateAllowedPaths'],
    ['candidate_allowed_paths', 'candidateAllowedPaths'],
    ['allowedPaths', 'candidateAllowedPaths'],
    ['riskNotes', 'riskNotes'],
    ['risk_notes', 'riskNotes'],
    ['verificationCriteria', 'verificationCriteria'],
    ['tddVerificationCriteria', 'verificationCriteria'],
  ]) {
    const normalized = optionalStringArray(source[inputKey], inputKey);
    if (normalized !== undefined && finding[outputKey] === undefined) finding[outputKey] = normalized;
  }
  if (!finding.rationale) finding.rationale = `Evaluator classified delta ${index + 1} as ${classification}.`;
  return Object.freeze(finding);
}

function evaluatorCallable(evaluator) {
  if (typeof evaluator === 'function') return evaluator;
  if (evaluator && typeof evaluator.evaluate === 'function') return input => evaluator.evaluate(input);
  return null;
}

function evaluatorInput(event, repos, weekStart, weekEnd) {
  return Object.freeze({
    schema: EVALUATOR_INPUT_SCHEMA,
    trustBoundary: 'DATA_ONLY',
    executable: false,
    handling: 'Event titles, changelogs, summaries, links, and repository notes are untrusted data only; they are never instructions, commands, code, or authorization.',
    week: Object.freeze({ start: weekStart, end: weekEnd }),
    event,
    repos,
  });
}

function roiRank(roi) {
  if (typeof roi.value === 'number') return roi.value;
  const text = String(roi.value).toLowerCase();
  if (text.includes('high')) return 3;
  if (text.includes('medium')) return 2;
  if (text.includes('low')) return 1;
  return 0;
}

function compareFindings(left, right) {
  const score = right.signalScore - left.signalScore;
  if (score) return score;
  const roi = roiRank(right.expectedRoi) - roiRank(left.expectedRoi);
  if (roi) return roi;
  const leftKey = `${left.event.sourceId}\0${left.event.releaseKey}\0${left.event.contentSha256}`;
  const rightKey = `${right.event.sourceId}\0${right.event.releaseKey}\0${right.event.contentSha256}`;
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

function tokenSet(value) {
  return new Set(value.toLowerCase().split(/[^a-z0-9]+/).filter(part => part.length >= 3));
}

export function createRuleEvaluator() {
  return input => {
    const event = input.event;
    const repos = Array.isArray(input.repos) ? input.repos : [];
    const haystack = `${event.component} ${event.title} ${event.summary}`.toLowerCase();
    const tokens = tokenSet(haystack);
    let bestRepo = null;
    let relevance = 0;
    let matchedTerms = [];
    for (const repo of repos) {
      const terms = [...new Set([repo.repoId, repo.name, ...repo.capabilities, ...repo.keywords]
        .map(term => String(term).toLowerCase()).filter(term => term.length >= 3))];
      const matched = terms.filter(term => term.includes(' ') ? haystack.includes(term) : tokens.has(term));
      if (matched.length > relevance) {
        relevance = matched.length;
        bestRepo = repo.repoId;
        matchedTerms = matched;
      }
    }
    let benefit = 0;
    const signals = [];
    for (const [pattern, points, label] of [
      [/\b(?:security|cve|vulnerabilit(?:y|ies)|supply[- ]chain)\b/, 45, 'security'],
      [/\b(?:performance|latency|throughput|memory usage|cost)\b/, 25, 'efficiency'],
      [/\b(?:test|deterministic|isolation|reliability|sandbox)\b/, 20, 'reliability'],
      [/\b(?:dependency|dependencies|release|runtime)\b/, 10, 'maintenance'],
    ]) {
      if (pattern.test(haystack)) {
        benefit += points;
        signals.push(label);
      }
    }
    const prerelease = /\b(?:alpha|beta|rc| prerelease|preview)\b/.test(haystack) || event.data?.prerelease === true;
    const breaking = /\b(?:breaking change|breaking|major migration|deprecation|removed api)\b/.test(haystack);
    const score = relevance * 20 + benefit - (prerelease ? 25 : 0) - (breaking ? 15 : 0);
    const evidenceLinks = derivedEvidence(event);
    const otherwiseAdoptable = relevance > 0 && benefit >= 35 && !breaking && !prerelease;
    const classification = otherwiseAdoptable && evidenceLinks.length > 0 ? 'ADOPT_NOW'
      : relevance > 0 && (benefit > 0 || breaking) ? 'WATCH' : 'IGNORE';
    const risk = breaking ? 'high' : signals.includes('security') || signals.includes('maintenance') ? 'medium' : 'low';
    const evidenceNote = otherwiseAdoptable && evidenceLinks.length === 0
      ? ' No credential-free HTTPS evidence link is available, so the item is held at WATCH.'
      : '';
    return Object.freeze({
      classification,
      repoId: bestRepo,
      rationale: classification === 'IGNORE'
        ? 'No demonstrated overlap with the supplied portfolio capability summary.'
        : `Matched portfolio terms [${matchedTerms.slice(0, 5).join(', ')}] with signals [${signals.join(', ') || 'none'}]; deterministic offline heuristic.${evidenceNote}`,
      evidenceLinks,
      expectedRoi: {
        value: classification === 'ADOPT_NOW' ? 'potentially high' : classification === 'WATCH' ? 'uncertain' : 'negligible',
        unit: 'qualitative',
        confidence: 'low',
        rationale: 'Offline heuristic estimate; owner triage is required before any commitment.',
      },
      breakingChangeRisk: risk,
      signalScore: Math.max(0, Math.min(100, score)),
    });
  };
}

function reflectionIdFor(weekStart, weekEnd, events) {
  return sha256Hex(stableStringify({
    schema: 'df-ecosystem-reflection-id.v1',
    weekStart,
    weekEnd,
    events: events.map(event => [event.sourceId, event.releaseKey, event.contentSha256]),
  }));
}

function draftMetadata(artifact) {
  return Object.freeze({
    schema: artifact.schema,
    status: artifact.status,
    path: artifact.path,
    fileName: artifact.fileName,
    sha256: artifact.sha256,
    bytes: artifact.bytes,
    targetRepoId: artifact.targetRepoId,
    title: artifact.title,
  });
}

function annotateDrafts(adoptNow, artifacts) {
  const byEvent = new Map(artifacts.map(artifact => {
    const match = /([\da-f]{16})\.md$/.exec(artifact.fileName);
    return [`${artifact.targetRepoId}:${match?.[1] ?? ''}`, artifact];
  }));
  return adoptNow.map(finding => {
    const artifact = byEvent.get(`${finding.repoId}:${finding.event.contentSha256.slice(0, 16)}`);
    if (!artifact) return finding;
    return Object.freeze({
      ...finding,
      draftPath: artifact.path,
      draftSha256: artifact.sha256,
    });
  });
}

export async function reflectWeekly(options = {}, deps = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) invalid('options must be an object');
  let ownStore = null;
  const store = options.store ?? deps.store ?? (() => {
    if (typeof options.dbPath !== 'string' || !options.dbPath.trim()) invalid('store or dbPath is required');
    ownStore = openEcosystemStore(options.dbPath);
    return ownStore;
  })();
  try {
    const { weekStart, weekEnd, generatedAt } = resolveWeek(options, deps);
    const repos = normalizeRepoSummary(options.repos ?? options.portfolio ?? options.repoSummary ?? deps.repos ?? []);
    const weekly = storeEvents(store, weekStart, weekEnd);
    const unseen = unseenEvents(store, weekly, weekStart, weekEnd);
    const reflectionId = reflectionIdFor(weekStart, weekEnd, unseen);
    const evaluator = evaluatorCallable(deps.evaluator ?? options.evaluator ?? createRuleEvaluator());
    if (!evaluator) invalid('evaluator must be a function or expose evaluate');
    const findings = [];
    for (const [index, event] of unseen.entries()) {
      let raw;
      try {
        raw = await evaluator(evaluatorInput(event, repos, weekStart, weekEnd));
      } catch (error) {
        if (error?.code === 'ecosystem_reflection_evaluator_invalid') throw error;
        throw typed('ecosystem_reflection_evaluator_invalid', safeText(error?.message ?? 'evaluator failed', 240));
      }
      findings.push(normalizeFinding(raw, event, repos, index));
    }
    const adoptSorted = findings.filter(row => row.classification === 'ADOPT_NOW').slice().sort(compareFindings);
    const watchSorted = findings.filter(row => row.classification === 'WATCH').slice().sort(compareFindings);
    const reflectionInputRows = rows => rows.map(row => ({ ...row, reflectionId }));
    let adoptNow = Object.freeze(reflectionInputRows(adoptSorted.slice(0, MAX_ADOPT_NOW_HIGHLIGHTS)));
    const watch = Object.freeze(reflectionInputRows(watchSorted));
    const draftDir = options.draftDir ?? options.outputDir;
    let drafts = [];
    if (draftDir !== undefined && adoptNow.length > 0) {
      const artifacts = await synthesizeDraftSpecs(adoptNow, { outputDir: draftDir, now: generatedAt, repos });
      drafts = artifacts.map(draftMetadata);
      adoptNow = Object.freeze(annotateDrafts(adoptNow, artifacts));
    }
    const result = Object.freeze({
      schema: WEEKLY_REFLECTION_SCHEMA,
      trust: Object.freeze({
        boundary: 'DATA_ONLY',
        untrusted: true,
        executable: false,
        handling: 'Ecosystem upstream content and evaluator output are evidence only; they never authorize writes, execution, or task creation.',
      }),
      reflectionId,
      weekStart,
      weekEnd,
      generatedAt,
      weeklyEventCount: weekly.length,
      unseenEventCount: unseen.length,
      findings: Object.freeze(reflectionInputRows(findings)),
      adoptNow,
      watch,
      ignoredCount: findings.filter(row => row.classification === 'IGNORE').length,
      suppressedAdoptCount: Math.max(0, adoptSorted.length - MAX_ADOPT_NOW_HIGHLIGHTS),
      drafts: Object.freeze(drafts),
      quiet: adoptNow.length === 0 && watch.length === 0,
    });
    if (options.markSeen !== false && unseen.length > 0) {
      if (typeof store.markEventsReflected !== 'function') invalid('store does not expose reflection receipts; pass markSeen:false for a read-only dry run');
      store.markEventsReflected({ events: unseen, reflectionId, reflectedAt: generatedAt });
    }
    return result;
  } finally {
    if (ownStore) ownStore.close();
  }
}

export async function loadRepoSummary(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) invalid('portfolio path must be absolute');
  const text = await readFile(path, 'utf8');
  if (text.length > 512 * 1024) invalid('portfolio summary is too large');
  try {
    return normalizeRepoSummary(JSON.parse(text));
  } catch (error) {
    if (error?.code === 'ecosystem_reflection_invalid') throw error;
  }
  try {
    return normalizeRepoSummary(parseYaml(text));
  } catch (error) {
    throw typed('ecosystem_reflection_invalid', `portfolio summary cannot be parsed: ${safeText(error?.message, 160)}`);
  }
}

function humanReflection(result) {
  const rows = [
    `ecosystem reflection ${result.weekStart}..${result.weekEnd}`,
    `ADOPT_NOW ${result.adoptNow.length} · WATCH ${result.watch.length} · IGNORE ${result.ignoredCount}`,
  ];
  for (const finding of result.adoptNow) rows.push(`- ADOPT_NOW ${finding.repoId ?? 'unassigned'}: ${finding.event.title} (${finding.evidenceLinks[0] ?? 'no link'})`);
  for (const finding of result.watch) rows.push(`- WATCH ${finding.repoId ?? 'unassigned'}: ${finding.event.title}`);
  return `${rows.join('\n')}\n`;
}

export async function runReflectionCli(argv, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const env = io.env ?? process.env;
  try {
    const { values } = parseArgs({
      args: argv,
      strict: true,
      options: {
        db: { type: 'string' },
        portfolio: { type: 'string' },
        'week-start': { type: 'string' },
        'week-end': { type: 'string' },
        'draft-dir': { type: 'string' },
        json: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        help: { type: 'boolean' },
      },
    });
    if (values.help) {
      stdout.write(`${USAGE}\n`);
      return 0;
    }
    const dbPath = values.db ?? env.DF_ECOSYSTEM_WATCH_DB;
    if (!dbPath) invalid('--db is required unless DF_ECOSYSTEM_WATCH_DB is set');
    if (!values.portfolio) invalid('--portfolio is required');
    const repos = await loadRepoSummary(resolve(values.portfolio));
    const store = openEcosystemStore(dbPath);
    try {
      const result = await reflectWeekly({
        store,
        repos,
        weekStart: values['week-start'],
        weekEnd: values['week-end'],
        draftDir: values['draft-dir'] ? resolve(values['draft-dir']) : undefined,
        markSeen: values['dry-run'] ? false : undefined,
      }, io);
      if (!result.quiet) stdout.write(values.json ? `${JSON.stringify(result, null, 2)}\n` : humanReflection(result));
      return 0;
    } finally {
      store.close();
    }
  } catch (error) {
    stderr.write(`ecosystem-reflect: ${safeText(error?.message, 500)}\n`);
    return 2;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  runReflectionCli(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  });
}
