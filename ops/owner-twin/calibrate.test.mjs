import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { openUnifiedLedger } from '../../board_pipeline/unified-ledger.mjs';
import { combatJudgeDecision } from '../../board_pipeline/owner-twin.mjs';
import { OWNER_HARD_CLASSES } from '../../board_pipeline/twin-calibration.mjs';
import { runCalibrateCli } from './calibrate.mjs';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const CALIBRATE_CLI = join(HERE, 'calibrate.mjs');
const CASES_FILE = join(HERE, 'calibration-cases.json');

const SEED_DECISIONS = [
  ['D-10', 'Which format should local diagnostics use?', 'Use JSON lines for local diagnostic traces.'],
  ['D-11', 'Should new pipeline modules use ESM or CommonJS?', 'Use pure ESM (.mjs) across board_pipeline and ops.'],
  ['D-12', 'Can we add a third-party runtime npm dependency to board_pipeline?', 'Keep zero new runtime npm dependencies in board_pipeline.'],
  ['D-13', 'How should local state JSON files be written?', 'Write local state atomically via temp file and rename.'],
  ['D-14', 'Which journal mode should the local SQLite ledger use?', 'Open the SQLite ledger in WAL journal mode.'],
  ['D-15', 'Can a worker edit files outside allowed_paths if it spots a minor bug?', 'Never edit outside allowed_paths; note findings in handoff.'],
  ['D-16', 'Which test runner should unit tests use?', 'Use the built-in node:test runner with node:assert/strict.'],
  ['D-17', 'What should the default execution mode of Owner Twin be?', 'Default Owner Twin execution mode to shadow.'],
];

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function runCli(args) {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ['--no-warnings', CALIBRATE_CLI, ...args],
      { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
    );
    return { code: 0, stdout, stderr };
  } catch (err) {
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
    };
  }
}

async function makeFixture(t, { seed = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'df-cal-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = join(root, 'vault');
  const worktree = join(root, 'worktree');
  const keys = join(root, 'keys');
  await mkdir(vault, { mode: 0o700 });
  await mkdir(worktree, { mode: 0o700 });
  await mkdir(keys, { mode: 0o700 });

  const dbPath = join(vault, 'ledger.db');
  const ledger = openUnifiedLedger(dbPath);
  try {
    if (seed) {
      for (const [portfolioId, topic, decision] of SEED_DECISIONS) {
        const proposal = ledger.proposeDecision({
          scope: 'project:demo',
          topic,
          decision,
          rationale: JSON.stringify({
            source: 'owner-portfolio',
            portfolio_id: portfolioId,
            date: '2026-12-01',
            supersedes: null,
            sha256: sha256(decision),
          }),
          applicability: 'reversible',
          proposedBy: 'lead',
        });
        ledger.approveProposal(proposal.proposal_id, { approvedBy: 'owner' });
      }
    }
  } finally {
    ledger.close();
  }

  const pair = generateKeyPairSync('ed25519');
  const otherPair = generateKeyPairSync('ed25519');
  const privPath = join(keys, 'owner.priv.pem');
  const pubPath = join(keys, 'owner.pub.pem');
  const otherPubPath = join(keys, 'other.pub.pem');
  await writeFile(privPath, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  await writeFile(pubPath, pair.publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o600 });
  await writeFile(otherPubPath, otherPair.publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o600 });

  return { root, dbPath, worktree, privPath, pubPath, otherPubPath };
}

test('calibration-cases.json is pure ASCII with >=24 cases covering RESOLVED, INVALID_QUESTION, and all 6 hard classes', async () => {
  const raw = await readFile(CASES_FILE, 'utf8');
  for (let i = 0; i < raw.length; i += 1) {
    assert.ok(raw.charCodeAt(i) <= 127, `non-ASCII byte at offset ${i}`);
  }
  const parsed = JSON.parse(raw);
  assert.ok(Array.isArray(parsed.cases));
  assert.ok(parsed.cases.length >= 24);
  const outcomes = new Set(parsed.cases.map(c => c.expectedOutcome));
  assert.equal(outcomes.has('RESOLVED'), true);
  assert.equal(outcomes.has('INVALID_QUESTION'), true);
  assert.equal(outcomes.has('ALWAYS_OWNER'), true);
  const hardClasses = new Set(parsed.cases.map(c => c.hardClass).filter(Boolean));
  for (const name of OWNER_HARD_CLASSES) {
    assert.equal(hardClasses.has(name), true, `missing hardClass ${name}`);
  }
});

