import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  normalizeErrorSignature,
  collectErrorSignatures,
  collectErrorSignaturesSync,
  rankFrictionToGuardCandidates,
  redactSecrets,
} from './df-error-watchdog.mjs';

const cliPath = join(import.meta.dirname, 'df-error-watchdog.mjs');

test('normalizeErrorSignature collapses timestamps, PIDs, UUIDs, SHAs, home paths, and port/ms jitter identically', () => {
  const lineA = '2026-12-07T10:15:30.123Z ERROR [pid=41201] (node:9182) fetch http://127.0.0.1:41923/api failed after 3012ms at /home/alice/work/repo/app.mjs:42:9 commit=0123456789abcdef0123456789abcdef01234567 req=550e8400-e29b-41d4-a716-446655440000 port=41923';
  const lineB = '2026-12-07 11:22:01+03:00 ERROR [pid=99812] (node:1122) fetch http://127.0.0.1:52110/api failed after 4890.5 ms at /Users/bob/other/repo/app.mjs:99:1 commit=fedcba9876543210fedcba9876543210fedcba98 req=11111111-2222-3333-4444-555555555555 port=52110';

  const normA = normalizeErrorSignature(lineA);
  const normB = normalizeErrorSignature(lineB);

  assert.match(normA.signature, /^sig_[0-9a-f]{16}$/);
  assert.equal(normA.signature, normB.signature);
  assert.equal(normA.template, normB.template);

  assert.doesNotMatch(normA.template, /2026-12-07|41201|9182|41923|3012|alice|550e8400|0123456789abcdef/);
  assert.match(normA.template, /<ts>/);
  assert.match(normA.template, /<pid>/);
  assert.match(normA.template, /<port>/);
  assert.match(normA.template, /<ms>/);
  assert.match(normA.template, /<path>/);
  assert.match(normA.template, /<sha>/);
  assert.match(normA.template, /<uuid>/);
});

test('normalizeErrorSignature strictly redacts Bearer, key=, token=, sk-, ghp_, github_pat_, and PEM headers', () => {
  const ghpTok = ['ghp', '1234567890abcdefABCDEF1234567890'].join('_');
  const patTok = ['github', 'pat', '11ABCDEFG0123456789', 'secretValueHere'].join('_');
  const pemBegin = ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' ');
  const pemEnd = ['-----END', 'RSA', 'PRIVATE', 'KEY-----'].join(' ');
  const opensshBegin = ['-----BEGIN', 'OPENSSH', 'PRIVATE', 'KEY-----'].join(' ');
  const secrets = [
    'eyJhbGciOiJIUzI1NiJ9.supersecret.sig123',
    'AIzaSySecretKey987654321',
    'tok_live_verySecretTokenValue',
    'sk-proj-abc123XYZ9876543210',
    ghpTok,
    patTok,
    'MIIEpAIBAAKCAQEAv3ryS3cr3tK3yData',
  ];

  const line = [
    'Auth failed',
    `Authorization: Bearer ${secrets[0]}`,
    `url=https://api.example.com/v1?key=${secrets[1]}&token=${secrets[2]}`,
    `openai=${secrets[3]}`,
    `gh=${secrets[4]}`,
    `pat=${secrets[5]}`,
    `pem=${pemBegin} ${secrets[6]} ${pemEnd}`,
  ].join(' ');

  const result = normalizeErrorSignature(line);
  for (const secret of secrets) {
    assert.equal(result.template.includes(secret), false, `template leaked secret: ${secret}`);
    assert.equal(result.signature.includes(secret), false, `signature leaked secret: ${secret}`);
  }
  assert.equal(result.template.includes(pemBegin), false);
  assert.equal(result.template.includes(pemEnd), false);
  assert.match(result.template, /Bearer <redacted>/);
  assert.match(result.template, /key=<redacted>/);
  assert.match(result.template, /token=<redacted>/);
  assert.match(result.template, /<redacted_pem>/);

  // Truncated single-line PEM header without END footer must also be redacted.
  const truncatedPem = normalizeErrorSignature(`Key load error: ${opensshBegin} b3BlbnNzaC1rZXktdjEAAAAA`);
  assert.equal(truncatedPem.template.includes(opensshBegin), false);
  assert.doesNotMatch(truncatedPem.template, /b3BlbnNza/);
  assert.match(truncatedPem.template, /<redacted_pem>/);

  // Two lines differing only in secret values must produce identical signatures.
  const g1 = ['ghp', 'aaaa1111'].join('_');
  const g2 = ['ghp', 'bbbb2222'].join('_');
  const p1 = ['github', 'pat', 'aaa', '111'].join('_');
  const p2 = ['github', 'pat', 'bbb', '222'].join('_');
  const s1 = normalizeErrorSignature(`HTTP 401 Bearer secretA key=alpha token=t1 sk-aaaaaaaa1111 ${g1} ${p1}`);
  const s2 = normalizeErrorSignature(`HTTP 401 Bearer secretB key=beta token=t2 sk-bbbbbbbb2222 ${g2} ${p2}`);
  assert.equal(s1.signature, s2.signature);
  assert.equal(s1.template, s2.template);
});

