import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";
import test from "node:test";
import { host } from "./test-fixtures/workspace-host.mjs";
import {
  DF_BIN_REL, DF_BOOK_REL, DF_SERVE_ENV_REL,
  DF3_BIN_REL, DF3_BOOK_REL, DF3_SERVE_ENV_REL,
  LOCAL_API_SH, LOCAL_STATUS_SH, compareCursors, factoryEventsRequest, normalizeDf3State, validCursor,
} from "./app/mods/factory-map/df3-model.js";

const fixtureUrl = new URL("./test-fixtures/workspace-host.mjs", import.meta.url).href;
const modRoot = new URL("./app/mods/", import.meta.url).href;
const commands = 'export * from ' + JSON.stringify(fixtureUrl) + ';export const nextCommand = () => new Promise(() => {});';
const hooks = registerHooks({
  resolve(id, context, next) {
    if (context.parentURL?.startsWith(modRoot) && ["gpui-base", "gpui-kit", "herdr"].includes(id)) {
      const url = id === "herdr" ? "data:text/javascript;base64," + Buffer.from(commands).toString("base64") : fixtureUrl;
      return { url, shortCircuit: true };
    }
    return next(id, context);
  },
});
const [{ default: Status, isRenderableCodexProvider, smoothCodexTelemetry }, { default: FactoryMap }] = await Promise.all([
  import("./app/mods/df-status/main.js"), import("./app/mods/factory-map/main.js"),
]).finally(() => hooks.deregister());

const cursorKey = "df3.factoryEventsCursor";
const origin = "https://worker.example.test";
const json = (body) => ({ ok: true, status: 200, json: async () => body });
const output = (value) => ({ code: 0, stdout: JSON.stringify(value) });
const offline = { code: 22, stdout: "", stderr: "unavailable" };
const text = (node) => typeof node === "object" ? node.kids.map(text).join(" ") : String(node);
const pill = (status, id) => status.render().kids.find((k) => k.key === "df-" + id + "-pill");
const click = (node) => node.events.on_click({}, { notify() {} });
const telemetry = {
  roles: { schemaVersion: 1, roles: [{ id: "lead" }] },
  sessions: [{ tabId: "active", space: "Darkfactory", host: "cloud-worker", ageSec: 2,
    taskId: "T04", role: "worker", model: "old-sample", ctxPct: 0 }],
  quotas: { providers: [{ id: "antigravity", windows: [{ label: "Gemini 5h", remPct: 0 }, { label: "Gemini 7d", remPct: 72.7 }] }] },
};
function state() {
  return {
    At: 12345, Writable: true, Projects: { darkfactory: { ID: "darkfactory", Name: "Darkfactory" } },
    Requests: [{ ID: "R4", Project: "darkfactory", Status: "active", Title: "Refresh pipeline" }],
    Tasks: {
      T01: { ID: "T01", Status: "done" },
      T02: { ID: "T02", Status: "queued" },
      T03: { ID: "T03", Status: "waiting_owner" },
      T04: { ID: "T04", Status: "running", Project: "darkfactory", Request: "R4", Title: "Collect receipts" },
      T05: { ID: "T05", Status: "reviewing", Project: "optimization" },
      T06: { ID: "T06", Status: "waiting_deps" },
    },
    Runs: [
      { ID: "ended", Task: "T04", Model: "stale", Status: "running", End: 12121, Tab: "current" },
      { ID: "current", Task: "T04", Role: "worker", Model: "openai/test-model", Machine: "cloud-worker", Status: "running" },
    ],
    Questions: [{ ID: "Q1", Task: "T03", Status: "open" }, { ID: "Q2", Status: "answered" }],
    Queue: ["T02"],
  };
}
function newStatus() {
  const status = new Status();
  status.init();
  return status;
}

function restartStatus() {
  const persisted = JSON.stringify(Object.fromEntries(host.shared));
  host.shared.clear();
  for (const [key, value] of Object.entries(JSON.parse(persisted))) host.shared.set(key, value);
  return newStatus();
}

test.beforeEach(() => {
  host.actions = [];
  host.notifications = [];
  host.execCalls = [];
  host.execImpl = () => offline;
  host.shared.clear();
  host.spaces = [{ id: "s1", name: "Darkfactory", machine: "cloud-worker", active: true,
    tabs: [{ id: "active", name: "current", active: true }] }];
});

