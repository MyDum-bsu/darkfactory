import test from 'node:test';
import assert from 'node:assert/strict';

async function contract(path) {
  try {
    return await import(path);
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') assert.fail(`missing security-watch contract module ${path}`);
    throw error;
  }
}

const fixtureOutputs = {
  'uname -r': '7.0.0-1018-gcp\n',
  'cat /etc/os-release': 'PRETTY_NAME="Ubuntu 24.04.2 LTS"\nID=ubuntu\nVERSION_ID="24.04"\nUBUNTU_CODENAME=noble\n',
  'dpkg-query -W -f=${Package}\\t${Version}\\n': [
    'linux-image-gcp\t7.0.0-1018.20',
    'docker-ce\t28.1.1-1',
    'openssh-server\t1:9.8p1-4',
    'tailscale\t1.82.0',
    'sqlite3\t3.45.1-1',
    '',
  ].join('\n'),
  'node --version': 'v24.4.1\n',
  'ip -json address show': JSON.stringify([
    { ifname: 'lo', addr_info: [{ family: 'inet', local: '127.0.0.1' }, { family: 'inet6', local: '::1' }] },
    { ifname: 'ens4', addr_info: [{ family: 'inet', local: '10.128.0.8' }, { family: 'inet6', local: '2600:1900:4000:1::8' }] },
    { ifname: 'tailscale0', addr_info: [{ family: 'inet', local: '100.64.0.8' }, { family: 'inet6', local: 'fd7a:115c:a1e0::8' }] },
  ]),
  'ss -H -lntup': [
    'tcp LISTEN 0 128 127.0.0.1:8080 0.0.0.0:* users:(("node",pid=100,fd=20))',
    'tcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=200,fd=3))',
    'tcp LISTEN 0 128 *:9443 0.0.0.0:* users:(("legacy",pid=201,fd=4))',
    'tcp LISTEN 0 128 [fd7a:115c:a1e0::8]:18765 [::]:* users:(("tailscaled",pid=300,fd=12))',
    'udp UNCONN 0 0 127.0.0.1:53 0.0.0.0:* users:(("resolved",pid=400,fd=12))',
    '',
  ].join('\n'),
  lsmod: 'Module Size Used by\nnf_conntrack 172032 1\nxfrm_user 53248 0\n',
};

function runnerFixture() {
  const calls = [];
  const runner = async (command, args = []) => {
    const key = [command, ...args].join(' ');
    calls.push(key);
    if (!(key in fixtureOutputs)) {
      const error = new Error(`missing fixture ${key}`);
      error.code = 'ENOENT';
      throw error;
    }
    return { stdout: fixtureOutputs[key], stderr: '' };
  };
  return { runner, calls };
}

test('fleet inventory collection is offline, dependency-injected, read-only, and normalized', async () => {
  const { collectFleetInventory, normalizeInventory, INVENTORY_SCHEMA } = await contract('./inventory.mjs');
  const { runner, calls } = runnerFixture();
  const inventory = await collectFleetInventory({
    hosts: [{ id: 'fleet-a', sshTarget: 'fleet-a.internal' }],
    runner,
    now: () => '2026-12-05T00:00:00.000Z',
  });
  assert.equal(inventory.schema, INVENTORY_SCHEMA);
  assert.equal(inventory.collectedAt, '2026-12-05T00:00:00.000Z');
  assert.equal(inventory.hosts.length, 1);
  const host = inventory.hosts[0];
  assert.equal(host.hostId, 'fleet-a');
  assert.equal(host.kernelVersion, '7.0.0-1018-gcp');
  assert.deepEqual(host.osRelease, { id: 'ubuntu', versionId: '24.04', prettyName: 'Ubuntu 24.04.2 LTS', codename: 'noble' });
  assert.equal(host.packages['linux-image-gcp'], '7.0.0-1018.20');
  assert.equal(host.packages.nodejs, '24.4.1');
  assert.equal(host.interfaces.find(row => row.name === 'ens4').ipv6Enabled, true);
  assert.equal(host.interfaces.find(row => row.name === 'tailscale0').ipv6Enabled, true);
  assert.equal(host.interfaces.find(row => row.name === 'ens4').addresses.some(row => row.scope === 'public'), true);
  assert.equal(host.interfaces.find(row => row.name === 'tailscale0').addresses.every(row => row.scope === 'tailscale'), true);
  assert.deepEqual(host.listeners.map(row => [row.protocol, row.address, row.port, row.scope]), [
    ['tcp', '127.0.0.1', 8080, 'loopback'],
    ['tcp', '0.0.0.0', 22, 'public'],
    ['tcp', '*', 9443, 'public'],
    ['tcp', 'fd7a:115c:a1e0::8', 18765, 'tailscale'],
    ['udp', '127.0.0.1', 53, 'loopback'],
  ]);
  assert.ok(host.kernelModules.includes('nf_conntrack'));
  assert.ok(calls.every(line => !line.includes('rm ') && !line.includes('sudo')));
  assert.deepEqual(normalizeInventory(inventory), inventory);
  const repeat = await collectFleetInventory({ hosts: [{ id: 'fleet-a', sshTarget: 'fleet-a.internal' }], runner, now: () => '2026-12-05T00:00:00.000Z' });
  assert.deepEqual(repeat, inventory);
});