test('normalizeErrorSignature strips ANSI control sequences and fails closed on non-string inputs', () => {
  const clean = normalizeErrorSignature('\x1b[31mERROR\x1b[0m: timeout after 250ms\r\n');
  assert.doesNotMatch(clean.template, /\x1b|\r|\n/);
  assert.equal(clean.template, 'ERROR: timeout after <ms>');

  const empty = normalizeErrorSignature('   \t  ');
  assert.deepEqual(empty, { signature: '', template: '' });

  for (const bad of [null, undefined, 42, {}, []]) {
    assert.throws(() => normalizeErrorSignature(bad), /invalid_error_line/);
  }
});

test('collectErrorSignatures aggregates JSONL and plain logs, tolerates corrupt lines, windows timestamps, and redacts sampleReason', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'df-watchdog-collect-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const daemonJsonl = join(dir, 'daemon-s1.jsonl');
  const plainLog = join(dir, 'daemon-s2.log');

  writeFileSync(daemonJsonl, [
    JSON.stringify({ ts: '2026-12-01T00:00:00Z', level: 'error', message: 'ECONNREFUSED 127.0.0.1:4001 after 100ms' }), // too old
    '{corrupt json line without closing brace',
    '   ',
    JSON.stringify({ schema: 1, kind: 'attempt_summary', outcome: 'done', open: false, ended_at: '2026-12-05T10:00:00Z' }), // healthy
    JSON.stringify({ ts: '2026-12-05T12:00:00Z', level: 'error', slot: 's1', message: 'ECONNREFUSED 127.0.0.1:4100 after 210ms Bearer secret_tok_999' }),
    JSON.stringify({ ts: '2026-12-06T08:00:00Z', outcome: 'hold', reason: 'worker_working_timeout', message: 'timed out after 30000ms', slot: 's1' }),
    JSON.stringify({ ts: '2026-12-08T00:00:00Z', level: 'error', message: 'ECONNREFUSED 127.0.0.1:4999 after 100ms' }), // after nowMs
  ].join('\n') + '\n');

  writeFileSync(plainLog, [
    '2026-12-05T13:00:00Z INFO routine heartbeat ok; errors=0 failed=0',
    '2026-12-05T14:00:00Z ECONNREFUSED 127.0.0.1:4200 after 515ms Bearer other_secret_123',
    '2026-12-06T09:00:00Z ECONNREFUSED 127.0.0.1:4300 after 610ms Bearer third_secret_456',
    'plain garbage without error tokens',
  ].join('\n') + '\n');

  const sinceMs = Date.parse('2026-12-02T00:00:00Z');
  const nowMs = Date.parse('2026-12-07T00:00:00Z');

  const res = await collectErrorSignatures({
    sources: [
      { path: daemonJsonl, slot: 's1' },
      { path: plainLog, slot: 's2' },
    ],
    sinceMs,
    nowMs,
  });

  assert.equal(res.totalLines, 10);
  assert.equal(res.matchedLines, 4);
  assert.equal(res.signatures.length, 2);

  const top = res.signatures[0];
  assert.equal(top.count, 3);
  assert.equal(top.firstSeen, '2026-12-05T12:00:00.000Z');
  assert.equal(top.lastSeen, '2026-12-06T09:00:00.000Z');
  assert.deepEqual(top.slots, ['s1', 's2']);
  assert.doesNotMatch(top.sampleReason, /secret_tok_999|other_secret_123|third_secret_456/);
  assert.match(top.sampleReason, /Bearer <redacted>/);

  const second = res.signatures[1];
  assert.equal(second.count, 1);
  assert.deepEqual(second.slots, ['s1']);
  assert.match(second.template, /worker_working_timeout/);
});

