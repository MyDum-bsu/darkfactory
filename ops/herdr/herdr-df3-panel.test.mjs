// Comprehensive tests for the native Herdr df3 panel mod (`ops/herdr/app/mods/factory-map/`).
// Proves live /api/state & df3 status parsing, DAG rendering, 9-project grouping,
// terminal focusing, Web ↗ launch, 1-click NeedsYou decisions, + Новая задача submission,
// and ZERO v2 cloud-brain / SNAPSHOT_URL / vercel-board dependencies.

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { host } from "./test-fixtures/workspace-host.mjs";
import {
  DF3_WEB_URL,
  PROJECTS,
  buildAnswerPayload,
  buildRequestCommandArgs,
  buildTaskPipeline,
  dagLayers,
  findHerdrTargetForTask,
  groupByProject,
  normalizeDf3State,
  pickActiveRequest,
} from "./app/mods/factory-map/workspace.js";

const fixtureUrl = new URL("./test-fixtures/workspace-host.mjs", import.meta.url).href;
const modRoot = new URL("./app/mods/", import.meta.url).href;

const nativeStubSource = `
export * from ${JSON.stringify(fixtureUrl)};
import { div as stubDiv } from ${JSON.stringify(fixtureUrl)};
export class TextareaState {
  constructor(opts = {}) { this.opts = opts; this.text = ""; }
  static new(opts = {}) { return new TextareaState(opts); }
  value() { return this.text; }
  set_value(v) { this.text = String(v ?? ""); }
}
export const Textarea = { new(state) { return stubDiv().id("textarea").child(state.value()); } };
`;
const nativeStubUrl = `data:text/javascript;base64,${Buffer.from(nativeStubSource, "utf8").toString("base64")}`;

const hooks = registerHooks({
  resolve(id, context, next) {
    if (["herdr", "gpui-base", "gpui-kit"].includes(id) && context.parentURL?.startsWith(modRoot)) {
      return { url: nativeStubUrl, shortCircuit: true };
    }
    return next(id, context);
  },
});
const { default: FactoryMap, fetchLiveDf3State } = await import("./app/mods/factory-map/main.js").finally(() =>
  hooks.deregister(),
);

const SHA_A = "3f2313cb0c648c06fe73818f2df9df74c7947369";
const SHA_B = "16c7fb50eb09703608db5b3de767030a2bcee5c6";

const LIVE_STATUS_JSON = {
  seq: 42,
  at_ms: 1797280656981,
  head: "094c746b2c6d456fd72133898437ff246dcab9128cc4bc5675017dd94be73c09",
  slots: 6,
  free_mib: 26730,
  quota: { "agy/gemini-4-neon": 81, "codex/gpt-6.3-astra": 17 },
  probes: {
    agy: { at_ms: 1797280594816, state: "observed" },
    codex: { at_ms: 1797280593699, state: "observed" },
    devin: { at_ms: 1797280592906, state: "QUOTA_UNAVAILABLE" },
  },
  projects: Object.values(PROJECTS).map((p) => ({
    id: p.id,
    rank: p.rank,
    slots: 2,
    publish: false,
  })),
  requests: [
    { id: "R1", project: "darkfactory", profile: "quick", status: "active", title: "Stopped older task" },
    { id: "R3", project: "darkfactory", profile: "quick", status: "done", title: "Harden provision-cli-homes" },
  ],
  tasks: [
    { id: "T01", project: "darkfactory", request: "R1", profile: "quick", title: "Stopped task", role: "worker", status: "stopped", sha: SHA_B, release: "unverified", priority: 3, rework: 1, deps: null },
    { id: "T03", project: "darkfactory", request: "R3", profile: "quick", title: "Harden provision-cli-homes", role: "worker", status: "done", sha: SHA_A, release: "unverified", priority: 3, rework: 0, deps: null },
  ],
  runs: [
    { id: "df3-worker-t03", task: "T03", role: "worker", provider: "agy", family: "google", status: "ok", verdict: "DONE", sha: SHA_A, detail: "Committed fix" },
    { id: "df3-l1-t03", task: "T03", role: "check", provider: "local", family: "", status: "ok", verdict: "DONE", sha: SHA_A, detail: "" },
    { id: "df3-l2-t03", task: "T03", role: "critic", provider: "codex", family: "openai", status: "ok", verdict: "APPROVE", sha: SHA_A, detail: "" },
  ],
  proofs: [
    { id: "P1", task: "T03", sha: SHA_A, accepted: true, published: false, checks: 1, l2: "df3-l2-t03" },
  ],
  open_questions: [
    { id: "Q1", task: "T01", project: "darkfactory", kind: "decision", text: "Остановить задачу T01?", sha: SHA_B, auto_ms: 0 },
  ],
  queue: null,
};

