import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { runPreflight } from './preflight.mjs';

const VALID_SHA = 'a'.repeat(40);

function makeOkProbes(order = []) {
  return {
    diskProbe: async () => {
      order.push('disk_floor');
      return { ok: true, freeGiB: 24.5 };
    },
    branchSyncProbe: async () => {
      order.push('branch_sync');
      return { ok: true, driftDetected: false };
    },
    providerProbe: async () => {
      order.push('provider_health');
      return { ok: true };
    },
    checkRunner: async () => {
      order.push('base_l1_baseline');
      return { ok: true, exitCode: 0 };
    },
  };
}

test('runPreflight passes all checks in strict order when baseCheckEnabled is true', async () => {
  const order = [];
  const probes = makeOkProbes(order);
  const res = await runPreflight({
    worktree: '/sandbox/wt-1',
    baseSha: VALID_SHA,
    policy: { primarySeat: 'codex', fallbackSeats: ['claude'] },
    baseCheckEnabled: true,
    minFreeGiB: 8,
    ...probes,
  });

  assert.equal(res.ok, true);
  assert.equal(res.errorCode, null);
  assert.equal(res.detail, null);
  assert.deepEqual(res.selectedFallbackSeats, []);
  assert.equal(typeof res.durationMs, 'number');
  assert.equal(res.durationMs >= 0, true);
  assert.deepEqual(order, ['disk_floor', 'branch_sync', 'provider_health', 'base_l1_baseline']);
  assert.deepEqual(res.checks.map(c => c.name), ['disk_floor', 'branch_sync', 'provider_health', 'base_l1_baseline']);
  assert.equal(res.checks.every(c => c.ok === true), true);
});

test('runPreflight skips base_l1_baseline by default when baseCheckEnabled is false', async () => {
  const order = [];
  const probes = makeOkProbes(order);
  const res = await runPreflight({
    worktree: '/sandbox/wt-1',
    baseSha: VALID_SHA,
    ...probes,
  });

  assert.equal(res.ok, true);
  assert.deepEqual(order, ['disk_floor', 'branch_sync', 'provider_health']);
  const baseCheck = res.checks.find(c => c.name === 'base_l1_baseline');
  assert.equal(baseCheck?.ok, true);
  assert.equal(baseCheck?.skipped, true);
});