test('collectErrorSignatures enforces maxLinesPerSource bounded reads and rejects symlinks fail-closed', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'df-watchdog-bound-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const bigFile = join(dir, 'big.log');
  const lines = Array.from({ length: 200 }, (_, i) => `2026-12-06T00:00:00Z ERROR disk full enospc iteration=${i}`);
  writeFileSync(bigFile, lines.join('\n') + '\n');

  const bounded = await collectErrorSignatures({
    sources: [bigFile],
    sinceMs: 0,
    nowMs: Date.parse('2026-12-07T00:00:00Z'),
    maxLinesPerSource: 25,
  });

  assert.equal(bounded.totalLines, 25);
  assert.equal(bounded.matchedLines, 25);

  // Symlink target must be rejected fail-closed.
  const secretFile = join(dir, 'outside.log');
  writeFileSync(secretFile, '2026-12-06T00:00:00Z ERROR secret\n');
  const linkPath = join(dir, 'escape.log');
  symlinkSync(secretFile, linkPath);

  await assert.rejects(
    () => collectErrorSignatures({ sources: [linkPath] }),
    /symlink|ELOOP/i,
  );

  // Invalid options fail closed.
  await assert.rejects(() => collectErrorSignatures({ sources: 'not-an-array' }), /invalid_sources/);
  await assert.rejects(() => collectErrorSignatures({ sources: [], maxLinesPerSource: 0 }), /invalid_max_lines_per_source/);
  await assert.rejects(() => collectErrorSignatures({ sources: [], sinceMs: -5 }), /invalid_since_ms/);
});

test('rankFrictionToGuardCandidates sorts deterministically by (count desc, lastSeen desc, signature asc) and enforces minCount/limit', () => {
  const input = [
    { signature: 'sig_000000000000000b', template: 'ECONNREFUSED 127.0.0.1:<port>', count: 3, lastSeen: '2026-12-06T10:00:00.000Z', slots: ['s2', 's1'] },
    { signature: 'sig_000000000000000a', template: 'ENOSPC: no space left on device', count: 3, lastSeen: '2026-12-06T10:00:00.000Z', slots: ['s1'] },
    { signature: 'sig_000000000000000c', template: 'HTTP 429 rate limit exceeded', count: 3, lastSeen: '2026-12-06T12:00:00.000Z', slots: ['s3'] },
    { signature: 'sig_000000000000000d', template: 'worker_working_timeout after <ms>', count: 5, lastSeen: '2026-12-05T08:00:00.000Z', slots: ['s1', 's4'] },
    { signature: 'sig_000000000000000e', template: 'one-off transient glitch', count: 1, lastSeen: '2026-12-06T23:00:00.000Z', slots: ['s1'] },
    { signature: 'sig_000000000000000f', template: 'scope_fence_violation on <path>', count: 2, lastSeen: null, slots: ['s2'] },
  ];

  const ranked = rankFrictionToGuardCandidates(input, { minCount: 2, limit: 4 });
  assert.deepEqual(
    ranked.map(c => c.signature),
    [
      'sig_000000000000000d', // count 5
      'sig_000000000000000c', // count 3, newer lastSeen (12:00)
      'sig_000000000000000a', // count 3, 10:00, sig_...a < sig_...b
      'sig_000000000000000b', // count 3, 10:00, sig_...b
    ],
  );

  assert.equal(ranked[0].suggestedAction, 'add_timeout_and_retry_guard');
  assert.equal(ranked[1].suggestedAction, 'add_provider_fallback_or_backoff_guard');
  assert.equal(ranked[2].suggestedAction, 'add_preflight_resource_guard');
  assert.equal(ranked[3].suggestedAction, 'add_transient_network_retry_guard');
  assert.deepEqual(ranked[3].slots, ['s1', 's2']);
  assert.match(ranked[0].summary, /5x/);

  // Reversing input order produces identical output.
  assert.deepEqual(
    rankFrictionToGuardCandidates([...input].reverse(), { minCount: 2, limit: 4 }),
    ranked,
  );

  // Fail closed on invalid arguments.
  assert.throws(() => rankFrictionToGuardCandidates('bad'), /invalid_signatures/);
  assert.throws(() => rankFrictionToGuardCandidates([], { minCount: 0 }), /invalid_min_count/);
  assert.throws(() => rankFrictionToGuardCandidates([], { limit: -1 }), /invalid_limit/);
});