test("status uses live HTTPS for state and events, independently retaining cloud-hub telemetry and roles", async (t) => {
  const status = newStatus();
  const requests = [];
  host.shared.set("df3.webUrl", origin + "/");
  host.shared.set("df3.ownerKey", "fixture");
  host.execImpl = () => output(telemetry);
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push({ url, options });
    return json(url.includes("/api/state") ? state() : { next_cursor: "17:2", recent_events: [{ kind: "task_done" }] });
  });
  await status.refresh();
  assert.deepEqual(requests.map((r) => r.url).sort(), [
    origin + "/api/factory-events?after=0:0&limit=50", origin + "/api/state?mode=live",
  ]);
  for (const { options } of requests) {
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    assert.ok(options.signal instanceof AbortSignal);
    assert.deepEqual(options.headers.Authorization.split(" "), ["Bearer", host.shared.get("df3.ownerKey")]);
  }
  assert.deepEqual(host.execCalls, [
    ["__DF_HUB_HOME__/.local/bin/df-herdr-telemetry", [], { on: "cloud-hub", timeout: 15000 }],
  ]);
  assert.deepEqual(host.shared.get("df.telemetry"), telemetry);
  assert.deepEqual(host.shared.get("df.roles"), telemetry.roles);
  assert.equal(host.shared.has("df.snapshot"), false);
  assert.equal(host.shared.get(cursorKey), "17:2");
  assert.deepEqual(host.notifications, []);
  assert.equal(text(pill(status, "host")), "cloud-worker");
  assert.equal(text(pill(status, "ctx")), "test-model · ctx 0%");
  assert.equal(text(pill(status, "active-task")), "T04 · Collect receipts");
  assert.equal(text(pill(status, "board")), "2 running · 1 queued");
  assert.equal(text(pill(status, "needs-you")), "Needs you · 1");
  assert.equal(text(pill(status, "quota")), "Gemini 5h 0% · Gemini 7d 73%");
  assert.doesNotMatch(text(status.render()), /€|old-sample|stale/);
});

const codexProvider = () => ({
  id: "codex", label: "Codex Pro", status: "ok",
  windows: [{ label: "5h", remPct: 73, points: [{ usedPct: 27 }] }, { label: "Weekly", remPct: 0 }],
});
const withCodex = (codex) => ({ ...telemetry, quotas: { providers: [...telemetry.quotas.providers, codex] } });

test("only usable Codex windows are cacheable, including zero and full remaining quota", () => {
  const valid = codexProvider();
  assert.equal(isRenderableCodexProvider(valid), true);
  assert.equal(isRenderableCodexProvider({ ...valid, windows: [{ label: "5h", remPct: 100 }] }), true);
  for (const provider of [null, {}, { ...valid, id: "other" }, { ...valid, status: "error" }]) {
    assert.equal(isRenderableCodexProvider(provider), false);
  }
  for (const windows of [null, {}, [], [null], [{}], [{ label: "  ", remPct: 5 }], [{ label: 1, remPct: 5 }],
    ...[NaN, Infinity, -1, 100.1, "10", null].map((remPct) => [...valid.windows, { label: "5h", remPct }])]) {
    assert.equal(isRenderableCodexProvider({ ...valid, windows }), false);
  }
});

test("cold malformed Codex is safe in both map views, without creating a stale sample", async () => {
  const status = newStatus();
  const map = new FactoryMap();
  map.init();
  assert.equal(smoothCodexTelemetry(status, telemetry), telemetry);
  for (const providers of [null, {}, [null]]) {
    host.execImpl = () => output({ quotas: { providers } });
    await status.refreshTelemetry();
    assert.equal(text(pill(status, "quota")), "Quota unavailable");
    assert.doesNotMatch(text(map.render()), /Codex Pro/);
  }
  for (const [upstream, expected] of [["ok", "invalid_windows"], ["error", "error"], ["http_403", "http_403"]]) {
    const hub = withCodex({ id: "codex", status: upstream, windows: [null] });
    host.execImpl = () => output(hub);
    await status.refreshTelemetry();
    const provider = host.shared.get("df.telemetry").quotas.providers.at(-1);
    assert.equal(provider.status, expected);
    assert.deepEqual(provider.windows, []);
    assert.equal(status.lastGoodCodex, null);
    assert.equal(status.codexFailStreak, 0);
    assert.equal(host.shared.get("df.codexFallback"), null);
    map.usageView = "overview";
    assert.match(text(map.render()), new RegExp(`Codex Pro ${expected}`));
    map.usageView = "trends";
    map.trendProvider = "codex";
    assert.match(text(map.render()), /No quota windows available/);
  }
  host.execImpl = () => offline;
  await status.refreshTelemetry();
  assert.equal(host.shared.get("df.codexFallback"), null);
  host.execImpl = () => output(withCodex(codexProvider()));
  await status.refreshTelemetry();
  assert.deepEqual(status.lastGoodCodex, codexProvider());
});