test('disk_floor boundary and fail-closed short-circuit', async () => {
  const exactBoundary = await runPreflight({
    worktree: '/sandbox/wt-1',
    minFreeGiB: 8,
    diskProbe: async () => ({ freeGiB: 8 }),
    branchSyncProbe: async () => ({ ok: true }),
    providerProbe: async () => ({ ok: true }),
  });
  assert.equal(exactBoundary.ok, true);

  const called = [];
  const lowDisk = await runPreflight({
    worktree: '/sandbox/wt-1',
    minFreeGiB: 8,
    diskProbe: async () => ({ freeGiB: 7.99 }),
    branchSyncProbe: async () => {
      called.push('branch_sync');
      return { ok: true };
    },
    providerProbe: async () => {
      called.push('provider_health');
      return { ok: true };
    },
    checkRunner: async () => {
      called.push('base_l1_baseline');
      return { ok: true };
    },
    baseCheckEnabled: true,
    baseSha: VALID_SHA,
  });

  assert.equal(lowDisk.ok, false);
  assert.equal(lowDisk.errorCode, 'preflight_disk_low');
  assert.equal(typeof lowDisk.detail, 'string');
  assert.equal(lowDisk.detail.length > 0, true);
  assert.deepEqual(called, []);
  assert.deepEqual(lowDisk.checks.map(c => c.name), ['disk_floor']);

  for (const badProbe of [
    async () => ({ freeGiB: Number.NaN }),
    async () => ({ freeGiB: -1 }),
    async () => ({}),
    async () => null,
    async () => { throw new Error('statfs exploded'); },
  ]) {
    const failed = await runPreflight({
      worktree: '/sandbox/wt-1',
      diskProbe: badProbe,
      branchSyncProbe: async () => ({ ok: true }),
      providerProbe: async () => ({ ok: true }),
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.errorCode, 'preflight_disk_low');
  }
});

test('disk_floor accepts bigint statfs shape from DI probe', async () => {
  const GiB = 1024n ** 3n;
  const passRes = await runPreflight({
    worktree: '/sandbox/wt-1',
    minFreeGiB: 8,
    diskProbe: async () => ({ bavail: 10n * GiB / 4096n, bsize: 4096n }),
    branchSyncProbe: async () => ({ ok: true }),
    providerProbe: async () => ({ ok: true }),
  });
  assert.equal(passRes.ok, true);

  const failRes = await runPreflight({
    worktree: '/sandbox/wt-1',
    minFreeGiB: 8,
    diskProbe: async () => ({ bavail: 4n * GiB / 4096n, bsize: 4096n }),
    branchSyncProbe: async () => ({ ok: true }),
    providerProbe: async () => ({ ok: true }),
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.errorCode, 'preflight_disk_low');
});

test('branch_sync fails closed on drift, dirty worktrees, malformed output, or throw and short-circuits', async () => {
  const calledAfter = [];
  for (const probe of [
    async () => ({ ok: false, detail: 'unmerged branch' }),
    async () => ({ driftDetected: true, unmergedBranches: ['feat/drift'] }),
    async () => ({ ok: true, dirtyWorktrees: ['/sandbox/wt-dirty'] }),
    async () => ({ inSync: false }),
    async () => ({}),
    async () => { throw new Error('git failed'); },
  ]) {
    const res = await runPreflight({
      worktree: '/sandbox/wt-1',
      diskProbe: async () => ({ freeGiB: 20 }),
      branchSyncProbe: probe,
      providerProbe: async () => {
        calledAfter.push('provider_health');
        return { ok: true };
      },
      checkRunner: async () => {
        calledAfter.push('base_l1_baseline');
        return { ok: true };
      },
      baseCheckEnabled: true,
      baseSha: VALID_SHA,
    });
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, 'preflight_branch_drift');
    assert.deepEqual(res.checks.map(c => c.name), ['disk_floor', 'branch_sync']);
  }
  assert.deepEqual(calledAfter, []);
});

test('provider_health selects policy-allowed healthy fallback seats when primary is degraded', async () => {
  const viaMap = await runPreflight({
    worktree: '/sandbox/wt-1',
    policy: { primarySeats: ['codex'], fallbackSeats: ['claude', 'gemini'] },
    diskProbe: async () => ({ freeGiB: 20 }),
    branchSyncProbe: async () => ({ ok: true }),
    providerProbe: async () => ({
      ok: false,
      providers: {
        codex: { ok: false, reason: 'quota_exhausted' },
        claude: { ok: true },
        gemini: { ok: false },
      },
    }),
  });
  assert.equal(viaMap.ok, true);
  assert.equal(viaMap.errorCode, null);
  assert.deepEqual(viaMap.selectedFallbackSeats, ['claude']);

  const viaList = await runPreflight({
    worktree: '/sandbox/wt-1',
    policy: { fallbackSeats: ['seat-b', 'seat-c'] },
    diskProbe: async () => ({ freeGiB: 20 }),
    branchSyncProbe: async () => ({ ok: true }),
    providerProbe: async () => ({
      ok: false,
      healthyFallbackSeats: ['seat-c'],
    }),
  });
  assert.equal(viaList.ok, true);
  assert.deepEqual(viaList.selectedFallbackSeats, ['seat-c']);
});

test('provider_health rejects unauthorized fallback seats outside policy and fails closed when unavailable', async () => {
  const outsidePolicy = await runPreflight({
    worktree: '/sandbox/wt-1',
    policy: { primarySeats: ['codex'], fallbackSeats: ['claude'] },
    diskProbe: async () => ({ freeGiB: 20 }),
    branchSyncProbe: async () => ({ ok: true }),
    providerProbe: async () => ({
      ok: false,
      healthyFallbackSeats: ['rogue-seat'],
    }),
  });
  assert.equal(outsidePolicy.ok, false);
  assert.equal(outsidePolicy.errorCode, 'preflight_provider_unavailable');
  assert.deepEqual(outsidePolicy.selectedFallbackSeats, []);

  const missingProbe = await runPreflight({
    worktree: '/sandbox/wt-1',
    diskProbe: async () => ({ freeGiB: 20 }),
    branchSyncProbe: async () => ({ ok: true }),
  });
  assert.equal(missingProbe.ok, false);
  assert.equal(missingProbe.errorCode, 'preflight_provider_unavailable');

  const thrown = await runPreflight({
    worktree: '/sandbox/wt-1',
    diskProbe: async () => ({ freeGiB: 20 }),
    branchSyncProbe: async () => ({ ok: true }),
    providerProbe: async () => { throw new Error('provider unreachable'); },
  });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.errorCode, 'preflight_provider_unavailable');
});

