import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { DISK_TIER1_GIB } from '../board_pipeline/resource-steward.mjs';
import { evaluateOntologyHealth, runCli, runOntologyHealthGate } from './docs-fresh.mjs';

const exec = promisify(execFile);
const DOCS_FRESH = new URL('./docs-fresh.mjs', import.meta.url).pathname;

const readRepoFile = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('RESOURCE-STEWARD documents the exact Tier 1 disk threshold from the implementation', () => {
  const document = readRepoFile('ops/local/RESOURCE-STEWARD.md');
  const threshold = String(DISK_TIER1_GIB);
  assert.ok(
    document.includes(`< ${threshold} GiB`),
    `expected operator documentation to mention < ${threshold} GiB`,
  );
  assert.equal(document.includes('BB-тредов'), false);
  assert.match(document, /`?hc`?-сессий\/тредов|hc-сессий\/тредов/);
});

test('headline documentation does not repeat the stale frozen test count', () => {
  for (const path of ['README.md', 'docs/STATUS.md']) {
    const document = readRepoFile(path);
    assert.equal(document.includes('1231'), false, `${path} must not contain the stale 1231 count`);
    assert.match(document, /npm test/);
  }
});

test('evaluateOntologyHealth passes when metrics satisfy defaults and custom thresholds', () => {
  const cleanReport = {
    total_docs: 4,
    broken_code_links_count: 0,
    broken_code_links: [],
    stale_count: 0,
    stale_docs: [],
    okf_coverage_pct: 75.0,
  };
  const res = evaluateOntologyHealth(cleanReport);
  assert.equal(res.ok, true);
  assert.deepEqual(res.violations, []);
  assert.deepEqual(res.metrics, {
    brokenCodeLinks: 0,
    staleDocs: 0,
    okfCoveragePct: 75.0,
    totalDocs: 4,
  });

  // Also supports numeric counts without *_count aliases
  const numericReport = {
    broken_code_links: 1,
    stale_docs: 2,
    okf_coverage_pct: 60,
  };
  const custom = evaluateOntologyHealth(numericReport, {
    maxBrokenCodeLinks: 1,
    maxStaleDocs: 2,
    minOkfCoveragePct: 60,
  });
  assert.equal(custom.ok, true);
  assert.deepEqual(custom.violations, []);
  assert.equal(custom.metrics.brokenCodeLinks, 1);
  assert.equal(custom.metrics.staleDocs, 2);
  assert.equal(custom.metrics.okfCoveragePct, 60);
});

test('evaluateOntologyHealth reports threshold violations and honors higher count over truncated arrays', () => {
  const failing = evaluateOntologyHealth(
    {
      total_docs: 10,
      broken_code_links_count: 60,
      broken_code_links: [{ path: 'docs/a.md', target: 'src/missing.mjs' }],
      stale_count: 2,
      stale_docs: ['docs/a.md', 'docs/b.md'],
      okf_coverage_pct: 40.5,
    },
    {
      maxBrokenCodeLinks: 0,
      maxStaleDocs: 1,
      minOkfCoveragePct: 50,
    },
  );
  assert.equal(failing.ok, false);
  const codes = failing.violations.map(v => v.code);
  assert.deepEqual(codes, [
    'broken_code_links_exceeded',
    'stale_docs_exceeded',
    'okf_coverage_below_min',
  ]);
  assert.equal(failing.metrics.brokenCodeLinks, 60);
  assert.equal(failing.metrics.staleDocs, 2);
  assert.equal(failing.metrics.okfCoveragePct, 40.5);
});

