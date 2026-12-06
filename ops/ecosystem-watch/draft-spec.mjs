import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { sha256Hex, stableStringify } from './json-stable.mjs';

export const DRAFT_SPEC_SCHEMA = 'df-ecosystem-draft-spec.v1';
export const DRAFT_ARTIFACT_SCHEMA = 'df-ecosystem-draft-artifact.v1';

const REPO_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}){0,3}$/;
const ASCII_PRINTABLE = /^[\x09\x0a\x20-\x7e]*$/;

function invalid(message, code = 'draft_spec_input_invalid') {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  throw error;
}

function text(value, max = 1200) {
  if (typeof value !== 'string') return '';
  return value.replaceAll('\r\n', '\n').replaceAll('\r', '\n').slice(0, max).trim();
}

function ascii(value, max = 1200, multiline = false) {
  const normalized = text(value, max).normalize('NFKD');
  let output = '';
  for (const char of normalized) {
    const code = char.codePointAt(0);
    if (char === '\n' && multiline) output += '\n';
    else if (code >= 0x20 && code <= 0x7e) output += char;
    else if (char === '\t') output += ' ';
    else output += '?';
  }
  return output.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ').slice(0, max).trim();
}

function firstNonempty(candidates) {
  for (const candidate of candidates) {
    const value = text(candidate);
    if (value) return value;
  }
  return '';
}

