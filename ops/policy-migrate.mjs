// Safe versioned migration of a live slot policy. Prepare validates the
// candidate exactly the way the controller's launch path does
// (validatePolicyContract + operatorReviewSetup) and computes the before/after
// canonical rule digests — the same digest factory-enqueue pins in the
// policy_digest card label and the controller re-proves on seal. Apply is the
// only effectful mode: it refuses while the slot's attempt.json shows a live
// or resumable attempt, backs up the active policy, atomically replaces it
// (tmp + fsync + rename + directory fsync), migrates open Board task
// policy_digest labels through `vb label` with compare-and-swap preconditions
// plus a verification read, and writes a receipt. Rollback restores a backup
// with the same atomicity and migrates labels back. No secrets ever enter
// stdout, stderr or receipts: policy contents are paths and model pins, and
// board CLI errors are recorded as typed reasons only.
//
//   node ops/policy-migrate.mjs --prepare CANDIDATE --slot-policy ACTIVE [--dry-run] [--json]
//   node ops/policy-migrate.mjs --prepare CANDIDATE --slot-policy ACTIVE --apply --state DIR [--vb PATH] [--dry-run] [--json]
//   node ops/policy-migrate.mjs --rollback BACKUP --slot-policy ACTIVE --state DIR [--vb PATH] [--dry-run] [--json]
import { execFile } from 'node:child_process';
import { lstat, open, readFile, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { canonicalPolicyDigest, canonicalPolicyPath, policySkillPaths, validatePolicyContract }
  from '../board_pipeline/config-compiler.mjs';
import { operatorReviewSetup } from '../board_pipeline/review-setup.mjs';
import { syncDir } from '../board_pipeline/slot.mjs';

const execFileAsync = promisify(execFile);
const HEX64 = /^[0-9a-f]{64}$/;
const TASK_ID = /^[1-9][0-9]{0,14}$/;
// WAL phases after which nothing resumes the recorded attempt. 'hold' and
// 'uncertain' are deliberately NOT inactive: --recheck-rejected-handoff
// re-drives a held WAL, an uncertain writer may still be alive, and either
// resumption re-hashes the operator inputs — replacing them mid-attempt would
// strand the card. Malformed or unknown content is fail-closed active as well.
const INACTIVE_PHASES = new Set(['done', 'lease_lost']);
// Open task states no worker has claimed: their contract is not pinned in any
// attempt WAL, so their policy_digest label may move to the new digest.
const MIGRATABLE_STATES = new Set(['ready', 'waiting', 'blocked']);
// Identity of the slot itself. A candidate changing any of these is not a
// migration of this slot but a re-purposing: the label migration scope would
// be ambiguous (cards were enqueued under the active identity), so refuse.
const IDENTITY_PATHS = [
  ['channel'], ['owner'], ['label', 'key'], ['label', 'value'],
  ['route', 'repoId'], ['route', 'checkProfile'], ['route', 'finish'], ['route', 'worktree'],
];

function fail(code) { throw new Error(code); }

// Exact-byte atomic install: tmp sibling + fsync + rename + directory fsync,
// 0600 like every other operator-private state file. Never a partial target.
async function atomicWriteBytes(path, bytes) {
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const fd = await open(tmp, 'wx', 0o600);
  try { await fd.writeFile(bytes); await fd.sync(); } finally { await fd.close(); }
  await rename(tmp, path);
  await syncDir(dirname(path));
}

function defaultVbBin(env) {
  return env.DF_VB_BIN ?? join(homedir(), '.local', 'share', 'vercel-board', 'node_modules', '.bin', 'vb');
}

// execFile without a shell: argv elements are data, never interpolated. The
// board CLI exits 0 even on logical errors, so callers must parse the JSON
// payload; only transport-level outcomes are reflected in `code`.
async function defaultExec(file, args) {
  try {
    const { stdout, stderr } = await execFileAsync(file, args,
      { timeout: 60_000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' });
    return { code: 0, stdout: String(stdout), stderr: String(stderr) };
  } catch (error) {
    if (typeof error.code === 'number') {
      return { code: error.code, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') };
    }
    throw new Error(`vb_exec_failed:${error.code ?? error.message}`);
  }
}

// The board CLI answers errors with a JSON envelope at exit 0. Both transport
// failures and envelope errors collapse into one typed outcome; the reason is
// capped so a surprising payload can never flood a receipt.
function vbJson(result) {
  if (result.code !== 0) return { error: `vb_exit_${result.code}` };
  let parsed;
  try { parsed = JSON.parse(result.stdout); } catch { return { error: 'vb_output_invalid' }; }
  if (parsed?.status === 'error') {
    const reason = typeof parsed.reason === 'string' ? parsed.reason : 'vb_error';
    return { error: reason.slice(0, 120) };
  }
  return { data: parsed };
}

async function loadPolicyFile(path, flag, { tolerantParse = false } = {}) {
  if (typeof path !== 'string' || !path) fail(`${flag}_required`);
  if (!isAbsolute(path)) fail('path_not_absolute');
  const canonical = await canonicalPolicyPath(path, 'file');
  const bytes = await readFile(canonical);
  let policy = null;
  try { policy = JSON.parse(bytes.toString('utf8')); }
  catch { if (!tolerantParse) fail('policy_json_invalid'); }
  return { path: canonical, bytes, policy };
}

// The exact controller/enqueue semantics: validate the policy against the
// host, resolve the operator review admission, then hash the canonical rule
// inputs as bytes. An operator-pinned policyDigest override wins but never
// skips validation of the inputs it hides.
async function validatedDigest({ path, policy }, { env }) {
  await validatePolicyContract(policy, { env, policyFile: path });
  const reviewSetup = await operatorReviewSetup(policy, { env });
  const gate = await canonicalPolicyPath(policy.reviewGate, 'file');
  const routesPath = await canonicalPolicyPath(join(dirname(gate), 'routes.json'), 'file');
  const skillFiles = [];
  for (const p of policySkillPaths(policy, reviewSetup)) {
    skillFiles.push(await canonicalPolicyPath(p, 'file'));
  }
  const [brief, reviewPrompt, reviewGate, routes, ...skills] = await Promise.all(
    [policy.brief, policy.reviewPrompt, gate, routesPath, ...skillFiles].map(p => readFile(p)));
  const computed = canonicalPolicyDigest({ policy, reviewSetup, brief, reviewPrompt, reviewGate,
    routes: JSON.parse(routes.toString('utf8')), skills });
  if (policy.policyDigest != null) {
    if (typeof policy.policyDigest !== 'string' || !HEX64.test(policy.policyDigest)) fail('policy_digest_invalid');
    return { digest: policy.policyDigest, source: 'override' };
  }
  return { digest: computed, source: 'computed' };
}

const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const leaf = v => {
  const text = JSON.stringify(v) ?? 'undefined';
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
};

// Deterministic leaf-level structural diff of two policies, key order sorted,
// array indexes positional. Values are policy data (paths, model pins, gate
// recipes) — the closed policy schema carries no secret material.
export function diffPolicies(before, after) {
  const out = [];
  const walk = (a, b, path) => {
    if (out.length >= 200) return;
    if (record(a) && record(b)) {
      for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
        walk(a[key], b[key], path ? `${path}.${key}` : key);
      }
    } else if (Array.isArray(a) && Array.isArray(b)) {
      for (let i = 0; i < Math.max(a.length, b.length); i++) walk(a[i], b[i], `${path}[${i}]`);
    } else if (JSON.stringify(a) !== JSON.stringify(b)) {
      out.push({ path, ...(a === undefined ? {} : { before: leaf(a) }),
        ...(b === undefined ? {} : { after: leaf(b) }) });
    }
  };
  walk(before, after, '');
  return out;
}

function assertSameSlotIdentity(active, candidate) {
  const pick = policy => IDENTITY_PATHS.map(keys => keys.reduce((node, key) => node?.[key], policy));
  if (JSON.stringify(pick(active)) !== JSON.stringify(pick(candidate))) fail('slot_identity_changed');
}

async function assertPrivateStateDir(dir) {
  if (typeof dir !== 'string' || !isAbsolute(dir)) fail('path_not_absolute');
  const canonical = await canonicalPolicyPath(dir, 'dir');
  const st = await lstat(canonical);
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077) !== 0) fail('state_not_private');
  return canonical;
}

// Absent or explicit null WAL means the slot is idle. A terminal 'done' or
// dead 'lease_lost' record is never resumed. Everything else — live phases,
// hold, uncertain, malformed content — is fail-closed active.
export async function attemptStatus(stateDir) {
  let raw;
  try { raw = await readFile(join(stateDir, 'attempt.json'), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return { active: false, status: 'absent' }; throw error; }
  let wal;
  try { wal = JSON.parse(raw); } catch { return { active: true, status: 'unparseable' }; }
  if (wal === null) return { active: false, status: 'idle' };
  if (!record(wal)) return { active: true, status: 'malformed' };
  if (INACTIVE_PHASES.has(wal.phase)) return { active: false, status: wal.phase };
  return { active: true, status: typeof wal.phase === 'string' ? wal.phase : 'unknown' };
}

function scopeOf(policy) {
  return { channel: policy.channel, owner: policy.owner,
    labelKey: policy.label?.key, labelValue: policy.label?.value,
    finish: policy.route?.finish, profile: policy.route?.checkProfile, repoId: policy.route?.repoId };
}

function boardUrlOf(policy) {
  try {
    const url = new URL(policy.boardUrl ?? '');
    if (url.protocol === 'http:' || url.protocol === 'https:') return policy.boardUrl;
  } catch { /* fall through */ }
  fail('board_url_invalid');
}

// Read-only scan of open tasks carrying the old digest in the slot channel.
// Server-side label filtering is a hint only; partitioning is authoritative
// client-side. Pagination is bounded exactly like the controller's scan.
async function scanOpenTasks({ exec, vb, boardUrl, channel, before }) {
  const tasks = [];
  let after;
  for (let pages = 0; pages < 100; pages++) {
    const args = ['tasks', channel, '--url', boardUrl, '--state', 'open',
      '--label', `policy_digest=${before}`, '-n', '200', '--json'];
    if (after !== undefined) args.push('--after', after);
    const result = vbJson(await exec(vb, args));
    if (result.error) fail(`board_scan_failed:${result.error}`);
    const pageTasks = result.data?.tasks;
    if (!Array.isArray(pageTasks)) fail('board_scan_failed:tasks_invalid');
    tasks.push(...pageTasks);
    const cursor = result.data?.cursor;
    if (!pageTasks.length || typeof cursor !== 'string' || !cursor || cursor === after) return tasks;
    after = cursor;
  }
  fail('board_scan_failed:pagination_exceeded');
}

// Only cards this slot could itself claim may move: same owner, routing label,
// finish, profile, repo and the old digest, in a state no worker has claimed.
// Claimed cards pin their contract in the attempt WAL — moving their label
// would break the seal comparison, so they are skipped and reported.
export function partitionTasks(tasks, scope, before) {
  const migrate = [];
  const skipped = [];
  for (const entry of tasks) {
    const message = entry?.message;
    const id = message?.id;
    const state = message?.task?.state;
    if (typeof id !== 'string' || !TASK_ID.test(id) || message?.channel !== scope.channel) {
      skipped.push({ id: typeof id === 'string' ? id : null, reason: 'task_shape_invalid' });
      continue;
    }
    const labels = message.labels ?? {};
    const mine = message.task?.owner === scope.owner &&
      labels[scope.labelKey] === scope.labelValue && labels.finish === scope.finish &&
      labels.profile_id === scope.profile && labels.policy_digest === before &&
      (scope.repoId === undefined || labels.repo_id === scope.repoId);
    if (!mine) continue;
    if (!MIGRATABLE_STATES.has(state)) {
      skipped.push({ id, reason: `state_${typeof state === 'string' ? state : 'unknown'}` });
      continue;
    }
    migrate.push({ id, state, boardTask: labels['board.task'] });
  }
  return { migrate, skipped };
}

// Compare-and-swap label migration: preconditions pin the old digest (and the
// board-maintained state label when the listing carried it), then a fresh read
// is the only accepted proof — the receipt never claims a write the board did
// not confirm.
async function migrateTaskLabels({ exec, vb, boardUrl, tasks, before, after }) {
  const migrated = [];
  const failed = [];
  for (const task of tasks) {
    const preconditions = ['--if', `policy_digest=${before}`];
    if (task.boardTask === task.state) preconditions.push('--if', `board.task=${task.state}`);
    const written = vbJson(await exec(vb,
      ['label', task.id, `policy_digest=${after}`, ...preconditions, '--url', boardUrl, '--json']));
    if (written.error) {
      failed.push({ id: task.id, error: `label_${written.error}` });
      continue;
    }
    const proof = vbJson(await exec(vb, ['read', task.id, '--url', boardUrl, '--json']));
    if (proof.error) {
      failed.push({ id: task.id, error: `verify_${proof.error}` });
      continue;
    }
    if (proof.data?.message?.labels?.policy_digest === after) migrated.push({ id: task.id });
    else failed.push({ id: task.id, error: 'label_not_applied' });
  }
  return { migrated, failed };
}

const timestamp = now => new Date(now).toISOString().replace(/[-:T]/g, '').slice(0, 14);

// Read-only migration preview: the scan scope always comes from the policy
// whose digest the cards currently carry — the active file. Identity equality
// is enforced at apply time, so this is also the restored scope on rollback.
async function labelScan({ active, exec, vb }) {
  const scope = scopeOf(active.policy);
  if (typeof scope.channel !== 'string' || !scope.channel) fail('policy_channel_required');
  const boardUrl = boardUrlOf(active.policy);
  const scan = await scanOpenTasks({ exec, vb, boardUrl, channel: scope.channel, before: active.digest });
  return { boardUrl, scope, ...partitionTasks(scan, scope, active.digest) };
}

function humanReport(result) {
  const lines = [];
  lines.push(`mode: ${result.mode}${result.dryRun || result.mode === 'prepare' ? ' (no effects)' : ''}`);
  lines.push(`slot-policy: ${result.slotPolicy}`);
  if (result.candidate) lines.push(`candidate: ${result.candidate}`);
  lines.push(`before: ${result.before.digest ?? 'unreadable'} (${result.before.source})`);
  lines.push(`after:  ${result.after.digest} (${result.after.source})`);
  lines.push(`digest: ${result.digestChanged ? 'changed' : 'unchanged'}, bytes: ${result.bytesIdentical ? 'identical' : 'differ'}`);
  if (result.diff.length) {
    lines.push('diff:');
    for (const entry of result.diff.slice(0, 40)) {
      lines.push(`  ${entry.path}: ${entry.before ?? '(absent)'} -> ${entry.after ?? '(absent)'}`);
    }
    if (result.diff.length > 40) lines.push(`  ... ${result.diff.length - 40} more`);
  } else lines.push('diff: (none)');
  if (result.attempt) {
    lines.push(`attempt: ${result.attempt.status}${result.attempt.active ? ' (active — migration refuses)' : ''}`);
  }
  if (result.labels) {
    lines.push(`labels: migrate ${result.labels.migrate.length}, skip ${result.labels.skipped.length}`);
    for (const task of result.labels.migrate.slice(0, 20)) lines.push(`  task #${task.id} (${task.state})`);
  }
  if (result.labelsNote) lines.push(`labels: ${result.labelsNote}`);
  if (result.backup) lines.push(`backup: ${result.backup}`);
  if (result.receipt) lines.push(`receipt: ${result.receipt}`);
  if (result.noop) lines.push('noop: candidate is byte-identical to the active policy');
  if (result.labelMigration) {
    lines.push(`label migration: ${result.labelMigration.migrated.length} migrated, ${result.labelMigration.failed.length} failed`);
    for (const entry of result.labelMigration.failed) lines.push(`  FAILED #${entry.id}: ${entry.error}`);
  }
  return `${lines.join('\n')}\n`;
}

async function prepareInputs({ activeFile, candidateFile, env }) {
  const active = { ...activeFile, ...(await validatedDigest(activeFile, { env })) };
  const candidate = { ...candidateFile, ...(await validatedDigest(candidateFile, { env })) };
  assertSameSlotIdentity(active.policy, candidate.policy);
  return { active, candidate };
}

// One orchestrated migration/rollback, fully injectable for tests. Effectful
// steps happen strictly after every validation, the attempt liveness check
// and the read-only board scan, in this order: backup, atomic swap, label
// migration, receipt. The receipt is written even when single label writes
// fail — it is the honest record of the exact partial state.
export async function runMigration(argv, deps = {}) {
  const env = deps.env ?? process.env;
  const exec = deps.exec ?? defaultExec;
  const now = deps.now ?? Date.now();
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    prepare: { type: 'string' }, 'slot-policy': { type: 'string' }, apply: { type: 'boolean' },
    rollback: { type: 'string' }, state: { type: 'string' }, vb: { type: 'string' },
    'dry-run': { type: 'boolean' }, json: { type: 'boolean' } } });
  if (positionals.length) fail('usage_error');
  const mode = values.rollback !== undefined ? 'rollback' : values.apply ? 'apply' : 'prepare';
  if (values.rollback !== undefined && (values.prepare !== undefined || values.apply)) fail('usage_error');
  if (mode !== 'rollback' && values.prepare === undefined) fail('usage_error');
  if (mode !== 'prepare' && values.state === undefined) fail('state_required');
  const dryRun = values['dry-run'] === true;
  const vb = values.vb ?? defaultVbBin(env);

  const stateDir = values.state === undefined ? undefined : await assertPrivateStateDir(values.state);
  const attempt = stateDir === undefined ? undefined : await attemptStatus(stateDir);
  if (mode !== 'prepare' && attempt.active) fail(`attempt_active:${attempt.status}`);

  // Rollback restores a backup whose own content must be a launchable policy
  // (fail-closed). A corrupted active file must not brick recovery: the file
  // is still restored, but without a trustworthy before-digest no label moves.
  // Each file is read exactly once, so the backup is byte-faithful to the
  // policy that was validated.
  const activeFile = await loadPolicyFile(values['slot-policy'], 'slot_policy',
    { tolerantParse: mode === 'rollback' });
  const candidateFile = mode === 'rollback'
    ? await loadPolicyFile(values.rollback, 'rollback')
    : await loadPolicyFile(values.prepare, 'prepare');
  let active = null;
  let candidate;
  if (mode === 'rollback') {
    candidate = { ...candidateFile, ...(await validatedDigest(candidateFile, { env })) };
    if (activeFile.policy !== null) {
      try { active = { ...activeFile, ...(await validatedDigest(activeFile, { env })) }; }
      catch { active = null; }
    }
  } else {
    const inputs = await prepareInputs({ activeFile, candidateFile, env });
    active = inputs.active;
    candidate = inputs.candidate;
  }

  const digestChanged = active === null || active.digest !== candidate.digest;
  const bytesIdentical = activeFile.bytes.equals(candidate.bytes);
  const result = {
    ok: true, mode, dryRun: mode === 'prepare' ? true : dryRun,
    slotPolicy: activeFile.path,
    before: active === null ? { digest: null, source: 'unreadable' }
      : { digest: active.digest, source: active.source },
    after: { digest: candidate.digest, source: candidate.source },
    digestChanged, bytesIdentical,
    diff: activeFile.policy ? diffPolicies(activeFile.policy, candidate.policy) : [],
    ...(mode === 'rollback' ? {} : { candidate: candidate.path }),
    ...(attempt === undefined ? {} : { attempt }),
  };

  if (mode === 'prepare' || dryRun) {
    // The apply/rollback preview includes the read-only board scan so the
    // operator sees exactly which cards would move before any effect.
    if (mode !== 'prepare' && digestChanged && active !== null) {
      const scan = await labelScan({ active, exec, vb });
      result.labels = { migrate: scan.migrate, skipped: scan.skipped };
    }
    return result;
  }

  if (bytesIdentical) {
    result.noop = true;
    return result;
  }

  // Read-only scan before any write: a board outage aborts the migration with
  // the active file untouched rather than halfway through.
  let scan = { boardUrl: null, scope: null, migrate: [], skipped: [] };
  if (digestChanged) {
    if (active === null) result.labelsNote = 'active policy unreadable — label migration skipped';
    else scan = await labelScan({ active, exec, vb });
  }

  const stamp = `${timestamp(now)}-${(active?.digest ?? 'unreadable').slice(0, 8)}`;
  const backupPath = `${activeFile.path}.backup-${stamp}`;
  await atomicWriteBytes(backupPath, activeFile.bytes);
  await atomicWriteBytes(activeFile.path, candidate.bytes);
  result.backup = backupPath;

  const labelMigration = scan.migrate.length
    ? await migrateTaskLabels({ exec, vb, boardUrl: scan.boardUrl, tasks: scan.migrate,
        before: active.digest, after: candidate.digest })
    : { migrated: [], failed: [] };
  result.labelMigration = labelMigration;
  result.labels = { migrate: scan.migrate, skipped: scan.skipped };
  if (labelMigration.failed.length) result.ok = false;

  const receipt = {
    kind: 'policy_migration', version: 1, mode, at: new Date(now).toISOString(),
    slotPolicy: activeFile.path, backup: backupPath,
    before: result.before, after: result.after, digestChanged,
    labels: {
      channel: scan.scope?.channel ?? null,
      migrated: labelMigration.migrated, failed: labelMigration.failed, skipped: scan.skipped,
    },
  };
  const receiptPath = `${activeFile.path}.receipt-${stamp}.json`;
  await atomicWriteBytes(receiptPath, Buffer.from(JSON.stringify(receipt, null, 2)));
  result.receipt = receiptPath;
  return result;
}

async function cli(argv) {
  try {
    const result = await runMigration(argv);
    process.stdout.write(argv.includes('--json') ? `${JSON.stringify(result, null, 2)}\n` : humanReport(result));
    if (result.ok === false) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`policy-migrate: ${error.message}\n`);
    process.exitCode = 2;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await cli(process.argv.slice(2));
}