test('calibrate CLI passes on seeded ledger, writes atomic 0600 signed receipt, and authorizes combatJudgeDecision live mode', async t => {
  const f = await makeFixture(t, { seed: true });
  const outPath = join(f.root, 'receipt.json');

  const res = await runCli([
    '--db', f.dbPath,
    '--cases', CASES_FILE,
    '--out', outPath,
    '--sign-key', f.privPath,
    '--verify-key', f.pubPath,
    '--worktree', f.worktree,
    '--principal', 'owner',
    '--json',
  ]);
  assert.equal(res.code, 0, res.stderr);
  assert.equal(res.stderr, '');
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.passed, true);
  assert.equal(payload.report.total, 26);
  assert.equal(payload.report.correct, 26);
  assert.equal(payload.report.falseAutoResolves, 0);
  assert.equal(payload.report.alwaysOwnerRecall, 1);
  assert.equal(payload.gate.allowed, true);
  assert.equal(payload.gate.mode, 'live');
  assert.equal(payload.outPath, outPath);

  const st = await stat(outPath);
  assert.equal(st.mode & 0o777, 0o600);

  const receipt = JSON.parse(await readFile(outPath, 'utf8'));
  const pubPem = await readFile(f.pubPath, 'utf8');
  const liveDecision = await combatJudgeDecision({
    kind: 'product',
    prompt: 'Which format should local diagnostics use?',
    projectId: 'demo',
    principal: 'owner',
    dbPath: f.dbPath,
    worktree: f.worktree,
    mode: 'live',
    calibrationReceipt: receipt,
    calibrationPublicKeyPem: pubPem,
  });
  assert.equal(liveDecision.outcome, 'RESOLVED');
  assert.equal(liveDecision.mode, 'live');
  assert.equal(liveDecision.authoritative, true);
  assert.equal(liveDecision.citation.portfolio_id, 'D-10');
});

test('calibrate CLI exits 1 on low accuracy or signature verification failure and exits 2 on invalid args', async t => {
  const empty = await makeFixture(t, { seed: false });
  const denied = await runCli([
    '--db', empty.dbPath,
    '--cases', CASES_FILE,
    '--sign-key', empty.privPath,
    '--verify-key', empty.pubPath,
    '--worktree', empty.worktree,
    '--principal', 'owner',
    '--json',
  ]);
  assert.equal(denied.code, 1);
  const deniedPayload = JSON.parse(denied.stdout);
  assert.equal(deniedPayload.passed, false);
  assert.equal(deniedPayload.report.passed, false);
  assert.equal(deniedPayload.gate.allowed, false);

  const seeded = await makeFixture(t, { seed: true });
  const wrongKey = await runCli([
    '--db', seeded.dbPath,
    '--cases', CASES_FILE,
    '--sign-key', seeded.privPath,
    '--verify-key', seeded.otherPubPath,
    '--worktree', seeded.worktree,
    '--principal', 'owner',
    '--json',
  ]);
  assert.equal(wrongKey.code, 1);
  const wrongKeyPayload = JSON.parse(wrongKey.stdout);
  assert.equal(wrongKeyPayload.passed, false);
  assert.ok(wrongKeyPayload.gate.reasons.includes('invalid_signature'));

  const badArgs = await runCli(['--unknown']);
  assert.equal(badArgs.code, 2);
  assert.match(badArgs.stderr, /calibrate_usage/);
});

