// Тесты Control Room (V2-3): origin-guard (DNS-rebinding/CSRF),
// sanitizeTerminalText, net-health, aggregator (405/read-only, snapshot
// колонки, гигиена контекста Лида, Branch Drift индикатор, ring-limit, SSE),
// df-herd --once smoke.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdtemp, mkdir, rm, symlink, writeFile, readFile, readdir, utimes } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { get, request } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { isAllowedHost, isAllowedOrigin, isAllowedFetchSite, sanitizeTerminalText,
  escapeHtml, SECURITY_HEADERS } from './origin-guard.mjs';
import { createNetHealthMonitor } from './net-health.mjs';
import * as aggregator from './aggregator.mjs';
import * as board from './board-observer.mjs';
import * as fleet from './telemetry-fleet.mjs';
import { createBoardObserver,
  createBranchDriftProvider, createModelsProvider, createTelemetryProvider,
  buildActiveTrees, buildFleetTelemetry, normalizeFleetHost, readKillSwitchState,
  readRequestBody, OWNER_WRITE_BODY_TIMEOUT_MS, RING_LIMIT } from './aggregator.mjs';
import { buildSpendDynamics, createFinopsProvider } from './finops.mjs';
import vm from 'node:vm';

const execFileAsync = promisify(execFile);
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

// A test may opt into its own registry; never discover slots from the host.
const createControlRoomAggregator = options => aggregator.createControlRoomAggregator({ slotRegistryDir: null, hilbertUsagePath: null, ...options });

