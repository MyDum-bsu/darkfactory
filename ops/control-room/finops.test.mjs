// FinOps provider: декларативный YAML, fail-open, symlink policy,
// расчёт стоимости worker VM и фильтрация небезопасных workspace links.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createFinopsProvider, analyzeDeadLoad, buildSpendDynamics,
  EXAMPLE_BUDGET_PATH } from './finops.mjs';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

const budgetYaml = `version: 1
currency: EUR
usd_to_eur: 0.5
monthly_budget_eur: 10
cloud_credits:
  - id: credit
    total_eur: 100
    remaining_eur: 90
compute_vms:
  - id: cloud-bb-worker
    machine_type: spot
    hourly_cost_usd: 0.10
    metered: true
compute_quotas:
  - id: colab_pro_plus
    unit: CU
    total_units: 1006.02
    used_units: 0
    utilization_pct: 0
    status: underutilized
workspace_links:
  safe:
    title: Safe
    url: https://example.ts.net/control
  evil:
    title: Evil
    url: javascript:alert(1)
`;

test('finops: example YAML загружается, содержит ресурсы и workspace map', async () => {
  const provider = createFinopsProvider({ budgetPath: EXAMPLE_BUDGET_PATH,
    now: new Date('2026-11-24T12:00:00Z') });
  const snap = await provider();
  assert.equal(snap.ok, true);
  assert.equal(snap.cloudCredits.some(c => c.id === 'gcp_welcome' && c.remainingEur === 269.10), true);
  assert.equal(snap.computeVms.some(v => v.id === 'cloud-bb-worker'), true);
  assert.equal(snap.computeQuotas.some(q => q.id === 'colab_pro_plus'), true);
  assert.equal(snap.aiSubscriptions.some(s => s.id === 'devin_pro'), true);
  assert.ok(snap.workspaceLinks.length >= 5);
  assert.equal(JSON.stringify(snap).includes('javascript:'), false);
});

