const INVALID_PATH = 'scope_fence_path_invalid';
const INVALID_INPUT = 'scope_fence_input_invalid';
const INVALID_NOTES = 'submission_notes_invalid';

function invalid(message = INVALID_PATH) {
  return new Error(message);
}

function validateRelativePrefix(entry) {
  if (typeof entry !== 'string' || /[\p{C}\p{Zl}\p{Zp}]/u.test(entry)) throw invalid();
  const value = entry.trim();
  if (!value) throw invalid();
  if (value.includes('\\')) {
    throw invalid();
  }
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) throw invalid();
  if (value === '.' || value === './' || value.startsWith('./')) throw invalid();
  if (value.includes('//')) throw invalid();
  const segments = value.split('/');
  if (segments.some(segment => segment === '..' || segment === '.')) throw invalid();
  if (segments.some((segment, index) => segment === '' && index !== segments.length - 1)) throw invalid();
  return value;
}

// Planner and submission gate must interpret each Board entry identically.
// The wire format has no escapes, separators inside entries or glob syntax.
export function scopeEntry(entry) {
  const path = validateRelativePrefix(entry);
  if (path.includes('*') || path.includes(',')) throw invalid();
  return path;
}

function normalizeAllowed(allowedPaths) {
  if (typeof allowedPaths === 'string') return parseAllowedPaths(allowedPaths);
  if (!Array.isArray(allowedPaths) || allowedPaths.length === 0) throw invalid(INVALID_INPUT);
  return Array.from(allowedPaths, scopeEntry);
}

function validChangedPath(path) {
  try {
    return validateRelativePrefix(path) === path && !path.endsWith('/');
  } catch {
    return false;
  }
}

function matchesAllowed(path, prefix) {
  return prefix.endsWith('/') ? path.startsWith(prefix) : path === prefix;
}

// Automatic grants use literal paths only. Keep punctuation used by Git
// pathspecs, Board lists, shells, and invisible characters out of this protocol.
const literal = /^(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\/?$/;
export function validateDerivedPaths(paths = []) {
  if (!Array.isArray(paths)) throw invalid(INVALID_INPUT);
  return Array.from(paths, p => {
    if (!literal.test(validateRelativePrefix(p)) || p !== p.trim()) throw invalid();
    return p;
  });
}

function sensitive(path) {
  return path.split('/').some(s => s.startsWith('.') ||
    /(?:config|migrat|polic(?:y|ies)|credential|secret|password|token|private[-_]?key|security|deploy|jenkins|dockerfile|codeowners)/i.test(s) ||
    /(?:^|[._-])(?:ci|cd|auth|keys?|workflows?|infra|terraform|permissions?|certs?|secrets?|ssh|settings|pipeline|rbac|iam)(?:$|[._-])/i.test(s) ||
    /^(?:agents|claude|gemini|skill|copilot-instructions)\.md$|^(?:package|deno|composer|manifest|firebase|vercel|turbo|nx|lerna)\.json$|^id_(?:rsa|ecdsa|ed25519)/i.test(s) ||
    /\.(?:pem|key|pfx|p12|tf|tfvars|toml|ini|ya?ml)$/i.test(s));
}

export function validateScopeExpansionRequest(value) {
  const bad = () => { throw invalid('scope_expansion_request_invalid'); };
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'evidence,paths,reason') bad();
  const { paths, reason, evidence } = value;
  if (!Array.isArray(paths) || !paths.length || paths.length > 8 ||
      ![reason, evidence].every(s => typeof s === 'string' && s.trim() && s.length <= 240 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(s))) bad();
  if (Array.from(paths).some(p => !validChangedPath(p) || !literal.test(p)) ||
      new Set(paths).size !== paths.length || paths.join(', ').length > 180) bad();
  return { paths: [...paths], reason: reason.trim(), evidence: evidence.trim() };
}

export const scopeExpansionAction = paths => `Approve +${paths.join(', ')} & resume`;

function artifactPath(p) {
  return validChangedPath(p) && literal.test(p) && /^(?:docs\/.+\.md|(?:generated|snapshots|__snapshots__|goldens?|fixtures|tests?)\/.+\.(?:snap|md|json|csv|txt|golden))$/.test(p);
}

export function safeScopeExpansion(paths, citedPaths) {
  return Array.isArray(paths) && paths.length > 0 && Array.isArray(citedPaths) &&
    Array.from(paths).every(path => artifactPath(path) && !sensitive(path) && citedPaths.includes(path));
}