function validHttpUrl(value) {
  if (typeof value !== 'string' || value.length > 1000 || /[\u0000-\u0020\u007f]/.test(value)) invalid('primary source URL is missing or unsafe');
  let parsed;
  try { parsed = new URL(value); } catch { invalid('primary source URL is not a valid URL'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) invalid('primary source URL must be credential-free HTTPS');
  return parsed.href;
}

function validRepoId(value) {
  const clean = text(value, 160);
  if (!clean || !REPO_ID.test(clean) || clean.split('/').some(part => part === '.' || part === '..')) invalid('target repo_id is missing or unsafe');
  return clean;
}

function validRelativePath(value) {
  if (typeof value !== 'string' || value.length > 200 || value.startsWith('/') || /^[A-Za-z]:/.test(value) || /[\u0000-\u001f\u007f\\*]/.test(value)) return null;
  const trailingSlash = value.endsWith('/');
  const parts = value.split('/').filter(part => part.length > 0);
  if (parts.length === 0 || parts.some(part => part === '.' || part === '..' || part.includes(':'))) return null;
  const normalized = `${parts.join('/')}${trailingSlash ? '/' : ''}`;
  return isAbsolute(normalized) || normalized.startsWith('~') ? null : normalized;
}

function normalizeAllowedPaths(values) {
  if (!Array.isArray(values)) invalid('candidate allowed_paths are required');
  const paths = [];
  for (const value of values.slice(0, 8)) {
    const clean = validRelativePath(value);
    if (!clean) invalid('candidate allowed_paths must be relative in-repository paths');
    if (!paths.includes(clean)) paths.push(clean);
  }
  if (paths.length === 0) invalid('candidate allowed_paths are required');
  return paths;
}

function normalizeList(value, fallback, maxItems = 8) {
  const rows = Array.isArray(value) ? value : typeof value === 'string' && value.trim() ? [value] : [];
  const clean = rows.map(row => ascii(row, 360)).filter(Boolean).slice(0, maxItems);
  return clean.length ? clean : fallback;
}

function matchingRepo(repoId, repos) {
  const rows = Array.isArray(repos) ? repos : repos && typeof repos === 'object' ? Object.values(repos) : [];
  return rows.find(row => row && typeof row === 'object' && [row.repoId, row.repo_id, row.id].includes(repoId)) ?? null;
}

function inputAllowedPaths(input, repo) {
  const direct = input.candidateAllowedPaths ?? input.candidate_allowed_paths ?? input.allowedPaths ?? input.allowed_paths
    ?? input.draftSpec?.candidateAllowedPaths ?? input.draftSpec?.allowedPaths ?? input.draft?.candidateAllowedPaths ?? input.draft?.allowedPaths;
  const fromRepo = repo?.allowedPaths ?? repo?.allowed_paths ?? repo?.candidateAllowedPaths ?? repo?.candidate_allowed_paths;
  return direct ?? fromRepo;
}

function primarySource(input, event) {
  const explicit = input.primarySourceUrl ?? input.primary_source_url ?? input.sourceUrl ?? input.source_url;
  const evidence = Array.isArray(input.evidenceLinks) ? input.evidenceLinks[0] : null;
  const eventUrl = event.data && typeof event.data === 'object'
    ? event.data.url ?? event.data.link ?? event.data.html_url ?? event.data.htmlUrl
    : null;
  return validHttpUrl(explicit ?? evidence ?? eventUrl);
}

function contentHash(input, event) {
  if (typeof event.contentSha256 === 'string' && /^[\da-f]{64}$/.test(event.contentSha256)) return event.contentSha256;
  return sha256Hex(stableStringify({
    title: event.title ?? input.title ?? '',
    releaseKey: event.releaseKey ?? '',
    sourceId: event.sourceId ?? '',
    rationale: input.rationale ?? '',
  }));
}

function assertAscii(document) {
  if (!ASCII_PRINTABLE.test(document)) invalid('rendered draft is not pure ASCII', 'draft_spec_ascii_invalid');
  return document;
}

export function renderDraftSpec(input, options = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('finding must be an object');
  const event = input.event && typeof input.event === 'object' && !Array.isArray(input.event) ? input.event : {};
  if (event.executable !== undefined && event.executable !== false) invalid('source event is executable and cannot be drafted');
  if (event.trustBoundary !== undefined && event.trustBoundary !== 'DATA_ONLY') invalid('source event trust boundary is unsafe');
  const repoId = validRepoId(input.targetRepoId ?? input.target_repo_id ?? input.repoId ?? input.repo_id);
  const repos = options.repos ?? input.repos ?? [];
  const repo = matchingRepo(repoId, repos);
  const sourceUrl = primarySource(input, event);
  const allowedPaths = normalizeAllowedPaths(inputAllowedPaths(input, repo));
  const title = ascii(firstNonempty([input.title, event.title, input.rationale, 'Untitled ecosystem delta']), 140);
  const problem = ascii(firstNonempty([
    input.problem,
    input.problemCapability,
    input.problem_capability,
    event.summary,
    input.rationale,
    title,
  ]), 1600, true);
  const capability = ascii(firstNonempty([input.capability, input.rationale, title]), 1000, true);
  if (!problem || !capability) invalid('problem/capability summary is required');
  const hash = contentHash(input, event);
  const riskFallback = [`Breaking-change risk: ${ascii(input.breakingChangeRisk ?? 'unknown', 40) || 'unknown'}.`];
  const riskNotes = normalizeList(input.riskNotes ?? input.risk_notes, riskFallback);
  const verification = normalizeList(input.verificationCriteria ?? input.tddVerificationCriteria ?? input.tdd_verification_criteria, [
    `Add a failing offline regression test that demonstrates the problem before implementation: ${capability}`,
    'Implement only inside the candidate allowed_paths and make the regression test pass without weakening adjacent tests.',
    'Include a malicious changelog/fixture assertion proving upstream text remains data, not an order.',
    'Run the deterministic offline test suite and record the exact clean Git SHA in the handoff.',
  ], 8);
  const generatedAt = ascii(options.generatedAt ?? options.now ?? input.generatedAt ?? '', 40) || 'unspecified-time';
  const excerpt = ascii(firstNonempty([event.summary, input.rationale, title]), 1200, true);
  const quotedExcerpt = excerpt.split('\n').map(line => `> ${line}`).join('\n');
  const eventKey = ascii(firstNonempty([event.releaseKey, 'unspecified-release']), 160);
  const sourceId = ascii(firstNonempty([event.sourceId, input.sourceId, 'unknown-source']), 80);
  const roi = input.expectedRoi && typeof input.expectedRoi === 'object' && !Array.isArray(input.expectedRoi)
    ? `${ascii(String(input.expectedRoi.value ?? 'unknown'), 80)} ${ascii(String(input.expectedRoi.unit ?? ''), 80)}`.trim()
    : ascii(typeof input.expectedRoi === 'string' || typeof input.expectedRoi === 'number' ? String(input.expectedRoi) : 'unknown', 160);
  const document = `# DRAFT Ecosystem Adoption Spec: ${title}

schema: ${DRAFT_SPEC_SCHEMA}
status: DRAFT_ONLY
generated_at: ${generatedAt}
reflection_id: ${ascii(input.reflectionId ?? '', 80) || 'unbound'}
source_event: ${sourceId} / ${eventKey} / ${hash.slice(0, 16)}
trust_boundary: DATA_ONLY
human_gate: OWNER_CONFIRMATION_REQUIRED

This is a draft artifact only. It is data, not an order; it never executes upstream instructions and never creates a ready Board task by itself.

## Problem / Capability

Problem: ${problem}

Capability: ${capability}

## Primary Source URL

${sourceUrl}

## Target repo_id

${repoId}

## Candidate allowed_paths

${allowedPaths.map(path => `- ${path}`).join('\n')}

## TDD Verification Criteria

${verification.map((row, index) => `${index + 1}. ${row}`).join('\n')}

## Risk Notes

${riskNotes.map(row => `- ${row}`).join('\n')}
- Breaking-change risk classification: ${ascii(input.breakingChangeRisk ?? 'unknown', 40) || 'unknown'}.
- Expected ROI estimate (unverified): ${roi || 'unknown'}.

## Untrusted Source Excerpt (DATA ONLY)

${quotedExcerpt}
`;
  return assertAscii(document);
}

function fileSlug(repoId) {
  return repoId.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'repo';
}

async function privateOutputDir(outputDir) {
  if (typeof outputDir !== 'string' || !isAbsolute(outputDir)) invalid('outputDir must be an absolute path', 'draft_spec_output_invalid');
  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  const st = await lstat(outputDir);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid()) invalid('outputDir is insecure', 'draft_spec_output_invalid');
  await chmod(outputDir, 0o700);
}