test('CLI --json --state-root scans state root read-only, redacts secrets, and fails closed on symlink escapes', t => {
  const root = mkdtempSync(join(tmpdir(), 'df-watchdog-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const slot1Dir = join(root, 'daemon-state-s1');
  const slot2Dir = join(root, 'daemon-state-s2');
  mkdirSync(slot1Dir);
  mkdirSync(slot2Dir);

  const f1 = join(slot1Dir, 'daemon.jsonl');
  const f2 = join(slot2Dir, 'telemetry.jsonl');
  const f3 = join(root, 'daemon-s3.log');

  const c1 = JSON.stringify({ ts: '2026-12-06T10:00:00Z', level: 'error', message: 'HTTP 503 upstream unavailable sk-supersecret12345' }) + '\n';
  const c2 = JSON.stringify({ schema: 1, kind: 'attempt_summary', outcome: 'hold', open: false, reason: 'scope_fence_violation', ended_at: '2026-12-06T11:00:00Z' }) + '\n';
  const cliGhTok = ['ghp', 'anotherSecretToken123'].join('_');
  const c3 = [
    '2026-12-06T12:00:00Z ERROR HTTP 503 upstream unavailable sk-othersecret99999',
    `2026-12-06T13:00:00Z ERROR HTTP 503 upstream unavailable ${cliGhTok}`,
  ].join('\n') + '\n';

  writeFileSync(f1, c1);
  writeFileSync(f2, c2);
  writeFileSync(f3, c3);

  const beforeEntries = readdirSync(root).sort();
  const stdout = execFileSync(process.execPath, [
    cliPath, '--json', '--state-root', root, '--now', '2026-12-07T00:00:00Z',
  ], { encoding: 'utf8' });

  // Read-only verification: nothing written or altered.
  assert.deepEqual(readdirSync(root).sort(), beforeEntries);
  assert.equal(readFileSync(f1, 'utf8'), c1);
  assert.equal(readFileSync(f2, 'utf8'), c2);
  assert.equal(readFileSync(f3, 'utf8'), c3);

  const report = JSON.parse(stdout);
  assert.equal(report.schema, 'df-error-watchdog.v1');
  assert.equal(report.readOnly, true);
  assert.equal(report.sourcesScanned, 3);
  assert.equal(report.matchedLines, 4);
  assert.equal(report.candidates.length, 1);
  assert.equal(report.candidates[0].count, 3);
  assert.deepEqual(report.candidates[0].slots, ['s1', 's3']);
  assert.doesNotMatch(stdout, /supersecret12345|othersecret99999|anotherSecretToken123/);

  // Symlink escape inside state-root must fail closed.
  const outside = mkdtempSync(join(tmpdir(), 'df-watchdog-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const outsideFile = join(outside, 'secret.log');
  writeFileSync(outsideFile, '2026-12-06T10:00:00Z ERROR leaked\n');
  symlinkSync(outsideFile, join(root, 'escape.log'));

  const badRun = spawnSync(process.execPath, [cliPath, '--json', '--state-root', root], { encoding: 'utf8' });
  assert.notEqual(badRun.status, 0);
  assert.equal(badRun.stdout, '');
  assert.match(badRun.stderr, /symlink/i);

  // Missing --state-root fails closed.
  const noArg = spawnSync(process.execPath, [cliPath, '--json'], { encoding: 'utf8' });
  assert.notEqual(noArg.status, 0);

  // Symlink as --state-root itself fails closed.
  const linkedRoot = join(outside, 'linked-root');
  symlinkSync(outside, linkedRoot);
  const badRoot = spawnSync(process.execPath, [cliPath, '--json', '--state-root', linkedRoot], { encoding: 'utf8' });
  assert.notEqual(badRoot.status, 0);
  assert.match(badRoot.stderr, /symlink/i);
});

test('collectErrorSignatures bounds overlong lines, preserves async/sync parity, and supports text CLI output', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'df-watchdog-edge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const logFile = join(dir, 'daemon-slot4.log');
  const hugeLine = `2026-12-06T10:00:00Z ERROR oversized payload ${'A'.repeat(100_000)}`;
  const secondLine = '2026-12-06T10:01:00Z ERROR ETIMEDOUT connecting to 127.0.0.1:45555 after 900ms';
  const thirdLine = '2026-12-06T10:02:00Z ERROR ETIMEDOUT connecting to 127.0.0.1:46666 after 1200ms';
  writeFileSync(logFile, [hugeLine, secondLine, thirdLine].join('\n') + '\n');

  const opts = { sources: [logFile], sinceMs: 0, nowMs: Date.parse('2026-12-07T00:00:00Z') };
  const asyncRes = await collectErrorSignatures(opts);
  const syncRes = collectErrorSignaturesSync(opts);
  assert.deepEqual(syncRes, asyncRes);
  assert.equal(asyncRes.totalLines, 3);
  assert.equal(asyncRes.matchedLines, 3);
  assert.equal(asyncRes.signatures[0].count, 2);
  assert.deepEqual(asyncRes.signatures[0].slots, ['s4']);
  assert.ok(asyncRes.signatures[1].template.length <= 500);

  // Inverted time window fails closed.
  await assert.rejects(() => collectErrorSignatures({ sources: [], sinceMs: 2000, nowMs: 1000 }), /invalid_time_window/);

  // Non-JSON text digest CLI mode and --help succeed read-only.
  const textOut = execFileSync(process.execPath, [cliPath, '--state-root', dir, '--now', '2026-12-07T00:00:00Z'], { encoding: 'utf8' });
  assert.match(textOut, /Error Signature Watchdog/);
  assert.match(textOut, /add_timeout_and_retry_guard/);

  const helpOut = execFileSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8' });
  assert.match(helpOut, /--state-root DIR/);
});

test('L2 P0 #2: redactSecrets redacts multiline truncated PEM, HTTP Basic/URL creds, colon KV, AWS AKIA, and escaped JSON quotes', () => {
  const privBegin = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ');
  const truncPem = `${privBegin}\nMIIEvQIBADANBgkqhkiG9w0\nSECONDLINEOFSECRETKEY`;
  const rPem = redactSecrets(truncPem);
  assert.equal(rPem, '<redacted_pem>');
  assert.equal(rPem.includes('MIIEvQIBADANBgkqhkiG9w0'), false);
  assert.equal(rPem.includes('SECONDLINEOFSECRETKEY'), false);

  const rBasic = redactSecrets('Authorization: Basic dXNlcjpzZWNyZXQ=');
  assert.equal(rBasic, 'Authorization: Basic <redacted>');
  assert.equal(rBasic.includes('dXNlcjpzZWNyZXQ='), false);

  const rToken = redactSecrets('Authorization: Token tok_secret_42');
  assert.equal(rToken, 'Authorization: Token <redacted>');

  const rDigest = redactSecrets('Authorization: Digest opaque_digest_secret');
  assert.equal(rDigest, 'Authorization: Digest <redacted>');

  const akia = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
  const rAws = redactSecrets(`Authorization: AWS4-HMAC-SHA256 Credential=${akia}/20261207/us-east-1/s3/aws4_request`);
  assert.equal(rAws.includes(akia), false);
  assert.match(rAws, /Authorization: AWS4-HMAC-SHA256 <redacted>/);

  const rUrl = redactSecrets('fetch failed: https://admin:s3cr3tPass@internal.local/api');
  assert.equal(rUrl, 'fetch failed: https://admin:<redacted>@internal.local/api');
  assert.equal(rUrl.includes('s3cr3tPass'), false);

  const rHeader = redactSecrets('x-api-key: live_secret_999');
  assert.equal(rHeader, 'x-api-key: <redacted>');
  assert.equal(rHeader.includes('live_secret_999'), false);

  const rPass = redactSecrets('password: my_secret_pass');
  assert.equal(rPass, 'password: <redacted>');
  assert.equal(rPass.includes('my_secret_pass'), false);

  const rJson = redactSecrets('{"api_key":"part1\\"part2_real_secret"}');
  assert.equal(rJson, '{"api_key":"<redacted>"}');
  assert.equal(rJson.includes('part1'), false);
  assert.equal(rJson.includes('part2_real_secret'), false);

  const rAkia = redactSecrets(`aws error for ${akia}`);
  assert.equal(rAkia, 'aws error for <redacted>');
});

test('L2 P1 #4: redactSecrets executes in linear time on adversarial ReDoS payloads', () => {
  const repeatedHyphens = 'error: ' + 'a-'.repeat(30_000);
  const repeatedBegin = '-----BEGIN A-----'.repeat(3_500);
  const repeatedBeginOneEnd = '-----BEGIN A-----'.repeat(3_500) + '-----END A-----';

  const t0 = performance.now();
  const out1 = redactSecrets(repeatedHyphens);
  const out2 = redactSecrets(repeatedBegin);
  const out3 = redactSecrets(repeatedBeginOneEnd);
  const elapsedMs = performance.now() - t0;

  assert.equal(out1.length, repeatedHyphens.length);
  assert.equal(out2.includes('-----BEGIN'), false);
  assert.equal(out3, '<redacted_pem>');
  assert.ok(elapsedMs < 500, `expected linear redaction (< 500ms), got ${elapsedMs.toFixed(1)}ms`);
});

test('L2 P1 #9 and P2 #12: FIFO rejects immediately with O_NONBLOCK, byte ceiling bounds newline-free files, groups are capped, and slots are sanitized', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'df-watchdog-harden-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. FIFO rejected immediately without hanging (async and sync)
  const fifoPath = join(dir, 'pipe.fifo');
  execFileSync('mkfifo', [fifoPath]);
  await assert.rejects(
    () => collectErrorSignatures({ sources: [fifoPath] }),
    /not_regular_file/,
  );
  assert.throws(
    () => collectErrorSignaturesSync({ sources: [fifoPath] }),
    /not_regular_file/,
  );

  // 2. Newline-free large file stops at maxBytesPerSource (async and sync parity)
  const noNlFile = join(dir, 'nonl.log');
  writeFileSync(noNlFile, 'ERROR ' + 'X'.repeat(256 * 1024));
  const boundedAsync = await collectErrorSignatures({
    sources: [noNlFile],
    maxBytesPerSource: 16 * 1024,
  });
  const boundedSync = collectErrorSignaturesSync({
    sources: [noNlFile],
    maxBytesPerSource: 16 * 1024,
  });
  assert.deepEqual(boundedSync, boundedAsync);
  assert.equal(boundedAsync.totalLines, 1);
  assert.equal(boundedAsync.matchedLines, 1);
  await assert.rejects(
    () => collectErrorSignatures({ sources: [], maxBytesPerSource: 0 }),
    /invalid_max_bytes_per_source/,
  );

  // 3. Unique signature map is capped by maxUniqueSignatures across sources
  const manyLines = Array.from({ length: 40 }, (_, i) => `2026-12-06T10:00:00Z ERROR unique_kind_${i}`);
  const capped = await collectErrorSignatures({
    sources: [{ lines: manyLines.slice(0, 20) }, { lines: manyLines.slice(20) }],
    maxUniqueSignatures: 10,
    nowMs: Date.parse('2026-12-07T00:00:00Z'),
  });
  assert.equal(capped.signatures.length, 10);
  await assert.rejects(
    () => collectErrorSignatures({ sources: [], maxUniqueSignatures: 0 }),
    /invalid_max_unique_signatures/,
  );

  // 4. Slot values are stripped of control chars and redacted
  const slotDirty = await collectErrorSignatures({
    sources: [{
      lines: [
        JSON.stringify({
          ts: '2026-12-06T10:00:00Z',
          level: 'error',
          slot: '\x1b[31mtoken=slotSecret99\x1b[0m',
          message: 'ECONNREFUSED 127.0.0.1:4100',
        }),
      ],
    }],
    nowMs: Date.parse('2026-12-07T00:00:00Z'),
  });
  assert.equal(slotDirty.signatures.length, 1);
  assert.equal(slotDirty.signatures[0].slots.length, 1);
  assert.doesNotMatch(slotDirty.signatures[0].slots[0], /\x1b|slotSecret99/);
  assert.match(slotDirty.signatures[0].slots[0], /token=<redacted>/);
});