test('evaluateOntologyHealth fails closed on invalid reports, missing metrics, or invalid thresholds', () => {
  for (const bad of [null, undefined, 'bad', 42, []]) {
    const r = evaluateOntologyHealth(bad);
    assert.equal(r.ok, false);
    assert.equal(r.violations[0].code, 'invalid_health_report');
  }

  const missing = evaluateOntologyHealth({ broken_code_links: [] });
  assert.equal(missing.ok, false);
  const missingMetrics = missing.violations.map(v => v.metric);
  assert.ok(missingMetrics.includes('stale_docs'));
  assert.ok(missingMetrics.includes('okf_coverage_pct'));

  const badThreshold = evaluateOntologyHealth(
    { broken_code_links: [], stale_docs: [], okf_coverage_pct: 100 },
    { minOkfCoveragePct: 120 },
  );
  assert.equal(badThreshold.ok, false);
  assert.equal(badThreshold.violations[0].code, 'invalid_threshold');

  const negThreshold = evaluateOntologyHealth(
    { broken_code_links: [], stale_docs: [], okf_coverage_pct: 100 },
    { maxBrokenCodeLinks: -1 },
  );
  assert.equal(negThreshold.ok, false);
  assert.equal(negThreshold.violations[0].code, 'invalid_threshold');
});

test('runOntologyHealthGate handles DI runner success, threshold failure, exit error, throw, and invalid JSON', async () => {
  const seenCalls = [];
  const okRes = await runOntologyHealthGate({
    root: '/virtual/repo',
    minOkfCoveragePct: 50,
    runner: async call => {
      seenCalls.push(call);
      return {
        code: 0,
        stdout: JSON.stringify({
          total_docs: 2,
          broken_code_links_count: 0,
          broken_code_links: [],
          stale_count: 0,
          stale_docs: [],
          okf_coverage_pct: 100,
        }),
        stderr: '',
      };
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].command, 'python3');
  assert.ok(seenCalls[0].args.includes('health'));
  assert.ok(seenCalls[0].args.includes('/virtual/repo'));
  assert.ok(seenCalls[0].args.includes('--json'));

  const failExit = await runOntologyHealthGate({
    root: '/virtual/repo',
    runner: async () => ({ code: 2, stdout: '', stderr: 'boom' }),
  });
  assert.equal(failExit.ok, false);
  assert.equal(failExit.violations[0].code, 'gitmark_health_failed');

  const failThrow = await runOntologyHealthGate({
    root: '/virtual/repo',
    runner: async () => {
      throw new Error('runner_timeout');
    },
  });
  assert.equal(failThrow.ok, false);
  assert.equal(failThrow.violations[0].code, 'gitmark_runner_failed');

  const badJson = await runOntologyHealthGate({
    root: '/virtual/repo',
    runner: async () => ({ code: 0, stdout: '{not-json', stderr: '' }),
  });
  assert.equal(badJson.ok, false);
  assert.equal(badJson.violations[0].code, 'invalid_health_json');
});

test('runCli --ontology-health returns 0 on pass, 1 on gate violation, and 2 on invalid args or runner error', async () => {
  const capture = () => {
    const out = [];
    const err = [];
    return {
      out,
      err,
      stdout: s => out.push(s),
      stderr: s => err.push(s),
    };
  };

  const io1 = capture();
  const codeOk = await runCli(
    ['--ontology-health', '--root', '/virtual/repo', '--min-okf-coverage-pct', '50', '--json'],
    {
      ...io1,
      runner: async () => ({
        code: 0,
        stdout: JSON.stringify({
          total_docs: 2,
          broken_code_links: [],
          stale_docs: [],
          okf_coverage_pct: 50,
        }),
        stderr: '',
      }),
    },
  );
  assert.equal(codeOk, 0);
  assert.equal(JSON.parse(io1.out.join('')).ok, true);

  const io2 = capture();
  const codeViolation = await runCli(
    ['--ontology-health', '--root', '/virtual/repo', '--json'],
    {
      ...io2,
      runner: async () => ({
        code: 0,
        stdout: JSON.stringify({
          total_docs: 2,
          broken_code_links: [{ path: 'a.md', target: 'x.mjs' }],
          stale_docs: [],
          okf_coverage_pct: 100,
        }),
        stderr: '',
      }),
    },
  );
  assert.equal(codeViolation, 1);
  assert.equal(JSON.parse(io2.out.join('')).ok, false);

  const io3 = capture();
  const codeMissingFlag = await runCli([], { ...io3 });
  assert.equal(codeMissingFlag, 2);

  const io4 = capture();
  const codeBadNum = await runCli(
    ['--ontology-health', '--max-stale-docs', 'not-a-num', '--json'],
    { ...io4 },
  );
  assert.equal(codeBadNum, 2);
});

test('CLI --ontology-health executes end-to-end against gitmark.py on a temporary fixture', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'docs-fresh-e2e-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (rel, text) => {
    const full = join(root, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, text, 'utf8');
  };
  await put('src/mod.mjs', 'export const x = 1;\n');
  await put('docs/fresh.md', [
    '---',
    'node_type: guide',
    'verified: 2029-10-01',
    'stale_after: 2030-01-01',
    'links:',
    '  documents: [../src/mod.mjs]',
    '---',
    '# Fresh',
    '',
  ].join('\n'));

  const okProc = await exec('node', [
    DOCS_FRESH,
    '--ontology-health',
    '--root',
    root,
    '--min-okf-coverage-pct',
    '100',
    '--json',
  ]);
  const okPayload = JSON.parse(okProc.stdout);
  assert.equal(okPayload.ok, true);
  assert.equal(okPayload.metrics.okfCoveragePct, 100);
  assert.equal(okPayload.metrics.brokenCodeLinks, 0);
  assert.equal(okPayload.metrics.staleDocs, 0);
});

