import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, stat, symlink, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { registerHooks } from 'node:module';
import { div, host, PathBuilder } from './test-fixtures/workspace-host.mjs';
import { scanFactory, rollup, appendSample, createMonitor } from './df-herdr-telemetry.mjs';
import { projectsOverview, taskPipeline, sparkline, runMap } from './factory-map-v4.mjs';
import * as map from './factory-map-v4.mjs';
import * as deploy from './deploy-herdr.mjs';
import { COMPACTION_GUARD } from '../../board_pipeline/model-prompt-profiles.mjs';

const workspaceHostUrl = new URL('./test-fixtures/workspace-host.mjs', import.meta.url).href;
const workspaceHostWithCommandsUrl = `data:text/javascript;base64,${Buffer.from(
  `export * from ${JSON.stringify(workspaceHostUrl)}; export function nextCommand() { return new Promise(() => {}); }`,
  'utf8',
).toString('base64')}`;

function nativeWorkspaceHooks() {
  return registerHooks({
    resolve(id, context, next) {
      if (['herdr', 'gpui-base', 'gpui-kit'].includes(id) &&
          context.parentURL?.startsWith(new URL('./app/mods/', import.meta.url).href)) {
        const url = id === 'herdr' ? workspaceHostWithCommandsUrl : workspaceHostUrl;
        return { url, shortCircuit: true };
      }
      return next(id, context);
    },
  });
}
const native = nativeWorkspaceHooks();
const [{ default: Tabs, NavigationHistory }, { default: Status }, { default: FactoryMap }, { default: TaskCard }, links] =
  await Promise.all([
    ...['df-tabs', 'df-status', 'factory-map', 'task-card'].map(name => import(`./app/mods/${name}/main.js`)),
    import('./app/mods/remote-links/link.js'),
  ]).finally(() => native.deregister());

async function importWorkspaceMod(name, entry = 'main.js') {
  const hooks = nativeWorkspaceHooks();
  try {
    return await import(`./app/mods/${name}/${entry}`);
  } finally {
    hooks.deregister();
  }
}

function workspace() {
  host.shared.clear();
  host.actions.length = 0;
  host.afterRun = null;
  host.tabSeq = 0;
  host.execCalls = [];
  host.execImpl = null;
  host.machines = null;
  host.panes = null;
  host.terminals = null;
  host.notifications = null;
  host.props = null;
  host.knownAgents = null;
  host.scrollHandles = [];
  host.spaces = [
    { id: 'control', name: 'CTO', active: true, tabs: [{ id: 'map', name: 'Factory Map', active: true }] },
    { id: 'project', name: 'Darkfactory', machine: 'cloud-worker', tabs: [
      { id: 'shell', name: 'Editor', active: true }, { id: 'worker', name: 'DF #42' },
      { id: 'critic', name: 'L2 #42' }, { id: 'other', name: 'DF #421' },
    ] },
  ];
}

const nodes = el => typeof el === 'object' ? [el, ...el.kids.flatMap(nodes)] : [];
const byId = (el, id) => nodes(el).find(node => node.key === id);
const textOf = el => typeof el === 'object' ? el.kids.map(textOf).join(' ') : String(el);
const click = node => node.events.on_click({}, { notify() {}, stop_propagation() {} });
const spawnCx = (tasks = []) => ({
  notify() {},
  stop_propagation() {},
  spawn(fn) {
    const child = { notify() {}, sleep: async () => {} };
    const task = Promise.resolve(fn(child));
    tasks.push(task);
    return task;
  },
});
const clickWithSpawn = (node, cx = spawnCx()) => node.events.on_click({}, cx);
const viewCx = (tasks = []) => Object.assign(spawnCx(tasks), {
  focus_handle: () => ({ focus() {} }),
  timer: { every() {} },
  write_to_clipboard() {},
});
const initWorkspaceView = async view => {
  const tasks = [];
  view.init?.({}, viewCx(tasks));
  await Promise.all(tasks);
};
const activateRow = async node => {
  const tasks = [];
  const cx = spawnCx(tasks);
  if (typeof node.events.on_click === 'function') clickWithSpawn(node, cx);
  else {
    node.events['on_mouse_down:left']?.({}, cx);
    node.events['on_mouse_up:left']?.({}, cx);
  }
  await Promise.all(tasks);
};
const stubRaster = t => {
  const originalStroke = PathBuilder.stroke;
  const originalFill = PathBuilder.fill;
  const originalWindow = globalThis.window;
  PathBuilder.stroke = () => div();
  PathBuilder.fill = () => div();
  globalThis.window = { paint_path: () => div() };
  t.after(() => {
    PathBuilder.stroke = originalStroke;
    PathBuilder.fill = originalFill;
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  });
};
const darkfactoryRun = () => ({ ...liveTree, worker: { model: 'worker-model', branch: 'worker-branch' }, slot: { ...liveTree.slot, attemptId: 'a' } });
const darkfactorySnap = () => ({
  boardStatus: { ok: true },
  boardExplorer: { projects: [{ id: 'darkfactory', lanes: {
    running: [{ id: '42', channel: 'darkfactory', state: 'claimed', title: 'Live darkfactory card' }],
    ready: [], needsOwner: [], blocked: [], completed: [],
  } }] },
  activeTrees: [darkfactoryRun()],
});
const liveTree = {
  taskId: '42', repoId: 'darkfactory', channel: 'ideas', status: 'running',
  slot: { herdrSpaceId: 'project', phase: 'stages' }, stages: [{ kind: 'l2_critic', status: 'running' }],
};

const urlLink = raw => ({ kind: 'url', url: raw, raw });
const fileLink = raw => ({ kind: 'file', raw, path: raw });
const inspectSnap = () => {
  const snap = darkfactorySnap();
  snap.boardExplorer.projects[0].lanes.completed.push({
    id: '43', channel: 'darkfactory', state: 'done', title: 'Completed darkfactory card',
  });
  return snap;
};
const assertInspectRequest = id => {
  const request = host.shared.get('df.inspectTask');
  assert.deepEqual(Object.keys(request ?? {}).sort(), ['taskId', 'ts']);
  assert.equal(request.taskId, id);
  assert.ok(Number.isFinite(request.ts));
};
const assertPanelShown = () => assert.deepEqual(host.actions, [
  ['layout.select', { stack: 'panel-body', child: 'factory-map' }],
  ['layout.show', { id: 'panel' }],
]);
const renderInspectMap = (view, snap) => {
  view.snap = snap;
  view.render();
};
const runtimeLink = hex => fileLink(`/worker/df-42-${hex}`);
const runtimeTerminal = (patch = {}) => ({
  state: 'live',
  name: 'df-42-abcdef',
  address: 'cloud-worker/t7',
  labels: { 'darkfactory.task': '42', 'darkfactory.attempt': 'a' },
  ...patch,
});
const runtimeSnap = () => {
  const snap = darkfactorySnap();
  snap.activeTrees[0].worker.threadId = 'df-42-abcdef';
  snap.activeTrees[0].slot.attemptId = 'a';
  return snap;
};
const stubRuntimeSnapshotFetch = (t, getSnap) => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    assert.equal(String(url), '__DF_SNAPSHOT_URL__');
    assert.equal(options.method ?? 'GET', 'GET');
    calls.push({ url: String(url), method: options.method ?? 'GET' });
    return { ok: true, json: async () => getSnap() };
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  return calls;
};
const noTerminalOrExternalAction = () => {
  assert.equal(host.actions.some(([action]) => action === 'pane.focus'), false);
  assert.equal(host.actions.some(([action]) => action === 'terminal.keep'), false);
  assert.equal(host.actions.some(([action]) => action === 'terminal.open'), false);
  assert.equal(host.execCalls.length, 0);
};

test('task link parser accepts trusted task references and rejects unsafe lookalikes', async () => {
  const valid = [
    [urlLink('df://task/1'), { taskId: '1' }],
    [urlLink('df://task/12'), { taskId: '12' }],
    [urlLink('df://task/1234567'), { taskId: '1234567' }],
    [urlLink('http://127.0.0.1:44110/api/inspect/42'), { taskId: '42' }],
    [urlLink('http://localhost:44110/api/attempt-artifacts/42'), { taskId: '42' }],
    [urlLink('__DF_CONTROL_ROOM_URL__/task/42'), { taskId: '42' }],
    [urlLink('/task/42'), { taskId: '42' }],
    [urlLink('/api/inspect/42'), { taskId: '42' }],
    [{ kind: 'file', raw: '/state/checks-42-abc.log' }, { taskId: '42' }],
    [{ kind: 'file', path: '/state/field-inputs-42-fixture-1.json' }, { taskId: '42' }],
    [fileLink('/state/task_42'), { taskId: '42' }],
    [runtimeLink('abcdef'), { taskId: '42', runtime: 'df-42-abcdef' }],
    [runtimeLink('aAbBcC'), { taskId: '42', runtime: 'df-42-aAbBcC' }],
    [runtimeLink('abcdef123456'), { taskId: '42', runtime: 'df-42-abcdef123456' }],
    ['#123', { taskId: '123' }],
    ['#1234', { taskId: '1234' }],
    ['#12345', { taskId: '12345' }],
    ['#1234567', { taskId: '1234567' }],
  ];
  for (const [input, expected] of valid) {
    assert.deepEqual(links.parseTaskLink(input), expected, JSON.stringify(input));
  }

  const invalid = [
    urlLink('df://task/12345678'),
    urlLink('df://task/abc'),
    urlLink('df://task/42x'),
    urlLink('https://evil.example/task/42'),
    urlLink('http://127.0.0.1:44110.evil.example/api/inspect/42'),
    urlLink('http://evil.example/?next=http://127.0.0.1:44110/api/inspect/42'),
    urlLink('/x/task/42'),
    urlLink('/api/inspect/42/extra'),
    fileLink('/tmp/echo$(id)/checks-42-abc.log'),
    fileLink('/tmp/checks-42-abc.log;rm -rf /'),
    fileLink('/tmp/checks-42-abc.log\nrm -rf /'),
    runtimeLink('abcde'), runtimeLink('abcdef1234567'), runtimeLink('ghijkl'),
    { kind: 'image', raw: 'df://task/42' },
    '#12', '#12345678', '#141416', '#ff00aa',
    'df://task/42\n', 'df://task/42\x00', null, undefined,
  ];
  for (const input of invalid) assert.equal(links.parseTaskLink(input), null, JSON.stringify(input));

  const manifest = JSON.parse(await readFile(fileURLToPath(new URL('./app/mods/remote-links/mod.json', import.meta.url)), 'utf8'));
  const matches = (kind, raw) => manifest.link_handlers?.some(rule =>
    rule.kind === kind && new RegExp(rule.pattern).test(raw));
  for (const raw of [
    'df://task/42',
    'df://task/',
    'http://127.0.0.1:44110/api/inspect/42',
    'http://localhost:44110/api/attempt-artifacts/42',
  ]) assert.ok(matches('url', raw), `manifest URL rule misses ${raw}`);
  for (const raw of [
    '/state/checks-42-abc.log',
    '/state/field-inputs-42-fixture-1.json',
    '/state/task_42',
    '/worker/df-42-abcdef',
    '/task/42',
    '/api/inspect/42',
  ]) assert.ok(matches('file', raw), `manifest file rule misses ${raw}`);
});

test('task link malformed clicks never fall through to shell openers', async () => {
  for (const [label, link] of [
    ['malformed df URL', urlLink('df://task/42x')],
    ['shell metacharacters in directory', fileLink('/tmp/echo$(id)/checks-42-abc.log')],
    ['shell metacharacters in suffix', fileLink('/tmp/checks-42-abc.log;rm -rf /')],
    ['encoded shell metacharacters', fileLink('/tmp/checks-42-abc.log%3brm')],
    ['metacharacters with nonnumeric reserved basename', fileLink('/tmp/checks-abc-report;rm')],
    ['shell metacharacters in a hashtag', fileLink('#42;rm')],
    ['conflicting raw and path fields', { kind: 'file', raw: '/state/checks-42-safe.log', path: '/tmp/checks-42-safe.log;rm -rf /' }],
  ]) {
    workspace();
    assert.equal(await links.handleLink({ link, source: { machine: 'cloud-worker' } }), 'handled', label);
    assert.equal(host.execCalls.length, 0, label);
  }

  for (const raw of ['#ff00aa', '#141416', '#123456']) {
    workspace();
    assert.equal(await links.handleLink({ link: fileLink(raw), source: { machine: 'cloud-worker' } }), 'pass', raw);
    assert.equal(host.execCalls.length, 0, raw);
  }

  workspace();
  const unrelatedUrl = 'https://example.test/checks-42-report?view=short';
  host.execImpl = async () => ({ code: 0 });
  assert.equal(await links.handleLink({ link: urlLink(unrelatedUrl), source: {} }), 'handled');
  assert.equal(host.execCalls.length, 1, 'ordinary URLs with query syntax keep the original opener');
  assert.equal(host.execCalls[0][1].at(-1), unrelatedUrl);
});

test('task link handoff selects exact active and completed tasks in factory map', async t => {
  for (const id of ['42', '43']) {
    workspace();
    const raw = `df://task/${id}`;
    const link = id === '43' ? { kind: 'file', raw, path: null } : urlLink(raw);
    assert.equal(await links.handleLink({ link, source: {} }), 'handled');
    assertInspectRequest(id);
    assertPanelShown();
    assert.equal(host.execCalls.length, 0);

    const view = new FactoryMap();
    view.init();
    t.mock.method(view, 'renderMapView', () => div());
    renderInspectMap(view, inspectSnap());
    assert.equal(view.selectedRunId, id);
    assert.equal(view.channelFilter, 'darkfactory');
    assert.equal(view.tab, 'map');
    assert.equal(view.forceFullMap, true);
    assert.equal(view.selectedRun()?.taskId, id);

    const manual = id === '42' ? '43' : '42';
    view.selectedRunId = manual;
    view.render();
    assert.equal(view.selectedRunId, manual, 're-render must not replay a consumed inspect event');
  }
});

test('task link handoff can wait for a not-yet-loaded factory map snapshot', async () => {
  workspace();
  assert.equal(await links.handleLink({ link: urlLink('df://task/42'), source: {} }), 'handled');
  const view = new FactoryMap();
  view.init();
  view.renderMapView = () => div();
  renderInspectMap(view, null);
  renderInspectMap(view, darkfactorySnap());
  assert.equal(view.selectedRunId, '42');
  assert.equal(view.selectedRun()?.taskId, '42');
});

test('task link handoff warns and never selects missing ambiguous or unreachable tasks', async () => {
  const ambiguousSnap = inspectSnap();
  ambiguousSnap.boardExplorer.projects.push({ id: 'optimization', lanes: {
    running: [{ id: '42', channel: 'optimization', state: 'claimed', title: 'Foreign duplicate' }],
    ready: [], needsOwner: [], blocked: [], completed: [],
  } });
  for (const [label, id, snap, error] of [
    ['missing', '99', inspectSnap(), null],
    ['ambiguous duplicate across another project', '42', ambiguousSnap, null],
    ['snapshot unreachable', '42', null, 'Snapshot unreachable'],
  ]) {
    workspace();
    assert.equal(await links.handleLink({ link: urlLink(`df://task/${id}`), source: {} }), 'handled', label);
    const view = new FactoryMap();
    view.init();
    view.renderMapView = () => div();
    view.error = error;
    renderInspectMap(view, snap);
    assert.ok((host.notifications ?? []).some(notice => notice?.level === 'warning'), label);
    assert.equal(view.selectedRunId, null, label);
    assert.equal(host.execCalls.length, 0, label);
  }
});

test('task link explicit runtime focuses the exact live hc terminal without external ops', async t => {
  workspace();
  const snap = runtimeSnap();
  const calls = stubRuntimeSnapshotFetch(t, () => snap);
  host.terminals = [runtimeTerminal()];
  host.panes = [{ terminal: 'cloud-worker/t7', pane: 'cloud-worker/p2' }];
  assert.equal(await links.handleLink({ link: runtimeLink('abcdef'), source: {} }), 'handled');
  assert.deepEqual(calls, [{ url: '__DF_SNAPSHOT_URL__', method: 'GET' }]);
  assert.deepEqual(host.actions.filter(([action]) => action === 'pane.focus'), [
    ['pane.focus', { terminal: 'cloud-worker/t7' }],
  ]);
  assert.equal(host.actions.some(([action]) => action === 'terminal.keep'), false);
  assert.equal(host.execCalls.length, 0);
});

test('task link explicit runtime keeps a detached exact live terminal by address', async t => {
  workspace();
  const snap = runtimeSnap();
  stubRuntimeSnapshotFetch(t, () => snap);
  host.terminals = [runtimeTerminal()];
  host.panes = [];
  assert.equal(await links.handleLink({ link: runtimeLink('abcdef'), source: {} }), 'handled');
  assert.deepEqual(host.actions.filter(([action]) => action === 'terminal.keep'), [
    ['terminal.keep', { terminal: 'cloud-worker/t7' }],
  ]);
  assert.equal(host.actions.some(([action]) => action === 'pane.focus'), false);
  assert.equal(host.execCalls.length, 0);
});

test('task link explicit runtime resolves a qualified remote Space from an unqualified pin', async t => {
  const snap = runtimeSnap();
  stubRuntimeSnapshotFetch(t, () => snap);
  for (const spaceLabel of ['project', 'cloud-worker/project']) {
    workspace();
    host.spaces = [
      { id: 'control', active: true, tabs: [] },
      { id: 'cloud-worker/project', machine: 'cloud-worker', tabs: [] },
    ];
    const terminal = runtimeTerminal();
    terminal.labels['herdr.space'] = spaceLabel;
    host.terminals = [terminal];
    host.panes = [{ terminal: 'cloud-worker/t7', pane: 'cloud-worker/p2' }];
    assert.equal(await links.handleLink({ link: runtimeLink('abcdef'), source: {} }), 'handled', spaceLabel);
    assert.deepEqual(host.actions.filter(([action]) => action === 'pane.focus'), [
      ['pane.focus', { terminal: 'cloud-worker/t7' }],
    ], spaceLabel);
    assert.equal(host.execCalls.length, 0, spaceLabel);
  }
});

test('task link explicit runtime fails closed on ambiguous space or malformed repo pin and labels', async t => {
  let snap = runtimeSnap();
  stubRuntimeSnapshotFetch(t, () => snap);
  for (const [label, configure] of [
    ['ambiguous unqualified Space id', () => {
      host.spaces = [
        { id: 'cloud-worker/project', machine: 'cloud-worker', tabs: [] },
        { id: 'other-machine/project', machine: 'other-machine', tabs: [] },
      ];
    }],
    ['explicit Space repo mismatch', () => { host.spaces[1].repoId = 'optimization'; }],
    ['slot and snapshot repo conflict', treeSnap => { treeSnap.activeTrees[0].slot.repoId = 'optimization'; }],
    ['malformed snapshot repo evidence', treeSnap => { treeSnap.activeTrees[0].repoId = ['darkfactory']; }],
    ['array Space pin', treeSnap => { treeSnap.activeTrees[0].slot.herdrSpaceId = ['project']; }],
    ['numeric Space pin', treeSnap => { treeSnap.activeTrees[0].slot.herdrSpaceId = 42; }],
    ['numeric terminal task label', (_treeSnap, terminal) => { terminal.labels['darkfactory.task'] = 42; }],
    ['array terminal attempt label', (_treeSnap, terminal) => { terminal.labels['darkfactory.attempt'] = ['a']; }],
  ]) {
    workspace();
    snap = runtimeSnap();
    const terminal = runtimeTerminal();
    host.terminals = [terminal];
    host.panes = [];
    configure(snap, terminal);
    assert.equal(await links.handleLink({ link: runtimeLink('abcdef'), source: {} }), 'handled', label);
    noTerminalOrExternalAction();
    assert.equal(host.shared.get('df.inspectTask')?.taskId, '42', label);
    assertPanelShown();
  }
});