test("Codex holds a private snapshot for two failures, then reports the current failure until recovery", () => {
  for (const [bad, reason] of [
    [telemetry, "missing"], [{}, "missing"], [withCodex({ id: "codex", status: "error" }), "error"],
    [withCodex({ id: "codex", status: "http_503", windows: [null] }), "http_503"],
    [withCodex({ ...codexProvider(), windows: [] }), "invalid_windows"],
    [withCodex({ ...codexProvider(), windows: [null] }), "invalid_windows"],
  ]) {
    const status = newStatus();
    const good = withCodex(codexProvider());
    const original = structuredClone(bad);
    assert.equal(smoothCodexTelemetry(status, good), good);
    good.quotas.providers.at(-1).windows[0].points[0].usedPct = 100;
    for (const tick of [1, 2, 3, 4]) {
      const result = smoothCodexTelemetry(status, bad);
      assert.equal(status.codexFailStreak, tick);
      assert.equal(status.codexFallback, null);
      assert.equal(result.roles, bad.roles);
      if (bad.quotas) assert.equal(result.quotas.providers[0], bad.quotas.providers[0]);
      const display = result.quotas.providers.at(-1);
      if (tick <= 2) {
        assert.deepEqual(display, { ...codexProvider(), stale: true, staleTicks: tick, lastError: reason });
        display.windows[0].points[0].usedPct = 99;
      } else {
        assert.deepEqual(display, { id: "codex", label: "Codex Pro", status: reason, windows: [], stale: false, staleTicks: tick });
      }
      assert.deepEqual(status.lastGoodCodex, codexProvider());
      assert.deepEqual(bad, original);
    }
    const recovery = withCodex(codexProvider());
    assert.equal(smoothCodexTelemetry(status, recovery), recovery);
    assert.equal(status.codexFailStreak, 0);
  }
});

test("Codex-only timeout channel counts RPC, exit and parse failures without reviving hub data or adding exec calls", async () => {
  const status = newStatus();
  const good = withCodex(codexProvider());
  host.execImpl = () => output(good);
  await status.refreshTelemetry();
  const failures = [() => { throw Error("timeout"); }, () => offline, () => ({ code: 0, stdout: "{" })];
  for (const [index, fail] of failures.entries()) {
    host.execImpl = fail;
    await status.refreshTelemetry();
    assert.equal(status.hub, null);
    assert.equal(host.shared.get("df.telemetry"), null);
    assert.equal(host.shared.get("df.roles"), null);
    assert.deepEqual(host.shared.get("df.codexFallback"), index < 2
      ? { ...codexProvider(), stale: true, staleTicks: index + 1, lastError: "timeout" }
      : { id: "codex", label: "Codex Pro", status: "error", stale: false, staleTicks: 3, windows: [] });
  }
  host.execImpl = () => output(good);
  await status.refreshTelemetry();
  assert.equal(status.codexFailStreak, 0);
  assert.equal(host.shared.get("df.codexFallback"), null);
  assert.deepEqual(host.shared.get("df.telemetry"), good);
  assert.deepEqual(host.shared.get("df.roles"), telemetry.roles);
  assert.equal(host.execCalls.length, 5);

  // Failure types share a single streak across both display channels.
  host.execImpl = () => offline;
  await status.refreshTelemetry();
  host.execImpl = () => output(telemetry);
  await status.refreshTelemetry();
  assert.equal(host.shared.get("df.codexFallback"), null);
  assert.equal(status.hub.quotas.providers.at(-1).staleTicks, 2);
  host.execImpl = () => output(withCodex({ ...codexProvider(), windows: [null] }));
  await status.refreshTelemetry();
  assert.equal(status.hub.quotas.providers.at(-1).status, "invalid_windows");
});