test('base_l1_baseline fails closed on failing checkRunner, bad exitCode, missing runner, throw, or bad baseSha', async () => {
  const baseCases = [
    { baseSha: VALID_SHA, checkRunner: async () => ({ ok: false, detail: 'tests red' }) },
    { baseSha: VALID_SHA, checkRunner: async () => ({ ok: true, exitCode: 1 }) },
    { baseSha: VALID_SHA, checkRunner: async () => ({}) },
    { baseSha: VALID_SHA, checkRunner: async () => { throw new Error('runner crashed'); } },
    { baseSha: VALID_SHA, checkRunner: null },
    { baseSha: undefined, checkRunner: async () => ({ ok: true }) },
  ];

  for (const cfg of baseCases) {
    const res = await runPreflight({
      worktree: '/sandbox/wt-1',
      baseCheckEnabled: true,
      diskProbe: async () => ({ freeGiB: 20 }),
      branchSyncProbe: async () => ({ ok: true }),
      providerProbe: async () => ({ ok: true }),
      ...cfg,
    });
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, 'preflight_base_broken');
    assert.deepEqual(res.checks.map(c => c.name), ['disk_floor', 'branch_sync', 'provider_health', 'base_l1_baseline']);
  }
});

test('runPreflight fails closed on invalid input types and unsafe worktree paths', async () => {
  const badInputs = [
    { worktree: '' },
    { worktree: '/tmp/bad\0path' },
    { worktree: 42 },
    { worktree: '/sandbox/wt-1', minFreeGiB: 0 },
    { worktree: '/sandbox/wt-1', minFreeGiB: -4 },
    { worktree: '/sandbox/wt-1', minFreeGiB: Number.NaN },
    { worktree: '/sandbox/wt-1', baseCheckEnabled: 'yes' },
  ];
  for (const input of badInputs) {
    const res = await runPreflight({
      diskProbe: async () => ({ freeGiB: 20 }),
      branchSyncProbe: async () => ({ ok: true }),
      providerProbe: async () => ({ ok: true }),
      ...input,
    });
    assert.equal(res.ok, false);
    assert.equal(typeof res.errorCode, 'string');
    assert.equal(res.errorCode.length > 0, true);
  }
});

test('L2 P2-1: default branch_sync fails closed with preflight_invalid_input on explicit invalid baseSha while omitted baseSha defaults to HEAD', async t => {
  const repo = await mkdtemp(join(tmpdir(), 'df-preflight-base-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  git('init', '--initial-branch=main');
  await writeFile(join(repo, 'README.md'), 'ok\n');
  git('add', 'README.md');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'init');

  const omittedRes = await runPreflight({
    worktree: repo,
    baseSha: undefined,
    diskProbe: async () => ({ freeGiB: 20 }),
    providerProbe: async () => ({ ok: true }),
  });
  assert.equal(omittedRes.ok, true, `omitted baseSha=undefined: ${JSON.stringify(omittedRes)}`);
  assert.equal(omittedRes.errorCode, null);

  const badBaseShas = ['', null, '--upload-pack=evil', 'HEAD..main', 'bad ref', 123, {}];
  for (const badBaseSha of badBaseShas) {
    let diskCalled = false;
    let branchCalled = false;
    let providerCalled = false;

    const failDefaultProbe = await runPreflight({
      worktree: repo,
      baseSha: badBaseSha,
      diskProbe: async () => {
        diskCalled = true;
        return { freeGiB: 20 };
      },
      providerProbe: async () => {
        providerCalled = true;
        return { ok: true };
      },
    });
    assert.equal(failDefaultProbe.ok, false, `default probe bad baseSha=${String(badBaseSha)}`);
    assert.equal(failDefaultProbe.errorCode, 'preflight_invalid_input', `default probe bad baseSha=${String(badBaseSha)}`);
    assert.deepEqual(failDefaultProbe.checks, []);
    assert.equal(diskCalled, false);
    assert.equal(providerCalled, false);

    // Custom branchSyncProbe with baseCheckEnabled: false must also fail closed on invalid baseSha.
    const failCustomProbe = await runPreflight({
      worktree: repo,
      baseSha: badBaseSha,
      baseCheckEnabled: false,
      diskProbe: async () => {
        diskCalled = true;
        return { freeGiB: 20 };
      },
      branchSyncProbe: async () => {
        branchCalled = true;
        return { ok: true };
      },
      providerProbe: async () => {
        providerCalled = true;
        return { ok: true };
      },
    });
    assert.equal(failCustomProbe.ok, false, `custom probe bad baseSha=${String(badBaseSha)}`);
    assert.equal(failCustomProbe.errorCode, 'preflight_invalid_input', `custom probe bad baseSha=${String(badBaseSha)}`);
    assert.deepEqual(failCustomProbe.checks, []);
    assert.equal(diskCalled, false);
    assert.equal(branchCalled, false);
    assert.equal(providerCalled, false);
  }
});