test('task link explicit runtime treats HTTP null or malformed snapshots as offline', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  for (const [label, response] of [
    ['HTTP error', { ok: false, status: 503 }],
    ['null snapshot', { ok: true, json: async () => null }],
    ['malformed snapshot', { ok: true, json: async () => ({ activeTrees: null }) }],
  ]) {
    workspace();
    globalThis.fetch = async () => response;
    host.terminals = [runtimeTerminal()];
    host.panes = [{ terminal: 'cloud-worker/t7', pane: 'cloud-worker/p2' }];
    assert.equal(await links.handleLink({ link: runtimeLink('abcdef'), source: {} }), 'handled', label);
    assert.ok((host.notifications ?? []).some(notice =>
      notice?.level === 'warning' && /offline/i.test(notice.body ?? '')), label);
    assert.equal(host.shared.get('df.inspectTask'), undefined, label);
    assert.equal(host.actions.length, 0, label);
    assert.equal(host.execCalls.length, 0, label);
  }
});

test('task link explicit runtime falls back to the task map unless terminal identity is exact and unique', async t => {
  let snap = runtimeSnap();
  stubRuntimeSnapshotFetch(t, () => snap);
  const exact = runtimeTerminal();
  for (const [label, terminals, mutate] of [
    ['mismatched attempt', [{ ...exact, labels: { ...exact.labels, 'darkfactory.attempt': 'b' } }], null],
    ['mismatched name', [{ ...exact, name: 'df-42-other' }], null],
    ['non-live terminal', [{ ...exact, state: 'exited' }], null],
    ['multiple matching terminals', [exact, { ...exact, address: 'cloud-worker/t8' }], null],
    ['stale worker thread', [exact], treeSnap => { treeSnap.activeTrees[0].worker.threadId = 'df-42-deadbeef'; }],
  ]) {
    workspace();
    snap = runtimeSnap();
    mutate?.(snap);
    host.terminals = terminals;
    host.panes = [];
    assert.equal(await links.handleLink({ link: runtimeLink('abcdef'), source: {} }), 'handled', label);
    noTerminalOrExternalAction();
    assert.equal(host.shared.get('df.inspectTask')?.taskId, '42', label);
    assertPanelShown();
    const view = new FactoryMap();
    view.init();
    view.renderMapView = () => div();
    renderInspectMap(view, snap);
    assert.equal(view.selectedRun()?.taskId, '42', `${label} falls back to the same task map row`);
  }
});

test('task link inspect event resets a pinned native card once without executing render-time work', () => {
  workspace();
  host.props = { id: '42' };
  host.shared.set('df.inspectTask', { taskId: '42', ts: Date.now() });
  const card = new TaskCard();
  card.init();
  card.detail = { text: '# Specification\n\nPinned card body' };
  card.loading = false;
  card.showRaw = true;
  card.render();
  assert.equal(card.showRaw, false);
  const scroll = host.scrollHandles.at(-1);
  assert.ok(scroll, 'native card must own a ScrollHandle');
  assert.equal(scroll.calls.length, 1);

  card.showRaw = true;
  card.render();
  assert.equal(card.showRaw, true, 'same inspect event must not erase the user mode again');
  assert.equal(scroll.calls.length, 1);

  host.shared.set('df.inspectTask', { taskId: '43', ts: Date.now() + 1 });
  card.render();
  assert.equal(card.taskId, '42');
  assert.equal(card.showRaw, true, 'unrelated inspect event must not change mode');
  assert.equal(scroll.calls.length, 1);
  assert.equal(host.execCalls.length, 0);
});

test('checkpoint appears with age in docked and fullscreen active cards and only the exact native tab tooltip', async t => {
  workspace();
  stubRaster(t);
  host.spaces[0].active = false; host.spaces[1].active = true;
  const view = new FactoryMap(); view.init();
  const snap = darkfactorySnap(), now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const checkpoint = { text: 'Inspecting a test', source: 'worker', phase: 'working', updatedAt: new Date(now - 17000).toISOString() };
  snap.activeTrees[0].slot.phase = 'working';
  snap.activeTrees[0].checkpoint = checkpoint;
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => snap }));
  t.mock.method(view, 'dotGrid', () => div());
  view.size = { width: 430, height: 550 };
  await view.refresh();
  for (const expanded of [false, true]) {
    view.expanded = expanded;
    view.showProject('darkfactory');
    const card = textOf(view.renderMapView({}));
    assert.match(card, /Inspecting a test/);
    assert.match(card, /\b17s\b/);
    assert.match(textOf(byId(view.renderBoardView({}), 'board-task-darkfactory-42')), /Inspecting a test/);
  }
  const tabs = new Tabs(); tabs.init();
  assert.match(tabs.checkpointTooltip(host.spaces[1], host.spaces[1].tabs[1]), /Inspecting a test/);
  assert.ok(!tabs.checkpointTooltip(host.spaces[0], host.spaces[1].tabs[1]));
  assert.ok(!tabs.checkpointTooltip(host.spaces[1], host.spaces[1].tabs[3]));
});

test('workspace v2: history is bounded, per Space, and branches only on new navigation', () => {
  const history = new NavigationHistory();
  assert.equal(history.goBack(), null);
  const a = { spaceId: 'a', tabId: 'same' }, b = { spaceId: 'b', tabId: 'same' };
  history.push(a); history.push({ ...a }); history.push(b);
  assert.deepEqual(history.goBack(), a);
  assert.equal(history.goBack(), null);
  history.push({ ...a }); // The replayed tab is observed again by render().
  assert.deepEqual(history.goForward(), b);
  history.goBack();
  history.push({ spaceId: 'a', tabId: 'new' });
  assert.equal(history.goForward(), null);
  for (let i = 0; i < 25; i++) history.push({ spaceId: 'a', tabId: String(i) });
  for (let i = 23; i >= 5; i--) assert.deepEqual(history.goBack(), { spaceId: 'a', tabId: String(i) });
  assert.equal(history.goBack(), null);
});

test('workspace v2: native worker/critic are click-only; arrows return to Map and replay the exact tab', () => {
  workspace();
  const tabs = new Tabs(); tabs.init();
  const map = new FactoryMap(); map.init();
  map.expanded = true;
  map.snap = { activeTrees: [liveTree] };
  const [control, project] = host.spaces;
  control.active = false; project.active = true;
  project.tabs[0].active = false; project.tabs[1].active = true;
  const bar = tabs.render();
  assert.ok(byId(bar, 'tab-shell'));
  assert.equal(byId(bar, 'tab-worker'), undefined, 'background focus is not a click');
  assert.equal(byId(bar, 'tab-critic'), undefined);
  project.tabs[0].active = true; project.tabs[1].active = false;
  control.active = true; project.active = false;
  tabs.render();

  for (const [nodeId, tabId] of [['worker', 'worker'], ['l2', 'critic']]) {
    const graph = map.buildPipelineData();
    const drawer = map.renderDrawer({}, graph.nodes.find(n => n.id === nodeId), null);
    const link = nodes(drawer).find(n => n.events.on_click && textOf(n).includes(`Open ${tabId} tab`));
    assert.ok(link, `missing ${tabId} tab action on fullscreen Map`);
    click(link);
    assert.ok(project.active && project.tabs.find(t => t.id === tabId).active);
    const atProject = tabs.render();
    assert.ok(byId(atProject, `tab-${tabId}`));
    assert.equal(byId(atProject, 'tab-other'), undefined);
    const back = byId(atProject, 'nav-back');
    assert.equal(textOf(back), '←');
    click(back);
    assert.ok(control.active && control.tabs[0].active);
    const forward = byId(tabs.render(), 'nav-forward');
    assert.equal(textOf(forward), '→');
    click(forward);
    assert.ok(project.active && project.tabs.find(t => t.id === tabId).active);
    click(byId(tabs.render(), 'nav-back'));
    tabs.render();
  }
});

test('workspace v2: ordinary task tab hops do not insert the previous target tab into history', () => {
  workspace();
  const tabs = new Tabs(); tabs.init();
  const map = new FactoryMap(); map.init();
  const [control, project] = host.spaces;
  project.tabs.push({ id: 'task-43', name: '#43' });
  tabs.render();
  host.afterRun = () => tabs.render();
  map.openTaskTab({ id: '43', channel: 'darkfactory' });
  host.afterRun = null;
  assert.ok(project.active && project.tabs.find(t => t.id === 'task-43').active);

  const back = byId(tabs.render(), 'nav-back');
  click(back);
  assert.ok(control.active && control.tabs[0].active);
  const forward = byId(tabs.render(), 'nav-forward');
  click(forward);
  assert.ok(project.active && project.tabs.find(t => t.id === 'task-43').active);
});

test('workspace v2: status renders exactly host, live model/context, queue and quota/budget', () => {
  workspace();
  host.spaces[0].active = false; host.spaces[1].active = true;
  const status = new Status(); status.init();
  status.hub = { sessions: [
    { space: 'Darkfactory', host: 'another', ageSec: 0, model: 'foreign-model', ctxPct: 90 },
    { space: 'Darkfactory', host: 'cloud-worker', ageSec: 1, model: 'test-model', ctxPct: 0 },
  ], agyQuota: { windows: [{ label: 'Gemini 5h', remPct: 15 }] } };
  status.snap = { boardStatus: { ok: true }, running: [{}], queued: [{}, {}], needsOwner: [{}],
    finops: { estimatedMonthCostEur: 2.5 } };
  const segments = status.render().kids;
  assert.deepEqual(segments.map(n => n.key), ['df-host-pill', 'df-ctx-pill', 'df-board-pill', 'df-quota-pill']);
  assert.match(textOf(segments[0]), /cloud-worker/);
  assert.match(textOf(segments[1]), /test-model.*ctx 0%/);
  assert.match(textOf(segments[2]), /1 running.*2 queued.*1 owner/);
  assert.match(textOf(segments[3]), /15%.*2\.50/);
  status.hub.sessions.pop(); status.snap.boardStatus.ok = false;
  const missing = status.render().kids;
  assert.doesNotMatch(textOf(missing[1]), /foreign-model/);
  assert.match(textOf(missing[2]), /unavailable/i);

  const project = host.spaces[1];
  for (const tab of project.tabs) tab.active = tab.id === 'worker';
  const nativeTree = JSON.parse(JSON.stringify(liveTree));
  nativeTree.worker = { model: 'native-worker', contextPct: 12 };
  nativeTree.stages = [{ kind: 'l2_critic', status: 'running', model: 'native-critic' }];
  status.hub.sessions = [{ space: 'Darkfactory', host: 'cloud-worker', ageSec: 0, model: 'unrelated' },
    { tabId: 'other', taskId: '42', role: 'worker', space: 'Darkfactory', host: 'cloud-worker', ageSec: 0, model: 'wrong-tab' }];
  status.snap = { ...status.snap, activeTrees: [nativeTree] };
  const nativeCtx = textOf(status.render().kids[1]);
  assert.match(nativeCtx, /native-worker.*ctx 12%/);
  assert.doesNotMatch(nativeCtx, /unrelated/);

  nativeTree.slot = { ...nativeTree.slot, herdrSpaceId: 'foreign' };
  const foreignCtx = textOf(status.render().kids[1]);
  assert.doesNotMatch(foreignCtx, /native-worker|unrelated/);

  nativeTree.slot = { ...nativeTree.slot, herdrSpaceId: 'project' };
  for (const tab of project.tabs) tab.active = tab.id === 'critic';
  const criticCtx = textOf(status.render().kids[1]);
  assert.match(criticCtx, /native-critic · ctx —/);
  assert.doesNotMatch(criticCtx, /native-worker|ctx 12%|unrelated/);
});

test('workspace v2: 450px Pulse uses project run, queue and subscription data; 640px or fullscreen paints canvas', t => {
  workspace();
  host.spaces[0].active = false; host.spaces[1].active = true;
  host.shared.set('df.telemetry', { quotas: { providers: [
    { id: 'devin', label: 'Devin', status: 'ok', windows: [{ label: 'Weekly', remPct: 0 }] },
  ] } });
  const map = new FactoryMap(); map.init();
  const lanes = { ready: [{ id: '1' }, { id: '2' }], running: [{ id: '42' }], blocked: [{}], needsOwner: [] };
  map.snap = { activeTrees: [liveTree, { ...liveTree, repoId: 'optimization', taskId: 'foreign', slot: null }],
    boardStatus: { ok: true }, boardExplorer: { projects: [{ id: 'darkfactory', lanes }] } };
  const paint = t.mock.method(map, 'renderCanvasDag', () => div().id('test-canvas'));
  map.size = { width: 450, height: 500 };
  const panel = map.renderMapView({});
  assert.match(textOf(panel), /Project Pulse/);
  assert.match(textOf(panel), /#42.*L2 critic/i);
  const originalTree = map.snap.activeTrees[0];
  map.snap.activeTrees[0] = { ...liveTree, stages: [{ kind: 'arbiter', status: 'running' }] };
  assert.match(textOf(map.renderMapView({})), /#42.*arbiter/);
  map.snap.activeTrees[0] = originalTree;
  assert.doesNotMatch(textOf(panel), /foreign/);
  assert.match(textOf(panel), /2 ready.*1 blocked/);
  assert.match(textOf(panel), /Devin.*Weekly.*0%/i);
  const board = byId(panel, 'pulse-board');
  click(board); assert.equal(map.tab, 'board');
  assert.equal(paint.mock.callCount(), 0);
  let notifications = 0;
  panel.events.on_size_change({ width: 640, height: 448 }, { notify() { notifications++; } });
  assert.ok(notifications > 0);
  assert.ok(byId(map.renderMapView({}), 'test-canvas'));
  map.size.width = 450;
  map.expanded = true;
  assert.ok(byId(map.renderMapView({}), 'test-canvas'));
  map.expanded = false;
  map.snap.activeTrees.shift(); map.snap.boardStatus.ok = false;
  const stale = textOf(map.renderMapView({}));
  assert.doesNotMatch(stale, /foreign|2 ready/);
  assert.match(stale, /unavailable/i);
  map.snap.boardStatus.ok = true;
  delete lanes.blocked;
  const incomplete = textOf(map.renderMapView({}));
  assert.match(incomplete, /Queue unavailable/);
  assert.doesNotMatch(incomplete, /0 blocked/);
});

test('live evidence uses the slot attempt, not an older telemetry epoch or an unlabelled Board summary', async t => {
  workspace();
  const view = new FactoryMap(); view.init();
  view.channelFilter = 'darkfactory'; view.selectedRunId = '42';
  view.snap = {...darkfactorySnap(), running: [{task_id:'42', state:'claimed', labels:{}}]};
  host.shared.set('df.telemetry', {taskTelemetry:{tasks:[{repoId:'darkfactory',taskId:'42',epoch:1,attemptId:'prior',outcome:'hold'}]}});
  const artifact = {taskId:'42', attemptId:'a', epoch:2, checks:[{status:'pass',tail:'current tail'}]};
  t.mock.method(globalThis, 'fetch', async () => ({ok:true,json:async()=>artifact}));
  assert.equal(await view.loadEvidence(view.selectedRun()), artifact);
  view.snap.running[0].labels.repo_id = 'optimization';
  assert.equal(view.evidenceIdentity(view.selectedRun()), null);
});

test('semantic map: wrong artifact task or attempt is suppressed', async t => {
  workspace();
  const mapInstance = new FactoryMap();
  mapInstance.init();
  mapInstance.channelFilter = 'darkfactory';
  mapInstance.snap = darkfactorySnap();
  mapInstance.selectedRunId = '42';
  const artifacts = [
    { taskId: '43', attemptId: 'a' },
    { taskId: '42', attemptId: 'wrong-attempt' },
  ];
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => artifacts.shift() }));
  for (const expected of ['wrong task', 'wrong attempt']) {
    const result = await mapInstance.loadEvidence(darkfactoryRun());
    assert.equal(result, null, expected);
    assert.equal(mapInstance.evidence, null, expected);
    assert.equal(mapInstance.evidenceStatus, 'mismatch', expected);
  }
});

test('semantic map: out-of-order artifact response is discarded after portfolio navigation', async t => {
  workspace();
  const mapInstance = new FactoryMap();
  mapInstance.init();
  mapInstance.channelFilter = 'darkfactory';
  mapInstance.snap = darkfactorySnap();
  let release;
  t.mock.method(globalThis, 'fetch', async () => new Promise(resolve => { release = resolve; }));
  const tasks = [];
  mapInstance.selectStage('l1', spawnCx(tasks), darkfactoryRun());
  assert.equal(mapInstance.evidenceStatus, 'loading');
  mapInstance.showPortfolio(spawnCx());
  release({ ok: true, json: async () => ({ taskId: '42', attemptId: 'a', checks: [{ tail: 'stale tail' }] }) });
  await Promise.all(tasks);
  assert.equal(mapInstance.evidence, null);
  assert.equal(mapInstance.evidenceKey, null);
  assert.equal(mapInstance.evidenceStatus, 'none');
});

test('semantic map: crossing zoom into level2 selects worker and renders artifact inline', async t => {
  workspace();
  stubRaster(t);
  const mapInstance = new FactoryMap();
  mapInstance.init();
  t.mock.method(mapInstance, 'dotGrid', () => div());
  mapInstance.expanded = true;
  mapInstance.size = { width: 1250, height: 800 };
  mapInstance.snap = darkfactorySnap();
  mapInstance.showProject('darkfactory');
  const sha = 'a'.repeat(40);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method });
    return { ok: true, json: async () => ({ taskId: '42', attemptId: 'a', sha }) };
  });
  const tasks = [];
  mapInstance.setZoomSemantic(1.2, spawnCx(tasks));
  await Promise.all(tasks);
  assert.equal(mapInstance.selectedStage, 'worker');
  assert.equal(mapInstance.evidenceStatus, 'ready');
  assert.deepEqual(calls, [{ url: '__DF_CONTROL_ROOM_URL__/api/attempt-artifacts/42', method: 'GET' }]);
  const rendered = textOf(mapInstance.renderMapView({}));
  assert.match(rendered, new RegExp(sha));
  assert.match(rendered, /worker-branch/);
  assert.match(rendered, /worker-model/);

  mapInstance.setZoomSemantic(0.6, spawnCx());
  const portfolio = mapInstance.renderMapView({});
  assert.equal(nodes(portfolio).filter(node => /^project-/.test(String(node.key ?? ''))).length, 6);
  assert.equal(byId(portfolio, 'card-l1'), undefined);
  mapInstance.setZoomSemantic(0.7, spawnCx());
  assert.equal(mapInstance.channelFilter, 'darkfactory');
  assert.ok(byId(mapInstance.renderMapView({}), 'card-l1'));
});

test('worker diff: late responses and candidate SHA changes never expose stale content', async t => {
  workspace();
  stubRaster(t);
  const projectSpace = host.spaces.find(space => space.id === 'project');
  projectSpace.folder = '/repo/darkfactory';
  const mapInstance = new FactoryMap();
  mapInstance.init();
  t.mock.method(mapInstance, 'dotGrid', () => div());
  mapInstance.expanded = true;
  mapInstance.size = { width: 1250, height: 800 };
  mapInstance.channelFilter = 'darkfactory';
  const run42 = darkfactoryRun();
  const run43 = { ...darkfactoryRun(), taskId: '43', slot: { ...darkfactoryRun().slot, attemptId: 'b' } };
  mapInstance.snap = {
    ...darkfactorySnap(),
    activeTrees: [run42, run43],
  };
  mapInstance.selectedRunId = '42';
  mapInstance.selectedStage = 'worker';
  mapInstance.zoom = 1.2;
  const sha1 = 'c'.repeat(40);
  const sha2 = 'd'.repeat(40);
  mapInstance.evidence = { taskId: '42', attemptId: 'a', sha: sha1 };
  mapInstance.evidenceKey = mapInstance.evidenceIdentity(run42).key;
  mapInstance.evidenceStatus = 'ready';

  let releaseExec;
  host.execImpl = () => new Promise(resolve => { releaseExec = resolve; });
  const button = byId(mapInstance.renderMapView({}), 'show-worker-diff');
  assert.ok(button);
  const tasks = [];
  clickWithSpawn(button, spawnCx(tasks));
  assert.equal(host.execCalls.length, 1);
  mapInstance.zoom = 0.8;
  mapInstance.selectTask('43', spawnCx());
  releaseExec({ code: 0, stdout: 'stale diff content' });
  await Promise.all(tasks);
  assert.equal(mapInstance.workerDiff, null);
  assert.equal(mapInstance.workerDiffStatus, 'none');
  assert.equal(mapInstance.workerDiffKey, null);

  mapInstance.selectedRunId = '42';
  mapInstance.evidence = { taskId: '42', attemptId: 'a', sha: sha1 };
  mapInstance.evidenceKey = mapInstance.evidenceIdentity(run42).key;
  mapInstance.evidenceStatus = 'ready';
  mapInstance.workerDiffKey = mapInstance.workerDiffKeyFor(mapInstance.evidenceIdentity(run42), mapInstance.evidence);
  mapInstance.workerDiff = 'old candidate diff';
  mapInstance.workerDiffStatus = 'ready';
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ taskId: '42', attemptId: 'a', sha: sha2 }) }));
  await mapInstance.loadEvidence(run42);
  assert.equal(mapInstance.evidenceStatus, 'ready');
  assert.equal(mapInstance.workerDiff, null);
  assert.equal(mapInstance.workerDiffStatus, 'none');
  assert.doesNotMatch(textOf(mapInstance.renderMapView({})), /old candidate diff/);
});