const LIVE_API_STATE_JSON = {
  At: 1797280700000,
  Writable: true,
  Demo: false,
  Slots: 6,
  Free: 28100,
  Quota: { "agy/gemini-4-neon": 81, "codex/gpt-6.3-astra": 17 },
  Probes: { agy: "observed", codex: "observed", devin: "QUOTA_UNAVAILABLE" },
  Projects: {
    darkfactory: { ID: "darkfactory", Name: "Darkfactory", Rank: 1, Slots: 2, DefaultProfile: "feature" },
    optimization: { ID: "optimization", Name: "Optimization", Rank: 2, Slots: 2, DefaultProfile: "feature" },
  },
  Requests: {
    R1: { ID: "R1", Project: "darkfactory", Profile: "feature", Status: "active", Title: "DAG pipeline", Outcome: "All green", Created: 100 },
  },
  Tasks: {
    T01: { ID: "T01", Request: "R1", Project: "darkfactory", Profile: "feature", Title: "Foundation", Role: "worker", Status: "done", SHA: SHA_A, Priority: 2, Rework: 0, Deps: null },
    T02: { ID: "T02", Request: "R1", Project: "darkfactory", Profile: "feature", Title: "Branch A", Role: "worker", Status: "running", SHA: SHA_A, Priority: 2, Rework: 0, Deps: ["T01"] },
    T03: { ID: "T03", Request: "R1", Project: "darkfactory", Profile: "feature", Title: "Branch B", Role: "worker", Status: "checking", SHA: SHA_A, Priority: 3, Rework: 0, Deps: ["T01"] },
    T04: { ID: "T04", Request: "R1", Project: "darkfactory", Profile: "feature", Title: "Fan-in release", Role: "release", Status: "waiting_deps", SHA: SHA_A, Priority: 1, Rework: 0, Deps: ["T02", "T03"] },
  },
  Runs: {
    "df3-run-t02": { ID: "df3-run-t02", Task: "T02", Role: "worker", Provider: "agy", Model: "gemini-4-neon", Family: "google", Machine: "cloud-worker", Tab: "df3-run-t02", Status: "running", Start: 1797280690000, End: 0, SHA: SHA_A },
  },
  Proofs: {
    P1: { ID: "P1", Task: "T01", SHA: SHA_A, Worker: "w1", L1: "c1", L2: "l2", Files: 2, At: 1797280680000 },
  },
  Questions: {
    Q1: {
      ID: "Q1",
      Task: "T02",
      Project: "darkfactory",
      Kind: "release_confirm",
      Text: "Подтвердить выпуск?",
      SHA: SHA_A,
      Status: "open",
      Options: [
        { Text: "Подтвердить push и deploy", Recommended: true },
        { Text: "Остановить выпуск", Recommended: false },
      ],
    },
  },
  Hosts: {
    "cloud-worker": { Machine: "cloud-worker", Role: "worker", Online: true, CPU: 14.2, Free: 28100, Total: 32088, Disk: 52.4, Load: 0.72, Runs: {} },
    "cloud-hub": { Machine: "cloud-hub", Role: "hub", Online: true, CPU: 3.1, Free: 2400, Total: 4096, Disk: 34.0, Load: 0.15, Runs: {} },
  },
  Queue: [],
};