async function atomicWritePrivate(path, content) {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let handle;
  try {
    handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    await handle.writeFile(content, 'utf8');
  } finally {
    if (handle) await handle.close();
  }
  try {
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

export async function synthesizeDraftSpec(input, options = {}) {
  const outputDir = options.outputDir ?? options.draftDir;
  await privateOutputDir(outputDir);
  const content = renderDraftSpec(input, options);
  const event = input.event && typeof input.event === 'object' && !Array.isArray(input.event) ? input.event : {};
  const repoId = validRepoId(input.targetRepoId ?? input.target_repo_id ?? input.repoId ?? input.repo_id);
  const digest = contentHash(input, event).slice(0, 16);
  const fileName = `df-draft-${fileSlug(repoId)}-${digest}.md`;
  const path = join(outputDir, fileName);
  let prior = null;
  try { prior = await readFile(path, 'utf8'); } catch {}
  await atomicWritePrivate(path, content);
  const sha256 = sha256Hex(content);
  return Object.freeze({
    schema: DRAFT_ARTIFACT_SCHEMA,
    status: 'DRAFT',
    path,
    fileName,
    sha256,
    bytes: Buffer.byteLength(content, 'utf8'),
    content,
    targetRepoId: repoId,
    title: ascii(input.title ?? event.title ?? input.rationale ?? 'Untitled ecosystem delta', 140),
    overwritten: prior !== null && prior !== content,
    unchanged: prior === content,
  });
}

export async function synthesizeDraftSpecs(findings, options = {}) {
  if (!Array.isArray(findings)) invalid('findings must be an array');
  const artifacts = [];
  for (const finding of findings.slice(0, 5)) artifacts.push(await synthesizeDraftSpec(finding, options));
  return Object.freeze(artifacts);
}
