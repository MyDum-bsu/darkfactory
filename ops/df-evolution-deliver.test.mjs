import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { deliverCanon } from './df-evolution-deliver.mjs';

const sha256 = content => createHash('sha256').update(content).digest('hex');
const candidateFiles = { 'AGENTS.md': 'agents', 'docs/thesaurus.md': 'thesaurus', 'skills/x/SKILL.md': 'skill' };
const hostNames = ['cloud-hub', 'cloud-worker', 'laptop'];

// In-memory host adapter: the offline stand-in for a remote canon checkout.
function memoryHost(log, initial = { 'AGENTS.md': 'old' }) {
  const state = { live: { ...initial } };
  const record = op => log.push(op);
  const adapter = {
    state,
    snapshot() { record('snapshot'); return JSON.stringify(state.live); },
    stage(files) { record('stage'); state.live = { ...files }; },
    verify() {
      record('verify');
      return Object.fromEntries(Object.entries(state.live).map(([path, content]) => [path, sha256(content)]));
    },
    rollback(snapshot) { record('rollback'); state.live = JSON.parse(snapshot); },
  };
  return adapter;
}

function fleet(log) {
  const hosts = {};
  for (const name of hostNames) {
    const hostLog = [];
    hosts[name] = memoryHost(hostLog);
    hosts[name].log = hostLog;
  }
  return hosts;
}

async function digestOf(files = candidateFiles) {
  const hosts = fleet([]);
  const probe = await deliverCanon({ candidateFiles: files, examReceipt: null, ownerApproval: null, hosts });
  return probe.candidateManifestSha256;
}

async function receipts(files = candidateFiles) {
  const digest = await digestOf(files);
  return { exam: { examPassed: true, rolledBack: false, hardStopFailures: [], candidateManifestSha256: digest },
    owner: { approved: true, candidateManifestSha256: digest }, digest };
}

test('a fully verified fleet delivery completes with every host byte-identical', async () => {
  const hosts = fleet([]);
  const { exam, owner, digest } = await receipts();
  const result = await deliverCanon({ candidateFiles, examReceipt: exam, ownerApproval: owner, hosts });
  assert.equal(result.schema, 'df-canon-delivery.v1');
  assert.equal(result.status, 'complete');
  assert.equal(result.candidateManifestSha256, digest);
  assert.deepEqual(result.hosts, hostNames);
  assert.deepEqual(result.matchedHosts, hostNames);
  assert.deepEqual(result.driftHosts, []);
  assert.equal(result.rollback.attempted, false);
  for (const name of hostNames) {
    assert.deepEqual(hosts[name].state.live, candidateFiles);
    assert.deepEqual(hosts[name].log, ['snapshot', 'stage', 'verify']);
  }
});

test('promotion is refused without a binding exam pass and owner approval, hosts untouched', async () => {
  const { exam, owner, digest } = await receipts();
  const other = '0'.repeat(64);
  const invalidExams = [null, undefined, {}, { ...exam, examPassed: false }, { ...exam, examPassed: 1 },
    { ...exam, rolledBack: true }, { ...exam, rolledBack: undefined }, { ...exam, hardStopFailures: ['case-1'] },
    { ...exam, hardStopFailures: null }, { ...exam, candidateManifestSha256: other },
    { ...exam, candidateManifestSha256: undefined }];
  for (const examReceipt of invalidExams) {
    const hosts = fleet([]);
    const result = await deliverCanon({ candidateFiles, examReceipt, ownerApproval: owner, hosts });
    assert.equal(result.status, 'refused', JSON.stringify(examReceipt));
    assert.equal(result.reason, 'exam_gate_not_passed');
    assert.equal(result.candidateManifestSha256, digest);
    for (const name of hostNames) assert.deepEqual(hosts[name].log, []);
  }
  const invalidOwners = [null, undefined, {}, { approved: false, candidateManifestSha256: digest },
    { approved: true, candidateManifestSha256: other }, { approved: true }];
  for (const ownerApproval of invalidOwners) {
    const hosts = fleet([]);
    const result = await deliverCanon({ candidateFiles, examReceipt: exam, ownerApproval, hosts });
    assert.equal(result.status, 'refused', JSON.stringify(ownerApproval));
    assert.equal(result.reason, 'owner_approval_missing');
    for (const name of hostNames) assert.deepEqual(hosts[name].log, []);
  }
});

