import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../telegram-bridge/store.mjs';
import { kernelHit } from './test-fixtures.mjs';

async function contract(path) {
  try {
    return await import(path);
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') assert.fail(`missing security-watch contract module ${path}`);
    throw error;
  }
}

function alertFinding(overrides = {}) {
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
    evidence: ['ens4 IPv6 enabled', 'nf_conntrack loaded'],
    mitigations: [],
    checkCommands: ['uname -r', 'ip -6 addr show dev ens4'],
    mitigationPlan: {
      draftOnly: true,
      executable: false,
      steps: [{
        description: 'Disable IPv6 on ens4 until patched',
        command: 'sudo sysctl -w net.ipv6.conf.ens4.disable_ipv6=1',
        rollback: 'sudo sysctl -w net.ipv6.conf.ens4.disable_ipv6=0',
      }],
    },
    advisory: kernelHit().advisory,
    transition: { from: null, to: 'EXPLOITABLE_NOW' },
    ...overrides,
  };
}

test('formatter is quiet-by-default for empty, non-actionable, null, and undefined alert input', async () => {
  const { formatSecurityAlertCard, formatSecurityAlertMessages } = await contract('./alert-formatter.mjs');
  assert.equal(formatSecurityAlertCard([]), null);
  assert.equal(formatSecurityAlertCard(null), null);
  assert.equal(formatSecurityAlertCard(undefined), null);
  assert.equal(formatSecurityAlertCard([alertFinding({ exposureState: 'NOT_APPLICABLE' })]), null);
  assert.deepEqual(formatSecurityAlertMessages([]), []);
  assert.deepEqual(formatSecurityAlertMessages([alertFinding({ exposureState: 'NOT_APPLICABLE' })]), []);
});

test('one concise loud #Alerts card carries CVE, CVSS, hosts, state, verification, mitigation, and rollback', async () => {
  const { formatSecurityAlertCard, formatSecurityAlertMessages } = await contract('./alert-formatter.mjs');
  const card = formatSecurityAlertCard([alertFinding()]);
  assert.equal(typeof card, 'string');
  assert.match(card, /^#Alerts · URGENT FLEET SECURITY RADAR/);
  assert.match(card, /CVE-2026-139281/);
  assert.match(card, /CVSS 9\.1/);
  assert.match(card, /EXPLOITABLE_NOW/);
  assert.match(card, /Host: fleet-a/);
  assert.match(card, /Verify: ip -6 addr show dev ens4/);
  assert.match(card, /Mitigation draft \(not executed\):/);
  assert.match(card, /Rollback: sudo sysctl -w net\.ipv6\.conf\.ens4\.disable_ipv6=0/);
  assert.match(card, /DATA_ONLY/);
  assert.equal(card.length < 3900, true);
  assert.deepEqual(formatSecurityAlertMessages([alertFinding()]), [card]);
});

test('Telegram bridge hook emits zero outbox rows when quiet and one loud escaped message when actionable', async t => {
  const { formatSecurityAlertCard } = await contract('./alert-formatter.mjs');
  const { enqueueSecurityAlertCard } = await contract('../telegram-bridge/security-alerts.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'security-telegram-hook-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openStore(join(dir, 'telegram.db'), { botId: '12345', ownerId: 42, groupChatId: -10042 });
  t.after(() => store.close());
  assert.equal(enqueueSecurityAlertCard(store, null, { chatId: 42 }), 0);
  assert.equal(store.nextOutbox(), null);
  const hostile = alertFinding({
    advisory: { ...kernelHit().advisory, title: '<script>alert(1)</script> CVE-2026-139281 **override**' },
    evidence: ['<img src=x onerror=alert(1)>'],
  });
  const card = formatSecurityAlertCard([hostile]);
  assert.equal(enqueueSecurityAlertCard(store, card, { chatId: 42, jobKey: 'test-alert' }), 1);
  const job = store.nextOutbox();
  assert.equal(job.method, 'sendMessage');
  assert.equal(job.params.disable_notification, undefined);
  assert.equal(job.params.text.includes('<script>'), false);
  assert.equal(job.params.text.includes('&lt;script&gt;'), true);
  assert.equal(job.params.text.includes('<img'), false);
  assert.equal(job.params.text.includes('&lt;img'), true);
  assert.equal(job.params.parse_mode, 'HTML');
});

test('bridge hook validates targets and card input fail-closed', async t => {
  const { enqueueSecurityAlertCard } = await contract('../telegram-bridge/security-alerts.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'security-telegram-hook-validation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openStore(join(dir, 'telegram.db'), { botId: '12345', ownerId: 42, groupChatId: null });
  t.after(() => store.close());
  assert.throws(() => enqueueSecurityAlertCard(store, 'x', { chatId: 43 }), /not allowed|unauthorized/);
  assert.throws(() => enqueueSecurityAlertCard(store, 42, { chatId: 42 }), /card/);
  assert.equal(enqueueSecurityAlertCard(store, '', { chatId: 42 }), 0);
});