test('ownership: unknown or conflicting explicit owners produce no evidence or exact route', async t => {
  for (const tree of [
    { ...liveTree, repoId: 'unknown', channel: 'darkfactory' },
    { ...liveTree, repoId: 'optimization', channel: 'darkfactory', slot: { ...liveTree.slot, repo_id: 'darkfactory' } },
  ]) {
    workspace();
    const mapInstance = new FactoryMap();
    mapInstance.init();
    mapInstance.channelFilter = 'darkfactory';
    mapInstance.snap = {
      ...darkfactorySnap(),
      activeTrees: [tree],
    };
    const boardOnly = mapInstance.availableRuns().find(run => String(run.taskId) === '42');
    assert.ok(boardOnly, 'canonical Board row remains visible');
    assert.equal(mapInstance.evidenceIdentity(boardOnly), null);
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (...args) => { calls.push(args); return { ok: true, json: async () => ({ taskId: '42' }) }; });
    assert.equal(await mapInstance.loadEvidence(boardOnly), null);
    assert.equal(mapInstance.evidenceStatus, 'unavailable');
    assert.equal(calls.length, 0);
    assert.equal(mapInstance.inspectStage('42', 'all', 'darkfactory'), false);
    assert.equal(mapInstance.taskCardTarget({ id: '42', repoId: tree.repoId, channel: 'darkfactory' }), null);
  }
});

test('card routing: sleeping exact worker uses unique CTO preview; ambiguous spaces do not route', () => {
  workspace();
  host.machines = [{ name: 'cloud-worker', layout: 'idle' }];
  const projectSpace = host.spaces.find(space => space.id === 'project');
  projectSpace.folder = '/repo/darkfactory';
  const mapInstance = new FactoryMap();
  mapInstance.init();
  mapInstance.openTaskTab({ id: '42', channel: 'darkfactory', title: 'Route me' });
  const created = host.actions.find(([action]) => action === 'tab.new');
  assert.ok(created);
  assert.equal(created[1].space, 'control');
  assert.equal(created[1].props.repoId, 'darkfactory');
  assert.equal(created[1].props.machine, 'cloud-worker');
  assert.equal(created[1].props.folder, '/repo/darkfactory');

  workspace();
  host.spaces.push({ id: 'cto-duplicate', name: 'CTO', tabs: [] });
  host.machines = [{ name: 'cloud-worker', layout: 'idle' }];
  const ambiguous = new FactoryMap();
  ambiguous.init();
  ambiguous.openTaskTab({ id: '42', channel: 'darkfactory' });
  assert.equal(host.actions.some(([action]) => action === 'tab.new'), false);

  workspace();
  host.spaces.push({ id: 'project-duplicate', name: 'Darkfactory duplicate', machine: 'cloud-worker', repoId: 'darkfactory', tabs: [] });
  const duplicate = new FactoryMap();
  duplicate.init();
  duplicate.openTaskTab({ id: '42', channel: 'darkfactory' });
  assert.equal(host.actions.some(([action]) => action === 'tab.new'), false);
});

test('raw log routing uses only the exact ready project worker space', () => {
  workspace();
  const mapInstance = new FactoryMap();
  mapInstance.init();
  mapInstance.snap = darkfactorySnap();
  assert.equal(mapInstance.inspectStage('42', 'worker', 'darkfactory'), true);
  const created = host.actions.find(([action]) => action === 'tab.new');
  assert.ok(created);
  assert.equal(created[1].space, 'project');
  assert.deepEqual(created[1].argv, ['__DF_WORKER_HOME__/.local/bin/df-inspect-stage', '42', 'worker']);

  workspace();
  host.machines = [{ name: 'cloud-worker', layout: 'idle' }];
  const sleeping = new FactoryMap();
  sleeping.init();
  sleeping.snap = darkfactorySnap();
  assert.equal(sleeping.inspectStage('42', 'worker', 'darkfactory'), false);
  assert.equal(host.actions.some(([action]) => action === 'tab.new'), false);
});

test('artifact evidence: both gates list genuine files and activity uses only the exact attempt', () => {
  workspace();
  const mapInstance = new FactoryMap();
  mapInstance.init();
  mapInstance.channelFilter = 'darkfactory';
  const run = darkfactoryRun();
  mapInstance.snap = {
    ...darkfactorySnap(),
    eventsTail: [
      { task_id: '42', attempt_id: 'wrong', kind: 'wrong-attempt', phase: 'worker', ts: 1 },
      { task_id: '42', attempt_id: 'a', kind: 'exact-attempt', phase: 'worker', ts: 2 },
      { task_id: '43', attempt_id: 'a', kind: 'wrong-task', phase: 'worker', ts: 3 },
    ],
  };
  const artifact = {
    taskId: '42',
    attemptId: 'a',
    tamper: { ok: false, reason: 'tree changed', violations: [null, { file: 'tampered.js', line: 4, summary: 'unexpected write' }] },
    scope_fence: { ok: false, reason: 'scope failed', violations: ['out/of/scope.js', null] },
    checks: [null, { file: 'gate.log', status: 'fail', tail: 'gate tail' }],
  };
  const tamperText = mapInstance.evidenceLines('tamper', artifact, run).join('\n');
  assert.match(tamperText, /tampered\.js:4 unexpected write/);
  assert.match(tamperText, /out\/of\/scope\.js/);
  assert.match(tamperText, /tree changed/);
  assert.match(tamperText, /scope failed/);
  const workerText = mapInstance.evidenceLines('worker', artifact, run).join('\n');
  assert.match(workerText, /exact-attempt/);
  assert.match(workerText, /worker-model/);
  assert.match(workerText, /worker-branch/);
  assert.doesNotMatch(workerText, /wrong-attempt|wrong-task/);
  assert.doesNotThrow(() => mapInstance.evidenceLines('l1', artifact, run));
});

test('artifact evidence redacts credentials and identities without hiding commit SHAs', () => {
  workspace();
  const mapInstance = new FactoryMap();
  mapInstance.init();
  mapInstance.channelFilter = 'darkfactory';
  const sha = 'e'.repeat(40);
  const artifact = {
    taskId: '42',
    attemptId: 'a',
    sha,
    checks: [{ file: 'gate.log', status: 'fail', tail: [
      'Authorization: Bearer super-secret-token',
      'password = spaced secret value',
      'contact owner@example.com or encoded%40example.com',
      'checkout /home/alice/repo',
      '-----BEGIN ' + 'PRIVATE KEY-----',
      'incomplete-key-material',
      sha,
    ].join('\n') }],
  };
  const text = mapInstance.evidenceLines('l1', artifact, darkfactoryRun()).join('\n');
  assert.doesNotMatch(text, /super-secret-token|spaced secret value|owner@example\.com|encoded%40example\.com|\/home\/alice|incomplete-key-material/);
  assert.match(text, /\[REDACTED\]|\[redacted-email\]|\[redacted-home\]/);
  assert.match(mapInstance.evidenceLines('worker', artifact, darkfactoryRun()).join('\n'), new RegExp(sha));
});

test('portfolio metrics distinguish measured zero from missing data', () => {
  workspace();
  const mapInstance = new FactoryMap();
  mapInstance.init();
  mapInstance.channelFilter = 'all';
  mapInstance.snap = {
    boardStatus: { ok: true },
  };
  host.shared.set('df.telemetry', { taskTelemetry: { projects: [
    { repoId: 'darkfactory', totalMs: 0, tokensIn: 0, tokensOut: 0 },
    { repoId: 'optimization' },
  ] } });
  const rendered = mapInstance.renderPortfolioView({});
  const dark = textOf(byId(rendered, 'project-darkfactory'));
  assert.match(dark, /0ms/);
  assert.match(dark, /0 tokens/);
  assert.match(dark, /live unavailable/);
  const optimization = textOf(byId(rendered, 'project-optimization'));
  assert.match(optimization, /time unavailable/);
  assert.match(optimization, /tokens unavailable/);
  assert.doesNotMatch(optimization, /0ms|0 tokens/);
  mapInstance.snap.activeTrees = [];
  assert.match(textOf(byId(mapInstance.renderPortfolioView({}), 'project-darkfactory')), /no live run/);
});

test('worker diff: explicit action uses validated SHA, exact project checkout and positional git preview', async t => {
  workspace();
  stubRaster(t);
  const projectSpace = host.spaces.find(space => space.id === 'project');
  projectSpace.folder = '/repo/darkfactory';
  const mapInstance = new FactoryMap();
  mapInstance.init();
  t.mock.method(mapInstance, 'dotGrid', () => div());
  mapInstance.expanded = true;
  mapInstance.size = { width: 1250, height: 800 };
  mapInstance.snap = darkfactorySnap();
  mapInstance.channelFilter = 'darkfactory';
  mapInstance.selectedRunId = '42';
  mapInstance.selectedStage = 'worker';
  mapInstance.zoom = 1.2;
  const run = darkfactoryRun();
  const sha = 'b'.repeat(40);
  mapInstance.evidence = { taskId: '42', attemptId: 'a', sha };
  mapInstance.evidenceKey = mapInstance.evidenceIdentity(run).key;
  mapInstance.evidenceStatus = 'ready';
  host.execImpl = async () => ({ code: 0, stdout: 'diff --git a/src/a.js b/src/a.js' });
  const button = byId(mapInstance.renderMapView({}), 'show-worker-diff');
  assert.ok(button);
  const tasks = [];
  clickWithSpawn(button, spawnCx(tasks));
  await Promise.all(tasks);
  assert.equal(host.execCalls.length, 1);
  assert.equal(host.execCalls[0][0], 'bash');
  assert.equal(host.execCalls[0][1][0], '-c');
  assert.equal(host.execCalls[0][1][2], 'git-preview');
  assert.equal(host.execCalls[0][1][3], sha);
  assert.equal(host.execCalls[0][2].on, 'cloud-worker');
  assert.equal(host.execCalls[0][2].cwd, '/repo/darkfactory');
  assert.equal(host.execCalls[0][2].timeout, 4000);
  assert.match(textOf(mapInstance.renderMapView({})), /diff --git a\/src\/a\.js/);
});

test('machines: stale or unknown worker VM state exposes no wake or sleep action', t => {
  const now = Date.parse('2026-11-24T12:00:00Z');
  t.mock.method(Date, 'now', () => now);
  workspace();
  host.machines = [{ name: 'cloud-worker', layout: 'idle' }];
  host.shared.set('df.telemetry', { quotas: { providers: [] }, liveHosts: [{ host: 'cloud-worker', live: false }] });
  const mapInstance = new FactoryMap();
  mapInstance.init();
  mapInstance.snap = {
    ts: new Date(Date.now() - 30000).toISOString(),
    boardStatus: { ok: true }, slots: [], running: [], activeTrees: [],
    finops: { computeVms: [{ id: 'cloud-bb-worker', state: 'stopped', source: 'metered', usageUpdatedAt: new Date(now).toISOString() }], computeQuotas: [], cloudCredits: [] },
    fleetTelemetry: { hosts: [] },
  };
  const rendered = mapInstance.renderFleetView({});
  assert.equal(byId(rendered, 'wake-cloud-worker'), undefined);
  assert.equal(byId(rendered, 'sleep-cloud-worker'), undefined);
  assert.match(textOf(rendered), /stale\/unknown/);
  mapInstance.snap.ts = new Date(now).toISOString();
  const vm = mapInstance.snap.finops.computeVms[0];
  vm.source = 'static';
  const staticRendered = mapInstance.renderFleetView({});
  assert.equal(byId(staticRendered, 'wake-cloud-worker'), undefined);
  assert.equal(byId(staticRendered, 'sleep-cloud-worker'), undefined);
  vm.source = 'metered';
  for (const age of [60_000, 120_000]) {
    vm.usageUpdatedAt = new Date(now - age).toISOString();
    assert.ok(byId(mapInstance.renderFleetView({}), 'wake-cloud-worker'), `sample age ${age}ms`);
  }
  vm.usageUpdatedAt = new Date(now - 120_001).toISOString();
  const staleVmRendered = mapInstance.renderFleetView({});
  assert.equal(byId(staleVmRendered, 'wake-cloud-worker'), undefined);
  assert.equal(byId(staleVmRendered, 'sleep-cloud-worker'), undefined);
});

test('machines: wake uses fixed cloud-brain helper only for fresh stopped worker state', async () => {
  workspace();
  host.machines = [{ name: 'cloud-worker', layout: 'idle' }];
  host.execImpl = async () => ({ code: 0 });
  host.shared.set('df.telemetry', { quotas: { providers: [] }, liveHosts: [{ host: 'cloud-worker', live: false }] });
  const mapInstance = new FactoryMap();
  mapInstance.init();
  mapInstance.snap = {
    ts: new Date().toISOString(),
    boardStatus: { ok: true }, slots: [], running: [], activeTrees: [],
    finops: { computeVms: [{ id: 'cloud-bb-worker', state: 'stopped', source: 'metered', usageUpdatedAt: new Date().toISOString() }], computeQuotas: [], cloudCredits: [] },
    fleetTelemetry: { hosts: [] },
  };
  const wake = byId(mapInstance.renderFleetView({}), 'wake-cloud-worker');
  assert.ok(wake);
  const tasks = [];
  clickWithSpawn(wake, spawnCx(tasks));
  await Promise.all(tasks);
  assert.equal(host.execCalls.length, 1);
  assert.equal(host.execCalls[0][0], '__DF_WORKER_HOME__/.local/bin/df-wake-worker');
  assert.deepEqual(host.execCalls[0][1], []);
  assert.equal(host.execCalls[0][2].on, 'cloud-brain');
});

test('machines: sleep requires confirmation, rechecks idle fresh state and uses graceful guest poweroff', async () => {
  workspace();
  host.execImpl = async () => ({ code: 0 });
  host.shared.set('df.telemetry', { quotas: { providers: [] }, liveHosts: [{ host: 'cloud-worker', live: true }] });
  const mapInstance = new FactoryMap();
  mapInstance.init();
  mapInstance.snap = {
    ts: new Date().toISOString(),
    boardStatus: { ok: true }, slots: [], running: [], activeTrees: [],
    finops: { computeVms: [{ id: 'cloud-bb-worker', state: 'running', source: 'metered', usageUpdatedAt: new Date().toISOString(), activeSlots: 0 }], computeQuotas: [], cloudCredits: [] },
    fleetTelemetry: { hosts: [] },
  };
  const sleep = byId(mapInstance.renderFleetView({}), 'sleep-cloud-worker');
  assert.ok(sleep);
  clickWithSpawn(sleep, spawnCx());
  assert.deepEqual(host.execCalls, []);
  const confirming = mapInstance.renderFleetView({});
  const confirm = byId(confirming, 'confirm-sleep-cloud-worker');
  assert.ok(confirm);
  assert.ok(byId(confirming, 'cancel-sleep-cloud-worker'));
  mapInstance.snap.running = [{ task_id: '99' }];
  clickWithSpawn(confirm, spawnCx());
  assert.equal(host.execCalls.length, 0);
  assert.match(String(mapInstance.machineActionStatus), /rejected/);
  mapInstance.snap.running = [];
  clickWithSpawn(sleep, spawnCx());
  const confirmAfterRecheck = byId(mapInstance.renderFleetView({}), 'confirm-sleep-cloud-worker');
  assert.ok(confirmAfterRecheck);
  const tasks = [];
  clickWithSpawn(confirmAfterRecheck, spawnCx(tasks));
  await Promise.all(tasks);
  assert.equal(host.execCalls.length, 2);
  assert.equal(host.execCalls[0][0], '__DF_WORKER_HOME__/.local/bin/df-sleep-worker');
  assert.deepEqual(host.execCalls[0][1], []);
  assert.equal(host.execCalls[0][2].on, 'cloud-brain');
  assert.equal(host.execCalls[0][2].timeout, 12000);
  assert.equal(host.execCalls[1][0], 'sudo');
  assert.deepEqual(host.execCalls[1][1], ['-n', 'systemctl', '--no-ask-password', '--no-block', 'poweroff']);
  assert.equal(host.execCalls[1][2].on, 'cloud-worker');
  assert.equal(host.execCalls[1][2].timeout, 12000);
});

test('machines: sleep rolls back manual-sleep marker when worker poweroff fails', async () => {
  workspace();
  host.execImpl = async (cmd, args) => {
    if (cmd === 'sudo' && args.includes('poweroff')) return { code: 1 };
    return { code: 0 };
  };
  host.shared.set('df.telemetry', { quotas: { providers: [] }, liveHosts: [{ host: 'cloud-worker', live: true }] });
  const mapInstance = new FactoryMap();
  mapInstance.init();
  mapInstance.snap = {
    ts: new Date().toISOString(),
    boardStatus: { ok: true }, slots: [], running: [], activeTrees: [],
    finops: { computeVms: [{ id: 'cloud-bb-worker', state: 'running', source: 'metered', usageUpdatedAt: new Date().toISOString(), activeSlots: 0 }], computeQuotas: [], cloudCredits: [] },
    fleetTelemetry: { hosts: [] },
  };
  const sleep = byId(mapInstance.renderFleetView({}), 'sleep-cloud-worker');
  clickWithSpawn(sleep, spawnCx());
  const confirm = byId(mapInstance.renderFleetView({}), 'confirm-sleep-cloud-worker');
  const tasks = [];
  clickWithSpawn(confirm, spawnCx(tasks));
  await Promise.all(tasks);
  assert.equal(host.execCalls.length, 3);
  assert.equal(host.execCalls[2][0], '__DF_WORKER_HOME__/.local/bin/df-sleep-worker');
  assert.deepEqual(host.execCalls[2][1], ['--clear']);
  assert.equal(host.execCalls[2][2].on, 'cloud-brain');
  assert.match(String(mapInstance.machineActionStatus), /worker stop failed with status 1/);
});

test('machines: missing, malformed or busy worker counters never prove idle', () => {
  for (const counter of [undefined, '0', 1, [null]]) {
    workspace();
    host.shared.set('df.telemetry', { quotas: { providers: [] }, liveHosts: [{ host: 'cloud-worker', live: true }] });
    const mapInstance = new FactoryMap();
    mapInstance.init();
    const vm = { id: 'cloud-bb-worker', state: 'running', source: 'metered', usageUpdatedAt: new Date().toISOString() };
    if (counter !== undefined) vm.activeSlots = counter;
    mapInstance.snap = {
      ts: new Date().toISOString(),
      boardStatus: { ok: true }, slots: [], running: [], activeTrees: [],
      finops: { computeVms: [vm], computeQuotas: [], cloudCredits: [] },
      fleetTelemetry: { hosts: [] },
    };
    assert.equal(byId(mapInstance.renderFleetView({}), 'sleep-cloud-worker'), undefined, `counter ${String(counter)}`);
  }
});

