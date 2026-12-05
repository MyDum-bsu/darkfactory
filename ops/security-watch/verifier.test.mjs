import test from 'node:test';
import assert from 'node:assert/strict';
import { hostSnapshot, kernelAdvisory, kernelHit } from './test-fixtures.mjs';

async function contract(path) {
  try {
    return await import(path);
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') assert.fail(`missing security-watch contract module ${path}`);
    throw error;
  }
}

test('version comparison handles kernel build numbers and flavor suffixes deterministically', async () => {
  const { compareVersions } = await contract('./verifier.mjs');
  assert.equal(compareVersions('7.0.0-1018-gcp', '7.0.0-1019-gcp') < 0, true);
  assert.equal(compareVersions('7.0.0-1019-gcp', '7.0.0-1019') === 0, true);
  assert.equal(compareVersions('7.0.0-1020-gcp', '7.0.0-1019-gcp') > 0, true);
  assert.equal(compareVersions('1:9.8p1-4', '1:9.8p1-4') === 0, true);
  assert.equal(compareVersions('', '1.0') < 0, true);
});

test('kernel nf_conntrack IPv6 exposure classifications follow live topology exactly', async () => {
  const { verifySecurityHits, EXPOSURE_STATES } = await contract('./verifier.mjs');
  assert.deepEqual(EXPOSURE_STATES, ['EXPLOITABLE_NOW', 'MITIGATED_WAIT_PATCH', 'PATCH_AVAILABLE_REBOOT_NEEDED', 'NOT_APPLICABLE']);
  const vulnerable = verifySecurityHits([kernelHit()]);
  assert.equal(vulnerable[0].exposureState, 'EXPLOITABLE_NOW');
  assert.equal(vulnerable[0].evidence.some(row => row.includes('ens4')), true);
  assert.equal(vulnerable[0].evidence.some(row => row.includes('nf_conntrack')), true);

  const tailscaleOnlyHost = hostSnapshot({
    interfaces: [
      { name: 'lo', ipv6Enabled: true, addresses: [{ family: 'inet6', address: '::1', scope: 'loopback' }] },
      { name: 'ens4', ipv6Enabled: false, addresses: [] },
      { name: 'tailscale0', ipv6Enabled: true, addresses: [{ family: 'inet6', address: 'fd7a:115c:a1e0::8', scope: 'tailscale' }] },
    ],
  });
  const mitigated = verifySecurityHits([kernelHit({ host: tailscaleOnlyHost })]);
  assert.equal(mitigated[0].exposureState, 'MITIGATED_WAIT_PATCH');
  assert.equal(mitigated[0].mitigations.some(row => row.includes('Tailscale-only')), true);

  const noConntrack = verifySecurityHits([kernelHit({ host: { ...hostSnapshot(), kernelModules: [] } })]);
  assert.equal(noConntrack[0].exposureState, 'MITIGATED_WAIT_PATCH');
  assert.equal(noConntrack[0].mitigations.some(row => row.includes('nf_conntrack')), true);

  const patched = verifySecurityHits([kernelHit({
    advisory: { fixedVersions: { 'linux-image-gcp': '7.0.0-1019-gcp' } },
    host: { kernelVersion: '7.0.0-1019-gcp' },
    installedVersion: '7.0.0-1019-gcp',
  })]);
  assert.equal(patched[0].exposureState, 'NOT_APPLICABLE');
  const ubuntuRevision = verifySecurityHits([kernelHit({
    advisory: {
      fixedVersions: { 'linux-image-gcp': '7.0.0-1019.20' },
      fixedVersionsByRelease: { noble: { 'linux-image-gcp': '7.0.0-1019.20' } },
    },
    host: { kernelVersion: '7.0.0-1019-gcp' },
    installedVersion: '7.0.0-1019-gcp',
  })]);
  assert.equal(ubuntuRevision[0].exposureState, 'NOT_APPLICABLE');
});

test('a published fixed kernel converts a vulnerable host into PATCH_AVAILABLE_REBOOT_NEEDED before exposure fallback', async () => {
  const { verifySecurityHits } = await contract('./verifier.mjs');
  const hit = kernelHit({ advisory: { fixedVersions: { 'linux-image-gcp': '7.0.0-1019-gcp' } } });
  const [finding] = verifySecurityHits([hit]);
  assert.equal(finding.exposureState, 'PATCH_AVAILABLE_REBOOT_NEEDED');
  assert.equal(finding.fixedVersion, '7.0.0-1019-gcp');
  assert.equal(finding.reasons.some(row => row.includes('fixed kernel')), true);
});

test('mitigation drafts are concrete, reversible, bounded, and never execute host commands', async () => {
  const { verifySecurityHits } = await contract('./verifier.mjs');
  const [finding] = verifySecurityHits([kernelHit()]);
  const plan = finding.mitigationPlan;
  assert.equal(plan.draftOnly, true);
  assert.equal(plan.executable, false);
  assert.equal(plan.steps.length >= 2, true);
  assert.equal(plan.steps.every(step => typeof step.description === 'string' && step.description.length > 0), true);
  assert.equal(plan.steps.every(step => typeof step.command === 'string' && typeof step.rollback === 'string' && step.rollback.length > 0), true);
  assert.equal(JSON.stringify(plan).includes('rm -rf'), false);
  assert.equal(finding.checkCommands.some(command => command.includes('ip -6 addr show dev ens4')), true);
  assert.equal(finding.trustBoundary, 'DATA_ONLY');
  assert.equal(finding.executable, false);
});

test('verifier handles empty input and rejects malformed hits instead of guessing', async () => {
  const { verifySecurityHits } = await contract('./verifier.mjs');
  assert.deepEqual(verifySecurityHits([]), []);
  assert.throws(() => verifySecurityHits([null]), /verifier_invalid/);
  assert.throws(() => verifySecurityHits([{ ...kernelHit(), host: null }]), /host/);
  const badCve = kernelAdvisory({ cveId: 'not-a-cve' });
  assert.throws(() => verifySecurityHits([kernelHit({ advisory: badCve, cveId: 'not-a-cve' })]), /cve/);
});