test("each status action opens the corresponding view in the docked map", () => {
  const status = newStatus();
  const map = new FactoryMap();
  map.init();
  status.state = map.df3.state = normalizeDf3State(state());
  for (const [id, tab, sub] of [
    ["ctx", "sessions"], ["board", "df3", "queue"], ["needs-you", "df3", "book"],
    ["active-task", "df3", "schema"], ["quota", "fleet"],
  ]) {
    click(pill(status, id));
    assert.deepEqual(host.actions.splice(0), [
      ["layout.select", { stack: "panel-body", child: "factory-map" }],
      ["layout.show", { id: "panel" }],
    ]);
    map.render();
    assert.equal(map.tab, tab);
    if (sub) assert.equal(map.df3.subtab, sub);
    if (id === "active-task") assert.equal(map.df3.selectedReqId, "R4");
    assert.equal(host.shared.get("df.mapTab"), null);
  }
  assert.deepEqual(host.execCalls, []);
  assert.deepEqual(host.notifications, []);
});

test("unset, unsafe and unreachable web origins use authenticated loopback on cloud-worker", async (t) => {
  const seen = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    seen.push(url);
    throw new Error("no route");
  });
  const userInfo = new URL(origin);
  userInfo.username = "fixture";
  for (const url of ["", "__DF_DF3_WEB_URL__", "http://worker.example.test", origin + "?q=1", origin + "#frag", userInfo.href, origin]) {
    host.shared.set("df3.webUrl", url);
    host.shared.set("df3.ownerKey", "local-only-fixture");
    host.execCalls = [];
    host.execImpl = (cmd, args) => {
      if (cmd !== "sh") return offline;
      return output(args[1] === LOCAL_API_SH ? state() : { next_cursor: "8:1", events: [] });
    };
    const status = newStatus();
    await status.refresh();
    assert.equal(status.state.source, "api_local");
    assert.equal(host.shared.get(cursorKey), "8:1");
    const reads = host.execCalls.filter(([cmd]) => cmd === "sh");
    assert.equal(reads.length, 2);
    for (const [, args, opts] of reads) {
      assert.equal(opts.on, "cloud-worker");
      assert.equal(args[0], "-c");
      assert.match(args[1], /df-live\/book\.db/);
      assert.match(args[1], /df3-live\/book\.db/);
      assert.match(args[1], /STATE_DIR\/serve\.env/);
      assert.match(args[1], /DF_OWNER_KEY/);
      assert.match(args[1], /DF3_OWNER_KEY/);
      assert.match(args[1], /127\.0\.0\.1:7313\/api\/(?:state|factory-events)/);
      assert.doesNotMatch(JSON.stringify(args), /local-only-fixture/);
      execFileSync("/bin/sh", ["-n", ...args]);
    }
    assert.match(text(pill(status, "board")), /2 running/);
    assert.equal(host.shared.get("df.telemetry"), null);
    assert.equal(host.shared.get("df.roles"), null);
  }
  assert.equal(seen.length, 2);
  assert.ok(seen.every((url) => url.startsWith(origin + "/api/")));
});

test("Book fallback handles lowercase records, offline reads clear live counts and keep hub quotas", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => null);
  const status = newStatus();
  const hub = { agyQuota: { windows: [{ label: "Gemini 5h", remPct: 23 }] } };
  const book = {
    at_ms: 12, projects: [], queue: null,
    tasks: [{ id: "T09", status: "checking" }, { id: "T11", status: "queued" }, { id: "T12", status: "rework" }],
    open_questions: [{ id: "Q1" }, { id: "Q2" }],
  };
  host.execImpl = (cmd, args) => cmd !== "sh" ? output(hub) : args[1] === LOCAL_STATUS_SH ? output(book) : offline;
  await status.refresh();
  assert.equal(status.state.source, "book_status");
  assert.equal(text(pill(status, "board")), "1 running · 2 queued");
  assert.equal(text(pill(status, "needs-you")), "Needs you · 2");
  for (const payload of [null, {}, [], { Demo: true, Tasks: {} }, { demo: true, tasks: [] }, { Tasks: "offline" }, { tasks: false }, "not-json"]) {
    host.execImpl = (cmd) => cmd === "sh" ? output(payload) : output(hub);
    await status.refresh();
    assert.equal(status.state, null);
    assert.equal(text(pill(status, "board")), "dfc offline");
    assert.equal(pill(status, "needs-you"), undefined);
    assert.equal(text(pill(status, "quota")), "Gemini 5h 23%");
  }
  host.execImpl = (cmd) => cmd === "sh" ? output({ Tasks: null, Questions: null }) : offline;
  await status.refresh();
  assert.equal(text(pill(status, "board")), "0 running · 0 queued");
  assert.equal(pill(status, "needs-you"), undefined);
  assert.equal(text(pill(status, "quota")), "Quota unavailable");
  assert.equal(fetch.mock.callCount(), 0, "an unexpanded placeholder is never a fetch target");
});