const httpGet = url => new Promise((resolve, reject) => {
  const req = get(url, res => {
    let body = '';
    res.on('data', c => { body += c; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
  });
  req.on('error', reject);
});
const httpRequest = (url, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
  const u = new URL(url);
  const req = get({ hostname: u.hostname, port: u.port, path: u.pathname,
    headers: { Host: u.host, ...headers }, method }, res => {
    let body = '';
    res.on('data', c => { body += c; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
  });
  req.on('error', reject);
});

async function withServer(deps, fn) {
  const server = createControlRoomAggregator({ port: 0, ...deps });
  await server.start();
  try {
    await fn(server, `http://127.0.0.1:${server.port}`);
  } finally {
    await server.stop();
  }
}

// --- origin-guard -------------------------------------------------------------

test('host: допускается loopback, чужие hostname/порт отвергаются', () => {
  assert.equal(isAllowedHost('127.0.0.1:44110', 44110), true);
  assert.equal(isAllowedHost('localhost:44110', 44110), true);
  assert.equal(isAllowedHost('attacker.localhost:44110', 44110), true);
  // DNS-rebinding: чужой хост на наш IP.
  assert.equal(isAllowedHost('evil.example.com:44110', 44110), false);
  assert.equal(isAllowedHost('0.0.0.0:44110', 44110), false);
  assert.equal(isAllowedHost('', 44110), false);
  assert.equal(isAllowedHost(undefined, 44110), false);
  // Другой порт — rebinding на соседний сервис.
  assert.equal(isAllowedHost('127.0.0.1:9999', 44110), false);
  assert.equal(isAllowedHost('[::1]:44110', 44110), true);
  assert.equal(isAllowedHost('::1', 80), true);
  assert.equal(isAllowedHost('localhost:abc', 44110), false);
  assert.equal(isAllowedHost('localhost:44110garbage', 44110), false);
  assert.equal(isAllowedHost('[::1]garbage', 44110), false);
  assert.equal(isAllowedHost('[::1]:abc', 44110), false);
  assert.equal(isAllowedHost('.localhost', 44110), false);
  assert.equal(isAllowedHost('bad_host.localhost:44110', 44110), false);
  assert.equal(isAllowedHost('-bad.localhost:44110', 44110), false);
});

test('origin: отсутствие допустимо, чужой origin отвергается', () => {
  assert.equal(isAllowedOrigin(undefined, 44110), true);
  assert.equal(isAllowedOrigin('', 44110), true);
  assert.equal(isAllowedOrigin('null', 44110), false);
  assert.equal(isAllowedOrigin('http://127.0.0.1:44110', 44110), true);
  assert.equal(isAllowedOrigin('http://[::1]:44110', 44110), true);
  assert.equal(isAllowedOrigin('http://localhost', 44110), false);
  assert.equal(isAllowedOrigin('http://localhost', 80), true);
  assert.equal(isAllowedOrigin('https://localhost', 443), true);
  assert.equal(isAllowedOrigin('https://localhost', 44110), false);
  assert.equal(isAllowedOrigin('http://localhost:44110/path', 44110), false);
  assert.equal(isAllowedOrigin('http://user@localhost:44110', 44110), false);
  assert.equal(isAllowedOrigin('https://evil.example.com', 44110), false);
  assert.equal(isAllowedOrigin('file:///tmp/x', 44110), false);
  assert.equal(isAllowedOrigin('javascript:alert(1)', 44110), false);
});

test('sanitizeTerminalText: режет ANSI/OSC/control, сохраняет текст', () => {
  const dirty = 'ok \x1b]52;c;aGVsbG8=\x07 clip \x1b]8;;http://evil\x07link' +
    '\x1b\\ \x1b[2J\x1b[H\x07\x00\x1b[31mred\x1b[0m end';
  const out = sanitizeTerminalText(dirty);
  assert.equal(out.includes('\x1b'), false, JSON.stringify(out));
  assert.equal(out.includes('\x07'), false);
  assert.equal(out.includes('aGVsbG8'), false);
  assert.ok(out.includes('clip'));
  assert.ok(out.includes('red'));
  assert.equal(sanitizeTerminalText(null), '');
  assert.equal(sanitizeTerminalText(42), '');
  assert.equal(sanitizeTerminalText('line\n\ttab'), 'line\n\ttab');
});

test('sanitizeTerminalText: режет bidi-спуфинг, сохраняет текст', () => {
  const out = sanitizeTerminalText('a\u202Eb\u202Ac\u2066d\u200Ee\u061Cf\u200F');
  assert.equal(out, 'abcdef');
});

test('escapeHtml экранирует XSS-векторы', () => {
  assert.equal(escapeHtml('<script>"x"</script>'),
    '&lt;script&gt;&quot;x&quot;&lt;/script&gt;');
});

// --- net-health -----------------------------------------------------------------

test('net-health: classify + stale-while-revalidate + cloud/hot metrics', async () => {
  const calls = [];
  const dir = await mkdtemp(join(tmpdir(), 'cr-net-'));
  try {
    const cloud = join(dir, 'cloud.json');
    await writeFile(cloud, JSON.stringify({ status: 'running', updatedAt: Date.now() }));
    const monitor = createNetHealthMonitor({
      probes: [{ name: 'llm', url: 'http://probe' },
        { name: 'blocked', url: 'http://block' }],
      fetchImpl: async url => {
        calls.push(url);
        if (url === 'http://block') return { status: 403 };
        return { status: 200 };
      },
      cloudStatePath: cloud,
      now: () => 1_000_000 });
    const first = await monitor.snapshot();
    assert.equal(first.probes[0].status, 'pending'); // cached_bg
    await new Promise(r => setTimeout(r, 20));
    const second = await monitor.snapshot();
    assert.equal(second.probes.find(p => p.name === 'llm').status, 'ok');
    assert.equal(second.probes.find(p => p.name === 'blocked').status, 'blocked');
    assert.equal(second.cloudWorker.status, 'running');
    assert.ok(second.host.mem.totalBytes > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('net-health: stale cloud journal → status stale', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-net-'));
  try {
    const cloud = join(dir, 'cloud.json');
    await writeFile(cloud, JSON.stringify({ status: 'running', updatedAt: 1 }));
    const monitor = createNetHealthMonitor({ cloudStatePath: cloud, now: () => Date.now() });
    const snap = await monitor.snapshot();
    assert.equal(snap.cloudWorker.status, 'stale');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('net-health: default fetcher forwards HEAD options and cancels response body', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  let cancelled = 0;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts });
    return { status: 200, body: { cancel: async () => { cancelled += 1; } } };
  };
  try {
    const monitor = createNetHealthMonitor({
      probes: [{ name: 'llm', url: 'http://probe.example' }], now: () => 0 });
    await monitor.snapshot();
    for (let i = 0; i < 20 && cancelled === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.method, 'HEAD');
    assert.equal(calls[0].opts.redirect, 'manual');
    assert.ok(calls[0].opts.signal);
    assert.equal(cancelled, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('net-health: concurrent refreshes are deduplicated per probe name', async () => {
  const calls = [];
  let release;
  const monitor = createNetHealthMonitor({
    probes: [{ name: 'llm', url: 'http://probe.example' }],
    fetchImpl: (url, opts) => new Promise(resolve => {
      calls.push({ url, opts });
      release = resolve;
    }),
    now: () => 0 });
  const first = monitor.snapshot();
  const second = monitor.snapshot();
  await Promise.all([first, second]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.method, 'HEAD');
  release({ status: 200 });
  for (let i = 0; i < 20; i++) {
    const snap = await monitor.snapshot();
    if (snap.probes[0].status === 'ok') break;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  const settled = await monitor.snapshot();
  assert.equal(settled.probes[0].status, 'ok');
  assert.equal(calls.length, 1);
});

// --- aggregator -----------------------------------------------------------------

test('aggregator: worker-state CLI flags override the environment and legacy default', () => {
  const state = { XDG_STATE_HOME: '/xdg' };
  const env = { ...state, DF_WORKER_STATE_FILE: '/env/state.json' };
  const resolve = (argv, environment) => aggregator.parseControlRoomArgs(argv, environment).workerStatePath;
  assert.equal(resolve([], {}), join(homedir(), '.local', 'state', 'darkfactory', 'cloud-worker-state.json'));
  assert.equal(resolve([], state), '/xdg/darkfactory/cloud-worker-state.json');
  assert.equal(resolve([], env), '/env/state.json');
  assert.equal(resolve(['--cloud-state', '/legacy.json'], env), '/legacy.json');
  assert.equal(resolve(['--worker-state-file', '/cli.json', '--cloud-state', '/legacy.json'], env), '/cli.json');
});

test('aggregator: existing public entry point preserves provider exports and server API', () => {
  for (const [source, names] of [
    [board, ['BOARD_API_PATH', 'normalizeBoardBaseUrl', 'loadBoardTasksFromApi', 'createBoardObserver',
      'createBranchDriftProvider', 'buildBoardExplorer']],
    [fleet, ['DEFAULT_TELEMETRY_DIR', 'TELEMETRY_MAX_BYTES', 'TELEMETRY_MAX_FILES',
      'createTelemetryProvider', 'FLEET_STALE_MS', 'FLEET_MAX_FILE_BYTES', 'normalizeFleetHost',
      'readFleetTelemetryFiles', 'createFleetHostsProvider', 'buildFleetTelemetry', 'createModelsProvider',
      'EVENTS_TAIL_CHUNK_BYTES', 'EVENTS_TAIL_MAX_BYTES_PER_FILE', 'buildActiveTrees', 'buildRepoSlots']],
  ]) {
    for (const name of names) {
      assert.ok(Object.hasOwn(source, name), name);
      assert.equal(aggregator[name], source[name], name);
    }
  }
  for (const name of ['loadBbThreadsFromCli', 'readRequestBody', 'readKillSwitchState', 'createControlRoomAggregator']) {
    assert.equal(typeof aggregator[name], 'function', name);
  }
  for (const name of ['DEFAULT_PORT', 'RING_LIMIT', 'OWNER_WRITE_MAX_BODY_BYTES', 'OWNER_WRITE_BODY_TIMEOUT_MS',
    'OWNER_IDEMPOTENCY_TTL_MS', 'OWNER_IDEMPOTENCY_MAX_ENTRIES']) {
    assert.equal(typeof aggregator[name], 'number', name);
  }
});

test('aggregator: GET/HEAD допускаются, мутирующие методы → 405', async () => {
  await withServer({}, async (server, base) => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await httpRequest(`${base}/api/snapshot`, {}, method);
      assert.equal(res.status, 405, method);
      assert.equal(JSON.parse(res.body).error, 'method_not_allowed');
    }
    const res = await httpGet(`${base}/api/health`);
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).ok, true);
  });
});

test('aggregator: чужой Host → 403 (DNS-rebinding), чужой Origin → 403 (CSRF)', async () => {
  await withServer({}, async (server, base) => {
    const badHost = await httpRequest(`${base}/api/health`,
      { Host: 'evil.example.com:80' });
    assert.equal(badHost.status, 403);
    assert.equal(JSON.parse(badHost.body).error, 'forbidden_host');
    const badOrigin = await httpRequest(`${base}/api/health`,
      { Origin: 'https://evil.example.com' });
    assert.equal(badOrigin.status, 403);
    assert.equal(JSON.parse(badOrigin.body).error, 'forbidden_origin');
    const good = await httpRequest(`${base}/api/health`,
      { Origin: 'http://localhost:' + server.port });
    assert.equal(good.status, 200);
  });
});

test('aggregator: строгие security-заголовки на всех ответах', async () => {
  await withServer({}, async (server, base) => {
    const res = await httpGet(`${base}/api/health`);
    const csp = res.headers['content-security-policy'];
    assert.ok(csp.includes("default-src 'self'"));
    assert.ok(!csp.includes('unsafe-eval'));
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
  });
});

test('aggregator: snapshot колонки по состояниям Board', async () => {
  const tasks = [
    { task_id: 'T1', state: 'claimed', title: 'run' },
    { task_id: 'T2', state: 'ready', title: 'queue' },
    { task_id: 'T3', state: 'blocked', title: 'owner',
      blocked: { question: 'Пушить?', question_id: 'Q9' } },
    { task_id: 'T4', state: 'completed', title: 'done' }];
  await withServer({ boardTasksProvider: async () => tasks },
    async (server, base) => {
      const res = await httpGet(`${base}/api/snapshot`);
      const snap = JSON.parse(res.body);
      assert.equal(snap.running.length, 1);
      assert.equal(snap.queued.length, 1);
      assert.equal(snap.needsOwner.length, 1);
      assert.equal(snap.needsOwner[0].question, 'Пушить?');
      assert.ok(snap.needsOwner[0].cli.includes('Q9'));
      assert.equal(snap.recentlyCompleted.length, 1);
    });
});

test('aggregator V2-8: activeTrees hierarchy, boardExplorer groups and repoSlots warning', async () => {
  const fixedNow = Date.parse('2026-01-01T01:00:00.000Z');
  const telemetryProvider = async () => ({ attempts: [{
    task_id: 'T9', attempt_id: 'att-9', epoch: 1, outcome: 'done', repo_id: 'repo-gamma',
    channel: 'darkfactory', title: 'Telemetry done',
    started_at: '2026-01-01T00:00:00.000Z', ended_at: '2026-01-01T00:30:00.000Z',
    phases_ms: { spawn: 1000, worker: 600000, l1_local: 60000, tamper: 30000,
      l3_visual: null, l2_critic: 120000, arbiter: null, total: 1800000 },
    rounds: { total: 2, rework: 1, pass: 1, arbitration: 1, open: 0,
      gates: { l1: 1, tamper: 1, l2: 1, arbiter: 1 } },
    models: { worker: { provider: 'acp-devin', model: 'swe-2-high' },
      critic: { provider: 'google', model: 'gemini-review' },
      arbiter: { provider: 'openai', model: 'sol-arbiter' } },
    tokens: { worker: { input: 1000, output: 200, cached: 300 }, critic: null, arbiter: null },
    costs: { worker: 1.2, critic: 0.3 },
  }] });
  const tasks = [
    { task_id: 'T1', state: 'claimed', title: 'Active tree', channel: 'darkfactory',
      labels: { repo_id: 'repo-alpha', priority: 'P1' }, priority: 'P1',
      updatedAt: '2026-01-01T00:59:00.000Z' },
    { task_id: 'T2', state: 'claimed', title: 'Second writer', channel: 'darkfactory',
      labels: { repo_id: 'repo-alpha', priority: 'P2' } },
    { task_id: 'T3', state: 'ready', title: 'Idea', channel: 'ideas',
      labels: { repo_id: 'repo-beta', priority: 'P3' }, receiptSha: 'a'.repeat(40) },
    { task_id: 'T4', state: 'waiting', title: 'Waiting', channel: 'darkfactory/friction',
      labels: { repo_id: 'repo-beta' } },
    { task_id: 'T5', state: 'blocked', title: 'Blocked', channel: 'ideas',
      labels: { repo_id: 'repo-beta' } },
    { task_id: 'T6', state: 'completed', title: 'Done', channel: 'optimization/core',
      labels: { repo_id: 'repo-gamma' }, receiptSha: 'b'.repeat(40) },
    { task_id: 'T9', state: 'completed', title: 'Telemetry done', channel: 'darkfactory',
      labels: { repo_id: 'repo-gamma' } },
  ];
  const server = createControlRoomAggregator({ port: 0, now: () => fixedNow,
    boardTasksProvider: async () => tasks, telemetryProvider });
  server.ingest({ kind: 'phase', phase: 'working', task_id: 'T1', attempt_id: 'att-1', epoch: 1,
    ts: '2026-01-01T00:00:00.000Z', channel: 'darkfactory', model: 'acp-devin/swe-2-high', tokens: 1234,
    detail: { threadId: 'thr-worker', branch: 'feat/t1', contextPct: 47, cacheStatus: 'hit' } });
  server.ingest({ kind: 'stage.started', phase: 'stages', task_id: 'T1', attempt_id: 'att-1', epoch: 1,
    ts: '2026-01-01T00:05:00.000Z', detail: { stage: 'l1_local' } });
  server.ingest({ kind: 'stage.completed', phase: 'stages', task_id: 'T1', attempt_id: 'att-1', epoch: 1,
    ts: '2026-01-01T00:10:00.000Z', detail: { stage: 'l1_local', verdict: 'PASS' } });
  server.ingest({ kind: 'stage.completed', phase: 'stages', task_id: 'T1', attempt_id: 'att-1', epoch: 1,
    ts: '2026-01-01T00:12:00.000Z', detail: { stage: 'tamper', verdict: 'PASS' } });
  server.ingest({ kind: 'stage.completed', phase: 'stages', task_id: 'T1', attempt_id: 'att-1', epoch: 1,
    ts: '2026-01-01T00:13:00.000Z', detail: { stage: 'scope_fence', verdict: 'PASS' } });
  server.ingest({ kind: 'stage.started', phase: 'stages', task_id: 'T1', attempt_id: 'att-1', epoch: 1,
    ts: '2026-01-01T00:15:00.000Z', model: 'google/gemini-review', detail: { stage: 'l2_critic' } });

  const snap = await server.snapshot();
  const tree = snap.activeTrees.find(item => item.taskId === 'T1');
  assert.ok(tree, 'T1 tree exists');
  assert.equal(tree.title, 'Active tree');
  assert.equal(tree.channel, 'darkfactory');
  assert.equal(tree.repoId, 'repo-alpha');
  assert.equal(tree.status, 'running');
  assert.equal(tree.elapsedMs, 3600000);
  assert.equal(tree.worker.threadId, 'thr-worker');
  assert.equal(tree.worker.provider, 'acp-devin');
  assert.equal(tree.worker.model, 'swe-2-high');
  assert.equal(tree.worker.branch, 'feat/t1');
  assert.equal(tree.worker.contextPct, 47);
  assert.equal(tree.worker.cacheStatus, 'hit');
  assert.equal(tree.worker.tokens, 1234);
  assert.deepEqual(tree.stages.map(stage => stage.kind),
    ['l1_local', 'tamper', 'scope_fence', 'l2_critic', 'arbiter']);
  assert.equal(tree.stages[0].status, 'pass');
  assert.equal(tree.stages[0].elapsedMs, 300000);
  assert.equal(tree.stages[1].status, 'pass');
  assert.equal(tree.stages[2].status, 'pass');
  assert.equal(tree.stages[3].status, 'running');
  assert.equal(tree.stages[3].model, 'gemini-review');
  assert.equal(tree.stages[4].status, 'pending');

  const telemetryTree = snap.activeTrees.find(item => item.taskId === 'T9');
  assert.ok(telemetryTree, 'telemetry tree exists');
  assert.equal(telemetryTree.status, 'done');
  assert.equal(telemetryTree.rounds, 2);
  assert.equal(telemetryTree.reworkRounds, 1);
  assert.equal(telemetryTree.estCostUsd, 1.5);
  assert.equal(telemetryTree.burnRatePerHr, 3);
  assert.equal(telemetryTree.worker.model, 'swe-2-high');
  assert.deepEqual(telemetryTree.worker.tokens, { input: 1000, output: 200, cached: 300 });
  assert.equal(telemetryTree.stages.find(stage => stage.kind === 'l2_critic').elapsedMs, 120000);
  assert.equal(telemetryTree.stages.find(stage => stage.kind === 'arbiter').status, 'skipped');

  assert.equal(snap.repoSlots.defaultMaxPerRepo, 1);
  assert.equal(snap.repoSlots.activeByRepo['repo-alpha'], 2);
  assert.equal(snap.repoSlots.multiWriterWarnings.length, 1);
  assert.ok(snap.repoSlots.multiWriterWarnings[0].includes('repo-alpha'));

  const df = snap.boardExplorer.channels.find(channel => channel.name === 'darkfactory');
  const ideas = snap.boardExplorer.channels.find(channel => channel.name === 'ideas');
  const friction = snap.boardExplorer.channels.find(channel => channel.name === 'darkfactory/friction');
  const optimization = snap.boardExplorer.channels.find(channel => channel.name === 'optimization/core');
  assert.ok(df && ideas && friction && optimization);
  assert.deepEqual(df.counts, { ready: 0, claimed: 2, waiting: 0, blocked: 0, completed: 1 });
  assert.deepEqual(ideas.counts, { ready: 1, claimed: 0, waiting: 0, blocked: 1, completed: 0 });
  assert.equal(friction.counts.waiting, 1);
  assert.equal(optimization.counts.completed, 1);
  const betaProject = snap.boardExplorer.projects.find(project => project.id === 'repo-beta');
  assert.ok(betaProject, 'repo-beta project board exists');
  assert.deepEqual(betaProject.lanes.ready.map(task => task.id), ['T3', 'T4']);
  assert.deepEqual(betaProject.lanes.blocked.map(task => task.id), ['T5']);
  assert.equal(betaProject.counts.ready, 2);
  assert.equal(betaProject.counts.blocked, 1);
  const readyIdea = ideas.tasks.find(task => task.id === 'T3');
  assert.equal(readyIdea.priority, 'P3');
  assert.equal(readyIdea.repoId, 'repo-beta');
  assert.equal(readyIdea.receiptSha, 'a'.repeat(40));
  assert.equal(df.tasks.find(task => task.id === 'T1').updatedAt, '2026-01-01T00:59:00.000Z');
});

test('activeTrees: failed terminal attempts do not turn elapsed gates into passes; adaptive decisions do not run stages', () => {
  const telemetry = (overrides) => ({
    task_id: 'TH', attempt_id: 'att-hold', epoch: 1,
    started_at: '2026-01-01T00:00:00.000Z', ended_at: '2026-01-01T00:10:00.000Z',
    phases_ms: { l1_local: 1000, tamper: 500, l2_critic: 2000, total: 3500 },
    rounds: { total: 1, rework: 0, pass: 0, arbitration: 0, open: 0, gates: {} },
    ...overrides,
  });
  const trees = buildActiveTrees({
    now: () => Date.parse('2026-01-01T01:00:00.000Z'),
    tasks: [
      { task_id: 'TH', state: 'hold', title: 'hold' },
      { task_id: 'TM', state: 'hold', title: 'metadata failure' },
      { task_id: 'TO', state: 'hold', title: 'object phase failure' },
      { task_id: 'TA', state: 'claimed', title: 'adaptive' },
    ],
    telemetryAttempts: [
      telemetry({ outcome: 'hold', reason: 'review_error: critic crashed',
        rounds: { total: 1, rework: 0, pass: 0, arbitration: 0, open: 0, gates: { l2: 1 } } }),
      telemetry({ task_id: 'TM', attempt_id: 'att-meta', outcome: 'fail', reason: null,
        phase_failures: ['l2_critic'] }),
      telemetry({ task_id: 'TO', attempt_id: 'att-object', outcome: 'review_error', reason: null,
        phases_ms: { l2_critic: { ms: 2000, fail: true }, total: 2000 } }),
    ],
    events: [{ task_id: 'TA', attempt_id: 'att-adaptive', epoch: 1,
      kind: 'adaptive_gate_decision', phase: 'l1_local', ts: '2026-01-01T00:30:00.000Z' }],
  });
  const stage = (tree, kind) => tree.stages.find(item => item.kind === kind);
  const hold = trees.find(tree => tree.taskId === 'TH');
  assert.equal(stage(hold, 'l1_local').status, 'pass');
  assert.equal(stage(hold, 'tamper').status, 'pass');
  assert.equal(stage(hold, 'l2_critic').status, 'fail');
  assert.match(stage(hold, 'l2_critic').reason, /review_error/);
  const metadata = trees.find(tree => tree.taskId === 'TM');
  assert.equal(stage(metadata, 'l2_critic').status, 'fail');
  const objectFailure = trees.find(tree => tree.taskId === 'TO');
  assert.equal(stage(objectFailure, 'l2_critic').status, 'fail');
  assert.equal(stage(objectFailure, 'l2_critic').elapsedMs, 2000);
  const adaptive = trees.find(tree => tree.taskId === 'TA');
  assert.equal(stage(adaptive, 'l1_local').status, 'pending');
});

test('activeTrees: telemetry is matched to live events by attempt and epoch', () => {
  const attempt = (taskId, attemptId, epoch, cost) => ({
    task_id: taskId, attempt_id: attemptId, epoch, outcome: 'done', open: false,
    cost_usd: cost,
    started_at: '2026-01-01T00:00:00.000Z', ended_at: '2026-01-01T00:10:00.000Z',
    phases_ms: { l2_critic: 1000, total: 2000 },
    rounds: { total: 4, rework: 3, pass: 1, arbitration: 0, open: 0, gates: {} },
  });
  const trees = buildActiveTrees({
    now: () => Date.parse('2026-01-01T01:00:00.000Z'),
    tasks: [
      { task_id: 'TMIX', state: 'claimed', title: 'new attempt' },
      { task_id: 'TMATCH', state: 'claimed', title: 'same attempt' },
    ],
    telemetryAttempts: [
      attempt('TMIX', 'att-old', 1, 9),
      attempt('TMATCH', 'att-current', 1, 2.5),
    ],
    events: [
      { task_id: 'TMIX', attempt_id: 'att-new', epoch: 2, kind: 'phase', phase: 'working',
        ts: '2026-01-01T00:30:00.000Z' },
      { task_id: 'TMATCH', attempt_id: 'att-current', epoch: 1, kind: 'phase', phase: 'working',
        ts: '2026-01-01T00:31:00.000Z' },
    ],
  });
  const mixed = trees.find(tree => tree.taskId === 'TMIX');
  assert.equal(mixed.status, 'running');
  assert.equal(mixed.estCostUsd, null);
  assert.notEqual(mixed.rounds, 4);
  assert.equal(mixed.stages.find(stage => stage.kind === 'l2_critic').status, 'pending');
  const matching = trees.find(tree => tree.taskId === 'TMATCH');
  assert.equal(matching.status, 'done');
  assert.equal(matching.estCostUsd, 2.5);
  assert.equal(matching.rounds, 4);
});

test('checkpoint observations do not leak across working rounds or attempts', () => {
  const base = { task_id: '42', role: 'controller', epoch: 1, attempt_id: 'a',
    phase: 'working', project: 'p', channel: 'ch' };
  const checkpoint = text => ({ text, source: 'worker', phase: 'working', updatedAt: '2026-01-01T00:00:00.000Z' });
  const events = [
    { ...base, seq: 1, kind: 'phase' },
    { ...base, seq: 2, kind: 'checkpoint', checkpoint: checkpoint('round one note') },
    { ...base, seq: 3, kind: 'phase', phase: 'checking' },
    { ...base, seq: 4, kind: 'phase', phase: 'working' },
  ];
  const active = extra => buildActiveTrees({ tasks: [{ task_id: '42', state: 'claimed' }], events: extra })
    .find(tree => tree.taskId === '42');
  assert.equal(active(events).checkpoint, undefined);
  assert.equal(active([...events,
    { ...base, seq: 5, kind: 'checkpoint', attempt_id: 'other', checkpoint: checkpoint('foreign note') },
  ]).checkpoint, undefined);
});

test('aggregator V2-8: additive snapshot preserves existing keys', async () => {
  const server = createControlRoomAggregator({ port: 0, telemetryProvider: async () => null });
  const snap = await server.snapshot();
  for (const key of ['ts', 'reconcile', 'running', 'queued', 'needsOwner', 'recentlyCompleted',
    'boardStatus', 'health', 'sessions', 'sessionHygiene', 'branchDrift', 'netHealth', 'telemetry',
    'models', 'finops', 'eventsTail', 'attemptsTracked', 'adaptiveGates']) {
    assert.ok(Object.hasOwn(snap, key), key);
  }
  for (const key of ['activeTrees', 'boardExplorer', 'repoSlots']) {
    assert.ok(Object.hasOwn(snap, key), key);
  }
});

test('aggregator V2-9: adaptiveGates summary exposes thresholds and per-repo rollback stats', async () => {
  const telemetryProvider = async () => ({ attempts: [
    { task_id: 'AG1', repo_id: 'repo-adaptive', outcome: 'done', open: false },
    { task_id: 'AG2', repo_id: 'repo-adaptive', outcome: 'rolled_back', open: false },
    { task_id: 'AG3', repo_id: 'repo-adaptive', outcome: 'done', open: false },
    { task_id: 'AG4', repo_id: 'repo-adaptive', outcome: 'done', open: false },
    { task_id: 'AG5', repo_id: 'repo-adaptive', outcome: 'done', open: false },
    { task_id: 'AG6', repo_id: 'repo-adaptive', outcome: 'done', open: true },
  ] });
  const server = createControlRoomAggregator({ port: 0, telemetryProvider,
    modelsProvider: null, finopsProvider: null });
  const snap = await server.snapshot();
  assert.equal(snap.adaptiveGates.fastMaxMs, 90000);
  assert.equal(snap.adaptiveGates.asyncMinMs, 120000);
  assert.equal(snap.adaptiveGates.breakerTripRate, 0.1);
  assert.equal(snap.adaptiveGates.breakerRecoverRate, 0.05);
  const repo = snap.adaptiveGates.repos['repo-adaptive'];
  assert.equal(repo.totalRuns, 5);
  assert.equal(repo.rollbacks, 1);
  assert.equal(repo.rollbackRate, 0.2);
  assert.equal(repo.circuitBreakerOpen, true);
});

test('aggregator: sessionHygiene помечает сессию Лида с двумя задачами как dirty', async () => {
  const threads = [
    { id: 't1', status: 'running', lead_session_id: 'L1', task_id: 'A' },
    { id: 't2', status: 'running', lead_session_id: 'L1', task_id: 'B' },
    { id: 't3', status: 'running', lead_session_id: 'L2', task_id: 'C' }];
  await withServer({ bbThreadsProvider: async () => threads },
    async (server, base) => {
      const snap = JSON.parse((await httpGet(`${base}/api/snapshot`)).body);
      assert.equal(snap.sessionHygiene.dirty, 1);
      const dirty = snap.sessionHygiene.sessions.find(s => !s.clean);
      assert.equal(dirty.lead, 'L1');
      assert.deepEqual(new Set(dirty.taskIds), new Set(['A', 'B']));
    });
});

test('aggregator telemetry: populates compact live summary from JSONL records', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-telemetry-'));
  try {
    const run = (task, outcome, rework, total, pass) => JSON.stringify({
      schema: 1, kind: 'attempt_summary', task_id: task, attempt_id: `att-${task}`,
      outcome, open: false,
      started_at: '2026-01-01T00:00:00.000Z', ended_at: '2026-01-01T00:00:10.000Z',
      phases_ms: { spawn: 1, worker: 2, l1_local: 1, tamper: 0, l3_visual: null,
        l2_critic: 1, arbiter: null, total },
      rounds: { total: rework + 1, rework, pass, arbitration: 0, open: 0, gates: {} },
      models: { worker: { provider: 'acp-devin', model: 'swe-2-high' } },
      labels: { domain: 'backend', size: 'S' },
    });
    const original = [
      run('T1', 'done', 0, 1000, 1),
      run('T2', 'done', 2, 3000, 1),
      '{"corrupt"',
    ].join('\n') + '\n';
    await writeFile(join(dir, 'telemetry.jsonl'), original, { mode: 0o600 });
    await writeFile(join(dir, 'notes.txt'), '{"ignored":true}\n');

    await withServer({ telemetryDir: dir }, async (server, base) => {
      const snap = JSON.parse((await httpGet(`${base}/api/snapshot`)).body);
      assert.equal(snap.telemetry.runs, 2);
      assert.equal(snap.telemetry.firstRoundPassRate, 0.5);
      assert.equal(snap.telemetry.avgReworkRounds, 1);
      assert.equal(snap.telemetry.medianWallClockMs, 2000);
      assert.ok(snap.telemetry.updatedAt);
      const cells = Object.values(snap.telemetry.models);
      assert.equal(cells.length, 1);
      assert.equal(cells[0].model.model, 'swe-2-high');
      assert.equal(cells[0].observations, 2);
    });

    assert.equal(await readFile(join(dir, 'telemetry.jsonl'), 'utf8'), original);
    assert.deepEqual((await readdir(dir)).sort(), ['notes.txt', 'telemetry.jsonl']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('aggregator telemetry: real provider attempts survive activeTrees compaction', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-telemetry-active-'));
  try {
    const record = {
      schema: 1,
      kind: 'attempt_summary',
      task_id: 'T-DOUBLE-COMPACT',
      attempt_id: 'att-double-compact',
      epoch: 1,
      outcome: 'done',
      open: false,
      started_at: '2026-01-01T00:00:00.000Z',
      ended_at: '2026-01-01T00:30:00.000Z',
      phases_ms: {
        worker: 600000,
        l1_local: 60000,
        tamper: 30000,
        l2_critic: 120000,
        arbiter: null,
        total: 1800000,
      },
      rounds: {
        total: 1,
        rework: 0,
        pass: 1,
        arbitration: 0,
        open: 0,
        gates: { l1: 1, tamper: 1, l2: 1 },
      },
      models: {
        worker: { provider: 'acp-devin', model: 'swe-2-high' },
        critic: { provider: 'google', model: 'gemini-review' },
        arbiter: null,
      },
      tokens: {
        worker: { input: 1000, output: 200, cached: 300 },
        critic: { input: 500, output: 100, cached: 50 },
        arbiter: null,
      },
    };
    await writeFile(join(dir, 'telemetry.jsonl'), `${JSON.stringify(record)}\n`, { mode: 0o600 });

    const telemetryProvider = createTelemetryProvider({ telemetryDir: dir });
    const telemetry = await telemetryProvider();
    assert.ok(telemetry, 'real telemetry provider loads the JSONL record');
    assert.equal(telemetry.attempts.length, 1);
    assert.equal(telemetry.attempts[0].phasesMs.worker, 600000);

    const server = createControlRoomAggregator({ port: 0,
      telemetryProvider,
      modelsProvider: null,
      finopsProvider: null });
    const snap = await server.snapshot();
    const tree = snap.activeTrees[0];
    assert.ok(tree, 'telemetry-only active tree exists');
    assert.equal(tree.taskId, 'T-DOUBLE-COMPACT');
    assert.equal(tree.elapsedMs, 1800000);
    assert.equal(tree.worker.elapsedMs, 600000);
    const stage = kind => tree.stages.find(item => item.kind === kind);
    assert.equal(stage('l1_local').status, 'pass');
    assert.equal(stage('l1_local').elapsedMs, 60000);
    assert.equal(stage('tamper').status, 'pass');
    assert.equal(stage('tamper').elapsedMs, 30000);
    assert.equal(stage('l2_critic').status, 'pass');
    assert.equal(stage('l2_critic').elapsedMs, 120000);
    assert.equal(stage('arbiter').status, 'skipped');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('aggregator telemetry: empty, missing, and corrupt-only directories degrade to null', async () => {
  const missing = join(tmpdir(), 'cr-telemetry-missing-definitely');
  assert.equal(await createTelemetryProvider({ telemetryDir: missing })(), null);

  const dir = await mkdtemp(join(tmpdir(), 'cr-telemetry-empty-'));
  try {
    assert.equal(await createTelemetryProvider({ telemetryDir: dir })(), null);
    await writeFile(join(dir, 'telemetry.jsonl'), 'not json\n{"wrong":true}\n');
    assert.equal(await createTelemetryProvider({ telemetryDir: dir })(), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('aggregator telemetry: DF_TELEMETRY_DIR selects the default read-only source', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-telemetry-env-'));
  const previous = process.env.DF_TELEMETRY_DIR;
  try {
    await writeFile(join(dir, 'telemetry.jsonl'), JSON.stringify({
      schema: 1, kind: 'attempt_summary', task_id: 'ENV', attempt_id: 'env-1',
      outcome: 'done', open: false,
      phases_ms: { total: 10 }, rounds: { total: 1, rework: 0, pass: 1, arbitration: 0, open: 0, gates: {} },
      models: { worker: { provider: 'acp-devin', model: 'swe-2-high' } },
    }) + '\n');
    process.env.DF_TELEMETRY_DIR = dir;
    const telemetry = await createTelemetryProvider()();
    assert.equal(telemetry.runs, 1);
    assert.equal(telemetry.firstRoundPassRate, 1);
  } finally {
    if (previous === undefined) delete process.env.DF_TELEMETRY_DIR;
    else process.env.DF_TELEMETRY_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test('aggregator telemetry: file reads are bounded without crashing on large corrupt input', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-telemetry-large-'));
  try {
    await writeFile(join(dir, 'telemetry.jsonl'), `${'x'.repeat(20000)}\n`);
    const provider = createTelemetryProvider({ telemetryDir: dir, maxBytes: 128 });
    assert.equal(await provider(), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('aggregator telemetry: reads the tail of telemetry*.jsonl and ignores daemon/lessons journals', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-telemetry-tail-'));
  try {
    const record = task => JSON.stringify({
      schema: 1, kind: 'attempt_summary', task_id: task, attempt_id: `att-${task}`,
      outcome: 'done', open: false,
      phases_ms: { total: 10 }, rounds: { total: 1, rework: 0, pass: 1, arbitration: 0, open: 0, gates: {} },
      models: { worker: { provider: 'acp-devin', model: 'swe-2-high' } },
    });
    const tailLine = `${record('TAIL')}\n`;
    await writeFile(join(dir, 'telemetry.jsonl'), `${'x'.repeat(2048)}\n${tailLine}`);
    await writeFile(join(dir, 'daemon.jsonl'), `${record('DAEMON')}\n`);
    await writeFile(join(dir, 'lessons.jsonl'), `${record('LESSON')}\n`);
    const telemetry = await createTelemetryProvider({
      telemetryDir: dir, maxBytes: Buffer.byteLength(tailLine) })();
    assert.ok(telemetry);
    assert.equal(telemetry.runs, 1);
    assert.equal(telemetry.attempts.length, 1);
    assert.equal(telemetry.attempts[0].taskId, 'TAIL');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('aggregator telemetry: missing telemetryDir falls back to stateDirs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-telemetry-state-'));
  try {
    await writeFile(join(dir, 'telemetry.jsonl'), JSON.stringify({
      schema: 1, kind: 'attempt_summary', task_id: 'STATE', attempt_id: 'state-1',
      outcome: 'done', open: false,
      phases_ms: { total: 10 }, rounds: { total: 1, rework: 0, pass: 1, arbitration: 0, open: 0, gates: {} },
      models: { worker: { provider: 'acp-devin', model: 'swe-2-high' } },
    }) + '\n');
    const telemetry = await createTelemetryProvider({
      telemetryDir: join(dir, 'missing'), stateDirs: [dir] })();
    assert.ok(telemetry);
    assert.equal(telemetry.runs, 1);
    assert.equal(telemetry.attempts[0].taskId, 'STATE');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('aggregator telemetry: implicit default does not crowd out stateDirs, explicit valid dir remains authoritative', async () => {
  const primary = await mkdtemp(join(tmpdir(), 'cr-telemetry-primary-'));
  const state = await mkdtemp(join(tmpdir(), 'cr-telemetry-slot-'));
  const previous = process.env.DF_TELEMETRY_DIR;
  try {
    const record = (task, attempt) => JSON.stringify({
      schema: 1, kind: 'attempt_summary', task_id: task, attempt_id: attempt,
      outcome: 'done', open: false,
      phases_ms: { total: 10 }, rounds: { total: 1, rework: 0, pass: 1, arbitration: 0, open: 0, gates: {} },
      models: { worker: { provider: 'acp-devin', model: 'swe-2-high' } },
    }) + '\n';
    await writeFile(join(primary, 'telemetry.jsonl'), record('PRIMARY', 'primary-1'));
    await writeFile(join(state, 'telemetry.jsonl'), record('STATE', 'state-1'));
    process.env.DF_TELEMETRY_DIR = primary;
    const implicit = await createTelemetryProvider({ stateDirs: [state] })();
    assert.deepEqual(implicit.attempts.map(attempt => attempt.taskId).sort(), ['PRIMARY', 'STATE']);
    const explicit = await createTelemetryProvider({ telemetryDir: primary, stateDirs: [state] })();
    assert.deepEqual(explicit.attempts.map(attempt => attempt.taskId), ['PRIMARY']);
  } finally {
    if (previous === undefined) delete process.env.DF_TELEMETRY_DIR;
    else process.env.DF_TELEMETRY_DIR = previous;
    await rm(primary, { recursive: true, force: true });
    await rm(state, { recursive: true, force: true });
  }
});

test('aggregator: branch-drift индикатор в снапшоте', async () => {
  const drift = { driftDetected: true, unmergedBranches: [{ branch: 'bb/thr_x', fileCount: 3, isBbThread: true }], dirtyWorktrees: [], bbThreadWorktrees: [] };
  await withServer({ branchDriftProvider: async () => drift },
    async (server, base) => {
      const snap = JSON.parse((await httpGet(`${base}/api/snapshot`)).body);
      assert.equal(snap.branchDrift.driftDetected, true);
      assert.equal(snap.branchDrift.unmergedBranches[0].branch, 'bb/thr_x');
    });
});

test('aggregator: ошибка провайдера drift → driftDetected null, сервер жив', async () => {
  await withServer({ branchDriftProvider: async () => { throw new Error('boom'); } },
    async (server, base) => {
      const res = await httpGet(`${base}/api/snapshot`);
      assert.equal(res.status, 200);
      assert.equal(JSON.parse(res.body).branchDrift.error, true);
    });
});

test('aggregator: ring-buffer ограничен RING_LIMIT', async () => {
  const server = createControlRoomAggregator({ port: 0, ringLimit: 5 });
  for (let i = 0; i < 20; i++) {
    server.ingest({ kind: 'attempt.phase', seq: i + 1, task_id: 'T', phase: 'working' });
  }
  assert.equal(server.ringSize, 5);
  const snap = await server.snapshot();
  assert.equal(snap.eventsTail.length, 5);
});

test('aggregator: пропуск seq помечает reconcile в снапшоте', async () => {
  const server = createControlRoomAggregator({ port: 0 });
  server.ingest({ kind: 'attempt.phase', seq: 1, task_id: 'T' });
  server.ingest({ kind: 'attempt.phase', seq: 7, task_id: 'T' });
  assert.equal((await server.snapshot()).reconcile, true);
  assert.equal((await server.snapshot()).reconcile, false);
});

test('aggregator: хвост events.ndjson подхватывается при старте', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-ev-'));
  try {
    const events = Array.from({ length: 3 }, (_, i) => JSON.stringify({
      kind: 'attempt.phase', seq: i + 1, task_id: 'T', phase: 'working' }));
    await writeFile(join(dir, 'events.ndjson'), events.join('\n') + '\n');
    const server = createControlRoomAggregator({ port: 0, stateDirs: [dir] });
    await server.start();
    try {
      const snap = await server.snapshot();
      assert.equal(snap.eventsTail.length, 3);
    } finally {
      await server.stop();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('aggregator: inspect отдаёт санитизированный plain-text', async () => {
  await withServer({
    inspectProvider: async id => ({ text: `log \x1b[31m${id}\x1b[0m`,
      artifacts: ['receipt.md'] }) },
    async (server, base) => {
      const res = await httpGet(`${base}/api/inspect/T1`);
      const data = JSON.parse(res.body);
      assert.equal(data.text.includes('\x1b'), false);
      assert.deepEqual(data.artifacts, ['receipt.md']);
    });
});

test('aggregator: SSE отдаёт snapshot при подключении и push-события', async () => {
  await withServer({}, async (server, base) => {
    const chunks = [];
    await new Promise((resolve, reject) => {
      const req = get(`${base}/api/events`, res => {
        res.on('data', c => {
          chunks.push(c.toString());
          if (chunks.join('').includes('"type":"snapshot"')) {
            server.ingest({ kind: 'attempt.phase', seq: 1, task_id: 'T',
              phase: 'checking' });
          }
          if (chunks.join('').includes('"type":"event"')) {
            req.destroy();
            resolve();
          }
        });
      });
      req.on('error', () => resolve());
      setTimeout(() => { req.destroy(); reject(new Error('SSE timeout')); }, 5000);
    });
    const text = chunks.join('');
    assert.ok(text.includes('"type":"snapshot"'));
    assert.ok(text.includes('"phase":"checking"'));
  });
});

test('aggregator: отдаёт web UI с CSP', async () => {
  await withServer({}, async (server, base) => {
    const index = await httpGet(`${base}/`);
    assert.equal(index.status, 200);
    assert.ok(index.body.includes('DF Control Room'));
    const js = await httpGet(`${base}/app.js`);
    assert.equal(js.status, 200);
    const css = await httpGet(`${base}/styles.css`);
    assert.equal(css.status, 200);
    const missing = await httpGet(`${base}/nope`);
    assert.equal(missing.status, 404);
  });
});

test('app.js: нет innerHTML для недоверенных данных', async () => {
  const src = await readFile(join(MODULE_DIR, 'web', 'app.js'), 'utf8');
  assert.equal(src.includes('innerHTML'), false);
  assert.equal(src.includes('outerHTML'), false);
  assert.equal(src.includes('insertAdjacentHTML'), false);
});

test('app.js Control Room v2: spend/dead-load/owner-write contracts are referenced safely', async () => {
  const src = await readFile(join(MODULE_DIR, 'web', 'app.js'), 'utf8');
  for (const marker of [
    'spendDynamics',
    'deadLoad',
    'deadLoad?.deadLoad === true',
    'ownerWriteEnabled',
    '/api/owner/answer',
    '/api/owner/unblock',
    '/api/owner/cancel',
    'idempotencyKey',
    "method: 'POST'",
  ]) {
    assert.ok(src.includes(marker), marker);
  }
  assert.equal(/(?:^|[^\w$])innerHTML\s*=/.test(src), false);
});

// --- df-herd ----------------------------------------------------------------------

test('df-herd --once печатает кадр без ANSI-уязвимостей и выходит', async () => {
  const server = createControlRoomAggregator({ port: 0,
    boardTasksProvider: async () => [
      { task_id: 'T1', state: 'claimed', title: 'x\x1b[2Jbad' }] });
  await server.start();
  try {
    const { stdout } = await execFileAsync('node', [
      join(MODULE_DIR, 'df-herd.mjs'), '--once',
      '--url', `http://127.0.0.1:${server.port}`], { timeout: 15_000 });
    assert.ok(stdout.includes('hygiene:clean'));
    assert.ok(stdout.includes('RUNNING NOW'));
    assert.ok(stdout.includes('#T1'));
    // Весь недоверенный текст санитизирован: нет репозиционирования экрана.
    assert.equal(/\x1b\[2J[\s\S]*x\x1b/.test(stdout), false);
    assert.equal(stdout.includes('\x1b]52'), false);
  } finally {
    await server.stop();
  }
});

// --- P1-2: real drift provider ------------------------------------------------

test('createBranchDriftProvider: real git repo with dirty bb/thr_* worktree', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-drift-'));
  const git = (args, cwd = dir) => execFileAsync('git', args, { cwd });
  try {
    await git(['init', '-b', 'main']);
    await git(['config', 'user.email', 't@t']);
    await git(['config', 'user.name', 't']);
    await writeFile(join(dir, 'a.txt'), 'x');
    await git(['add', '-A']);
    await git(['commit', '-m', 'init']);
    const wt = join(dir, 'wt-thread');
    await git(['worktree', 'add', wt, '-b', 'bb/thr_test']);
    await writeFile(join(wt, 'dirty.txt'), 'd');
    const provider = createBranchDriftProvider([dir]);
    const report = await provider();
    assert.equal(report.driftDetected, true);
    assert.equal(report.bbThreadWorktrees.length, 1);
    assert.equal(report.dirtyWorktrees.some(w => w.isBbThread), true);
    // TTL-кэш: повторный вызов — тот же объект.
    assert.equal(await provider(), report);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('createBranchDriftProvider: repo error is fail-closed, not silent clean', async () => {
  const provider = createBranchDriftProvider(['/nonexistent/repo/path']);
  const report = await provider();
  assert.equal(report.driftDetected, true);
  assert.equal(report.repos[0].ok, false);
});

// --- P1-3: Board observer ----------------------------------------------------

test('createBoardObserver: Board 0.54.0 /api/board/tasks формат → колонки', async () => {
  const urls = [];
  const fetchImpl = async url => {
    urls.push(url);
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({
        tasks: [
          { message: { id: '1672', channel: 'darkfactory', text: 'Задача раз',
            labels: { 'board.task': 'claimed' },
            task: { state: 'claimed', epoch: 2 } }, replies: 1, last: null },
          { message: { id: '1673', channel: 'darkfactory', text: 'Очередь',
            labels: { 'board.task': 'ready' }, task: { state: 'ready' } } },
          { message: { id: '1674', channel: 'darkfactory', text: 'Вопрос',
            labels: { 'board.task': 'blocked' },
            task: { state: 'blocked',
              blocked: { question: 'Ок?', question_id: 'Q1' } } } },
          { message: { id: '1675', channel: 'darkfactory', text: 'Готово',
            labels: { 'board.task': 'completed' },
            task: { state: 'completed' } } },
        ],
      }),
    };
  };
  const observer = createBoardObserver({ boardUrl: 'http://127.0.0.1:44100',
    channels: ['darkfactory'], fetchImpl });
  // База без /api/board нормализуется до /api/board; других путей нет.
  const result = await observer.fetchTasks();
  assert.equal(result.ok, true);
  assert.deepEqual(urls,
    ['http://127.0.0.1:44100/api/board/tasks?channel=darkfactory&limit=500']);
  assert.equal(result.tasks.length, 4);
  assert.equal(result.tasks[0].task_id, '1672');
  assert.equal(result.tasks[0].state, 'claimed');
  assert.equal(result.tasks[0].epoch, 2);
  await withServer({ boardTasksProvider: observer.fetchTasks }, async (server, base) => {
    const snap = JSON.parse((await httpGet(`${base}/api/snapshot`)).body);
    assert.equal(snap.boardStatus.ok, true);
    assert.equal(snap.running.length, 1);
    assert.equal(snap.queued.length, 1);
    assert.equal(snap.needsOwner.length, 1);
    assert.equal(snap.needsOwner[0].cli.includes('Q1'), true);
    assert.equal(snap.recentlyCompleted.length, 1);
  });
});

test('createBoardObserver: cursor pagination, JSON result receipt, waiting queue and hold question parsing', async () => {
  const sha = 'c'.repeat(40);
  const question = {
    schema: 'darkfactory.question.v1', question_id: 'Q-cursor', prompt: 'Approve release?',
    evidence: 'candidate evidence',
  };
  const urls = [];
  const fetchImpl = async url => {
    urls.push(url);
    const first = !url.includes('after=');
    return { ok: true, status: 200, json: async () => first
      ? { tasks: [{ message: { id: 'w1', channel: 'darkfactory', text: 'Waiting card',
          task: { state: 'waiting', result: JSON.stringify({ candidate_sha: sha }) } } }],
        cursor: 'cursor-1' }
      : { tasks: [{ message: { id: 'h1', channel: 'darkfactory', text: 'Held card',
          task: { state: 'hold', blocked: { kind: 'needs_input', reason: JSON.stringify(question) } } } }],
        cursor: null } };
  };
  const observer = createBoardObserver({ boardUrl: 'http://board',
    channels: ['darkfactory'], fetchImpl });
  const result = await observer.fetchTasks();
  assert.equal(result.ok, true);
  assert.equal(result.tasks.length, 2);
  assert.equal(result.tasks[0].receiptSha, sha);
  assert.deepEqual(urls, [
    'http://board/api/board/tasks?channel=darkfactory&limit=500',
    'http://board/api/board/tasks?channel=darkfactory&limit=500&after=cursor-1',
  ]);
  await withServer({ boardTasksProvider: observer.fetchTasks }, async (server, base) => {
    const snap = JSON.parse((await httpGet(`${base}/api/snapshot`)).body);
    assert.equal(snap.queued.length, 1);
    assert.equal(snap.queued[0].task_id, 'w1');
    assert.equal(snap.needsOwner.length, 1);
    assert.equal(snap.needsOwner[0].task_id, 'h1');
    assert.equal(snap.needsOwner[0].question, 'Approve release?');
    assert.equal(snap.needsOwner[0].evidence, 'candidate evidence');
    assert.equal(snap.needsOwner[0].cli, 'question-gate answer Q-cursor');
  });
});

test('createBoardObserver: endless distinct cursors terminate at the bounded page limit', async () => {
  let pages = 0;
  const observer = createBoardObserver({ boardUrl: 'http://board', channels: ['darkfactory'],
    fetchImpl: async () => {
      pages += 1;
      return { ok: true, status: 200, json: async () => ({
        tasks: [{ message: { id: `p${pages}`, channel: 'darkfactory', task: { state: 'ready' } } }],
        cursor: `cursor-${pages}` }) };
    } });
  const result = await observer.fetchTasks();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'board_pagination_exceeded');
  assert.equal(pages, 100);
});

test('createBoardObserver: дедупликация по message.id между каналами', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({
    tasks: [{ message: { id: '900', channel: 'darkfactory', text: 'x',
      task: { state: 'ready' } } }] }) });
  const observer = createBoardObserver({ boardUrl: 'http://b',
    channels: ['darkfactory', 'intake'], fetchImpl });
  const result = await observer.fetchTasks();
  assert.equal(result.ok, true);
  assert.equal(result.tasks.length, 1);
});

test('createBoardObserver: явный /api/board в boardUrl не дублируется', async () => {
  const seen = [];
  const fetchImpl = async url => {
    seen.push(url);
    return { ok: true, status: 200, json: async () => ({ tasks: [] }) };
  };
  const observer = createBoardObserver({
    boardUrl: 'http://127.0.0.1:44100/api/board/', channels: ['c1', 'c2'],
    fetchImpl });
  const result = await observer.fetchTasks();
  assert.equal(result.ok, true);
  assert.deepEqual(seen, [
    'http://127.0.0.1:44100/api/board/tasks?channel=c1&limit=500',
    'http://127.0.0.1:44100/api/board/tasks?channel=c2&limit=500']);
});

test('createBoardObserver: {"version":"0.54.0","sync":[]} — не сбой, пусто', async () => {
  const fetchImpl = async () => ({
    ok: true, status: 200,
    json: async () => ({ version: '0.54.0', url: 'x', sync: [] }) });
  const observer = createBoardObserver({ boardUrl: 'http://board',
    channels: ['darkfactory'], fetchImpl });
  const result = await observer.fetchTasks();
  assert.deepEqual(result.tasks, []);
  assert.equal(result.ok, true);
});

test('createBoardObserver: 401/404/не-JSON/fetch-сбой — явный boardStatus', async () => {
  const cases = [
    [{ ok: false, status: 401,
      headers: new Headers({ 'content-type': 'application/json' }) },
    'board_unauthorized', 401],
    [{ ok: false, status: 404,
      headers: new Headers({ 'content-type': 'text/plain' }) },
    'board_not_found', 404],
    [{ ok: true, status: 200,
      headers: new Headers({ 'content-type': 'text/html' }),
      json: async () => { throw new SyntaxError('Unexpected token <'); } },
    'board_not_json', 200],
    [() => { throw new Error('ECONNREFUSED 127.0.0.1:44100'); },
      'board_fetch_failed', null],
  ];
  for (const [response, code, status] of cases) {
    const fetchImpl = typeof response === 'function' ? response : async () => response;
    const observer = createBoardObserver({ boardUrl: 'http://127.0.0.1:44100',
      channels: ['darkfactory'], fetchImpl });
    const result = await observer.fetchTasks();
    assert.equal(result.ok, false, code);
    assert.equal(result.code, code);
    assert.equal(result.status, status);
    assert.equal(result.tasks.length, 0);
    assert.ok(result.error && result.error.length > 0, `${code}: error обязателен`);
    // Read-only сервер жив: 200 на снапшот, сбой виден флагом.
    await withServer({ boardTasksProvider: observer.fetchTasks },
      async (server, base) => {
        const res = await httpGet(`${base}/api/snapshot`);
        assert.equal(res.status, 200);
        const snap = JSON.parse(res.body);
        assert.equal(snap.boardStatus.ok, false);
        assert.equal(snap.boardStatus.code, code);
        assert.equal(snap.health.board.ok, false);
        assert.equal(typeof snap.boardStatus.error, 'string');
        assert.equal(snap.running.length, 0);
        assert.equal(snap.queued.length, 0);
      });
  }
});

test('createBoardObserver: нет задачи — не оправдание тихого []', async () => {
  // Промах провайдера (не объект) тоже виден в снапшоте.
  await withServer({ boardTasksProvider: async () => null },
    async (server, base) => {
      const snap = JSON.parse((await httpGet(`${base}/api/snapshot`)).body);
      assert.equal(snap.boardStatus.ok, false);
      assert.equal(snap.boardStatus.code, 'board_bad_provider');
    });
});

test('createBoardObserver: GET only + observer headers', async () => {
  const seen = [];
  const fetchImpl = async (url, opts) => {
    seen.push({ url, method: opts.method, headers: opts.headers });
    return { ok: true, status: 200, json: async () => ({ tasks: [] }) };
  };
  await createBoardObserver({ boardUrl: 'http://b', token: 'TOK',
    channels: ['darkfactory'], fetchImpl })();
  assert.equal(seen.length, 1);
  for (const r of seen) {
    assert.equal(r.method, 'GET');
    assert.ok(r.url.startsWith('http://b/api/board/tasks?'));
    assert.equal(r.headers.authorization, 'Bearer TOK');
    assert.equal(r.headers['x-board-profile'], 'control-room-observer');
    assert.equal(r.headers['x-board-can'], 'darkfactory=read');
  }
});

test('v5: attempt artifacts endpoint serves enrolled evidence redacted and read-only', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cr-v5-artifacts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const enrolled = join(root, 'enrolled');
  const stray = join(root, 'daemon-state-stray');
  const sha = 'a'.repeat(40);
  const previousStateHome = process.env.XDG_STATE_HOME;
  try {
    process.env.XDG_STATE_HOME = root;
    await mkdir(enrolled, { recursive: true });
    await mkdir(stray, { recursive: true });
    const wal = taskId => ({ taskId, attemptId: 'a', epoch: 1, sha, token: 'MASK_THIS_VALUE' });
    await writeFile(join(enrolled, 'attempt.json'), JSON.stringify(wal('42')));
    await writeFile(join(enrolled, `checks-42-${sha}-1.log`),
      'MASK_THIS_VALUE\nvisible check\n# fail 1\n');
    await writeFile(join(stray, 'attempt.json'), JSON.stringify(wal('43')));

    await withServer({ stateDirs: [enrolled] }, async (server, base) => {
      assert.equal(aggregator.DEFAULT_PORT, 44110);
      const res = await httpGet(`${base}/api/attempt-artifacts/42`);
      assert.equal(res.status, 200);
      assert.equal(res.body.includes('MASK_THIS_VALUE'), false);
      const data = JSON.parse(res.body);
      assert.equal(data.checks[0].status, 'fail');
      assert.match(data.checks[0].tail, /visible check/);
      const stageModule = await httpGet(`${base}/stage-details.mjs`);
      assert.equal(stageModule.status, 200);
      assert.match(stageModule.headers['content-type'], /text\/javascript/);

      for (const id of ['0', '42%2Fextra', '42?path=x', '42/extra', '']) {
        const bad = await httpGet(`${base}/api/attempt-artifacts/${id}`);
        assert.equal(bad.status, 400, id);
      }
      const strayResult = await httpGet(`${base}/api/attempt-artifacts/43`);
      assert.equal(strayResult.status, 404);
      const post = await httpRequest(`${base}/api/attempt-artifacts/42`,
        {}, 'POST');
      assert.equal(post.status, 405);
      const foreign = await httpRequest(`${base}/api/attempt-artifacts/42`,
        { Origin: 'https://evil.example.com' });
      assert.equal(foreign.status, 403);
    });
  } finally {
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousStateHome;
  }
});

test('v5: project boards group hierarchical channels and snapshot keeps raw channels', async () => {
  const tasks = [
    { task_id: '1', state: 'claimed', channel: 'darkfactory', title: 'running' },
    { task_id: '2', state: 'blocked', channel: 'darkfactory', title: 'needs owner',
      blocked: { kind: 'needs_input', question_id: 'q' } },
    { task_id: '3', state: 'ready', channel: 'darkfactory/friction', title: 'ready' },
    { task_id: '4', state: 'blocked', channel: 'darkfactory/friction', title: 'dependency',
      blocked: { kind: 'dependency', dependency: '3' } },
    { task_id: '5', state: 'done', channel: 'darkfactory/friction', title: 'done' },
    { task_id: '6', state: 'ready', channel: 'optimization/generator', title: 'optimization' },
    { task_id: '7', state: 'ready', channel: 'aro-discovery', title: 'autoresearcher' },
    { task_id: '8', state: 'ready', channel: 'ideas', title: 'idea' },
    { task_id: '9', state: 'ready', channel: 'ops/custom', title: 'custom' },
  ];
  const projects = [{ repo_id: 'custom-repo', channel: 'ops' }];
  const boards = board.buildProjectBoards(tasks, { projects });
  const df = boards.find(project => project.id === 'darkfactory');
  assert.deepEqual(df.counts, {
    running: 1,
    needsOwner: 1,
    ready: 1,
    blocked: 1,
    completed: 1,
  });
  assert.deepEqual(
    Object.fromEntries(Object.entries(df.lanes).map(([lane, rows]) => [lane, rows.map(task => task.id)])),
    {
      running: ['1'],
      needsOwner: ['2'],
      ready: ['3'],
      blocked: ['4'],
      completed: ['5'],
    });

  const projectIds = boards.map(project => project.id);
  for (const id of ['optimization', 'autoresearcher', 'ideas', 'custom-repo']) {
    assert.ok(projectIds.includes(id), id);
  }

  const server = createControlRoomAggregator({ boardTasksProvider: async () => tasks, projects });
  const snap = await server.snapshot();
  assert.deepEqual(snap.boardExplorer.projects, boards);
  assert.ok(snap.boardExplorer.channels.some(channel => channel.name === 'darkfactory/friction'));
});

// --- P1-4: sanitize artifacts ---------------------------------------------------

test('aggregator: artifacts and taskId sanitized (OSC 52 stripped)', async () => {
  await withServer({
    inspectProvider: async () => ({
      text: 'log \x1b]52;c;Y2xpcA==\x07 end',
      artifacts: ['a\x1b[2Jb.md', '\x1b]8;;http://x\x07l\x1b\\'] }) },
    async (server, base) => {
      const res = await httpGet(`${base}/api/inspect/T%1B[31m1`);
      const data = JSON.parse(res.body);
      assert.equal(data.text.includes('\x1b'), false);
      for (const a of data.artifacts) assert.equal(a.includes('\x1b'), false);
      assert.equal(data.taskId.includes('\x1b'), false);
    });
});

// --- P2: sessionHygiene parentThreadId + attempts bound + latest attempt -------

test('aggregator: sessionHygiene uses parentThreadId (bb thread list --json field)', async () => {
  const threads = [
    { id: 't1', status: 'running', parentThreadId: 'L1', task_id: 'A' },
    { id: 't2', status: 'running', parentThreadId: 'L1', task_id: 'B' }];
  await withServer({ bbThreadsProvider: async () => threads },
    async (server, base) => {
      const snap = JSON.parse((await httpGet(`${base}/api/snapshot`)).body);
      assert.equal(snap.sessionHygiene.dirty, 1);
    });
});

test('aggregator: attempts map bounded (FIFO ≤ 500)', async () => {
  const server = createControlRoomAggregator({ port: 0 });
  for (let i = 0; i < 600; i++) {
    server.ingest({ kind: 'attempt.phase', seq: i + 1, task_id: `T${i}`,
      attempt_id: `a${i}`, phase: 'working' });
  }
  const snap = await server.snapshot();
  assert.equal(snap.attemptsTracked, 500);
});

test('aggregator: columns pick the latest attempt per task_id', async () => {
  const server = createControlRoomAggregator({ port: 0,
    boardTasksProvider: async () => [{ task_id: 'T', state: 'claimed', title: 't' }] });
  server.ingest({ kind: 'attempt.phase', seq: 1, task_id: 'T', attempt_id: 'old',
    ts: '2024-01-01T00:00:00Z', phase: 'working', model: 'm1' });
  server.ingest({ kind: 'attempt.phase', seq: 2, task_id: 'T', attempt_id: 'new',
    ts: '2024-01-02T00:00:00Z', phase: 'checking', model: 'm2' });
  const snap = await server.snapshot();
  assert.equal(snap.running[0].phase, 'checking');
  assert.equal(snap.running[0].model, 'm2');
});


// --- DF-V2-MODEL-REG: read-only model registry exposure -------------------------

test('aggregator: snapshot включает read-only models snapshot из явных YAML', async () => {
  const catalogPath = join(MODULE_DIR, '..', 'local', 'models-catalog.example.yaml');
  const policyPath = join(MODULE_DIR, '..', 'local', 'routing-policy.example.yaml');
  await withServer({ modelsProvider: createModelsProvider({ catalogPath, policyPath,
      now: new Date('2026-11-24T12:00:00Z') }) },
    async (server, base) => {
      const res = await httpGet(`${base}/api/snapshot`);
      assert.equal(res.status, 200);
      const snap = JSON.parse(res.body);
      assert.equal(snap.models.ok, true);
      assert.equal(snap.models.models.length, 10);
      assert.equal(snap.models.models.some(model => model.id === 'glm-5.3-flash'), true);
      assert.equal(snap.models.mode, 'balanced');
      assert.equal(snap.models.triad.coder.family, 'cognition');
      assert.equal(snap.models.triad.reviewer.family, 'google');
      assert.notEqual(snap.models.triad.coder.family, snap.models.triad.reviewer.family);
    });
});

test('aggregator: повреждённый models config fail-open, сервер и read-only API живы', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-models-'));
  try {
    const catalogPath = join(dir, 'models-catalog.yaml');
    const policyPath = join(dir, 'routing-policy.yaml');
    await writeFile(catalogPath, 'models: [broken\n');
    await writeFile(policyPath, 'version: 1\n');
    await withServer({ modelsProvider: createModelsProvider({ catalogPath, policyPath,
        now: new Date('2026-11-24T12:00:00Z') }) },
      async (server, base) => {
        const res = await httpGet(`${base}/api/snapshot`);
        assert.equal(res.status, 200);
        const snap = JSON.parse(res.body);
        assert.equal(snap.models.ok, false);
        assert.match(snap.models.error, /model_registry_yaml_invalid/);
        const post = await httpRequest(`${base}/api/snapshot`, {}, 'POST');
        assert.equal(post.status, 405);
      });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


// --- DF-V2-COCKPIT: finops + terminal tabs -------------------------------------

test('aggregator: snapshot включает read-only finops snapshot', async () => {
  const budgetPath = join(MODULE_DIR, '..', 'local', 'resources-budget.example.yaml');
  await withServer({ finopsProvider: createFinopsProvider({ budgetPath,
      now: new Date('2026-11-24T12:00:00Z') }) },
    async (server, base) => {
      const res = await httpGet(`${base}/api/snapshot`);
      assert.equal(res.status, 200);
      const snap = JSON.parse(res.body);
      assert.equal(snap.finops.ok, true);
      assert.equal(snap.finops.computeQuotas.some(q => q.id === 'colab_pro_plus'), true);
      assert.equal(snap.finops.workspaceLinks.length >= 5, true);
      assert.equal(JSON.stringify(snap.finops).includes('javascript:'), false);
      const post = await httpRequest(`${base}/api/snapshot`, {}, 'POST');
      assert.equal(post.status, 405);
    });
});

test('df-herd --once рендерит все 4 вкладки и санитизирует ANSI/OSC/bidi', async () => {
  const evil = 'evil\x1b[2J\x1b]52;c;aGVsbG8=\x07\u202e';
  const modelsProvider = async () => ({ ok: true, mode: 'balanced',
    triad: {
      coder: { id: `coder-${evil}`, family: 'cognition', alternatives: [] },
      reviewer: { id: 'reviewer', family: 'google', alternatives: [] },
      arbiter: { id: 'arbiter', family: 'deepseek', alternatives: [] },
      lead: { id: 'lead', family: 'cognition', alternatives: [] },
      ux_critic: { id: 'ux', family: 'google', alternatives: [] } },
    models: [{ id: `model-${evil}`, provider: 'acp', model: 'm', family: 'cognition',
      status: 'promo_free', effectiveStatus: 'promo_free', until: '2026-12-08' }] });
  const finopsProvider = async () => ({ ok: true,
    cloudCredits: [{ id: `credit-${evil}`, totalEur: 10, remainingEur: 9 }],
    computeVms: [{ id: `vm-${evil}`, machineType: 'spot', state: 'stopped',
      costTodayEur: 0, costMonthEur: 0, runningMinutesMonth: 0 }],
    computeQuotas: [{ id: 'colab_pro_plus', totalUnits: 1006.02, usedUnits: 0,
      utilizationPct: 0, status: 'underutilized', unit: 'CU' }],
    aiSubscriptions: [{ id: `sub-${evil}`, model: 'm', status: 'active' }],
    workspaceLinks: [{ id: `link-${evil}`, group: 'control_room', title: `Control ${evil}`,
      url: 'http://127.0.0.1:44110/', command: `df-herd-${evil}` }],
    totals: { spentMonthCostEur: 0, spentTodayCostEur: 0, monthlyBudgetEur: 1,
      remainingCreditsEur: 9, runningHoursMonth: 0 },
    estimatedMonthCostEur: 0,
    creditRunway: { days: 99, remainingCreditsEur: 9, dailyBurnEur: 0.01 },
    alerts: [{ severity: 'warn', code: `alert-${evil}`, message: `message-${evil}` }] });
  const server = createControlRoomAggregator({ port: 0,
    boardTasksProvider: async () => [{ task_id: 'T1', state: 'claimed', title: `title-${evil}` }],
    modelsProvider, finopsProvider });
  await server.start();
  try {
    for (const [tab, marker] of [['ops', 'RUNNING NOW'], ['models', 'MODEL REGISTRY'],
      ['finops', 'Compute quotas'], ['workspace', 'WORKSPACE MAP']]) {
      const { stdout } = await execFileAsync('node', [
        join(MODULE_DIR, 'df-herd.mjs'), '--once', '--tab', tab,
        '--url', `http://127.0.0.1:${server.port}`], { timeout: 15_000 });
      assert.ok(stdout.includes(marker), `${tab}: missing ${marker}`);
      assert.equal(stdout.includes('\x1b]52'), false, `${tab}: OSC 52`);
      assert.equal(stdout.includes('\x1b[2J'), false, `${tab}: clear-screen injection`);
      assert.equal(stdout.includes('\u202e'), false, `${tab}: bidi override`);
    }
  } finally {
    await server.stop();
  }
});

test('df-herd: https: схема принимается парсером и не отклоняется как unsupported', async () => {
  const src = await readFile(join(MODULE_DIR, 'df-herd.mjs'), 'utf8');
  assert.equal(src.includes("from 'node:https'"), true);
  assert.equal(src.includes("parsed.protocol === 'https:'"), true);
  const { stderr } = await execFileAsync('node', [
    join(MODULE_DIR, 'df-herd.mjs'), '--once', '--url', 'https://127.0.0.1:1'],
    { timeout: 15_000 }).catch(error => ({ stderr: error.stderr ?? String(error) }));
  assert.equal(stderr.includes('unsupported URL scheme'), false);
});

test('web app: 4 вкладки, safe URL validation и mobile CSS присутствуют', async () => {
  const app = await readFile(join(MODULE_DIR, 'web', 'app.js'), 'utf8');
  const html = await readFile(join(MODULE_DIR, 'web', 'index.html'), 'utf8');
  const css = await readFile(join(MODULE_DIR, 'web', 'styles.css'), 'utf8');
  for (const label of ['Operations', 'Models &amp; Routing', 'Resources &amp; FinOps', 'Workspace Map']) {
    assert.ok(html.includes(label), label);
  }
  assert.equal(app.includes('new URL(value)'), true);
  assert.equal(app.includes("url.protocol === 'https:' || url.protocol === 'http:'"), true);
  assert.equal(app.includes('javascript:'), false);
  assert.equal(css.includes('@media (max-width: 720px)'), true);
  assert.equal(app.includes('navigator.clipboard?.writeText'), true);
  assert.equal(app.includes('fallbackCopyText'), true);
  assert.equal(app.includes('copyCommandChip'), true);
});

test('web app V2-8: Board Explorer tab и app.js syntax check', async () => {
  const app = await readFile(join(MODULE_DIR, 'web', 'app.js'), 'utf8');
  const html = await readFile(join(MODULE_DIR, 'web', 'index.html'), 'utf8');
  assert.ok(html.includes('Board'));
  assert.equal(html.includes('data-tab="board"'), true);
  assert.equal(html.includes('id="board-explorer"'), true);
  assert.equal(app.includes('renderBoardExplorer'), true);
  assert.equal(app.includes('renderAgentTrees'), true);
  assert.equal(app.includes('textContent'), true);
  await execFileAsync(process.execPath, ['--check', join(MODULE_DIR, 'web', 'app.js')]);
});


test('df-herd: width contract 80/120 на всех вкладках, ANSI закрыт', async () => {
  const catalogPath = join(MODULE_DIR, '..', 'local', 'models-catalog.example.yaml');
  const policyPath = join(MODULE_DIR, '..', 'local', 'routing-policy.example.yaml');
  const budgetPath = join(MODULE_DIR, '..', 'local', 'resources-budget.example.yaml');
  const stripSgr = text => text.replace(/\x1b\[[0-9;]*m/g, '');
  const unclosedSgr = line => {
    let open = 0;
    for (const match of line.matchAll(/\x1b\[([0-9;]*)m/g)) {
      if (match[1] === '0') open = Math.max(0, open - 1);
      else open++;
    }
    return open;
  };
  await withServer({
    boardTasksProvider: async () => [
      { task_id: 'WIDTH-RUN', state: 'claimed', title: `running-${'x'.repeat(160)}` },
      { task_id: 'WIDTH-QUEUE', state: 'ready', title: `queued-${'y'.repeat(160)}` },
      { task_id: 'WIDTH-OWNER', state: 'blocked', title: `owner-${'z'.repeat(160)}` }],
    modelsProvider: createModelsProvider({ catalogPath, policyPath,
      now: new Date('2026-11-24T12:00:00Z') }),
    finopsProvider: createFinopsProvider({ budgetPath,
      now: new Date('2026-11-24T12:00:00Z') }) },
    async (server, base) => {
      for (const width of [80, 120]) {
        for (const tab of ['ops', 'models', 'finops', 'workspace']) {
          const { stdout } = await execFileAsync('node', [
            join(MODULE_DIR, 'df-herd.mjs'), '--once', '--tab', tab,
            '--width', String(width), '--url', base], { timeout: 15_000 });
          const lines = stdout.split('\n');
          for (const line of lines) {
            assert.ok(stripSgr(line).length <= width,
              `${tab}@${width}: visible width ${stripSgr(line).length}: ${stripSgr(line)}`);
            assert.equal(unclosedSgr(line), 0,
              `${tab}@${width}: unclosed SGR in ${JSON.stringify(line)}`);
          }
          if (tab === 'models' && width === 80) {
            const plain = stripSgr(stdout);
            assert.ok(plain.includes('PROMO FREE'));
            assert.ok(plain.includes('ACTIVE'));
          }
          if (tab === 'models' && width === 120) {
            assert.ok(stripSgr(stdout).includes('2026-12-08'));
          }
        }
      }
    });
});

// --- DF-OBS-FLEET: fleet telemetry and cost anomaly monitor ---------------------

test('aggregator fleetTelemetry: reads real host snapshots and emits resource/cost anomalies', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-fleet-'));
  try {
    const fleetDir = join(dir, 'fleet');
    await mkdir(fleetDir);
    const fixedNow = Date.parse('2026-01-01T01:00:00.000Z');
    const healthy = {
      host: 'a-healthy', ts: '2026-01-01T00:59:00Z', uptimeSec: 3600,
      cpuCores: 4, load1m: 1.2, memTotalMb: 1024, memUsedMb: 384,
      memPct: 37.5, diskTotalGb: 100, diskUsedGb: 40, diskPct: 40,
    };
    const pressured = {
      host: 'b-pressured', ts: '2026-01-01T00:30:00Z', uptimeSec: 7200,
      cpuCores: 4, load1m: 7, memTotalMb: 1000, memUsedMb: 900,
      memPct: 90, diskTotalGb: 100, diskUsedGb: 92, diskPct: 92,
    };
    await writeFile(join(fleetDir, 'b-pressured.json'), JSON.stringify(pressured));
    await writeFile(join(fleetDir, 'a-healthy.json'), JSON.stringify(healthy));
    await writeFile(join(fleetDir, 'malformed.json'), '{"host":');
    await writeFile(join(fleetDir, 'invalid.json'), JSON.stringify({
      ...healthy, host: 'c-invalid', memPct: '90' }));

    const telemetryAttempt = (id, total, rework) => ({
      task_id: id, attempt_id: `att-${id}`, epoch: 1, open: true,
      startedAt: '2026-01-01T00:00:00.000Z', elapsedMs: 3_600_000,
      costUsd: 0.8,
      rounds: { total, rework, pass: total - rework, arbitration: 0, open: 0, gates: {} },
    });
    const telemetryProvider = async () => ({
      runs: 3,
      attempts: [
        telemetryAttempt('FLEET-T1', 3, 2),
        telemetryAttempt('FLEET-T2', 3, 2),
        telemetryAttempt('FLEET-T3', 1, 0),
      ],
    });
    const server = createControlRoomAggregator({ port: 0, stateDir: dir,
      now: () => fixedNow, telemetryProvider,
      modelsProvider: null, finopsProvider: null });
    const snap = await server.snapshot();
    const fleet = snap.fleetTelemetry;

    assert.deepEqual(fleet.hosts.map(host => host.host), ['a-healthy', 'b-pressured']);
    assert.equal(fleet.hosts[0].ageSec, 60);
    assert.equal(fleet.hosts[0].stale, false);
    assert.deepEqual(fleet.hosts[0].alerts, []);
    assert.equal(fleet.hosts[1].ageSec, 1800);
    assert.equal(fleet.hosts[1].stale, true);
    assert.equal(fleet.hosts[1].alerts.length, 4);
    assert.ok(fleet.hosts[1].alerts.some(alert => alert.includes('memory usage')));
    assert.ok(fleet.hosts[1].alerts.some(alert => alert.includes('disk usage')));
    assert.ok(fleet.hosts[1].alerts.some(alert => alert.includes('load1m')));
    assert.ok(fleet.hosts[1].alerts.some(alert => alert.includes('stale')));
    assert.equal(fleet.hosts.some(host => host.host === 'c-invalid'), false);

    const kinds = fleet.anomalies.map(anomaly => anomaly.kind).sort();
    assert.deepEqual(kinds, ['burn_rate_high', 'disk_pressure', 'high_rework_rate',
      'host_stale', 'load_pressure', 'memory_pressure'].sort());
    const memory = fleet.anomalies.find(anomaly => anomaly.kind === 'memory_pressure');
    assert.equal(memory.host, 'b-pressured');
    assert.equal(memory.metric, 90);
    assert.equal(memory.threshold, 85);
    const disk = fleet.anomalies.find(anomaly => anomaly.kind === 'disk_pressure');
    assert.equal(disk.metric, 92);
    assert.equal(disk.threshold, 85);
    const stale = fleet.anomalies.find(anomaly => anomaly.kind === 'host_stale');
    assert.equal(stale.metric, 1800);
    assert.equal(stale.threshold, 900);
    const burn = fleet.anomalies.find(anomaly => anomaly.kind === 'burn_rate_high');
    assert.equal(burn.host, null);
    assert.equal(burn.metric, 2.4);
    assert.equal(burn.threshold, 2.0);
    const rework = fleet.anomalies.find(anomaly => anomaly.kind === 'high_rework_rate');
    assert.equal(rework.metric, 0.6667);
    assert.equal(rework.threshold, 0.5);

    assert.deepEqual(fleet.summary, {
      hostCount: 2,
      healthyCount: 1,
      alertCount: 6,
      hourlyBurnUsd: 2.4,
      projectedDailyUsd: 57.6,
    });
    assert.deepEqual((await server.snapshot()).fleetTelemetry, fleet,
      'repeated reads are deterministic and read-only');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('aggregator fleetTelemetry: missing fleet directory degrades to empty snapshot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-fleet-missing-'));
  try {
    const server = createControlRoomAggregator({ port: 0,
      fleetDir: join(dir, 'missing'), telemetryProvider: async () => null,
      modelsProvider: null, finopsProvider: null });
    const snap = await server.snapshot();
    assert.deepEqual(snap.fleetTelemetry.hosts, []);
    assert.deepEqual(snap.fleetTelemetry.anomalies, []);
    assert.deepEqual(snap.fleetTelemetry.summary, {
      hostCount: 0,
      healthyCount: 0,
      alertCount: 0,
      hourlyBurnUsd: 0,
      projectedDailyUsd: 0,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('normalizeFleetHost: staleness and alert thresholds are boundary-exact', () => {
  const now = Date.parse('2026-01-01T01:00:00.000Z');
  const base = {
    host: 'boundary', ts: '2026-01-01T00:45:00Z', uptimeSec: 1,
    cpuCores: 4, load1m: 5.9, memTotalMb: 100, memUsedMb: 84,
    memPct: 84, diskTotalGb: 100, diskUsedGb: 84, diskPct: 84,
  };
  const exactStalenessBoundary = normalizeFleetHost(base, now);
  assert.equal(exactStalenessBoundary.ageSec, 900);
  assert.equal(exactStalenessBoundary.stale, false);
  assert.deepEqual(exactStalenessBoundary.alerts, []);

  const oneMsStale = normalizeFleetHost({ ...base, ts: '2026-01-01T00:44:59.999Z' }, now);
  assert.equal(oneMsStale.stale, true);
  assert.ok(oneMsStale.alerts.some(alert => alert.includes('stale')));

  const atAlertThresholds = normalizeFleetHost({
    ...base, ts: '2026-01-01T00:59:59Z', load1m: 6,
    memUsedMb: 85, memPct: 85, diskUsedGb: 85, diskPct: 85,
  }, now);
  assert.equal(atAlertThresholds.stale, false);
  assert.equal(atAlertThresholds.alerts.length, 3);
  assert.ok(atAlertThresholds.alerts.some(alert => alert.includes('memory usage')));
  assert.ok(atAlertThresholds.alerts.some(alert => alert.includes('disk usage')));
  assert.ok(atAlertThresholds.alerts.some(alert => alert.includes('load1m')));

  assert.equal(normalizeFleetHost(null, now), null);
  assert.equal(normalizeFleetHost({ ...base, memPct: null }, now), null);
  assert.equal(normalizeFleetHost({ ...base, memPct: 101 }, now), null);
  assert.equal(normalizeFleetHost({ ...base, cpuCores: 0 }, now), null);
  assert.deepEqual(normalizeFleetHost(base, now), normalizeFleetHost(base, now));
});

test('buildFleetTelemetry: cost and rework anomaly thresholds are strict', () => {
  const attempt = (id, rework) => ({ task_id: id,
    rounds: { total: rework + 1, rework, pass: 1, arbitration: 0, open: 0, gates: {} } });
  const exactBoundaries = buildFleetTelemetry({
    hosts: [],
    activeTrees: [{ status: 'running', burnRatePerHr: 2.0 }],
    telemetry: { runs: 4, attempts: [
      attempt('R1', 1), attempt('R2', 1), attempt('R3', 0), attempt('R4', 0)] },
  });
  assert.equal(exactBoundaries.summary.hourlyBurnUsd, 2.0);
  assert.equal(exactBoundaries.anomalies.some(a => a.kind === 'burn_rate_high'), false,
    'burn rate must exceed, not merely equal, 2.0');
  assert.equal(exactBoundaries.anomalies.some(a => a.kind === 'high_rework_rate'), false,
    'rework ratio must exceed, not merely equal, 0.5');

  const insufficientSample = buildFleetTelemetry({
    hosts: [], activeTrees: [],
    telemetry: { runs: 2, attempts: [attempt('R1', 1), attempt('R2', 1)] },
  });
  assert.equal(insufficientSample.anomalies.some(a => a.kind === 'high_rework_rate'), false);

  const overThreshold = buildFleetTelemetry({
    hosts: [], activeTrees: [{ status: 'running', burnRatePerHr: 2.0001 }],
    telemetry: { runs: 3, attempts: [attempt('R1', 1), attempt('R2', 1), attempt('R3', 0)] },
  });
  assert.equal(overThreshold.anomalies.find(a => a.kind === 'burn_rate_high').metric, 2.0001);
  assert.equal(overThreshold.anomalies.find(a => a.kind === 'high_rework_rate').metric, 0.6667);
});

// --- AUDIT-3c: df-herd --project, df-models hint, app.js render logic ---------

test('df-herd --once --project фильтрует колонки Ops по проекту', async () => {
  const server = createControlRoomAggregator({ port: 0,
    boardTasksProvider: async () => [
      { task_id: 'A1', state: 'claimed', title: 'alpha-run', labels: { project: 'alpha' } },
      { task_id: 'A2', state: 'ready', title: 'alpha-queue', labels: { project: 'alpha' } },
      { task_id: 'B1', state: 'claimed', title: 'beta-run', labels: { project: 'beta' } },
      { task_id: 'B2', state: 'ready', title: 'beta-queue', labels: { project: 'beta' } }] });
  await server.start();
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const filtered = await execFileAsync('node', [
      join(MODULE_DIR, 'df-herd.mjs'), '--once', '--project', 'alpha',
      '--url', base], { timeout: 15_000 });
    assert.ok(filtered.stdout.includes('#A1'), 'alpha running card visible');
    assert.ok(filtered.stdout.includes('#A2'), 'alpha queued card visible');
    assert.equal(filtered.stdout.includes('#B1'), false, 'beta running card filtered out');
    assert.equal(filtered.stdout.includes('#B2'), false, 'beta queued card filtered out');
    const unfiltered = await execFileAsync('node', [
      join(MODULE_DIR, 'df-herd.mjs'), '--once', '--url', base], { timeout: 15_000 });
    for (const id of ['#A1', '#A2', '#B1', '#B2']) {
      assert.ok(unfiltered.stdout.includes(id), `${id} visible without filter`);
    }
  } finally {
    await server.stop();
  }
});

test('df-herd: models tab печатает корректный синтаксис df-models set <id> <status>', async () => {
  const server = createControlRoomAggregator({ port: 0,
    modelsProvider: async () => ({ ok: true, mode: 'balanced', triad: {}, models: [] }) });
  await server.start();
  try {
    const { stdout } = await execFileAsync('node', [
      join(MODULE_DIR, 'df-herd.mjs'), '--once', '--tab', 'models',
      '--url', `http://127.0.0.1:${server.port}`], { timeout: 15_000 });
    assert.ok(stdout.includes('df-models set <id> <status>'), stdout.split('\n').slice(-3).join('\n'));
    assert.equal(stdout.includes('df-models set <role> <model>'), false);
  } finally {
    await server.stop();
  }
});

// Минимальный DOM-stub для детерминированной проверки render-логики app.js
// в node: поведение append/classList/textContent повторяет браузерный DOM
// (в частности, append возвращает undefined — chaining запрещён).
function loadWebApp(source, hookNames = ['renderProjects', 'renderStatus']) {
  const ids = new Map();
  let documentRef = null;
  const makeElement = tag => {
    const classes = new Set();
    const node = {
      tagName: tag, children: [], childNodes: [], textContent: '', className: '',
      dataset: {}, style: {}, listeners: {}, parentNode: null, value: '',
      append(...kids) {
        for (const k of kids) {
          if (k && typeof k === 'object') k.parentNode = node;
          node.children.push(k);
          node.childNodes.push(k);
        }
      },
      replaceChildren() {
        for (const k of node.children) if (k && typeof k === 'object') k.parentNode = null;
        node.children = [];
        node.childNodes = [];
      },
      contains(other) {
        for (let current = other; current; current = current.parentNode) {
          if (current === node) return true;
        }
        return false;
      },
      focus() { if (documentRef) documentRef.activeElement = node; },
      setSelectionRange(start, end) {
        node.selectionStart = start;
        node.selectionEnd = end;
      },
      addEventListener(type, fn) { (node.listeners[type] ??= []).push(fn); },
      removeEventListener(type, fn) {
        node.listeners[type] = (node.listeners[type] ?? []).filter(entry => entry !== fn);
      },
      classList: {
        add: (...cls) => cls.forEach(c => classes.add(c)),
        remove: (...cls) => cls.forEach(c => classes.delete(c)),
        toggle: (cls, force) => {
          const on = force === undefined ? !classes.has(cls) : Boolean(force);
          if (on) classes.add(cls); else classes.delete(cls);
          return on;
        },
        contains: cls => classes.has(cls),
      },
    };
    return node;
  };
  const sandbox = {
    document: {
      activeElement: null,
      getElementById(id) {
        if (!ids.has(id)) ids.set(id, makeElement('div'));
        return ids.get(id);
      },
      createElement: tag => makeElement(tag),
      querySelectorAll: () => [],
      addEventListener() {},
      body: makeElement('body'),
    },
    fetch: async () => { throw new Error('offline test harness'); },
    EventSource: class { close() {} },
    setInterval: () => 0,
    setTimeout, clearTimeout, URL, console, encodeURIComponent,
    navigator: {}, crypto: { randomUUID: () => 'uuid-fixed' },
  };
  documentRef = sandbox.document;
  let hooks = null;
  sandbox.__capture = value => { hooks = value; };
  vm.createContext(sandbox);
  const capture = hookNames.map(name => `${JSON.stringify(name)}: ${name}`).join(', ');
  vm.runInContext(`${source}\n;__capture({ ${capture} });`, sandbox, {
    filename: join(MODULE_DIR, 'web', 'app.js'),
    importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
  });
  return { hooks, ids, sandbox };
}

test('checkpoint projects the current WAL onto slot, tree and running card without crossing projects or epochs', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'checkpoint-slot-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const checkpoint = { text: 'Tracing the failure', phase: 'working', updatedAt: new Date(0).toISOString(), source: 'worker' };
  const wal = { taskId: '42', attemptId: 'attempt', epoch: 2, phase: 'working', repo_id: 'lab', checkpoint };
  const put = value => writeFile(join(stateDir, 'attempt.json'), JSON.stringify(value));
  await put(wal);
  const control = createControlRoomAggregator({ stateDir, bbThreadsProvider: async () => [],
    telemetryProvider: async () => null, finopsProvider: null, modelsProvider: null,
    boardTasksProvider: async () => [['lab', 2], ['other', 2], ['lab', 1]].map(([repo, epoch]) => ({
      task_id: '42', labels: { repo_id: repo }, state: 'claimed', epoch })) });
  const snap = await control.snapshot();
  for (const row of [snap.slots[0], snap.activeTrees[0], snap.running[0]]) assert.deepEqual(row.checkpoint, checkpoint);
  for (const row of snap.running.slice(1)) assert.ok(!row.checkpoint);
  await put({ ...wal, phase: 'checking' });
  const changed = await control.snapshot();
  for (const row of [changed.slots[0], changed.activeTrees[0], changed.running[0]]) assert.ok(!row.checkpoint);
});

test('V12-5: refresh all registered WAL slots, not just the configured state directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'control-room-slots-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const registry = join(root, 'registry');
  await mkdir(registry, { mode: 0o700 });
  const hash = value => createHash('sha256').update(value).digest('hex');
  const put = (file, value) => writeFile(file, JSON.stringify(value));
  const locks = new Map();
  const repos = ['one', 'one', 'two', 'three'];
  const herdrDocsPath = join(root, 'spaces.json'), policy = join(root, 'policy.json');
  await put(herdrDocsPath, { 'herdr-app': { value: { spaces: [...new Set(repos)].map(repo => ({
    id: `space-${repo}`, repo_id: repo, folder: join(root, repo), name: repo })) } } });
  await mkdir(join(root, 'two'));
  await put(policy, { route: { repoId: 'two', finish: 'verified', base: 'HEAD' } });
  const sha = 'a'.repeat(40);
  for (const [i, repo] of repos.entries()) {
    const dir = join(root, `slot-${i}`);
    await mkdir(dir);
    const { dev, ino } = await lstat(dir);
    await put(join(registry, `${hash(dir)}.json`), { state: dir, device: dev, inode: ino });
    const taskId = String(i + 1);
    const rows = locks.get(repo) ?? [];
    rows.push({ slot: dir, repoId: repo, taskId, allowedPaths: `src/${i}` });
    locks.set(repo, rows);
    await put(join(dir, 'attempt.json'), { taskId, attemptId: `at-${i}`, epoch: 1,
      phase: i === 2 ? 'checking' : 'working', threadId: `worker-${i}`,
      sha, contract: { repo_id: repo, specText: 'must-not-leak' } });
    if (i === 2) {
      await writeFile(join(dir, `run-${taskId}.at-2.1-${sha}-v1-h0123456789abcdef.jsonl`),
        JSON.stringify({ seq: 5, kind: 'intent', phase: 'complete' }) + '\n');
    } else await put(join(dir, 'merge-queue.json'), { depth: i });
  }
  for (const [repo, rows] of locks) await put(join(registry, `scope-${hash(repo)}.json`), rows);
  const control = createControlRoomAggregator({ stateDir: join(root, 'slot-0'), slotRegistryDir: registry, herdrDocsPath,
    projects: [{ repo_id: 'two', repo_dir: join(root, 'two'), herdr_space_name: 'two', policy, state: join(root, 'slot-2') }],
    bbThreadsProvider: async () => [{ id: 'worker-0', lead_session_id: 'lead-A' }],
    boardTasksProvider: async () => repos.map((repo, i) => ({ task_id: String(i + 1), state: 'claimed', labels: { repo_id: repo } })),
    telemetryProvider: async () => null, finopsProvider: null, modelsProvider: null });
  const snap = await control.snapshot();
  assert.deepEqual(snap.slots.map(s => [s.repo_id, s.herdrSpaceId, s.phase, s.mergeQueueDepth, s.scopeLockOwner]),
    repos.map((r, i) => [r, `space-${r}`, i === 2 ? 'checking' : 'working', i === 2 ? 1 : i, String(i + 1)]));
  assert.deepEqual(snap.repoSlots.activeByRepo, { one: 2, two: 1, three: 1 });
  assert.ok(!JSON.stringify(snap.slots).includes('must-not-leak'));
  const { hooks, ids } = loadWebApp(await readFile(join(MODULE_DIR, 'web/app.js'), 'utf8'), ['renderAgentTrees']);
  hooks.renderAgentTrees(snap);
  const tree = ids.get('agent-trees');
  assert.equal(tree.children.length, 3);
  for (const label of ['Project', 'Teamlead · lead-A', 'Worker', 'slot-3', 'L1', 'L2', 'Merge Queue', 'scope-lock']) assert.ok(deepText(tree).includes(label), label);
  await put(join(root, 'slot-1', 'attempt.json'), null);
  await put(join(root, 'slot-2', 'integration-at-2-1.json'), { candidate: sha, status: 'merged' });
  const refreshed = await control.snapshot();
  assert.equal(refreshed.slots.length, 3);
  assert.equal(refreshed.slots.find(s => s.taskId === '3').mergeQueueDepth, 0);
  assert.deepEqual(refreshed.repoSlots.activeByRepo, { one: 1, two: 1, three: 1 });
});

test('V12-5: FinOps chart, source and stopped VM are visible without a stopped rate', async () => {
  const { hooks, ids } = loadWebApp(await readFile(join(MODULE_DIR, 'web/app.js'), 'utf8'), ['renderFinops']);
  hooks.renderFinops({ finops: { ok: true, computeVms: [{ id: 'vm', state: 'STOPPED', pricing: '0 EUR/h', source: 'metered' }],
    cloudCredits: [{ id: 'credit', source: 'static' }], deadLoads: [{ code: 'spend_spike', message: 'high spend' }],
    spendDynamics: { series: [{ date: '2026-11-21', eur: 1 }, { date: '2026-11-22', eur: 3 }], baseline7dEur: 1, burnRatio: 3 } } });
  assert.doesNotMatch(deepText(ids.get('finops-vms')), /EUR\/h/);
  assert.match(deepText(ids.get('finops-vms')), /metered/);
  assert.match(deepText(ids.get('finops-credits')), /static/);
  assert.match(deepText(ids.get('finops-alerts')), /high spend/);
  assert.match(deepText(ids.get('finops-summary')), /[▁▂▃▄▅▆▇█]/);
});

function projectCounts(projNode) {
  const out = {};
  for (let i = 0; i < projNode.children.length; i++) {
    const child = projNode.children[i];
    if (child.className === 'role') {
      out[child.textContent.trim()] = Number(projNode.children[i + 1]?.textContent);
      i += 1;
    }
  }
  return out;
}

test('app.js renderProjects: счётчики по phase+state — Worker/Stage/Lead/Arbiter точны', async () => {
  const source = await readFile(join(MODULE_DIR, 'web', 'app.js'), 'utf8');
  const { hooks, ids } = loadWebApp(source);
  const snap = {
    running: [
      { task_id: 'W1', state: 'claimed', phase: 'working', labels: { project: 'alpha' } },
      { task_id: 'C1', state: 'claimed', phase: 'checking', labels: { project: 'alpha' } },
      { task_id: 'L1', state: 'claimed', phase: 'claiming', labels: { project: 'alpha' } },
      { task_id: 'L2', state: 'claimed', phase: null, labels: { project: 'beta' } },
      { task_id: 'W2', state: 'working', phase: null, labels: { project: 'beta' } },
      { task_id: 'C2', state: 'checking', phase: null, labels: { project: 'beta' } }],
    queued: [{ task_id: 'Q1', state: 'ready', labels: { project: 'beta' } }],
    needsOwner: [{ task_id: 'B1', state: 'blocked', labels: { project: 'beta' } }],
    recentlyCompleted: [],
  };
  hooks.renderProjects(snap);
  const box = ids.get('projects');
  const byName = new Map();
  for (const projNode of box.children) {
    const name = projNode.children[0].textContent;
    byName.set(name, projectCounts(projNode));
  }
  assert.deepEqual(byName.get('alpha'), { Lead: 1, Worker: 1, 'Stage/Critic': 1, Arbiter: 0 });
  assert.deepEqual(byName.get('beta'), { Lead: 1, Worker: 1, 'Stage/Critic': 1, Arbiter: 1 });
  // Пустой snapshot — placeholder без проектов.
  hooks.renderProjects({ running: [], queued: [], needsOwner: [], recentlyCompleted: [] });
  assert.equal(box.children.length, 1);
  assert.equal(box.children[0].className, 'empty');
});

test('app.js renderStatus: kill-switch null/unknown не маскируется под off', async () => {
  const source = await readFile(join(MODULE_DIR, 'web', 'app.js'), 'utf8');
  const { hooks, ids } = loadWebApp(source);
  const base = { netHealth: {}, running: [] };
  hooks.renderStatus({ ...base, pilot: { killSwitch: true } });
  assert.equal(ids.get('chip-killswitch').textContent, 'KILL-SWITCH');
  assert.equal(ids.get('chip-killswitch').classList.contains('bad'), true);
  hooks.renderStatus({ ...base, killSwitch: true });
  assert.equal(ids.get('chip-killswitch').textContent, 'KILL-SWITCH');
  hooks.renderStatus({ ...base, killSwitch: false });
  assert.equal(ids.get('chip-killswitch').textContent, 'kill-switch: off');
  assert.equal(ids.get('chip-killswitch').classList.contains('bad'), false);
  hooks.renderStatus({ ...base });
  assert.equal(ids.get('chip-killswitch').textContent, 'kill-switch: unknown');
  assert.equal(ids.get('chip-killswitch').classList.contains('dim'), true);
  hooks.renderStatus({ ...base, killSwitch: null, pilot: { killSwitch: false } });
  assert.equal(ids.get('chip-killswitch').textContent, 'kill-switch: unknown');
  assert.equal(ids.get('chip-killswitch').classList.contains('dim'), true);
  hooks.renderStatus({ ...base, pilot: {} });
  assert.equal(ids.get('chip-killswitch').textContent, 'kill-switch: unknown');
  // legacy pilot.killSwitch является путём к файлу, а не булевым состоянием:
  // строка пути не должна ложно включать красный KILL-SWITCH.
  hooks.renderStatus({ ...base, pilot: { killSwitch: '/private/switch' } });
  assert.equal(ids.get('chip-killswitch').textContent, 'kill-switch: unknown');
});

function deepText(node) {
  if (node == null) return '';
  if (typeof node !== 'object') return String(node);
  return [node.textContent ?? '', ...(node.children ?? []).map(deepText)]
    .filter(Boolean).join(' ');
}

function nodeHasClass(node, cls) {
  return typeof node?.className === 'string' && node.className.split(/\s+/).includes(cls);
}

function findByClass(node, cls) {
  if (nodeHasClass(node, cls)) return node;
  for (const child of node?.children ?? []) {
    const found = findByClass(child, cls);
    if (found) return found;
  }
  return null;
}

function collectByTag(node, tag, out = []) {
  if (node?.tagName === tag) out.push(node);
  for (const child of node?.children ?? []) collectByTag(child, tag, out);
  return out;
}

function dispatchDom(node, type, event = {}) {
  const merged = { stopPropagation() {}, preventDefault() {}, ...event };
  let result;
  for (const fn of node?.listeners?.[type] ?? []) result = fn(merged);
  return result;
}

test('app.js canonical board lanes and stage evidence drawer render selected evidence safely', async () => {
  const source = await readFile(join(MODULE_DIR, 'web', 'app.js'), 'utf8');
  const { hooks, ids, sandbox } = loadWebApp(source, ['renderBoardExplorer', 'renderAgentTrees', 'state']);
  const task = (id, title, state, channel) => ({ id, title, state, channel, labels: {} });
  const project = { id: 'darkfactory', lanes: {
    running: [task('1', 'Canonical running card', 'claimed', 'darkfactory')],
    needsOwner: [],
    ready: [task('2', 'Canonical ready card', 'ready', 'darkfactory/friction')],
    blocked: [],
    completed: [],
  }, counts: { running: 1, needsOwner: 0, ready: 1, blocked: 0, completed: 0 } };
  hooks.renderBoardExplorer({ boardExplorer: { projects: [project] } });
  const boardBox = ids.get('board-explorer');
  const sections = collectByTag(boardBox, 'section').filter(node => nodeHasClass(node, 'project-section'));
  assert.equal(sections.length, 1);
  const boardText = deepText(boardBox);
  for (const label of ['Running', 'Needs Owner', 'Ready', 'Blocked', 'Done',
    'Canonical running card', 'Canonical ready card']) {
    assert.ok(boardText.includes(label), label);
  }
  assert.equal(findByClass(boardBox, 'channel-section'), null);
  assert.equal(boardText.includes('darkfactory/friction'), false);

  hooks.state.boardSearch = 'zero matching tasks';
  hooks.renderBoardExplorer({ boardExplorer: { projects: [project] } });
  assert.equal(findByClass(boardBox, 'project-section'), null);
  assert.ok(deepText(boardBox).includes('По фильтру задач нет'));
  hooks.state.boardSearch = '';

  const kinds = ['l1_local', 'tamper', 'scope_fence', 'l2_critic', 'arbiter'];
  const tree = { taskId: '42', title: 'Evidence task', status: 'running', worker: {},
    slot: { slotId: 'slot-1', phase: 'working', attemptId: 'a' },
    stages: kinds.map(kind => ({ kind, status: 'pass' })) };
  hooks.renderAgentTrees({ activeTrees: [tree] });
  const buttons = collectByTag(ids.get('agent-trees'), 'button')
    .filter(button => kinds.some(kind => deepText(button).includes({ l1_local: 'L1 Docker', tamper: 'Tamper',
      scope_fence: 'Scope Fence', l2_critic: 'L2 Critic', arbiter: 'Arbiter' }[kind])));
  assert.equal(buttons.length, 5);
  assert.ok(buttons.every(button => button.type === 'button'));
  const scopeButton = buttons.find(button => deepText(button).includes('Scope Fence'));
  assert.ok(scopeButton);

  const artifact = { taskId: '42', attemptId: 'a',
    scope_fence: { ok: false, reason: 'literal <tag>' },
    reviews: [{ role: 'arbiter', verdict: 'DIFFERENT_RULING' }] };
  const fetched = [];
  sandbox.fetch = async (url, options) => {
    fetched.push({ url, options });
    return { ok: true, status: 200, json: async () => artifact };
  };
  let stopped = false;
  await dispatchDom(scopeButton, 'click', { stopPropagation() { stopped = true; } });
  assert.equal(stopped, true);
  assert.deepEqual(fetched.map(call => call.url), ['/api/attempt-artifacts/42']);
  assert.equal(fetched[0].options.redirect, 'error');
  const body = ids.get('inspect-body').textContent;
  assert.ok(body.includes('literal <tag>'));
  assert.equal(body.includes('DIFFERENT_RULING'), false);
  assert.ok(body.includes('Scope Fence: fail'));
  assert.ok(body.includes('attempt ID: a'));

  artifact.attemptId = 'stale-attempt';
  await dispatchDom(scopeButton, 'click');
  assert.ok(ids.get('inspect-body').textContent.includes('does not match this task or attempt'));

  artifact.attemptId = 'a';
  sandbox.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
  await dispatchDom(scopeButton, 'click');
  assert.ok(ids.get('inspect-body').textContent.includes('HTTP 500'));
});

test('app.js renderFinops: spend dynamics summary and dead-load banner render without fragile data', async () => {
  const source = await readFile(join(MODULE_DIR, 'web', 'app.js'), 'utf8');
  const { hooks, ids } = loadWebApp(source, ['renderFinops']);
  const snap = { finops: {
    ok: true,
    totals: { spentMonthCostEur: 12, spentTodayCostEur: 1.5,
      monthlyBudgetEur: 25, remainingCreditsEur: 9, runningHoursMonth: 8 },
    creditRunway: { days: 6 },
    spendDynamics: { projectedMonthEur: 30, targetEur: 25, avgDailyEur: 1.5,
      trend: 'rising', overTarget: true },
    deadLoad: { deadLoad: true, idleWastePct: 42.4,
      idleMinutesSinceLastTask: 35, thresholdMinutes: 20,
      vms: [{ id: 'vm-idle', deadLoad: true }, { id: 'vm-active', deadLoad: false }] },
    alerts: [{ severity: 'bad', code: 'dead_load_detected', message: 'duplicate detail' }],
  } };
  hooks.renderFinops(snap);
  const summary = ids.get('finops-summary');
  const summaryText = deepText(summary);
  assert.ok(summaryText.includes('Spend dynamics'));
  assert.ok(summaryText.includes('projected month €30.00 / target €25.00'));
  assert.ok(summaryText.includes('avg daily €1.50'));
  assert.ok(summaryText.includes('rising'));
  assert.ok(summaryText.includes('over target'));
  assert.ok(summary.children.some(child => nodeHasClass(child, 'metric') && nodeHasClass(child, 'bad')));

  const alertText = deepText(ids.get('finops-alerts'));
  assert.ok(alertText.includes('DEAD LOAD'));
  assert.ok(alertText.includes('idleWastePct 42.4%'));
  assert.ok(alertText.includes('vm-idle'));
  assert.ok(alertText.includes('without active/claimed tasks'));
  assert.ok(alertText.includes('idle 35min'));
  assert.equal(alertText.includes('duplicate detail'), false);

  assert.doesNotThrow(() => hooks.renderFinops({ finops: { ok: true, totals: {}, alerts: [] } }));
  assert.equal(deepText(ids.get('finops-alerts')).includes('DEAD LOAD'), false);

  hooks.renderFinops({ finops: { ok: true, totals: {},
    deadLoad: { deadLoadDetected: true, idleWastePct: 10,
      vms: [{ id: 'worker-1', deadLoad: true }] }, alerts: [] } });
  const backendShapeText = deepText(ids.get('finops-alerts'));
  assert.ok(backendShapeText.includes('DEAD LOAD'));
  assert.ok(backendShapeText.includes('worker-1'));
});

test('app.js renderBoard: owner controls exist only when ownerWriteEnabled is true', async () => {
  const source = await readFile(join(MODULE_DIR, 'web', 'app.js'), 'utf8');
  const { hooks, ids } = loadWebApp(source, ['renderBoard']);
  const task = { task_id: 'T-owner', state: 'blocked', title: 'Need owner',
    question: 'Approve release?' };
  const base = { running: [], queued: [], recentlyCompleted: [], needsOwner: [task] };

  hooks.renderBoard(base);
  assert.equal(findByClass(ids.get('needs-owner'), 'owner-actions'), null);
  hooks.renderBoard({ ...base, ownerWriteEnabled: false });
  assert.equal(findByClass(ids.get('needs-owner'), 'owner-actions'), null);

  hooks.renderBoard({ ...base, ownerWriteEnabled: true });
  const panel = findByClass(ids.get('needs-owner'), 'owner-actions');
  assert.ok(panel);
  const text = deepText(panel);
  for (const marker of ['Owner action', 'Ответить', 'Unblock', 'Cancel', 'remember token']) {
    assert.ok(text.includes(marker), marker);
  }
  const inputs = collectByTag(panel, 'input');
  assert.deepEqual(inputs.map(input => input.type).sort(), ['checkbox', 'password', 'text']);
  assert.ok(inputs.some(input => input.placeholder === 'Owner write token'));
  assert.ok(inputs.some(input => input.placeholder.includes('Ответ владельца')));
});

test('app.js owner answer control: POSTs authenticated payload with deterministic idempotency key', async () => {
  const source = await readFile(join(MODULE_DIR, 'web', 'app.js'), 'utf8');
  const { hooks, ids, sandbox } = loadWebApp(source, ['renderBoard']);
  const task = { task_id: 'T-owner', state: 'blocked', title: 'Need owner' };
  hooks.renderBoard({ running: [], queued: [], recentlyCompleted: [],
    needsOwner: [task], ownerWriteEnabled: true });
  const panel = findByClass(ids.get('needs-owner'), 'owner-actions');
  assert.ok(panel);
  const inputs = collectByTag(panel, 'input');
  const answerInput = inputs.find(input => input.type === 'text');
  const tokenInput = inputs.find(input => input.type === 'password');
  answerInput.value = 'Да, пушить';
  tokenInput.value = 'secret-token';

  const calls = [];
  sandbox.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (url === '/api/snapshot') throw new Error('offline refresh');
    return { ok: true, json: async () => ({ ok: true, deduplicated: false }) };
  };
  const answerButton = collectByTag(panel, 'button').find(button => button.textContent === 'Ответить');
  assert.ok(answerButton);
  dispatchDom(answerButton, 'click');
  for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));

  const post = calls.find(call => call.url === '/api/owner/answer');
  assert.ok(post);
  assert.equal(post.options.method, 'POST');
  assert.equal(post.options.headers['Content-Type'], 'application/json');
  assert.equal(post.options.headers.Authorization, 'Bearer secret-token');
  const payload = JSON.parse(post.options.body);
  assert.equal(payload.taskId, 'T-owner');
  assert.equal(payload.answer, 'Да, пушить');
  assert.equal(payload.idempotencyKey, 'cr-answer-T-owner-uuid-fixed');
  assert.ok(deepText(panel).includes('answer: ok'));
});

// --- Authenticated Owner Write-API --------------------------------------------

const httpPost = (url, { headers = {}, body = '' } = {}) => new Promise((resolve, reject) => {
  const u = new URL(url);
  const req = request({ hostname: u.hostname, port: u.port, path: u.pathname,
    method: 'POST', headers: { Host: u.host, ...headers } }, res => {
    let data = '';
    res.on('data', c => { data += c; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
  });
  req.on('error', reject);
  req.write(body);
  req.end();
});

const WRITE_TOKEN = 'owner-secret-token';
const jsonPost = (base, path, payload, { token = WRITE_TOKEN, headers = {} } = {}) =>
  httpPost(`${base}${path}`, {
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });

function makeOwnerActions(calls = []) {
  return {
    answer: async (taskId, payload) => { calls.push(['answer', taskId, payload]); return { recorded: true }; },
    unblock: async (taskId, payload) => { calls.push(['unblock', taskId, payload]); return { recorded: true }; },
    cancel: async (taskId, payload) => { calls.push(['cancel', taskId, payload]); return { recorded: true }; },
  };
}

test('owner write-api: disabled by default and partial config → 403 write_api_disabled', async () => {
  const valid = { taskId: 'T1', answer: 'да' };
  // Нет ни токена, ни порта — read-only дефолт.
  await withServer({}, async (server, base) => {
    const res = await jsonPost(base, '/api/owner/answer', valid);
    assert.equal(res.status, 403);
    assert.equal(JSON.parse(res.body).error, 'write_api_disabled');
    const snap = JSON.parse((await httpGet(`${base}/api/snapshot`)).body);
    assert.equal(snap.ownerWriteEnabled, false);
  });
  // Токен без ownerActions port.
  await withServer({ ownerWriteToken: WRITE_TOKEN }, async (server, base) => {
    const res = await jsonPost(base, '/api/owner/answer', valid);
    assert.equal(res.status, 403);
    assert.equal(JSON.parse(res.body).error, 'write_api_disabled');
    const snap = JSON.parse((await httpGet(`${base}/api/snapshot`)).body);
    assert.equal(snap.ownerWriteEnabled, false);
  });
  // Порт без токена.
  await withServer({ ownerActions: makeOwnerActions() }, async (server, base) => {
    const res = await jsonPost(base, '/api/owner/answer', valid);
    assert.equal(res.status, 403);
    assert.equal(JSON.parse(res.body).error, 'write_api_disabled');
  });
  // Пустой токен — тоже disabled.
  await withServer({ ownerWriteToken: '', ownerActions: makeOwnerActions() }, async (server, base) => {
    const res = await jsonPost(base, '/api/owner/answer', valid);
    assert.equal(res.status, 403);
    assert.equal(JSON.parse(res.body).error, 'write_api_disabled');
  });
});

test('owner write-api: missing/wrong Bearer token → 401, handler не вызывается', async () => {
  const calls = [];
  await withServer({ ownerWriteToken: WRITE_TOKEN, ownerActions: makeOwnerActions(calls) },
    async (server, base) => {
      const noAuth = await jsonPost(base, '/api/owner/answer', { taskId: 'T1', answer: 'x' }, { token: null });
      assert.equal(noAuth.status, 401);
      assert.equal(JSON.parse(noAuth.body).error, 'unauthorized');
      const wrong = await jsonPost(base, '/api/owner/answer', { taskId: 'T1', answer: 'x' }, { token: 'wrong' });
      assert.equal(wrong.status, 401);
      const wrongLen = await jsonPost(base, '/api/owner/answer', { taskId: 'T1', answer: 'x' },
        { token: WRITE_TOKEN + '-suffix' });
      assert.equal(wrongLen.status, 401);
      const malformed = await httpPost(`${base}/api/owner/answer`, {
        headers: { 'Content-Type': 'application/json', Authorization: 'Basic abc' },
        body: JSON.stringify({ taskId: 'T1', answer: 'x' }) });
      assert.equal(malformed.status, 401);
      assert.equal(calls.length, 0);
      const snap = JSON.parse((await httpGet(`${base}/api/snapshot`)).body);
      assert.equal(snap.ownerWriteEnabled, true);
    });
});

test('owner write-api: чужой Origin/Host → 403 до проверки токена', async () => {
  const calls = [];
  await withServer({ ownerWriteToken: WRITE_TOKEN, ownerActions: makeOwnerActions(calls) },
    async (server, base) => {
      const badOrigin = await jsonPost(base, '/api/owner/answer', { taskId: 'T1', answer: 'x' },
        { headers: { Origin: 'https://evil.example.com' } });
      assert.equal(badOrigin.status, 403);
      assert.equal(JSON.parse(badOrigin.body).error, 'forbidden_origin');
      const badHost = await jsonPost(base, '/api/owner/answer', { taskId: 'T1', answer: 'x' },
        { headers: { Host: 'evil.example.com:80' } });
      assert.equal(badHost.status, 403);
      assert.equal(JSON.parse(badHost.body).error, 'forbidden_host');
      assert.equal(calls.length, 0);
    });
});

test('owner write-api: invalid payload/content-type/body → 400/415/413', async () => {
  const calls = [];
  await withServer({ ownerWriteToken: WRITE_TOKEN, ownerActions: makeOwnerActions(calls) },
    async (server, base) => {
      // Не-JSON content-type.
      const plain = await httpPost(`${base}/api/owner/answer`, {
        headers: { 'Content-Type': 'text/plain', Authorization: `Bearer ${WRITE_TOKEN}` },
        body: '{}' });
      assert.equal(plain.status, 415);
      // Битый JSON.
      const broken = await jsonPost(base, '/api/owner/answer', '{not json');
      assert.equal(broken.status, 400);
      assert.equal(JSON.parse(broken.body).error, 'invalid_json');
      // Пустой/невалидный taskId.
      for (const taskId of ['', 'bad id!', 'a'.repeat(65), 42, null]) {
        const res = await jsonPost(base, '/api/owner/answer', { taskId, answer: 'x' });
        assert.equal(res.status, 400, JSON.stringify(taskId));
        assert.equal(JSON.parse(res.body).error, 'invalid_task_id');
      }
      // Пустой/отсутствующий answer для /answer.
      for (const answer of ['', '   ', 42, undefined]) {
        const res = await jsonPost(base, '/api/owner/answer', { taskId: 'T1', answer });
        assert.equal(res.status, 400, JSON.stringify(answer));
        assert.equal(JSON.parse(res.body).error, 'invalid_answer');
      }
      // Тело не object.
      const arr = await jsonPost(base, '/api/owner/answer', '[1,2]');
      assert.equal(arr.status, 400);
      // Тело > 16 KiB.
      const fat = await jsonPost(base, '/api/owner/answer',
        { taskId: 'T1', answer: 'x'.repeat(17 * 1024) });
      assert.equal(fat.status, 413);
      assert.equal(JSON.parse(fat.body).error, 'body_too_large');
      assert.equal(calls.length, 0);
    });
});

test('owner write-api: валидные answer/unblock/cancel → 200, port вызван с payload', async () => {
  const calls = [];
  await withServer({ ownerWriteToken: WRITE_TOKEN, ownerActions: makeOwnerActions(calls) },
    async (server, base) => {
      const answer = await jsonPost(base, '/api/owner/answer',
        { taskId: 'T1', answer: 'Да, пушить', choice: 'approve' });
      assert.equal(answer.status, 200);
      const answerBody = JSON.parse(answer.body);
      assert.equal(answerBody.ok, true);
      assert.equal(answerBody.action, 'answer');
      assert.equal(answerBody.taskId, 'T1');
      assert.equal(answerBody.deduplicated, false);
      assert.equal(answerBody.result.recorded, true);

      const unblock = await jsonPost(base, '/api/owner/unblock', { taskId: 'T2', reason: 'fixed' });
      assert.equal(unblock.status, 200);
      assert.equal(JSON.parse(unblock.body).action, 'unblock');

      const cancel = await jsonPost(base, '/api/owner/cancel', { taskId: 'T3', reason: 'неактуально' });
      assert.equal(cancel.status, 200);
      assert.equal(JSON.parse(cancel.body).action, 'cancel');

      assert.deepEqual(calls.map(c => c[0]), ['answer', 'unblock', 'cancel']);
      assert.equal(calls[0][1], 'T1');
      assert.equal(calls[0][2].answer, 'Да, пушить');
      assert.equal(calls[0][2].choice, 'approve');
      assert.equal(calls[2][2].reason, 'неактуально');
    });
});

test('owner write-api: idempotencyKey dedup — handler вызван один раз, replay deduplicated', async () => {
  const calls = [];
  await withServer({ ownerWriteToken: WRITE_TOKEN, ownerActions: makeOwnerActions(calls) },
    async (server, base) => {
      const payload = { taskId: 'T1', answer: 'да', idempotencyKey: 'herdr-click-1' };
      const first = await jsonPost(base, '/api/owner/answer', payload);
      assert.equal(first.status, 200);
      assert.equal(JSON.parse(first.body).deduplicated, false);
      // Double-click / параллельная отправка Herdr+Telegram: тот же ключ.
      const second = await jsonPost(base, '/api/owner/answer', payload);
      assert.equal(second.status, 200);
      const replay = JSON.parse(second.body);
      assert.equal(replay.deduplicated, true);
      assert.equal(replay.ok, true);
      assert.equal(replay.taskId, 'T1');
      assert.equal(calls.length, 1, 'ownerActions не вызывается повторно');
      // Другой ключ — новое действие. Другой endpoint — тоже новое действие.
      await jsonPost(base, '/api/owner/answer', { ...payload, idempotencyKey: 'herdr-click-2' });
      await jsonPost(base, '/api/owner/cancel', { taskId: 'T1', idempotencyKey: 'herdr-click-1' });
      assert.equal(calls.length, 3);
      // Без idempotencyKey дедупликации нет — каждый POST идёт в port.
      await jsonPost(base, '/api/owner/answer', { taskId: 'T1', answer: 'да' });
      await jsonPost(base, '/api/owner/answer', { taskId: 'T1', answer: 'да' });
      assert.equal(calls.length, 5);
    });
});

test('owner write-api: ошибка port → 502, ответ не кэшируется; read-only API жив', async () => {
  const failing = {
    answer: async () => { throw new Error('board unreachable'); },
    unblock: async () => ({}), cancel: async () => ({}),
  };
  await withServer({ ownerWriteToken: WRITE_TOKEN, ownerActions: failing },
    async (server, base) => {
      const res = await jsonPost(base, '/api/owner/answer',
        { taskId: 'T1', answer: 'да', idempotencyKey: 'k-1' });
      assert.equal(res.status, 502);
      assert.equal(JSON.parse(res.body).error, 'action_failed');
      // Сбой не кэшируется: повтор с тем же ключом — новая попытка (снова 502).
      const retry = await jsonPost(base, '/api/owner/answer',
        { taskId: 'T1', answer: 'да', idempotencyKey: 'k-1' });
      assert.equal(retry.status, 502);
      assert.equal(JSON.parse(retry.body).deduplicated, undefined);
      // Read-only поверхность не затронута.
      const snap = await httpGet(`${base}/api/snapshot`);
      assert.equal(snap.status, 200);
      const mutation = await httpRequest(`${base}/api/snapshot`, {}, 'POST');
      assert.equal(mutation.status, 405);
    });
});


test('Needs You: answer-batch is fail-closed, validates atomically and enforces transport guards', async () => {
  const path = '/api/owner/answer-batch';
  const post = (base, items, options) => jsonPost(base, path, { items }, options);
  const item = { id: 'q1', taskId: 'T1', answer: 'approve', choice: 'approve', idempotencyKey: 'k1' };
  const valid = [item];
  const answerActions = (calls = []) => ({
    answer: async (taskId, payload) => { calls.push(['answer', taskId, payload]); return { recorded: true }; },
  });

  for (const [deps, label] of [
    [{}, 'disabled by default'],
    [{ ownerWriteToken: WRITE_TOKEN }, 'token without ownerActions'],
    [{ ownerWriteToken: WRITE_TOKEN, ownerActions: {} }, 'missing answer method'],
  ]) {
    await withServer(deps, async (server, base) => {
      const res = await post(base, valid);
      assert.equal(res.status, 403, label);
      assert.equal(JSON.parse(res.body).error, 'write_api_disabled');
    });
  }

  const calls = [];
  await withServer({ ownerWriteToken: WRITE_TOKEN, ownerActions: answerActions(calls) }, async (server, base) => {
    for (const token of [null, 'wrong']) {
      const res = await jsonPost(base, path, '{not valid json', { token });
      assert.equal(res.status, 403, token === null ? 'missing bearer wins over bad body' : 'wrong bearer wins over bad body');
    }
    const alien = await post(base, valid, { headers: { Origin: 'https://evil.example.com' } });
    assert.equal(alien.status, 403);
    const plain = await httpPost(`${base}${path}`, {
      headers: { 'Content-Type': 'text/plain', Authorization: `Bearer ${WRITE_TOKEN}` },
      body: JSON.stringify({ items: valid }) });
    assert.equal(plain.status, 415);
    const fat = await post(base, [{ ...item, answer: 'x'.repeat(17 * 1024) }]);
    assert.equal(fat.status, 413);
    assert.equal(fat.headers.connection, 'close', 'the refused upload socket must not return to the keep-alive pool');
    assert.deepEqual(JSON.parse(fat.body), { ok: false, error: 'body_too_large' });
    assert.equal(calls.length, 0);

    const validSecond = { ...item, id: 'q2', taskId: 'T2', idempotencyKey: 'k2' };
    const invalidItemLists = [
      [],
      Array.from({ length: 21 }, (_, i) => ({ ...item, id: `q${i}`, taskId: `T${i}`, idempotencyKey: `k${i}` })),
      null,
      [null],
      [{ ...item, taskId: 'bad id!' }],
      [{ ...item, answer: 42 }],
      [item, { ...validSecond, idempotencyKey: undefined }],
      [item, { ...validSecond, idempotencyKey: '   ' }],
    ];
    for (const items of invalidItemLists) {
      const res = await post(base, items);
      assert.equal(res.status, 400, JSON.stringify(items)?.slice(0, 120));
      assert.equal(calls.length, 0, 'invalid batch must be rejected before any owner action');
    }
  });
});

test('Needs You: answer-batch accepts twenty unique items and serializes mixed results without caching failure', async () => {
  const path = '/api/owner/answer-batch';
  const post = (base, items, options) => jsonPost(base, path, { items }, options);
  const item = { id: 'q1', taskId: 'T1', answer: 'approve', choice: 'approve', idempotencyKey: 'k1' };
  const starts = [];
  const calls = [];
  let active = false;
  let overlap = false;
  let rejectT2 = true;
  const ownerActions = {
    answer: async (taskId, payload) => {
      calls.push([taskId, payload]);
      if (active) overlap = true;
      active = true;
      starts.push(taskId);
      await new Promise(resolve => setImmediate(resolve));
      active = false;
      if (taskId === 'T2' && rejectT2) throw new Error('board unreachable');
      return { recorded: true };
    },
  };

  await withServer({ ownerWriteToken: WRITE_TOKEN, ownerActions }, async (server, base) => {
    const twenty = Array.from({ length: 20 }, (_, i) => ({
      id: `bulk-${i}`, taskId: `B${i}`, answer: 'approve', choice: 'approve', idempotencyKey: `bulk-${i}`,
    }));
    const bulk = await post(base, twenty);
    assert.equal(bulk.status, 200);
    assert.deepEqual(JSON.parse(bulk.body), {
      ok: true,
      results: twenty.map(({ id }) => ({ id, status: 'applied' })),
    });
    assert.equal(calls.length, 20);

    calls.length = 0;
    starts.length = 0;
    const q2 = { ...item, id: 'q2', taskId: 'T2', idempotencyKey: 'k2' };
    const q3 = { ...item, id: 'q3', taskId: 'T3', idempotencyKey: 'k3' };
    const mixed = await post(base, [item, item, q2, q3]);
    assert.equal(mixed.status, 200);
    assert.deepEqual(JSON.parse(mixed.body), {
      ok: false,
      results: [
        { id: 'q1', status: 'applied' },
        { id: 'q1', status: 'duplicate' },
        { id: 'q2', status: 'rejected', error: 'action_failed' },
        { id: 'q3', status: 'applied' },
      ],
    });
    assert.equal(overlap, false, 'ownerActions.answer calls must never overlap');
    assert.deepEqual(starts, ['T1', 'T2', 'T3']);

    rejectT2 = false;
    const retry = await post(base, [q2]);
    assert.equal(retry.status, 200);
    assert.deepEqual(JSON.parse(retry.body), {
      ok: true,
      results: [{ id: 'q2', status: 'applied' }],
    });
    assert.deepEqual(starts, ['T1', 'T2', 'T3', 'T2'], 'failed T2 is retried rather than cached');
  });
});

test('Needs You: answer-batch shares answer idempotency with completed and simultaneous single answers', async () => {
  const path = '/api/owner/answer-batch';
  const post = (base, items, options) => jsonPost(base, path, { items }, options);
  const item = { id: 'q1', taskId: 'T1', answer: 'approve', choice: 'approve', idempotencyKey: 'shared-key' };
  const single = { taskId: 'T1', answer: 'approve', idempotencyKey: 'shared-key' };

  const completedCalls = [];
  await withServer({ ownerWriteToken: WRITE_TOKEN, ownerActions: makeOwnerActions(completedCalls) }, async (server, base) => {
    const first = await jsonPost(base, '/api/owner/answer', single);
    assert.equal(first.status, 200);
    const replay = await post(base, [item]);
    assert.equal(replay.status, 200);
    assert.deepEqual(JSON.parse(replay.body), {
      ok: true,
      results: [{ id: 'q1', status: 'duplicate' }],
    });
    assert.equal(completedCalls.length, 1);
  });

  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let racingCalls = 0;
  const racingActions = {
    answer: async () => {
      racingCalls += 1;
      await gate;
      return { recorded: true };
    },
  };
  await withServer({ ownerWriteToken: WRITE_TOKEN, ownerActions: racingActions }, async (server, base) => {
    const singlePromise = jsonPost(base, '/api/owner/answer', single);
    const batchPromise = post(base, [item]);
    await new Promise(resolve => setImmediate(resolve));
    release();
    const [singleReplay, batchReplay] = await Promise.all([singlePromise, batchPromise]);
    assert.equal(singleReplay.status, 200);
    assert.equal(batchReplay.status, 200);
    assert.equal(racingCalls, 1, 'simultaneous single/batch retry executes one side effect');
    const singleBody = JSON.parse(singleReplay.body);
    const batchBody = JSON.parse(batchReplay.body);
    const duplicates = (singleBody.deduplicated === true ? 1 : 0) +
      (batchBody.results?.[0]?.status === 'duplicate' ? 1 : 0);
    assert.equal(duplicates, 1);
  });
});

const NEEDS_YOU_WEEKLY_UNTIL = '2026-01-31T00:00:00.000Z';
const writeNeedsYouWeeklyReport = (path, proposals) => writeFile(path, JSON.stringify({
  window: { untilInclusive: NEEDS_YOU_WEEKLY_UNTIL },
  topReworkCauses: [],
  topFailureCauses: [],
  proposals,
}));
const needsYouDrift = () => ({
  driftDetected: true,
  unmergedBranches: [{ branch: 'feat/test' }],
  dirtyWorktrees: [],
});

test('Needs You: snapshot exposes actionable inbox rows while leaving needsOwner unchanged', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-needs-you-'));
  const weeklyAuditPath = join(dir, 'weekly-report.json');
  const questionPayload = {
    schema: 'darkfactory.question.v1',
    question_id: 'Q-1',
    prompt: 'Approve release?',
    evidence: 'candidate evidence',
    decisions: ['approve', 'decline'],
  };
  const rawTask = (id, state, title, task = {}, labels = {}) => ({
    message: {
      id,
      channel: 'darkfactory',
      text: title,
      labels: { 'board.task': state, ...labels },
      task: { state, ...task },
    },
    replies: 0,
    last: null,
  });
  const sourceTasks = [
    rawTask('42', 'blocked', 'Release decision', {
      blocked: { kind: 'needs_input', reason: JSON.stringify(questionPayload) },
    }),
    rawTask('43', 'blocked', 'Plain blocked card', {
      blocked: { kind: 'dependency', reason: 'Waiting for dependency' },
    }, { project: 'darkfactory' }),
    rawTask('44', 'hold', 'Held question', {
      blocked: { kind: 'needs_input', reason: JSON.stringify({ ...questionPayload, question_id: 'Q-hold' }) },
    }),
    rawTask('45', 'awaiting_answer', 'Awaiting answer', {
      question: { question_id: 'Q-await', prompt: 'Continue?', evidence: 'trace', decisions: ['approve', 'decline'] },
    }),
    rawTask('46', 'completed', 'Completed receipt', {
      result: JSON.stringify({ candidate_sha: 'a'.repeat(40) }),
    }),
  ];
  const fetchImpl = async url => {
    if (String(url).includes('/events')) return { ok: false, status: 503, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ tasks: sourceTasks, cursor: null }) };
  };
  const observer = createBoardObserver({ boardUrl: 'http://board', channels: ['darkfactory'], fetchImpl });
  await writeNeedsYouWeeklyReport(weeklyAuditPath, [
    { kind: 'taste_rule', status: 'pending_owner_approval', text: 'Check receipts' },
  ]);

  try {
    await withServer({
      projects: [{ repo_id: 'darkfactory', channel: 'darkfactory' }],
      boardTasksProvider: observer.fetchTasks,
      bbThreadsProvider: async () => [],
      telemetryProvider: async () => null,
      modelsProvider: null,
      finopsProvider: null,
      branchDriftProvider: async () => needsYouDrift(),
      netHealth: { snapshot: async () => ({
        probes: [{ name: 'auth', http: 401, status: 'ok', stale: false }],
      }) },
      weeklyAuditPath,
    }, async (server, base) => {
      const res = await httpGet(`${base}/api/snapshot`);
      assert.equal(res.status, 200);
      const snap = JSON.parse(res.body);
      const owner = snap.needsOwner.find(row => String(row.task_id) === '42');
      assert.ok(owner);
      assert.equal(owner.cli, 'question-gate answer Q-1');
      assert.equal(owner.action, undefined, 'legacy needsOwner rows are not rewritten into Needs You rows');

      assert.ok(Array.isArray(snap.needsYou), 'snapshot.needsYou must be an array');
      assert.equal(snap.needsYouCount, snap.needsYou.length);
      assert.equal(new Set(snap.needsYou.map(row => row.id)).size, snap.needsYou.length, 'Needs You ids must be unique');
      assert.deepEqual([...new Set(snap.needsYou.map(row => row.kind))].sort(), [
        'auth_health', 'blocked_task', 'evolution_digest', 'question', 'release_ready',
      ]);

      const byTask = taskId => snap.needsYou.find(row => row.taskId === taskId);
      const question = byTask('42');
      const plain = byTask('43');
      assert.ok(question, 'missing Board question row');
      assert.ok(plain, 'missing plain blocked row');
      const fieldSet = ['action', 'evidence', 'id', 'kind', 'options', 'project', 'prompt', 'severity', 'taskId', 'title'];
      for (const row of [question, plain]) assert.deepEqual(Object.keys(row).sort(), fieldSet);
      assert.equal(question.kind, 'question');
      assert.equal(question.severity, 'warning');
      assert.equal(question.project, 'darkfactory');
      assert.equal(question.title, 'Release decision');
      assert.equal(question.prompt, 'Approve release?');
      assert.equal(question.evidence, 'candidate evidence');
      assert.deepEqual(question.options, ['approve', 'decline']);
      assert.deepEqual(question.action, {
        type: 'answer',
        questionId: 'Q-1',
        cli: 'question-gate answer Q-1',
      });
      assert.equal(plain.kind, 'blocked_task');
      assert.equal(plain.project, 'darkfactory');
      assert.notEqual(plain.action?.type, 'answer');
      for (const [taskId, questionId] of [['44', 'Q-hold'], ['45', 'Q-await']]) {
        const row = byTask(taskId);
        assert.ok(row, `missing ${taskId} question row`);
        assert.equal(row.action?.type, 'answer');
        assert.equal(row.action?.questionId, questionId);
      }
      assert.equal(byTask('46'), undefined, 'completed receipt alone does not request a release');

      const nonTasks = snap.needsYou.filter(row => row.taskId == null);
      assert.deepEqual(nonTasks.map(row => row.kind).sort(), ['auth_health', 'evolution_digest', 'release_ready']);
      for (const row of nonTasks) assert.notEqual(row.action?.type, 'answer', 'non-task rows never use answer actions');
      assert.ok(nonTasks.find(row => row.kind === 'evolution_digest').evidence.includes('Check receipts'));
    });
  } finally {
    observer.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Needs You: polls drop stale release and digest rows; partial board auth failure is explicit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-needs-you-poll-'));
  const weeklyAuditPath = join(dir, 'weekly-report.json');
  const releaseTask = {
    task_id: '46',
    state: 'completed',
    channel: 'darkfactory',
    title: 'Release candidate',
    labels: { project: 'darkfactory' },
    receiptSha: 'a'.repeat(40),
  };
  let boardResult = { ok: true, status: 200, tasks: [releaseTask] };
  await writeNeedsYouWeeklyReport(weeklyAuditPath, [
    { kind: 'taste_rule', status: 'pending_owner_approval', text: 'Check receipts' },
  ]);
  try {
    await withServer({
      projects: [{ repo_id: 'darkfactory', channel: 'darkfactory' }],
      boardTasksProvider: async () => boardResult,
      bbThreadsProvider: async () => [],
      telemetryProvider: async () => null,
      modelsProvider: null,
      finopsProvider: null,
      branchDriftProvider: async () => needsYouDrift(),
      weeklyAuditPath,
    }, async (server, base) => {
      const snap = async () => JSON.parse((await httpGet(`${base}/api/snapshot`)).body);
      const hasRelease = value => value.needsYou?.some(row => row.kind === 'release_ready') === true;
      const hasDigest = value => value.needsYou?.some(row => row.kind === 'evolution_digest') === true;
      const first = await snap();
      assert.equal(hasRelease(first), true, 'healthy poll exposes release_ready drift');
      assert.equal(hasDigest(first), true, 'initial evolution digest');

      boardResult = { ok: true, status: 200, tasks: [{ ...releaseTask, state: 'claimed' }] };
      await writeNeedsYouWeeklyReport(weeklyAuditPath, []);
      const second = await snap();
      assert.equal(hasRelease(second), false, 'claimed task suppresses release_ready');
      assert.equal(hasDigest(second), false, 'empty weekly report removes digest');

      boardResult = {
        ok: false,
        status: 401,
        code: 'board_unauthorized',
        error: 'GET /tasks → 401',
        tasks: [releaseTask],
      };
      const failed = await snap();
      assert.equal(failed.boardStatus.ok, false);
      assert.ok(failed.needsYou?.some(row => row.kind === 'auth_health'), 'partial board auth failure is visible');
      assert.equal(hasRelease(failed), false, 'unhealthy poll suppresses release_ready');
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Needs You: idle healthy snapshot has an empty inbox', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-needs-you-clean-'));
  const weeklyAuditPath = join(dir, 'weekly-report.json');
  await writeNeedsYouWeeklyReport(weeklyAuditPath, []);
  try {
    await withServer({
      boardTasksProvider: async () => [],
      bbThreadsProvider: async () => [],
      telemetryProvider: async () => null,
      modelsProvider: null,
      finopsProvider: null,
      branchDriftProvider: async () => ({ driftDetected: false, unmergedBranches: [], dirtyWorktrees: [] }),
      netHealth: { snapshot: async () => ({
        probes: [{ name: 'auth', http: 200, status: 'ok', stale: false }],
      }) },
      weeklyAuditPath,
    }, async (server, base) => {
      const snap = JSON.parse((await httpGet(`${base}/api/snapshot`)).body);
      assert.equal(snap.boardStatus.ok, true);
      assert.deepEqual(snap.needsYou, []);
      assert.equal(snap.needsYouCount, 0);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// --- P0/P1 reliability/security regressions ---------------------------------

test('origin-guard: Sec-Fetch-Site cross-site/same-site GET rejected, CLI absent allowed', async () => {
  assert.equal(isAllowedFetchSite(undefined), true);
  assert.equal(isAllowedFetchSite('same-origin'), true);
  assert.equal(isAllowedFetchSite('none'), true);
  assert.equal(isAllowedFetchSite('cross-site'), false);
  assert.equal(isAllowedFetchSite('same-site'), false);

  await withServer({}, async (server, base) => {
    assert.equal((await httpGet(`${base}/api/health`)).status, 200);
    assert.equal((await httpRequest(`${base}/api/health`,
      { 'Sec-Fetch-Site': 'same-origin' })).status, 200);
    for (const value of ['cross-site', 'same-site']) {
      const res = await httpRequest(`${base}/api/health`, { 'Sec-Fetch-Site': value });
      assert.equal(res.status, 403, value);
      assert.equal(JSON.parse(res.body).error, 'forbidden_fetch_site');
    }
  });
});

test('aggregator events tail: rotated files newest-first, bounded tail chunks, older fallback', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-events-rotated-'));
  try {
    const event = seq => JSON.stringify({ kind: 'attempt.phase', seq, task_id: 'T',
      phase: 'working', ts: new Date(Date.UTC(2026, 0, 1) + seq * 1000).toISOString() });
    await writeFile(join(dir, 'events.1.ndjson'), `${event(1)}\n${event(2)}\n`);
    await writeFile(join(dir, 'events.ndjson'), `${event(3)}\n${event(4)}\n`);

    const newestOnly = createControlRoomAggregator({ port: 0, stateDirs: [dir], ringLimit: 2,
      modelsProvider: null, finopsProvider: null });
    await newestOnly.start();
    try {
      const snap = await newestOnly.snapshot();
      assert.deepEqual(snap.eventsTail.map(e => e.seq), [3, 4],
        'лимит уже набран в новейшем events.ndjson: старый rotated-файл не читается');
    } finally {
      await newestOnly.stop();
    }

    const withFallback = createControlRoomAggregator({ port: 0, stateDirs: [dir], ringLimit: 3,
      modelsProvider: null, finopsProvider: null });
    await withFallback.start();
    try {
      const snap = await withFallback.snapshot();
      assert.deepEqual(snap.eventsTail.map(e => e.seq), [2, 3, 4],
        'недостающий хвост добирается из следующего более старого rotation-поколения');
    } finally {
      await withFallback.stop();
    }

    // Хвост читается окнами, а не целиком: 1000 строк (>64 KiB) дают ровно
    // запрошенный лимит последних событий без загрузки журнала в память.
    const many = Array.from({ length: 1000 }, (_, i) => event(i + 1)).join('\n') + '\n';
    await writeFile(join(dir, 'events.ndjson'), many);
    const bounded = createControlRoomAggregator({ port: 0, stateDirs: [dir], ringLimit: 750,
      modelsProvider: null, finopsProvider: null });
    await bounded.start();
    try {
      assert.equal(bounded.ringSize, 750);
      const snap = await bounded.snapshot();
      assert.equal(snap.eventsTail.length, 50);
      assert.equal(snap.eventsTail[0].seq, 951);
      assert.equal(snap.eventsTail.at(-1).seq, 1000);
    } finally {
      await bounded.stop();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('aggregator SSE: client closed during initial snapshot is never registered', async () => {
  let releaseBoard;
  let started;
  const startedPromise = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { releaseBoard = resolve; });
  const server = createControlRoomAggregator({ port: 0,
    boardTasksProvider: async () => { started(); await gate; return []; },
    modelsProvider: null, finopsProvider: null, telemetryProvider: async () => null });
  await server.start();
  const req = get(`http://127.0.0.1:${server.port}/api/events`, res => res.resume());
  req.on('error', () => {});
  try {
    await startedPromise;
    req.destroy();
    releaseBoard([]);
    for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(server.clients, 0);
  } finally {
    req.destroy();
    await server.stop();
  }
});

function controlRoomTelemetryRecord(taskId, attemptId = `att-${taskId}`) {
  return {
    schema: 1, kind: 'attempt_summary', task_id: taskId, attempt_id: attemptId,
    outcome: 'done', open: false,
    started_at: '2026-01-01T00:00:00.000Z', ended_at: '2026-01-01T00:00:10.000Z',
    phases_ms: { total: 1000, worker: 1000, l2_critic: null, arbiter: null },
    rounds: { total: 1, rework: 0, pass: 1, arbitration: 0, open: 0, gates: {} },
    models: { worker: { provider: 'acp-devin', model: 'swe-2-high' } },
    labels: { domain: 'backend', size: 'S' },
  };
}

test('resource attribution: distinct attempts, canonical projects and rolling windows use measured values only', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-resource-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let now = Date.parse('2026-11-28T12:00:00Z');
  const day = 86400000;
  const row = (id, attempt, age, fields) => ({ ...controlRoomTelemetryRecord(id, attempt),
    ended_at: new Date(now - age).toISOString(), repo_id: 'aro-discovery', ...fields });
  const recent = row('41', 'b', day, { cost_usd: 1, tokens: {
    worker: { input: 80, output: 7, cached: 20, peakRamMiB: 250, ciMinutes: 2 },
    critic: { input: 20, output: 3, cached: 10, peakRamMiB: 100, ciMinutes: 0.5 } },
    costs: { worker: 0.6, critic: 0.4 } });
  const earlier = row('41', 'a', 4 * day, { repo_id: 'autoresearcher', outcome: 'hold',
    tokens: { worker: { input: 50, output: 10, cached: 0, peakRamMiB: 260 } }, costs: { worker: 0 } });
  const old = row('42', 'c', 8 * day, { tokens: { worker: { cacheHitPct: 70 } }, rounds: null });
  const empty = row('43', 'd', 0, { phases_ms: {}, started_at: null, repo_id: 'other', open: true });
  await writeFile(join(dir, 'telemetry.jsonl'), [earlier, recent, recent, old, empty].map(r => JSON.stringify(r)).join('\n'));
  const read = createTelemetryProvider({ telemetryDir: dir, now: () => now });
  const { taskUsage, projectUsage } = await read();
  assert.ok(taskUsage && projectUsage, 'provider exposes both attribution indexes');
  const task = taskUsage['41'];
  assert.deepEqual([task.repoId, task.attempts, task.tokens, task.cachedTokens, task.cacheHitPct,
    task.usd, task.elapsedMs, task.peakRamMiB], ['autoresearcher', 2, 170, 30, 20, 1, 2000, 260]);
  assert.deepEqual([task.roles.worker.tokens, task.roles.worker.usd, task.roles.critic.tokens,
    task.roles.arbiter.usd], [147, 0.6, 23, null]);
  assert.equal(taskUsage['42'].cacheHitPct, 70);
  const unknown = taskUsage['43'];
  for (const key of ['tokens', 'cachedTokens', 'cacheHitPct', 'usd', 'elapsedMs', 'peakRamMiB']) assert.equal(unknown[key], null, key);
  assert.equal(projectUsage['aro-discovery'], undefined);
  const p = projectUsage.autoresearcher;
  assert.deepEqual(p['24h'], { tasks: 1, firstPassRate: 1, tokens: 110, usd: 1, elapsedMs: 1000, ciMinutes: 2.5 });
  assert.deepEqual(p['7d'], { tasks: 1, firstPassRate: 0.5, tokens: 170, usd: 1, elapsedMs: 2000, ciMinutes: 2.5 });
  assert.deepEqual(p.all, { ...p['7d'], tasks: 2, elapsedMs: 3000 });
  assert.deepEqual(projectUsage.other.all, { tasks: 1, firstPassRate: null, tokens: null, usd: null, elapsedMs: null, ciMinutes: null });
  now += 1;
  assert.deepEqual((await read()).projectUsage.autoresearcher['24h'],
    { tasks: 0, firstPassRate: null, tokens: null, usd: null, elapsedMs: null, ciMinutes: null });
});

test('resource attribution uses all observed attempts, not just the public 128-row tail', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-resource-tail-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rows = Array.from({ length: 130 }, (_, i) => ({ ...controlRoomTelemetryRecord(String(i)),
    repo_id: 'repo', tokens: { worker: { input: 0, ciMinutes: 0 } }, cost_usd: 0 }));
  await writeFile(join(dir, 'telemetry.jsonl'), rows.map(r => JSON.stringify(r)).join('\n'));
  const result = await createTelemetryProvider({ telemetryDir: dir })();
  assert.equal(result.attempts.length, 128);
  assert.equal(result.projectUsage?.repo?.all.tasks, 130);
  assert.equal(result.taskUsage['0'].tokens, 0);
  assert.equal(result.taskUsage['0'].usd, 0);
  assert.equal(result.projectUsage.repo.all.ciMinutes, 0);
});

test('FinOps CI usage is nullable and does not charge Cloud Build minutes or Jules tasks as EUR', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-ci-usage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const budgetPath = join(dir, 'budget.yaml'), workerUsagePath = join(dir, 'usage.json');
  await writeFile(budgetPath, 'currency: EUR\n');
  const read = createFinopsProvider({ budgetPath, workerUsagePath, now: new Date('2026-11-28T12:00:00Z') });
  const absent = { cloudBuildMinutesToday: null, cloudBuildFreeCapMin: 120, julesTasksToday: null };
  assert.deepEqual((await read()).spendDynamics.ciUsage, absent);
  for (const [minutes, tasks] of [[0, 0], [120, 4], [24.5, 1]]) {
    await writeFile(workerUsagePath, JSON.stringify({ vertexAi: { costMonthEur: 3 },
      ciUsage: { cloudBuildMinutesToday: minutes, julesTasksToday: tasks } }));
    const result = await read();
    assert.deepEqual(result.spendDynamics.ciUsage, { ...absent, cloudBuildMinutesToday: minutes, julesTasksToday: tasks });
    assert.equal(result.totals.spentMonthCostEur, 3);
    assert.equal(result.totals.spentTodayCostEur, 0);
  }
  await writeFile(workerUsagePath, JSON.stringify({ updatedAt: '2026-11-27T12:00:00Z',
    cloudBuildMinutesToday: 10, julesTasksToday: 3 }));
  assert.deepEqual((await read()).spendDynamics.ciUsage, absent);
});

test('aggregator telemetry: aggregates worker and telemetry journals but ignores notes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-telemetry-names-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['worker-daemon', 'telemetry-worker-all', 'notes']) {
    await writeFile(join(dir, `${name}.jsonl`), `${JSON.stringify(controlRoomTelemetryRecord(name))}\n`);
  }
  const telemetry = await createTelemetryProvider({ telemetryDir: dir })();
  assert.equal(telemetry.runs, 2);
  assert.deepEqual(telemetry.attempts.map(a => a.taskId).sort(), ['telemetry-worker-all', 'worker-daemon']);
});

test('aggregator telemetry: newest files win maxFiles and unchanged parsed result is cached', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-telemetry-cache-'));
  try {
    const oldPath = join(dir, 'telemetry.1.jsonl');
    const newPath = join(dir, 'telemetry.jsonl');
    await writeFile(oldPath, `${JSON.stringify(controlRoomTelemetryRecord('OLD'))}\n`);
    await writeFile(newPath, `${JSON.stringify(controlRoomTelemetryRecord('NEW'))}\n`);
    const newest = await createTelemetryProvider({ telemetryDir: dir, maxFiles: 1 })();
    assert.equal(newest.runs, 1);
    assert.equal(newest.attempts[0].taskId, 'NEW');

    const provider = createTelemetryProvider({ telemetryDir: dir, maxFiles: 2 });
    const first = await provider();
    const second = await provider();
    assert.equal(second, first, 'path+mtime+size key reuses the parsed telemetry result');
    assert.equal(first.runs, 2);

    const updatedAt = new Date('2026-01-02T00:00:00.000Z');
    await writeFile(newPath, [
      JSON.stringify(controlRoomTelemetryRecord('NEW')),
      JSON.stringify(controlRoomTelemetryRecord('NEWER', 'att-newer')),
    ].join('\n') + '\n');
    await utimes(newPath, updatedAt, updatedAt);
    const third = await provider();
    assert.notEqual(third, first);
    assert.equal(third.runs, 3);
    assert.equal(third.attempts.at(-1).taskId, 'NEWER');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('aggregator snapshot: concurrent calls coalesce; optional TTL does not alter default semantics', async () => {
  let calls = 0;
  const boardTasksProvider = async () => {
    calls += 1;
    await new Promise(resolve => setTimeout(resolve, 15));
    return [];
  };
  const plain = createControlRoomAggregator({ port: 0, boardTasksProvider,
    modelsProvider: null, finopsProvider: null, telemetryProvider: async () => null });
  await Promise.all([plain.snapshot(), plain.snapshot(), plain.snapshot()]);
  assert.equal(calls, 1, 'parallel snapshots share one in-flight provider pass');
  await plain.snapshot();
  assert.equal(calls, 2, 'without opt-in TTL a later snapshot is recomputed deterministically');

  let nowMs = 1_000;
  let ttlCalls = 0;
  const cached = createControlRoomAggregator({ port: 0,
    boardTasksProvider: async () => { ttlCalls += 1; return []; },
    modelsProvider: null, finopsProvider: null, telemetryProvider: async () => null,
    now: () => nowMs, snapshotCacheTtlMs: 100 });
  await cached.snapshot();
  await cached.snapshot();
  assert.equal(ttlCalls, 1, 'short TTL reuses a fresh snapshot when explicitly enabled');
  nowMs += 101;
  await cached.snapshot();
  assert.equal(ttlCalls, 2, 'expired TTL snapshot is recomputed');
});

test('readRequestBody: overflow rejects immediately and destroys the request', async () => {
  const req = new EventEmitter();
  let destroyed = 0;
  req.destroy = () => { destroyed += 1; };
  const body = readRequestBody(req, 4);
  const rejection = assert.rejects(body, /body_too_large/);
  req.emit('data', Buffer.alloc(5));
  await rejection;
  assert.equal(destroyed, 1);
});

test('readRequestBody: ten-second read timeout rejects and destroys the request', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'], now: 0 });
  const req = new EventEmitter();
  let destroyed = 0;
  req.destroy = () => { destroyed += 1; };
  const body = readRequestBody(req, 16);
  const rejection = assert.rejects(body, /body_read_timeout/);
  t.mock.timers.tick(OWNER_WRITE_BODY_TIMEOUT_MS);
  await rejection;
  assert.equal(destroyed, 1);
});

test('owner write-api: concurrent duplicate idempotency keys await one in-flight action', async () => {
  const calls = [];
  const ownerActions = {
    answer: async (taskId, payload) => {
      calls.push([taskId, payload]);
      await new Promise(resolve => setTimeout(resolve, 25));
      return { recorded: true };
    },
    unblock: async () => ({}), cancel: async () => ({}),
  };
  await withServer({ ownerWriteToken: WRITE_TOKEN, ownerActions }, async (server, base) => {
    const payload = { taskId: 'T1', answer: 'да', idempotencyKey: 'parallel-click' };
    const responses = await Promise.all(Array.from({ length: 6 }, () =>
      jsonPost(base, '/api/owner/answer', payload)));
    assert.deepEqual(responses.map(res => res.status), Array(6).fill(200));
    assert.equal(calls.length, 1, ' simultaneous duplicates must not execute portMethod twice');
    const bodies = responses.map(res => JSON.parse(res.body));
    assert.equal(bodies.filter(body => body.deduplicated === false).length, 1);
    assert.equal(bodies.filter(body => body.deduplicated === true).length, 5);
  });
});

test('aggregator killSwitch: default path fails closed, false for run file, true for stop/missing', async () => {
  assert.equal(await readKillSwitchState(null), null);
  const unconfigured = createControlRoomAggregator({ port: 0,
    modelsProvider: null, finopsProvider: null, telemetryProvider: async () => null });
  assert.equal((await unconfigured.snapshot()).killSwitch, true);

  const dir = await mkdtemp(join(tmpdir(), 'cr-kill-switch-'));
  try {
    const path = join(dir, 'daemon.switch');
    await writeFile(path, 'run\n', { mode: 0o600 });
    assert.equal(await readKillSwitchState(path), false);
    const server = createControlRoomAggregator({ port: 0, killSwitchPath: path,
      modelsProvider: null, finopsProvider: null, telemetryProvider: async () => null });
    assert.equal((await server.snapshot()).killSwitch, false);
    await writeFile(path, 'stop\n', { mode: 0o600 });
    assert.equal(await readKillSwitchState(path), true);
    assert.equal((await server.snapshot()).killSwitch, true);
    await writeFile(path, 'run\n', { mode: 0o600 });
    await chmod(path, 0o644);
    assert.equal(await readKillSwitchState(path), true,
      'ослабленные права — тот же closed state, что у daemon createPilotSwitch');
    await rm(path, { force: true });
    assert.equal(await readKillSwitchState(path), true);
    assert.equal((await server.snapshot()).killSwitch, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('net-health: Linux MemAvailable is preferred for host RAM freeBytes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-meminfo-'));
  try {
    const meminfo = join(dir, 'meminfo');
    await writeFile(meminfo, 'MemTotal:       1024000 kB\nMemFree:          10000 kB\nMemAvailable:    512000 kB\n');
    const monitor = createNetHealthMonitor({ meminfoPath: meminfo, diskPath: dir });
    const snap = await monitor.snapshot();
    assert.equal(snap.host.mem.freeBytes, 512000 * 1024);
    assert.equal(snap.host.mem.availableBytes, 512000 * 1024);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('finops publicEntry: arbitrary secret YAML keys are not exposed in public entries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-finops-allowlist-'));
  try {
    const budget = join(dir, 'budget.yaml');
    await writeFile(budget, `version: 1
cloud_credits:
  - id: credit
    label: Safe credit
    total_eur: 100
    remaining_eur: 90
    api_key: secret-credit-key
    billing_account: secret-billing-account
compute_vms:
  - id: worker
    machine_type: spot
    hourly_cost_usd: 0.1
    metered: true
    api_key: secret-vm-key
compute_quotas:
  - id: quota
    total_units: 10
    used_units: 1
    billing_account: secret-quota-account
ai_subscriptions:
  - id: sub
    model: safe-model
    api_key: secret-sub-key
workspace_links: {}
`);
    const snap = await createFinopsProvider({ budgetPath: budget,
      now: new Date('2026-11-24T12:00:00Z') })();
    assert.equal(snap.ok, true);
    const serialized = JSON.stringify({
      cloudCredits: snap.cloudCredits,
      computeVms: snap.computeVms,
      computeQuotas: snap.computeQuotas,
      aiSubscriptions: snap.aiSubscriptions,
    });
    assert.equal(serialized.includes('secret-'), false);
    assert.equal(serialized.includes('api_key'), false);
    assert.equal(serialized.includes('billing_account'), false);
    assert.equal(snap.cloudCredits[0].label, 'Safe credit');
    assert.equal(snap.computeVms[0].machineType, 'spot');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('finops spendDynamics: empty daily history falls back to month spend and projection totals', async () => {
  const direct = buildSpendDynamics({ dailyHistory: [], todayEur: 0,
    spentMonthCostEur: 9, projectedMonthCostEur: 27,
    dayOfMonth: 3, daysInMonth: 30, monthlyTargetEur: 25 });
  assert.equal(direct.avgDailyEur, 3);
  assert.equal(direct.projectedMonthEur, 27);
  assert.equal(direct.overTarget, true);

  const dir = await mkdtemp(join(tmpdir(), 'cr-finops-spend-fallback-'));
  try {
    const budget = join(dir, 'budget.yaml');
    const usage = join(dir, 'usage.json');
    await writeFile(budget, `version: 1
monthly_budget_eur: 25
compute_vms:
  - id: cloud-bb-worker
    machine_type: spot
    hourly_cost_usd: 0.1
    metered: true
workspace_links: {}
`);
    // 30h × $0.1 × 0.92 = €2.76 spent; projected month cost is non-zero even
    // though no daily history array exists in the usage journal.
    await writeFile(usage, JSON.stringify({ runningMinutesMonth: 1800, runningMinutesToday: 0 }));
    const snap = await createFinopsProvider({ budgetPath: budget, workerUsagePath: usage,
      now: new Date('2026-11-24T12:00:00Z') })();
    assert.equal(snap.ok, true);
    assert.equal(snap.totals.spentMonthCostEur, 2.76);
    assert.equal(snap.spendDynamics.projectedMonthEur, snap.totals.projectedMonthCostEur);
    assert.equal(snap.spendDynamics.projectedMonthEur > 0, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('app.js renderBoard: active owner input value, focus and selection survive snapshot rerender', async () => {
  const source = await readFile(join(MODULE_DIR, 'web', 'app.js'), 'utf8');
  const { hooks, ids, sandbox } = loadWebApp(source, ['renderBoard']);
  const snap = { running: [], queued: [], recentlyCompleted: [],
    needsOwner: [{ task_id: 'T-focus', state: 'blocked', title: 'Need owner' }],
    ownerWriteEnabled: true };
  hooks.renderBoard(snap);
  const firstPanel = findByClass(ids.get('needs-owner'), 'owner-actions');
  const firstInput = collectByTag(firstPanel, 'input').find(input => input.type === 'text');
  firstInput.value = 'черновик ответа';
  firstInput.setSelectionRange(2, 8);
  firstInput.focus();
  assert.equal(sandbox.document.activeElement, firstInput);

  hooks.renderBoard(snap);
  const secondPanel = findByClass(ids.get('needs-owner'), 'owner-actions');
  const secondInput = collectByTag(secondPanel, 'input').find(input => input.type === 'text');
  assert.notEqual(secondInput, firstInput, 'poll rebuilds the card DOM');
  assert.equal(secondInput.value, 'черновик ответа');
  assert.equal(sandbox.document.activeElement, secondInput);
  assert.equal(secondInput.selectionStart, 2);
  assert.equal(secondInput.selectionEnd, 8);
});

test('web index: model CLI hint uses df-models set <id> <status>', async () => {
  const html = await readFile(join(MODULE_DIR, 'web', 'index.html'), 'utf8');
  assert.equal(html.includes('df-models set &lt;id&gt; &lt;status&gt;'), true);
  assert.equal(html.includes('df-models set &lt;role&gt; &lt;model&gt;'), false);
});

test('finops publicEntry: scalar fields reject nested objects and arrays wholesale, primitives survive sanitized', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-finops-tighten-'));
  try {
    const budget = join(dir, 'budget.yaml');
    await writeFile(budget, `version: 1
cloud_credits:
  - id: credit-object-label
    provider: gcp
    label:
      nested: object-secret-payload
    total_eur: 10
  - id: credit-array-label
    provider: gcp
    label:
      - clean-string
      - 7
      - true
      - evil: nested-object-secret
      - - nested-array-secret
      - "ctrl\\x1b[2Jtext"
    total_eur: 10
  - id: credit-array-status
    provider: gcp
    status:
      - payload: status-object-secret
    total_eur: 10
  - id: credit-scalar-control
    provider: gcp
    label: "plain\\x1b[2Jlabel"
    status: active
    total_eur: 10
compute_vms: []
compute_quotas: []
ai_subscriptions: []
workspace_links: {}
`);
    const snap = await createFinopsProvider({ budgetPath: budget,
      now: new Date('2026-11-24T12:00:00Z') })();
    assert.equal(snap.ok, true);

    // A plain object in a scalar field like label is rejected wholesale:
    // the key never reaches the public entry.
    const objectLabel = snap.cloudCredits.find(c => c.id === 'credit-object-label');
    assert.equal('label' in objectLabel, false);

    // An array in a scalar field is rejected wholesale exactly like an
    // object — even when every item is a harmless primitive. Scalar keys
    // accept only primitive string/number/boolean values, never arrays;
    // no array-typed key exists in the public contract.
    const arrayLabel = snap.cloudCredits.find(c => c.id === 'credit-array-label');
    assert.equal('label' in arrayLabel, false);
    const arrayStatus = snap.cloudCredits.find(c => c.id === 'credit-array-status');
    assert.equal('status' in arrayStatus, false);

    // Scalar primitives still pass through: strings terminal-sanitized,
    // numbers verbatim.
    const scalarControl = snap.cloudCredits.find(c => c.id === 'credit-scalar-control');
    assert.equal(scalarControl.label, 'plainlabel');
    assert.equal(scalarControl.status, 'active');
    assert.equal(scalarControl.totalEur, 10);

    // No nested secret payload or control byte survives anywhere in the
    // serialized snapshot.
    const serialized = JSON.stringify({
      cloudCredits: snap.cloudCredits,
      computeVms: snap.computeVms,
      computeQuotas: snap.computeQuotas,
      aiSubscriptions: snap.aiSubscriptions,
    });
    assert.equal(serialized.includes('secret'), false);
    assert.equal(serialized.includes('\\u001b'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Needs You: observer keeps malformed question ids review-only and ignores unrelated reason options', () => {
  const malformedReason = JSON.stringify({
    question_id: 'bad\nid', prompt: 'Approve?', decisions: ['approve', 'decline'],
  });
  const unrelatedReason = JSON.stringify({ id: 'dep', message: 'retry later', options: ['approve'] });
  const columns = board.buildBoardColumns([
    { task_id: '61', state: 'blocked', channel: 'ideas', title: 'Malformed question',
      blocked: { kind: 'needs_input', reason: malformedReason } },
    { task_id: '62', state: 'blocked', channel: 'darkfactory', title: 'Dependency blocked',
      blocked: { kind: 'dependency', reason: unrelatedReason } },
  ], new Map(), { projects: [] });
  const malformed = columns.needsYou.find(row => row.taskId === '61');
  const unrelated = columns.needsYou.find(row => row.taskId === '62');
  assert.equal(malformed.kind, 'question');
  assert.equal(malformed.project, 'unassigned');
  assert.deepEqual(malformed.options, ['approve', 'decline'], 'question options remain visible');
  assert.deepEqual(malformed.action, { type: 'review' });
  assert.equal(unrelated.kind, 'blocked_task');
  assert.deepEqual(unrelated.options, []);
  assert.deepEqual(unrelated.action, { type: 'review' });
});

test('Needs You: release evidence counts all branches and unavailable diffs suppress the row', async () => {
  const branches = Array.from({ length: 9 }, (_, index) => ({ branch: `feat/${index}`, files: [] }));
  const drift = { driftDetected: true, unmergedBranches: branches, dirtyWorktrees: [] };
  await withServer({
    boardTasksProvider: async () => [],
    bbThreadsProvider: async () => [],
    telemetryProvider: async () => null,
    modelsProvider: null,
    finopsProvider: null,
    branchDriftProvider: async () => drift,
  }, async (server, base) => {
    const snap = async () => JSON.parse((await httpGet(`${base}/api/snapshot`)).body);
    const first = await snap();
    const release = first.needsYou.find(row => row.kind === 'release_ready');
    assert.ok(release);
    assert.match(release.evidence, /9 unmerged branches/);
    assert.match(release.evidence, /…/);

    branches[8].files = ['<diff_unavailable>'];
    const second = await snap();
    assert.equal(second.needsYou.some(row => row.kind === 'release_ready'), false,
      'an unavailable diff anywhere in the full branch list suppresses release_ready');
  });
});

test('V16-TEL-02: parseHilbertUsageLines and createHilbertTelemetryProvider parse 24h/7d windows, apply pricing and reject symlinks', async t => {
  assert.equal(typeof fleet.parseHilbertUsageLines, 'function');
  assert.equal(typeof fleet.createHilbertTelemetryProvider, 'function');
  assert.equal(aggregator.parseHilbertUsageLines, fleet.parseHilbertUsageLines);
  assert.equal(aggregator.createHilbertTelemetryProvider, fleet.createHilbertTelemetryProvider);

  const nowMs = Date.parse('2026-12-05T12:00:00Z');
  const day = 86_400_000;
  const lines = [
    JSON.stringify({
      ts: new Date(nowMs - 2 * 3600_000).toISOString(),
      source: 'telegram',
      provider: 'google',
      model: 'gemini-2.5-flash',
      in: 1_000_000,
      out: 100_000,
      cacheRead: 500_000,
      total: 1_100_000,
      request: { toolCount: 3 },
    }),
    JSON.stringify({
      ts: new Date(nowMs - day).toISOString(), // exact 24h boundary (included in 24h)
      source: 'telegram',
      provider: 'agy',
      model: 'gemini-4-neon',
      in: 500_000,
      out: 50_000,
      cacheRead: 250_000,
      total: 550_000,
      request: { toolCount: 2 },
    }),
    JSON.stringify({
      ts: new Date(nowMs - 3 * day).toISOString(), // 7d only (not 24h)
      source: 'telegram',
      provider: 'deepseek',
      model: 'deepseek-v4.1-flash',
      in: 1_000_000,
      out: 500_000,
      cacheRead: 0,
      total: 1_500_000,
      request: { toolCount: 1 },
    }),
    JSON.stringify({
      ts: new Date(nowMs - 10 * day).toISOString(), // older than 7d (outside 24h & 7d)
      source: 'telegram',
      provider: 'google',
      model: 'gemini-2.5-pro',
      in: 100_000,
      out: 10_000,
      cacheRead: 0,
      total: 110_000,
      request: { toolCount: 4 },
    }),
    JSON.stringify({
      ts: new Date(nowMs + 60_000).toISOString(), // future timestamp excluded
      source: 'telegram',
      provider: 'google',
      model: 'gemini-2.5-flash',
      in: 999_999,
      out: 999_999,
      cacheRead: 0,
      total: 1_999_998,
      request: { toolCount: 99 },
    }),
    '{corrupt line',
  ];

  const parsed = fleet.parseHilbertUsageLines(lines, nowMs);
  assert.equal(parsed.corrupt, 1);
  assert.equal(parsed['24h'].turns, 2);
  assert.equal(parsed['24h'].tokens, 1_650_000);
  assert.equal(parsed['24h'].tool_calls, 5);
  assert.equal(parsed['24h'].cache_hit_pct, 50);
  // gemini-2.5-flash metered: (0.5*0.3 + 0.5*0.03 + 0.1*2.5) = 0.15 + 0.015 + 0.25 = 0.415 USD (pocket 0.415)
  // agy/gemini-4-neon subscription: (0.25*2 + 0.25*0.2 + 0.05*12) = 0.5 + 0.05 + 0.6 = 1.15 USD (pocket 0)
  assert.equal(parsed['24h'].api_equivalent_usd, 1.565);
  assert.equal(parsed['24h'].pocket_usd, 0.415);

  assert.equal(parsed['7d'].turns, 3);
  assert.equal(parsed['7d'].tokens, 3_150_000);
  assert.equal(parsed['7d'].tool_calls, 6);
  // deepseek-v4.1-flash metered: (1*0.28 + 0.5*0.42) = 0.28 + 0.21 = 0.49 USD
  assert.equal(parsed['7d'].api_equivalent_usd, 2.055);
  assert.equal(parsed['7d'].pocket_usd, 0.905);

  // Unknown model never fabricates $0 cost; empty/null input and Anthropic exclusive cacheRead work safely.
  const unknown = fleet.parseHilbertUsageLines([
    JSON.stringify({ ts: new Date(nowMs - 1000).toISOString(), provider: 'custom', model: 'unknown-xyz', in: 1000, out: 100 }),
  ], nowMs);
  assert.equal(unknown['24h'].turns, 1);
  assert.equal(unknown['24h'].api_equivalent_usd, null);
  assert.equal(unknown['24h'].pocket_usd, null);

  const emptyParsed = fleet.parseHilbertUsageLines(null, nowMs);
  assert.equal(emptyParsed.turns, 0);
  assert.equal(emptyParsed['24h'].turns, 0);
  assert.equal(emptyParsed['24h'].cache_hit_pct, null);

  const exclusiveCache = fleet.parseHilbertUsageLines([
    JSON.stringify({
      ts: new Date(nowMs - 1000).toISOString(),
      provider: 'anthropic',
      model: 'claude-sonnet',
      in: 200_000,
      out: 100_000,
      cacheRead: 800_000,
      total: 1_100_000,
    }),
  ], nowMs);
  assert.equal(exclusiveCache['24h'].cache_hit_pct, 80);
  // 0.2*3 + 0.8*0.3 + 0.1*15 = 0.6 + 0.24 + 1.5 = 2.34 USD
  assert.equal(exclusiveCache['24h'].api_equivalent_usd, 2.34);
  assert.equal(exclusiveCache['24h'].pocket_usd, 2.34);
  // Unmeasured toolCount must remain null, distinct from an explicit 0.
  assert.equal(exclusiveCache['24h'].tool_calls, null);
  const explicitZeroTools = fleet.parseHilbertUsageLines([
    JSON.stringify({
      ts: new Date(nowMs - 1000).toISOString(),
      provider: 'google',
      model: 'gemini-2.5-flash',
      in: 1000,
      out: 100,
      request: { toolCount: 0 },
    }),
  ], nowMs);
  assert.equal(explicitZeroTools['24h'].turns, 1);
  assert.equal(explicitZeroTools['24h'].tool_calls, 0);

  // Provider: absent, symlink, bounded tail read, and repeated invocation.
  const dir = await mkdtemp(join(tmpdir(), 'cr-hilbert-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const usageFile = join(dir, 'usage.jsonl');
  assert.equal(await fleet.createHilbertTelemetryProvider({ hilbertUsagePath: usageFile, now: () => nowMs })(), null);

  await writeFile(usageFile, `${'x'.repeat(2048)}\n${lines[0]}\n`);
  const bounded = await fleet.createHilbertTelemetryProvider({ hilbertUsagePath: usageFile, maxBytes: 512, now: () => nowMs })();
  assert.equal(bounded['24h'].turns, 1);
  assert.equal(bounded['24h'].pocket_usd, 0.415);

  const linkFile = join(dir, 'usage-link.jsonl');
  await symlink(usageFile, linkFile);
  assert.equal(await fleet.createHilbertTelemetryProvider({ hilbertUsagePath: linkFile, now: () => nowMs })(), null);
});

test('V16-TEL-02: buildUnifiedScorecard combines Factory 24h/7d and Hilbert 24h/7d and handles null sources', () => {
  assert.equal(typeof fleet.buildUnifiedScorecard, 'function');
  assert.equal(aggregator.buildUnifiedScorecard, fleet.buildUnifiedScorecard);

  const nowMs = Date.parse('2026-12-05T12:00:00Z');
  const day = 86_400_000;
  const empty = fleet.buildUnifiedScorecard({ telemetry: null, hilbertTelemetry: null, now: nowMs });
  assert.equal(empty.factory, null);
  assert.equal(empty.hilbert, null);

  const telemetry = {
    attempts: [
      {
        taskId: '101', attemptId: 'a1', epoch: 1, outcome: 'done', open: false,
        endedAt: new Date(nowMs - 3600_000).toISOString(),
        elapsedMs: 60_000,
        rounds: { total: 1, rework: 0, pass: 1 },
        tokens: { worker: { input: 1000, output: 200, cached: 500 } },
        cost: { api_equivalent_usd: 0.5, pocket_usd: 0, billing_mode: 'subscription' },
      },
      {
        taskId: '102', attemptId: 'a2', epoch: 1, outcome: 'done', open: false,
        endedAt: new Date(nowMs - 2 * 3600_000).toISOString(),
        elapsedMs: 120_000,
        rounds: { total: 3, rework: 2, pass: 1 },
        tokens: { worker: { input: 1000, output: 300, cached: 300 } },
        cost: { api_equivalent_usd: 0.4, pocket_usd: 0.4, billing_mode: 'metered_api' },
      },
      {
        taskId: '103', attemptId: 'a3', epoch: 1, outcome: 'hold', open: false,
        endedAt: new Date(nowMs - 3 * day).toISOString(),
        elapsedMs: 180_000,
        rounds: { total: 2, rework: 1, pass: 0 },
        tokens: { worker: { input: 2000, output: 500, cached: 1000 } },
        cost: { api_equivalent_usd: 0.6, pocket_usd: 0.2, billing_mode: 'mixed' },
      },
    ],
  };
  const hilbertTelemetry = fleet.parseHilbertUsageLines([
    JSON.stringify({
      ts: new Date(nowMs - 1800_000).toISOString(),
      provider: 'google', model: 'gemini-2.5-flash',
      in: 1_000_000, out: 100_000, cacheRead: 500_000, total: 1_100_000,
      request: { toolCount: 2 },
    }),
  ], nowMs);

  const first = fleet.buildUnifiedScorecard({ telemetry, hilbertTelemetry, now: nowMs });
  const second = fleet.buildUnifiedScorecard({ telemetry, hilbertTelemetry, now: nowMs });
  assert.deepEqual(second, first);

  assert.equal(first.factory['24h'].merged, 2);
  assert.equal(first.factory['24h'].first_pass_pct, 50);
  assert.equal(first.factory['24h'].avg_rounds, 2);
  assert.equal(first.factory['24h'].median_duration_ms, 90_000);
  assert.equal(first.factory['24h'].tokens, 2500);
  assert.equal(first.factory['24h'].cache_hit_pct, 40);
  assert.equal(first.factory['24h'].api_equivalent_usd, 0.9);
  assert.equal(first.factory['24h'].pocket_usd, 0.4);

  assert.equal(first.factory['7d'].merged, 2);
  assert.equal(first.factory['7d'].first_pass_pct, 33.33);
  assert.equal(first.factory['7d'].avg_rounds, 2);
  assert.equal(first.factory['7d'].median_duration_ms, 120_000);
  assert.equal(first.factory['7d'].tokens, 5000);
  assert.equal(first.factory['7d'].cache_hit_pct, 45);
  assert.equal(first.factory['7d'].api_equivalent_usd, 1.5);
  assert.equal(first.factory['7d'].pocket_usd, 0.6);

  assert.equal(first.hilbert['24h'].turns, 1);
  assert.equal(first.hilbert['24h'].tool_calls, 2);
  assert.equal(first.hilbert['24h'].pocket_usd, 0.415);
  assert.equal(first.hilbert['7d'].turns, 1);

  // Camel-case attempts without precomputed cost still derive dual cost via telemetry.mjs pricing.
  const derived = fleet.buildUnifiedScorecard({
    telemetry: {
      attempts: [{
        taskId: '201', attemptId: 'b1', epoch: 1, outcome: 'done', open: false,
        endedAt: new Date(nowMs - 1000).toISOString(),
        elapsedMs: 10_000,
        rounds: { total: 1, rework: 0 },
        models: { worker: { provider: 'deepseek', model: 'deepseek-v4.1-flash' } },
        tokens: { worker: { input: 1_000_000, output: 0, cached: 0 } },
      }],
    },
    hilbertTelemetry: null,
    now: nowMs,
  });
  assert.equal(derived.factory['24h'].api_equivalent_usd, 0.28);
  assert.equal(derived.factory['24h'].pocket_usd, 0.28);

  // Cross-repo task IDs (even with matching attemptId/epoch) stay distinct for merges, tokens and costs.
  const crossRepo = fleet.buildUnifiedScorecard({
    telemetry: {
      attempts: [
        {
          taskId: '101', attemptId: 'same-att', epoch: 1, repoId: 'alpha', outcome: 'done', open: false,
          endedAt: new Date(nowMs - 1000).toISOString(),
          rounds: { total: 1, rework: 0 },
          tokens: { worker: { input: 1000, output: 100, cached: 0 } },
          cost: { api_equivalent_usd: 0.3, pocket_usd: 0.3, billing_mode: 'metered_api' },
        },
        {
          taskId: '101', attemptId: 'same-att', epoch: 1, repoId: 'beta', outcome: 'done', open: false,
          endedAt: new Date(nowMs - 1000).toISOString(),
          rounds: { total: 1, rework: 0 },
          tokens: { worker: { input: 2000, output: 200, cached: 0 } },
          cost: { api_equivalent_usd: 0.7, pocket_usd: 0.7, billing_mode: 'metered_api' },
        },
      ],
    },
    hilbertTelemetry: null,
    now: nowMs,
  });
  assert.equal(crossRepo.factory['24h'].merged, 2);
  assert.equal(crossRepo.factory['24h'].tokens, 3300);
  assert.equal(crossRepo.factory['24h'].api_equivalent_usd, 1);
  assert.equal(crossRepo.factory['24h'].pocket_usd, 1);

  // When an attempt's latest closed row omits repoId, deduplication preserves the uniquely identified repo.
  const inheritedRepo = fleet.buildUnifiedScorecard({
    telemetry: {
      attempts: [
        {
          taskId: '101', attemptId: 'att-A', epoch: 1, repoId: 'alpha', outcome: 'working', open: true,
          startedAt: new Date(nowMs - 4000).toISOString(),
        },
        {
          taskId: '101', attemptId: 'att-A', epoch: 1, outcome: 'done', open: false,
          endedAt: new Date(nowMs - 2000).toISOString(),
          rounds: { total: 1, rework: 0 },
        },
        {
          taskId: '101', attemptId: 'att-B', epoch: 1, repoId: 'beta', outcome: 'working', open: true,
          startedAt: new Date(nowMs - 3000).toISOString(),
        },
        {
          taskId: '101', attemptId: 'att-B', epoch: 1, outcome: 'done', open: false,
          endedAt: new Date(nowMs - 1000).toISOString(),
          rounds: { total: 1, rework: 0 },
        },
      ],
    },
    hilbertTelemetry: null,
    now: nowMs,
  });
  assert.equal(inheritedRepo.factory['24h'].merged, 2);
  assert.equal(inheritedRepo.factory['24h'].first_pass_pct, 100);

  // Closed 'done' attempt without measured rework counter counts as merged but leaves first_pass_pct null.
  const unmeasuredRework = fleet.buildUnifiedScorecard({
    telemetry: {
      attempts: [{
        taskId: '301', attemptId: 'u1', epoch: 1, repoId: 'alpha', outcome: 'done', open: false,
        endedAt: new Date(nowMs - 1000).toISOString(),
        rounds: { total: 1 },
      }],
    },
    hilbertTelemetry: fleet.parseHilbertUsageLines([
      JSON.stringify({
        ts: new Date(nowMs - 1000).toISOString(),
        provider: 'google',
        model: 'gemini-2.5-flash',
        in: 500,
        out: 100,
      }),
    ], nowMs),
    now: nowMs,
  });
  assert.equal(unmeasuredRework.factory['24h'].merged, 1);
  assert.equal(unmeasuredRework.factory['24h'].first_pass_pct, null);
  assert.equal(unmeasuredRework.hilbert['24h'].tool_calls, null);
});

test('V16-TEL-02: CLI parses --hilbert-usage and --bigquery-billing and /api/snapshot exposes hilbert_telemetry, scorecard and feeds API spend to FinOps', async t => {
  const defaultArgs = aggregator.parseControlRoomArgs([], {});
  assert.equal(defaultArgs.hilbertUsagePath, '/var/lib/hilbert/data/usage.jsonl');
  assert.equal(defaultArgs.bigqueryBillingPath, undefined);
  const envArgs = aggregator.parseControlRoomArgs([], {
    DF_HILBERT_USAGE_PATH: '/env/hilbert.jsonl',
    DF_BIGQUERY_BILLING_PATH: '/env/bq.json',
  });
  assert.equal(envArgs.hilbertUsagePath, '/env/hilbert.jsonl');
  assert.equal(envArgs.bigqueryBillingPath, '/env/bq.json');
  const cliArgs = aggregator.parseControlRoomArgs(
    ['--hilbert-usage', '/cli/hilbert.jsonl', '--bigquery-billing', '/cli/bq.json'],
    { DF_HILBERT_USAGE_PATH: '/env/hilbert.jsonl', DF_BIGQUERY_BILLING_PATH: '/env/bq.json' },
  );
  assert.equal(cliArgs.hilbertUsagePath, '/cli/hilbert.jsonl');
  assert.equal(cliArgs.bigqueryBillingPath, '/cli/bq.json');

  const dir = await mkdtemp(join(tmpdir(), 'cr-v16-tel-02-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const nowMs = Date.parse('2026-12-05T12:00:00Z');
  const telemetryDir = join(dir, 'telemetry');
  await mkdir(telemetryDir, { recursive: true });
  await writeFile(join(telemetryDir, 'telemetry.jsonl'), JSON.stringify({
    kind: 'attempt_summary',
    schema: 1,
    task_id: '501',
    attempt_id: 'att-501',
    epoch: 1,
    outcome: 'done',
    open: false,
    started_at: '2026-12-05T10:00:00Z',
    ended_at: '2026-12-05T10:02:00Z',
    phases_ms: { total: 120_000, worker: 90_000 },
    rounds: { total: 1, rework: 0, pass: 1 },
    models: { worker: { provider: 'deepseek', model: 'deepseek-v4.1-flash' } },
    tokens: { worker: { input: 1_000_000, output: 500_000, cached: 0 } },
    cost: { api_equivalent_usd: 0.49, pocket_usd: 0.49, billing_mode: 'metered_api' },
  }) + '\n');

  const hilbertUsagePath = join(dir, 'hilbert-usage.jsonl');
  await writeFile(hilbertUsagePath, JSON.stringify({
    ts: '2026-12-05T11:00:00Z',
    source: 'telegram',
    provider: 'google',
    model: 'gemini-2.5-flash',
    in: 1_000_000,
    out: 100_000,
    cacheRead: 500_000,
    total: 1_100_000,
    request: { toolCount: 2 },
  }) + '\n');

  const budgetPath = join(dir, 'budget.yaml');
  await writeFile(budgetPath, `version: 1
currency: EUR
usd_to_eur: 1.0
verified_at: "2026-12-01"
cloud_credits:
  - id: gcp_welcome
    total_eur: 200
    remaining_eur: 190
compute_vms:
  - id: cloud-bb-worker
    hourly_cost_eur: 1
    metered: true
`);
  const usagePath = join(dir, 'cloud-worker-usage.json');
  await writeFile(usagePath, JSON.stringify({ runningMinutesMonth: 60, updatedAt: '2026-12-05T10:00:00Z' }));
  const bqPath = join(dir, 'bq.json');
  await writeFile(bqPath, JSON.stringify({
    verified_at: '2026-12-05T11:30:00Z',
    month_spend_eur: 5.5,
    credits: [{ id: 'gcp_welcome', remaining_eur: 184.5 }],
  }));

  await withServer({
    now: () => nowMs,
    telemetryDir,
    hilbertUsagePath,
    finopsProvider: createFinopsProvider({
      budgetPath,
      workerUsagePath: usagePath,
      bigqueryBillingPath: bqPath,
      now: () => nowMs,
    }),
    modelsProvider: null,
  }, async (_server, base) => {
    const snap = JSON.parse((await httpGet(`${base}/api/snapshot`)).body);
    assert.ok(snap.hilbert_telemetry, 'snapshot exposes hilbert_telemetry');
    assert.equal(snap.hilbert_telemetry['24h'].turns, 1);
    assert.equal(snap.hilbert_telemetry['24h'].pocket_usd, 0.415);
    assert.ok(snap.scorecard, 'snapshot exposes scorecard');
    assert.equal(snap.scorecard.factory['24h'].merged, 1);
    assert.equal(snap.scorecard.factory['24h'].pocket_usd, 0.49);
    assert.equal(snap.scorecard.hilbert['24h'].turns, 1);
    assert.equal(snap.finops.ok, true);
    assert.equal(snap.finops.provenance.billing.source, 'bigquery_live');
    assert.equal(snap.finops.totals.spentMonthCostEur, 5.5);
    // 0.49 (factory metered) + 0.415 (hilbert metered) = 0.905 USD
    assert.equal(snap.finops.totals.api_spend_usd, 0.905);
    assert.equal(snap.finops.totals.api_spend_eur, 0.905);
  });
});

test('readSkillCatalogStatus parses healthy and degraded agent-catalog status JSON fail-closed', async () => {
  const { readSkillCatalogStatus } = await import('./aggregator.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'cr-catalog-'));
  try {
    const missing = await readSkillCatalogStatus(join(dir, 'missing.json'));
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 'unavailable');
    const p = join(dir, 'status.json');
    await writeFile(p, JSON.stringify({
      ok: true, host: 'cloud-worker', updatedAt: '2026-12-08T07:20:00Z',
      shortHead: '4567b3f', activeCount: 2, activeLimit: 12, libraryCount: 8,
      clusters: { design: 7, research: 1 }, syncOk: true, lintOk: true,
      lastCommits: [{ sha: '4567b3f', date: '2026-12-07', subject: 'init' }],
    }));
    const okRes = await readSkillCatalogStatus(p);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.activeCount, 2);
    assert.equal(okRes.libraryCount, 8);
    assert.deepEqual(okRes.clusters, { design: 7, research: 1 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
// --- V21-03: Disjoint-aware multi-writer repo slot visibility ----------------

test('V21-03: classifyRepoSlots handles empty, single-writer, and terminal trees cleanly', () => {
  assert.equal(typeof aggregator.classifyRepoSlots, 'function');
  const empty = aggregator.classifyRepoSlots([]);
  assert.deepEqual(empty, {
    defaultMaxPerRepo: 1,
    activeByRepo: {},
    disjointParallelSlots: [],
    multiWriterWarnings: [],
  });
  assert.deepEqual(aggregator.classifyRepoSlots(null), empty);

  const singleAndTerminal = aggregator.classifyRepoSlots([
    { taskId: '10', repoId: 'repo-alpha', status: 'running' },
    { taskId: '11', repoId: 'repo-alpha', status: 'done' },
    { taskId: '12', repoId: 'repo-alpha', status: 'hold' },
  ]);
  assert.deepEqual(singleAndTerminal.activeByRepo, { 'repo-alpha': 1 });
  assert.deepEqual(singleAndTerminal.disjointParallelSlots, []);
  assert.deepEqual(singleAndTerminal.multiWriterWarnings, []);
});

test('V21-03: snapshot classifies proven pairwise-disjoint distinct-worktree writers into disjointParallelSlots with zero false warnings', async () => {
  const tasks = [
    {
      task_id: '101',
      state: 'claimed',
      title: 'Worker A',
      labels: { repo_id: 'repo-alpha', allowed_paths: 'src/a.mjs,docs/a.md', worktree: '/srv/repo-alpha-t101' },
    },
    {
      task_id: '102',
      state: 'claimed',
      title: 'Worker B',
      labels: { repo_id: 'repo-alpha', allowed_paths: 'src/b/', worktree: '/srv/repo-alpha-t102' },
    },
    {
      task_id: '103',
      state: 'claimed',
      title: 'Worker C',
      labels: { repo_id: 'repo-alpha', allowed_paths: 'tests/c.test.mjs', worktree: '/srv/repo-alpha-t103' },
    },
    {
      task_id: '201',
      state: 'claimed',
      title: 'Single Writer Beta',
      labels: { repo_id: 'repo-beta' },
    },
  ];
  await withServer({
    boardTasksProvider: async () => tasks,
    telemetryProvider: async () => null,
    modelsProvider: null,
    finopsProvider: null,
  }, async (_server, base) => {
    const snap = JSON.parse((await httpGet(`${base}/api/snapshot`)).body);
    assert.equal(snap.repoSlots.defaultMaxPerRepo, 1);
    assert.deepEqual(snap.repoSlots.activeByRepo, { 'repo-alpha': 3, 'repo-beta': 1 });
    assert.deepEqual(snap.repoSlots.multiWriterWarnings, []);
    assert.equal(snap.repoSlots.disjointParallelSlots.length, 1);
    const entry = snap.repoSlots.disjointParallelSlots[0];
    assert.equal(entry.repoId, 'repo-alpha');
    assert.equal(entry.count, 3);
    assert.deepEqual(entry.taskIds, ['101', '102', '103']);
    assert.deepEqual(entry.slots, [
      { taskId: '101', worktree: '/srv/repo-alpha-t101', allowedPaths: ['src/a.mjs', 'docs/a.md'] },
      { taskId: '102', worktree: '/srv/repo-alpha-t102', allowedPaths: ['src/b/'] },
      { taskId: '103', worktree: '/srv/repo-alpha-t103', allowedPaths: ['tests/c.test.mjs'] },
    ]);
  });
});

test('V21-03: snapshot reads ephemeral worktrees from live events when Board task has allowed_paths', async () => {
  const tasks = [
    { task_id: '301', state: 'claimed', title: 'Disjoint 1', labels: { repo_id: 'repo-ev', allowed_paths: 'ops/a.mjs' } },
    { task_id: '302', state: 'claimed', title: 'Disjoint 2', labels: { repo_id: 'repo-ev', allowed_paths: 'ops/b.mjs' } },
  ];
  const server = createControlRoomAggregator({
    port: 0,
    boardTasksProvider: async () => tasks,
    telemetryProvider: async () => null,
    modelsProvider: null,
    finopsProvider: null,
  });
  server.ingest({
    kind: 'phase',
    phase: 'working',
    task_id: '301',
    attempt_id: 'att-301',
    epoch: 1,
    ts: '2026-01-01T00:00:00.000Z',
    detail: { repo_id: 'repo-ev', worktree: '/srv/wt-t301' },
  });
  server.ingest({
    kind: 'phase',
    phase: 'working',
    task_id: '302',
    attempt_id: 'att-302',
    epoch: 1,
    ts: '2026-01-01T00:00:01.000Z',
    detail: { repo_id: 'repo-ev', worktree: '/srv/wt-t302' },
  });
  const snap = await server.snapshot();
  assert.deepEqual(snap.repoSlots.multiWriterWarnings, []);
  assert.equal(snap.repoSlots.disjointParallelSlots.length, 1);
  assert.equal(snap.repoSlots.disjointParallelSlots[0].repoId, 'repo-ev');
  assert.deepEqual(snap.repoSlots.disjointParallelSlots[0].taskIds, ['301', '302']);
});

test('V21-03: multiWriterWarnings fails closed on overlap, hot-core touch, invalid/missing scope, or shared/missing worktree', async () => {
  const failCases = [
    {
      name: 'exact scope overlap',
      tasks: [
        { task_id: '1', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/a.mjs', worktree: '/srv/wt-1' } },
        { task_id: '2', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/a.mjs', worktree: '/srv/wt-2' } },
      ],
    },
    {
      name: 'prefix directory overlap',
      tasks: [
        { task_id: '1', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/', worktree: '/srv/wt-1' } },
        { task_id: '2', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/sub/file.mjs', worktree: '/srv/wt-2' } },
      ],
    },
    {
      name: 'partial overlap in 3-way batch',
      tasks: [
        { task_id: '1', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/a.mjs', worktree: '/srv/wt-1' } },
        { task_id: '2', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/b/', worktree: '/srv/wt-2' } },
        { task_id: '3', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/b/nested.mjs', worktree: '/srv/wt-3' } },
      ],
    },
    {
      name: 'hot-core file touch (package.json)',
      tasks: [
        { task_id: '1', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'package.json', worktree: '/srv/wt-1' } },
        { task_id: '2', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/other.mjs', worktree: '/srv/wt-2' } },
      ],
    },
    {
      name: 'hot-core parent directory touch (board_pipeline/)',
      tasks: [
        { task_id: '1', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'board_pipeline/', worktree: '/srv/wt-1' } },
        { task_id: '2', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'docs/ARCHITECTURE.md', worktree: '/srv/wt-2' } },
      ],
    },
    {
      name: 'missing allowed_paths on one task',
      tasks: [
        { task_id: '1', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/a.mjs', worktree: '/srv/wt-1' } },
        { task_id: '2', state: 'claimed', labels: { repo_id: 'r', worktree: '/srv/wt-2' } },
      ],
    },
    {
      name: 'invalid allowed_paths (traversal / glob / empty)',
      tasks: [
        { task_id: '1', state: 'claimed', labels: { repo_id: 'r', allowed_paths: '../escape.mjs', worktree: '/srv/wt-1' } },
        { task_id: '2', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/b.mjs', worktree: '/srv/wt-2' } },
      ],
    },
    {
      name: 'glob wildcard in allowed_paths',
      tasks: [
        { task_id: '1', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/*.mjs', worktree: '/srv/wt-1' } },
        { task_id: '2', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'docs/a.md', worktree: '/srv/wt-2' } },
      ],
    },
    {
      name: 'shared worktree exact match',
      tasks: [
        { task_id: '1', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/a.mjs', worktree: '/srv/wt-shared' } },
        { task_id: '2', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/b.mjs', worktree: '/srv/wt-shared' } },
      ],
    },
    {
      name: 'shared worktree via trailing slash and dot segment',
      tasks: [
        { task_id: '1', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/a.mjs', worktree: '/srv/wt-shared/' } },
        { task_id: '2', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/b.mjs', worktree: '/srv/./wt-shared' } },
      ],
    },
    {
      name: 'nested worktree paths',
      tasks: [
        { task_id: '1', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/a.mjs', worktree: '/srv/wt' } },
        { task_id: '2', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/b.mjs', worktree: '/srv/wt/sub' } },
      ],
    },
    {
      name: 'mixed absolute and relative worktree paths',
      tasks: [
        { task_id: '1', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/a.mjs', worktree: '/srv/wt-1' } },
        { task_id: '2', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/b.mjs', worktree: 'wt-2' } },
      ],
    },
    {
      name: 'missing worktree on one task',
      tasks: [
        { task_id: '1', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/a.mjs', worktree: '/srv/wt-1' } },
        { task_id: '2', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/b.mjs' } },
      ],
    },
    {
      name: 'invalid worktree with parent traversal',
      tasks: [
        { task_id: '1', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/a.mjs', worktree: '/srv/../wt-1' } },
        { task_id: '2', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/b.mjs', worktree: '/srv/wt-2' } },
      ],
    },
  ];

  for (const tc of failCases) {
    const server = createControlRoomAggregator({
      port: 0,
      boardTasksProvider: async () => tc.tasks,
      telemetryProvider: async () => null,
      modelsProvider: null,
      finopsProvider: null,
    });
    const snap = await server.snapshot();
    assert.deepEqual(snap.repoSlots.disjointParallelSlots, [], `disjointParallelSlots must be empty for ${tc.name}`);
    assert.equal(snap.repoSlots.multiWriterWarnings.length, 1, `expected hard warning for ${tc.name}`);
    assert.ok(snap.repoSlots.multiWriterWarnings[0].includes('r'), `warning must name repo for ${tc.name}`);
  }
});

test('V21-03: mixed multi-repo snapshot separates safe disjoint repos from failing repos and catches case-variant repo aliases', async () => {
  const tasks = [
    { task_id: '1', state: 'claimed', labels: { repo_id: 'repo-safe', allowed_paths: 'src/a.mjs', worktree: '/srv/safe-t1' } },
    { task_id: '2', state: 'claimed', labels: { repo_id: 'repo-safe', allowed_paths: 'src/b.mjs', worktree: '/srv/safe-t2' } },
    { task_id: '3', state: 'claimed', labels: { repo_id: 'repo-bad', allowed_paths: 'src/x.mjs', worktree: '/srv/bad-t3' } },
    { task_id: '4', state: 'claimed', labels: { repo_id: 'repo-bad', allowed_paths: 'src/x.mjs', worktree: '/srv/bad-t4' } },
    { task_id: '5', state: 'claimed', labels: { repo_id: 'Repo-Alias', allowed_paths: 'src/a.mjs', worktree: '/srv/alias-t5' } },
    { task_id: '6', state: 'claimed', labels: { repo_id: 'repo-alias', allowed_paths: 'src/a.mjs', worktree: '/srv/alias-t6' } },
  ];
  const server = createControlRoomAggregator({
    port: 0,
    boardTasksProvider: async () => tasks,
    telemetryProvider: async () => null,
    modelsProvider: null,
    finopsProvider: null,
  });
  const snap = await server.snapshot();
  assert.equal(snap.repoSlots.disjointParallelSlots.length, 1);
  assert.equal(snap.repoSlots.disjointParallelSlots[0].repoId, 'repo-safe');
  assert.equal(snap.repoSlots.multiWriterWarnings.length, 2);
  assert.ok(snap.repoSlots.multiWriterWarnings.some(msg => msg.includes('repo-bad')));
  assert.ok(snap.repoSlots.multiWriterWarnings.some(msg => msg.toLowerCase().includes('repo-alias')));

  // Repeated snapshot invocation remains identical and deterministic.
  const snap2 = await server.snapshot();
  assert.deepEqual(snap2.repoSlots, snap.repoSlots);
});

test('V21-03: classifyRepoSlots handles null options, tilde/whitespace worktrees, duplicate taskIds, and controller slot registries', async t => {
  assert.deepEqual(aggregator.classifyRepoSlots([], null), {
    defaultMaxPerRepo: 1,
    activeByRepo: {},
    disjointParallelSlots: [],
    multiWriterWarnings: [],
  });
  assert.deepEqual(aggregator.classifyRepoSlots(undefined, 'invalid'), {
    defaultMaxPerRepo: 1,
    activeByRepo: {},
    disjointParallelSlots: [],
    multiWriterWarnings: [],
  });

  // Tilde, root, dot, control-char, and untrimmed whitespace worktrees fail closed.
  for (const badWorktrees of [
    ['~/wt-1', '/home/u/wt-2'],
    [' /srv/wt-1', '/srv/wt-2'],
    ['/', '/srv/wt-2'],
    ['.', '/srv/wt-2'],
  ]) {
    const res = aggregator.classifyRepoSlots([
      { taskId: '1', repoId: 'r', status: 'running', allowed_paths: 'src/a.mjs', worktree: badWorktrees[0] },
      { taskId: '2', repoId: 'r', status: 'rework', allowed_paths: 'src/b.mjs', worktree: badWorktrees[1] },
    ]);
    assert.deepEqual(res.disjointParallelSlots, []);
    assert.equal(res.multiWriterWarnings.length, 1);
  }

  // Event filtering ignores checkpoints, mismatched attemptId/epoch, and prefers latest event;
  // thread fallback resolves worktree by threadId and task_id while ignoring unrelated threads.
  const filtered = aggregator.classifyRepoSlots([
    { taskId: '1', repoId: 'r', status: 'running', attemptId: 'att-new', epoch: 2, allowed_paths: 'src/a.mjs', worktree: undefined },
    { taskId: '2', repoId: 'r', status: 'running', worker: { threadId: 'thr-2' }, allowed_paths: 'src/b.mjs' },
  ], {
    events: [
      { kind: 'phase', task_id: '1', attempt_id: 'att-new', epoch: 2, detail: { worktree: '/srv/wt-1-new' } },
      { kind: 'phase', task_id: '1', attempt_id: 'att-old', epoch: 2, detail: { worktree: '/srv/wt-2' } },
      { kind: 'phase', task_id: '1', attempt_id: 'att-new', epoch: 1, detail: { worktree: '/srv/wt-2' } },
      { kind: 'checkpoint', task_id: '1', attempt_id: 'att-new', epoch: 2, detail: { worktree: '/srv/wt-2' } },
    ],
    threads: [
      { id: 'thr-other', task_id: '999', worktree: '/srv/wt-1-new' },
      { id: 'thr-2', worktree: '/srv/wt-2' },
    ],
  });
  assert.deepEqual(filtered.multiWriterWarnings, []);
  assert.equal(filtered.disjointParallelSlots.length, 1);
  assert.deepEqual(filtered.disjointParallelSlots[0].slots.map(s => s.worktree), ['/srv/wt-1-new', '/srv/wt-2']);

  // Thread fallback also matches by task_id when worker.threadId is absent.
  const byTaskThread = aggregator.classifyRepoSlots([
    { taskId: '10', repoId: 'r', status: 'running', allowed_paths: 'src/a.mjs' },
    { taskId: '20', repoId: 'r', status: 'running', allowed_paths: 'src/b.mjs' },
  ], {
    threads: [
      { task_id: '10', worktree: '/srv/t10' },
      { task_id: '20', worktree: '/srv/t20' },
    ],
  });
  assert.deepEqual(byTaskThread.multiWriterWarnings, []);
  assert.equal(byTaskThread.disjointParallelSlots.length, 1);

  // Duplicate taskId on same repo fails closed even with disjoint scopes and distinct worktrees.
  const dup = aggregator.classifyRepoSlots([
    { taskId: '7', repoId: 'r', status: 'running', allowed_paths: 'src/a.mjs', worktree: '/srv/wt-1' },
    { taskId: '7', repoId: 'r', status: 'running', allowed_paths: 'src/b.mjs', worktree: '/srv/wt-2' },
  ]);
  assert.deepEqual(dup.disjointParallelSlots, []);
  assert.equal(dup.multiWriterWarnings.length, 1);

  // Empty hotCorePaths override fails closed.
  const emptyHot = aggregator.classifyRepoSlots([
    { taskId: '1', repoId: 'r', status: 'running', allowed_paths: 'src/a.mjs', worktree: '/srv/wt-1' },
    { taskId: '2', repoId: 'r', status: 'running', allowed_paths: 'src/b.mjs', worktree: '/srv/wt-2' },
  ], { hotCorePaths: [] });
  assert.deepEqual(emptyHot.disjointParallelSlots, []);
  assert.equal(emptyHot.multiWriterWarnings.length, 1);

  // Controller slot registry with two active slots on one repo + disjoint Board metadata.
  const root = await mkdtemp(join(tmpdir(), 'cr-v21-slots-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const registry = join(root, 'registry');
  await mkdir(registry, { mode: 0o700 });
  const hash = value => createHash('sha256').update(value).digest('hex');
  const sha = 'a'.repeat(40);
  for (const [idx, taskId] of ['501', '502'].entries()) {
    const dir = join(root, `slot-${idx}`);
    await mkdir(dir);
    const { dev, ino } = await lstat(dir);
    await writeFile(join(registry, `${hash(dir)}.json`), JSON.stringify({ state: dir, device: dev, inode: ino }));
    await writeFile(join(dir, 'attempt.json'), JSON.stringify({
      taskId,
      attemptId: `att-${taskId}`,
      epoch: 1,
      phase: 'working',
      sha,
      contract: { repo_id: 'repo-reg' },
    }));
  }
  const control = createControlRoomAggregator({
    stateDir: join(root, 'slot-0'),
    slotRegistryDir: registry,
    boardTasksProvider: async () => [
      { task_id: '501', state: 'claimed', labels: { repo_id: 'repo-reg', allowed_paths: 'ops/a.mjs', worktree: '/srv/reg-t501' } },
      { task_id: '502', state: 'claimed', labels: { repo_id: 'repo-reg', allowed_paths: 'ops/b.mjs', worktree: '/srv/reg-t502' } },
    ],
    telemetryProvider: async () => null,
    modelsProvider: null,
    finopsProvider: null,
  });
  const snap = await control.snapshot();
  assert.deepEqual(snap.repoSlots.activeByRepo, { 'repo-reg': 2 });
  assert.deepEqual(snap.repoSlots.multiWriterWarnings, []);
  assert.equal(snap.repoSlots.disjointParallelSlots.length, 1);
  assert.deepEqual(snap.repoSlots.disjointParallelSlots[0].taskIds, ['501', '502']);
});

test('V21-03: live bb thread environmentPath and environment.path resolve ephemeral worktrees end-to-end and fail closed on conflicts', async t => {
  // Exact production bb thread-list shape (environmentPath) without synthetic detail.worktree or board worktree.
  const direct = aggregator.classifyRepoSlots([
    { taskId: '1', repoId: 'r', status: 'running', worker: { threadId: 'thr-1' }, allowed_paths: 'src/a.mjs' },
    { taskId: '2', repoId: 'r', status: 'running', worker: { threadId: 'thr-2' }, allowed_paths: 'src/b.mjs' },
  ], {
    threads: [
      { id: 'thr-1', environmentPath: '/srv/r-t1' },
      { id: 'thr-2', environmentPath: '/srv/r-t2' },
    ],
  });
  assert.deepEqual(direct.multiWriterWarnings, []);
  assert.equal(direct.disjointParallelSlots.length, 1);
  assert.deepEqual(direct.disjointParallelSlots[0].slots, [
    { taskId: '1', worktree: '/srv/r-t1', allowedPaths: ['src/a.mjs'] },
    { taskId: '2', worktree: '/srv/r-t2', allowedPaths: ['src/b.mjs'] },
  ]);

  // Nested bb thread-show environment.path and snake_case environment_path also resolve,
  // including when environmentPath is explicitly null on a thread object.
  const nestedEnv = aggregator.classifyRepoSlots([
    { taskId: '1', repoId: 'r', status: 'running', worker: { threadId: 'thr-1' }, allowed_paths: 'src/a.mjs' },
    { taskId: '2', repoId: 'r', status: 'running', worker: { threadId: 'thr-2' }, allowed_paths: 'src/b.mjs' },
  ], {
    threads: [
      { id: 'thr-1', environmentPath: null, environment: { path: '/srv/r-t1' } },
      { id: 'thr-2', environment_path: '/srv/r-t2' },
    ],
  });
  assert.deepEqual(nestedEnv.multiWriterWarnings, []);
  assert.equal(nestedEnv.disjointParallelSlots.length, 1);
  assert.deepEqual(nestedEnv.disjointParallelSlots[0].slots.map(s => s.worktree), ['/srv/r-t1', '/srv/r-t2']);

  // Exact threadId match wins over an earlier archived thread sharing task_id, and
  // threadId is also resolved from Board task or phase events when tree.worker is absent.
  const exactThread = aggregator.classifyRepoSlots([
    { taskId: '1', repoId: 'r', status: 'running', allowed_paths: 'src/a.mjs' },
    { taskId: '2', repoId: 'r', status: 'running', allowed_paths: 'src/b.mjs' },
  ], {
    tasks: [
      { task_id: '1', thread_id: 'thr-1-new', labels: { repo_id: 'r', allowed_paths: 'src/a.mjs' } },
    ],
    events: [
      { kind: 'phase', task_id: '2', detail: { threadId: 'thr-2-new' } },
    ],
    threads: [
      { id: 'thr-1-old', task_id: '1', environmentPath: '/srv/r-t2' },
      { id: 'thr-1-new', task_id: '1', environmentPath: '/srv/r-t1' },
      { id: 'thr-2-new', environmentPath: '/srv/r-t2' },
    ],
  });
  assert.deepEqual(exactThread.multiWriterWarnings, []);
  assert.equal(exactThread.disjointParallelSlots.length, 1);
  assert.deepEqual(exactThread.disjointParallelSlots[0].slots.map(s => s.worktree), ['/srv/r-t1', '/srv/r-t2']);

  // Unique task_id match works when thread carries an id and worker.threadId is omitted.
  const taskIdWithThreadId = aggregator.classifyRepoSlots([
    { taskId: '10', repoId: 'r', status: 'running', allowed_paths: 'src/a.mjs' },
    { taskId: '20', repoId: 'r', status: 'running', allowed_paths: 'src/b.mjs' },
  ], {
    threads: [
      { id: 'thr-10', task_id: '10', environmentPath: '/srv/r-t10' },
      { id: 'thr-20', task_id: '20', environmentPath: '/srv/r-t20' },
    ],
  });
  assert.deepEqual(taskIdWithThreadId.multiWriterWarnings, []);
  assert.equal(taskIdWithThreadId.disjointParallelSlots.length, 1);

  // Live thread environmentPath overrides a shared static base worktree label on Board cards
  // and works in full snapshot() with phase events lacking detail.worktree.
  const server = createControlRoomAggregator({
    port: 0,
    boardTasksProvider: async () => [
      { task_id: '601', state: 'claimed', title: 'Wave A', labels: { repo_id: 'repo-wave', allowed_paths: 'src/a.mjs', worktree: '/srv/repo-wave' } },
      { task_id: '602', state: 'claimed', title: 'Wave B', labels: { repo_id: 'repo-wave', allowed_paths: 'src/b.mjs' } },
    ],
    bbThreadsProvider: async () => [
      { id: 'thr-601', status: 'running', environmentPath: '/srv/repo-wave-t601' },
      { id: 'thr-602', status: 'running', environmentPath: '/srv/repo-wave-t602' },
    ],
    telemetryProvider: async () => null,
    modelsProvider: null,
    finopsProvider: null,
  });
  server.ingest({
    kind: 'phase',
    phase: 'working',
    task_id: '601',
    attempt_id: 'att-601',
    epoch: 1,
    ts: '2026-01-01T00:00:00.000Z',
    detail: { threadId: 'thr-601' },
  });
  server.ingest({
    kind: 'phase',
    phase: 'working',
    task_id: '602',
    attempt_id: 'att-602',
    epoch: 1,
    ts: '2026-01-01T00:00:01.000Z',
    detail: { threadId: 'thr-602' },
  });
  const liveSnap = await server.snapshot();
  assert.deepEqual(liveSnap.repoSlots.multiWriterWarnings, []);
  assert.equal(liveSnap.repoSlots.disjointParallelSlots.length, 1);
  assert.deepEqual(liveSnap.repoSlots.disjointParallelSlots[0].slots, [
    { taskId: '601', worktree: '/srv/repo-wave-t601', allowedPaths: ['src/a.mjs'] },
    { taskId: '602', worktree: '/srv/repo-wave-t602', allowedPaths: ['src/b.mjs'] },
  ]);

  // Controller slot registry with attempt.json threadId + Board allowed_paths (no Board worktree) + live BB threads.
  const root = await mkdtemp(join(tmpdir(), 'cr-v21-live-slots-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const registry = join(root, 'registry');
  await mkdir(registry, { mode: 0o700 });
  const hash = value => createHash('sha256').update(value).digest('hex');
  const sha = 'b'.repeat(40);
  for (const [idx, taskId] of ['701', '702'].entries()) {
    const dir = join(root, `slot-${idx}`);
    await mkdir(dir);
    const { dev, ino } = await lstat(dir);
    await writeFile(join(registry, `${hash(dir)}.json`), JSON.stringify({ state: dir, device: dev, inode: ino }));
    await writeFile(join(dir, 'attempt.json'), JSON.stringify({
      taskId,
      attemptId: `att-${taskId}`,
      epoch: 1,
      phase: 'working',
      threadId: `thr-${taskId}`,
      sha,
      contract: { repo_id: 'repo-live-reg' },
    }));
  }
  const regControl = createControlRoomAggregator({
    stateDir: join(root, 'slot-0'),
    slotRegistryDir: registry,
    boardTasksProvider: async () => [
      { task_id: '701', state: 'claimed', labels: { repo_id: 'repo-live-reg', allowed_paths: 'ops/a.mjs' } },
      { task_id: '702', state: 'claimed', labels: { repo_id: 'repo-live-reg', allowed_paths: 'ops/b.mjs' } },
    ],
    bbThreadsProvider: async () => [
      { id: 'thr-701', status: 'running', environmentPath: '/srv/live-reg-t701' },
      { id: 'thr-702', status: 'running', environment: { path: '/srv/live-reg-t702' } },
    ],
    telemetryProvider: async () => null,
    modelsProvider: null,
    finopsProvider: null,
  });
  const regSnap = await regControl.snapshot();
  assert.deepEqual(regSnap.repoSlots.multiWriterWarnings, []);
  assert.equal(regSnap.repoSlots.disjointParallelSlots.length, 1);
  assert.deepEqual(regSnap.repoSlots.disjointParallelSlots[0].slots.map(s => s.worktree), [
    '/srv/live-reg-t701',
    '/srv/live-reg-t702',
  ]);

  // Fail-closed cases on live thread metadata:
  // 1) shared environmentPath, 2) starting thread with environment: null,
  // 3) invalid empty environmentPath overriding fallback, 4) stale thread with different id
  // when worker.threadId is missing from threads, 5) ambiguous task_id threads without threadId.
  const liveFailCases = [
    {
      name: 'shared environmentPath',
      trees: [
        { taskId: '1', repoId: 'r', status: 'running', worker: { threadId: 'thr-1' }, allowed_paths: 'src/a.mjs' },
        { taskId: '2', repoId: 'r', status: 'running', worker: { threadId: 'thr-2' }, allowed_paths: 'src/b.mjs' },
      ],
      options: {
        threads: [
          { id: 'thr-1', environmentPath: '/srv/r-shared' },
          { id: 'thr-2', environmentPath: '/srv/r-shared' },
        ],
      },
    },
    {
      name: 'starting thread with null environment',
      trees: [
        { taskId: '1', repoId: 'r', status: 'running', worker: { threadId: 'thr-1' }, allowed_paths: 'src/a.mjs' },
        { taskId: '2', repoId: 'r', status: 'running', worker: { threadId: 'thr-2' }, allowed_paths: 'src/b.mjs' },
      ],
      options: {
        threads: [
          { id: 'thr-1', environmentPath: '/srv/r-t1' },
          { id: 'thr-2', environment: null },
        ],
      },
    },
    {
      name: 'empty environmentPath fails closed without falling back to board label',
      trees: [
        { taskId: '1', repoId: 'r', status: 'running', worker: { threadId: 'thr-1' }, allowed_paths: 'src/a.mjs' },
        { taskId: '2', repoId: 'r', status: 'running', worker: { threadId: 'thr-2' }, allowed_paths: 'src/b.mjs' },
      ],
      options: {
        tasks: [
          { task_id: '1', labels: { repo_id: 'r', worktree: '/srv/r-t1' } },
          { task_id: '2', labels: { repo_id: 'r', worktree: '/srv/r-t2' } },
        ],
        threads: [
          { id: 'thr-1', environmentPath: '' },
          { id: 'thr-2', environmentPath: '/srv/r-t2' },
        ],
      },
    },
    {
      name: 'stale thread with different id cannot satisfy missing worker.threadId',
      trees: [
        { taskId: '1', repoId: 'r', status: 'running', worker: { threadId: 'thr-1-new' }, allowed_paths: 'src/a.mjs' },
        { taskId: '2', repoId: 'r', status: 'running', worker: { threadId: 'thr-2' }, allowed_paths: 'src/b.mjs' },
      ],
      options: {
        threads: [
          { id: 'thr-1-old', task_id: '1', environmentPath: '/srv/r-t1' },
          { id: 'thr-2', environmentPath: '/srv/r-t2' },
        ],
      },
    },
    {
      name: 'ambiguous task_id threads without worker.threadId',
      trees: [
        { taskId: '1', repoId: 'r', status: 'running', allowed_paths: 'src/a.mjs' },
        { taskId: '2', repoId: 'r', status: 'running', allowed_paths: 'src/b.mjs' },
      ],
      options: {
        threads: [
          { id: 'thr-1a', task_id: '1', environmentPath: '/srv/r-t1a' },
          { id: 'thr-1b', task_id: '1', environmentPath: '/srv/r-t1b' },
          { id: 'thr-2', task_id: '2', environmentPath: '/srv/r-t2' },
        ],
      },
    },
    {
      name: 'starting thread with null environmentPath and null environment cannot fall back to static board base worktree',
      trees: [
        { taskId: '601', repoId: 'repo-wave', status: 'running', worker: { threadId: 'thr-601' } },
        { taskId: '602', repoId: 'repo-wave', status: 'running', worker: { threadId: 'thr-602' } },
      ],
      options: {
        tasks: [
          { task_id: '601', state: 'claimed', labels: { repo_id: 'repo-wave', allowed_paths: 'src/a.mjs', worktree: '/srv/repo-wave' } },
          { task_id: '602', state: 'claimed', labels: { repo_id: 'repo-wave', allowed_paths: 'src/b.mjs', worktree: '/srv/repo-wave' } },
        ],
        threads: [
          { id: 'thr-601', status: 'running', environmentPath: '/srv/repo-wave-t601' },
          { id: 'thr-602', status: 'starting', environmentPath: null, environment: null },
        ],
      },
    },
    {
      name: 'matched live thread omitting worktree cannot fall back to static board base worktree',
      trees: [
        { taskId: '601', repoId: 'repo-wave', status: 'running', worker: { threadId: 'thr-601' } },
        { taskId: '602', repoId: 'repo-wave', status: 'running', worker: { threadId: 'thr-602' } },
      ],
      options: {
        tasks: [
          { task_id: '601', state: 'claimed', labels: { repo_id: 'repo-wave', allowed_paths: 'src/a.mjs', worktree: '/srv/repo-wave' } },
          { task_id: '602', state: 'claimed', labels: { repo_id: 'repo-wave', allowed_paths: 'src/b.mjs', worktree: '/srv/repo-wave' } },
        ],
        threads: [
          { id: 'thr-601', status: 'running', environmentPath: '/srv/repo-wave-t601' },
          { id: 'thr-602', status: 'running' },
        ],
      },
    },
    {
      name: 'missing live threadId cannot fall back to static board base worktree',
      trees: [
        { taskId: '601', repoId: 'repo-wave', status: 'running', worker: { threadId: 'thr-601' } },
        { taskId: '602', repoId: 'repo-wave', status: 'running', worker: { threadId: 'thr-602' } },
      ],
      options: {
        tasks: [
          { task_id: '601', state: 'claimed', labels: { repo_id: 'repo-wave', allowed_paths: 'src/a.mjs', worktree: '/srv/repo-wave' } },
          { task_id: '602', state: 'claimed', labels: { repo_id: 'repo-wave', allowed_paths: 'src/b.mjs', worktree: '/srv/repo-wave' } },
        ],
        threads: [
          { id: 'thr-601', status: 'running', environmentPath: '/srv/repo-wave-t601' },
        ],
      },
    },
  ];
  for (const tc of liveFailCases) {
    const res = aggregator.classifyRepoSlots(tc.trees, tc.options);
    assert.deepEqual(res.disjointParallelSlots, [], `expected empty disjointParallelSlots for ${tc.name}`);
    assert.equal(res.multiWriterWarnings.length, 1, `expected hard warning for ${tc.name}`);
  }
});

test('V21-03: loadBbThreadsFromCli hydrates show.environment.path for live disjoint classification and fails closed on null or failed show', async () => {
  // Real BB CLI shape from board_pipeline/bb-reconcile.mjs: list omits environmentPath;
  // bb thread show <id> --json supplies environment.path.
  const calls = [];
  const execImpl = async (args) => {
    calls.push(args);
    if (args[0] === 'thread' && args[1] === 'list') {
      return JSON.stringify([
        { id: 'thr_a' },
        { id: 'thr_b' },
        { id: 'thr_archived', status: 'archived' },
        { id: 'thr_known', status: 'running', environmentPath: '/srv/already-present' },
        { id: 'thr_env_null', status: 'starting', environment: null },
        { id: '--flag-injection', status: 'running' },
        { id: 42, status: 'running' },
        null,
      ]);
    }
    if (args[0] === 'thread' && args[1] === 'show' && args[2] === 'thr_a') {
      return JSON.stringify({
        thread: { id: 'thr_a', status: 'running' },
        environment: { path: '/srv/repo-wave-t601' },
      });
    }
    if (args[0] === 'thread' && args[1] === 'show' && args[2] === 'thr_b') {
      return JSON.stringify({
        thread: { id: 'thr_b', status: 'running' },
        environment: { path: '/srv/repo-wave-t602' },
      });
    }
    throw new Error(`unexpected bb call: ${args.join(' ')}`);
  };

  const server = createControlRoomAggregator({
    port: 0,
    boardTasksProvider: async () => [
      { task_id: '601', state: 'claimed', title: 'Wave A', labels: { repo_id: 'repo-wave', allowed_paths: 'src/a.mjs', worktree: '/srv/repo-wave' } },
      { task_id: '602', state: 'claimed', title: 'Wave B', labels: { repo_id: 'repo-wave', allowed_paths: 'src/b.mjs', worktree: '/srv/repo-wave' } },
    ],
    bbThreadsProvider: () => aggregator.loadBbThreadsFromCli({ execImpl }),
    telemetryProvider: async () => null,
    modelsProvider: null,
    finopsProvider: null,
  });
  server.ingest({
    kind: 'phase',
    phase: 'working',
    task_id: '601',
    attempt_id: 'att-601',
    epoch: 1,
    ts: '2026-01-01T00:00:00.000Z',
    detail: { threadId: 'thr_a' },
  });
  server.ingest({
    kind: 'phase',
    phase: 'working',
    task_id: '602',
    attempt_id: 'att-602',
    epoch: 1,
    ts: '2026-01-01T00:00:01.000Z',
    detail: { threadId: 'thr_b' },
  });

  const snap = await server.snapshot();
  assert.deepEqual(snap.repoSlots.multiWriterWarnings, []);
  assert.equal(snap.repoSlots.disjointParallelSlots.length, 1);
  assert.deepEqual(snap.repoSlots.disjointParallelSlots[0].slots, [
    { taskId: '601', worktree: '/srv/repo-wave-t601', allowedPaths: ['src/a.mjs'] },
    { taskId: '602', worktree: '/srv/repo-wave-t602', allowedPaths: ['src/b.mjs'] },
  ]);
  assert.deepEqual(calls, [
    ['thread', 'list', '--json'],
    ['thread', 'show', 'thr_a', '--json'],
    ['thread', 'show', 'thr_b', '--json'],
  ]);

  // Wrapped { threads: [...] } output, null environmentPath hydration, flat/thread show fields,
  // non-object show payload, and per-thread show failure handling.
  const wrappedCalls = [];
  const hydrated = await aggregator.loadBbThreadsFromCli({
    execImpl: async (args) => {
      wrappedCalls.push(args);
      if (args[1] === 'list') {
        return JSON.stringify({
          threads: [
            { id: 'thr_1', environmentPath: null },
            { id: 'thr_2', status: 'starting' },
            { id: 'thr_3', status: 'running' },
            { id: 'thr_4', status: 'running' },
            { id: 'thr_5', status: 'idle' },
          ],
        });
      }
      if (args[2] === 'thr_1') return JSON.stringify({ environment: { path: '/srv/t1' } });
      if (args[2] === 'thr_2') return JSON.stringify({ thread: { id: 'thr_2', status: 'starting' }, environment: null });
      if (args[2] === 'thr_3') return JSON.stringify({ thread: { id: 'thr_3', environmentPath: '/srv/t3' } });
      if (args[2] === 'thr_4') return JSON.stringify(null);
      throw new Error('bb show timeout');
    },
  });
  assert.equal(wrappedCalls.length, 6);
  assert.deepEqual(hydrated[0], { id: 'thr_1', environmentPath: '/srv/t1', environment: { path: '/srv/t1' } });
  assert.deepEqual(hydrated[1], { id: 'thr_2', status: 'starting', environment: null });
  assert.deepEqual(hydrated[2], { id: 'thr_3', status: 'running', environmentPath: '/srv/t3' });
  assert.deepEqual(hydrated[3], { id: 'thr_4', status: 'running' });
  assert.deepEqual(hydrated[4], { id: 'thr_5', status: 'idle' });

  // Hydrated starting thread with environment: null fails closed even with Board base worktree labels.
  const startingFail = aggregator.classifyRepoSlots([
    { taskId: '1', repoId: 'r', status: 'running', worker: { threadId: 'thr_1' } },
    { taskId: '2', repoId: 'r', status: 'running', worker: { threadId: 'thr_2' } },
  ], {
    tasks: [
      { task_id: '1', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/a.mjs', worktree: '/srv/r' } },
      { task_id: '2', state: 'claimed', labels: { repo_id: 'r', allowed_paths: 'src/b.mjs', worktree: '/srv/r' } },
    ],
    threads: hydrated,
  });
  assert.deepEqual(startingFail.disjointParallelSlots, []);
  assert.equal(startingFail.multiWriterWarnings.length, 1);

  // maxShow caps bb thread show calls, fast-path list skips show, and malformed list returns [].
  const cappedCalls = [];
  const capped = await aggregator.loadBbThreadsFromCli({
    maxShow: 2,
    execImpl: async (args) => {
      cappedCalls.push(args);
      if (args[1] === 'list') return JSON.stringify([{ id: 'thr_a' }, { id: 'thr_b' }, { id: 'thr_c' }]);
      return JSON.stringify({ environment: { path: `/srv/${args[2]}` } });
    },
  });
  assert.equal(cappedCalls.length, 3);
  assert.equal(capped[0].environmentPath, '/srv/thr_a');
  assert.equal(capped[1].environmentPath, '/srv/thr_b');
  assert.equal(capped[2].environmentPath, undefined);

  const fastCalls = [];
  const fast = await aggregator.loadBbThreadsFromCli({
    execImpl: async (args) => {
      fastCalls.push(args);
      return JSON.stringify([{ id: 'thr_fast', environmentPath: '/srv/fast' }]);
    },
  });
  assert.deepEqual(fastCalls, [['thread', 'list', '--json']]);
  assert.deepEqual(fast, [{ id: 'thr_fast', environmentPath: '/srv/fast' }]);

  assert.deepEqual(await aggregator.loadBbThreadsFromCli({ execImpl: async () => 'null' }), []);
  assert.deepEqual(await aggregator.loadBbThreadsFromCli({ execImpl: async () => '{"ok":false}' }), []);
  assert.deepEqual(await aggregator.loadBbThreadsFromCli({ execImpl: async () => { throw new Error('boom'); } }), []);
});

test('DF-ALERT-NOISE-01a: waiting tasks map to project ready lane while channel counts.waiting stays 1', () => {
  const tasks = [
    { task_id: 'W1', state: 'waiting', title: 'Sequential DAG child', channel: 'darkfactory/core',
      labels: { repo_id: 'repo-dag' } },
    { task_id: 'W2', state: ' WAITING ', title: 'Trimmed uppercase waiting', channel: 'darkfactory/core',
      labels: { repo_id: 'repo-dag' } },
    { task_id: 'Q1', state: 'queued', title: 'Queued task', channel: 'darkfactory/core',
      labels: { repo_id: 'repo-dag' } },
    { task_id: 'R1', state: 'ready', title: 'Ready task', channel: 'darkfactory/core',
      labels: { repo_id: 'repo-dag' } },
    { task_id: 'C1', state: 'claimed', title: 'Claimed task', channel: 'darkfactory/core',
      labels: { repo_id: 'repo-dag' } },
    { task_id: 'H1', state: 'awaiting_answer', title: 'Awaiting owner', channel: 'darkfactory/core',
      labels: { repo_id: 'repo-dag' } },
    { task_id: 'B1', state: 'blocked', title: 'Hard blocked', channel: 'darkfactory/core',
      labels: { repo_id: 'repo-dag' } },
    { task_id: 'U1', state: 'mystery_state', title: 'Unknown state fallback', channel: 'darkfactory/core',
      labels: { repo_id: 'repo-dag' } },
    { task_id: 'D1', state: 'completed', title: 'Completed task', channel: 'darkfactory/core',
      labels: { repo_id: 'repo-dag' } },
  ];
  const explorer = board.buildBoardExplorer(tasks);
  const project = explorer.projects.find(item => item.id === 'repo-dag');
  assert.ok(project, 'repo-dag project exists');
  assert.deepEqual(project.lanes.ready.map(task => task.id), ['Q1', 'R1', 'W1', 'W2']);
  assert.deepEqual(project.lanes.blocked.map(task => task.id), ['B1', 'U1']);
  assert.deepEqual(project.lanes.running.map(task => task.id), ['C1']);
  assert.deepEqual(project.lanes.needsOwner.map(task => task.id), ['H1']);
  assert.deepEqual(project.lanes.completed.map(task => task.id), ['D1']);
  assert.equal(project.counts.ready, 4);
  assert.equal(project.counts.blocked, 2);

  const singleWaiting = board.buildBoardExplorer([tasks[0]]);
  const channel = singleWaiting.channels.find(item => item.name === 'darkfactory/core');
  const singleProject = singleWaiting.projects.find(item => item.id === 'repo-dag');
  assert.equal(channel.counts.waiting, 1);
  assert.deepEqual(singleProject.lanes.ready.map(task => task.id), ['W1']);
  assert.deepEqual(singleProject.lanes.blocked, []);
});