test('machines: duplicate registrations or conflicting power states expose no action', () => {
  for (const variant of ['duplicate-machine', 'duplicate-vm', 'conflict']) {
    workspace();
    host.shared.set('df.telemetry', { quotas: { providers: [] }, liveHosts: [{ host: 'cloud-worker', live: false }] });
    if (variant === 'duplicate-machine') host.machines = [{ name: 'cloud-worker', layout: 'idle' }, { name: 'cloud-worker', layout: 'idle' }];
    else host.machines = [{ name: 'cloud-worker', layout: variant === 'conflict' ? 'ready' : 'idle' }];
    const vm = { id: 'cloud-bb-worker', state: 'stopped', source: 'metered', usageUpdatedAt: new Date().toISOString() };
    const mapInstance = new FactoryMap();
    mapInstance.init();
    mapInstance.snap = {
      ts: new Date().toISOString(),
      boardStatus: { ok: true }, slots: [], running: [], activeTrees: [],
      finops: { computeVms: variant === 'duplicate-vm' ? [vm, { ...vm }] : [vm], computeQuotas: [], cloudCredits: [] },
      fleetTelemetry: { hosts: [] },
    };
    const rendered = mapInstance.renderFleetView({});
    assert.equal(byId(rendered, 'wake-cloud-worker'), undefined, variant);
    assert.equal(byId(rendered, 'sleep-cloud-worker'), undefined, variant);
  }
});

