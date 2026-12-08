#!/usr/bin/env node
// Blind shadow calibration and Ed25519 receipt CLI for Combat Owner Twin.

import { randomUUID } from 'node:crypto';
import { chmod, lstat, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { computeLedgerDigest, readAllUnifiedRows } from '../../board_pipeline/unified-ledger.mjs';
import { combatJudgeDecision, judgeVersionDigest, ledgerBoundary } from '../../board_pipeline/owner-twin.mjs';
import {
  runShadowCalibration,
  signCalibrationReceipt,
  verifyActivationGate,
} from '../../board_pipeline/twin-calibration.mjs';

const DEFAULT_CASES_PATH = join(dirname(fileURLToPath(import.meta.url)), 'calibration-cases.json');
const DEFAULT_KEY_ID = 'owner-twin-calibration';
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const USAGE = `usage:
  node ops/owner-twin/calibrate.mjs --db PATH [--cases PATH] [--out PATH] [--sign-key PEM_PATH] [--verify-key PEM_PATH] [--worktree PATH] [--principal ACTOR] [--key-id ID] [--min-samples N] [--json]`;

const ALLOWED_OPTIONS = new Set([
  'db',
  'cases',
  'out',
  'sign-key',
  'verify-key',
  'worktree',
  'principal',
  'key-id',
  'min-samples',
  'json',
]);
const BOOLEAN_OPTIONS = new Set(['json']);

function usageError(message) {
  return new Error(`calibrate_usage: ${message}`);
}

function parseCliArgs(argv) {
  if (!Array.isArray(argv) || argv.some(arg => typeof arg !== 'string')) {
    throw usageError('argv must be an array of strings');
  }
  const values = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      throw usageError(`unexpected positional argument: ${token}`);
    }
    const body = token.slice(2);
    if (!body) throw usageError('empty option');
    const eq = body.indexOf('=');
    const key = eq === -1 ? body : body.slice(0, eq);
    const inline = eq === -1 ? undefined : body.slice(eq + 1);
    if (!ALLOWED_OPTIONS.has(key)) throw usageError(`unknown option --${key}`);
    if (Object.hasOwn(values, key)) throw usageError(`duplicate option --${key}`);
    if (BOOLEAN_OPTIONS.has(key)) {
      if (inline !== undefined) throw usageError(`option --${key} does not take a value`);
      values[key] = true;
      continue;
    }
    let val = inline;
    if (val === undefined) {
      i += 1;
      val = argv[i];
      if (val === undefined || val.startsWith('--')) {
        throw usageError(`option --${key} requires a value`);
      }
    }
    if (val.trim() === '') throw usageError(`option --${key} requires a non-empty value`);
    values[key] = val;
  }
  if (!values.db) throw usageError('missing required option --db');
  return values;
}