test('inventory validation is fail-closed for empty, malformed, duplicate, and unsafe topology rows', async () => {
  const { normalizeInventory } = await contract('./inventory.mjs');
  const valid = {
    schema: 'df-fleet-security-inventory.v1',
    collectedAt: '2026-12-05T00:00:00.000Z',
    hosts: [],
  };
  assert.deepEqual(normalizeInventory(valid), valid);
  assert.throws(() => normalizeInventory(null), /inventory_invalid/);
  assert.throws(() => normalizeInventory({ schema: valid.schema, collectedAt: 'not-a-date', hosts: [] }), /collectedAt/);
  const host = {
    hostId: 'fleet-a', kernelVersion: '7.0.0-1018-gcp', osRelease: { id: 'ubuntu', versionId: '24.04', prettyName: 'Ubuntu' },
    packages: {}, interfaces: [], listeners: [], kernelModules: [],
  };
  assert.deepEqual(normalizeInventory({ ...valid, hosts: [host] }).hosts[0].hostId, 'fleet-a');
  assert.throws(() => normalizeInventory({ ...valid, hosts: [host, host] }), /duplicate/);
  assert.throws(() => normalizeInventory({ ...valid, hosts: [{ ...host, hostId: 'bad host;rm' }] }), /hostId/);
  assert.throws(() => normalizeInventory({ ...valid, hosts: [{ ...host, listeners: [{ protocol: 'tcp', address: 'bad', port: 22 }] }] }), /listener/);
  assert.throws(() => normalizeInventory({ ...valid, hosts: [{ ...host, kernelModules: ['nf_conntrack; rm -rf /'] }] }), /kernelModules/);
});

test('default SSH runner validates targets and POSIX-quotes the remote command verbatim', async () => {
  const { createLocalCommandRunner } = await contract('./inventory.mjs');
  const invocations = [];
  const execFileImpl = async (command, args, options) => {
    invocations.push({ command, args, options });
    return { stdout: 'ok\n', stderr: '' };
  };
  const runner = createLocalCommandRunner({ execFileImpl });
  const format = '-f=${Package}\\t${Version}\\n';
  await runner('dpkg-query', ['-W', format], { host: { sshTarget: 'fleet-a.internal' } });
  assert.equal(invocations.length, 1);
  assert.equal(invocations[0].command, 'ssh');
  const separator = invocations[0].args.indexOf('--');
  assert.notEqual(separator, -1);
  assert.equal(invocations[0].args[separator + 1], 'fleet-a.internal');
  assert.equal(invocations[0].args[separator + 2], `dpkg-query '-W' '${format}'`);
  await assert.rejects(() => runner('uname', ['-r'], { host: { sshTarget: '-oProxyCommand=bad' } }), /sshTarget/);
  await assert.rejects(() => runner('uname', ['-r'], { host: { sshTarget: 'bad host' } }), /sshTarget/);
  await assert.rejects(() => runner('uname', ['-r'], { host: { sshTarget: '' } }), /sshTarget/);
});