test("an explicit empty scheduler queue is distinct from a missing queue", () => {
  const status = newStatus();
  const raw = state();
  raw.Queue = [];
  status.state = normalizeDf3State(raw);
  assert.equal(text(pill(status, "board")), "2 running · 0 queued");
  delete raw.Queue;
  status.state = normalizeDf3State(raw);
  assert.equal(text(pill(status, "board")), "2 running · 1 queued");
});

test("active-task context cannot cross projects, machines, attempts or parallel review roles", () => {
  const status = newStatus();
  const raw = state();
  raw.Tasks.T07 = { ID: "T07", Project: "darkfactory", Status: "reviewing", Title: "Review" };
  raw.Runs.push({ ID: "spec", Task: "T07", Role: "spec_critic", Model: "spec-model", Status: "running" });
  status.state = normalizeDf3State(raw);
  status.hub = { sessions: [
    { ...telemetry.sessions[0], host: "another" }, { ...telemetry.sessions[0], ageSec: 3601 },
    { ...telemetry.sessions[0], taskId: "T07", role: "critic", ctxPct: 72 },
  ] };
  assert.equal(text(pill(status, "ctx")), "test-model · ctx —");
  host.spaces[0].tabs[0].name = "spec";
  assert.equal(text(pill(status, "ctx")), "spec-model · ctx —");
  assert.match(text(pill(status, "active-task")), /T07/);
  host.spaces[0].tabs[0].name = "unbound";
  status.hub = null;
  assert.equal(pill(status, "active-task"), undefined);
  host.spaces[0].repoId = "optimization";
  assert.match(text(pill(status, "active-task")), /T05/);
  host.spaces[0].repoId = "foreign";
  assert.equal(pill(status, "active-task"), undefined);
  host.spaces = [];
  assert.equal(text(pill(status, "host")), "Host unavailable");
  assert.equal(pill(status, "active-task"), undefined);
});

test("the status handoff and task click follow the same live project Space even after a rename", () => {
  const status = newStatus();
  const map = new FactoryMap();
  map.init();
  const raw = state();
  raw.Projects = [{ ID: "agent-catalog", Name: "Agent Catalog", Space: "catalog" }];
  raw.Requests[0].Project = raw.Tasks.T04.Project = "agent-catalog";
  status.state = map.df3.state = normalizeDf3State(raw);
  host.spaces[0].id = "cloud-worker/catalog";
  host.spaces[0].name = "Renamed";
  host.spaces.push({ id: "unrelated", name: "Agent Catalog", tabs: [] });
  click(pill(status, "active-task"));
  map.render();
  assert.equal(map.df3.selectedReqId, "R4");
  assert.equal(map.df3.focusTaskTerminal(map.df3.state.tasks.find((task) => task.id === "T04")), true);
  assert.deepEqual(host.actions.slice(-2), [
    ["space.select", { id: "cloud-worker/catalog" }], ["tab.select", { id: "active" }],
  ]);
});