test('finops: битый YAML fail-open и не роняет caller', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finops-bad-'));
  try {
    const path = join(dir, 'budget.yaml');
    await writeFile(path, 'cloud_credits: [broken\n');
    const snap = await createFinopsProvider({ budgetPath: path })();
    assert.equal(snap.ok, false);
    assert.match(snap.error, /finops_budget_yaml_invalid/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('finops: symlink самого файла отклоняется, symlink родителя допускается', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finops-link-'));
  try {
    const realDir = join(dir, 'real');
    const real = join(realDir, 'budget.yaml');
    await mkdir(realDir);
    await writeFile(real, budgetYaml);
    const fileLink = join(dir, 'file-link.yaml');
    await symlink(real, fileLink);
    const rejected = await createFinopsProvider({ budgetPath: fileLink })();
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /symlink_rejected/);

    const parentLink = join(dir, 'parent-link');
    await symlink(realDir, parentLink);
    const accepted = await createFinopsProvider({ budgetPath: join(parentLink, 'budget.yaml') })();
    assert.equal(accepted.ok, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('finops: estimatedMonthCostEur считается из worker usage minutes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finops-usage-'));
  try {
    const budget = join(dir, 'budget.yaml');
    const usage = join(dir, 'cloud-worker-usage.json');
    const state = join(dir, 'cloud-worker-state.json');
    await writeFile(budget, budgetYaml);
    await writeFile(state, JSON.stringify({ status: 'running', updatedAt: Date.parse('2026-11-24T10:00:00Z') }));
    await writeFile(usage, JSON.stringify({
      runningMinutesToday: 60, runningMinutesMonth: 1200, wakesMonth: 3,
      updatedAt: '2026-11-24T10:00:00Z' }));
    const snap = await createFinopsProvider({ budgetPath: budget, workerUsagePath: usage, workerStatePath: state,
      now: new Date('2026-11-24T12:00:00Z') })();
    assert.equal(snap.ok, true);
    // 1200min = 20h × $0.10/h × 0.5 €/$ = €1.00.
    assert.equal(snap.estimatedMonthCostEur, 1);
    assert.equal(snap.totals.estimatedMonthCostEur, 1);
    assert.equal(snap.totals.runningHoursMonth, 20);
    const vm = snap.computeVms.find(v => v.id === 'cloud-bb-worker');
    assert.equal(vm.costMonthEur, 1);
    assert.equal(vm.wakesMonth, 3);
    assert.equal(vm.state, 'running');
    assert.equal(snap.creditRunway.days > 0, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('finops: nested VM samples inherit their journal time and only their own state fields', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'finops-vm-samples-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const budgetPath = join(dir, 'budget.yaml');
  const workerUsagePath = join(dir, 'usage.json'), workerStatePath = join(dir, 'state.json');
  await writeFile(budgetPath, 'compute_vms: [{ id: cloud-bb-worker, state: stopped }]');
  const now = Date.parse('2026-11-24T12:00:00Z');
  const stamp = new Date(now).toISOString();
  const snapshot = createFinopsProvider({ budgetPath, workerUsagePath, workerStatePath, now });
  async function sample(root, worker, state) {
    await writeFile(workerUsagePath, JSON.stringify({ ...root, vms: {
      'cloud-bb-worker': worker, 'cloud-bb-hub': {}, other: { runningMinutesMonth: 15 },
    } }));
    await writeFile(workerStatePath, JSON.stringify(state));
    const snap = await snapshot();
    assert.equal(snap.ok, true, snap.error);
    return Object.fromEntries(snap.computeVms.map(vm => [vm.id, [vm.state, vm.claimedTasks, vm.usageUpdatedAt]]));
  }
  const state = { vmStatus: 'RUNNING', claimed: 5, hubStatus: 'TERMINATED', updatedAt: stamp };
  assert.deepEqual(await sample({ updatedAt: now }, {}, state), {
    'cloud-bb-worker': ['RUNNING', 5, stamp], 'cloud-bb-hub': ['TERMINATED', null, stamp],
    other: [null, null, stamp],
  });
  const older = new Date(now - 180_000).toISOString();
  assert.deepEqual((await sample({ updatedAt: now }, { state: 'STOPPED', claimedTasks: 0, updatedAt: older }, state))['cloud-bb-worker'],
    ['STOPPED', 0, older]);
  assert.deepEqual((await sample({}, {}, { status: 'RUNNING', claimed: 2, updatedAt: now }))['cloud-bb-worker'],
    ['RUNNING', 2, stamp]);
  assert.deepEqual((await sample({ updatedAt: now }, {}, { ...state, updatedAt: older }))['cloud-bb-worker'],
    ['RUNNING', 5, older], 'new usage cannot refresh an old power state');
  assert.deepEqual((await sample({ updatedAt: older }, { activeSlots: 0 }, state))['cloud-bb-worker'],
    ['RUNNING', 5, older], 'new power state cannot refresh an old usage sample');
  assert.deepEqual((await sample({ updatedAt: now }, {}, { vmStatus: 'RUNNING' }))['cloud-bb-worker'],
    ['RUNNING', null, null], 'an undated power observation is not fresh');
  assert.deepEqual((await sample({ updatedAt: now }, { activeSlots: 0 }, { ...state, claimed: '€0' }))['cloud-bb-worker'],
    ['RUNNING', null, null], 'a malformed claim count cannot establish fresh idle telemetry');
  assert.deepEqual((await sample({ updatedAt: now }, { state: [], claimedTasks: -1, updatedAt: 1e30 }, state))['cloud-bb-worker'],
    [null, null, null], 'malformed live telemetry must not authorize actions via budget defaults');
});

test('finops: monthly VM spend draws recurring credits before finite credits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'finops-credit-draw-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const budgetPath = join(dir, 'budget.yaml');
  const workerUsagePath = join(dir, 'usage.json');
  const snapshot = createFinopsProvider({ budgetPath, workerUsagePath, now: '2026-11-24T12:00:00Z' });
  // Welcome is listed first and is already partially depleted. Both VMs cost
  // €0.60/hour, so their combined running minutes give the spend in cents.
  await writeFile(budgetPath, `cloud_credits:
  - { id: gcp_welcome, total_eur: 100, remaining_eur: 90.75 }
  - { id: gcp_ultra_monthly, monthly_eur: 10, remaining_eur: 10 }
compute_vms:
  - { id: a, metered: true, hourly_cost_eur: 0.60 }
  - { id: b, metered: true, hourly_cost_eur: 0.60 }
`);
  for (const [name, minutes, ultraUsed, ultraLeft, welcomeUsed, welcomeLeft] of [
    ['zero spend', 0, 0, 10, 0, 90.75],
    ['below monthly allowance', 321, 3.21, 6.79, 0, 90.75],
    ['exact monthly allowance', 1000, 10, 0, 0, 90.75],
    ['monthly overflow', 1123, 10, 0, 1.23, 89.52],
    ['both credits exhausted', 12000, 10, 0, 90.75, 0],
  ]) {
    await t.test(name, async () => {
      const a = Math.floor(minutes / 2);
      await writeFile(workerUsagePath, JSON.stringify({ vms: {
        a: { runningMinutesMonth: a }, b: { runningMinutesMonth: minutes - a },
      } }));
      const snap = await snapshot();
      assert.equal(snap.ok, true);
      assert.equal(snap.totals.spentMonthCostEur, minutes / 100);
      assert.deepEqual(snap.cloudCredits.map(c =>
        [c.id, c.totalEur, c.monthlyEur, c.usedMonthEur, c.remainingEur]), [
        ['gcp_welcome', 100, null, welcomeUsed, welcomeLeft],
        ['gcp_ultra_monthly', null, 10, ultraUsed, ultraLeft],
      ]);
      assert.equal(snap.totals.remainingCreditsEur, welcomeLeft + ultraLeft);
      assert.equal(snap.creditRunway.remainingCreditsEur, snap.totals.remainingCreditsEur);
    });
  }
});

test('finops: credit draw uses explicit balances (including zero) before face values', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'finops-credit-base-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const budgetPath = join(dir, 'budget.yaml');
  const workerUsagePath = join(dir, 'usage.json');
  await writeFile(budgetPath, `cloud_credits:
  - { id: finite, total_eur: 20 }
  - { id: depleted, monthly_eur: 10, remaining_eur: 0 }
  - { id: partial, monthly_eur: 10, remaining_eur: 2 }
  - { id: full, monthly_eur: 3 }
compute_vms:
  - { id: worker, metered: true, hourly_cost_eur: 6.123 }
`);
  await writeFile(workerUsagePath, JSON.stringify({ runningMinutesMonth: 60 }));
  const snap = await createFinopsProvider({ budgetPath, workerUsagePath, now: '2026-11-24T12:00:00Z' })();
  assert.equal(snap.ok, true);
  assert.equal(snap.totals.spentMonthCostEur, 6.123);
  assert.deepEqual(snap.cloudCredits.map(c => [c.id, c.usedMonthEur, c.remainingEur]), [
    ['finite', 1.12, 18.88], ['depleted', 0, 0], ['partial', 2, 0], ['full', 3, 0],
  ]);
});

test('finops: underutilized Colab quota становится явным alert', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finops-alert-'));
  try {
    const budget = join(dir, 'budget.yaml');
    await writeFile(budget, budgetYaml);
    const snap = await createFinopsProvider({ budgetPath: budget,
      now: new Date('2026-11-24T12:00:00Z') })();
    const quota = snap.computeQuotas.find(q => q.id === 'colab_pro_plus');
    assert.equal(quota.status, 'underutilized');
    assert.equal(snap.alerts.some(a => a.code === 'underutilized_resource' &&
      a.resourceId === 'colab_pro_plus'), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('finops: javascript: workspace link отбрасывается и виден как alert', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finops-js-'));
  try {
    const budget = join(dir, 'budget.yaml');
    await writeFile(budget, budgetYaml);
    const snap = await createFinopsProvider({ budgetPath: budget })();
    assert.equal(snap.ok, true);
    assert.equal(snap.workspaceLinks.some(l => l.id === 'safe' && l.url === 'https://example.ts.net/control'), true);
    const evil = snap.workspaceLinks.find(l => l.id === 'evil');
    assert.equal(evil.url, null);
    assert.equal(JSON.stringify(snap.workspaceLinks).includes('javascript:'), false);
    assert.equal(snap.alerts.some(a => a.code === 'workspace_link_rejected'), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test('finops: user config broken symlink не откатывается тихо на example', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finops-user-link-'));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
  try {
    const configDir = join(dir, 'darkfactory');
    await mkdir(configDir, { recursive: true });
    await symlink(join(dir, 'missing-target.yaml'), join(configDir, 'resources-budget.yaml'));
    const snap = await createFinopsProvider()();
    assert.equal(snap.ok, false);
    assert.match(snap.error, /finops_budget_symlink_rejected/);
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test('finops: YAML ограничен 256 KiB и alias resolution disabled', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finops-limits-'));
  try {
    const large = join(dir, 'large.yaml');
    await writeFile(large, `#${'x'.repeat(257 * 1024)}\nversion: 1\n`);
    const largeSnap = await createFinopsProvider({ budgetPath: large })();
    assert.equal(largeSnap.ok, false);
    assert.match(largeSnap.error, /finops_budget_too_large/);

    const aliased = join(dir, 'aliased.yaml');
    await writeFile(aliased, 'version: 1\nbase: &base\n  x: 1\ncloud_credits:\n  - <<: *base\n');
    const aliasSnap = await createFinopsProvider({ budgetPath: aliased })();
    assert.equal(aliasSnap.ok, false);
    assert.match(aliasSnap.error, /finops_budget_yaml_invalid/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('finops: плоский root usage не дублируется на несколько metered VM', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finops-multi-vm-'));
  try {
    const budget = join(dir, 'budget.yaml');
    const usage = join(dir, 'usage.json');
    await writeFile(budget, `version: 1
compute_vms:
  - id: worker-a
    hourly_cost_usd: 0.10
    metered: true
  - id: worker-b
    hourly_cost_usd: 0.10
    metered: true
workspace_links: {}
`);
    await writeFile(usage, JSON.stringify({ runningMinutesMonth: 600 }));
    const snap = await createFinopsProvider({ budgetPath: budget, workerUsagePath: usage })();
    assert.equal(snap.ok, true);
    assert.equal(snap.totals.runningMinutesMonth, 0);
    assert.equal(snap.estimatedMonthCostEur, 0);

    await writeFile(usage, JSON.stringify({ vmId: 'worker-b', runningMinutesMonth: 600 }));
    const pinned = await createFinopsProvider({ budgetPath: budget, workerUsagePath: usage })();
    assert.equal(pinned.computeVms.find(v => v.id === 'worker-a').runningMinutesMonth, 0);
    assert.equal(pinned.computeVms.find(v => v.id === 'worker-b').runningMinutesMonth, 600);
    assert.equal(pinned.totals.runningMinutesMonth, 600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('finops: expired credits excluded and localized thousands decimals parse accurately', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finops-credits-num-'));
  try {
    const budget = join(dir, 'budget.yaml');
    await writeFile(budget, `version: 1
monthly_budgets:
  cloud_eur: 40
cloud_credits:
  - id: active
    remaining_eur: 100
    expires: 2999-01-01
  - id: expired
    remaining_eur: 50
    expires: 2020-01-01
compute_vms: []
workspace_links: {}
`);
    const snap = await createFinopsProvider({ budgetPath: budget })();
    assert.equal(snap.ok, true);
    assert.equal(snap.totals.remainingCreditsEur, 100);
    assert.equal(snap.creditRunway.remainingCreditsEur, 100);
    assert.equal(snap.cloudCredits.length, 2);

    const localized = join(dir, 'localized.yaml');
    await writeFile(localized, `version: 1
monthly_budget_eur: "1,200"
compute_vms:
  - id: worker-a
    hourly_cost_usd: "1,006.02"
    metered: true
  - id: worker-b
    hourly_cost_usd: "1.006,02"
    metered: true
compute_price_eur_per_usd: 1
workspace_links: {}
`);
    const parsed = await createFinopsProvider({ budgetPath: localized })();
    assert.equal(parsed.ok, true);
    assert.equal(parsed.totals.monthlyBudgetEur, 1200);
    assert.equal(parsed.computeVms[0].hourlyCostUsd, 1006.02);
    assert.equal(parsed.computeVms[1].hourlyCostUsd, 1006.02);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('finops: nested usage.vms is metered, malformed numbers and negative rates are rejected', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finops-nested-negative-'));
  try {
    const budget = join(dir, 'budget.yaml');
    const usage = join(dir, 'usage.json');
    await writeFile(budget, `version: 1
compute_vms:
  - id: metered-worker
    hourly_cost_usd: 0.10
    metered: true
  - id: nested-worker
    hourly_cost_usd: 0.20
  - id: negative-worker
    hourly_cost_usd: -0.10
    metered: true
  - id: malformed-worker
    hourly_cost_usd: "12,34,567"
    metered: true
workspace_links: {}
`);
    await writeFile(usage, JSON.stringify({ vms: {
      'metered-worker': { runningMinutesMonth: 60 },
      'nested-worker': { runningMinutesMonth: 120 },
      'negative-worker': { runningMinutesMonth: 30 },
      'malformed-worker': { runningMinutesMonth: 10 },
    } }));
    const snap = await createFinopsProvider({ budgetPath: budget, workerUsagePath: usage })();
    assert.equal(snap.ok, true);
    assert.equal(snap.computeVms.find(vm => vm.id === 'nested-worker').runningMinutesMonth, 120);
    assert.equal(snap.totals.runningMinutesMonth, 220);
    assert.equal(snap.computeVms.find(vm => vm.id === 'negative-worker').hourlyCostUsd, null);
    assert.equal(snap.computeVms.find(vm => vm.id === 'malformed-worker').hourlyCostUsd, null);
    assert.equal(snap.alerts.filter(alert => alert.code === 'invalid_config_value').length >= 2, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('finops: freshest usage journal wins and worker usage reads are capped at 256 KiB', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finops-journal-cap-'));
  try {
    const budget = join(dir, 'budget.yaml');
    const state = join(dir, 'state.json');
    const usage = join(dir, 'usage.json');
    await writeFile(budget, `version: 1
compute_vms:
  - id: worker-a
    hourly_cost_usd: 0.10
    metered: true
workspace_links: {}
`);
    await writeFile(state, JSON.stringify({
      updatedAt: '2026-01-01T00:00:00.000Z', runningMinutesMonth: 10 }));
    await writeFile(usage, JSON.stringify({
      updatedAt: '2026-01-02T00:00:00.000Z', runningMinutesMonth: 20 }));
    const usageFresh = await createFinopsProvider({ budgetPath: budget, workerStatePath: state, workerUsagePath: usage })();
    assert.equal(usageFresh.totals.runningMinutesMonth, 20);

    await writeFile(state, JSON.stringify({
      updatedAt: '2026-01-03T00:00:00.000Z', runningMinutesMonth: 30 }));
    const stateFresh = await createFinopsProvider({ budgetPath: budget, workerStatePath: state, workerUsagePath: usage })();
    assert.equal(stateFresh.totals.runningMinutesMonth, 30);

    await writeFile(usage, `{"runningMinutesMonth":600,"padding":"${'x'.repeat(263000)}"}`);
    const capped = await createFinopsProvider({ budgetPath: budget, workerStatePath: join(dir, 'missing-state.json'), workerUsagePath: usage })();
    assert.equal(capped.totals.runningMinutesMonth, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('V12-5: UTC history buckets, source provenance, AI drawdown and dead-load refresh', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'finops-history-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const budgetPath = join(dir, 'budget.yaml'), workerUsagePath = join(dir, 'usage.json');
  await writeFile(budgetPath, `compute_vms:
  - { id: trainer, hourly_cost_eur: 1 }
  - { id: off, state: stopped }
cloud_credits:
  - { id: ai, monthly_eur: 10 }
  - { id: reserve, remaining_eur: 50, source: metered }
`);
  const usage = { vms: { trainer: { state: 'running', runningMinutesToday: 31, activeMinutesToday: 0, runningMinutesMonth: 60 } },
    vertexAi: [{ costMonthEur: 2 }], embeddings: { costMonthEur: 0.5 } };
  const usageFile = () => writeFile(workerUsagePath, JSON.stringify(usage));
  await usageFile();
  const rows = [{ date: '2026-11-01', eur: 100 }, { date: '2026-11-15', eur: 2 },
    { ts: '2026-11-21T10:00:00Z', eur: 1 }, { ts: '2026-11-21T11:00:00Z', eur: 3 },
    { ts: '2026-11-21T11:00:00Z', eur: 3 }, { date: '2026-11-22', eur: 7 }];
  const history = join(dir, 'finops-history.ndjson');
  await writeFile(history, rows.map(row => JSON.stringify(row)).join('\n') + '\n{partial');
  const snapshot = createFinopsProvider({ budgetPath, workerUsagePath, now: '2026-11-22T12:00:00Z' });
  const snap = await snapshot();
  assert.equal(snap.ok, true);
  assert.deepEqual(snap.spendDynamics.series.map(p => p.eur), [100, 2, 4, 7]);
  assert.deepEqual(snap.spendDynamics.hourly.map(p => p.eur), [1, 3]);
  assert.equal(snap.spendDynamics.baseline7dEur, 3);
  assert.equal(snap.spendDynamics.burnRatio, 2.3333);
  assert.deepEqual(snap.deadLoads.map(a => a.code), ['dead_load_detected', 'spend_spike']);
  assert.deepEqual(snap.computeVms.map(v => v.source), ['metered', 'static']);
  assert.deepEqual(snap.cloudCredits.map(c => c.source), ['estimated', 'static']);
  assert.equal(snap.cloudCredits[0].remainingEur, 6.5);
  assert.equal(snap.totals.spentTodayCostEur, 7);
  assert.deepEqual(await snapshot(), snap);
  await writeFile(history, '\n' + JSON.stringify({ date: '2026-11-22', eur: 6 }) + '\n', { flag: 'a' });
  usage.vms.trainer.activeMinutesToday = 1;
  await usageFile();
  assert.deepEqual((await snapshot()).deadLoads, []); // exactly 2x is not a spike
  usage.vms.trainer.activeSlots = 0;
  await usageFile();
  assert.deepEqual((await snapshot()).deadLoads.map(a => a.resourceId), ['trainer']);
  usage.vms.trainer.activeSlots = 1;
  usage.cloudCredits = [{ id: 'ai', remainingEur: 8 }];
  await usageFile();
  const busy = await snapshot();
  assert.deepEqual(busy.deadLoads, []);
  assert.equal(busy.cloudCredits[0].source, 'metered');
  assert.equal(busy.cloudCredits[0].remainingEur, 8);
});

// --- Spend Dynamics & Dead-Load Detector --------------------------------------

test('analyzeDeadLoad: worker RUNNING >= 20m idle с 0 задач → dead_load_detected (bad)', () => {
  const result = analyzeDeadLoad({
    vmUsage: [
      { id: 'cloud-bb-worker', pricing: 'spot', state: 'RUNNING',
        runningMinutesToday: 90, activeMinutesToday: 0 },
    ],
    activeTasks: 0,
    claimedTasks: 0,
    idleMinutesSinceLastTask: 20,
    deadLoadThresholdMinutes: 20,
  });
  assert.equal(result.deadLoadDetected, true);
  const vm = result.vms.find(v => v.id === 'cloud-bb-worker');
  assert.equal(vm.deadLoad, true);
  assert.equal(vm.activeMinutes, 0);
  assert.equal(vm.idleMinutes, 90);
  assert.equal(vm.idleWastePct, 100);
  const alert = result.alerts.find(a => a.code === 'dead_load_detected');
  assert.equal(alert.severity, 'bad');
  assert.equal(alert.resourceId, 'cloud-bb-worker');
  assert.equal(result.idleWastePct, 100);
});

test('analyzeDeadLoad: активные/взятые задачи или остановленная VM — чисто', () => {
  const runningWorker = { id: 'cloud-bb-worker', pricing: 'spot', state: 'running',
    runningMinutesToday: 120, activeMinutesToday: 30 };
  const withTasks = analyzeDeadLoad({ vmUsage: [runningWorker],
    activeTasks: 1, claimedTasks: 0, idleMinutesSinceLastTask: 60 });
  assert.equal(withTasks.deadLoadDetected, false);
  assert.equal(withTasks.alerts.length, 0);
  assert.equal(withTasks.vms[0].deadLoad, false);
  assert.equal(withTasks.vms[0].activeMinutes, 30);
  assert.equal(withTasks.vms[0].idleMinutes, 90);
  assert.equal(withTasks.vms[0].idleWastePct, 75);

  const claimedOnly = analyzeDeadLoad({ vmUsage: [runningWorker],
    activeTasks: 0, claimedTasks: 2, idleMinutesSinceLastTask: 60 });
  assert.equal(claimedOnly.deadLoadDetected, false);

  const stopped = analyzeDeadLoad({ vmUsage: [
    { ...runningWorker, state: 'stopped' }],
    activeTasks: 0, claimedTasks: 0, idleMinutesSinceLastTask: 600 });
  assert.equal(stopped.deadLoadDetected, false);
  assert.equal(stopped.alerts.length, 0);

  const belowThreshold = analyzeDeadLoad({ vmUsage: [runningWorker],
    activeTasks: 0, claimedTasks: 0, idleMinutesSinceLastTask: 19,
    deadLoadThresholdMinutes: 20 });
  assert.equal(belowThreshold.deadLoadDetected, false,
    'explicit idleMinutesSinceLastTask below threshold suppresses noWork dead load');

  const atThreshold = analyzeDeadLoad({ vmUsage: [runningWorker],
    activeTasks: 0, claimedTasks: 0, idleMinutesSinceLastTask: 20,
    deadLoadThresholdMinutes: 20 });
  assert.equal(atThreshold.deadLoadDetected, true,
    'explicit idleMinutesSinceLastTask at threshold triggers noWork dead load');

  const omittedIdleWithZeroSlots = analyzeDeadLoad({
    vmUsage: [{ ...runningWorker, activeSlots: 0 }] });
  assert.equal(omittedIdleWithZeroSlots.deadLoadDetected, true,
    'omitted idleMinutesSinceLastTask with activeSlots 0 preserves dead load detection');

  const controlPlane = analyzeDeadLoad({ vmUsage: [
    { id: 'cloud-brain', pricing: 'Always Free', state: 'running',
      runningMinutesToday: 120 }],
    activeTasks: 0, claimedTasks: 0, idleMinutesSinceLastTask: 600 });
  assert.equal(controlPlane.deadLoadDetected, true, 'metered idle is not restricted to worker-named VMs');
  assert.equal(analyzeDeadLoad({ vmUsage: [{ ...runningWorker, runningMinutesToday: 30, activeMinutesToday: 0 }] }).deadLoadDetected, false);
  assert.equal(analyzeDeadLoad({ vmUsage: [{ id: 'unknown', state: 'running', runningMinutesToday: 31 }] }).deadLoadDetected, false);
});

test('analyzeDeadLoad: worker распознаётся по id без spot-pricing, пустой вход — чисто', () => {
  const byId = analyzeDeadLoad({
    vmUsage: [{ id: 'ephemeral-worker-3', pricing: 'on-demand', state: 'RUNNING',
      runningMinutesToday: 45 }],
    idleMinutesSinceLastTask: 30 });
  assert.equal(byId.deadLoadDetected, true);
  const empty = analyzeDeadLoad({ vmUsage: [] });
  assert.equal(empty.deadLoadDetected, false);
  assert.equal(empty.idleWastePct, 0);
  assert.deepEqual(empty.alerts, []);
});

test('buildSpendDynamics: проекция против €25 target, overTarget и тренды', () => {
  // 6 дней по €1 → проекция €30 против target €25 → overTarget.
  const over = buildSpendDynamics({
    dailyHistory: [1, 1, 1, 1, 1], todayEur: 1,
    monthlyTargetEur: 25, dayOfMonth: 6, daysInMonth: 30 });
  assert.equal(over.daily.length, 6);
  assert.equal(over.daily.at(-1).today, true);
  assert.equal(over.avgDailyEur, 1);
  assert.equal(over.projectedMonthEur, 30);
  assert.equal(over.targetEur, 25);
  assert.equal(over.overTarget, true);
  assert.equal(over.trend, 'stable');

  const under = buildSpendDynamics({
    dailyHistory: [0.5, 0.5], todayEur: 0.5,
    monthlyTargetEur: 25, dayOfMonth: 3, daysInMonth: 30 });
  assert.equal(under.projectedMonthEur, 15);
  assert.equal(under.overTarget, false);

  const rising = buildSpendDynamics({
    dailyHistory: [0.5, 0.5, 0.5], todayEur: 2,
    monthlyTargetEur: 25, dayOfMonth: 4, daysInMonth: 30 });
  assert.equal(rising.trend, 'rising');

  const falling = buildSpendDynamics({
    dailyHistory: [2, 2, 2], todayEur: 0.2,
    monthlyTargetEur: 25, dayOfMonth: 4, daysInMonth: 30 });
  assert.equal(falling.trend, 'falling');

  const stable = buildSpendDynamics({
    dailyHistory: [1, 1, 1], todayEur: 1,
    monthlyTargetEur: 25, dayOfMonth: 4, daysInMonth: 30 });
  assert.equal(stable.trend, 'stable');
});

test('buildSpendDynamics: записи {date, eur}, дефолтный target 25 и пустая история', () => {
  const result = buildSpendDynamics({
    dailyHistory: [{ date: '2026-11-01', eur: 2 }, { date: '2026-11-02', eur: '1.5' }],
    todayEur: 0.5, dayOfMonth: 3, daysInMonth: 30 });
  assert.equal(result.daily[0].date, '2026-11-01');
  assert.equal(result.daily[1].eur, 1.5);
  assert.equal(result.targetEur, 25);
  assert.equal(result.avgDailyEur, 1.3333);
  assert.equal(result.projectedMonthEur, 40);

  const empty = buildSpendDynamics({});
  assert.equal(empty.daily.length, 1); // только today-point
  assert.equal(empty.overTarget, false);
  assert.equal(empty.trend, 'stable');
  assert.equal(empty.projectedMonthEur, 0);
});

test('finops snapshot: spendDynamics и dead_load_detected проводятся в snapshot и alerts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finops-deadload-'));
  try {
    const budget = join(dir, 'budget.yaml');
    const usage = join(dir, 'usage.json');
    await writeFile(budget, `version: 1
monthly_budget_eur: 25
compute_vms:
  - id: cloud-bb-worker
    machine_type: e2-standard-8 Spot
    hourly_cost_usd: 0.10
    pricing: spot
    metered: true
workspace_links: {}
`);
    await writeFile(usage, JSON.stringify({
      state: 'running', runningMinutesToday: 90, runningMinutesMonth: 90,
      activeMinutesToday: 0, activeTasks: 0, claimedTasks: 0,
      idleMinutesSinceLastTask: 45,
      dailySpendEur: [{ date: '2026-11-23', eur: 2 }],
      updatedAt: '2026-11-24T10:00:00Z' }));
    const snap = await createFinopsProvider({ budgetPath: budget, workerUsagePath: usage,
      now: new Date('2026-11-24T12:00:00Z') })();
    assert.equal(snap.ok, true);
    assert.equal(snap.deadLoad.deadLoadDetected, true);
    assert.equal(snap.deadLoad.vms[0].deadLoad, true);
    assert.equal(snap.deadLoad.idleMinutesSinceLastTask, 45);
    assert.equal(snap.alerts.some(a => a.code === 'dead_load_detected' &&
      a.severity === 'bad' && a.resourceId === 'cloud-bb-worker'), true);
    assert.ok(Array.isArray(snap.spendDynamics.daily));
    assert.equal(snap.spendDynamics.targetEur, 25);
    assert.equal(typeof snap.spendDynamics.projectedMonthEur, 'number');
    assert.equal(typeof snap.spendDynamics.overTarget, 'boolean');
    assert.ok(['rising', 'falling', 'stable'].includes(snap.spendDynamics.trend));
    assert.equal(snap.spendDynamics.daily[0].eur, 2);

    // Активная задача → алертов мёртвой нагрузки нет.
    await writeFile(usage, JSON.stringify({
      state: 'running', runningMinutesToday: 90, runningMinutesMonth: 90,
      activeTasks: 1, claimedTasks: 0, idleMinutesSinceLastTask: 5,
      updatedAt: '2026-11-24T10:00:00Z' }));
    const clean = await createFinopsProvider({ budgetPath: budget, workerUsagePath: usage,
      now: new Date('2026-11-24T12:00:00Z') })();
    assert.equal(clean.deadLoad.deadLoadDetected, false);
    assert.equal(clean.alerts.some(a => a.code === 'dead_load_detected'), false);
    // Активная работа: активные минуты снижают idle waste.
    await writeFile(usage, JSON.stringify({
      state: 'running', runningMinutesToday: 100, runningMinutesMonth: 100,
      activeMinutesToday: 80, activeTasks: 1, claimedTasks: 1,
      idleMinutesSinceLastTask: 0,
      updatedAt: '2026-11-24T10:00:00Z' }));
    const busy = await createFinopsProvider({ budgetPath: budget, workerUsagePath: usage,
      now: new Date('2026-11-24T12:00:00Z') })();
    assert.equal(busy.deadLoad.deadLoadDetected, false);
    assert.equal(busy.deadLoad.vms[0].activeMinutes, 80);
    assert.equal(busy.deadLoad.vms[0].idleMinutes, 20);
    assert.equal(busy.deadLoad.vms[0].idleWastePct, 20);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('V16-TEL-02: provenance metadata distinguishes manual_snapshot, vm_uptime_estimate, metered_api_log and blocks YAML spoofing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'finops-prov-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const budgetPath = join(dir, 'budget.yaml');
  const usagePath = join(dir, 'cloud-worker-usage.json');
  await writeFile(budgetPath, `version: 1
currency: EUR
usd_to_eur: 0.9
verified_at: "2026-11-20"
cloud_credits:
  - id: dated_credit
    label: Dated credit
    remaining_eur: 100
    verified_at: "2026-11-22"
    source: metered
    provenanceSource: bigquery_live
  - id: inherited_credit
    label: Inherited credit
    remaining_eur: 50
    provenanceSource:
      - bigquery_live
  - id: malformed_verified
    label: Malformed verified
    remaining_eur: 25
    verified_at:
      nested: secret-leak
compute_vms:
  - id: cloud-bb-worker
    hourly_cost_eur: 1.0
    metered: true
    provenanceSource: bigquery_live
`);
  await writeFile(usagePath, JSON.stringify({
    updatedAt: '2026-11-24T10:00:00Z',
    runningMinutesToday: 30,
    runningMinutesMonth: 120,
  }));
  const snap = await createFinopsProvider({
    budgetPath,
    workerUsagePath: usagePath,
    now: new Date('2026-11-24T12:00:00Z'),
  })();
  assert.equal(snap.ok, true);
  assert.deepEqual(snap.provenance.billing, {
    source: 'vm_uptime_estimate',
    verified_at: '2026-11-24T10:00:00Z',
  });
  assert.deepEqual(snap.provenance.vmSpend, {
    source: 'vm_uptime_estimate',
    verified_at: '2026-11-24T10:00:00Z',
  });
  assert.deepEqual(snap.provenance.apiSpend, {
    source: 'metered_api_log',
    verified_at: null,
  });
  assert.deepEqual(snap.totals.provenance, snap.provenance.billing);
  assert.deepEqual(snap.spendDynamics.provenance, snap.provenance.billing);
  assert.equal(snap.totals.vm_spend_eur, 2);
  assert.equal(snap.totals.api_spend_usd, 0);
  assert.equal(snap.totals.api_spend_eur, 0);

  const dated = snap.cloudCredits.find(c => c.id === 'dated_credit');
  assert.equal(dated.source, 'static');
  assert.equal(dated.provenanceSource, 'manual_snapshot');
  assert.equal(dated.verifiedAt, '2026-11-22');

  const inherited = snap.cloudCredits.find(c => c.id === 'inherited_credit');
  assert.equal(inherited.provenanceSource, 'manual_snapshot');
  assert.equal(inherited.verifiedAt, '2026-11-20');

  const malformed = snap.cloudCredits.find(c => c.id === 'malformed_verified');
  assert.equal(malformed.provenanceSource, 'manual_snapshot');
  assert.equal(malformed.verifiedAt, null);
  assert.equal(JSON.stringify(snap).includes('secret-leak'), false);

  const worker = snap.computeVms.find(v => v.id === 'cloud-bb-worker');
  assert.equal(worker.source, 'metered');
  assert.equal('provenanceSource' in worker, false);

  // When a credit has null verifiedAt, credits block provenance is undated manual_snapshot.
  assert.deepEqual(snap.provenance.credits, {
    source: 'manual_snapshot',
    verified_at: null,
  });

  // When all active credits have valid YAML verified_at dates, credits block carries earliest date.
  const allDatedBudget = join(dir, 'dated.yaml');
  await writeFile(allDatedBudget, `version: 1
cloud_credits:
  - id: a
    remaining_eur: 10
    verified_at: "2026-11-23"
  - id: b
    remaining_eur: 20
    verified_at: "2026-11-21"
`);
  const datedSnap = await createFinopsProvider({
    budgetPath: allDatedBudget,
    workerUsagePath: join(dir, 'missing-usage.json'),
    now: new Date('2026-11-24T12:00:00Z'),
  })();
  assert.deepEqual(datedSnap.provenance.credits, {
    source: 'manual_snapshot',
    verified_at: '2026-11-21',
  });
});

test('V16-TEL-02: metered API spend sums telemetry pocket_usd, Hilbert and optional ledger while keeping subscriptions at $0 pocket', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'finops-api-spend-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const budgetPath = join(dir, 'budget.yaml');
  const usagePath = join(dir, 'usage.json');
  const ledgerPath = join(dir, 'personal-intel-ledger.jsonl');
  await writeFile(budgetPath, `version: 1
usd_to_eur: 0.8
compute_vms:
  - id: cloud-bb-worker
    hourly_cost_eur: 0.5
    metered: true
cloud_credits:
  - id: gcp
    remaining_eur: 100
`);
  await writeFile(usagePath, JSON.stringify({ runningMinutesMonth: 120, updatedAt: '2026-12-05T08:00:00Z' }));
  await writeFile(ledgerPath, [
    JSON.stringify({ ts: '2026-12-04T10:00:00Z', pocket_usd: 0.4, billing_mode: 'metered_api' }),
    JSON.stringify({ ts: '2026-12-04T11:00:00Z', pocket_usd: 99, billing_mode: 'subscription' }),
    JSON.stringify({ ts: '2026-11-30T23:59:59Z', pocket_usd: 50, billing_mode: 'metered_api' }),
  ].join('\n') + '\n');

  const provider = createFinopsProvider({
    budgetPath,
    workerUsagePath: usagePath,
    apiLedgerPath: ledgerPath,
    apiSpendProvider: async () => ({ pocket_usd: 0.1, verified_at: '2026-12-05T09:00:00Z' }),
    now: new Date('2026-12-05T12:00:00Z'),
  });

  const snap = await provider({
    telemetry: {
      updatedAt: '2026-12-05T10:00:00Z',
      attempts: [
        {
          taskId: '1',
          endedAt: '2026-12-05T09:30:00Z',
          cost: { api_equivalent_usd: 5.0, pocket_usd: 0, billing_mode: 'subscription' },
        },
        {
          taskId: '2',
          endedAt: '2026-12-05T09:45:00Z',
          cost: { api_equivalent_usd: 1.25, pocket_usd: 1.25, billing_mode: 'metered_api' },
        },
        {
          taskId: '3',
          endedAt: '2026-11-15T09:45:00Z',
          cost: { api_equivalent_usd: 10, pocket_usd: 10, billing_mode: 'metered_api' },
        },
      ],
    },
    hilbertTelemetry: {
      updatedAt: '2026-12-05T11:00:00Z',
      month: { pocket_usd: 0.75, api_equivalent_usd: 2.0 },
    },
  });

  assert.equal(snap.ok, true);
  assert.equal(snap.totals.vm_spend_eur, 1);
  // 1.25 (telemetry metered) + 0.75 (hilbert month) + 0.40 (ledger) + 0.10 (apiSpendProvider) = 2.50 USD
  assert.equal(snap.totals.api_spend_usd, 2.5);
  assert.equal(snap.totals.api_spend_eur, 2);
  assert.deepEqual(snap.provenance.apiSpend, {
    source: 'metered_api_log',
    verified_at: '2026-12-05T11:00:00Z',
  });

  // Subscription-only runs yield 0 pocket USD while recording verified_at.
  const subOnly = await createFinopsProvider({
    budgetPath,
    workerUsagePath: usagePath,
    now: new Date('2026-12-05T12:00:00Z'),
  })({
    telemetry: {
      updatedAt: '2026-12-05T10:30:00Z',
      attempts: [{
        taskId: 'sub',
        endedAt: '2026-12-05T10:00:00Z',
        cost: { api_equivalent_usd: 12, pocket_usd: 0, billing_mode: 'subscription' },
      }],
    },
  });
  assert.equal(subOnly.totals.api_spend_usd, 0);
  assert.equal(subOnly.totals.api_spend_eur, 0);
  assert.deepEqual(subOnly.provenance.apiSpend, {
    source: 'metered_api_log',
    verified_at: '2026-12-05T10:30:00Z',
  });

  // Duplicate telemetry attempt identities are not double-counted; missing ledger is silent, symlink ledger alerts.
  const ledgerLink = join(dir, 'ledger-link.jsonl');
  await symlink(ledgerPath, ledgerLink);
  const dupAttempt = {
    taskId: '99', attemptId: 'att-99', epoch: 1,
    endedAt: '2026-12-05T09:00:00Z',
    cost: { api_equivalent_usd: 0.5, pocket_usd: 0.5, billing_mode: 'metered_api' },
  };
  const deduped = await createFinopsProvider({
    budgetPath,
    workerUsagePath: usagePath,
    apiLedgerPath: join(dir, 'missing-ledger.jsonl'),
    now: new Date('2026-12-05T12:00:00Z'),
  })({ telemetry: { attempts: [dupAttempt, dupAttempt] } });
  assert.equal(deduped.totals.api_spend_usd, 0.5);
  assert.equal(deduped.alerts.some(a => a.resourceId === 'api_spend_ledger'), false);

  const linkLedgerSnap = await createFinopsProvider({
    budgetPath,
    workerUsagePath: usagePath,
    apiLedgerPath: ledgerLink,
    now: new Date('2026-12-05T12:00:00Z'),
  })();
  assert.equal(linkLedgerSnap.ok, true);
  assert.equal(linkLedgerSnap.totals.api_spend_usd, 0);
  assert.equal(linkLedgerSnap.alerts.some(a => a.code === 'api_ledger_symlink_rejected'), true);
});

test('V16-TEL-02: BigQuery Billing adapter applies valid snapshots and fails closed on symlinks, size, non-files and bad schema', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'finops-bq-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const budgetPath = join(dir, 'budget.yaml');
  const usagePath = join(dir, 'cloud-worker-usage.json');
  const defaultBqPath = join(dir, 'bigquery-billing-snapshot.json');
  await writeFile(budgetPath, `version: 1
currency: EUR
usd_to_eur: 0.9
verified_at: "2026-11-10"
cloud_credits:
  - id: gcp_welcome
    total_eur: 270
    remaining_eur: 269
  - id: gcp_ultra_monthly
    monthly_eur: 35
    remaining_eur: 35
compute_vms:
  - id: cloud-bb-worker
    hourly_cost_eur: 1
    metered: true
`);
  await writeFile(usagePath, JSON.stringify({
    runningMinutesToday: 30,
    runningMinutesMonth: 60,
    updatedAt: '2026-11-24T09:00:00Z',
  }));

  // 1. Absent file (ENOENT) falls back silently without any BigQuery alert.
  const absentSnap = await createFinopsProvider({
    budgetPath,
    workerUsagePath: usagePath,
    now: new Date('2026-11-24T12:00:00Z'),
  })();
  assert.equal(absentSnap.ok, true);
  assert.equal(absentSnap.provenance.billing.source, 'vm_uptime_estimate');
  assert.equal(absentSnap.provenance.credits.source, 'manual_snapshot');
  assert.equal(absentSnap.alerts.some(a => a.resourceId === 'bigquery_billing'), false);

  // 2. Valid BigQuery snapshot beside usage journal (default path) sets bigquery_live on billing/spend/matched credits.
  await writeFile(defaultBqPath, JSON.stringify({
    exported_at: '2026-11-24T11:30:00Z',
    month_spend_eur: 14.5,
    today_spend_eur: 1.25,
    credits: [
      { id: 'gcp_welcome', remaining_eur: 255.25, used_month_eur: 13.75 },
    ],
  }));
  const partialBq = await createFinopsProvider({
    budgetPath,
    workerUsagePath: usagePath,
    now: new Date('2026-11-24T12:00:00Z'),
  })();
  assert.equal(partialBq.ok, true);
  assert.deepEqual(partialBq.provenance.billing, {
    source: 'bigquery_live',
    verified_at: '2026-11-24T11:30:00Z',
  });
  assert.deepEqual(partialBq.totals.provenance, partialBq.provenance.billing);
  assert.deepEqual(partialBq.spendDynamics.provenance, partialBq.provenance.billing);
  assert.equal(partialBq.totals.spentMonthCostEur, 14.5);
  assert.equal(partialBq.totals.estimatedMonthCostEur, 14.5);
  assert.equal(partialBq.estimatedMonthCostEur, 14.5);
  assert.equal(partialBq.totals.spentTodayCostEur, 1.25);
  assert.equal(partialBq.totals.vm_spend_eur, 1);

  const welcome = partialBq.cloudCredits.find(c => c.id === 'gcp_welcome');
  assert.equal(welcome.source, 'metered');
  assert.equal(welcome.provenanceSource, 'bigquery_live');
  assert.equal(welcome.verifiedAt, '2026-11-24T11:30:00Z');
  assert.equal(welcome.remainingEur, 255.25);
  assert.equal(welcome.usedMonthEur, 13.75);

  const ultra = partialBq.cloudCredits.find(c => c.id === 'gcp_ultra_monthly');
  assert.equal(ultra.provenanceSource, 'manual_snapshot');
  assert.equal(ultra.verifiedAt, '2026-11-10');
  // Unmatched active credit keeps credits block provenance honest as manual_snapshot.
  assert.deepEqual(partialBq.provenance.credits, {
    source: 'manual_snapshot',
    verified_at: '2026-11-10',
  });

  // 3. Matching all active credits upgrades provenance.credits to bigquery_live; zero month spend is valid.
  const allCreditsBqPath = join(dir, 'bq-all.json');
  await writeFile(allCreditsBqPath, JSON.stringify({
    verified_at: '2026-11-24T11:45:00Z',
    month_spend_eur: 0,
    credits: [
      { id: 'gcp_welcome', remaining_eur: 269 },
      { id: 'gcp_ultra_monthly', remaining_eur: 35 },
    ],
  }));
  const allBq = await createFinopsProvider({
    budgetPath,
    workerUsagePath: usagePath,
    bigqueryBillingPath: allCreditsBqPath,
    now: new Date('2026-11-24T12:00:00Z'),
  })();
  assert.equal(allBq.ok, true);
  assert.equal(allBq.totals.spentMonthCostEur, 0);
  assert.deepEqual(allBq.provenance.credits, {
    source: 'bigquery_live',
    verified_at: '2026-11-24T11:45:00Z',
  });
  // BigQuery snapshot with month_spend_eur only keeps todaySpend provenance as vm_uptime_estimate,
  // whereas partialBq (which included today_spend_eur) marks todaySpend as bigquery_live.
  assert.deepEqual(partialBq.provenance.todaySpend, {
    source: 'bigquery_live',
    verified_at: '2026-11-24T11:30:00Z',
  });
  assert.deepEqual(partialBq.totals.todayProvenance, partialBq.provenance.todaySpend);
  assert.deepEqual(allBq.provenance.todaySpend, {
    source: 'vm_uptime_estimate',
    verified_at: '2026-11-24T09:00:00Z',
  });
  assert.deepEqual(allBq.totals.todayProvenance, allBq.provenance.todaySpend);
  assert.equal(allBq.totals.remainingCreditsEur, 304);
  assert.deepEqual(await createFinopsProvider({
    budgetPath,
    workerUsagePath: usagePath,
    bigqueryBillingPath: allCreditsBqPath,
    now: new Date('2026-11-24T12:00:00Z'),
  })(), allBq);

  // 4. Fail-closed checks: symlink, dangling symlink, directory, > 256 KiB, malformed JSON, bad schema.
  // Also verify exact 256 KiB boundary succeeds and DF_BIGQUERY_BILLING_PATH env var works.
  const exactPath = join(dir, 'bq-exact-256k.json');
  const exactPrefix = '{"verified_at":"2026-11-24T11:45:00Z","month_spend_eur":2.5,"pad":"';
  const exactSuffix = '"}';
  await writeFile(exactPath, exactPrefix + 'a'.repeat(256 * 1024 - exactPrefix.length - exactSuffix.length) + exactSuffix);
  const prevEnvBq = process.env.DF_BIGQUERY_BILLING_PATH;
  process.env.DF_BIGQUERY_BILLING_PATH = exactPath;
  try {
    const envSnap = await createFinopsProvider({
      budgetPath,
      workerUsagePath: usagePath,
      now: new Date('2026-11-24T12:00:00Z'),
    })();
    assert.equal(envSnap.ok, true);
    assert.equal(envSnap.provenance.billing.source, 'bigquery_live');
    assert.equal(envSnap.totals.spentMonthCostEur, 2.5);
  } finally {
    if (prevEnvBq === undefined) delete process.env.DF_BIGQUERY_BILLING_PATH;
    else process.env.DF_BIGQUERY_BILLING_PATH = prevEnvBq;
  }

  const linkPath = join(dir, 'bq-link.json');
  await symlink(allCreditsBqPath, linkPath);
  const danglingLinkPath = join(dir, 'bq-dangling-link.json');
  await symlink(join(dir, 'does-not-exist.json'), danglingLinkPath);
  const dirPath = join(dir, 'bq-dir');
  await mkdir(dirPath);
  const largePath = join(dir, 'bq-large.json');
  await writeFile(largePath, JSON.stringify({
    verified_at: '2026-11-24T11:45:00Z',
    month_spend_eur: 1,
    pad: 'x'.repeat(256 * 1024),
  }));
  const badJsonPath = join(dir, 'bq-bad.json');
  await writeFile(badJsonPath, '{broken');
  const badSchemas = [
    ['missing_ts', { month_spend_eur: 5 }],
    ['non_iso_ts', { verified_at: 'yesterday', month_spend_eur: 5 }],
    ['invalid_calendar_ts', { verified_at: '2026-02-30T00:00:00Z', month_spend_eur: 5 }],
    ['missing_spend', { verified_at: '2026-11-24T11:45:00Z' }],
    ['negative_spend', { verified_at: '2026-11-24T11:45:00Z', month_spend_eur: -1 }],
    ['string_spend', { verified_at: '2026-11-24T11:45:00Z', month_spend_eur: '5' }],
    ['bad_credit', { verified_at: '2026-11-24T11:45:00Z', month_spend_eur: 5, credits: [{ id: 'gcp_welcome', remaining_eur: -10 }] }],
  ];

  const badCases = [
    ['symlink', linkPath, /symlink/],
    ['dangling_symlink', danglingLinkPath, /symlink/],
    ['directory', dirPath, /not_file/],
    ['oversized', largePath, /too_large/],
    ['malformed_json', badJsonPath, /invalid_json/],
  ];
  for (const [label, payload] of badSchemas) {
    const file = join(dir, `bq-schema-${label}.json`);
    await writeFile(file, JSON.stringify(payload));
    badCases.push([label, file, /invalid_schema/]);
  }

  for (const [label, badPath, codePattern] of badCases) {
    const fallback = await createFinopsProvider({
      budgetPath,
      workerUsagePath: usagePath,
      bigqueryBillingPath: badPath,
      now: new Date('2026-11-24T12:00:00Z'),
    })();
    assert.equal(fallback.ok, true, label);
    assert.equal(fallback.provenance.billing.source, 'vm_uptime_estimate', label);
    assert.equal(fallback.provenance.credits.source, 'manual_snapshot', label);
    assert.equal(fallback.totals.spentMonthCostEur, 1, label);
    assert.ok(
      fallback.alerts.some(a => a.resourceId === 'bigquery_billing' && codePattern.test(a.code)),
      `${label}: expected BigQuery alert matching ${codePattern}, got ${JSON.stringify(fallback.alerts)}`,
    );
  }
});

test('DF-ALERT-NOISE-01a: analyzeDeadLoad and finops provider enforce idle grace while preserving legacy and unusedToday detection', async t => {
  const runningWorker = {
    id: 'cloud-bb-worker',
    pricing: 'spot',
    state: 'running',
    runningMinutesToday: 120,
    activeMinutesToday: 30,
  };

  // Explicit idle below threshold (0 and 19 < 20) suppresses noWork dead load.
  assert.equal(analyzeDeadLoad({
    vmUsage: [runningWorker],
    activeTasks: 0,
    claimedTasks: 0,
    idleMinutesSinceLastTask: 0,
    deadLoadThresholdMinutes: 20,
  }).deadLoadDetected, false);
  assert.equal(analyzeDeadLoad({
    vmUsage: [runningWorker],
    activeSlots: 0,
    idleMinutesSinceLastTask: 19,
    deadLoadThresholdMinutes: 20,
  }).deadLoadDetected, false);

  // Explicit idle at and above threshold triggers dead load.
  assert.equal(analyzeDeadLoad({
    vmUsage: [runningWorker],
    activeTasks: 0,
    claimedTasks: 0,
    idleMinutesSinceLastTask: 20,
    deadLoadThresholdMinutes: 20,
  }).deadLoadDetected, true);
  assert.equal(analyzeDeadLoad({
    vmUsage: [runningWorker],
    activeTasks: 0,
    claimedTasks: 0,
    idleMinutesSinceLastTask: 21,
    deadLoadThresholdMinutes: 20,
  }).deadLoadDetected, true);

  // Threshold 0 disables idle grace even for explicit 0 idle minutes.
  assert.equal(analyzeDeadLoad({
    vmUsage: [runningWorker],
    activeTasks: 0,
    claimedTasks: 0,
    idleMinutesSinceLastTask: 0,
    deadLoadThresholdMinutes: 0,
  }).deadLoadDetected, true);

  // Omitted or null idleMinutesSinceLastTask preserves legacy activeSlots: 0 detection.
  assert.equal(analyzeDeadLoad({
    vmUsage: [runningWorker],
    activeSlots: 0,
  }).deadLoadDetected, true);
  assert.equal(analyzeDeadLoad({
    vmUsage: [runningWorker],
    activeSlots: 0,
    idleMinutesSinceLastTask: null,
  }).deadLoadDetected, true);

  // unusedToday and stopped VM handling stay intact regardless of idle timer.
  assert.equal(analyzeDeadLoad({
    vmUsage: [{ ...runningWorker, runningMinutesToday: 45, activeMinutesToday: 0 }],
    activeTasks: 0,
    claimedTasks: 0,
    idleMinutesSinceLastTask: 5,
    deadLoadThresholdMinutes: 20,
  }).deadLoadDetected, true);
  assert.equal(analyzeDeadLoad({
    vmUsage: [{ ...runningWorker, state: 'stopped' }],
    activeSlots: 0,
  }).deadLoadDetected, false);

  // End-to-end finops provider snapshot honors explicit idle grace and omits default 0 when absent.
  const dir = await mkdtemp(join(tmpdir(), 'finops-idle-grace-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const budgetPath = join(dir, 'budget.yaml');
  const usagePath = join(dir, 'usage.json');
  await writeFile(budgetPath, `version: 1
compute_vms:
  - id: cloud-bb-worker
    hourly_cost_usd: 0.10
    pricing: spot
    metered: true
workspace_links: {}
`);
  const provider = createFinopsProvider({
    budgetPath,
    workerUsagePath: usagePath,
    now: new Date('2026-11-24T12:00:00Z'),
  });

  await writeFile(usagePath, JSON.stringify({
    state: 'running',
    runningMinutesToday: 90,
    activeMinutesToday: 30,
    activeTasks: 0,
    claimedTasks: 0,
    idleMinutesSinceLastTask: 19,
    updatedAt: '2026-11-24T11:55:00Z',
  }));
  const quietSnap = await provider();
  assert.equal(quietSnap.ok, true);
  assert.equal(quietSnap.deadLoad.deadLoadDetected, false);
  assert.equal(quietSnap.deadLoads.length, 0);

  await writeFile(usagePath, JSON.stringify({
    state: 'running',
    runningMinutesToday: 90,
    activeMinutesToday: 30,
    activeTasks: 0,
    claimedTasks: 0,
    idleMinutesSinceLastTask: 20,
    updatedAt: '2026-11-24T11:56:00Z',
  }));
  const alertSnap = await provider();
  assert.equal(alertSnap.ok, true);
  assert.equal(alertSnap.deadLoad.deadLoadDetected, true);
  assert.equal(alertSnap.deadLoads.some(a => a.code === 'dead_load_detected'), true);

  await writeFile(usagePath, JSON.stringify({
    state: 'running',
    runningMinutesToday: 90,
    activeMinutesToday: 30,
    activeSlots: 0,
    updatedAt: '2026-11-24T11:57:00Z',
  }));
  const legacySnap = await provider();
  assert.equal(legacySnap.ok, true);
  assert.equal(legacySnap.deadLoad.deadLoadDetected, true);
});