test('semantic map: native host portfolio, project DAG and inline artifacts', async t => {
  workspace();
  stubRaster(t);

  const mapInstance = new FactoryMap();
  mapInstance.init();
  t.mock.method(mapInstance, 'dotGrid', () => div());
  mapInstance.expanded = true;
  mapInstance.size = { width: 1250, height: 800 };
  mapInstance.snap = {
    boardStatus: { ok: true },
    boardExplorer: { projects: [
      { id: 'darkfactory', lanes: {
        running: [{ id: '42', channel: 'darkfactory', state: 'claimed', title: 'Live darkfactory card' }],
        ready: [{ id: '40', channel: 'darkfactory', state: 'ready', title: 'Ready darkfactory card' }],
        needsOwner: [], blocked: [], completed: [],
      } },
      { id: 'ideas', lanes: { ready: [{ id: '61', channel: 'ideas', state: 'ready', title: 'Idea lane noise' }] } },
      { id: 'tasks', lanes: { ready: [{ id: '62', channel: 'tasks', state: 'ready', title: 'Task lane noise' }] } },
    ] },
    activeTrees: [
      { ...liveTree, slot: { ...liveTree.slot, attemptId: 'a' } },
      { ...liveTree, taskId: '51', repoId: 'optimization', channel: 'optimization',
        slot: { herdrSpaceId: 'project', phase: 'stages', attemptId: 'b' } },
    ],
  };
  host.shared.set('df.telemetry', { taskTelemetry: { projects: [
    { repoId: 'darkfactory', totalMs: 7000, tokensIn: 20, tokensOut: 3 },
  ] } });

  const render = () => mapInstance.renderMapView({});
  const projectNodes = root => nodes(root).filter(node => /^project-/.test(String(node.key ?? '')));
  const clickNative = node => clickWithSpawn(node, spawnCx());
  const expectedProjects = {
    darkfactory: 'Darkfactory',
    optimization: 'Optimization',
    autoresearcher: 'Autoresearcher',
    'music-restoration': 'Music Restoration',
    'bsu-cabinet-skill': 'BSU Cabinet',
    'moml-course': 'MOML Course',
  };
  const escapeRe = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const portfolio = render();
  const cards = projectNodes(portfolio);
  assert.deepEqual(cards.map(card => card.key).sort(),
    Object.keys(expectedProjects).map(id => `project-${id}`).sort());
  for (const [id, label] of Object.entries(expectedProjects)) {
    assert.match(textOf(byId(portfolio, `project-${id}`)), new RegExp(escapeRe(label)));
  }
  const darkfactory = byId(portfolio, 'project-darkfactory');
  const darkfactoryText = textOf(darkfactory);
  assert.match(darkfactoryText, /#42/);
  assert.match(darkfactoryText, /7s/);
  assert.match(darkfactoryText, /\b23\b/);
  assert.match(darkfactoryText, /1 ready/);

  clickNative(darkfactory);
  const project = render();
  assert.ok(byId(project, 'card-l1'));
  assert.doesNotMatch(textOf(project), /#51/);

  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    calls.push({ url: String(url), method: options?.method ?? 'GET' });
    return { ok: true, json: async () => ({
      taskId: '42',
      attemptId: 'a',
      checks: [{ file: 'gate.log', status: 'fail', tail: 'expected red tail' }],
      scope_fence: { ok: false, violations: ['out/of/scope.js'] },
      reviews: [{ role: 'critic', verdict: 'REWORK', findings: [{ file: 'src/a.js', line: 9, summary: 'bad edge' }] }],
    }) };
  });
  clickNative(byId(project, 'stage-l1'));
  await new Promise(resolve => setImmediate(resolve));
  const l1View = render();
  assert.match(textOf(l1View), /expected red tail/);
  assert.deepEqual(host.actions, []);
  assert.deepEqual(calls, [{ url: '__DF_CONTROL_ROOM_URL__/api/attempt-artifacts/42', method: 'GET' }]);

  clickNative(byId(l1View, 'stage-tamper'));
  await new Promise(resolve => setImmediate(resolve));
  const tamperView = render();
  assert.match(textOf(tamperView), /out\/of\/scope\.js/);

  clickNative(byId(tamperView, 'stage-l2'));
  await new Promise(resolve => setImmediate(resolve));
  const l2View = render();
  assert.match(textOf(l2View), /src\/a\.js:9/);
  assert.match(textOf(l2View), /bad edge/);

  clickNative(byId(l2View, 'crumb-project'));
  await new Promise(resolve => setImmediate(resolve));
  const projectAgain = render();
  assert.ok(byId(projectAgain, 'card-l1'));
  assert.doesNotMatch(textOf(projectAgain), /expected red tail/);

  clickNative(byId(projectAgain, 'crumb-portfolio'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(projectNodes(render()).length, 6);
});

test('board history: telemetry-only rows jump exactly and canonical project filters apply', async t => {
  workspace();
  stubRaster(t);
  const mapInstance = new FactoryMap();
  mapInstance.init();
  t.mock.method(mapInstance, 'dotGrid', () => div());
  mapInstance.channelFilter = 'darkfactory';
  mapInstance.snap = {
    boardStatus: { ok: true },
    activeTrees: [],
    boardExplorer: { projects: [
      { id: 'darkfactory', lanes: { running: [], ready: [], needsOwner: [], blocked: [], completed: [] } },
      { id: 'optimization', lanes: { running: [], ready: [], needsOwner: [], blocked: [], completed: [] } },
    ] },
  };
  host.shared.set('df.telemetry', { taskTelemetry: { tasks: [
    { taskId: '43', repoId: 'darkfactory', epoch: 2, attemptId: 'a2', outcome: 'done', totalMs: 0, tokensIn: 0, tokensOut: 0 },
    { taskId: '44', repoId: 'optimization', epoch: 1, attemptId: 'o1', outcome: 'hold', totalMs: 1000 },
  ] } });
  click(byId(mapInstance.renderBoardView({}), 'board-history'));
  let board = mapInstance.renderBoardView({});
  assert.match(textOf(board), /#43/);
  assert.doesNotMatch(textOf(board), /#44/);
  assert.ok(byId(board, 'ch-optimization'));
  click(byId(board, 'ch-optimization'));
  board = mapInstance.renderBoardView({});
  assert.match(textOf(board), /#44/);
  assert.doesNotMatch(textOf(board), /#43/);
  click(byId(board, 'ch-darkfactory'));
  board = mapInstance.renderBoardView({});
  click(byId(board, 'tel-task-hdr-43'));
  board = mapInstance.renderBoardView({});
  assert.match(textOf(board), /total 0s/);
  assert.match(textOf(board), /tok 0/);
  const jump = byId(board, 'tel-stage-worker-darkfactory-43');
  assert.ok(jump);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(String(url));
    return { ok: true, json: async () => ({ taskId: '43', attemptId: 'a2', epoch: 2 }) };
  });
  const tasks = [];
  clickWithSpawn(jump, spawnCx(tasks));
  await Promise.all(tasks);
  assert.equal(mapInstance.channelFilter, 'darkfactory');
  assert.equal(mapInstance.selectedRunId, '43');
  assert.equal(mapInstance.selectedStage, 'worker');
  assert.equal(mapInstance.forceFullMap, true);
  assert.deepEqual(calls, ['__DF_CONTROL_ROOM_URL__/api/attempt-artifacts/43']);
  mapInstance.size = { width: 450, height: 500 };
  mapInstance.expanded = false;
  assert.ok(byId(mapInstance.renderMapView({}), 'card-l1'));
});

test('board history: partially missing attempt metrics stay unknown instead of becoming zero', () => {
  workspace();
  const mapInstance = new FactoryMap();
  mapInstance.init();
  mapInstance.snap = {
    boardStatus: { ok: true },
    activeTrees: [],
    boardExplorer: { projects: [{ id: 'darkfactory', lanes: { running: [], ready: [], needsOwner: [], blocked: [], completed: [] } }] },
  };
  host.shared.set('df.telemetry', { taskTelemetry: { tasks: [
    { taskId: '45', repoId: 'darkfactory', epoch: 1, outcome: 'done', totalMs: 0, tokensIn: 0, tokensOut: 0 },
    { taskId: '45', repoId: 'darkfactory', epoch: 2, outcome: 'done' },
  ] } });
  click(byId(mapInstance.renderBoardView({}), 'board-history'));
  const board = mapInstance.renderBoardView({});
  const text = textOf(board);
  assert.match(text, /total —/);
  assert.match(text, /tok —/);
  assert.doesNotMatch(text, /total 0s/);
});

test('board history: completed board titles merge telemetry attempts and active view hides them', async () => {
  workspace();
  const mapInstance = new FactoryMap();
  mapInstance.init();
  mapInstance.snap = {
    boardStatus: { ok: true },
    activeTrees: [],
    boardExplorer: { projects: [
      { id: 'darkfactory', lanes: {
        running: [{ id: '42', channel: 'darkfactory', state: 'claimed', title: 'Live board title' }],
        ready: [], needsOwner: [], blocked: [],
        completed: [{ id: '43', channel: 'darkfactory', state: 'completed', title: 'Shipped board title' }],
      } },
    ] },
  };
  host.shared.set('df.telemetry', { taskTelemetry: { tasks: [
    { taskId: '43', repoId: 'darkfactory', epoch: 2, outcome: 'done', totalMs: 2000 },
    { taskId: '43', repoId: 'darkfactory', epoch: 1, outcome: 'hold', totalMs: 1000 },
  ] } });

  let board = mapInstance.renderBoardView({});
  const historyToggle = byId(board, 'board-history');
  assert.ok(historyToggle, 'missing board-history toggle');
  click(historyToggle);
  board = mapInstance.renderBoardView({});
  assert.match(textOf(board), /Live board title/);
  assert.match(textOf(board), /Shipped board title/);
  assert.match(textOf(board), /2×/);

  const taskHeader = byId(board, 'tel-task-hdr-43');
  assert.ok(taskHeader, 'missing telemetry task #43 header');
  click(taskHeader);
  board = mapInstance.renderBoardView({});
  assert.match(textOf(board), /Attempt 2/);
  assert.match(textOf(board), /Attempt 1/);

  const activeToggle = byId(board, 'board-active');
  assert.ok(activeToggle, 'missing board-active toggle');
  click(activeToggle);
  board = mapInstance.renderBoardView({});
  assert.match(textOf(board), /Live board title/);
  assert.doesNotMatch(textOf(board), /Shipped board title/);
});

test('semantic map: zoom thresholds, portfolio whitelist and breadcrumbs', () => {
  assert.deepEqual([0.4, 0.649, 0.65, 1.149, 1.15, 1.5].map(z => map.lodForZoom(z)), ['level0_portfolio','level0_portfolio','level1_pipeline','level1_pipeline','level2_artifacts','level2_artifacts']);
  assert.equal(map.lodForZoom(1.5, true), 'level0_portfolio');
  assert.deepEqual(map.buildBreadcrumbs('optimization', '42').map(c => c.label), ['Portfolio','Optimization','#42']);
  for (const id of ['ideas','tasks','unknown']) assert.deepEqual(map.buildBreadcrumbs(id,'42').map(c=>c.label), ['Portfolio']);
});

test('workspace v2: app entry points parse and keep network endpoints templated', async () => {
  for (const name of ['df-tabs', 'df-status', 'factory-map']) {
    const path = fileURLToPath(new URL(`./app/mods/${name}/main.js`, import.meta.url));
    execFileSync(process.execPath, ['--check', path]);
    const source = await readFile(path, 'utf8');
    assert.doesNotMatch(source, /https?:\/\/[\w.-]+/);
    if (name !== 'df-tabs') assert.match(source, /__DF_SNAPSHOT_URL__/);
    if (name === 'factory-map') {
      assert.match(source, /__DF_CONTROL_ROOM_URL__\/api\/attempt-artifacts\//);
      assert.doesNotMatch(source, /viewPill\("tasks"/);
      assert.doesNotMatch(source, /\(click to inspect\)/);
      assert.ok((source.match(/Inspect ↗/g) ?? []).length <= 1, 'repeated visible Inspect ↗ affordances');
    }
  }
});

test('versioned entry points parse without running any services',()=>{
  for(const name of ['df-herdr-telemetry','factory-map-v4']) execFileSync(process.execPath,['--check',fileURLToPath(new URL(`./${name}.mjs`,import.meta.url))]);
});

test('discovers legacy, MR and dispatcher slots; repeated attempts do not multiply known spend',async t=>{
  const root=await mkdtemp(join(tmpdir(),'df-map-')); t.after(()=>rm(root,{recursive:true,force:true}));
  for(const [i,dir] of ['darkfactory/daemon-state2','darkfactory-b-state','darkfactory-mr-c-state','darkfactory/dispatcher/slots/d'].entries()) {
    const path=join(root,dir), id=String(40+i%2); await mkdir(path,{recursive:true});
    const rec={kind:'attempt_summary',schema:1,task_id:id,attempt_id:'a'+i,epoch:i,repo_id:i%2?'optimization':'darkfactory',tokens:{worker:{input:10,output:2,cached:5},critic:{input:3},arbiter:{output:1}},cost_usd:0.25};
    await writeFile(join(path,'telemetry.jsonl'),[rec,rec].map(x=>JSON.stringify(x)).join('\n'));
  }
  const scan=await scanFactory({stateHome:root,stateDirs:[]}); const data=rollup(scan.records);
  assert.equal(data.projects.length,2); assert.equal(data.total.tokens,64); assert.equal(data.total.usd,1);
  for(const p of data.projects){assert.equal(p.tasks.length,1);assert.deepEqual(p.tasks[0].roles.worker,{tokens:24,usd:null});assert.equal(p.total.tokens,32);}
  assert.equal(rollup([]).total.tokens,null);
});

test('unified registry pins slot inode; per-role USD preserves zero and does not double-count task cost',async t=>{
  const root=await mkdtemp(join(tmpdir(),'df-registry-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const registry=join(root,'darkfactory-lab','slots');await mkdir(registry,{recursive:true,mode:0o700});
  const rec={kind:'attempt_summary',schema:1,task_id:'70',epoch:4,attempt_id:'a',repo_id:'optimization',tokens:{worker:0,critic:12},costs:{worker:0,critic:0.2},cost_usd:0.2};
  for(const [index,name] of ['enrolled','stale'].entries()){
    const state=join(root,name);await mkdir(state);const info=await stat(state);
    await writeFile(join(registry,String(index).repeat(64)+'.json'),JSON.stringify({state,device:info.dev,inode:info.ino+index}));
    await writeFile(join(state,'telemetry.jsonl.1'),JSON.stringify({...rec,task_id:String(70+index)}));
  }
  const {records}=await scanFactory({stateHome:root,stateDirs:[]});assert.equal(records.length,1);
  const usage=rollup(records),task=usage.projects[0].tasks[0];
  assert.deepEqual(task.roles.worker,{tokens:0,usd:0});assert.deepEqual(task.roles.arbiter,{tokens:null,usd:null});
  assert.deepEqual(task.roles.critic,{tokens:12,usd:0.2});assert.deepEqual(usage.total,{tokens:12,usd:0.2});
});

test('overview exposes every project and one-hop task targets, pipeline has five always available stages',()=>{
  const snapshot={boardExplorer:{channels:[{name:'ops',tasks:[{id:'42',repoId:'darkfactory',state:'claimed',title:'Ship',labels:{owner_request:'Exact\nrequest',allowed_paths:'ops/a'}}]}]}};
  const model=projectsOverview({snapshot,slots:[{taskId:'42',repoId:'darkfactory',phase:'working',attemptId:'r1'}]});
  assert.equal(model.cards.length,6);const card=model.cards.find(p=>p.id==='darkfactory');
  assert.equal(card.live,1);assert.equal(card.tasks[0].id,'42');assert.equal(card.tasks[0].progress.length,4);
  const pipeline=taskPipeline(card.tasks[0],{attemptId:'r1',checks:[{tail:'failed'}]});
  assert.deepEqual(pipeline.map(p=>p.id),['intake','worker','l1','l2','merge']);
  assert.equal(pipeline[0].details.ownerRequest,'Exact\nrequest');assert.equal(pipeline[2].details.checks[0].tail,'failed');
});

test('taskPipeline fails closed when artifact attempt identity is missing or wrong',()=>{
  const explorer={projects:[{id:'darkfactory',lanes:{
    running:[{id:'42',channel:'darkfactory',title:'Ship',state:'claimed'}],
  }}]};
  const model=projectsOverview({snapshot:{boardExplorer:explorer},
    slots:[{taskId:'42',repoId:'darkfactory',phase:'working',attemptId:'r1'}]});
  const row=model.cards.find(project=>project.id==='darkfactory').tasks.find(task=>task.id==='42');
  assert.ok(row.slot);
  const unbound=taskPipeline(row,{taskId:'42',attemptId:null,checks:[{tail:'unbound'}]});
  assert.deepEqual(unbound[2].details.checks,[]);
  const wrong=taskPipeline(row,{taskId:'42',attemptId:'other-attempt',checks:[{tail:'wrong attempt'}]});
  assert.deepEqual(wrong[2].details.checks,[]);
});

test('mouse opens an active task and renders the fetched L1 tail without leaving the terminal',async()=>{
  const input=new PassThrough(),out=new PassThrough();let frame='';
  out.on('data',buf=>{frame=String(buf);});Object.assign(out,{isTTY:true,columns:100,rows:35});
  Object.assign(input,{isTTY:true,setRawMode:()=>{}});
  const calls=[];
  try {
    const artifact={taskId:'42',attemptId:'a',checks:[{status:'fail',tail:'fixture log message'}],
      scope_fence:{ok:false,reason:'outside scope'},reviews:[
        {role:'critic',verdict:'REWORK',findings:[{summary:'fix it'}],sessionId:'tc'},
        {role:'arbiter',verdict:'directed_rework',excerpt:'restrict change',sessionId:'ta'}]};
    await runMap({input,out,sample:async()=>({slots:[{taskId:'42',repoId:'darkfactory',attemptId:'a',phase:'working'}]}),
      readApi:async(port,path)=>{calls.push({port:String(port),path});return path==='/api/snapshot'?{}:artifact;}});
    assert.match(frame,/Projects Overview/);
    assert.ok(frame.includes('\x1b]8;;df://task/42\x07#42\x1b]8;;\x07'),'overview emits an exact OSC 8 task link');
    const click=label=>{const y=frame.split('\r\n').findIndex(line=>line.includes(label))+1;assert.ok(y>0,label);
      input.write(`\x1b[<0;4;${y}M\x1b[<0;4;${y}m`);};
    click('#42');await new Promise(r=>setImmediate(r));
    assert.ok(frame.includes('\x1b]8;;df://task/42\x07#42\x1b]8;;\x07'),'task detail emits an exact OSC 8 task link');
    click('L1 & Tamper');
    assert.match(frame,/fixture log message/);const expectedPort=String(process.env.DF_CONTROL_ROOM_PORT??44110);
    assert.deepEqual(calls,[{port:expectedPort,path:'/api/snapshot'},
      {port:expectedPort,path:'/api/attempt-artifacts/42'}]);
    input.write('+');await new Promise(r=>setImmediate(r));
    click('Scope Fence');assert.match(frame,/outside scope/);
    click('Arbiter');assert.match(frame,/restrict change/);
    input.write('-');await new Promise(r=>setImmediate(r));assert.match(frame,/L1 & Tamper/);
    click('Projects Overview');assert.match(frame,/Music Restoration/);
  }finally{input.write('q');input.destroy();out.destroy();}
});

test('OSC 8 task links are suppressed rather than broken by narrow width and never trust title text',async()=>{
  const input=new PassThrough(),out=new PassThrough();let frame='';
  out.on('data',buf=>{frame=String(buf);});Object.assign(out,{isTTY:true,columns:100,rows:24});
  Object.assign(input,{isTTY:true,setRawMode:()=>{}});
  const snapshot={boardExplorer:{projects:[{id:'darkfactory',lanes:{
    running:[{id:'1234567',channel:'darkfactory',state:'claimed',title:'#123 untrusted title text'}],
    ready:[],needsOwner:[],blocked:[],completed:[],
  }}]}};
  try {
    await runMap({input,out,sample:async()=>({slots:[]}),
      readApi:async(_port,path)=>path==='/api/snapshot'?snapshot:{}});
    const open='\x1b]8;;df://task/1234567\x07',close='\x1b]8;;\x07';
    assert.ok(frame.includes(`${open}#1234567${close}`),'full-width row emits the exact generated task link');
    assert.equal(frame.includes('\x1b]8;;df://task/123\x07#123\x1b]8;;\x07'),false,
      'untrusted title text must never become a task link');

    out.columns=12;
    out.emit('resize');
    await new Promise(r=>setImmediate(r));
    assert.equal(frame.includes('\x1b]8;;'),false,
      'a clipped partial #1234567 must not emit a broken OSC 8 sequence');
  }finally{input.write('q');input.destroy();out.destroy();}
});

test('v5: zoom level of detail and stage detail blocks expose precise gate evidence',()=>{
  assert.equal(map.lodForZoom(1),'level1_pipeline');
  assert.equal(map.lodForZoom(2),'level2_artifacts');
  assert.equal(map.lodForZoom(NaN),'level1_pipeline');

  const blocks=map.buildStageDetailBlocks({workerSession:'w',sha:'a'.repeat(40),
    checks:[{status:'fail',tail:'test failed'}],tamper:{ok:true},
    scope_fence:{ok:false,reason:'outside scope'},
    reviews:[{role:'critic',verdict:'REWORK',findings:[{summary:'fix it'}]},
      {role:'arbiter',verdict:'directed_rework',excerpt:'restrict change'}]});
  assert.deepEqual(blocks.map(block=>block.kind),
    ['worker','l1_local','tamper','scope_fence','l2_critic','arbiter']);
  const byKind=Object.fromEntries(blocks.map(block=>[block.kind,block]));
  assert.match(byKind.l1_local.summary,/fail/i);
  assert.match(byKind.tamper.summary,/pass/i);
  assert.match(byKind.scope_fence.summary,/fail/i);
  assert.match(byKind.l2_critic.summary,/REWORK/);
  assert.match(byKind.arbiter.summary,/directed_rework/);
  const criticDetails=JSON.stringify(byKind.l2_critic.details);
  assert.match(criticDetails,/fix it/);
  assert.doesNotMatch(criticDetails,/restrict change/);

  const missing=map.buildStageDetailBlocks({});
  assert.deepEqual(missing.map(block=>block.kind),
    ['worker','l1_local','tamper','scope_fence','l2_critic','arbiter']);
  assert.deepEqual(missing.map(block=>block.summary),Array(6).fill('unknown'));
});

test('v5: project board cards merge active trees and projects-only snapshots stay grouped',()=>{
  const boardTask={id:'42',channel:'optimization/generator',title:'mapped',state:'ready'};
  const tree={taskId:'42',repoId:'optimization',status:'running'};
  const explorer={projects:[{id:'optimization',lanes:{ready:[boardTask]}}]};
  const cards=map.buildProjectBoardCards(explorer,[tree]);
  const card=cards.find(project=>project.id==='optimization');
  assert.ok(card);
  assert.equal(card.id,'optimization');
  assert.equal(card.tasks.length,1);
  assert.equal(card.tasks[0].id,'42');
  assert.deepEqual(card.tasks[0].board,boardTask);
  assert.deepEqual(card.tasks[0].tree,tree);
  assert.equal(card.tasks[0].tree.status,'running');

  const overview=map.projectsOverview({snapshot:{boardExplorer:explorer,activeTrees:[tree]}});
  const overviewCard=overview.cards.find(project=>project.id==='optimization');
  assert.ok(overviewCard);
  assert.equal(overviewCard.tasks.length,1);
  assert.equal(overviewCard.tasks[0].id,'42');
  assert.equal(overviewCard.tasks[0].tree.status,'running');
});

test('project board cards keep foreign evidence off canonical rows and map channel-only trees',()=>{
  const boardTask={id:'42',channel:'optimization/generator',title:'mapped',state:'queued'};
  const explorer={projects:[{id:'optimization',lanes:{ready:[boardTask]}}]};
  const foreignTree={taskId:'42',repoId:'darkfactory',status:'running'};
  const foreignCards=map.buildProjectBoardCards(explorer,[foreignTree]);
  const foreignRow=foreignCards.find(project=>project.id==='optimization').tasks[0];
  assert.deepEqual(foreignRow.board,boardTask);
  assert.equal(foreignRow.tree,undefined);

  const channelTree={taskId:'42',channel:'optimization/generator',status:'running'};
  const channelCards=map.buildProjectBoardCards(explorer,[channelTree]);
  assert.deepEqual(channelCards.find(project=>project.id==='optimization').tasks[0].tree,channelTree);

  const ambiguousTree={taskId:'42',status:'running'};
  const knownTree={taskId:'42',repoId:'optimization',status:'running'};
  const preferred=map.buildProjectBoardCards(explorer,[ambiguousTree,knownTree]);
  assert.deepEqual(preferred.find(project=>project.id==='optimization').tasks[0].tree,knownTree);

  const treeOnly={taskId:'43',channel:'optimization/generator',status:'running'};
  const treeOnlyCards=map.buildProjectBoardCards({projects:[]},[treeOnly]);
  const treeOnlyCard=treeOnlyCards.find(project=>project.id==='optimization');
  assert.ok(treeOnlyCard);
  assert.equal(treeOnlyCard.tasks.length,1);
  assert.equal(treeOnlyCard.tasks[0].repoId,'optimization');
  assert.deepEqual(treeOnlyCard.tasks[0].tree,treeOnly);
});

test('projectsOverview keeps foreign slot and usage off canonical task and uses Board lane counters',()=>{
  const boardTask={id:'42',channel:'optimization/generator',title:'mapped',state:'queued'};
  const explorer={projects:[{id:'optimization',lanes:{ready:[boardTask]}}]};
  const usage={projects:[{id:'darkfactory',total:{tokens:5,usd:1},tasks:[{id:'42'}]}],total:{tokens:5,usd:1}};
  const model=map.projectsOverview({
    snapshot:{
      boardExplorer:explorer,
      slots:[{taskId:'42',repoId:'darkfactory',attemptId:'b1',phase:'working'}],
    },
    usage,
  });
  const optimization=model.cards.find(project=>project.id==='optimization');
  const darkfactory=model.cards.find(project=>project.id==='darkfactory');
  const row=optimization.tasks.find(task=>task.id==='42');
  assert.ok(row);
  assert.equal(row.repoId,'optimization');
  assert.equal(row.slot,undefined);
  assert.equal(row.usage,undefined);
  assert.equal(optimization.ready,1);
  assert.equal(darkfactory.live,1);
  assert.deepEqual(darkfactory.total,{tokens:5,usd:1});
});

test('monitor samples monthly FinOps totals and derives EUR/hour between polls', async t => {
  const stateHome = await mkdtemp(join(tmpdir(), 'df-finops-'));
  t.after(() => rm(stateHome, {recursive:true, force:true}));
  const sample = createMonitor({stateHome, stateDirs:[]});
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const cases = [
    // Shape returned by the Control Room FinOps provider.
    [{ok:true, totals:{spentMonthCostEur:12.5, estimatedMonthCostEur:12.5}, estimatedMonthCostEur:12.5}, 12.5, null],
    [{totals:{spentMonthCostEur:13.5}, estimatedMonthCostEur:99}, 13.5, 2],
    [{estimatedMonthCostEur:14, spentMonthCostEur:99}, 14, 1],
    [{spentMonthCostEur:15}, 15, 2],
    [{totals:{spentMonthCostEur:0}, estimatedMonthCostEur:99}, 0, null],
    [null, null, null],
  ];
  for (const [finops, spend, burn] of cases) {
    const {history} = await sample({finops});
    assert.equal(history.at(-1).cloudEur, spend);
    assert.equal(history.at(-1).cloudEurPerHour, burn);
    now += 30 * 60 * 1000;
  }
});

test('bounded dynamics history retains missing observations and samples token rates over elapsed time',()=>{
  let h=[]; for(let i=0;i<125;i++) h=appendSample(h,{at:i*60000,tokens:i*7,cloudEur:null});
  assert.equal(h.length,120);assert.equal(h.at(-1).tokensPerMinute,7);assert.equal(h.at(-1).cloudEur,null);
  assert.equal(appendSample(h,h.at(-1)).length,120);assert.equal(sparkline([null,0,4]),'·▁█');
});

test('monitor exposes provider task/project indexes and every fleet host without replacing local usage', async () => {
  const sample = createMonitor({ stateHome: null, stateDirs: [] });
  const taskUsage = { '42': { repoId: 'repo', attempts: 1, tokens: 5, usd: null } };
  const projectUsage = { repo: { all: { tasks: 1, tokens: 5, usd: null } } };
  const fleetTelemetry = { hosts: [{ host: 'build-a', memPct: 25 }, { host: 'build-b', memPct: 75 }],
    anomalies: [], summary: { hostCount: 2 } };
  const data = await sample({ telemetry: { taskUsage, projectUsage, attempts: [
    { taskId: '42', repoId: 'repo', tokens: { worker: { input: 5 } } }] }, fleetTelemetry });
  assert.deepEqual(data.taskUsage, taskUsage);
  assert.deepEqual(data.projectUsage, projectUsage);
  assert.deepEqual(data.fleetTelemetry, fleetTelemetry);
  assert.deepEqual(data.usage.total, { tokens: 5, usd: null });
});

test('monitor history is private, atomically replaced, bounded and reloadable across restarts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'df-history-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const historyPath = join(dir, 'history.json');
  const options = { stateHome: null, stateDirs: [], historyPath };
  await writeFile(historyPath, '{interrupted', { mode: 0o600 });
  const old = await stat(historyPath);
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const first = await createMonitor(options)({ finops: { spentMonthCostEur: 2 } });
  assert.equal(first.history.length, 1);
  const saved = await stat(historyPath);
  assert.notEqual(saved.ino, old.ino);
  assert.equal(saved.mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(historyPath, 'utf8')), first.history);
  const seed = Array.from({ length: 124 }, (_, at) => ({ ...first.history[0], at: at * 1000 }));
  await writeFile(historyPath, JSON.stringify(seed));
  now = 123000 + 3600000;
  const second = await createMonitor(options)({ finops: { spentMonthCostEur: 3 } });
  assert.equal(second.history.length, 120);
  assert.equal(second.history[0].at, 5000);
  assert.equal(second.history.at(-1).cloudEurPerHour, 1);
  assert.equal(second.history.at(-1).tokensPerMinute, null);
  assert.deepEqual(JSON.parse(await readFile(historyPath, 'utf8')), second.history);
});

test('monitor refuses a symlink history destination without modifying its target', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'df-history-link-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, 'unrelated'), historyPath = join(dir, 'history.json');
  await writeFile(target, 'private');
  await symlink(target, historyPath);
  await assert.rejects(createMonitor({ stateHome: null, stateDirs: [], historyPath })(),
    { code: 'unsafe_history_path' });
  assert.equal(await readFile(target, 'utf8'), 'private');
});

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const deployScript = fileURLToPath(new URL('./deploy-herdr.mjs', import.meta.url));

async function appFixture(t, sources) {
  const repoRoot = await mkdtemp(join(tmpdir(), 'herdr-app-'));
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  const root = join(repoRoot, 'ops/herdr/app');
  for (const [name, value] of Object.entries(sources)) {
    const file = join(root, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, value);
  }
  return { repoRoot, targetDir: join(repoRoot, 'output'), sha: 'abc1234' };
}

async function listTree(root, base = root) {
  const files = [], nonregular = [];
  for (const dirent of await readdir(root, { withFileTypes: true })) {
    const file = join(root, dirent.name);
    if (dirent.isDirectory()) {
      const nested = await listTree(file, base);
      files.push(...nested.files); nonregular.push(...nested.nonregular);
    } else if (dirent.isFile()) files.push(file.slice(base.length + 1));
    else nonregular.push(file.slice(base.length + 1));
  }
  return { files: files.sort(), nonregular: nonregular.sort() };
}

const appOptions = (fixture, vars, extra = {}) => ({
  repoRoot: fixture.repoRoot,
  targetDir: fixture.targetDir,
  sha: fixture.sha,
  vars,
  ...extra,
});
const sha256 = value => createHash('sha256').update(value).digest('hex');
const simpleApp = {
  'mods/a/main.js': 'export const host = "__DF_HOST__";\n',
  'mods/b/main.js': 'throw Error("must never execute");\n',
  'keys.json': '{"host":"__DF_HOST__"}',
};


test('declarative roles: Status publishes exact telemetry roles and clears stale values', async t => {
  workspace();
  const registry = {
    schemaVersion: 1,
    roles: [{
      id: 'tracker', label: 'Tracker', tabName: 'tracker', spaces: ['MO Tracker'],
      machine: 'cloud-worker', folder: '/srv/opt', prompt: 'unit text', hibernateAfterMin: 45,
    }],
  };
  const expected = structuredClone(registry);
  const payloads = [{ roles: registry }, {}, 'failure'];
  host.execImpl = async () => {
    const payload = payloads.shift();
    if (payload === 'failure') throw Error('telemetry unavailable');
    return { code: 0, stdout: JSON.stringify(payload) };
  };
  const fetches = [];
  t.mock.method(globalThis, 'fetch', async (...args) => {
    fetches.push(args);
    throw Error('snapshot offline in unit test');
  });
  const status = new Status();

  await status.refresh();
  assert.deepEqual(host.shared.get('df.roles'), expected);
  await status.refresh();
  assert.equal(host.shared.get('df.roles'), null, 'a telemetry payload without roles must clear stale roles');
  await status.refresh();
  assert.equal(host.shared.get('df.roles'), null, 'failed telemetry must not resurrect stale roles');
  assert.equal(fetches.length, 3);
});

const roleSpaceFixture = () => ({
  space: { id: 'opt', name: 'MO Tracker', machine: 'cloud-worker', folder: '/srv/opt', active: true, tabs: [] },
  registry: {
    schemaVersion: 1,
    roles: [{
      id: 'tracker', label: 'Tracker', tabName: 'tracker', spaces: ['MO Tracker'],
      machine: 'cloud-worker', folder: '/srv/opt', prompt: 'unit text', hibernateAfterMin: 45,
    }],
  },
});
const expectedRoleLaunch = ['tab.new', {
  space: 'opt',
  name: 'tracker',
  folder: '/srv/opt',
  argv: ['agy', '--dangerously-skip-permissions', '-i', COMPACTION_GUARD + '\nunit text'],
}];

test('declarative roles: menu, sidebar selection and popup clean session launch through the UI', async () => {
  const [{ default: NewMenu }, { default: Spaces }] = await Promise.all([
    importWorkspaceMod('new-menu'),
    importWorkspaceMod('spaces'),
  ]);
  workspace();
  const { space, registry } = roleSpaceFixture();
  host.spaces = [space];
  host.shared.set('df.roles', registry);

  const menu = new NewMenu();
  await initWorkspaceView(menu);
  const sidebar = new Spaces();
  await initWorkspaceView(sidebar);
  const menuTree = menu.render();
  const sidebarTree = sidebar.render();
  const menuRole = byId(menuTree, 'role-tracker-new');
  const sideRole = byId(sidebarTree, 'space-role-opt-tracker');
  assert.ok(menuRole, 'NewMenu role row missing');
  assert.ok(sideRole, 'Spaces role row missing');
  assert.deepEqual(host.actions, [], 'rendering must not launch or select anything');

  const menuTasks = [];
  clickWithSpawn(menuRole, spawnCx(menuTasks));
  await Promise.all(menuTasks);
  assert.deepEqual(host.actions.filter(([action]) => action === 'tab.new'), [expectedRoleLaunch]);
  const created = space.tabs.find(tab => tab.name === 'tracker');
  assert.ok(created, 'test host did not materialize the fresh role tab');

  await activateRow(sideRole);
  assert.deepEqual(host.actions.filter(([action]) => action === 'tab.select'), [
    ['tab.select', { id: created.id }],
  ]);
  assert.equal(host.actions.filter(([action]) => action === 'tab.new').length, 1,
    'selecting an existing sidebar session must not spawn a duplicate');

  const beforePopup = host.actions.length;
  host.execCalls = [];
  host.execImpl = request => {
    assert.equal(request?.mod, 'spaces');
    assert.equal(request?.kind, 'popup');
    assert.deepEqual(request?.props, { roleMenu: { spaceId: 'opt', roleId: 'tracker' } });
    host.props = request.props;
    return { code: 0 };
  };
  const rightClick = sideRole.events['on_mouse_down:right'];
  assert.equal(typeof rightClick, 'function', 'role row must own a right-mouse handler');
  rightClick({}, { notify() {}, stop_propagation() {} });
  assert.equal(host.execCalls.length, 1, 'right click must open the Spaces popup through openOverlay');
  assert.equal(host.actions.length, beforePopup, 'opening the popup must not launch a session');

  const popup = new Spaces();
  await initWorkspaceView(popup);
  const popupTree = popup.render();
  assert.match(textOf(popupTree), /New clean session/);
  const clean = byId(popupTree, 'role-clean');
  assert.ok(clean, 'popup clean-session action missing');
  const cleanTasks = [];
  clickWithSpawn(clean, spawnCx(cleanTasks));
  await Promise.all(cleanTasks);
  assert.deepEqual(host.actions.filter(([action]) => action === 'tab.new'), [
    expectedRoleLaunch,
    expectedRoleLaunch,
  ]);
});

test('declarative roles: NewMenu shows installed inventory only, never unavailable program definitions', async () => {
  const { default: NewMenu } = await importWorkspaceMod('new-menu');
  workspace();
  const { space } = roleSpaceFixture();
  host.spaces = [space];
  host.knownAgents = async () => [
    { key: 'installed-fixture', name: 'Installed Fixture', run: ['installed-fixture'], installed: true, icon: 'mods/missing.svg' },
    { key: 'missing-fixture', name: 'Missing Fixture', run: ['missing-fixture'], installed: false, icon: 'mods/missing.svg' },
  ];
  const menu = new NewMenu();
  await initWorkspaceView(menu);
  const rendered = menu.render();
  assert.match(textOf(rendered), /Installed Fixture/);
  assert.doesNotMatch(textOf(rendered), /Missing Fixture|not installed/i);
});

test('declarative roles: stale or absent registry rows are inert and generic Terminal remains', async () => {
  const [{ default: NewMenu }, { default: Spaces }] = await Promise.all([
    importWorkspaceMod('new-menu'),
    importWorkspaceMod('spaces'),
  ]);

  workspace();
  const { space, registry } = roleSpaceFixture();
  host.spaces = [space];
  host.shared.set('df.roles', registry);
  const staleMenu = new NewMenu();
  await initWorkspaceView(staleMenu);
  const staleSidebar = new Spaces();
  await initWorkspaceView(staleSidebar);
  const staleMenuRow = byId(staleMenu.render(), 'role-tracker-new');
  const staleSidebarRow = byId(staleSidebar.render(), 'space-role-opt-tracker');
  assert.ok(staleMenuRow);
  assert.ok(staleSidebarRow);
  host.shared.delete('df.roles');
  await activateRow(staleMenuRow);
  await activateRow(staleSidebarRow);
  assert.equal(host.actions.some(([action]) => action === 'tab.new'), false,
    'a row rendered from a now-missing registry must not launch');

  workspace();
  host.spaces = [roleSpaceFixture().space];
  const menu = new NewMenu();
  await initWorkspaceView(menu);
  const sidebar = new Spaces();
  await initWorkspaceView(sidebar);
  const menuTree = menu.render();
  const sidebarTree = sidebar.render();
  assert.match(textOf(menuTree), /Terminal/);
  assert.equal(byId(menuTree, 'role-tracker-new'), undefined);
  assert.equal(byId(sidebarTree, 'space-role-opt-tracker'), undefined);
  assert.deepEqual(host.actions, []);
});

test('declarative roles: PDF clicks open the unique source Space in file-preview without SSH or shell exec', async () => {
  workspace();
  host.spaces = [
    { id: 'other', name: 'Other', machine: 'cloud-worker', folder: '/srv/other', tabs: [] },
    { id: 'opt', name: 'MO Tracker', machine: 'cloud-worker', folder: '/srv/opt', tabs: [] },
  ];
  const result = await links.handleLink({
    link: fileLink('/srv/opt/report.pdf'),
    source: { machine: 'cloud-worker', space: 'opt', cwd: '/srv/opt' },
  });
  assert.equal(result, 'handled');
  const created = host.actions.find(([action]) => action === 'tab.new');
  assert.ok(created, 'PDF click must create a file-preview tab');
  assert.equal(created[1].mod, 'file-preview');
  assert.equal(created[1].space, 'opt');
  assert.equal(created[1].props?.sourcePath, '/srv/opt/report.pdf');
  assert.equal(created[1].props?.machine, 'cloud-worker');
  assert.equal(host.execCalls.length, 0, 'PDF preview must not use ssh, scp or a shell helper');
});

test('file preview safe click routing: contradictory evidence, ambiguous panes and unknown hosts never open', async () => {
  const routingSpaces = () => [
    { id: 'other', name: 'Other', machine: 'cloud-worker', folder: '/srv/other', tabs: [{ id: 'tab-other', name: 'Other shell' }] },
    { id: 'opt', name: 'MO Tracker', machine: 'cloud-worker', folder: '/srv/opt', tabs: [{ id: 'tab-opt', name: 'Tracker shell' }] },
  ];

  workspace();
  host.spaces = routingSpaces();
  let result = await links.handleLink({
    link: fileLink('/srv/opt/report.pdf'),
    source: { machine: 'cloud-worker', space: 'opt', tab: 'tab-other', cwd: '/srv/opt' },
  });
  assert.equal(result, 'handled');
  assert.equal(host.actions.some(([action]) => action === 'tab.new'), false, 'contradictory space/tab evidence opened a preview');
  assert.equal(host.execCalls.length, 0);

  workspace();
  host.spaces = routingSpaces();
  host.panes = [
    { pane: 'pane-a', tab: 'tab-opt' },
    { pane: 'pane-a', tab: 'tab-other' },
  ];
  result = await links.handleLink({
    link: fileLink('/srv/opt/report.pdf'),
    source: { machine: 'cloud-worker', pane: 'pane-a', cwd: '/srv/opt' },
  });
  assert.equal(result, 'handled');
  assert.equal(host.actions.some(([action]) => action === 'tab.new'), false, 'ambiguous pane evidence opened a preview');
  assert.equal(host.execCalls.length, 0);

  for (const machine of ['constructor', 'foreign-host']) {
    workspace();
    host.spaces = [{ id: 'odd-space', name: 'Odd', machine, folder: '/srv/opt', tabs: [] }];
    result = await links.handleLink({
      link: fileLink('/srv/opt/report.pdf'),
      source: { machine, space: 'odd-space', cwd: '/srv/opt' },
    });
    assert.equal(result, 'handled');
    assert.equal(host.actions.some(([action]) => action === 'tab.new'), false, `${machine} opened a preview`);
    assert.equal(host.execCalls.length, 0);
  }
});

test('file preview safe click routing: explicit path-only link opens only the valid worker space', async () => {
  workspace();
  host.spaces = [
    { id: 'other', name: 'Other', machine: 'cloud-worker', folder: '/srv/other', tabs: [] },
    { id: 'opt', name: 'MO Tracker', machine: 'cloud-worker', folder: '/srv/opt', tabs: [] },
  ];
  const result = await links.handleLink({
    link: { kind: 'file', path: '/srv/opt/path-only.pdf' },
    source: { machine: 'cloud-worker', space: 'opt', cwd: '/srv/opt' },
  });
  assert.equal(result, 'handled');
  const created = host.actions.find(([action]) => action === 'tab.new');
  assert.ok(created, 'path-only PDF click must create a file-preview tab');
  assert.equal(created[1].space, 'opt');
  assert.equal(created[1].props?.sourcePath, '/srv/opt/path-only.pdf');
  assert.equal(created[1].props?.machine, 'cloud-worker');
  assert.equal(host.execCalls.length, 0);
});

test('Herdr app: snapshot is complete, parseable and free of network identity', async () => {
  const root = join(repoRoot, 'ops/herdr/app');
  const { files, nonregular } = await listTree(root);
  assert.deepEqual(nonregular, [], `non-regular snapshot entries: ${nonregular.join(', ')}`);
  assert.equal(files.length, 54, `snapshot file count; files: ${files.join(', ')}`);
  assert.ok(files.includes('mods/factory-map/workspace.js'), 'factory-map workspace.js missing');
  assert.ok(files.includes('programs.json'), 'programs.json missing');
  for (const name of [
    'programs.json',
    'mods/draft-guard/main.js',
    'mods/draft-guard/mod.json',
    'mods/draft-guard/parser.js',
    'mods/draft-guard/helper.py',
    'mods/file-preview/main.js',
    'mods/file-preview/mod.json',
    'mods/file-preview/render.py',
    'mods/df-menu/main.js',
    'mods/df-menu/mod.json',
    'mods/df-menu/quote.js',
    'mods/new-menu/main.js',
    'mods/new-menu/mod.json',
    'mods/spaces/main.js',
    'mods/spaces/mod.json',
    'mods/spaces/roles.js',
  ]) assert.ok(files.includes(name), `${name} missing`);
  const mods = [...new Set(files.filter(name => name.startsWith('mods/')).map(name => name.split('/')[1]))].sort();
  assert.deepEqual(mods, ['df-menu', 'df-status', 'df-tabs', 'draft-guard', 'factory-map', 'file-preview', 'new-menu', 'quote-comment', 'remote-links', 'spaces', 'task-card']);
  assert.deepEqual(files.filter(name => name.startsWith('themes/')), [
    'themes/darkfactory-atlas.json', 'themes/darkfactory-obsidian.json',
  ]);
  assert.deepEqual(files.filter(name => name.startsWith('layouts/')), [
    'layouts/darkfactory-wide.json', 'layouts/darkfactory.json',
  ]);
  assert.ok(files.includes('keys.json'), 'keys.json missing');
  const programs = JSON.parse(await readFile(join(root, 'programs.json'), 'utf8'));
  for (const [key, run] of Object.entries({
    antigravity: ['agy', '--dangerously-skip-permissions'],
    devin: ['devin'],
    pi: ['pi'],
  })) {
    assert.ok(programs.programs?.[key], `programs.json missing ${key}`);
    assert.deepEqual(programs.programs[key].run, run, `programs.json ${key} run definition`);
  }
  for (const mod of mods) {
    assert.ok(files.includes(`mods/${mod}/mod.json`));
    assert.ok(files.includes(`mods/${mod}/${mod === 'remote-links' ? 'link' : 'main'}.js`));
  }

  const keymap = JSON.parse(await readFile(join(root, 'keys.json'), 'utf8'));
  assert.equal(keymap.terminal['alt-q'], 'df-status:quote');
  assert.equal(keymap.terminal['alt-c'], 'df-status:quote');
  assert.equal(Object.values(keymap.terminal).includes('mod.open:quote-comment'), false);
  for (const layoutName of ['layouts/darkfactory.json', 'layouts/darkfactory-wide.json']) {
    const layoutText = await readFile(join(root, layoutName), 'utf8');
    const layout = JSON.parse(layoutText);
    assert.equal(layout.terminal_menu, 'df-menu', layoutName);
    assert.equal(layoutText.includes('quote-comment'), false, layoutName);
  }

  const forbidden = [
    ['email', /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i],
    ['encoded_email_username', /[a-z0-9._%+-]+_(?:gmail|outlook|hotmail|yahoo|icloud|protonmail)_(?:com|net|org|me)\b/i],
    ['tailscale_domain', /\b[a-z0-9.-]+\.ts\.net\b/i],
    ['private_ipv4', /\b(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2})\b/],
    ['tailscale_ipv6', /\bfd7a:115c:a1e0(?::[0-9a-f]{0,4}){0,4}\b/i],
    ['home_username_path', /\/(?:home|Users)\/[a-z0-9.][\w.-]*/i],
  ];
  const violations = [];
  for (const name of files) {
    const content = await readFile(join(root, name), 'utf8');
    if (name.endsWith('.json')) {
      try { JSON.parse(content); } catch { violations.push(`${name}:invalid_json`); }
    }
    if (/\.(?:js|mjs)$/.test(name)) {
      const syntax = spawnSync(process.execPath, ['--input-type=module', '--check', '-'], {
        input: content,
        encoding: 'utf8',
      });
      if (syntax.status !== 0) violations.push(`${name}:invalid_js`);
    }
    for (const [kind, pattern] of forbidden) if (pattern.test(content)) violations.push(`${name}:${kind}`);
  }
  assert.deepEqual(violations, [], violations.join(', '));
});


test('preview renderer: staged files carry cached rotate, 180dpi RGB inversion and ctrl-wheel behavior', async () => {
  const root = join(repoRoot, 'ops/herdr/app');
  const [renderPy, previewMain] = await Promise.all([
    readFile(join(root, 'mods/file-preview/render.py'), 'utf8'),
    readFile(join(root, 'mods/file-preview/main.js'), 'utf8'),
  ]);
  assert.match(renderPy, /"pdftoppm", "-png", "-r", "180"/);
  assert.match(renderPy, /ImageOps\.invert\(im\)/);
  assert.match(previewMain, /on_scroll_wheel\(handleWheel\)/);
  assert.match(previewMain, /e\?\.modifiers\?\.control/);
  assert.match(previewMain, /args\.push\(String\(this\.lastMtime\)\)/);

});

test('preview renderer: deploy installs 0700, restores mode for identical bytes and rejects invalid rendered Python', async t => {
  const fixture = await appFixture(t, {
    'mods/file-preview/render.py': 'print("preview renderer fixture")\n',
  });
  const source = join(fixture.repoRoot, 'ops/herdr/app/mods/file-preview/render.py');
  await chmod(source, 0o755);
  const plan = await deploy.planAppDeploy(appOptions(fixture, {}));
  assert.equal(plan.files.length, 1);
  await deploy.applyAppDeploy(plan, { apply: true });
  const target = join(fixture.targetDir, 'mods/file-preview/render.py');
  const rendered = await readFile(target);
  assert.equal((await stat(target)).mode & 0o777, 0o700);

  await chmod(target, 0o644);
  await deploy.applyAppDeploy(plan, { apply: true });
  assert.equal((await stat(target)).mode & 0o777, 0o700);
  assert.deepEqual(await readFile(target), rendered);

  const invalid = await appFixture(t, {
    'mods/file-preview/render.py': 'value = __DF_HOST__\n',
  });
  await assert.rejects(
    deploy.planAppDeploy(appOptions(invalid, { HOST: ')' })),
    error => /python|render\.py|rendered/i.test(error.message),
  );
});

test('preview renderer: Node-only planning permits literal bytes, never unchecked Python substitutions', async t => {
  const literal = 'print("literal")\n';
  const fixture = await appFixture(t, {
    'mods/file-preview/render.py': literal,
  });
  const source = join(fixture.repoRoot, 'ops/herdr/app/mods/file-preview/render.py');
  const emptyPath = await mkdtemp(join(tmpdir(), 'df-no-python-'));
  t.after(() => rm(emptyPath, { recursive: true, force: true }));
  const originalPath = process.env.PATH;
  process.env.PATH = emptyPath;
  try {
    const plan = await deploy.planAppDeploy(appOptions(fixture, {}));
    const entry = plan.files.find(file => file.name === 'mods/file-preview/render.py');
    assert.deepEqual(entry.content, Buffer.from(literal));
    assert.equal(entry.mode, 0o700);
    const dry = await deploy.applyAppDeploy(plan);
    assert.equal(dry.dryRun, true);
    await assert.rejects(lstat(fixture.targetDir), { code: 'ENOENT' }, 'literal dry-run wrote target');

    await writeFile(source, 'print("__DF_NAME__")\n');
    await assert.rejects(
      deploy.planAppDeploy(appOptions(fixture, { NAME: 'rendered' })),
      { message: 'python_validator_unavailable:mods/file-preview/render.py' },
    );
    await assert.rejects(lstat(fixture.targetDir), { code: 'ENOENT' }, 'unchecked substitution wrote target');

    await writeFile(source, Buffer.concat([Buffer.from('print("literal")\n'), Buffer.from([0])]));
    await assert.rejects(
      deploy.planAppDeploy(appOptions(fixture, {})),
      { message: 'rendered_python_invalid:mods/file-preview/render.py' },
    );
    await assert.rejects(lstat(fixture.targetDir), { code: 'ENOENT' }, 'NUL-bearing literal wrote target');
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});

test('Herdr app: API renders nested files without execution and preserves backups idempotently', async t => {
  const fixture = await appFixture(t, simpleApp);
  const plan = await deploy.planAppDeploy(appOptions(fixture, { HOST: 'unit-host' }));
  assert.deepEqual(plan.files.map(file => file.name).sort(), [
    'keys.json', 'mods/a/main.js', 'mods/b/main.js',
  ]);
  const dry = await deploy.applyAppDeploy(plan);
  assert.equal(dry.dryRun, true);
  await assert.rejects(lstat(fixture.targetDir), { code: 'ENOENT' }, 'dry-run created target');

  const aTarget = join(fixture.targetDir, 'mods/a/main.js');
  await mkdir(dirname(aTarget), { recursive: true });
  await writeFile(aTarget, 'stale original\n');
  const applied = await deploy.applyAppDeploy(plan, { apply: true });
  assert.equal(applied.dryRun, false);
  const renderedA = 'export const host = "unit-host";\n';
  const renderedKeys = '{"host":"unit-host"}';
  assert.equal(await readFile(aTarget, 'utf8'), renderedA);
  assert.equal(await readFile(join(fixture.targetDir, 'mods/b/main.js'), 'utf8'), simpleApp['mods/b/main.js']);
  assert.equal(await readFile(join(fixture.targetDir, 'keys.json'), 'utf8'), renderedKeys);
  assert.equal(await readFile(`${aTarget}.bak`, 'utf8'), 'stale original\n');
  const manifestPath = join(fixture.targetDir, '.herdr-app-deploy.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(manifest.sha, fixture.sha);
  assert.deepEqual(Object.fromEntries(manifest.files.map(file => [file.name, file.sha256])), {
    'keys.json': sha256(renderedKeys),
    'mods/a/main.js': sha256(renderedA),
    'mods/b/main.js': sha256(simpleApp['mods/b/main.js']),
  });

  const receiptBefore = await stat(manifestPath);
  const again = await deploy.applyAppDeploy(plan, { apply: true });
  assert.deepEqual(Object.fromEntries(again.actions.map(action => [action.name, action.action])), {
    'keys.json': 'unchanged',
    'mods/a/main.js': 'unchanged',
    'mods/b/main.js': 'unchanged',
  });
  assert.equal(again.manifestUnchanged, true);
  assert.deepEqual(again.manifest, JSON.parse(await readFile(manifestPath, 'utf8')));
  assert.equal((await stat(manifestPath)).ino, receiptBefore.ino);

  const duplicated = [manifest.files[0], manifest.files[0], manifest.files[2]];
  await writeFile(manifestPath, `${JSON.stringify({ ...manifest, files: duplicated }, null, 2)}\n`);
  const repaired = await deploy.applyAppDeploy(plan, { apply: true });
  assert.equal(repaired.manifestUnchanged, undefined);
  assert.deepEqual(JSON.parse(await readFile(manifestPath, 'utf8')).files, manifest.files);

  await writeFile(aTarget, 'local drift\n');
  await deploy.applyAppDeploy(plan, { apply: true });
  assert.equal(await readFile(`${aTarget}.bak`, 'utf8'), 'stale original\n');
});

test('Herdr app: plan validation rejects unresolved placeholders and invalid rendered content', async t => {
  const cases = [
    ['.json', '{"host":"__DF_HOST__"}', {}, 'unresolved_placeholder:HOST:nested/b.json'],
    ['.json', '{"host":"__DF_HOST__"}', { HOST: '__DF_NEW__' }, 'unresolved_placeholder:NEW:nested/b.json'],
    ['.json', '{"n":__DF_EXPR__}', { EXPR: ')' }, 'nested/b.json'],
    ['.js', 'export const n = __DF_EXPR__;\n', { EXPR: ')' }, 'nested/b.js'],
    ['.mjs', 'export const n = __DF_EXPR__;\n', { EXPR: ')' }, 'nested/b.mjs'],
  ];
  for (const [extension, template, vars, expected] of cases) {
    const name = `nested/b${extension}`;
    const fixture = await appFixture(t, { 'a.txt': 'safe', [name]: template });
    const rejection = deploy.planAppDeploy(appOptions(fixture, vars));
    if (expected.includes(':')) await assert.rejects(rejection, { message: expected });
    else await assert.rejects(rejection, error => error.message.includes(expected));
    await assert.rejects(lstat(fixture.targetDir), { code: 'ENOENT' }, `target written for ${name}`);
  }

  const adjacent = await appFixture(t, { 'label.txt': '__DF_GROUP__HOST____DF_PORT__' });
  const adjacentPlan = await deploy.planAppDeploy(appOptions(adjacent, { GROUP__HOST: 'unit:', PORT: '123' }));
  assert.deepEqual(adjacentPlan.files.find(file => file.name === 'label.txt').content, Buffer.from('unit:123'));

  const invalidUtf8 = await appFixture(t, { 'nested/b.json': '{}' });
  const invalidJson = join(invalidUtf8.repoRoot, 'ops/herdr/app/nested/b.json');
  await writeFile(invalidJson, Buffer.from([0xff]));
  await assert.rejects(deploy.planAppDeploy(appOptions(invalidUtf8, {})),
    { message: 'rendered_json_invalid:nested/b.json' });
});

test('Herdr app: CLI dry-runs by default, applies with explicit flag and rejects conflicting modes', async t => {
  const fixture = await appFixture(t, simpleApp);
  await rename(join(fixture.repoRoot, 'ops/herdr/app'), join(fixture.repoRoot, 'custom'));
  const varsFile = join(fixture.repoRoot, 'vars.json');
  await writeFile(varsFile, JSON.stringify({ HOST: 'cli-host' }));
  const base = [
    '--repo-root', fixture.repoRoot,
    '--target-dir', fixture.targetDir,
    '--sha', fixture.sha,
    '--app-dir', 'custom',
    '--vars-file', varsFile,
  ];
  const run = extra => spawnSync(process.execPath, [deployScript, ...base, ...extra], { encoding: 'utf8' });
  for (const extra of [[], ['--dry-run']]) {
    const result = run(extra);
    assert.equal(result.status, 0, result.stderr);
    assert.match(`${result.stdout}\n${result.stderr}`, /dry-run|no files/i);
    await assert.rejects(lstat(fixture.targetDir), { code: 'ENOENT' }, 'dry-run wrote target');
  }
  const applied = run(['--apply']);
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(await readFile(join(fixture.targetDir, 'mods/a/main.js'), 'utf8'), 'export const host = "cli-host";\n');
  assert.notEqual(run(['--files', 'ops/herdr/app/keys.json']).status, 0, '--files accepted with --app-dir');
  assert.notEqual(run(['--dry-run', '--apply']).status, 0, 'conflicting write flags accepted');
});

test('Herdr app: source and target symlinks are rejected before any write', async t => {
  const sourceFixture = await appFixture(t, simpleApp);
  const outsideSource = join(sourceFixture.repoRoot, 'outside.js');
  await writeFile(outsideSource, 'export const outside = true;\n');
  await symlink(outsideSource, join(sourceFixture.repoRoot, 'ops/herdr/app/mods/a/evil.js'));
  await assert.rejects(
    deploy.planAppDeploy(appOptions(sourceFixture, { HOST: 'unit-host' })),
    error => /mods\/a\/evil\.js|symlink|escape/i.test(error.message),
  );

  const targetFixture = await appFixture(t, { 'a.txt': 'safe', ...simpleApp });
  await mkdir(targetFixture.targetDir, { recursive: true });
  const outsideTarget = join(targetFixture.repoRoot, 'outside-target');
  await mkdir(outsideTarget);
  await symlink(outsideTarget, join(targetFixture.targetDir, 'mods'));
  const plan = await deploy.planAppDeploy(appOptions(targetFixture, { HOST: 'unit-host' }));
  for (const options of [{ apply: false }, { apply: true }]) {
    await assert.rejects(deploy.applyAppDeploy(plan, options), error => /symlink|target/i.test(error.message));
  }
  assert.deepEqual(await readdir(outsideTarget), []);
  await assert.rejects(lstat(join(targetFixture.targetDir, 'a.txt')), { code: 'ENOENT' }, 'harmless early file written');

  const backupFixture = await appFixture(t, simpleApp);
  const targetFile = join(backupFixture.targetDir, 'mods/a/main.js');
  await mkdir(dirname(targetFile), { recursive: true });
  await writeFile(targetFile, 'stale original\n');
  const backupVictim = join(backupFixture.repoRoot, 'backup-victim');
  const manifestVictim = join(backupFixture.repoRoot, 'manifest-victim');
  await writeFile(backupVictim, 'backup victim\n');
  await writeFile(manifestVictim, 'manifest victim\n');
  const backupPlan = await deploy.planAppDeploy(appOptions(backupFixture, { HOST: 'unit-host' }));
  const backupLink = `${targetFile}.bak`;
  await symlink(backupVictim, backupLink);
  await assert.rejects(deploy.applyAppDeploy(backupPlan, { apply: true }), error => /symlink|backup/i.test(error.message));
  assert.equal(await readFile(backupVictim, 'utf8'), 'backup victim\n');
  assert.equal(await readFile(targetFile, 'utf8'), 'stale original\n');
  await assert.rejects(lstat(join(backupFixture.targetDir, 'keys.json')), { code: 'ENOENT' }, 'early file written despite backup symlink');
  await rm(backupLink);

  const manifestLink = join(backupFixture.targetDir, '.herdr-app-deploy.json');
  await symlink(manifestVictim, manifestLink);
  await assert.rejects(deploy.applyAppDeploy(backupPlan, { apply: true }), error => /symlink|manifest/i.test(error.message));
  assert.equal(await readFile(manifestVictim, 'utf8'), 'manifest victim\n');
  assert.equal(await readFile(targetFile, 'utf8'), 'stale original\n');
  await assert.rejects(lstat(join(backupFixture.targetDir, 'keys.json')), { code: 'ENOENT' }, 'early file written despite manifest symlink');
  await assert.rejects(lstat(join(backupFixture.targetDir, 'mods/b/main.js')), { code: 'ENOENT' }, 'later file written despite manifest symlink');
  await rm(manifestLink);
});

test('Herdr app: git provenance accepts clean requested files and rejects dirty or missing sources', async t => {
  const fixture = await appFixture(t, {
    'mods/a/main.js': 'export const host = "__DF_HOST__";\n',
    'keys.json': '{"host":"__DF_HOST__"}',
  });
  const git = args => {
    const result = spawnSync('git', args, { cwd: fixture.repoRoot, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git(['init', '-q']);
  git(['config', 'user.name', 'Herdr Test']);
  git(['config', 'user.email', 'herdr-test']);
  git(['add', 'ops/herdr/app/mods/a/main.js', 'ops/herdr/app/keys.json']);
  git(['commit', '-q', '-m', 'fixture']);
  const sha = git(['rev-parse', 'HEAD']);
  const options = appOptions(fixture, { HOST: 'git-host' }, { sha });
  await deploy.planAppDeploy(options);

  const source = join(fixture.repoRoot, 'ops/herdr/app/mods/a/main.js');
  const original = await readFile(source, 'utf8');
  await writeFile(source, 'export const host = "altered";\n');
  await assert.rejects(deploy.planAppDeploy(options), error => /git|mismatch|mods\/a\/main\.js/i.test(error.message));
  await writeFile(source, original);
  await rm(join(fixture.repoRoot, 'ops/herdr/app/keys.json'));
  await assert.rejects(deploy.planAppDeploy(options), error => /git|missing|keys\.json/i.test(error.message));
});

const needsYouRow = () => ({
  id: 'q1',
  kind: 'question',
  severity: 'warning',
  project: 'darkfactory',
  taskId: '42',
  title: 'Decision <b>',
  prompt: 'Choose <x>',
  evidence: 'trace',
  options: ['approve', 'decline'],
  action: { type: 'answer', questionId: 'Q-1', cli: 'question-gate answer Q-1' },
});
const needsYouSnap = (overrides = {}) => ({
  ...darkfactorySnap(),
  ts: Date.now(),
  running: [],
  queued: [],
  needsOwner: [],
  needsYou: [needsYouRow()],
  needsYouCount: 1,
  ownerWriteEnabled: false,
  ...overrides,
});
const renderNeedsYou = mapInstance => {
  if (mapInstance.boardView !== 'needsYou') host.shared.set('df.mapTab', 'needsYou');
  return mapInstance.render();
};
const clickNeedsYou = (mapInstance, id, tasks = []) => {
  const node = byId(renderNeedsYou(mapInstance), id);
  assert.ok(node, `missing ${id}`);
  assert.equal(typeof node.events?.on_click, 'function');
  clickWithSpawn(node, spawnCx(tasks));
  return node;
};

test('Needs You: status pill opens the inbox and renders untrusted text literally', () => {
  workspace();
  const status = new Status(); status.init();
  const mapInstance = new FactoryMap(); mapInstance.init();
  const snap = needsYouSnap();
  status.snap = snap;
  mapInstance.snap = snap;

  const pill = byId(status.render(), 'df-needs-you-pill');
  assert.ok(pill, 'missing df-needs-you-pill');
  assert.equal(textOf(pill), 'Needs you · 1');
  assert.equal(typeof pill.events?.on_click, 'function');
  assert.equal(host.execCalls.length, 0, 'rendering must not execute local commands');
  clickWithSpawn(pill, spawnCx());

  const rendered = mapInstance.render();
  assert.equal(host.shared.get('df.mapTab'), null, 'map render consumes df.mapTab');
  assert.equal(mapInstance.tab, 'board');
  assert.equal(mapInstance.boardView, 'needsYou');
  assert.ok(byId(rendered, 'board-scroll'));
  const text = textOf(rendered);
  assert.ok(text.includes('Decision <b>'), 'title markup is literal text');
  assert.ok(text.includes('Choose <x>'), 'prompt markup is literal text');
  assert.ok(text.includes('trace'));
  assert.equal(text.includes('Live darkfactory card'), false, 'non-inbox board cards are absent');
  assert.equal(byId(rendered, 'board-task-darkfactory-42'), undefined);
  assert.equal(host.execCalls.length, 0, 'inbox rendering must not execute local commands');

  for (const unknown of [
    needsYouSnap({ needsYou: [], needsYouCount: 0 }),
    needsYouSnap({ needsYou: undefined, needsYouCount: undefined }),
  ]) {
    status.snap = unknown;
    assert.equal(byId(status.render(), 'df-needs-you-pill'), undefined);
  }
  status.snap = null;
  const offline = status.render();
  assert.equal(byId(offline, 'df-needs-you-pill'), undefined);
  assert.match(textOf(offline), /board offline/i);
});

test('Needs You: read-only inbox copies CLI as a separate safe exec argument and never posts', async t => {
  workspace();
  const mapInstance = new FactoryMap(); mapInstance.init();
  const row = needsYouRow();
  mapInstance.snap = needsYouSnap({ needsYou: [row], ownerWriteEnabled: false });
  const fetches = [];
  t.mock.method(globalThis, 'fetch', async (...args) => {
    fetches.push(args);
    return { ok: true, json: async () => ({}) };
  });
  host.execImpl = async () => ({ code: 0, stdout: '' });

  const first = renderNeedsYou(mapInstance);
  assert.equal(host.execCalls.length, 0, 'rendering must not cause side effects');
  assert.equal(byId(first, 'needs-submit'), undefined, 'read-only mode must not render batch submit');

  const tasks = [];
  clickNeedsYou(mapInstance, 'needs-copy-0', tasks);
  await Promise.all(tasks);
  assert.equal(host.execCalls.length, 1);
  const [, args, options] = host.execCalls[0];
  assert.ok(Array.isArray(args), 'copy command arguments must be an argv array');
  const cliIndex = args.indexOf(row.action.cli);
  assert.ok(cliIndex > 0, 'CLI text is passed as its own argv element');
  assert.equal(args.filter((arg, index) => index !== cliIndex && String(arg).includes(row.action.cli)).length, 0,
    'CLI text is not interpolated into another command argument');
  assert.equal(options?.on ?? 'local', 'local');
  assert.equal(fetches.some(([, options]) => String(options?.method ?? 'GET').toUpperCase() !== 'GET'), false,
    'read-only Copy CLI never posts');
});

test('Needs You: enabled inbox submits one safe curl batch and renders the applied receipt', async () => {
  workspace();
  const mapInstance = new FactoryMap(); mapInstance.init();
  mapInstance.snap = needsYouSnap({ ownerWriteEnabled: true });
  host.execImpl = async () => ({
    code: 0,
    stdout: JSON.stringify({ ok: true, results: [{ id: 'q1', status: 'applied' }] }),
  });

  renderNeedsYou(mapInstance);
  assert.equal(host.execCalls.length, 0, 'rendering must not cause side effects');
  const selectTasks = [];
  clickNeedsYou(mapInstance, 'needs-option-0-0', selectTasks);
  await Promise.all(selectTasks);
  const submitTasks = [];
  clickNeedsYou(mapInstance, 'needs-submit', submitTasks);
  await Promise.all(submitTasks);

  assert.equal(host.execCalls.length, 1);
  const [command, args, options] = host.execCalls[0];
  assert.equal(command, 'curl');
  assert.ok(Array.isArray(args));
  assert.equal(args[args.indexOf('--variable') + 1], '%DF_CONTROL_ROOM_WRITE_TOKEN');
  const expandHeader = args[args.indexOf('--expand-header') + 1];
  assert.match(String(expandHeader), /Authorization:\s*Bearer/);
  assert.ok(String(expandHeader).includes('DF_CONTROL_ROOM_WRITE_TOKEN'));
  assert.equal(JSON.stringify(args).includes('owner-secret-token'), false);
  assert.equal(args.includes('__DF_CONTROL_ROOM_URL__/api/owner/answer-batch'), true);
  const { items: payload } = JSON.parse(args[args.indexOf('--json') + 1]);
  assert.ok(Array.isArray(payload));
  assert.equal(payload.length, 1);
  assert.equal(payload[0].id, 'q1');
  assert.equal(payload[0].taskId, '42');
  assert.equal(payload[0].choice, 'approve');
  assert.equal(payload[0].answer, 'approve');
  assert.equal(typeof payload[0].idempotencyKey, 'string');
  assert.notEqual(payload[0].idempotencyKey.trim(), '');
  assert.equal(options?.on ?? 'local', 'local');

  const receipt = textOf(mapInstance.render());
  assert.match(receipt, /q1/);
  assert.match(receipt, /applied/i);
});

test('Needs You: stale submit handlers cannot send after read-only or refresh failure', async () => {
  for (const failure of ['read-only', 'refresh-failure']) {
    workspace();
    const mapInstance = new FactoryMap(); mapInstance.init();
    const healthy = needsYouSnap({ ownerWriteEnabled: true });
    mapInstance.snap = healthy;
    host.execImpl = async () => ({ code: 0, stdout: JSON.stringify({ ok: true, results: [] }) });

    const selectTasks = [];
    clickNeedsYou(mapInstance, 'needs-option-0-0', selectTasks);
    await Promise.all(selectTasks);
    const captured = byId(mapInstance.render(), 'needs-submit');
    assert.ok(captured, `missing enabled submit before ${failure}`);
    assert.equal(typeof captured.events?.on_click, 'function');

    if (failure === 'read-only') mapInstance.snap = { ...healthy, ownerWriteEnabled: false };
    else mapInstance.error = 'Snapshot unreachable';
    mapInstance.render();
    const before = host.execCalls.length;
    const staleTasks = [];
    clickWithSpawn(captured, spawnCx(staleTasks));
    await Promise.all(staleTasks);
    assert.equal(host.execCalls.length, before, `captured submit must not send after ${failure}`);
  }
});

test('Needs You: failed network submit retries with the same idempotency key', async () => {
  workspace();
  const mapInstance = new FactoryMap(); mapInstance.init();
  mapInstance.snap = needsYouSnap({ ownerWriteEnabled: true });
  let attempts = 0;
  host.execImpl = async () => {
    attempts += 1;
    return attempts === 1
      ? { code: 28, stdout: '', stderr: 'network timeout' }
      : { code: 0, stdout: JSON.stringify({ ok: true, results: [{ id: 'q1', status: 'applied' }] }) };
  };

  const selectTasks = [];
  clickNeedsYou(mapInstance, 'needs-option-0-0', selectTasks);
  await Promise.all(selectTasks);
  const keys = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const tasks = [];
    clickNeedsYou(mapInstance, 'needs-submit', tasks);
    await Promise.all(tasks);
    assert.equal(host.execCalls.length, attempt + 1, `submit attempt ${attempt + 1} did not execute curl`);
    const args = host.execCalls.at(-1)?.[1];
    assert.ok(Array.isArray(args));
    const { items } = JSON.parse(args[args.indexOf('--json') + 1]);
    keys.push(items[0].idempotencyKey);
  }
  assert.equal(host.execCalls.length, 2);
  assert.ok(keys[0]);
  assert.equal(keys[1], keys[0], 'network retry reuses the idempotency key');
});

test('Needs You: inbox reaches all rows, toggles selection, caps twenty and posts a multi-row batch', async () => {
  workspace();
  const mapInstance = new FactoryMap(); mapInstance.init();
  const rows = Array.from({ length: 105 }, (_, index) => ({
    ...needsYouRow(),
    id: `q${index}`,
    taskId: `T${index}`,
    title: `Decision ${index}`,
    action: { type: 'answer', questionId: `Q-${index}`, cli: `question-gate answer Q-${index}` },
  }));
  mapInstance.snap = needsYouSnap({
    needsYou: rows,
    needsYouCount: rows.length,
    ownerWriteEnabled: true,
  });
  host.execImpl = async (command, args) => {
    const { items } = JSON.parse(args[args.indexOf('--json') + 1]);
    return { code: 0, stdout: JSON.stringify({
      ok: true,
      results: items.map(item => ({ id: item.id, status: 'applied' })),
    }) };
  };

  assert.ok(byId(renderNeedsYou(mapInstance), 'needs-row-104'), 'row 105 remains reachable');
  const toggleTasks = [];
  clickNeedsYou(mapInstance, 'needs-option-0-0', toggleTasks);
  await Promise.all(toggleTasks.splice(0));
  clickNeedsYou(mapInstance, 'needs-option-0-0', toggleTasks);
  await Promise.all(toggleTasks);
  assert.equal(mapInstance.needsYouSelections.size, 0, 'clicking the same option toggles it off');

  for (let index = 0; index < 20; index++) {
    const tasks = [];
    clickNeedsYou(mapInstance, `needs-option-${index}-0`, tasks);
    await Promise.all(tasks);
  }
  assert.equal(mapInstance.needsYouSelections.size, 20);
  assert.match(textOf(renderNeedsYou(mapInstance)), /20 of 20 selected/);
  const extra = byId(renderNeedsYou(mapInstance), 'needs-option-20-0');
  assert.ok(extra);
  assert.notEqual(typeof extra.events?.on_click, 'function', '21st new selection is disabled at the cap');
  assert.equal(textOf(byId(renderNeedsYou(mapInstance), 'needs-submit')), 'Submit 20 answer(s)');

  const submitTasks = [];
  clickNeedsYou(mapInstance, 'needs-submit', submitTasks);
  await Promise.all(submitTasks);
  assert.equal(host.execCalls.length, 1);
  const args = host.execCalls[0][1];
  const { items } = JSON.parse(args[args.indexOf('--json') + 1]);
  assert.equal(items.length, 20);
  assert.deepEqual(items.slice(0, 2).map(item => [item.id, item.taskId, item.answer]), [
    ['q0', 'T0', 'approve'],
    ['q1', 'T1', 'approve'],
  ]);
  assert.equal(items[19].id, 'q19');
  assert.equal(items[0].idempotencyKey, 'herdr:q0:0');
  assert.equal(mapInstance.needsYouSelections.size, 0, 'applied selections are cleared');
  const receipt = textOf(mapInstance.render());
  assert.match(receipt, /q19/);
  assert.match(receipt, /applied/);
});

test('Needs You: typed HTTP rejection and malformed receipt do not masquerade as confirmation', async () => {
  for (const fixture of [
    { exec: { code: 22, stdout: JSON.stringify({ ok: false, error: 'forbidden' }) }, status: 'rejected', text: /forbidden/ },
    { exec: { code: 0, stdout: JSON.stringify({ results: [{ id: 'q1', status: 'applied' }] }) }, status: 'unknown', text: /malformed receipt/i },
  ]) {
    workspace();
    const mapInstance = new FactoryMap(); mapInstance.init();
    mapInstance.snap = needsYouSnap({ ownerWriteEnabled: true });
    host.execImpl = async () => fixture.exec;
    const selectTasks = [];
    clickNeedsYou(mapInstance, 'needs-option-0-0', selectTasks);
    await Promise.all(selectTasks);
    const submitTasks = [];
    clickNeedsYou(mapInstance, 'needs-submit', submitTasks);
    await Promise.all(submitTasks);
    const receipt = textOf(mapInstance.render());
    assert.match(receipt, new RegExp(fixture.status, 'i'));
    assert.match(receipt, fixture.text);
    assert.equal(mapInstance.needsYouSelections.size, 1, 'unconfirmed or rejected selection remains retryable');
  }
});

test('Needs You: clipboard failure is surfaced without hiding the safe command', async () => {
  workspace();
  const mapInstance = new FactoryMap(); mapInstance.init();
  mapInstance.snap = needsYouSnap({ ownerWriteEnabled: false });
  host.execImpl = async () => ({ code: 1, stdout: '', stderr: 'missing clipboard' });
  const tasks = [];
  clickNeedsYou(mapInstance, 'needs-copy-0', tasks);
  await Promise.all(tasks);
  const rendered = textOf(mapInstance.render());
  assert.match(rendered, /Clipboard unavailable; copy the command shown\./);
  assert.match(rendered, /question-gate answer Q-1/);
  assert.equal(rendered.includes('missing clipboard'), false, 'raw clipboard stderr is not exposed');
});

test('Needs You: active board has a real top inbox section and plain board navigation returns to Active', () => {
  workspace();
  const mapInstance = new FactoryMap(); mapInstance.init();
  mapInstance.snap = needsYouSnap();
  mapInstance.tab = 'board';
  mapInstance.boardView = 'active';
  const rendered = mapInstance.render();
  assert.ok(byId(rendered, 'needs-you-heading'), 'active board includes the inbox section');
  assert.equal(byId(rendered, 'board-needs-you-banner'), undefined, 'duplicate banner link is removed');
  const flat = nodes(rendered);
  const headingIndex = flat.findIndex(node => node.key === 'needs-you-heading');
  const filterIndex = flat.findIndex(node => node.key === 'st-all');
  assert.ok(headingIndex >= 0 && filterIndex >= 0 && headingIndex < filterIndex,
    'inbox section precedes board state filters');

  mapInstance.boardView = 'needsYou';
  host.shared.set('df.mapTab', 'board');
  mapInstance.render();
  assert.equal(mapInstance.boardView, 'active');
  assert.equal(host.shared.get('df.mapTab'), null);
});

test('hibernated Spaces role: zzz wakes the exact saved harness once, expired opens clean with notice', async () => {
  const { default: Spaces } = await importWorkspaceMod('spaces');
  for (const response of [ { status: 'resume', harness: 'agy', sessionId: 'abc-123', agySkipPermissions: true }, { status: 'resume', harness: 'codex', sessionId: 'abc-123' }, { status: 'expired' }, { status: 'resume', harness: 'agy', sessionId: '--unsafe' } ]) {
    workspace();
    const { space, registry } = roleSpaceFixture();
    space.id = 'cloud-worker/opt';
    host.spaces = [space]; host.shared.set('df.roles', registry);
    const entry = { spaceId: 'opt', roleId: 'tracker', tabId: 'old', address: 't7', ticket: '12345678-1234-4567-8901-1234567890ab' };
    const calls = [];
    host.execImpl = async (cmd, args, opts) => {
      if (cmd !== '__DF_WORKER_HOME__/.local/bin/df-hibernator') return { code: 1, stdout: '' };
      calls.push([args,opts.on]);
      return { code: 0, stdout: JSON.stringify(args[0] === 'list' ? [entry] : args[0] === 'claim' ? response : {}) };
    };
    const view = new Spaces(); await initWorkspaceView(view);
    const row = byId(view.render(), 'space-role-cloud-worker/opt-tracker');
    assert.match(textOf(row), /zzz/);
    assert.deepEqual(host.actions, []);
    await activateRow(row);
    assert.ok(calls.every(([,machine]) => machine === 'cloud-worker'));
    assert.ok(calls.some(([args]) => JSON.stringify(args) === JSON.stringify(['claim','opt','tracker',entry.ticket,space.folder])));
    const launches = host.actions.filter(([action]) => action === 'tab.new');
    if (response.sessionId === '--unsafe') { assert.equal(launches.length, 0); continue; }
    const argv = response.status === 'expired' ? expectedRoleLaunch[1].argv : response.harness === 'agy' ? ['agy','--resume','abc-123','--dangerously-skip-permissions'] : ['codex','resume','abc-123'];
    assert.deepEqual(launches, [['tab.new', { ...expectedRoleLaunch[1], space: space.id, argv }]]);
    if (response.status === 'expired') assert.match(JSON.stringify(host.notifications), /expired/i);
    await activateRow(row);
    assert.equal(host.actions.filter(([action]) => action === 'tab.new').length, 1);
  }
});

test('hibernated Spaces role regression: duplicate clicks share one claim and a newer tab vetoes a stale row', async () => {
  const { default: Spaces } = await importWorkspaceMod('spaces');
  const install = response => {
    workspace();
    const { space, registry } = roleSpaceFixture();
    space.id = 'cloud-worker/opt';
    host.spaces = [space]; host.shared.set('df.roles', registry);
    const entry = { spaceId: 'opt', roleId: 'tracker', tabId: 'old', address: 't7', ticket: '12345678-1234-4567-8901-1234567890ab' };
    const calls = [];
    host.execImpl = async (cmd, args, opts) => {
      if (cmd !== '__DF_WORKER_HOME__/.local/bin/df-hibernator') return { code: 1, stdout: '' };
      calls.push(args);
      return { code: 0, stdout: JSON.stringify(args[0] === 'list' ? [entry] : args[0] === 'claim' ? response : {}) };
    };
    return { space, entry, calls };
  };

  let fixture = install({ status: 'resume', harness: 'agy', sessionId: 'abc-123' });
  let view = new Spaces(); await initWorkspaceView(view);
  let row = byId(view.render(), 'space-role-cloud-worker/opt-tracker');
  assert.match(textOf(row), /zzz/);
  await Promise.all([activateRow(row), activateRow(row)]);
  assert.equal(fixture.calls.filter(args => args[0] === 'claim').length, 1, 'synchronous in-flight dedupe');
  assert.equal(host.actions.filter(([action]) => action === 'tab.new').length, 1);

  fixture = install({ status: 'resume', harness: 'agy', sessionId: 'abc-123' });
  view = new Spaces(); await initWorkspaceView(view);
  row = byId(view.render(), 'space-role-cloud-worker/opt-tracker');
  assert.match(textOf(row), /zzz/);
  fixture.space.tabs.push({ id: 'replacement', name: 'tracker', active: true });
  await activateRow(row);
  assert.equal(fixture.calls.filter(args => args[0] === 'claim').length, 0, 'stale receipt must not be claimed');
  assert.equal(host.actions.filter(([action]) => action === 'tab.new').length, 0);
  assert.deepEqual(host.actions.filter(([action]) => action === 'tab.select'), [['tab.select', { id: 'replacement' }]]);
});

test('hibernated Spaces role regression E: vanished receipt never silently fresh-launches, finished duplicate tab is ignored', async () => {
  const { default: Spaces } = await importWorkspaceMod('spaces');
  const install = () => {
    workspace();
    const { space, registry } = roleSpaceFixture();
    space.id = 'cloud-worker/opt';
    host.spaces = [space]; host.shared.set('df.roles', registry);
    const entry = { spaceId: 'opt', roleId: 'tracker', tabId: 'cloud-worker/old', address: 'cloud-worker/t7', ticket: '12345678-1234-4567-8901-1234567890ab' };
    host.execImpl = async (cmd, args) => cmd === '__DF_WORKER_HOME__/.local/bin/df-hibernator'
      ? { code: 0, stdout: JSON.stringify(args[0] === 'list' ? [entry] : { status: 'resume', harness: 'agy', sessionId: 'abc-123' }) }
      : { code: 1, stdout: '' };
    return { space, entry };
  };

  let fixture = install();
  let view = new Spaces(); await initWorkspaceView(view);
  let row = byId(view.render(), 'space-role-cloud-worker/opt-tracker');
  assert.match(textOf(row), /zzz/);
  view.hibernated.clear(); // refresh removal after render: captured receipt is stale
  await activateRow(row);
  assert.equal(host.actions.filter(([action]) => action === 'tab.new').length, 0);
  assert.match(JSON.stringify(host.notifications), /no longer current/i);

  fixture = install();
  fixture.space.tabs.push({ id: 'old-copy', name: 'tracker', status: 'finished', active: false });
  view = new Spaces(); await initWorkspaceView(view);
  row = byId(view.render(), 'space-role-cloud-worker/opt-tracker');
  assert.match(textOf(row), /zzz/, 'provably finished duplicate old tab must not be treated as a live replacement');
});

test('hibernated Spaces role regression E: worker readiness is rechecked before claim and after claim', async () => {
  const { default: Spaces } = await importWorkspaceMod('spaces');
  for (const when of ['before', 'after']) {
    workspace();
    const { space, registry } = roleSpaceFixture();
    space.id = 'cloud-worker/opt';
    host.spaces = [space]; host.shared.set('df.roles', registry);
    const entry = { spaceId: 'opt', roleId: 'tracker', tabId: 'old', address: 't7', ticket: '12345678-1234-4567-8901-1234567890ab' };
    const calls = [];
    host.execImpl = async (cmd, args) => {
      if (cmd !== '__DF_WORKER_HOME__/.local/bin/df-hibernator') return { code: 1, stdout: '' };
      calls.push(args);
      if (args[0] === 'claim' && when === 'after') host.machines = [{ name: 'cloud-worker', layout: 'rebuilding' }];
      return { code: 0, stdout: JSON.stringify(args[0] === 'list' ? [entry] : { status: 'resume', harness: 'agy', sessionId: 'abc-123' }) };
    };
    const view = new Spaces(); await initWorkspaceView(view);
    const row = byId(view.render(), 'space-role-cloud-worker/opt-tracker');
    assert.match(textOf(row), /zzz/);
    if (when === 'before') host.machines = [{ name: 'cloud-worker', layout: 'rebuilding' }];
    await activateRow(row);
    assert.equal(calls.filter(args => args[0] === 'claim').length, when === 'before' ? 0 : 1);
    assert.equal(host.actions.filter(([action]) => action === 'tab.new').length, 0);
    assert.equal(calls.filter(args => args[0] === 'ack').length, 0);
  }
});

test('hibernated Spaces role regression: AGY skip-permission posture is never elevated', async () => {
  const { default: Spaces } = await importWorkspaceMod('spaces');
  for (const response of [
    { status: 'resume', harness: 'agy', sessionId: 'abc-123', agySkipPermissions: false },
    { status: 'resume', harness: 'agy', sessionId: 'abc-123' },
  ]) {
    workspace();
    const { space, registry } = roleSpaceFixture();
    space.id = 'cloud-worker/opt';
    host.spaces = [space]; host.shared.set('df.roles', registry);
    const entry = { spaceId: 'opt', roleId: 'tracker', tabId: 'old', address: 't7', ticket: '12345678-1234-4567-8901-1234567890ab' };
    host.execImpl = async (cmd, args) => cmd === '__DF_WORKER_HOME__/.local/bin/df-hibernator'
      ? { code: 0, stdout: JSON.stringify(args[0] === 'list' ? [entry] : args[0] === 'claim' ? response : {}) }
      : { code: 1, stdout: '' };
    const view = new Spaces(); await initWorkspaceView(view);
    const row = byId(view.render(), 'space-role-cloud-worker/opt-tracker');
    assert.match(textOf(row), /zzz/);
    await activateRow(row);
    assert.deepEqual(host.actions.filter(([action]) => action === 'tab.new'), [['tab.new', {
      ...expectedRoleLaunch[1], space: space.id, argv: ['agy', '--resume', 'abc-123'],
    }]]);
  }
});

test('V16-TEL-02: Herdr Overview and Trends render FinOps provenance badges and API spend when present', () => {
  workspace();
  const view = new FactoryMap();
  view.init();
  view.tab = 'fleet';
  view.usageView = 'overview';
  view.snap = {
    finops: {
      ok: true,
      estimatedMonthCostEur: 3.4,
      provenance: {
        billing: { source: 'vm_uptime_estimate', verified_at: '2026-12-05T10:00:00Z' },
        vmSpend: { source: 'vm_uptime_estimate', verified_at: '2026-12-05T10:00:00Z' },
        apiSpend: { source: 'metered_api_log', verified_at: '2026-12-05T11:00:00Z' },
        credits: { source: 'manual_snapshot', verified_at: null },
      },
      totals: {
        spentTodayCostEur: 0.4,
        spentMonthCostEur: 3.4,
        projectedMonthCostEur: 12.0,
        vm_spend_eur: 3.4,
        api_spend_usd: 1.5,
        api_spend_eur: 1.38,
        provenance: { source: 'vm_uptime_estimate', verified_at: '2026-12-05T10:00:00Z' },
      },
      spendDynamics: {
        projectedMonthEur: 12.0,
        avgDailyEur: 0.4,
        series: [{ date: '2026-12-05', eur: 0.4 }],
        provenance: { source: 'vm_uptime_estimate', verified_at: '2026-12-05T10:00:00Z' },
      },
      computeVms: [
        { id: 'cloud-bb-worker', runningMinutesMonth: 120, costMonthEur: 3.4, costTodayEur: 0.4, source: 'metered' },
      ],
      cloudCredits: [
        {
          id: 'gcp_welcome',
          label: 'GCP Welcome Credit',
          totalEur: 270,
          remainingEur: 260,
          usedMonthEur: 0,
          source: 'static',
          provenanceSource: 'manual_snapshot',
          verifiedAt: '2026-11-24',
        },
        {
          id: 'gcp_ultra_monthly',
          label: 'Google AI Ultra Cloud Credit',
          monthlyEur: 35,
          remainingEur: 31.6,
          usedMonthEur: 3.4,
          source: 'estimated',
          provenanceSource: 'manual_snapshot',
          verifiedAt: null,
        },
      ],
      computeQuotas: [],
    },
  };

  const overviewText = textOf(view.renderFleetView(paletteForTest()));
  assert.match(overviewText, /VM est\./);
  assert.match(overviewText, /Snapshot 2026-11-24/);
  assert.match(overviewText, /Snapshot undated/);
  assert.match(overviewText, /\$1\.50/);
  assert.match(overviewText, /€1\.38/);

  view.usageView = 'trends';
  view.trendProvider = 'cloud';
  const trendsText = textOf(view.renderFleetView(paletteForTest()));
  assert.match(trendsText, /VM est\./);
  assert.match(trendsText, /\$1\.50/);

  // BigQuery Live with month_spend_eur only (no daily BQ spend): Month tile shows BQ Live while Today tile keeps VM est.
  view.snap.finops.provenance.billing = { source: 'bigquery_live', verified_at: '2026-12-05T11:30:00Z' };
  view.snap.finops.provenance.todaySpend = { source: 'vm_uptime_estimate', verified_at: '2026-12-05T10:00:00Z' };
  view.snap.finops.provenance.credits = { source: 'bigquery_live', verified_at: '2026-12-05T11:30:00Z' };
  view.snap.finops.totals.provenance = { source: 'bigquery_live', verified_at: '2026-12-05T11:30:00Z' };
  view.snap.finops.totals.todayProvenance = { source: 'vm_uptime_estimate', verified_at: '2026-12-05T10:00:00Z' };
  view.snap.finops.spendDynamics.provenance = { source: 'bigquery_live', verified_at: '2026-12-05T11:30:00Z' };
  view.snap.finops.cloudCredits[0].provenanceSource = 'bigquery_live';
  view.snap.finops.cloudCredits[0].verifiedAt = '2026-12-05T11:30:00Z';
  view.snap.finops.totals.api_spend_usd = 0;
  view.snap.finops.totals.api_spend_eur = 0;
  view.snap.finops.provenance.apiSpend = { source: 'metered_api_log', verified_at: null };

  view.usageView = 'overview';
  const bqOverviewTree = view.renderFleetView(paletteForTest());
  const bqOverview = textOf(bqOverviewTree);
  assert.match(bqOverview, /BQ Live/);
  assert.doesNotMatch(bqOverview, /Metered API/);
  const todayTile = byId(bqOverviewTree, 'finops-spend-today');
  const monthTile = byId(bqOverviewTree, 'finops-spend-month');
  assert.ok(todayTile, 'finops-spend-today tile must have stable id');
  assert.ok(monthTile, 'finops-spend-month tile must have stable id');
  assert.match(textOf(todayTile), /VM est\./);
  assert.doesNotMatch(textOf(todayTile), /BQ Live/);
  assert.match(textOf(monthTile), /BQ Live/);
  assert.doesNotMatch(textOf(monthTile), /VM est\./);

  // When BigQuery also provides daily spend, Today tile upgrades to BQ Live too.
  view.snap.finops.provenance.todaySpend = { source: 'bigquery_live', verified_at: '2026-12-05T11:30:00Z' };
  view.snap.finops.totals.todayProvenance = { source: 'bigquery_live', verified_at: '2026-12-05T11:30:00Z' };
  const bothBqTree = view.renderFleetView(paletteForTest());
  assert.match(textOf(byId(bothBqTree, 'finops-spend-today')), /BQ Live/);
  assert.match(textOf(byId(bothBqTree, 'finops-spend-month')), /BQ Live/);

  view.usageView = 'trends';
  const bqTrends = textOf(view.renderFleetView(paletteForTest()));
  assert.match(bqTrends, /BQ Live/);
});

test('V16-TEL-02: Herdr Overview and Trends render compact null-safe Factory & Hilbert Scorecard', () => {
  workspace();
  const view = new FactoryMap();
  view.init();
  view.tab = 'fleet';
  const c = paletteForTest();

  // Null / partial scorecard degrades without crashing or NaN/undefined leakage.
  for (const sc of [null, {}, { factory: null, hilbert: null }, {
    factory: { '24h': { merged: 0, first_pass_pct: null, avg_rounds: null, median_duration_ms: null, tokens: null, cache_hit_pct: null, api_equivalent_usd: null, pocket_usd: null }, '7d': null },
    hilbert: null,
  }]) {
    view.snap = { finops: { computeVms: [], cloudCredits: [], computeQuotas: [] }, scorecard: sc };
    for (const mode of ['overview', 'trends']) {
      view.usageView = mode;
      view.trendProvider = 'cloud';
      const txt = textOf(view.renderFleetView(c));
      assert.doesNotMatch(txt, /\bNaN\b|\bundefined\b/);
    }
  }

  // Populated Factory + Hilbert Scorecard renders in both Overview and Trends.
  view.snap = {
    finops: { computeVms: [], cloudCredits: [], computeQuotas: [] },
    scorecard: {
      generated_at: '2026-12-05T12:00:00Z',
      factory: {
        '24h': {
          attempts: 4, merged: 3, first_pass_pct: 75, avg_rounds: 1.5,
          median_duration_ms: 95_000, tokens: 420_000, cache_hit_pct: 62,
          api_equivalent_usd: 1.85, pocket_usd: 0.25,
        },
        '7d': {
          attempts: 12, merged: 10, first_pass_pct: 80, avg_rounds: 1.3,
          median_duration_ms: 88_000, tokens: 1_500_000, cache_hit_pct: 68,
          api_equivalent_usd: 6.4, pocket_usd: 0.9,
        },
      },
      hilbert: {
        '24h': {
          turns: 14, tokens: 180_000, cache_hit_pct: 55, tool_calls: 9,
          api_equivalent_usd: 0.72, pocket_usd: 0.42,
        },
        '7d': {
          turns: 64, tokens: 890_000, cache_hit_pct: 61, tool_calls: 41,
          api_equivalent_usd: 3.1, pocket_usd: 1.95,
        },
      },
    },
  };

  for (const mode of ['overview', 'trends']) {
    view.usageView = mode;
    view.trendProvider = 'cloud';
    const tree = view.renderFleetView(c);
    const card = byId(tree, 'scorecard-card');
    assert.ok(card, `scorecard-card missing in ${mode}`);
    const txt = textOf(card);
    assert.match(txt, /Factory/);
    assert.match(txt, /3 merged/);
    assert.match(txt, /75%/);
    assert.match(txt, /\$1\.85/);
    assert.match(txt, /\$0\.25/);
    assert.match(txt, /Hilbert/);
    assert.match(txt, /14 turns/);
    assert.match(txt, /9 tools/);
    assert.match(txt, /\$0\.42/);
  }

  // Unmeasured Hilbert tool_calls (null) renders "— tools" rather than fabricating "0 tools".
  view.snap.scorecard.hilbert['24h'].tool_calls = null;
  view.usageView = 'overview';
  const nullToolsText = textOf(byId(view.renderFleetView(c), 'scorecard-card'));
  assert.match(nullToolsText, /— tools/);
  assert.doesNotMatch(nullToolsText, /\b0 tools\b/);
});

function paletteForTest() {
  return {
    bg: '#000000', surface: '#181818', raised: '#1f1f1f', hover: '#262626',
    line: '#313131', text: '#ffffff', soft: '#d4d4d8', dim: '#9b9b9b', faint: '#686868',
    accent: '#e9a23b', accentBg: '#2f271c', done: '#3f7f57', doneText: '#70a784', doneBg: '#3f7f572e',
    danger: '#db6b67', dangerBg: '#db6b6724', region: '#18181880', card: '#181818', dot: '#31313160',
  };
}