test("bootstrap is silent, composite cursors suppress duplicates in a page and after restart", async () => {
  const status = newStatus();
  let page = { next_cursor: "9:8", events: [{ cursor: "9:8", kind: "task_done", task: "old" }] };
  const calls = [];
  host.execImpl = (_cmd, args) => {
    calls.push(args[1]);
    return output(page);
  };
  await status.refreshEvents();
  assert.equal(host.shared.get(cursorKey), "9:8");
  assert.deepEqual(host.notifications, []);
  page = {
    next_cursor: "10:0",
    recent_events: [{ cursor: "9:9", kind: "task_done", task: "display only" }],
    events: [
      { cursor: "10:0", kind: "task_failed", project: "factory", task: "T03", message: "Checks failed" },
      { seq: 9, idx: 10, kind: "task_waiting_owner", task_id: "T02" },
      { cursor: "9:8", kind: "task_done", task: "old" },
      { seq: 9, idx: 9, kind: "task_done", task: "T01" },
      { seq: 9, idx: 9, kind: "task_done", task: "duplicate" },
      { cursor: "11:0", kind: "red_stop", task: "beyond page" },
    ],
  };
  await status.refreshEvents();
  assert.deepEqual(host.notifications.map(({ body, level }) => [body, level]), [
    ["T01", "info"], ["T02", "warning"], ["factory · T03 · Checks failed", "warning"],
  ]);
  assert.equal(host.shared.get(cursorKey), "10:0");
  const restarted = restartStatus();
  assert.deepEqual(Object.fromEntries(host.shared), { [cursorKey]: "10:0" });
  await restarted.refreshEvents();
  assert.equal(host.notifications.length, 3);
  page = { next_cursor: "11:0", events: [] };
  await restarted.refreshEvents();
  assert.equal(host.shared.get(cursorKey), "11:0");
  page = { next_cursor: "11:1", events: [{ cursor: "11:1", kind: "red_stop", message: "Owner required" }] };
  await restarted.refreshEvents();
  assert.equal(host.notifications.length, 4);
  assert.equal(host.notifications.at(-1).level, "warning");
  assert.deepEqual(calls, ["0:0", "9:8", "10:0", "10:0", "11:0"].map((after) => factoryEventsRequest(after).script));
});

for (const feed of ["events", "recent_events"]) {
  test(`empty Book 0:0 twice then the first ${feed} batch notifies once across restarts`, async () => {
    let page = { next_cursor: "0:0", events: [], recent_events: [] };
    host.execImpl = () => output(page);
    const status = newStatus();
    await status.refreshEvents();
    await status.refreshEvents();
    assert.equal(host.shared.get(cursorKey), "0:0");
    assert.deepEqual(host.notifications, []);

    const first = { cursor: "1:0", kind: "task_done", task: "T01" };
    page = { next_cursor: "1:0", events: [], [feed]: [first] };
    await restartStatus().refreshEvents();
    assert.deepEqual(host.notifications.map(({ title, body }) => [title, body]), [["Task completed", "T01"]]);
    assert.equal(host.shared.get(cursorKey), "1:0");
    await restartStatus().refreshEvents();
    assert.equal(host.notifications.length, 1);
    assert.deepEqual(host.execCalls.map(([, args]) => args[1]),
      ["0:0", "0:0", "0:0", "1:0"].map((cursor) => factoryEventsRequest(cursor).script));
  });
}

test("failed reads leave the Book uninitialized, then loopback resumes from the first successful cursor", async (t) => {
  host.shared.set("df3.webUrl", origin);
  const status = newStatus();
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    requests.push(url);
    return { ok: false, status: 404 };
  });
  await status.refreshEvents();
  assert.equal(host.shared.has(cursorKey), false);
  host.execImpl = () => output({ next_cursor: "8:1", recent_events: [
    { cursor: "8:1", kind: "task_done", task: "old" },
  ] });
  await status.refreshEvents();
  assert.equal(host.shared.get(cursorKey), "8:1");
  assert.deepEqual(host.notifications, []);
  host.execImpl = () => output({ next_cursor: "8:2", events: [
    { cursor: "8:2", kind: "task_done", task: "new" },
  ] });
  await status.refreshEvents();
  assert.equal(host.shared.get(cursorKey), "8:2");
  assert.deepEqual(host.notifications.map((n) => n.body), ["new"]);
  const reads = ["0:0", "0:0", "8:1"].map(factoryEventsRequest);
  assert.deepEqual(requests, reads.map((r) => origin + r.path));
  assert.deepEqual(host.execCalls.map(([, args]) => args[1]), reads.map((r) => r.script));
});

test("a late second bootstrap cannot silently consume events for an already initialized status bar", async () => {
  const delayed = Promise.withResolvers();
  host.execImpl = () => delayed.promise;
  const second = newStatus().refreshEvents();
  const status = newStatus();
  host.execImpl = () => output({ next_cursor: "50:0", recent_events: [] });
  await status.refreshEvents();
  const fresh = { cursor: "51:0", kind: "rework_limit", task: "T09", message: "Owner needed" };
  delayed.resolve(output({ next_cursor: "51:0", recent_events: [fresh] }));
  await second;
  assert.equal(host.shared.get(cursorKey), "50:0");
  assert.deepEqual(host.notifications, []);
  host.execImpl = (_cmd, args) => output(args[1] === LOCAL_API_SH ? state() :
    { next_cursor: "51:0", events: [fresh], recent_events: [fresh] });
  const map = new FactoryMap();
  map.init();
  await Promise.all([map.refreshDf3(), status.refreshEvents()]);
  assert.equal(map.df3.error, null);
  assert.equal(map.df3.latestEvent.body, "T09 · Owner needed");
  assert.deepEqual(host.notifications.map((n) => n.title), ["Rework limit"]);
  assert.equal(host.shared.get(cursorKey), "51:0");
});