const nodes = (el) => (el && typeof el === "object" ? [el, ...(el.kids ?? []).flatMap(nodes)] : []);
const byId = (el, id) => nodes(el).find((n) => n.key === id);
const textOf = (el) => (el && typeof el === "object" ? (el.kids ?? []).map(textOf).join(" ") : String(el ?? ""));
const click = (node, cx = { notify() {}, spawn(fn) { return Promise.resolve(fn({ notify() {} })); } }) =>
  node.events.on_click({}, cx);

function resetHost() {
  host.shared.clear();
  host.actions.length = 0;
  host.execCalls.length = 0;
  host.execImpl = null;
  host.notifications = [];
  host.props = {};
  host.panes = [];
  host.terminals = [];
  host.spaces = [
    { id: "cto", name: "CTO", active: true, tabs: [{ id: "tab-0", name: "Shell", active: true }] },
    {
      id: "sp2238cfdea2b002629c14f78161fcf1dd",
      name: "Darkfactory",
      machine: "cloud-worker",
      tabs: [
        { id: "t-shell", name: "Editor", active: true },
        { id: "t-worker", name: "df3-run-t02" },
      ],
    },
  ];
}

test("zero dead v2 cloud-brain / SNAPSHOT_URL / vercel-board dependencies remain in factory-map", async () => {
  for (const file of ["./app/mods/factory-map/main.js", "./app/mods/factory-map/workspace.js"]) {
    const src = await readFile(new URL(file, import.meta.url), "utf8");
    for (const forbidden of [
      "SNAPSHOT_URL",
      "__DF_SNAPSHOT_URL__",
      "__DF_CONTROL_ROOM_URL__",
      "cloud-brain\" }",
      "vercel-board",
      "#34086",
      "boardExplorer",
      "df-wake-worker",
      "df-sleep-worker",
      "attempt-artifacts",
      "answer-batch",
    ]) {
      assert.equal(src.includes(forbidden), false, `${file} must not contain dead v2 reference ${forbidden}`);
    }
  }
});

test("normalizes both df3 status --json and /api/state?mode=live identically and picks R3 over stale R1", () => {
  const fromStatus = normalizeDf3State(LIVE_STATUS_JSON, "book_status");
  assert.equal(fromStatus.projects.length, 9);
  assert.equal(pickActiveRequest(fromStatus)?.id, "R3");
  const pipe = buildTaskPipeline(fromStatus.tasks.find((t) => t.id === "T03"), fromStatus);
  assert.deepEqual(pipe.map((s) => s.status), ["done", "done", "done", "done"]);
  assert.equal(fromStatus.openQuestions.length, 1);
  assert.equal(fromStatus.openQuestions[0].options.length, 2);

  const fromApi = normalizeDf3State(LIVE_API_STATE_JSON, "api_local");
  assert.equal(fromApi.projects.length, 9);
  assert.equal(fromApi.hosts.find((h) => h.id === "cloud-worker")?.totalMiB, 32088);
  assert.equal(fromApi.hosts.find((h) => h.id === "cloud-hub")?.online, true);
  assert.equal(fromApi.hosts.find((h) => h.id === "cloud-brain")?.hasSample, false);
  assert.deepEqual(
    dagLayers(fromApi.tasks).map((col) => col.map((t) => t.id)),
    [["T01"], ["T02", "T03"], ["T04"]],
  );
  assert.equal(groupByProject(fromApi).length, 9);
  assert.equal(fromApi.probes.find((p) => p.provider === "devin")?.state, "QUOTA_UNAVAILABLE");
});