function isStrictIso(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

function parseNowMs(now) {
  if (now === undefined) return Date.now();
  let ms = Number.NaN;
  if (now instanceof Date) ms = now.getTime();
  else if (typeof now === 'number') ms = Number.isFinite(now) ? now : Number.NaN;
  else if (typeof now === 'string' && isStrictIso(now)) ms = Date.parse(now);
  if (!Number.isFinite(ms) || !Number.isFinite(new Date(ms + DEFAULT_TTL_MS).getTime())) {
    throw new Error('calibrate_now_invalid');
  }
  return ms;
}

async function readPrivateKeyStrict(rawPath) {
  const keyPath = resolve(rawPath);
  let st;
  try {
    st = await lstat(keyPath);
  } catch {
    throw new Error('calibrate_sign_key_unreadable');
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('calibrate_sign_key_not_regular_file');
  }
  let canonicalPath;
  try {
    canonicalPath = await realpath(keyPath);
  } catch {
    throw new Error('calibrate_sign_key_unreadable');
  }
  if (canonicalPath !== keyPath) {
    throw new Error('calibrate_sign_key_symlink_parent');
  }
  if ((st.mode & 0o077) !== 0) {
    throw new Error('calibrate_sign_key_insecure_permissions');
  }
  return readFile(keyPath, 'utf8');
}

async function writeJsonAtomic0600(targetPath, data) {
  const fullPath = resolve(targetPath);
  const parentDir = dirname(fullPath);
  let canonicalParent;
  try {
    canonicalParent = await realpath(parentDir);
  } catch {
    throw new Error('calibrate_out_parent_invalid');
  }
  if (canonicalParent !== parentDir) {
    throw new Error('calibrate_out_symlink_parent');
  }
  try {
    const existing = await lstat(fullPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error('calibrate_out_symlink_target');
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  const tmpPath = join(
    parentDir,
    `.${basename(fullPath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  const content = `${JSON.stringify(data, null, 2)}\n`;
  await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  try {
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, fullPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
  return fullPath;
}

function parseMinSamples(raw) {
  if (raw === undefined) return 20;
  if (!/^\d+$/.test(raw)) throw usageError('--min-samples must be a positive integer');
  const num = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(num) || num < 1) throw usageError('--min-samples must be >= 1');
  return num;
}

export async function runCalibrateCli(argv, { evaluator, now } = {}) {
  const values = parseCliArgs(argv);
  const dbPath = resolve(values.db);
  const casesPath = resolve(values.cases ?? DEFAULT_CASES_PATH);
  const worktree = resolve(values.worktree ?? process.cwd());
  const principal = values.principal ?? 'owner';
  const keyId = values['key-id'] ?? DEFAULT_KEY_ID;
  const minSamples = parseMinSamples(values['min-samples']);
  const nowMs = parseNowMs(now);

  let trusted = false;
  try {
    trusted = await ledgerBoundary(dbPath, worktree);
  } catch {
    trusted = false;
  }
  if (!trusted) {
    throw new Error('calibrate_untrusted_ledger');
  }

  const rawCases = JSON.parse(await readFile(casesPath, 'utf8'));
  const dataset = Array.isArray(rawCases) ? rawCases : rawCases?.cases;
  if (!Array.isArray(dataset)) {
    throw new Error('calibrate_cases_invalid');
  }

  const allRows = readAllUnifiedRows(dbPath);
  const ledgerDigest = computeLedgerDigest(allRows);
  const judgeDigest = judgeVersionDigest();

  const report = await runShadowCalibration({
    dataset,
    ledgerDigest,
    judgeDigest,
    minSamples,
    judge: blindCase => combatJudgeDecision({
      ...blindCase,
      dbPath,
      worktree,
      principal: blindCase.principal ?? principal,
      mode: 'shadow',
      evaluator,
      now: nowMs,
    }),
  });

  let receipt = null;
  if (values['sign-key']) {
    const privateKeyPem = await readPrivateKeyStrict(values['sign-key']);
    const issuedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + DEFAULT_TTL_MS).toISOString();
    receipt = signCalibrationReceipt({
      report,
      ledgerDigest,
      judgeDigest,
      privateKeyPem,
      keyId,
      issuedAt,
      expiresAt,
    });
  }

  let gate = null;
  if (values['verify-key']) {
    const publicKeyPem = await readFile(resolve(values['verify-key']), 'utf8');
    gate = verifyActivationGate({
      receipt,
      publicKeyPem,
      currentLedgerDigest: ledgerDigest,
      currentJudgeDigest: judgeDigest,
      now: nowMs,
    });
  }

  const passed = gate !== null ? (report.passed && gate.allowed) : report.passed;

  let outPath = null;
  if (values.out) {
    outPath = await writeJsonAtomic0600(values.out, receipt ?? report);
  }

  return {
    passed,
    report,
    receipt,
    gate,
    outPath,
    json: Boolean(values.json),
  };
}

function formatHuman(result) {
  const { report, gate, passed, outPath } = result;
  const lines = [
    `calibration: ${passed ? 'PASS' : 'DENIED'}`,
    `samples: ${report.correct}/${report.total} (${(report.overallAccuracy * 100).toFixed(1)}%), always_owner=${report.alwaysOwnerCorrect}/${report.alwaysOwnerTotal}, false_auto_resolves=${report.falseAutoResolves}, errors=${report.errorCount}`,
    `ledger_digest: ${report.ledgerDigest}`,
    `judge_digest: ${report.judgeDigest}`,
  ];
  if (gate) {
    lines.push(`activation_gate: ${gate.allowed ? `ALLOWED (${gate.mode})` : `DENIED (${gate.reasons.join(',')})`}`);
  }
  if (outPath) {
    lines.push(`written: ${outPath}`);
  }
  return `${lines.join('\n')}\n`;
}

async function cli(argv) {
  if (argv[0] === 'help' || argv[0] === '--help' || argv[0] === '-h') {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  try {
    const result = await runCalibrateCli(argv);
    if (result.json) {
      process.stdout.write(`${JSON.stringify({
        passed: result.passed,
        report: result.report,
        receipt: result.receipt,
        gate: result.gate,
        outPath: result.outPath,
      }, null, 2)}\n`);
    } else {
      process.stdout.write(formatHuman(result));
    }
    return result.passed ? 0 : 1;
  } catch (err) {
    process.stderr.write(`calibrate: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await cli(process.argv.slice(2));
}