test('L2 P1 #6 and P2 #11: docs-fresh fails closed on missing/file/empty --root and prevents option injection', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'docs-fresh-badroot-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const regularFile = join(dir, 'file.txt');
  await writeFile(regularFile, 'not a dir\n', 'utf8');

  const capture = () => {
    const out = [];
    const err = [];
    return { out, err, stdout: s => out.push(s), stderr: s => err.push(s) };
  };

  // Non-existent --root fails closed with exit code 2 and ok: false
  const ioMissing = capture();
  const codeMissing = await runCli(
    ['--ontology-health', '--root', join(dir, 'nonexistent'), '--json'],
    ioMissing,
  );
  assert.equal(codeMissing, 2);
  const missingPayload = JSON.parse(ioMissing.out.join(''));
  assert.equal(missingPayload.ok, false);
  assert.equal(missingPayload.violations[0].code, 'invalid_root');

  // Non-directory --root (regular file) fails closed with exit code 2
  const ioFile = capture();
  const codeFile = await runCli(
    ['--ontology-health', '--root', regularFile, '--json'],
    ioFile,
  );
  assert.equal(codeFile, 2);
  const filePayload = JSON.parse(ioFile.out.join(''));
  assert.equal(filePayload.ok, false);
  assert.equal(filePayload.violations[0].code, 'invalid_root');

  // Empty and whitespace --root fail closed (never fall back to defaultRoot)
  for (const emptyRoot of ['', '   ']) {
    const ioEmpty = capture();
    const codeEmpty = await runCli(
      ['--ontology-health', '--root', emptyRoot, '--json'],
      ioEmpty,
    );
    assert.equal(codeEmpty, 2);
    const emptyPayload = JSON.parse(ioEmpty.out.join(''));
    assert.equal(emptyPayload.ok, false);
    assert.equal(emptyPayload.violations[0].code, 'invalid_root');
  }

  // P2 #11: option-like root ('--help') is passed after '--' and fails closed
  const seenArgs = [];
  await runOntologyHealthGate({
    root: '--help',
    runner: async call => {
      seenArgs.push(call.args);
      return { code: 2, stdout: '{"error":"root_not_directory"}', stderr: '' };
    },
  });
  assert.equal(seenArgs.length, 1);
  assert.deepEqual(seenArgs[0].slice(1), ['health', '--json', '--', '--help']);

  const realOptInj = await runOntologyHealthGate({ root: '--help' });
  assert.equal(realOptInj.ok, false);
  assert.equal(realOptInj.violations[0].code, 'invalid_root');
});