test("late and concurrent polls cannot replay an already delivered event or rewind shared.json", async () => {
  host.shared.set(cursorKey, "20:0");
  let resolveSlow;
  const slow = new Promise((resolve) => { resolveSlow = resolve; });
  host.execImpl = () => slow;
  const prior = newStatus().refreshEvents();
  const first = { seq: 20, idx: 1, kind: "spec_review_completed", message: "Reviewed" };
  const second = { seq: 21, idx: 0, kind: "fast_track_submitted", message: "Submitted" };
  host.execImpl = () => output({ next_cursor: "21:0", events: [first, second] });
  await Promise.all([newStatus().refreshEvents(), newStatus().refreshEvents()]);
  resolveSlow(output({ next_cursor: "20:1", events: [first] }));
  await prior;
  assert.equal(host.shared.get(cursorKey), "21:0");
  assert.deepEqual(host.notifications.map((n) => n.body), ["Reviewed", "Submitted"]);
});

test("malformed cursors, failed requests and empty responses never become commands or alerts", async (t) => {
  const status = newStatus();
  assert.ok(compareCursors("99:12", "100:1") < 0);
  assert.ok(compareCursors("99:12", "99:2") > 0);
  for (const cursor of ["0:1", "-1:0", "9:2;echo bad", "3", "2:1:0", "1:-1", "1:1\n", "01:3", "1:9007199254740992", [], null]) {
    assert.equal(validCursor(cursor), false);
    assert.throws(() => factoryEventsRequest(cursor), /cursor/i);
  }
  host.shared.set(cursorKey, "9:2;echo bad");
  host.execImpl = () => output({ next_cursor: "13:0", recent_events: [{ kind: "task_done" }] });
  await status.refreshEvents();
  assert.equal(host.execCalls[0][1][1], factoryEventsRequest().script);
  host.shared.set("df3.webUrl", origin);
  let response;
  t.mock.method(globalThis, "fetch", () => response);
  host.execImpl = () => offline;
  for (response of [
    { ok: false, status: 404 }, { ok: false, status: 403 }, { ok: true, json: () => JSON.parse("") },
    json(null), json({}), json({ next_cursor: "14:bad", events: [{ kind: "task_done" }] }),
    json({ next_cursor: "14:1", events: "not a page" }),
    json({ next_cursor: "14:1", events: [{ cursor: "14:0", kind: "task_done" }, { kind: "task_failed" }] }),
    json({ next_cursor: "12:9", events: [{ cursor: "12:9", kind: "task_done" }] }),
  ]) {
    await status.refreshEvents();
    assert.equal(host.shared.get(cursorKey), "13:0");
  }
  assert.deepEqual(host.notifications, []);
  response = json({ next_cursor: "14:1", events: [
    { cursor: "14:0", kind: "task_done" }, { cursor: "14:1", kind: "task_failed" },
  ] });
  await status.refreshEvents();
  assert.equal(host.shared.get(cursorKey), "14:1");
  assert.deepEqual(host.notifications.map((n) => n.title), ["Task completed", "Task failed"]);
});

