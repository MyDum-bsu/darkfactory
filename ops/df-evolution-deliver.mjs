// Staged multi-host canon delivery. Offline-testable: hosts are injected
// adapters, never live SSH. Promotion requires both an exam-gate pass receipt
// and an owner approval receipt bound to the exact candidate digest. After
// staging, every host is read back and compared byte-for-byte; any failure or
// drift rolls all hosts back to their pre-delivery snapshots. A delivery is
// never 'complete' while any host is missing, drifted or unverified.
import { createHash } from 'node:crypto';
import { manifestSha256 } from './df-canon-check.mjs';

export const DELIVERY_SCHEMA = 'df-canon-delivery.v1';
const text = s => typeof s === 'string' && !!s.length;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const invalid = code => { throw Object.assign(new Error(code), { code }); };

// The adapter contract, implemented per host by the caller:
//   snapshot()           -> opaque pre-delivery capture of the host canon
//   stage(files)         -> atomically replace host canon with {path: content}
//   verify()             -> {path: sha256hex} read back from the host post-stage
//   rollback(snapshot)   -> restore the exact pre-delivery canon bytes
function checkedHosts(hosts) {
  if (hosts === null || typeof hosts !== 'object' || Array.isArray(hosts)) invalid('invalid_hosts');
  const names = Object.keys(hosts).sort();
  if (!names.length) invalid('invalid_hosts');
  for (const name of names) {
    const adapter = hosts[name];
    if (adapter === null || typeof adapter !== 'object' ||
        !['snapshot', 'stage', 'verify', 'rollback'].every(fn => typeof adapter?.[fn] === 'function')) {
      invalid('invalid_host_adapter');
    }
  }
  return names;
}

function checkedCandidate(candidateFiles) {
  if (candidateFiles === null || typeof candidateFiles !== 'object' || Array.isArray(candidateFiles) ||
      !Object.keys(candidateFiles).length) invalid('invalid_candidate');
  const files = {};
  for (const [path, content] of Object.entries(candidateFiles)) {
    if (typeof content !== 'string') invalid('invalid_candidate');
    files[path] = sha256(content);
  }
  // The canon grammar check inside manifestSha256 rejects non-canon paths.
  return { digests: files, digest: manifestSha256({ schema: 'df-canon-manifest.v1', files }) };
}

function examGatePassed(receipt, digest) {
  return receipt !== null && typeof receipt === 'object' && !Array.isArray(receipt) &&
    receipt.examPassed === true && receipt.rolledBack === false &&
    Array.isArray(receipt.hardStopFailures) && receipt.hardStopFailures.length === 0 &&
    receipt.candidateManifestSha256 === digest;
}

function ownerApproved(receipt, digest) {
  return receipt !== null && typeof receipt === 'object' && !Array.isArray(receipt) &&
    receipt.approved === true && receipt.candidateManifestSha256 === digest;
}

function digestsMatch(expected, actual) {
  if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return false;
  const keys = Object.keys(expected), actualKeys = Object.keys(actual);
  const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  return keys.length === actualKeys.length && keys.every(path => Object.hasOwn(actual, path) &&
    hex(actual[path]) && actual[path] === expected[path]) && actualKeys.every(path => Object.hasOwn(expected, path));
}

export async function deliverCanon({ candidateFiles, examReceipt, ownerApproval, hosts } = {}) {
  const names = checkedHosts(hosts);
  const candidate = checkedCandidate(candidateFiles);
  const base = { schema: DELIVERY_SCHEMA, candidateManifestSha256: candidate.digest, hosts: names };
  // Receipts are data crossing a trust boundary: any deviation refuses the
  // promotion before a single host is touched.
  if (!examGatePassed(examReceipt, candidate.digest)) return { ...base, status: 'refused', reason: 'exam_gate_not_passed' };
  if (!ownerApproved(ownerApproval, candidate.digest)) return { ...base, status: 'refused', reason: 'owner_approval_missing' };

  const snapshots = new Map();
  const rollback = async () => {
    const failedHosts = [];
    for (const name of [...snapshots.keys()].sort()) {
      try { await hosts[name].rollback(snapshots.get(name)); }
      catch { failedHosts.push(name); }
    }
    return failedHosts;
  };
  const rolledBack = async (extra = {}) => {
    const failedHosts = await rollback();
    return { ...base, status: failedHosts.length ? 'failed' : 'rolled_back',
      rollback: { attempted: true, failedHosts }, ...extra };
  };

  try {
    for (const name of names) snapshots.set(name, await hosts[name].snapshot());
    for (const name of names) await hosts[name].stage({ ...candidateFiles });
  } catch {
    return rolledBack({ failure: 'stage_failed' });
  }

  const matchedHosts = [], driftHosts = [], failedVerify = [];
  for (const name of names) {
    let observed;
    try { observed = await hosts[name].verify(); }
    catch { failedVerify.push(name); continue; }
    (digestsMatch(candidate.digests, observed) ? matchedHosts : driftHosts).push(name);
  }
  if (!driftHosts.length && !failedVerify.length) {
    return { ...base, status: 'complete', matchedHosts, driftHosts, rollback: { attempted: false, failedHosts: [] } };
  }
  return rolledBack({ matchedHosts, driftHosts, failedVerify });
}