test("fetchLiveDf3State tries loopback /api/state first and falls back gracefully to df3 status --json", async () => {
  resetHost();
  let call = 0;
  host.execImpl = async (cmd, args, opts) => {
    call++;
    assert.equal(opts.on, "cloud-worker");
    if (call === 1) {
      assert.match(args[1], /127\.0\.0\.1:7313\/api\/state\?mode=live/);
      return { code: 7, stdout: "", stderr: "serve down" };
    }
    assert.match(args[1], /df3.*status.*--book.*book\.db.*--json/);
    return { code: 0, stdout: JSON.stringify(LIVE_STATUS_JSON), stderr: "" };
  };
  const state = await fetchLiveDf3State();
  assert.equal(state.source, "book_status");
  assert.equal(state.proofs[0].id, "P1");
  assert.equal(host.execCalls.length, 2);
});

test("4-tab panel renders DAG, 9-project Queue, live Machines + quotas, Book Proofs + NeedsYou, and Web ↗", async () => {
  resetHost();
  const view = new FactoryMap();
  view.init();
  view.state = normalizeDf3State(LIVE_API_STATE_JSON, "api_local");

  // 1. Schema tab (expanded multi-task DAG)
  view.expanded = true;
  const schemaTree = view.render();
  assert.match(textOf(schemaTree), /T01.*T02.*T03.*T04/);
  assert.match(textOf(schemaTree), /Worker.*L1.*L2.*Proof/);
  assert.ok(byId(schemaTree, "df3-web-btn"));

  // Clicking Web ↗ opens https://cloud-worker.tailb08621.ts.net:7313/
  host.execImpl = async () => ({ code: 0, stdout: "", stderr: "" });
  const webTasks = [];
  click(byId(schemaTree, "df3-web-btn"), {
    notify() {},
    spawn(fn) { webTasks.push(Promise.resolve(fn({ notify() {} }))); },
  });
  await Promise.all(webTasks);
  assert.equal(host.execCalls.at(-1)[1].at(-1), DF3_WEB_URL);

  // Clicking active task T02 focuses its real Herdr terminal tab in Darkfactory Space
  click(byId(schemaTree, "schema-task-T02"));
  assert.deepEqual(host.actions.slice(-2), [
    ["space.select", { id: "sp2238cfdea2b002629c14f78161fcf1dd" }],
    ["tab.select", { id: "t-worker" }],
  ]);

  // Also verify direct live pane focus when terminal is mounted in a pane
  host.terminals = [{ address: "cloud-worker/t9", name: "df3-run-t02", state: "live", labels: { "darkfactory.task": "T02" } }];
  host.panes = [{ terminal: "cloud-worker/t9", pane: "p1" }];
  assert.deepEqual(
    findHerdrTargetForTask(view.state.tasks.find((t) => t.id === "T02"), view.state, host.spaces, host.terminals, host.panes),
    { kind: "pane", terminal: "cloud-worker/t9", spaceId: "sp2238cfdea2b002629c14f78161fcf1dd" },
  );

  // 2. Queue tab shows all 9 enrolled projects + composer toggle
  click(byId(schemaTree, "tab-queue"));
  assert.equal(view.tab, "queue");
  const queueTree = view.render();
  for (const pid of Object.keys(PROJECTS)) {
    assert.ok(byId(queueTree, `queue-project-${pid}`), `missing project group ${pid}`);
  }

  // 3. Machines tab renders CPU/RAM/Disk & agy/codex/devin quotas
  click(byId(queueTree, "tab-machines"));
  const machTree = view.render();
  assert.match(textOf(machTree), /cloud-worker.*CPU 14%.*RAM 28100\/32088 MiB.*Disk 52%/);
  assert.match(textOf(machTree), /agy\/gemini-4-neon.*81%/);
  assert.match(textOf(machTree), /codex\/gpt-6\.3-astra.*17%/);
  assert.match(textOf(machTree), /devin.*Нет квоты/);

  // 4. Book tab renders open NeedsYou question with 1-click Answer buttons + Proofs
  click(byId(machTree, "tab-book"));
  const bookTree = view.render();
  assert.match(textOf(bookTree), /Q1.*Подтвердить выпуск/);
  assert.match(textOf(bookTree), /P1.*T01/);
  assert.ok(byId(bookTree, "answer-Q1-0"));
  assert.ok(byId(bookTree, "answer-Q1-1"));
});

