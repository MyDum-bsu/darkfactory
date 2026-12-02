import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { canonicalAddress, compareSecurityState, isExposedAddress, isLoopbackAddress,
  isTailscaleAddress, parseProcNet, runSecurityWatch, validateBaseline } from './df-sec-watch.mjs';

const cli = fileURLToPath(new URL('./df-sec-watch.mjs', import.meta.url));
const sha256 = value => createHash('sha256').update(value).digest('hex');
const emptyBaseline = () => ({ schema: 'df-sec-baseline.v1', network: { publicListeners: [] }, ssh: { directories: [], files: [] },
  secrets: [], gitCanon: [], sqlite: [] });
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'df-sec-watch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const tcpHeader = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n';

test('proc parsing canonicalizes IPv4 and IPv6 and exposure excludes only loopback or Tailscale', () => {
  assert.equal(canonicalAddress('0:0:0:0:0:0:0:1'), '::1');
  assert.equal(canonicalAddress('fd7a:115c:a1e0:0:0:0:0:1'), 'fd7a:115c:a1e0::1');
  const parsed = parseProcNet({
    tcp4: tcpHeader + [
      '0: 0100007F:1F90 00000000:0000 0A',
      '1: 00000000:0016 00000000:0000 0A',
      '2: 8D40A8C0:0465 00000000:0000 0A',
      '3: 00000000:2328 00000000:0000 01',
    ].join('\n'),
    tcp6: tcpHeader + [
      '0: 00000000000000000000000001000000:1F90 00000000000000000000000000000000:0000 0A',
      '1: 00000000000000000000000000000000:1F91 00000000000000000000000000000000:0000 0A',
    ].join('\n'),
    udp4: tcpHeader + '0: 00000000:0035 00000000:0000 07\n1: 00000000:82F0 08080808:0035 07',
    udp6: '',
  });
  assert.deepEqual(parsed, [
    { protocol: 'tcp4', address: '0.0.0.0', port: 22 },
    { protocol: 'tcp4', address: '127.0.0.1', port: 8080 },
    { protocol: 'tcp4', address: '192.168.64.141', port: 1125 },
    { protocol: 'tcp6', address: '::1', port: 8080 },
    { protocol: 'tcp6', address: '::', port: 8081 },
    { protocol: 'udp4', address: '0.0.0.0', port: 53 },
  ]);
  const publicRows = parsed.filter(row => isExposedAddress(row.address));
  assert.deepEqual(publicRows.map(row => [row.protocol, row.address, row.port]), [
    ['tcp4', '0.0.0.0', 22], ['tcp4', '192.168.64.141', 1125], ['tcp6', '::', 8081], ['udp4', '0.0.0.0', 53],
  ]);
  assert.equal(isLoopbackAddress('127.255.0.1'), true);
  assert.equal(isLoopbackAddress('::ffff:7f00:1'), true);
  assert.equal(isTailscaleAddress('::ffff:6440:1'), true);
  assert.equal(isTailscaleAddress('100.64.0.1'), true);
  assert.equal(isTailscaleAddress('100.127.255.254'), true);
  assert.equal(isTailscaleAddress('100.63.255.255'), false);
  assert.equal(isTailscaleAddress('fd7a:115c:a1e0::1'), true);
  assert.equal(isExposedAddress('100.128.0.1'), true);
  const tailscale = parseProcNet({ tcp6: 'h\n0: 5C117AFD0000E0A1000000006AC52F55:494D 00000000000000000000000000000000:0000 0A' })[0];
  assert.deepEqual(tailscale, { protocol: 'tcp6', address: 'fd7a:115c:a1e0::552f:c56a', port: 18765 });
  assert.equal(isTailscaleAddress(tailscale.address), true);
});

test('empty minimal baseline is a valid deterministic no-drift watch', async () => {
  const procNet = { tcp4: '', tcp6: '', udp4: '', udp6: '' };
  const report = await runSecurityWatch({ baseline: emptyBaseline(), collectOptions: { procNet } });
  assert.equal(report.ok, true);
  assert.deepEqual(report.checked, { publicListeners: 0, sshFiles: 0, secrets: 0, gitCanon: 0, sqlite: 0 });
  assert.deepEqual(await runSecurityWatch({ baseline: emptyBaseline(), collectOptions: { procNet } }), report);
});