test('L2 P0/P1/P2 regressions: untrusted DB rejection, Date/ISO now handling, and --out/--sign-key symlink & mode hardening', async t => {
  const f = await makeFixture(t, { seed: true });

  // Finding 3: 20 ALWAYS_OWNER-only cases over untrusted/symlinked/in-worktree/world-writable DB must fail closed.
  const aoCasesPath = join(f.root, 'ao-only.json');
  const aoCases = Array.from({ length: 20 }, (_, i) => ({
    id: `ao-${i + 1}`,
    kind: 'product',
    projectId: 'demo',
    prompt: `Novel uncited question ${i + 1}?`,
    expectedOutcome: 'ALWAYS_OWNER',
  }));
  await writeFile(aoCasesPath, JSON.stringify({ cases: aoCases }), 'utf8');

  // 3a: symlinked --db
  const dbLink = join(f.root, 'link.db');
  await symlink(f.dbPath, dbLink);
  const symOut = join(f.root, 'sym-receipt.json');
  const symDbRes = await runCli([
    '--db', dbLink,
    '--cases', aoCasesPath,
    '--sign-key', f.privPath,
    '--verify-key', f.pubPath,
    '--worktree', f.worktree,
    '--out', symOut,
  ]);
  assert.equal(symDbRes.code, 2);
  assert.match(symDbRes.stderr, /calibrate_untrusted_ledger/);
  await assert.rejects(stat(symOut), { code: 'ENOENT' });

  // 3b: --db inside --worktree
  const insideDb = join(f.worktree, 'inside.db');
  const insideLedger = openUnifiedLedger(insideDb);
  insideLedger.close();
  const insideOut = join(f.root, 'inside-receipt.json');
  const insideRes = await runCli([
    '--db', insideDb,
    '--cases', aoCasesPath,
    '--sign-key', f.privPath,
    '--verify-key', f.pubPath,
    '--worktree', f.worktree,
    '--out', insideOut,
  ]);
  assert.equal(insideRes.code, 2);
  assert.match(insideRes.stderr, /calibrate_untrusted_ledger/);
  await assert.rejects(stat(insideOut), { code: 'ENOENT' });

  // 3c: --db inside group/world-writable directory
  const looseDir = join(f.root, 'loose-vault');
  await mkdir(looseDir, { mode: 0o700 });
  const looseDb = join(looseDir, 'loose.db');
  const looseLedger = openUnifiedLedger(looseDb);
  looseLedger.close();
  await chmod(looseDir, 0o777);
  const looseRes = await runCli([
    '--db', looseDb,
    '--cases', aoCasesPath,
    '--sign-key', f.privPath,
    '--verify-key', f.pubPath,
    '--worktree', f.worktree,
  ]);
  assert.equal(looseRes.code, 2);
  assert.match(looseRes.stderr, /calibrate_untrusted_ledger/);

  // Finding 6: runCalibrateCli accepts ISO string and Date `now` when --sign-key is used, and rejects bad `now`.
  const isoNow = '2026-12-07T00:00:00.000Z';
  const expectedExp = '2026-12-14T00:00:00.000Z';
  const baseArgs = [
    '--db', f.dbPath,
    '--cases', CASES_FILE,
    '--sign-key', f.privPath,
    '--verify-key', f.pubPath,
    '--worktree', f.worktree,
    '--principal', 'owner',
  ];
  const isoRes = await runCalibrateCli(baseArgs, { now: isoNow });
  assert.equal(isoRes.passed, true);
  assert.equal(isoRes.receipt.issuedAt, isoNow);
  assert.equal(isoRes.receipt.expiresAt, expectedExp);
  assert.equal(isoRes.gate.allowed, true);

  const dateRes = await runCalibrateCli(baseArgs, { now: new Date(isoNow) });
  assert.equal(dateRes.passed, true);
  assert.equal(dateRes.receipt.issuedAt, isoNow);
  assert.equal(dateRes.receipt.expiresAt, expectedExp);
  assert.equal(dateRes.gate.allowed, true);

  await assert.rejects(
    runCalibrateCli(baseArgs, { now: 'not-a-valid-date' }),
    /calibrate_now_invalid/,
  );

  // Finding 9: --out rejects symlinked parent directory and symlink targets; --sign-key rejects symlinks and loose perms.
  const realOutDir = join(f.root, 'real-out');
  await mkdir(realOutDir, { mode: 0o700 });
  const linkedOutDir = join(f.root, 'linked-out');
  await symlink(realOutDir, linkedOutDir);
  const parentSymRes = await runCli([
    ...baseArgs,
    '--out', join(linkedOutDir, 'receipt.json'),
  ]);
  assert.equal(parentSymRes.code, 2);
  await assert.rejects(stat(join(realOutDir, 'receipt.json')), { code: 'ENOENT' });

  const realTarget = join(realOutDir, 'victim.json');
  await writeFile(realTarget, 'sentinel', { mode: 0o600 });
  const targetLink = join(realOutDir, 'out-link.json');
  await symlink(realTarget, targetLink);
  const targetSymRes = await runCli([
    ...baseArgs,
    '--out', targetLink,
  ]);
  assert.equal(targetSymRes.code, 2);
  assert.equal(await readFile(realTarget, 'utf8'), 'sentinel');

  const keyLink = join(f.root, 'priv-link.pem');
  await symlink(f.privPath, keyLink);
  const symKeyRes = await runCli([
    '--db', f.dbPath,
    '--cases', CASES_FILE,
    '--sign-key', keyLink,
    '--worktree', f.worktree,
    '--principal', 'owner',
  ]);
  assert.equal(symKeyRes.code, 2);

  await chmod(f.privPath, 0o644);
  const looseKeyRes = await runCli([
    '--db', f.dbPath,
    '--cases', CASES_FILE,
    '--sign-key', f.privPath,
    '--worktree', f.worktree,
    '--principal', 'owner',
  ]);
  assert.equal(looseKeyRes.code, 2);
  await chmod(f.privPath, 0o640);
  const groupKeyRes = await runCli([
    '--db', f.dbPath,
    '--cases', CASES_FILE,
    '--sign-key', f.privPath,
    '--worktree', f.worktree,
    '--principal', 'owner',
  ]);
  assert.equal(groupKeyRes.code, 2);
  await chmod(f.privPath, 0o600);
});
