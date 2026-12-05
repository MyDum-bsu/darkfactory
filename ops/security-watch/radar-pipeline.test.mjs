import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { hostSnapshot, inventorySnapshot } from './test-fixtures.mjs';

async function contract(path) {
  try {
    return await import(path);
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') assert.fail(`missing security-watch contract module ${path}`);
    throw error;
  }
}

const usnBody = JSON.stringify({ notices: [{
  id: 'USN-7812-1',
  title: 'Linux kernel nf_conntrack IPv6 bypass',
  summary: 'nf_conntrack IPv6 bypass',
  published: '2026-12-01T00:00:00.000Z',
  cves: [{ id: 'CVE-2026-139281', cvss: 9.1 }],
  packages: [{ name: 'linux-image-gcp' }],
}] });

function watchlist() {
  return {
    schema: 'df-security-watchlist.v1',
    components: [{ id: 'linux-image-gcp', package: 'linux-image-gcp', aliases: ['kernel', 'linux-kernel'] }],
    feeds: [{ id: 'ubuntu-usn', type: 'ubuntu_usn_json', url: 'https://security.example/notices.json', trust: 'authoritative', component: 'linux-image-gcp' }],
    hintSources: [],
    hosts: [],
  };
}

test('starter security watchlist is closed, data-only, and tracks the real fleet stack and authoritative feeds', async () => {
  const { validateSecurityWatchlist } = await contract('./watchlist.mjs');
  let raw;
  try {
    raw = await readFile(new URL('../../config/security-watchlist.yaml', import.meta.url), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') assert.fail('missing config/security-watchlist.yaml contract artifact');
    throw error;
  }
  const config = validateSecurityWatchlist(parse(raw));
  assert.equal(config.schema, 'df-security-watchlist.v1');
  for (const component of ['linux-image-gcp', 'docker', 'node', 'tailscale', 'openssh', 'sqlite']) {
    assert.equal(config.components.some(row => row.id === component), true, component);
  }
  for (const feedType of ['ubuntu_usn_json', 'cisa_kev_json', 'nvd_json', 'node_security_json']) {
    assert.equal(config.feeds.some(row => row.type === feedType && row.trust === 'authoritative'), true, feedType);
  }
  assert.equal(config.hintSources.length >= 2, true);
  for (const hint of config.hintSources) {
    assert.equal(hint.trust, 'untrusted');
    assert.equal(hint.dataOnly, true);
    assert.equal(hint.executable, false);
    assert.equal(hint.type, 'telegram_public_html');
  }
});

test('watchlist validation rejects trusted Telegram hints, private feed URLs, unknown keys, and empty component aliases', async () => {
  const { validateSecurityWatchlist } = await contract('./watchlist.mjs');
  const valid = watchlist();
  assert.equal(validateSecurityWatchlist(valid).schema, valid.schema);
  assert.throws(() => validateSecurityWatchlist({ ...valid, schema: 'other' }), /watchlist_invalid/);
  assert.throws(() => validateSecurityWatchlist({ ...valid, feeds: [{ ...valid.feeds[0], url: 'https://192.168.1.5/feed' }] }), /security_ssrf_blocked|watchlist_invalid/);
  assert.throws(() => validateSecurityWatchlist({ ...valid, hintSources: [{ id: 'bad', type: 'telegram_public_html', url: 'https://t.me/s/x', trust: 'authoritative', dataOnly: true, executable: false }] }), /untrusted/);
  assert.throws(() => validateSecurityWatchlist({ ...valid, components: [{ id: 'x', package: 'x', aliases: [] }] }), /aliases/);
  assert.throws(() => validateSecurityWatchlist({ ...valid, feeds: [{ ...valid.feeds[0], unexpected: true }] }), /unknown/);
});

test('radar pipeline wires inventory, deterministic scout, verifier, dedupe store, formatter, and alert sink offline', async () => {
  const { runSecurityWatchRadar } = await contract('./pipeline.mjs');
  const { openSecurityAlertStore } = await contract('./store.mjs');
  const sent = [];
  const alertStore = openSecurityAlertStore(':memory:');
  const fetcher = async url => {
    assert.equal(url, 'https://security.example/notices.json');
    return { status: 200, ok: true, text: async () => usnBody };
  };
  const result = await runSecurityWatchRadar({
    watchlist: watchlist(),
    inventory: inventorySnapshot([hostSnapshot()]),
    fetcher,
    resolveHost: async () => ['93.184.216.34'],
    alertStore,
    alertSink: async card => { sent.push(card); },
    now: () => '2026-12-05T00:00:00.000Z',
  });
  assert.equal(result.hits.length, 1);
  assert.equal(result.findings[0].exposureState, 'EXPLOITABLE_NOW');
  assert.equal(result.alerts.length, 1);
  assert.equal(result.messages.length, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /#Alerts/);
  const repeat = await runSecurityWatchRadar({
    watchlist: watchlist(),
    inventory: inventorySnapshot([hostSnapshot()]),
    fetcher,
    resolveHost: async () => ['93.184.216.34'],
    alertStore,
    alertSink: async card => { sent.push(card); },
    now: () => '2026-12-05T00:05:00.000Z',
  });
  assert.equal(repeat.alerts.length, 0);
  assert.deepEqual(repeat.messages, []);
  assert.equal(sent.length, 1);
  alertStore.close();
});

test('radar pipeline produces no messages and no sink calls for a clean inventory with zero actionable matches', async () => {
  const { runSecurityWatchRadar } = await contract('./pipeline.mjs');
  const { openSecurityAlertStore } = await contract('./store.mjs');
  const alertStore = openSecurityAlertStore(':memory:');
  let calls = 0;
  const fetcher = async () => ({ status: 200, ok: true, text: async () => JSON.stringify({ notices: [] }) });
  const result = await runSecurityWatchRadar({
    watchlist: watchlist(),
    inventory: inventorySnapshot([hostSnapshot()]),
    fetcher,
    resolveHost: async () => ['93.184.216.34'],
    alertStore,
    alertSink: async () => { calls += 1; },
    now: () => '2026-12-05T00:00:00.000Z',
  });
  assert.deepEqual(result.hits, []);
  assert.deepEqual(result.alerts, []);
  assert.deepEqual(result.messages, []);
  assert.equal(result.card, null);
  assert.equal(calls, 0);
  alertStore.close();
});

test('Ubuntu patch publication still re-alerts when the CVE is outside the fresh-severity feed window', async () => {
  const { runSecurityWatchRadar } = await contract('./pipeline.mjs');
  const { openSecurityAlertStore } = await contract('./store.mjs');
  const alertStore = openSecurityAlertStore(':memory:');
  const fixedWithoutFreshCvss = JSON.stringify({ notices: [{
    id: 'USN-7812-1',
    title: 'Linux kernel nf_conntrack IPv6 bypass',
    summary: 'nf_conntrack IPv6 bypass fixed in the GCP kernel',
    published: '2026-12-05T00:00:00.000Z',
    cves_ids: ['CVE-2026-139281'],
    release_packages: { noble: [{ name: 'linux-image-gcp', version: '7.0.0-1019.20' }] },
  }] });
  let body = usnBody;
  const fetcher = async () => ({ status: 200, ok: true, text: async () => body });
  const options = {
    watchlist: watchlist(),
    inventory: inventorySnapshot([hostSnapshot()]),
    fetcher,
    resolveHost: async () => ['93.184.216.34'],
    alertStore,
    now: () => '2026-12-05T00:00:00.000Z',
  };
  const first = await runSecurityWatchRadar(options);
  assert.equal(first.alerts.length, 1);
  body = fixedWithoutFreshCvss;
  const second = await runSecurityWatchRadar({ ...options, now: () => '2026-12-05T01:00:00.000Z' });
  assert.equal(second.hits.length, 1);
  assert.equal(second.findings[0].exposureState, 'PATCH_AVAILABLE_REBOOT_NEEDED');
  assert.equal(second.alerts.length, 1);
  assert.equal(second.alerts[0].transition.from, 'EXPLOITABLE_NOW');
  assert.equal(second.alerts[0].transition.to, 'PATCH_AVAILABLE_REBOOT_NEEDED');
  alertStore.close();
});

test('end-to-end Ubuntu fixed versions resolve from package names to canonical watchlist components', async () => {
  const { runSecurityWatchRadar } = await contract('./pipeline.mjs');
  const { openSecurityAlertStore } = await contract('./store.mjs');
  const opensshWatchlist = {
    schema: 'df-security-watchlist.v1',
    components: [{ id: 'openssh', package: 'openssh-server', aliases: ['openssh', 'openssh-server', 'ssh'] }],
    feeds: [{ id: 'ubuntu-usn', type: 'ubuntu_usn_json', url: 'https://security.example/notices.json', trust: 'authoritative' }],
    hintSources: [],
    hosts: [],
  };
  const body = JSON.stringify({ notices: [{
    title: 'OpenSSH security update',
    summary: 'network vulnerability',
    cves: [{ id: 'CVE-2026-140001', cvss: 9.1 }],
    release_packages: { noble: [{ name: 'openssh-server', version: '1:9.8p1-5' }] },
  }] });
  const host = hostSnapshot({ packages: { 'openssh-server': '1:9.8p1-4' } });
  const alertStore = openSecurityAlertStore(':memory:');
  const result = await runSecurityWatchRadar({
    watchlist: opensshWatchlist,
    inventory: inventorySnapshot([host]),
    fetcher: async () => ({ status: 200, ok: true, text: async () => body }),
    resolveHost: async () => ['93.184.216.34'],
    alertStore,
    now: () => '2026-12-05T00:00:00.000Z',
  });
  assert.equal(result.hits.length, 1);
  assert.equal(result.hits[0].component, 'openssh');
  assert.equal(result.findings[0].fixedVersion, '1:9.8p1-5');
  assert.equal(result.findings[0].exposureState, 'PATCH_AVAILABLE_REBOOT_NEEDED');
  alertStore.close();
});