test('baseline validation is fail-closed for duplicates, weak secret modes, ports, and malformed hashes', () => {
  assert.deepEqual(validateBaseline(emptyBaseline()), emptyBaseline());
  const secret = { path: '/tmp/secret', sha256: sha256('x'), mode: '0600' };
  for (const [change, pattern] of [
    [{ network: { publicListeners: [{ protocol: 'tcp4', address: '0.0.0.0', port: 0 }] } }, /port/],
    [{ network: { publicListeners: [{ protocol: 'tcp4', address: '0.0.0.0', port: 65536 }] } }, /port/],
    [{ network: { publicListeners: [{ protocol: 'tcp4', address: '127.0.0.1', port: 22 }] } }, /outside loopback/],
    [{ network: { publicListeners: [{ protocol: 'tcp4', address: '100.64.0.1', port: 22 }] } }, /outside loopback/],
    [{ secrets: [{ ...secret, mode: '0640' }] }, /0600/],
    [{ secrets: [{ ...secret, sha256: 'abc' }] }, /sha-256/i],
    [{ secrets: [secret, secret] }, /duplicate/],
    [{ gitCanon: [{ name: 'CanonDelivery', path: '/tmp/repo', ref: 'HEAD', commit: 'z'.repeat(40) }] }, /commit/],
  ]) {
    const input = { ...emptyBaseline(), ...change };
    assert.throws(() => validateBaseline(input), pattern);
  }
  const once = validateBaseline({ ...emptyBaseline(), secrets: [secret] });
  assert.equal(once.secrets[0].mode, 0o600);
  assert.deepEqual(validateBaseline(once), once);
  for (const key of ['network', 'ssh', 'secrets', 'gitCanon', 'sqlite']) {
    const input = emptyBaseline();
    delete input[key];
    assert.throws(() => validateBaseline(input), new RegExp(key.replace(/[A-Z]/g, c => c.toLowerCase()), 'i'));
  }
  for (const ref of ['-evil', 'refs/heads/../main', 'refs/heads/main.lock..x', 'refs heads/main']) {
    assert.throws(() => validateBaseline({ ...emptyBaseline(), gitCanon: [{ name: 'CanonDelivery', path: '/tmp/repo', ref, commit: 'a'.repeat(40) }] }), /safe Git ref/);
  }
  assert.throws(() => validateBaseline({ ...emptyBaseline(), sqlite: [{ path: '/tmp/a.db' }, { path: '/tmp/a.db' }] }), /duplicate/);
  assert.throws(() => validateBaseline({ ...emptyBaseline(), ssh: { directories: [], files: [
    { path: '/tmp/id_ed25519', sha256: sha256('key'), mode: '0640' },
  ] } }), /private key.*0600/);
});

test('secret and SSH hashes drift without exposing values, exact 0600 is enforced, and repeated runs are identical', async t => {
  const root = await fixture(t);
  const sshDir = join(root, '.ssh');
  await mkdir(sshDir);
  const secretPath = join(root, '.env');
  const secretValue = 'TOKEN=super-secret-value';
  const configPath = join(sshDir, 'config');
  const privateKeyPath = join(sshDir, 'id_ed25519');
  const privateKeyValue = 'private-key-fixture';
  await writeFile(secretPath, secretValue, { mode: 0o600 });
  await writeFile(configPath, 'Host example\n', { mode: 0o600 });
  await writeFile(privateKeyPath, privateKeyValue, { mode: 0o600 });
  const baseline = { ...emptyBaseline(),
    ssh: { directories: [{ path: sshDir }], files: [
      { path: configPath, sha256: sha256('Host example\n'), mode: '0600' },
      { path: privateKeyPath, sha256: sha256(privateKeyValue) },
    ] },
    secrets: [{ path: secretPath, sha256: sha256(secretValue), mode: '0600' }] };
  const options = { collectOptions: { procNet: { tcp4: tcpHeader, tcp6: '', udp4: '', udp6: '' } } };
  const clean = await runSecurityWatch({ baseline, ...options });
  assert.equal(clean.ok, true);
  assert.deepEqual(await runSecurityWatch({ baseline, ...options }), clean);
  const serialized = JSON.stringify(clean);
  assert.equal(serialized.includes(secretValue), false);
  assert.equal(serialized.includes('super-secret-value'), false);

  await writeFile(secretPath, 'TOKEN=changed-secret', { mode: 0o600 });
  await chmod(configPath, 0o644);
  await chmod(privateKeyPath, 0o640);
  await writeFile(join(sshDir, 'id_ed25519.pub'), 'ssh-ed25519 unexpected\n');
  const drift = await runSecurityWatch({ baseline, ...options });
  assert.deepEqual(drift.alerts.map(row => row.type).sort(), ['secret_hash_drift', 'ssh_file_mode_drift', 'ssh_file_mode_drift', 'ssh_file_unexpected'].sort());
  assert.deepEqual(drift.alerts.filter(row => row.type === 'ssh_file_mode_drift').map(row => row.path).sort(), [configPath, privateKeyPath].sort());
  assert.equal(drift.observed.sshFiles.find(row => row.unexpected).sha256, undefined);
  assert.equal(JSON.stringify(drift).includes('changed-secret'), false);
});