test("the status mod has no dependency on the snapshot or monthly cloud spend", async () => {
  const source = await readFile(new URL("./app/mods/df-status/main.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /__DF_SNAPSHOT_URL__|monthEur|MONTH_LIMIT|€|boardStatus|activeTrees/);
  assert.match(source, /__DF_DF3_WEB_URL__/);
  assert.match(source, /df-herdr-telemetry/);
});

test("W2R-P1-13: status bar uses Book handoff without visible df3/v3 copy and shell helpers enforce single-Book + serve.env conflict rules", async (t) => {
  assert.equal(DF_BOOK_REL, ".local/state/df-live/book.db");
  assert.equal(DF_SERVE_ENV_REL, ".local/state/df-live/serve.env");
  assert.equal(DF_BIN_REL, ".local/bin/dfc");
  assert.equal(DF3_BOOK_REL, DF_BOOK_REL);
  assert.equal(DF3_SERVE_ENV_REL, DF_SERVE_ENV_REL);
  assert.equal(DF3_BIN_REL, DF_BIN_REL);

  // Active task without request routes via "book" and opens the Book tab cleanly.
  const status = newStatus();
  const map = new FactoryMap();
  map.init();
  const raw = state();
  raw.Tasks.T04.Request = "";
  status.state = map.df3.state = normalizeDf3State(raw);
  assert.doesNotMatch(text(status.render()), /\bdf3\b|\bv3\b/i);
  click(pill(status, "active-task"));
  assert.equal(host.shared.get("df.mapTab"), "book");
  map.render();
  assert.equal(map.tab, "df3");
  assert.equal(host.shared.get("df.mapTab"), null);

  // Execute real POSIX /bin/sh helpers against isolated HOME fixtures.
  const runSh = (script, homeDir, pathDir) => spawnSync("/bin/sh", ["-c", script], {
    env: { HOME: homeDir, PATH: pathDir ? `${pathDir}:${process.env.PATH}` : process.env.PATH },
    encoding: "utf8",
  });

  const makeHome = async () => {
    const dir = await mkdtemp(join(tmpdir(), "df-status-book-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
  };

  // 1. Neither book.db exists -> LOCAL_API_SH, factoryEventsRequest, and LOCAL_STATUS_SH fail closed.
  const emptyHome = await makeHome();
  await mkdir(join(emptyHome, ".local/state/df-live"), { recursive: true });
  await writeFile(join(emptyHome, ".local/state/df-live/serve.env"), "DF_OWNER_KEY=secret-unused-111111111111111111111111111\n", { mode: 0o600 });
  for (const script of [LOCAL_API_SH, factoryEventsRequest("0:0").script, LOCAL_STATUS_SH]) {
    const res = runSh(script, emptyHome);
    assert.notEqual(res.status, 0);
    assert.equal(res.stdout, "");
    assert.doesNotMatch(res.stdout + res.stderr, /secret-unused/);
  }

  // 2. Both df-live/book.db and df3-live/book.db exist -> fail closed.
  const bothHome = await makeHome();
  for (const sub of ["df-live", "df3-live"]) {
    await mkdir(join(bothHome, ".local/state", sub), { recursive: true, mode: 0o700 });
    await writeFile(join(bothHome, ".local/state", sub, "book.db"), "stub", { mode: 0o600 });
    await writeFile(join(bothHome, ".local/state", sub, "serve.env"), "DF_OWNER_KEY=secret-both-22222222222222222222222222222\n", { mode: 0o600 });
  }
  for (const script of [LOCAL_API_SH, factoryEventsRequest("0:0").script, LOCAL_STATUS_SH]) {
    const res = runSh(script, bothHome);
    assert.notEqual(res.status, 0);
    assert.equal(res.stdout, "");
    assert.doesNotMatch(res.stdout + res.stderr, /secret-both/);
  }

  // 3. Conflicting DF_OWNER_KEY vs DF3_OWNER_KEY in active state dir -> fail closed without leaking secrets.
  const conflictHome = await makeHome();
  const fakeBin = join(conflictHome, "fake-bin");
  await mkdir(fakeBin, { recursive: true });
  await writeFile(join(fakeBin, "curl"), "#!/bin/sh\necho CURL_SHOULD_NOT_RUN >&2\nexit 99\n");
  await chmod(join(fakeBin, "curl"), 0o755);
  await mkdir(join(conflictHome, ".local/state/df-live"), { recursive: true, mode: 0o700 });
  await writeFile(join(conflictHome, ".local/state/df-live/book.db"), "stub", { mode: 0o600 });
  const secA = "secret-alpha-conflict-aaaaaaaaaaaaaaaaaaaa";
  const secB = "secret-beta-conflict-bbbbbbbbbbbbbbbbbbbb";
  await writeFile(
    join(conflictHome, ".local/state/df-live/serve.env"),
    `DF_OWNER_KEY=${secA}\nDF3_OWNER_KEY=${secB}\n`,
    { mode: 0o600 },
  );
  for (const script of [LOCAL_API_SH, factoryEventsRequest("0:0").script]) {
    const res = runSh(script, conflictHome, fakeBin);
    assert.notEqual(res.status, 0);
    assert.equal(res.stdout, "");
    assert.doesNotMatch(res.stdout + res.stderr, new RegExp(`${secA}|${secB}|CURL_SHOULD_NOT_RUN`));
  }
});