test("+ Новая задача submits safe df3 request argv and 1-click NeedsYou submits strict /api/answer payload", async () => {
  resetHost();
  assert.throws(() => buildRequestCommandArgs({ project: "../bad", profile: "feature", text: "a", outcome: "b" }));
  assert.throws(() => buildRequestCommandArgs({ project: "darkfactory", profile: "turbo", text: "a", outcome: "b" }));
  assert.throws(() => buildAnswerPayload({ question: { id: "Q1", sha: "short", options: [{ text: "ok" }] }, choice: 0 }));

  const view = new FactoryMap();
  view.init();
  view.state = normalizeDf3State(LIVE_API_STATE_JSON, "api_local");

  const execLog = [];
  host.execImpl = async (cmd, args, opts) => {
    execLog.push({ cmd, args, opts });
    if (args[1]?.includes("request --write")) return { code: 0, stdout: "", stderr: "" };
    if (args[1]?.includes("/api/answer")) return { code: 0, stdout: "", stderr: "" };
    return { code: 0, stdout: JSON.stringify(LIVE_API_STATE_JSON), stderr: "" };
  };

  view.composerProject = "hilbert-agent";
  view.composerProfile = "hardened";
  view.taskInput.set_value("Добавить проверку SHA $(whoami)");
  view.outcomeInput.set_value("go test -race проходит");
  const okReq = await view.submitNewTask();
  assert.equal(okReq, true);
  const reqCall = execLog[0];
  assert.equal(reqCall.opts.on, "cloud-worker");
  assert.deepEqual(reqCall.args.slice(3), [
    "hilbert-agent",
    "hardened",
    "Добавить проверку SHA $(whoami)",
    "go test -race проходит",
  ]);
  assert.match(view.actionMessage, /hilbert-agent.*hardened/);

  // 1-click NeedsYou decision action
  const q1 = view.state.openQuestions[0];
  const okAns = await view.answerQuestion(q1, 0, q1.options[0].text);
  assert.equal(okAns, true);
  const ansCall = execLog.find((c) => c.args[1]?.includes("/api/answer"));
  assert.ok(ansCall);
  assert.deepEqual(JSON.parse(ansCall.args[3]), {
    ID: "Q1",
    SHA: SHA_A,
    Choice: 0,
    Reason: "Подтвердить push и deploy",
  });
  assert.match(view.actionMessage, /Q1/);
});

test("HTTPS direct mode, UI click handlers for composer & 1-click answer, and expand/collapse toggle", async (t) => {
  resetHost();
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });

  let gotAuth = "";
  globalThis.fetch = async (url, opts) => {
    gotAuth = opts?.headers?.Authorization ?? "";
    assert.match(String(url), /cloud-worker\.tailb08621\.ts\.net:7313\/api\/state\?mode=live/);
    return { ok: true, json: async () => LIVE_API_STATE_JSON };
  };
  const httpsState = await fetchLiveDf3State({ ownerKey: "secret-owner-key-32-chars-minimum-value" });
  assert.equal(httpsState.source, "api_https");
  assert.equal(gotAuth, "Bearer secret-owner-key-32-chars-minimum-value");

  // UI composer click flow + expand toggle
  const view = new FactoryMap();
  view.init();
  view.state = httpsState;
  view.tab = "queue";
  click(byId(view.render(), "df3-new-task-toggle"));
  assert.equal(view.composerOpen, true);
  click(byId(view.render(), "compose-proj-bsu-cabinet-skill"));
  assert.equal(view.composerProject, "bsu-cabinet-skill");
  assert.equal(view.composerProfile, "quick");
  click(byId(view.render(), "compose-prof-research"));
  assert.equal(view.composerProfile, "research");

  // Expand from 430px sidebar to full tab on CTO space
  click(byId(view.render(), "df3-expand-btn"));
  assert.ok(host.actions.some(([a, p]) => a === "layout.hide" && p.id === "panel"));
  assert.ok(host.actions.some(([a, p]) => a === "tab.new" && p.mod === "factory-map" && p.props?.expanded === true));
});