test('a symlinked SSH inventory directory fails closed instead of scanning outside the canon', async t => {
  const root = await fixture(t);
  const real = join(root, 'real-ssh');
  const link = join(root, 'ssh-link');
  await mkdir(real);
  await symlink(real, link);
  const baseline = { ...emptyBaseline(), ssh: { directories: [{ path: link }], files: [] } };
  const report = await runSecurityWatch({ baseline, collectOptions: { procNet: { tcp4: '', tcp6: '', udp4: '', udp6: '' } } });
  assert.deepEqual(report.alerts.map(row => row.type), ['ssh_file_check_failed']);
  assert.match(report.alerts[0].error, /unsafe_directory_type/);
});

test('missing optional files are quiet while required missing files and symlinked secrets fail closed', async t => {
  const root = await fixture(t);
  const required = join(root, 'required.env');
  const optional = join(root, 'optional.token');
  const link = join(root, 'linked.env');
  const target = join(root, 'target.env');
  await writeFile(target, 'secret', { mode: 0o600 });
  await symlink(target, link);
  const baseline = { ...emptyBaseline(), secrets: [
    { path: required, sha256: sha256('missing'), mode: '0600' },
    { path: optional, sha256: sha256('missing'), mode: '0600', required: false },
    { path: link, sha256: sha256('secret'), mode: '0600' },
  ] };
  const report = await runSecurityWatch({ baseline, collectOptions: { procNet: { tcp4: '', tcp6: '', udp4: '', udp6: '' } } });
  assert.deepEqual(report.alerts.map(row => [row.type, row.path]), [
    ['secret_missing', required],
    ['secret_unsafe_type', link],
  ]);
});

test('network comparison reports unexpected and missing public listeners with boundary port preserved', () => {
  const baseline = { ...emptyBaseline(), network: { publicListeners: [
    { protocol: 'tcp4', address: '0.0.0.0', port: 22 },
    { protocol: 'udp6', address: '::', port: 65535 },
  ] } };
  const observed = { publicListeners: [
    { protocol: 'tcp4', address: '0.0.0.0', port: 22 },
    { protocol: 'tcp4', address: '192.0.2.10', port: 1 },
  ], sshFiles: [], secrets: [], gitCanon: [], sqlite: [], errors: [] };
  assert.deepEqual(compareSecurityState(baseline, observed), [
    { type: 'public_port_missing', severity: 'medium', expected: { protocol: 'udp6', address: '::', port: 65535 },
      message: 'baseline public listener is no longer present' },
    { type: 'public_port_unexpected', severity: 'high', observed: { protocol: 'tcp4', address: '192.0.2.10', port: 1 },
      message: 'listener is reachable outside loopback and Tailscale but absent from the baseline' },
  ]);
});

