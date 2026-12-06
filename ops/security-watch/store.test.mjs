import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function contract(path) {
  try {
    return await import(path);
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') assert.fail(`missing security-watch contract module ${path}`);
    throw error;
  }
}

function finding(overrides = {}) {
  return {
    schema: 'df-security-exposure-finding.v1',
    trustBoundary: 'DATA_ONLY',
    executable: false,
    cveId: 'CVE-2026-139281',
    hostId: 'fleet-a',
    component: 'linux-image-gcp',
    installedVersion: '7.0.0-1018-gcp',
    fixedVersion: null,
    cvss: 9.1,
    kev: false,
    exposureState: 'EXPLOITABLE_NOW',
    reasons: ['external IPv6 and nf_conntrack are present'],
    evidence: ['ens4 IPv6 enabled'],
    mitigations: [],
    checkCommands: ['uname -r'],
    mitigationPlan: { draftOnly: true, executable: false, steps: [] },
    ...overrides,
  };
}

test('SQLite dedupe fires once for a new CVE-host-state and suppresses exact repeats', async t => {
  const { openSecurityAlertStore } = await contract('./store.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'security-alert-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openSecurityAlertStore(join(dir, 'alerts.db'));
  t.after(() => store.close());
  const first = store.recordFindings({ findings: [finding()], now: '2026-12-05T00:00:00.000Z' });
  assert.equal(first.alerts.length, 1);
  assert.equal(first.alerts[0].transition.from, null);
  assert.equal(first.alerts[0].transition.to, 'EXPLOITABLE_NOW');
  assert.equal(first.duplicateCount, 0);
  const repeat = store.recordFindings({ findings: [finding()], now: '2026-12-05T00:01:00.000Z' });
  assert.equal(repeat.alerts.length, 0);
  assert.equal(repeat.duplicateCount, 1);
  assert.equal(store.listSeen().length, 1);
  assert.equal(store.listSeen()[0].cve_id, 'CVE-2026-139281');
  assert.equal(store.currentState('CVE-2026-139281', 'fleet-a'), 'EXPLOITABLE_NOW');
});

test('state transition re-alerts when a patch appears and repeated patched state stays quiet', async () => {
  const { openSecurityAlertStore } = await contract('./store.mjs');
  const store = openSecurityAlertStore(':memory:');
  const initial = store.recordFindings({ findings: [finding({ exposureState: 'MITIGATED_WAIT_PATCH' })], now: '2026-12-05T00:00:00.000Z' });
  assert.equal(initial.alerts.length, 1);
  const patched = finding({
    exposureState: 'PATCH_AVAILABLE_REBOOT_NEEDED',
    fixedVersion: '7.0.0-1019-gcp',
    reasons: ['Ubuntu published fixed kernel 7.0.0-1019-gcp'],
  });
  const transition = store.recordFindings({ findings: [patched], now: '2026-12-05T01:00:00.000Z' });
  assert.equal(transition.alerts.length, 1);
  assert.equal(transition.alerts[0].transition.from, 'MITIGATED_WAIT_PATCH');
  assert.equal(transition.alerts[0].transition.to, 'PATCH_AVAILABLE_REBOOT_NEEDED');
  const repeat = store.recordFindings({ findings: [patched], now: '2026-12-05T01:05:00.000Z' });
  assert.equal(repeat.alerts.length, 0);
  assert.equal(store.listSeen().length, 2);
  store.close();
});

test('transitions are tracked per CVE and host, not globally', async () => {
  const { openSecurityAlertStore } = await contract('./store.mjs');
  const store = openSecurityAlertStore(':memory:');
  const result = store.recordFindings({
    findings: [finding(), finding({ hostId: 'fleet-b' }), finding({ cveId: 'CVE-2026-100001' })],
    now: '2026-12-05T00:00:00.000Z',
  });
  assert.equal(result.alerts.length, 3);
  const repeat = store.recordFindings({
    findings: [finding(), finding({ hostId: 'fleet-b' }), finding({ cveId: 'CVE-2026-100001' })],
    now: '2026-12-05T00:10:00.000Z',
  });
  assert.equal(repeat.alerts.length, 0);
  assert.equal(store.listSeen().length, 3);
  store.close();
});

test('returning to a prior state is still a state transition even though the tuple was historically seen', async () => {
  const { openSecurityAlertStore } = await contract('./store.mjs');
  const store = openSecurityAlertStore(':memory:');
  store.recordFindings({ findings: [finding({ exposureState: 'MITIGATED_WAIT_PATCH' })], now: '2026-12-05T00:00:00.000Z' });
  store.recordFindings({ findings: [finding({ exposureState: 'PATCH_AVAILABLE_REBOOT_NEEDED' })], now: '2026-12-05T01:00:00.000Z' });
  const rollback = store.recordFindings({ findings: [finding({ exposureState: 'MITIGATED_WAIT_PATCH' })], now: '2026-12-05T02:00:00.000Z' });
  assert.equal(rollback.alerts.length, 1);
  assert.equal(rollback.alerts[0].transition.from, 'PATCH_AVAILABLE_REBOOT_NEEDED');
  assert.equal(rollback.alerts[0].transition.to, 'MITIGATED_WAIT_PATCH');
  store.close();
});

test('not-applicable states update current state quietly and malformed batches write nothing', async () => {
  const { openSecurityAlertStore } = await contract('./store.mjs');
  const store = openSecurityAlertStore(':memory:');
  const quiet = store.recordFindings({ findings: [finding({ exposureState: 'NOT_APPLICABLE' })], now: '2026-12-05T00:00:00.000Z' });
  assert.equal(quiet.alerts.length, 0);
  assert.equal(store.currentState('CVE-2026-139281', 'fleet-a'), 'NOT_APPLICABLE');
  assert.equal(store.listSeen().length, 1);
  assert.throws(() => store.recordFindings({ findings: [finding({ cveId: 'bad' })], now: '2026-12-05T01:00:00.000Z' }), /security_alert_invalid/);
  assert.equal(store.listSeen().length, 1);
  assert.deepEqual(store.recordFindings({ findings: [], now: '2026-12-05T01:00:00.000Z' }), { alerts: [], duplicateCount: 0, suppressedCount: 0 });
  store.close();
});