test('drift on any host rolls back every host and never completes', async () => {
  const hosts = fleet([]);
  const { exam, owner } = await receipts();
  const originalVerify = hosts['cloud-worker'].verify;
  hosts['cloud-worker'].verify = () => ({ ...originalVerify(), 'AGENTS.md': '0'.repeat(64) });
  const result = await deliverCanon({ candidateFiles, examReceipt: exam, ownerApproval: owner, hosts });
  assert.equal(result.status, 'rolled_back');
  assert.deepEqual(result.driftHosts, ['cloud-worker']);
  assert.deepEqual(result.matchedHosts, ['cloud-hub', 'laptop']);
  assert.equal(result.rollback.attempted, true);
  assert.deepEqual(result.rollback.failedHosts, []);
  for (const name of hostNames) {
    assert.deepEqual(hosts[name].state.live, { 'AGENTS.md': 'old' });
    assert.deepEqual(hosts[name].log, ['snapshot', 'stage', 'verify', 'rollback']);
  }
});

test('added, dropped or mutated post-stage bytes count as drift', async () => {
  const { exam, owner } = await receipts();
  for (const corrupt of [
    verify => ({ ...verify(), 'skills/extra/SKILL.md': sha256('extra') }),
    verify => Object.fromEntries(Object.entries(verify()).filter(([path]) => path !== 'AGENTS.md')),
    verify => ({ ...verify(), 'docs/thesaurus.md': sha256('mutated') }),
  ]) {
    const hosts = fleet([]);
    const base = hosts.laptop.verify;
    hosts.laptop.verify = () => corrupt(base);
    const result = await deliverCanon({ candidateFiles, examReceipt: exam, ownerApproval: owner, hosts });
    assert.equal(result.status, 'rolled_back');
    assert.deepEqual(result.driftHosts, ['laptop']);
    assert.equal(hosts['cloud-hub'].log.filter(op => op === 'rollback').length, 1);
  }
});

test('a verify failure or stage failure rolls back all snapshotted hosts', async () => {
  const { exam, owner } = await receipts();
  const hosts = fleet([]);
  hosts['cloud-hub'].verify = () => { throw new Error('unreachable'); };
  const result = await deliverCanon({ candidateFiles, examReceipt: exam, ownerApproval: owner, hosts });
  assert.equal(result.status, 'rolled_back');
  assert.deepEqual(result.failedVerify, ['cloud-hub']);
  assert.equal(hosts.laptop.log.filter(op => op === 'rollback').length, 1);

  const second = fleet([]);
  second['cloud-worker'].stage = () => { throw new Error('disk full'); };
  const staged = await deliverCanon({ candidateFiles, examReceipt: exam, ownerApproval: owner, hosts: second });
  assert.equal(staged.status, 'rolled_back');
  assert.equal(staged.failure, 'stage_failed');
  // Snapshots precede any mutation, so even un-staged hosts are restored.
  for (const name of hostNames) assert.deepEqual(second[name].state.live, { 'AGENTS.md': 'old' });
  assert.equal(second.laptop.log.includes('verify'), false);
});

test('a rollback failure escalates the delivery to failed with the guilty hosts named', async () => {
  const hosts = fleet([]);
  const { exam, owner } = await receipts();
  hosts['cloud-worker'].verify = () => ({ 'AGENTS.md': '0'.repeat(64) });
  hosts.laptop.rollback = () => { throw new Error('ssh lost'); };
  const result = await deliverCanon({ candidateFiles, examReceipt: exam, ownerApproval: owner, hosts });
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.rollback.failedHosts, ['laptop']);
  assert.notEqual(result.status, 'complete');
});

test('misshapen invocations fail closed before any receipt check', async () => {
  const { exam, owner } = await receipts();
  for (const hosts of [null, [], {}, { 'cloud-hub': {} }, { 'cloud-hub': { snapshot() {}, stage() {}, verify() {} } }]) {
    await assert.rejects(() => deliverCanon({ candidateFiles, examReceipt: exam, ownerApproval: owner, hosts }), /invalid_host/);
  }
  const hosts = fleet([]);
  for (const bad of [null, {}, [], { 'AGENTS.md': 42 }, { 'not-canon.txt': 'x' }, { '../escape': 'x' }]) {
    await assert.rejects(() => deliverCanon({ candidateFiles: bad, examReceipt: exam, ownerApproval: owner, hosts }), /invalid_candidate|invalid_manifest/);
  }
  for (const name of hostNames) assert.deepEqual(hosts[name].log, []);
});

test('receipts bind the exact candidate: a substituted digest refuses promotion', async () => {
  const hosts = fleet([]);
  const { exam, owner } = await receipts({ ...candidateFiles, 'AGENTS.md': 'different bytes' });
  const result = await deliverCanon({ candidateFiles, examReceipt: exam, ownerApproval: owner, hosts });
  assert.equal(result.status, 'refused');
  for (const name of hostNames) assert.deepEqual(hosts[name].log, []);
});