test('git canon commit, tree, and dirty worktree drift are typed and command arguments are exact', async () => {
  const commit = 'a'.repeat(40);
  const tree = 'b'.repeat(40);
  const calls = [];
  const baseline = { ...emptyBaseline(), gitCanon: [{ name: 'CanonDelivery', path: '/repo', ref: 'refs/heads/main', commit, tree, clean: true }] };
  const gitExec = async args => {
    calls.push(args);
    const command = args.at(-2) === '--verify' ? args.at(-1) : '';
    if (command.endsWith('^{commit}')) return `${'c'.repeat(40)}\n`;
    if (command.endsWith('^{tree}')) return `${tree}\n`;
    if (args.includes('status')) {
      assert.equal(args[2], '--no-optional-locks');
      return ' M ops/changed.mjs\n';
    }
    throw new Error(`unexpected git args ${args}`);
  };
  const report = await runSecurityWatch({ baseline, collectOptions: { procNet: { tcp4: '', tcp6: '', udp4: '', udp6: '' }, gitExec } });
  assert.deepEqual(calls.map(args => args.slice(0, 2)), [['-C', '/repo'], ['-C', '/repo'], ['-C', '/repo']]);
  assert.deepEqual(report.alerts.map(row => row.type), ['git_canon_commit_drift', 'git_canon_worktree_dirty']);
  const commitAlert = report.alerts.find(row => row.type === 'git_canon_commit_drift');
  assert.deepEqual(commitAlert.expected, { commit });
  assert.deepEqual(commitAlert.observed, { commit: 'c'.repeat(40) });

  const failing = await runSecurityWatch({ baseline, collectOptions: { procNet: { tcp4: '', tcp6: '', udp4: '', udp6: '' },
    gitExec: async () => { throw new Error('repository vanished'); } } });
  assert.deepEqual(failing.alerts.map(row => row.type), ['git_canon_check_failed']);
});

test('sqlite integrity uses PRAGMA integrity_check and reports invalid databases without stopping other checks', async t => {
  const root = await fixture(t);
  const dbPath = join(root, 'state.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE rows(value TEXT)');
  db.close();
  const badPath = join(root, 'bad.db');
  await writeFile(badPath, 'not a sqlite database');
  const baseline = { ...emptyBaseline(), sqlite: [{ path: dbPath }, { path: badPath }] };
  const procNet = { tcp4: '', tcp6: '', udp4: '', udp6: '' };
  const report = await runSecurityWatch({ baseline, collectOptions: { procNet } });
  assert.deepEqual(report.alerts.map(row => [row.type, row.path]), [['sqlite_integrity_check_failed', badPath]]);
  assert.equal(report.observed.sqlite.find(row => row.path === dbPath).integrity, 'ok');
  const goodOnly = await runSecurityWatch({ baseline: { ...emptyBaseline(), sqlite: [{ path: dbPath }] }, collectOptions: { procNet } });
  assert.equal(goodOnly.ok, true);
  assert.deepEqual(await runSecurityWatch({ baseline: { ...emptyBaseline(), sqlite: [{ path: dbPath }] }, collectOptions: { procNet } }), goodOnly);
});

test('CLI emits deterministic JSON, dry-run exits zero with drift, normal mode exits two, and input is unchanged', async t => {
  const root = await fixture(t);
  const secret = join(root, '.env');
  const value = 'TOKEN=cli-secret';
  await writeFile(secret, value, { mode: 0o640 });
  const baselinePath = join(root, 'sec-baseline.json');
  const baseline = { ...emptyBaseline(), secrets: [{ path: secret, sha256: sha256(value), mode: '0600' }] };
  await writeFile(baselinePath, JSON.stringify(baseline));
  const procNetDir = join(root, 'proc', 'net');
  await mkdir(procNetDir, { recursive: true });
  for (const name of ['tcp', 'tcp6', 'udp', 'udp6']) await writeFile(join(procNetDir, name), '');
  const before = await readFile(baselinePath);
  const common = [cli, '--baseline', baselinePath, '--proc-root', join(root, 'proc'), '--json'];
  const dry = spawnSync(process.execPath, [...common, '--dry-run'], { encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stderr);
  const report = JSON.parse(dry.stdout);
  assert.equal(report.dryRun, true);
  assert.deepEqual(report.alerts.map(row => row.type), ['secret_permissions_drift']);
  assert.equal(dry.stdout.includes('cli-secret'), false);
  assert.equal(dry.stderr.includes('cli-secret'), false);

  const normal = spawnSync(process.execPath, common, { encoding: 'utf8' });
  assert.equal(normal.status, 2);
  assert.deepEqual(JSON.parse(normal.stdout).alerts, report.alerts);
  assert.equal(execFileSync(process.execPath, [cli, '--baseline', baselinePath, '--proc-root', join(root, 'proc'), '--dry-run'], { encoding: 'utf8' }).trim(),
    'df-sec-watch: drift (1 alert) [dry-run]\nhigh secret_permissions_drift ' + secret);
  await chmod(secret, 0o600);
  const clean = spawnSync(process.execPath, common, { encoding: 'utf8' });
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(JSON.parse(clean.stdout).ok, true);
  assert.deepEqual(await readFile(baselinePath), before);
});