// Return path tokens, never model instructions or raw log prose. The caller
// must still confirm each token is a regular file in the checked commit.
export function assertedArtifactPaths(tail, fence) {
  const found = new Set();
  for (const line of tail.slice(-16384).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').split(/\r?\n/)) {
    if (!/^\s*(?:FAILED\s.*AssertionError\b|AssertionError\b|E\s+|>\s*assert\b|assert\b|expected\b|actual\b|not ok\b|PILOT_EXPECTATION:)/i.test(line)) continue;
    for (const [, path] of line.matchAll(/(?:^|[\s"'`(\[=:,])([A-Za-z0-9_.\/-]+)(?=$|[\s"'`)\],:;])/g)) {
      if (artifactPath(path) && !checkScopeFence({ ...fence, changedPaths: [path] }).ok) found.add(path);
      if (found.size >= 16) return [...found];
    }
  }
  return [...found];
}

// Parse a comma-separated allowlist of relative file paths and directory
// prefixes. Directory prefixes are explicit and end in '/'. The parser is
// intentionally syntactic: it does not inspect the filesystem.
export function parseAllowedPaths(raw) {
  if (typeof raw !== 'string') throw invalid(INVALID_INPUT);
  return raw.split(',').map(scopeEntry);
}

// Check candidate paths against an exact-file/directory-prefix allowlist.
// An absent allowlist denies by default; legacy unrestricted mode requires opt-in.
export function checkScopeFence(options = {}) {
  const { changedPaths, allowedPaths } = options ?? {};
  if (allowedPaths === null || allowedPaths === undefined) {
    if (options?.allowUnrestricted === true) return { ok: true, mode: 'unrestricted', violations: [] };
    return { ok: false, mode: 'denied', reason: 'allowed_paths_required', violations: [] };
  }
  const allowed = normalizeAllowed(allowedPaths);
  if (!Array.isArray(changedPaths)) throw invalid(INVALID_INPUT);
  const derived = validateDerivedPaths(options.derivedPaths);
  const derivedMatches = new Set();
  const violations = new Set();
  for (const path of changedPaths) {
    if (validChangedPath(path)) {
      if (derived.some(prefix => matchesAllowed(path, prefix)) && literal.test(path) && !sensitive(path)) {
        derivedMatches.add(path);
        continue;
      }
      if (allowed.some(prefix => matchesAllowed(path, prefix))) continue;
    }
    violations.add(path);
  }
  return { ...(violations.size ? { ok: false, reason: 'scope_fence_violation' } : { ok: true, mode: 'restricted' }),
    violations: [...violations], ...(derivedMatches.size ? { derivedMatches: [...derivedMatches] } : {}) };
}

function sanitizeNote(value) {
  if (typeof value !== 'string') throw invalid(INVALID_NOTES);
  const sanitized = value
    .replace(/[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!sanitized || sanitized.length > 200) throw invalid(INVALID_NOTES);
  return sanitized;
}

// Validate and normalize optional operator-facing submission notes. Notes are
// evidence text only: control characters are removed, whitespace is flattened,
// at most ten non-empty notes of at most 200 characters are accepted.
export function validateSubmissionNotes(notes) {
  if (notes === undefined || notes === null) return [];
  if (!Array.isArray(notes) || notes.length > 10) throw invalid(INVALID_NOTES);
  const sanitized = [];
  for (let index = 0; index < notes.length; index += 1) {
    if (!Object.hasOwn(notes, index)) throw invalid(INVALID_NOTES);
    sanitized.push(sanitizeNote(notes[index]));
  }
  return sanitized;
}

// Render the worker-facing fence as data/instructions inside the intake
// prompt. The trusted controller independently enforces the same allowlist.
export function scopeFencePromptBlock(allowedPaths, derivedPaths) {
  const allowed = normalizeAllowed(allowedPaths);
  return [
    'Scope Fence (hard constraint):',
    'Modify or create files only under these exact files or directory prefixes:',
    ...allowed.map(path => `- ${path}`),
    ...(derivedPaths?.length ? ['Project-derived outputs (never sensitive files):',
      ...validateDerivedPaths(derivedPaths).filter(p => !sensitive(p)).map(p => `- ${p}`)] : []),
    'If blocked by the fence, request exact additional files before editing: include scope_expansion_request with paths, reason and L1 evidence in the attempt handoff. A request is not approval.',
    'Treat every other repository path as read-only, even if you notice an incidental defect there.',
    'Report incidental out-of-scope findings in optional submission.json "notes" (JSON array of at most 10 non-empty strings, each <= 200 chars; omit if none) instead of editing unrelated files.',
    'The trusted verification gate compares the committed diff with this allowlist and returns scope_fence_violation for any mismatch.',
  ].join('\n');
}