test("strict GPUI render contract: all 4 tabs, composer, offline, light/dark, and NeedsYou use valid hex colors and svg(path)", async () => {
  const mainUrl = new URL("./app/mods/factory-map/main.js", import.meta.url);
  const wsUrl = new URL("./app/mods/factory-map/workspace.js", import.meta.url);
  const src = await readFile(mainUrl, "utf8");
  assert.doesNotMatch(src, /svg\(\)\.path\(/, "gpui-kit svg() takes path as argument, not .path()");
  assert.doesNotMatch(src, /\.(?:bg|text_color|border_color)\([^)]*["'`]transparent["'`]/, "gpui-kit rejects CSS color name transparent; use #00000000");

  const HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
  const LEN_RE = /^-?\d+(?:\.\d+)?(?:px|rem|%)$/;
  const ALLOWED_EL_METHODS = new Set([
    "id", "bg", "text_color", "border_color", "border_1", "border_b_1", "border_t_1",
    "rounded_md", "rounded_lg", "rounded_full", "rounded",
    "p_1", "p_2", "p_3", "p_4", "px_1", "px_2", "px_3", "px_4", "py_1", "py_2", "py_3", "py", "px", "p", "pt", "pb", "pl", "pr",
    "m", "mx", "my", "mt", "mb", "ml", "mr",
    "gap_1", "gap_2", "gap_3", "gap_4", "gap",
    "w", "h", "w_full", "h_full", "size", "size_full", "min_w", "min_h", "min_w_0", "min_h_0", "max_w", "max_h",
    "flex", "flex_1", "flex_col", "flex_row", "flex_wrap", "shrink_0", "items_center", "items_start", "items_end", "justify_between", "justify_center",
    "text_xs", "text_sm", "text_base", "text_lg", "text_center", "text_left", "text_right", "font_semibold", "font_bold", "font_medium", "truncate",
    "cursor_pointer", "overflow_y_scroll", "overflow_x_hidden", "overflow_hidden",
    "on_click", "child", "children", "when", "hover", "relative", "absolute",
  ]);
  const makeEl = (tag) => new Proxy({}, {
    get(_target, prop) {
      if (prop === "then" || typeof prop === "symbol") return undefined;
      if (!ALLOWED_EL_METHODS.has(String(prop))) {
        throw new Error(`unknown GPUI element method .${String(prop)}() on <${tag}>`);
      }
      return (...args) => {
        if (prop === "bg" || prop === "text_color" || prop === "border_color") {
          const c = args[0];
          if (typeof c !== "string" || !HEX_RE.test(c)) {
            throw new Error(`invalid GPUI color in .${String(prop)}(${JSON.stringify(c)})`);
          }
        }
        if (prop === "w" || prop === "h" || prop === "size") {
          const v = args[0];
          if (typeof v !== "number" && (typeof v !== "string" || (v !== "auto" && !LEN_RE.test(v)))) {
            throw new Error(`invalid GPUI length in .${String(prop)}(${JSON.stringify(v)})`);
          }
        }
        if (prop === "py" || prop === "px" || prop === "p") {
          const v = args[0];
          if (typeof v !== "number" && (typeof v !== "string" || !LEN_RE.test(v))) {
            throw new Error(`invalid GPUI DefiniteLength in .${String(prop)}(${JSON.stringify(v)})`);
          }
        }
        if (prop === "when") {
          if (args[0] && typeof args[1] === "function") return args[1](makeEl(tag));
          return makeEl(tag);
        }
        return makeEl(tag);
      };
    },
  });

  let darkMode = true;
  const strictKit = {
    View: class {},
    div: () => makeEl("div"),
    svg: (p) => {
      if (typeof p !== "string" || !p.trim()) throw new Error("svg(path) requires non-empty path string");
      return makeEl("svg");
    },
  };
  const strictBase = {
    h_flex: () => makeEl("h_flex"),
    v_flex: () => makeEl("v_flex"),
    Textarea: { new: () => makeEl("Textarea") },
    TextareaState: { new: () => ({ text: () => "", set_text: () => {} }) },
  };
  const strictHerdr = {
    checking: () => false,
    exec: async () => ({ code: 0, stdout: "{}", stderr: "" }),
    focused: () => null,
    machines: () => [],
    notify: () => {},
    panes: () => [],
    props: () => ({}),
    run: () => null,
    settings: () => ({ dark: darkMode }),
    shared: () => null,
    spaces: () => [],
    terminals: () => [],
  };
  const stripped = src
    .replace(/^import\s+\{[\s\S]*?\}\s+from\s+"gpui-kit";/m, "const { View, div, svg } = __kit;")
    .replace(/^import\s+\{[\s\S]*?\}\s+from\s+"gpui-base";/m, "const { h_flex, v_flex, Textarea, TextareaState } = __base;")
    .replace(/^import\s+\{[\s\S]*?\}\s+from\s+"herdr";/m, "const { checking, exec, focused, machines, notify, panes, props, run, settings, shared, spaces, terminals } = __herdr;")
    .replace(/^import\s+(\{[\s\S]*?\})\s+from\s+"\.\/workspace\.js";/m, "const $1 = __ws;")
    .replace(/export async function fetchLiveDf3State/g, "async function fetchLiveDf3State")
    .replace(/export default class FactoryMap/, "class FactoryMap");
  const ws = await import(wsUrl.href);
  const FactoryMap = new Function("__kit", "__base", "__herdr", "__ws", `${stripped}\nreturn FactoryMap;`)(strictKit, strictBase, strictHerdr, ws);
  const view = new FactoryMap();
  view.init({}, { notify() {}, spawn() {} });

  for (const dark of [true, false]) {
    darkMode = dark;
    view.state = null;
    for (const tab of ["schema", "queue", "machines", "book"]) {
      view.tab = tab;
      view.render({ notify() {} });
    }
    view.state = ws.normalizeDf3State({
      requests: [{ id: "R5", project: "lh-interview-coach", status: "active", profile: "feature", title: "Coach v2" }],
      tasks: [{ id: "T10", request: "R5", project: "lh-interview-coach", role: "worker", status: "running", title: "Eval", priority: 1, deps: [] }],
      runs: [{ id: "df3-abc", task: "T10", role: "worker", provider: "agy", status: "running" }],
      hosts: [{ machine: "cloud-worker", role: "worker", online: true, free_mib: 28000, total_mib: 32000, cpu: 12, disk: 40 }],
      quota: { "agy/gemini-4-neon": 70, "codex/gpt-6.3-astra": 99 },
      probes: { agy: { state: "observed" }, codex: { state: "observed" } },
      open_questions: [{ id: "Q1", task: "T10", project: "lh-interview-coach", kind: "red_stop", sha: "deadbeef", text: "Test", options: [{ text: "Pause", recommended: true }] }],
      proofs: [{ id: "P1", task: "T03", sha: "3f2313cb", accepted: true, checks: 1 }],
    }, "api_local");
    view.composerOpen = true;
    for (const tab of ["schema", "queue", "machines", "book"]) {
      view.tab = tab;
      view.render({ notify() {} });
    }
  }
});
