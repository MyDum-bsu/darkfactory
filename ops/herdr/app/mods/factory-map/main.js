import { View, div, svg, PathBuilder } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { checking, exec, focused, machines, props, run, settings, setShared, shared, spaces } from "herdr";

const MOD = "factory-map";
const ASSET = `mods/${MOD}`;
const TAB_NAME = "Factory Map";
const SNAPSHOT_URL = "__DF_SNAPSHOT_URL__";
const POLL_MS = 10000;
const DOT = 24;
const CARD_W = 304;
const CARD_H = 128;
const MONTH_LIMIT_EUR = 35.0;
const DAY_LIMIT_EUR = 2.0;

const DARK = {
  bg: "#000000", surface: "#181818", raised: "#1f1f1f", hover: "#262626",
  line: "#313131", text: "#ffffff", soft: "#d4d4d8", dim: "#9b9b9b", faint: "#686868",
  accent: "#e9a23b", accentBg: "#2f271c", done: "#3f7f57", doneText: "#70a784", doneBg: "#3f7f572e",
  danger: "#db6b67", dangerBg: "#db6b6724", region: "#18181880", card: "#181818", dot: "#31313160",
};
const LIGHT = {
  bg: "#faf8f5", surface: "#f3f1ed", raised: "#ece9e3", hover: "#e6e2da",
  line: "#00000022", text: "#1c1917", soft: "#292524", dim: "#66615b", faint: "#8c867e",
  accent: "#955f12", accentBg: "#fdf5e9", done: "#3f7f57", doneText: "#2f6745", doneBg: "#3f7f571c",
  danger: "#b5443e", dangerBg: "#b5443e1c", region: "#f3f1ed90", card: "#ffffff", dot: "#00000018",
};

const isLight = () => settings()?.dark === false;
const palette = () => (isLight() ? LIGHT : DARK);

function fmtMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem ? `${m}m ${rem}s` : `${m}m`;
}

function fmtK(n) {
  if (!Number.isFinite(n)) return "0";
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

/* df-telemetry-v2: tps+slots */
function dfFmtTps(v) {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? `${v.toFixed(1)} t/s` : null;
}

function dfSlotBadge(s) {
  if (!s) return null;
  const sl = typeof s.slot === "number" ? `S${s.slot}` : String(s.slot || "").trim();
  const tid = s.taskId ? `#${s.taskId}` : "";
  return [sl, tid].filter(Boolean).join(" ") || null;
}


function trunc(s, n) {
  const str = String(s ?? "");
  return str.length > n ? `${str.slice(0, n - 1)}…` : str;
}

function cleanHostName(name) {
  if (name === "cloud-bb-hub") return "cloud-hub";
  if (name === "cloud-bb-worker") return "cloud-worker";
  return name ?? "host";
}

function spaceProjectPrefix(spaceName) {
  const n = String(spaceName ?? "").toLowerCase();
  if (n === "cto" || !n) return null; // portfolio-wide
  if (n.includes("mo tracker") || n.includes("optimization")) return "optimization";
  if (n.includes("darkfactory")) return "darkfactory";
  if (n.includes("autoresearch")) return "autoresearcher";
  if (n.includes("music")) return "music-restoration";
  if (n.includes("bsu")) return "bsu-cabinet-skill";
  if (n.includes("moml")) return "moml-course";
  return null;
}

function channelRoot(value) {
  const root = String(value ?? "").trim().toLowerCase().split("/")[0].trim();
  return root || null;
}

const repoIdOf = (value) => value === "aro-discovery" ? "autoresearcher" : (typeof value === "string" && value.trim() ? value.trim() : null);
const projectBySpace = new Map([
  ["mo tracker", "optimization"],
  ["optimization", "optimization"],
  ["darkfactory", "darkfactory"],
  ["autoresearcher", "autoresearcher"],
  ["music restoration", "music-restoration"],
  ["bsu cabinet", "bsu-cabinet-skill"],
  ["moml course", "moml-course"],
]);
const spaceProject = (space) => repoIdOf(space?.repo_id ?? space?.repoId) ?? projectBySpace.get(String(space?.name ?? "").trim().toLowerCase()) ?? null;

function runProject(tree) {
  const slot = repoIdOf(tree?.slot?.repo_id ?? tree?.slot?.repoId);
  const owner = repoIdOf(tree?.repoId ?? tree?.repo_id);
  if (slot && owner && slot !== owner) return null;
  return slot ?? owner ?? repoIdOf(channelRoot(tree?.channel));
}

function channelToSpaceName(channel) {
  const ch = String(channel ?? "").toLowerCase();
  if (ch.startsWith("optimization")) return "Optimization";
  if (ch.startsWith("autoresearch")) return "Autoresearcher";
  if (ch.startsWith("music")) return "Music Restoration";
  if (ch.startsWith("bsu")) return "BSU Cabinet";
  if (ch.startsWith("moml")) return "MOML Course";
  return "Darkfactory";
}

function mapStageStatus(st) {
  if (!st) return "idle";
  const s = String(st).toLowerCase();
  if (["pass", "passed", "ok", "done", "completed", "review_ok"].includes(s)) return "done";
  if (["running", "active", "working", "in_progress"].includes(s)) return "active";
  if (["fail", "failed", "blocked", "error"].includes(s)) return "blocked";
  return "idle";
}

function shellQuote(s) {
  return `'${String(s ?? "").replace(/'/g, `'\\''`)}'`;
}

export default class FactoryMap extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.expanded = Boolean(p.expanded);
    this.from = p.from ?? null;
    this.tab = "map";
    this.channelFilter = "auto"; // auto = follows active space; "all" = portfolio
    this.stateFilter = "all";
    this.selectedRunId = null;
    this.expandedTaskId = null;
    this.snap = null;
    this.error = null;
    this.openCards = new Set();
    this.zoom = 0.85;
    this.pan = { x: 24, y: 24 };
    this.placed = false;
    this.size = null;
    this.drag = null;
    this.gridCache = null;
    this.wakingWorker = false;
    this.usageView = "overview";
    this.trendProvider = "opencode";
    this.trendWinIdx = 0;

    if (checking()) return;
    cx.spawn(async (cx) => {
      for (;;) {
        await this.refresh();
        cx.notify();
        await cx.sleep(POLL_MS);
      }
    });
  }

  async refresh() {
    try {
      const r = await fetch(SNAPSHOT_URL);
      if (r.ok) {
        this.snap = await r.json();
        this.error = null;
      } else {
        this.error = `HTTP ${r.status}`;
      }
    } catch {
      this.error = "Snapshot unreachable";
    }
  }

  syncRequestedTab() {
    if (this.expanded) return;
    const req = shared("df.mapTab");
    if (!req) return;
    if (["map", "board", "sessions", "fleet"].includes(req)) this.tab = req;
    setShared("df.mapTab", null);
  }

  isMachineReady(machineName) {
    if (!machineName) return true;
    const m = machines().find((x) => x.name === machineName);
    return Boolean(m && m.layout === "ready");
  }

  // Control Plane UI tabs (Factory Map, read-only Task Cards) ALWAYS live on 24/7 cloud-hub (CTO) or local laptop —
  // NEVER on ephemeral sleeping cloud-worker!
  controlPlaneSpace() {
    const all = spaces();
    return (
      all.find((s) => s.name === "CTO" && this.isMachineReady(s.machine)) ??
      all.find((s) => (s.machine === "cloud-hub" || s.machine == null) && this.isMachineReady(s.machine)) ??
      all.find((s) => this.isMachineReady(s.machine)) ??
      null
    );
  }

  navigateTab(space, existingTab = null, newTabArgs = null) {
    if (!space?.id) return;
    const liveSpaces = spaces();
    const active = liveSpaces.find((item) => item.active);
    const pair = (owner, tab) => owner && tab ? { spaceId: owner.id, tabId: tab.id } : null;
    const source = pair(active, active?.tabs?.find((tab) => tab.active));
    const previous = pair(space, space.tabs?.find((tab) => tab.active));
    const target = existingTab?.id != null
      ? { spaceId: space.id, tabId: existingTab.id }
      : newTabArgs?.name ? { spaceId: space.id, tabName: newTabArgs.name } : null;
    if (!target) return;
    setShared("df.pendingNavigation", { kind: "open", source, previous, target, until: Date.now() + 1000 });
    run("space.select", { id: space.id });
    if (existingTab) run("tab.select", { id: existingTab.id });
    else if (newTabArgs) run("tab.new", newTabArgs);
  }

  toggleExpand() {
    const f = focused();
    if (this.expanded) {
      if (this.from && spaces().some((s) => s.tabs.some((t) => t.id === this.from))) {
        run("tab.select", { id: this.from });
      }
      if (f?.tab) run("tab.close", { id: f.tab });
      run("layout.select", { stack: "panel-body", child: "factory-map" });
      run("layout.show", { id: "panel" });
      return;
    }
    run("layout.hide", { id: "panel" });
    const hostSp = this.controlPlaneSpace();
    if (!hostSp) return;
    const existing = hostSp.tabs?.find((t) => t.name === TAB_NAME);
    this.navigateTab(hostSp, existing, { space: hostSp.id, name: TAB_NAME, mod: MOD, props: { expanded: true, from: f?.tab ?? null } });
  }

  // Opens a native Task Card tab inside the project's own Space when its machine is awake;
  // falls back to 24/7 Control Plane (CTO) ONLY when cloud-worker is sleeping!
  openTaskTab(task) {
    const targetName = channelToSpaceName(task.channel);
    const preferred = spaces().find((s) => s.name === targetName && s.machine) ?? spaces().find((s) => s.name === targetName);
    const hostSp = (preferred && this.isMachineReady(preferred.machine)) ? preferred : this.controlPlaneSpace();
    if (!hostSp) return;
    const tabTitle = `#${task.id}`;
    const existing = hostSp.tabs.find((t) => t.name === tabTitle || t.name.startsWith(`${tabTitle} `));
    this.navigateTab(hostSp, existing, {
      space: hostSp.id,
      name: tabTitle,
      mod: "task-card",
      props: {
        id: String(task.id),
        title: task.title ?? `Task #${task.id}`,
        channel: task.channel ?? "darkfactory",
        state: task.state ?? task.status ?? "ready",
        folder: preferred?.folder ?? null,
        machine: preferred?.machine ?? "cloud-worker",
        hostedOn: hostSp.machine ?? "local",
      },
    });
  }

  inspectStage(taskId, stage = "all", channel = null) {
    const idStr = String(taskId || "").trim();
    if (!idStr) return;
    const st = String(stage || "all").toLowerCase();
    const all = spaces();
    const targetName = channel ? channelToSpaceName(channel) : null;
    const workerSp =
      (targetName && all.find((s) => s.machine === "cloud-worker" && s.name === targetName && this.isMachineReady(s.machine))) ??
      all.find((s) => s.machine === "cloud-worker" && s.name === "Darkfactory" && this.isMachineReady(s.machine)) ??
      all.find((s) => s.machine === "cloud-worker" && this.isMachineReady(s.machine)) ??
      null;
    if (!workerSp) {
      this.openTaskTab({ id: idStr, channel: channel ?? "darkfactory", title: `Task #${idStr}` });
      return;
    }
    const tabName = `#${idStr} ${st.toUpperCase()}`;
    const existing = (workerSp.tabs ?? []).find((t) => t.name === tabName);
    this.navigateTab(workerSp, existing, {
      space: workerSp.id,
      name: tabName,
      argv: ["__DF_WORKER_HOME__/.local/bin/df-inspect-stage", idStr, st],
    });
  }

  factoryOwnerSpace(runInfo, allSpaces = spaces()) {
    const slotRepo = repoIdOf(runInfo?.slot?.repo_id ?? runInfo?.slot?.repoId);
    const treeRepo = repoIdOf(runInfo?.repoId ?? runInfo?.repo_id);
    if (slotRepo && treeRepo && slotRepo !== treeRepo) return null;
    const repo = runProject(runInfo);
    const pinned = runInfo?.slot?.herdrSpaceId;
    if (pinned != null) {
      const owners = allSpaces.filter((space) => space.id === pinned);
      if (owners.length !== 1) return null;
      const owner = owners[0];
      if (!this.isMachineReady(owner.machine)) return null;
      const ownerRepo = spaceProject(owner);
      if (repo && ownerRepo && ownerRepo !== repo) return null;
      return owner;
    }
    if (!repo) return null;
    const matches = allSpaces.filter((space) => spaceProject(space) === repo);
    if (matches.length !== 1) return null;
    return this.isMachineReady(matches[0].machine) ? matches[0] : null;
  }

  factoryTab(runInfo, role) {
    const taskId = String(runInfo?.taskId ?? "").trim();
    if (!/^\d+$/.test(taskId) || !["worker", "critic"].includes(role)) return null;
    const owner = this.factoryOwnerSpace(runInfo);
    if (!owner) return null;
    const name = `${role === "worker" ? "DF" : "L2"} #${taskId}`;
    const matches = (owner.tabs ?? []).filter((tab) => String(tab?.name ?? "") === name);
    if (matches.length !== 1 || owner.id == null || matches[0].id == null) return null;
    return { spaceId: owner.id, tabId: matches[0].id };
  }

  openFactoryTab(runInfo, role) {
    const dest = this.factoryTab(runInfo, role);
    if (!dest) return;
    const liveSpaces = spaces();
    const targetSpace = liveSpaces.find((space) => space.id === dest.spaceId);
    const targetTab = targetSpace?.tabs?.find((tab) => tab.id === dest.tabId);
    if (!targetSpace || !targetTab) return;
    const existing = shared("df.openFactoryTabs");
    const opened = (Array.isArray(existing) ? existing : []).filter((entry) =>
      liveSpaces.some((space) => space.id === entry?.spaceId && space.tabs?.some((tab) => tab.id === entry?.tabId)) &&
      !(entry.spaceId === dest.spaceId && entry.tabId === dest.tabId)
    );
    setShared("df.openFactoryTabs", [...opened, dest]);
    this.navigateTab(targetSpace, targetTab);
  }

  watchLiveAgent(runInfo) {
    const idStr = String(runInfo?.taskId ?? "").trim();
    if (!/^\d+$/.test(idStr)) return;
    if (this.factoryTab(runInfo, "worker")) {
      this.openFactoryTab(runInfo, "worker");
      return;
    }
    const owner = this.factoryOwnerSpace(runInfo);
    if (!owner || !["cloud-worker", "cloud-hub"].includes(owner.machine)) return;
    const logName = `#${idStr} live`;
    const existing = (owner.tabs ?? []).find((tab) => String(tab?.name ?? "") === logName);
    this.navigateTab(owner, existing, {
      space: owner.id,
      name: logName,
      argv: owner.machine === "cloud-worker"
        ? ["__DF_WORKER_HOME__/.local/bin/df-watch-task", idStr]
        : ["__DF_HUB_HOME__/.local/bin/df-watch-task", idStr],
    });
  }

  activeSpace() {
    return spaces().find((s) => s.active) ?? null;
  }

  effectiveProjectPrefix() {
    if (this.channelFilter === "all") return null;
    if (this.channelFilter === "auto") return spaceProjectPrefix(this.activeSpace()?.name);
    return this.channelFilter;
  }

  allTasks() {
    const channels = this.snap?.boardExplorer?.channels ?? [];
    const list = [];
    for (const ch of channels) {
      for (const t of ch.tasks ?? []) list.push({ ...t, channel: t.channel ?? ch.name });
    }
    return list;
  }

  scopedTasks() {
    const prefix = this.effectiveProjectPrefix();
    const all = this.allTasks();
    if (!prefix) return all;
    return all.filter((t) => String(t.channel ?? "").toLowerCase().startsWith(prefix));
  }

  // Lists all live runs first, followed by most recent completed/historical runs (deduplicated by taskId)
  availableRuns() {
    const snap = this.snap;
    const prefix = this.effectiveProjectPrefix();
    const trees = [...(snap?.activeTrees ?? [])].reverse();
    const liveIds = new Set((snap?.running ?? []).map((r) => String(r.task_id ?? r.taskId ?? "")));

    const seen = new Set();
    const runs = [];
    for (const tr of trees) {
      const id = String(tr.taskId ?? "");
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const isLive = liveIds.has(id) || tr.status === "running" || tr.status === "working";
      runs.push({ ...tr, isLive });
    }
    // Sort live runs to the very front
    runs.sort((a, b) => (b.isLive ? 1 : 0) - (a.isLive ? 1 : 0));
    if (prefix) {
      const matching = runs.filter((r) => String(r.channel ?? "").toLowerCase().startsWith(prefix) || String(r.repoId ?? "").toLowerCase().includes(prefix));
      if (matching.length > 0) return matching.slice(0, 8);
    }
    return runs.slice(0, 8);
  }

  buildPipelineData() {
    const snap = this.snap;
    const tasks = this.scopedTasks();
    const readyTasks = tasks.filter((t) => t.state === "ready");
    const blockedTasks = tasks.filter((t) => t.state === "blocked");
    const runs = this.availableRuns();
    const activeRun = runs.find((r) => String(r.taskId) === String(this.selectedRunId)) ?? runs[0] ?? null;

    const findStage = (kind) => activeRun?.stages?.find((st) => st.kind === kind) ?? null;
    const l1 = findStage("l1_local");
    const tamper = findStage("tamper");
    const fence = findStage("scope_fence");
    const l2 = findStage("l2_critic");
    const passRate = snap?.telemetry?.firstRoundPassRate;
    const runsCount = snap?.telemetry?.runs ?? (snap?.activeTrees ?? []).length;
    const needsOwner = (snap?.needsOwner ?? []).length;

    const hub = shared("df.telemetry");
    const taskTel = activeRun
      ? (hub?.taskTelemetry?.tasks ?? []).find((t) => String(t.taskId) === String(activeRun.taskId))
      : null;
    const runCh = activeRun?.channel ?? taskTel?.repoId ?? "darkfactory";
    const rawReason = l2?.reason ?? activeRun?.reason ?? (taskTel && taskTel.outcome !== "done" ? taskTel.reason : null);
    const shortReason = rawReason
      ? String(rawReason)
          .replace(/^review_error:review_panel_incomplete:/, "panel: ")
          .replace(/^review_error:/, "")
      : null;

    const workerStatus = activeRun?.isLive
      ? "active"
      : ["review_ok", "done"].includes(activeRun?.status)
        ? "done"
        : ["blocked", "failed", "hold"].includes(activeRun?.status)
          ? "blocked"
          : "idle";
    const workerTab = activeRun ? this.factoryTab(activeRun, "worker") : null;
    const criticTab = activeRun ? this.factoryTab(activeRun, "critic") : null;
    const ownerRoute = activeRun ? this.factoryOwnerSpace(activeRun) : null;
    const logRoute = ownerRoute && ["cloud-worker", "cloud-hub"].includes(ownerRoute.machine) ? ownerRoute : null;

    const nodes = [
      {
        id: "board", col: 0, row: 0,
        eyebrow: this.effectiveProjectPrefix() ? `board · ${this.effectiveProjectPrefix()}` : "board · all projects",
        title: "Intake & Board",
        meta: `${readyTasks.length} ready · ${blockedTasks.length} blocked`,
        ratio: tasks.length ? Math.min(1, readyTasks.length / Math.max(1, tasks.length)) : 0,
        status: blockedTasks.length > 0 ? "blocked" : readyTasks.length > 0 ? "done" : "idle",
        badge: `${tasks.length} cards`,
        items: tasks.slice(0, 6).map((t) => ({
          id: t.id,
          label: `#${t.id} ${trunc(t.title, 34)}`,
          pill: t.state,
          task: t,
        })),
      },
      {
        id: "worker", col: 0, row: 1,
        eyebrow: activeRun?.worker?.model ? `${activeRun.worker.provider ?? "worker"} · ${activeRun.worker.model}` : "isolated worktree",
        title: activeRun ? `Worker · #${activeRun.taskId}` : "Factory Worker",
        meta: activeRun ? `round ${activeRun.rounds ?? 0} · ${fmtMs(activeRun.elapsedMs)}` : "Idle · awaiting ready card",
        ratio: workerStatus === "done" ? 1 : workerStatus === "active" ? 0.6 : 0.25,
        status: workerStatus,
        badge: activeRun?.status ?? "idle",
        items: activeRun ? [
          ...(workerTab ? [{ label: "Open worker tab", pill: "native", factoryRole: "worker", runInfo: activeRun }] : []),
          ...(!workerTab && logRoute ? [{ label: "Watch task log ↗", pill: activeRun.isLive ? "live" : "logs", watchRunInfo: activeRun }] : []),
          { label: "Inspect worker diff & log ↗", pill: "worker", inspectStage: { taskId: activeRun.taskId, stage: "worker", channel: runCh } },
          { label: `Branch: ${activeRun.worker?.branch ?? "isolated worktree"}`, pill: activeRun.status, inspectStage: { taskId: activeRun.taskId, stage: "worker", channel: runCh } },
          { label: `Model: ${trunc(activeRun.worker?.model ?? "default", 28)}`, pill: `${activeRun.reworkRounds ?? 0} rw`, inspectStage: { taskId: activeRun.taskId, stage: "all", channel: runCh } },
        ] : [],
      },
      {
        id: "l1", col: 1, row: 0,
        eyebrow: "docker sandbox · unit tests",
        title: "L1 Local & Tests",
        meta: l1 ? `round ${l1.round ?? 1} · ${fmtMs(l1.elapsedMs)}` : "Trusted profile verification",
        ratio: mapStageStatus(l1?.status) === "done" ? 1 : mapStageStatus(l1?.status) === "active" ? 0.5 : 0.15,
        status: mapStageStatus(l1?.status),
        badge: l1?.status ?? "ready",
        items: activeRun ? [
          { label: "Inspect L1 test log ↗", pill: l1?.status ?? "logs", inspectStage: { taskId: activeRun.taskId, stage: "l1", channel: runCh } },
          ...(l1?.elapsedMs ? [{ label: `Elapsed: ${fmtMs(l1.elapsedMs)} · r${l1.round ?? 1}`, pill: "l1", inspectStage: { taskId: activeRun.taskId, stage: "l1", channel: runCh } }] : []),
        ] : (l1 ? [{ label: `Status: ${l1.status}`, pill: fmtMs(l1.elapsedMs) }] : []),
      },
      {
        id: "tamper", col: 1, row: 1,
        eyebrow: "integrity · allowed_paths",
        title: "Tamper & Scope Fence",
        meta: tamper ? `tamper ${tamper.status} · fence ${fence?.status ?? "pending"}` : "Zero-bypass security checks",
        ratio: mapStageStatus(tamper?.status) === "done" ? 1 : 0.15,
        status: mapStageStatus(tamper?.status),
        badge: tamper?.status ?? "ready",
        items: activeRun ? [
          { label: "Tamper gate · inspect ↗", pill: tamper?.status ?? "pending", inspectStage: { taskId: activeRun.taskId, stage: "tamper", channel: runCh } },
          { label: "Scope fence · inspect ↗", pill: fence?.status ?? "pending", inspectStage: { taskId: activeRun.taskId, stage: "tamper", channel: runCh } },
        ] : [
          { label: "Tamper gate", pill: tamper?.status ?? "pending" },
          { label: "Scope fence", pill: fence?.status ?? "pending" },
        ],
      },
      {
        id: "l2", col: 2, row: 0,
        eyebrow: l2?.model ? `cross-family · ${l2.model}` : "cross-family · gemini-4-neon",
        title: "L2 Critic Review",
        meta: l2
          ? (shortReason ? `${l2.status} · ${trunc(shortReason, 30)}` : `${l2.status} · round ${l2.round ?? 1}${l2.elapsedMs ? ` · ${fmtMs(l2.elapsedMs)}` : ""}`)
          : "Independent SHA review",
        ratio: mapStageStatus(l2?.status) === "done" ? 1 : mapStageStatus(l2?.status) === "active" ? 0.5 : 0.15,
        status: mapStageStatus(l2?.status),
        badge: l2?.status ?? "standby",
        items: activeRun ? [
          ...(criticTab ? [{ label: "Open critic tab", pill: "native", factoryRole: "critic", runInfo: activeRun }] : []),
          { label: `Critic: ${l2?.model ?? "gemini-4-neon"} · inspect ↗`, pill: l2?.status ?? "standby", inspectStage: { taskId: activeRun.taskId, stage: "l2", channel: runCh } },
          { label: "Open critic verdict & trace ↗", pill: l2?.elapsedMs ? fmtMs(l2.elapsedMs) : "logs", inspectStage: { taskId: activeRun.taskId, stage: "l2", channel: runCh } },
          ...(shortReason ? [{ label: `Reason: ${trunc(shortReason, 36)}`, pill: "fail", inspectStage: { taskId: activeRun.taskId, stage: "l2", channel: runCh } }] : []),
        ] : [{ label: `Critic: ${l2?.model ?? "gemini-4-neon"}`, pill: l2?.status ?? "standby" }],
      },
      {
        id: "release", col: 2, row: 1,
        eyebrow: "dora · owner gate",
        title: "Release & Merge Gate",
        meta: passRate != null ? `${Math.round(passRate * 100)}% 1st-round · ${runsCount} runs` : `${runsCount} tracked runs`,
        ratio: passRate != null ? passRate : 0.85,
        // IMPORTANT: never spin when waiting for owner — static amber "needs_owner" badge!
        status: needsOwner > 0 ? "needs_owner" : "done",
        badge: needsOwner > 0 ? `${needsOwner} needs you` : "clean",
        items: [
          ...(snap?.needsOwner ?? []).slice(0, 4).map((t) => ({
            id: t.task_id,
            label: `#${t.task_id} ${trunc(t.title, 34)}`,
            pill: "owner",
            task: { id: t.task_id, title: t.title, channel: "darkfactory", state: t.state },
          })),
          { label: "Tasks & Projects telemetry ↗", pill: `${runsCount} runs`, jumpUsageTasks: true },
        ],
      },
    ];

    const COL_STEP = CARD_W + 84;
    const ROW_STEP = CARD_H + 62;
    const colExtraY = [0, 0, 0];
    const pos = {};
    for (const n of nodes) {
      const openH = this.openCards.has(n.id) && n.items.length ? 16 + n.items.length * 32 + 12 : 0;
      const yBase = 60 + n.row * ROW_STEP + (n.row === 1 ? colExtraY[n.col] : 0);
      if (n.row === 0 && openH > 0) colExtraY[n.col] = openH + 16;
      pos[n.id] = { x: 40 + n.col * COL_STEP, y: yBase, w: CARD_W, h: CARD_H, openH };
    }

    const edges = [
      { from: "board", to: "worker", vertical: true },
      { from: "worker", to: "l1" },
      { from: "worker", to: "tamper" },
      { from: "l1", to: "l2" },
      { from: "tamper", to: "l2" },
      { from: "l2", to: "release", vertical: true },
    ];
    const maxX = Math.max(...Object.values(pos).map((p) => p.x + p.w)) + 44;
    const maxY = Math.max(...Object.values(pos).map((p) => p.y + p.h + p.openH)) + 52;
    return { nodes, pos, edges, width: maxX, height: maxY, activeRun, runs };
  }

  fitGraph(g) {
    if (!this.size) return;
    const stageW = Math.max(200, this.size.width);
    const stageH = Math.max(200, this.size.height - 96);
    const z = Math.min(1.02, (stageW - 64) / g.width, (stageH - 90) / g.height);
    this.zoom = Math.max(0.45, z);
    this.pan = {
      x: (stageW - g.width * this.zoom) / 2,
      y: Math.max(54, (stageH - g.height * this.zoom) / 2 + 8),
    };
    this.placed = true;
  }

  dotGrid(c) {
    if (!this.size) return div();
    const { width, height } = this.size;
    const key = `${Math.round(width)}x${Math.round(height)}|${isLight()}`;
    if (this.gridCache?.key !== key) {
      let path = PathBuilder.stroke(2).dash_array([2, DOT - 2]);
      for (let y = 12; y < height; y += DOT) path = path.move_to(0, y).line_to(width, y);
      this.gridCache = { key, path: path.build() };
    }
    return window.paint_path(this.gridCache.path, c.dot).absolute().left(0).top(0).size_full();
  }

  renderStatusGlyph(c, status, z) {
    const s = 18 * z;
    if (status === "done") {
      return div().w(s).h(s).rounded(s).bg(c.done).flex().items_center().justify_center()
        .child(svg(`${ASSET}/check.svg`).w(s * 0.85).h(s * 0.85).text_color("#ffffff"));
    }
    if (status === "active") {
      return div().relative().w(s).h(s).flex().items_center().justify_center()
        .child(div().w(s).h(s).rounded(s).border(Math.max(1, 1.8 * z)).border_color(c.line))
        .child(svg(`${ASSET}/arc.svg`).absolute().w(s + 3 * z).h(s + 3 * z).text_color(c.accent).spin(1100));
    }
    if (status === "needs_owner") {
      return div().w(s).h(s).rounded(s).bg(c.accent).flex().items_center().justify_center()
        .text_size(11 * z).font_weight(700).text_color("#141414").child("!");
    }
    if (status === "blocked") {
      return div().w(s).h(s).rounded(s).bg(c.danger).flex().items_center().justify_center()
        .text_size(11 * z).font_weight(700).text_color("#ffffff").child("!");
    }
    return div().w(s).h(s).rounded(s).border(Math.max(1, 1.6 * z)).border_color(c.faint);
  }

  // Run Switcher Strip: supports concurrent parallel runs + historical run inspection!
  renderRunStrip(c, g) {
    if (!g.runs.length) return div();
    const activeId = String(g.activeRun?.taskId ?? "");
    const liveCount = g.runs.filter((r) => r.isLive).length;
    return h_flex()
      .px(12)
      .py(7)
      .gap(6)
      .items_center()
      .flex_wrap()
      .bg(c.surface)
      .border_b(1)
      .border_color(c.line)
      .child(
        div().text_size(10.5).font_weight(600).text_color(c.faint)
          .child(liveCount > 1 ? `PARALLEL (${liveCount} LIVE):` : liveCount === 1 ? "LIVE RUN:" : "RUNS:")
      )
      .children(
        g.runs.slice(0, 6).map((r) => {
          const sel = String(r.taskId) === activeId;
          return h_flex()
            .id(`run-chip-${r.taskId}`)
            .px(8)
            .py(3)
            .gap(5)
            .items_center()
            .rounded(6)
            .bg(sel ? c.accentBg : c.raised)
            .border(1)
            .border_color(sel ? c.accent : c.line)
            .text_size(11)
            .text_color(sel ? c.accent : c.dim)
            .hover((s) => s.text_color(c.text))
            .on_click((_e, cx) => { this.selectedRunId = r.taskId; cx.notify(); })
            .child(div().size(6).rounded(3).bg(r.isLive ? c.accent : r.status === "done" || r.status === "review_ok" ? c.done : c.faint))
            .child(`#${r.taskId}`);
        })
      );
  }

  renderDrawer(c, n, widthStyle, z = 1) {
    return v_flex()
      .when(widthStyle != null, (el) => el.w(widthStyle))
      .when(widthStyle == null, (el) => el.w_full())
      .p(10 * z)
      .gap(5 * z)
      .rounded(10 * z)
      .bg(c.surface)
      .border(1)
      .border_color(c.line)
      .children(
        n.items.map((it, idx) =>
          h_flex()
            .id(`item-${n.id}-${idx}`)
            .px(8 * z)
            .py(5 * z)
            .rounded(7 * z)
            .items_center()
            .justify_between()
            .gap(8 * z)
            .bg(c.raised)
            .hover((s) => s.bg(c.hover))
            .when(Boolean(it.task || it.watchRunInfo || it.inspectStage || it.jumpUsageTasks || (it.factoryRole && it.runInfo)), (row) => row.cursor_pointer())
            .when(Boolean(it.task), (row) => row.on_click(() => this.openTaskTab(it.task)))
            .when(Boolean(it.factoryRole && it.runInfo), (row) => row.on_click(() => this.openFactoryTab(it.runInfo, it.factoryRole)))
            .when(Boolean(it.watchRunInfo), (row) => row.on_click(() => this.watchLiveAgent(it.watchRunInfo)))
            .when(Boolean(it.inspectStage), (row) => row.on_click(() => this.inspectStage(it.inspectStage.taskId, it.inspectStage.stage, it.inspectStage.channel)))
            .when(Boolean(it.jumpUsageTasks), (row) => row.on_click((_e, cx) => { this.tab = "fleet"; this.usageView = "tasks"; cx.notify(); }))
            .child(div().flex_1().min_w(0).text_size(11.4 * z).text_color(c.soft).truncate().child(it.label))
            .child(
              div().px(6 * z).py(1.5 * z).rounded(4 * z).text_size(9.8 * z)
                .bg(["ready", "pass", "ok", "done", "live"].includes(it.pill) ? c.doneBg : ["blocked", "owner", "fail", "hold"].includes(it.pill) ? c.dangerBg : c.card)
                .text_color(["ready", "pass", "ok", "done", "live"].includes(it.pill) ? c.doneText : ["blocked", "owner", "fail", "hold"].includes(it.pill) ? c.danger : c.dim)
                .child(String(it.pill ?? ""))
            )
        )
      );
  }

  renderCanvasDag(c, g) {
    if (!this.placed && this.size) this.fitGraph(g);
    const z = this.zoom;

    const edgeEls = g.edges.map((e) => {
      const a = g.pos[e.from], b = g.pos[e.to];
      const fromNode = g.nodes.find((n) => n.id === e.from);
      const toNode = g.nodes.find((n) => n.id === e.to);
      const highlight = fromNode?.status === "active" || toNode?.status === "active" || toNode?.status === "needs_owner";
      const col = highlight ? c.accent : c.line;
      let stroke = PathBuilder.stroke(highlight ? 1.8 : 1.4);
      if (highlight) stroke = stroke.dash_array([5, 7]);
      const s = 6.5 * z;
      if (e.vertical) {
        const x = (a.x + a.w / 2) * z;
        const y1 = (a.y + a.h + a.openH) * z;
        const y2 = b.y * z;
        const linePath = stroke.move_to(x, y1).line_to(x, y2).build();
        const headPath = PathBuilder.fill().add_polygon([[x - s / 2, y2 - s], [x, y2], [x + s / 2, y2 - s]], true).build();
        return [
          window.paint_path(linePath, col).absolute().left(0).top(0).w(g.width * z).h(g.height * z),
          window.paint_path(headPath, col).absolute().left(0).top(0).w(g.width * z).h(g.height * z),
        ];
      }
      const x1 = (a.x + a.w) * z, y1 = (a.y + a.h / 2) * z;
      const x2 = b.x * z, y2 = (b.y + b.h / 2) * z;
      const mid = (x1 + x2) / 2;
      const linePath = stroke.move_to(x1, y1).cubic_bezier_to(x2, y2, mid, y1, mid, y2).build();
      const headPath = PathBuilder.fill().add_polygon([[x2 - s, y2 - s / 2], [x2, y2], [x2 - s, y2 + s / 2]], true).build();
      return [
        window.paint_path(linePath, col).absolute().left(0).top(0).w(g.width * z).h(g.height * z),
        window.paint_path(headPath, col).absolute().left(0).top(0).w(g.width * z).h(g.height * z),
      ];
    }).flat();

    const cardEls = g.nodes.map((n) => {
      const p = g.pos[n.id];
      const isOpen = this.openCards.has(n.id) && n.items.length > 0;
      const isAmber = n.status === "active" || n.status === "needs_owner";
      const barColor = n.status === "done" ? c.done : isAmber ? c.accent : n.status === "blocked" ? c.danger : c.soft;

      return v_flex()
        .id(`card-${n.id}`)
        .absolute()
        .left(p.x * z)
        .top(p.y * z)
        .w(p.w * z)
        .gap(8 * z)
        .child(
          v_flex()
            .w(p.w * z)
            .h(p.h * z)
            .px(16 * z)
            .py(13 * z)
            .gap(4 * z)
            .rounded(12 * z)
            .bg(isAmber ? c.accentBg : c.card)
            .border(1)
            .border_color(isAmber ? c.accent : n.status === "blocked" ? c.danger : c.line)
            .hover((s) => s.border_color(isAmber ? c.accent : c.dim))
            .on_click((_e, cx) => {
              if (!n.items.length) return;
              if (this.openCards.has(n.id)) this.openCards.delete(n.id);
              else this.openCards.add(n.id);
              cx.notify();
            })
            .child(
              h_flex().items_center().justify_between().gap(8 * z)
                .child(div().text_size(10.5 * z).text_color(c.faint).truncate().child(n.eyebrow))
                .child(this.renderStatusGlyph(c, n.status, z))
            )
            .child(div().text_size(14.5 * z).font_weight(600).text_color(c.text).truncate().child(n.title))
            .child(div().text_size(11.6 * z).text_color(c.dim).truncate().child(n.meta))
            .child(
              div().mt(4 * z).w_full().h(Math.max(2, 3.5 * z)).rounded(2 * z).bg(c.line)
                .child(div().h_full().w(`${Math.round(Math.max(4, Math.min(100, n.ratio * 100)))}%`).rounded(2 * z).bg(barColor))
            )
            .child(
              h_flex().mt(4 * z).items_center().justify_between()
                .child(div().text_size(10 * z).text_color(isOpen ? c.accent : c.faint).child(n.items.length ? (isOpen ? "HIDE DETAILS ↑" : "SHOW DETAILS ↓") : n.badge.toUpperCase()))
                .child(div().text_size(10 * z).text_color(isAmber ? c.accent : c.dim).child(n.badge))
            )
        )
        .when(isOpen, (el) => el.child(this.renderDrawer(c, n, p.w * z, z)));
    });

    const activeRun = g.activeRun;
    const scopeName = (this.effectiveProjectPrefix() ?? "ALL PROJECTS").toUpperCase();
    const regionLabel = activeRun
      ? `${scopeName} · RUN #${activeRun.taskId} (${String(activeRun.status ?? "idle").toUpperCase()})`
      : `${scopeName} · PIPELINE STANDBY`;

    return div()
      .id("map-stage")
      .relative()
      .flex_1()
      .min_h(0)
      .size_full()
      .overflow_hidden()
      .bg(c.bg)
      .on_mouse_down("left", (e) => {
        this.drag = { x: e.position.x, y: e.position.y, px: this.pan.x, py: this.pan.y };
      })
      .on_mouse_move((e, cx) => {
        if (!this.drag) return;
        this.pan = { x: this.drag.px + (e.position.x - this.drag.x), y: this.drag.py + (e.position.y - this.drag.y) };
        cx.notify();
      })
      .on_mouse_up("left", () => { this.drag = null; })
      .on_scroll_wheel((e, cx) => {
        const dy = e.delta_lines ? e.delta_lines.y * 20 : e.delta.y;
        const factor = dy > 0 ? 1.08 : 0.92;
        this.zoom = Math.max(0.4, Math.min(1.5, this.zoom * factor));
        cx.notify();
      })
      .child(this.dotGrid(c))
      .child(
        div()
          .absolute()
          .left(this.pan.x)
          .top(this.pan.y)
          .w(g.width * z)
          .h(g.height * z)
          .child(
            div()
              .absolute()
              .left(16 * z)
              .top(12 * z)
              .w((g.width - 32) * z)
              .h((g.height - 24) * z)
              .rounded(22 * z)
              .bg(c.region)
              .border(1.2)
              .border_color(c.line)
              .child(div().px(20 * z).pt(14 * z).text_size(12.5 * z).text_color(c.faint).child(regionLabel))
          )
          .children(edgeEls)
          .children(cardEls)
      )
      .child(
        h_flex()
          .absolute()
          .left(14)
          .top(14)
          .h(30)
          .px(6)
          .gap(4)
          .items_center()
          .rounded(8)
          .bg(c.surface)
          .border(1)
          .border_color(c.line)
          .text_size(11.5)
          .text_color(c.dim)
          .child(div().id("z-out").px(6).py(2).rounded(5).hover((s) => s.bg(c.hover).text_color(c.text)).on_click((_e, cx) => { this.zoom = Math.max(0.4, this.zoom * 0.86); cx.notify(); }).child("−"))
          .child(div().px(4).text_color(c.soft).child(`${Math.round(this.zoom * 100)}%`))
          .child(div().id("z-in").px(6).py(2).rounded(5).hover((s) => s.bg(c.hover).text_color(c.text)).on_click((_e, cx) => { this.zoom = Math.min(1.5, this.zoom * 1.15); cx.notify(); }).child("+"))
          .child(div().w(1).h(14).bg(c.line).mx(2))
          .child(div().id("z-fit").p(4).rounded(5).hover((s) => s.bg(c.hover).text_color(c.text)).on_click((_e, cx) => { this.fitGraph(g); cx.notify(); }).child(svg(`${ASSET}/fit.svg`).size(13)))
      )
      .when(Boolean(activeRun), (el) =>
        el.child(
          v_flex()
            .absolute()
            .right(14)
            .top(14)
            .w(310)
            .p(11)
            .gap(6)
            .rounded(10)
            .bg(c.surface)
            .border(1)
            .border_color(activeRun.isLive ? c.accent : c.line)
            .child(
              h_flex().items_center().justify_between().gap(8)
                .child(
                  h_flex().items_center().gap(6)
                    .child(div().size(7).rounded(4).bg(activeRun.isLive ? c.accent : c.done))
                    .child(div().text_size(12).font_weight(600).text_color(c.text).child(`Run #${activeRun.taskId}`))
                    .child(div().text_size(11).text_color(c.dim).child(`· ${activeRun.worker?.model ?? "factory"}`))
                )
                .child(div().text_size(11).text_color(c.faint).child(fmtMs(activeRun.elapsedMs)))
            )
            .child(
              h_flex().items_center().justify_between().gap(8)
                .child(div().text_size(11).text_color(c.dim).truncate().child(`status: ${activeRun.status} · rounds: ${activeRun.rounds ?? 0}`))
                .child(
                  div()
                    .id("open-active-run")
                    .px(8)
                    .py(3)
                    .rounded(6)
                    .bg(c.raised)
                    .border(1)
                    .border_color(c.line)
                    .text_size(11)
                    .text_color(c.accent)
                    .hover((s) => s.bg(c.hover))
                    .on_click(() => this.openTaskTab({ id: activeRun.taskId, channel: activeRun.channel ?? "darkfactory", title: activeRun.title, status: activeRun.status }))
                    .child("Open panes ↗")
                )
            )
        )
      );
  }

  pulseScope() {
    const space = this.activeSpace();
    if (!space) return { kind: "unknown", label: "Unknown project", repoId: null };
    const explicit = repoIdOf(space.repo_id ?? space.repoId);
    if (explicit) return { kind: "project", label: space.name ?? explicit, repoId: explicit };
    const name = String(space.name ?? "").trim().toLowerCase();
    if (name === "cto") return { kind: "portfolio", label: "Portfolio", repoId: null };
    const repoId = spaceProject(space);
    if (repoId) return { kind: "project", label: space.name ?? repoId, repoId };
    return { kind: "unknown", label: space.name ?? "Unknown project", repoId: null };
  }

  pulseLaneCount(project, lane) {
    if (Array.isArray(project?.lanes?.[lane])) return project.lanes[lane].length;
    const count = project?.counts?.[lane];
    return Number.isSafeInteger(count) && count >= 0 ? count : null;
  }

  pulseLaneTotals(project) {
    const totals = {};
    for (const [lane, key] of [["ready", "ready"], ["blocked", "blocked"], ["running", "running"], ["needsOwner", "owner"]]) {
      const count = this.pulseLaneCount(project, lane);
      if (count == null) return null;
      totals[key] = count;
    }
    return totals;
  }

  pulseQueue(scope) {
    if (this.error || this.snap?.boardStatus?.ok !== true || scope.kind === "unknown") return null;
    const explorer = this.snap?.boardExplorer;
    const zero = { ready: 0, blocked: 0, running: 0, owner: 0 };
    if (Array.isArray(explorer?.projects)) {
      const projects = scope.kind === "portfolio"
        ? explorer.projects
        : explorer.projects.filter((project) => repoIdOf(project?.id ?? project?.repo_id ?? project?.repoId) === scope.repoId);
      if (scope.kind !== "portfolio" && projects.length > 1) return null;
      const total = { ...zero };
      for (const project of projects) {
        const lanes = this.pulseLaneTotals(project);
        if (!lanes) return null;
        for (const key of Object.keys(total)) total[key] += lanes[key];
      }
      return total;
    }
    if (Array.isArray(explorer?.channels)) {
      const total = { ...zero };
      for (const channel of explorer.channels) {
        for (const task of channel?.tasks ?? []) {
          const project = repoIdOf(task?.repoId ?? task?.repo_id) ?? repoIdOf(channelRoot(task?.channel ?? channel?.name));
          if (scope.kind === "project" && project !== scope.repoId) continue;
          const state = String(task?.state ?? task?.status ?? "").toLowerCase();
          if (state === "ready") total.ready++;
          else if (state === "blocked") total.blocked++;
          else if (["running", "claimed", "working", "rework"].includes(state)) total.running++;
          else if (["needs_owner", "needsowner", "owner", "awaiting_answer", "hold"].includes(state)) total.owner++;
        }
      }
      return total;
    }
    return null;
  }

  pulseRuns(scope) {
    if (this.error || scope.kind === "unknown" || !Array.isArray(this.snap?.activeTrees)) return null;
    const liveStatuses = new Set(["running", "working", "rework"]);
    return this.snap.activeTrees.filter((tree) => {
      if (!liveStatuses.has(String(tree?.status ?? "").toLowerCase())) return false;
      if (scope.kind === "portfolio") return true;
      return runProject(tree) === scope.repoId;
    });
  }

  pulseStage(run) {
    const active = (run?.stages ?? []).find((stage) => mapStageStatus(stage?.status) === "active");
    if (typeof active?.kind === "string" && active.kind) {
      const names = { l1_local: "L1 local", l2_critic: "L2 critic", scope_fence: "Scope fence" };
      return Object.hasOwn(names, active.kind) ? names[active.kind] : active.kind;
    }
    const phase = run?.slot?.phase ?? run?.worker?.phase;
    return phase ? String(phase) : "Stage unavailable";
  }

  pulseSubscriptions() {
    const providers = shared("df.telemetry")?.quotas?.providers;
    if (!Array.isArray(providers) || providers.length === 0) return ["Subscriptions unavailable"];
    return providers.map((provider) => {
      const label = String(provider?.label ?? provider?.id ?? "Provider");
      const failed = provider?.status != null && provider.status !== "ok";
      const windows = Array.isArray(provider?.windows) ? provider.windows.filter((win) => Number.isFinite(win?.remPct)) : [];
      if (failed || windows.length === 0) return `${label}: unavailable`;
      const tightest = windows.reduce((best, win) => win.remPct < best.remPct ? win : best, windows[0]);
      return `${label}: ${tightest.label ?? "window"} ${Math.round(tightest.remPct)}%`;
    });
  }

  renderProjectPulse(c) {
    const scope = this.pulseScope();
    const queue = this.pulseQueue(scope);
    const runs = this.pulseRuns(scope);
    const runList = runs ?? [];
    const workerRun = runList.find((runInfo) => this.factoryTab(runInfo, "worker")) ?? null;
    const criticRun = runList.find((runInfo) => this.factoryTab(runInfo, "critic")) ?? null;
    const workerTarget = workerRun ? this.factoryTab(workerRun, "worker") : null;
    const criticTarget = criticRun ? this.factoryTab(criticRun, "critic") : null;
    const action = (id, labelText, onClick) => div()
      .id(id)
      .px(8)
      .py(4)
      .rounded(6)
      .bg(c.raised)
      .border(1)
      .border_color(c.line)
      .text_size(11)
      .text_color(c.accent)
      .cursor_pointer()
      .hover((s) => s.bg(c.hover))
      .on_click(onClick)
      .child(labelText);
    const heading = (text) => div().text_size(10.5).font_weight(600).text_color(c.faint).child(text.toUpperCase());
    const value = (text, color = c.soft) => div().text_size(12).text_color(color).child(text);
    const queueText = queue
      ? `${queue.ready} ready · ${queue.blocked} blocked · ${queue.running} running · ${queue.owner} owner`
      : "Queue unavailable";

    return v_flex()
      .id("project-pulse")
      .flex_1()
      .min_h(0)
      .w_full()
      .px(14)
      .pt(12)
      .pb(28)
      .gap(10)
      .bg(c.bg)
      .overflow_y_scroll()
      .child(
        h_flex().items_center().justify_between().gap(8)
          .child(div().text_size(15).font_weight(600).text_color(c.text).child("Project Pulse"))
          .child(div().px(7).py(2).rounded(5).bg(c.surface).border(1).border_color(c.line).text_size(10.5).text_color(scope.kind === "unknown" ? c.danger : c.dim).child(scope.kind === "portfolio" ? "Portfolio" : scope.label))
      )
      .when(Boolean(this.error), (el) => el.child(value(`Snapshot stale · ${this.error}`, c.danger)))
      .child(
        v_flex().gap(5).p(10).rounded(10).bg(c.card).border(1).border_color(c.line)
          .child(heading("Live run"))
          .when(runList.length === 0, (el) => el.child(value(runs == null ? "Live run unavailable" : "No live run", c.dim)))
          .children(runList.slice(0, 3).map((runInfo) => value(`#${runInfo.taskId} · ${this.pulseStage(runInfo)}`)))
          .when(runList.length > 3, (el) => el.child(value(`+${runList.length - 3} more live`, c.dim)))
      )
      .child(
        v_flex().gap(5).p(10).rounded(10).bg(c.card).border(1).border_color(c.line)
          .child(heading("Queue"))
          .child(value(queueText, queue ? c.soft : c.dim))
      )
      .child(
        v_flex().gap(5).p(10).rounded(10).bg(c.card).border(1).border_color(c.line)
          .child(heading("Subscriptions"))
          .children(this.pulseSubscriptions().map((line) => value(line, line.includes("unavailable") ? c.dim : c.soft)))
      )
      .child(
        h_flex().gap(6).flex_wrap().items_center()
          .child(action("pulse-board", "Board", (_e, cx) => { this.tab = "board"; this.channelFilter = "auto"; cx.notify(); }))
          .child(action("pulse-sessions", "Sessions", (_e, cx) => { this.tab = "sessions"; cx.notify(); }))
          .child(action("pulse-fleet", "Usage", (_e, cx) => { this.tab = "fleet"; cx.notify(); }))
          .when(Boolean(workerTarget), (el) => el.child(action("pulse-worker", "Open worker tab", () => this.openFactoryTab(workerRun, "worker"))))
          .when(Boolean(criticTarget), (el) => el.child(action("pulse-critic", "Open critic tab", () => this.openFactoryTab(criticRun, "critic"))))
      );
  }

  renderMapView(c) {
    const width = this.size?.width ?? 430;
    const isNarrow = !this.expanded && width < 640;
    const wasNarrow = this.wasPulse === true;
    this.wasPulse = isNarrow;
    if (!isNarrow && wasNarrow) this.placed = false;
    const resize = (sz, cx) => {
      const next = { width: sz.width, height: sz.height + 52 };
      const changed = !this.size || this.size.width !== next.width || this.size.height !== next.height;
      this.size = next;
      if (changed) cx.notify();
    };
    if (isNarrow) {
      return v_flex()
        .flex_1()
        .min_h(0)
        .size_full()
        .on_size_change(resize)
        .child(this.renderProjectPulse(c));
    }
    const g = this.buildPipelineData();
    return v_flex()
      .flex_1()
      .min_h(0)
      .size_full()
      .on_size_change(resize)
      .child(this.renderRunStrip(c, g))
      .child(this.renderCanvasDag(c, g));
  }

  renderBoardView(c) {
    const channels = this.snap?.boardExplorer?.channels ?? [];
    const tasks = this.scopedTasks().filter((t) => {
      if (this.stateFilter !== "all" && t.state !== this.stateFilter) return false;
      return true;
    });

    const chip = (id, label, active, onClick) =>
      div().id(id).px(8).py(3).rounded(6).text_size(11.2)
        .bg(active ? c.accentBg : c.surface)
        .border(1).border_color(active ? c.accent : c.line)
        .text_color(active ? c.accent : c.dim)
        .hover((s) => s.bg(c.hover))
        .on_click((_e, cx) => { onClick(); cx.notify(); })
        .child(label);

    return v_flex()
      .id("board-scroll")
      .flex_1()
      .min_h(0)
      .w_full()
      .px(14)
      .pt(14)
      .pb(36)
      .gap(10)
      .bg(c.bg)
      .overflow_y_scroll()
      .child(
        h_flex().gap(6).flex_wrap()
          .child(chip("st-all", "All", this.stateFilter === "all", () => { this.stateFilter = "all"; }))
          .child(chip("st-ready", "Ready", this.stateFilter === "ready", () => { this.stateFilter = "ready"; }))
          .child(chip("st-blocked", "Blocked", this.stateFilter === "blocked", () => { this.stateFilter = "blocked"; }))
          .child(chip("st-waiting", "Waiting", this.stateFilter === "waiting", () => { this.stateFilter = "waiting"; }))
      )
      .child(
        h_flex().gap(6).flex_wrap()
          .child(chip("ch-auto", `Project (${this.activeSpace()?.name ?? "All"})`, this.channelFilter === "auto", () => { this.channelFilter = "auto"; }))
          .child(chip("ch-all", "All projects", this.channelFilter === "all", () => { this.channelFilter = "all"; }))
          .children(channels.map((ch) => chip(`ch-${ch.name}`, ch.name, this.channelFilter === ch.name, () => { this.channelFilter = ch.name; })))
      )
      .when(tasks.length === 0, (el) =>
        el.child(div().p(20).text_size(12.5).text_color(c.dim).child("No tasks matching current project / filter."))
      )
      .children(
        (() => {
          const projOf = (ch) => {
            const s = String(ch ?? "other").toLowerCase();
            if (s.startsWith("darkfactory")) return "darkfactory";
            if (s.startsWith("optimization")) return "optimization";
            if (s.startsWith("music")) return "music-restoration";
            if (s.startsWith("autoresearch")) return "autoresearcher";
            if (s.startsWith("bsu")) return "bsu-cabinet-skill";
            if (s.startsWith("moml")) return "moml-course";
            return s || "other";
          };
          const groups = new Map();
          for (const t of tasks) {
            const k = projOf(t.channel);
            if (!groups.has(k)) groups.set(k, []);
            groups.get(k).push(t);
          }
          const score = (arr) => arr.reduce((acc, t) => acc + (t.state === "claimed" ? 100 : t.state === "blocked" ? 40 : t.state === "ready" ? 10 : 1), 0);
          const sortedGroups = [...groups.entries()].sort((a, b) => score(b[1]) - score(a[1]));
          return sortedGroups.map(([proj, items]) => {
            const cntClaimed = items.filter((t) => t.state === "claimed").length;
            const cntReady = items.filter((t) => t.state === "ready").length;
            const cntBlocked = items.filter((t) => t.state === "blocked").length;
            const cntWaiting = items.filter((t) => t.state === "waiting").length;
            const summary = [
              cntClaimed ? `${cntClaimed} claimed` : null,
              cntReady ? `${cntReady} ready` : null,
              cntBlocked ? `${cntBlocked} blocked` : null,
              cntWaiting ? `${cntWaiting} waiting` : null,
            ].filter(Boolean).join(" · ") || `${items.length} cards`;
            return v_flex()
              .id(`board-grp-${proj}`)
              .gap(6)
              .mb(4)
              .child(
                h_flex().items_center().justify_between().px(4).pt(4)
                  .child(div().text_size(11.5).font_weight(600).text_color(c.text).child(proj.toUpperCase()))
                  .child(div().text_size(10.5).text_color(c.dim).child(summary))
              )
              .children(
                items.slice(0, 15).map((t) => {
                  const stColor = t.state === "ready" ? c.doneText : t.state === "blocked" ? c.danger : c.accent;
                  const stBg = t.state === "ready" ? c.doneBg : t.state === "blocked" ? c.dangerBg : c.accentBg;
                  return v_flex()
                    .id(`board-task-${t.id}`)
                    .p(11)
                    .gap(5)
                    .rounded(10)
                    .bg(c.card)
                    .border(1)
                    .border_color(c.line)
                    .hover((s) => s.border_color(c.dim))
                    .child(
                      h_flex().items_center().justify_between().gap(8)
                        .child(
                          h_flex().items_center().gap(7)
                            .child(div().text_size(11.5).font_weight(600).text_color(c.accent).child(`#${t.id}`))
                            .child(div().px(6).py(1.5).rounded(4).bg(stBg).text_size(10.5).text_color(stColor).child(t.state))
                            .child(div().text_size(10.5).text_color(c.faint).child(t.channel))
                        )
                        .child(
                          h_flex().items_center().gap(5)
                            .child(
                              div()
                                .id(`inspect-board-task-${t.id}`)
                                .px(7).py(3).rounded(6).cursor_pointer()
                                .bg(c.raised).border(1).border_color(c.line)
                                .text_size(10.5).text_color(c.dim)
                                .hover((s) => s.bg(c.hover).text_color(c.text))
                                .on_click(() => this.inspectStage(t.id, "all", t.channel))
                                .child("Inspect ↗")
                            )
                            .child(
                              div()
                                .id(`open-task-${t.id}`)
                                .px(7).py(3).rounded(6).cursor_pointer()
                                .bg(c.raised).border(1).border_color(c.line)
                                .text_size(10.5).text_color(c.soft)
                                .hover((s) => s.bg(c.hover).text_color(c.accent))
                                .on_click(() => this.openTaskTab(t))
                                .child("Card ↗")
                            )
                        )
                    )
                    .child(div().text_size(12.2).text_color(c.text).child(trunc(t.title, 120)));
                })
              );
          });
        })()
      );
  }

  monoFont() {
    return settings()?.font_family || "JetBrains Mono";
  }

  uiTokens(c) {
    const light = isLight();
    return {
      cardBg: light ? "#ffffff" : "#151413",
      tileBg: light ? "#f4f1ec" : "#1e1d1b",
      border: light ? "#00000018" : "#2c2a27",
      track: light ? "#e8e3db" : "#292724",
      barCalm: light ? "#4c7d5e" : "#4a7c5d",
      barWarm: light ? "#8a8177" : "#9c9388",
      netBar: light ? "#4d7c8a" : "#6b93a8",
      netEmpty: light ? "#e3e0da" : "#262523",
      title: light ? "#1c1917" : "#ebe6df",
      hero: light ? "#141210" : "#faf7f2",
    };
  }

  fmtRate(bps) {
    if (bps == null || !Number.isFinite(bps)) return "0 B/s";
    if (bps < 1024) return `${Math.round(bps)} B/s`;
    if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} KiB/s`;
    return `${(bps / (1024 * 1024)).toFixed(1)} MiB/s`;
  }

  renderMetricHeader(c, iconFile, label, valueText) {
    const mono = this.monoFont();
    return h_flex().items_center().justify_between().gap(8)
      .child(
        h_flex().items_center().gap(6).min_w(0)
          .child(svg(`${ASSET}/${iconFile}`).size(13).flex_none().text_color(c.faint))
          .child(div().text_size(11.5).text_color(c.dim).truncate().child(label))
      )
      .child(div().text_size(11.5).font_family(mono).font_weight(500).text_color(c.text).whitespace_nowrap().child(valueText));
  }

  renderSparkline(c, samples, maxVal, barColor, emptyColor, height = 18, bars = 48, minPeak = 1024) {
    const N = bars;
    const raw = Array.isArray(samples) ? samples.slice(-N) : [];
    const pad = Math.max(0, N - raw.length);
    const vals = [...new Array(pad).fill(null), ...raw];
    const peak = maxVal > 0 ? maxVal : Math.max(minPeak, ...raw.filter((v) => typeof v === "number" && v > 0));
    const H = height;
    return h_flex().w_full().h(H).items_end().gap(1.5).children(
      vals.map((v) => {
        const active = typeof v === "number" && v > 0;
        const frac = active ? Math.min(1, v / peak) : 0;
        const px = active ? Math.max(2, Math.round(1.5 + frac * (H - 1.5))) : 1.5;
        return div().flex_1().h(px).rounded(1).bg(active ? barColor : emptyColor);
      })
    );
  }

  renderBar(c, label, valueText, pct, color) {
    const u = this.uiTokens(c);
    const mono = this.monoFont();
    const clamped = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0));
    return v_flex().gap(5)
      .child(
        h_flex().items_center().justify_between().gap(8)
          .child(div().text_size(11.5).text_color(c.soft).truncate().child(label))
          .child(div().text_size(11).font_family(mono).text_color(c.dim).whitespace_nowrap().child(valueText))
      )
      .child(
        div().w_full().h(6).rounded(3).bg(u.track)
          .when(clamped > 0, (el) => el.child(div().h_full().w(`${Math.max(3, Math.round(clamped))}%`).rounded(3).bg(color)))
      );
  }

  wakeWorker(cx) {
    if (this.wakingWorker) return;
    this.wakingWorker = true;
    cx.notify();
    cx.spawn(async (cx2) => {
      try {
        await exec("__DF_WORKER_HOME__/.local/bin/df-wake-worker", [], { on: "cloud-brain", timeout: 12000 });
      } catch {}
      await cx2.sleep(30000);
      this.wakingWorker = false;
      cx2.notify();
    });
  }

  jumpToSpace(spaceName, hostName) {
    const all = spaces();
    const hit =
      all.find((s) => String(s.name ?? "").toLowerCase() === String(spaceName ?? "").toLowerCase() && (!hostName || s.machine === hostName)) ??
      all.find((s) => String(s.name ?? "").toLowerCase() === String(spaceName ?? "").toLowerCase());
    if (hit) run("space.select", { id: hit.id });
  }

  fmtAge(sec) {
    if (!Number.isFinite(sec)) return "—";
    if (sec < 60) return `${Math.round(sec)}s ago`;
    const m = Math.floor(sec / 60);
    if (m < 60) return `${m}m ago`;
    const h = Math.floor(m / 60);
    return `${h}h ${m % 60}m ago`;
  }

  renderSessionCard(c, s, showJump = false) {
    const hasCtx = typeof s.ctxPct === "number";
    const hasCache = typeof s.cachePct === "number";
    const harnessLabel = String(s.harness ?? "agent").toUpperCase();
    return v_flex().p(11).gap(8).rounded(10).bg(c.surface).border(1).border_color(s.warn ? c.accent : c.line)
      .child(
        h_flex().items_center().justify_between().gap(8)
          .child(
            h_flex().items_center().gap(7).min_w(0)
              .child(div().size(7).rounded(4).flex_none().bg(s.warn ? c.accent : s.cacheWarm ? c.done : c.faint))
              .child(div().text_size(12.3).font_weight(600).text_color(c.text).truncate().child(s.role ?? s.space ?? "Agent"))
              .child(div().px(5).py(1).rounded(4).bg(c.raised).text_size(10).text_color(c.dim).child(harnessLabel))
              .when(Boolean(dfSlotBadge(s)), (el) =>
                el.child(
                  div().px(5).py(1).rounded(4).bg(c.accentBg).text_size(10).font_weight(600).text_color(c.accent)
                    .child(dfSlotBadge(s))
                )
              )
              .child(div().text_size(11).text_color(c.soft).truncate().child(s.model ?? "unknown"))
          )
          .child(
            h_flex().items_center().gap(6).flex_none()
              .when(Boolean(dfFmtTps(s.tokPerSec)), (el) =>
                el.child(
                  div().px(6).py(1.5).rounded(5).text_size(10.2)
                    .bg(c.raised).text_color(c.soft)
                    .child(dfFmtTps(s.tokPerSec))
                )
              )
              .child(
                div().px(6).py(1.5).rounded(5).text_size(10.2)
                  .bg(s.warn ? c.accentBg : s.cacheWarm ? c.doneBg : c.raised)
                  .text_color(s.warn ? c.accent : s.cacheWarm ? c.doneText : c.dim)
                  .child(s.cacheWarm ? `warm · ${this.fmtAge(s.ageSec)}` : this.fmtAge(s.ageSec))
              )
              .when(showJump, (el) =>
                el.child(
                  div()
                    .id(`jump-sess-${String(s.id ?? s.space).replace(/[^a-zA-Z0-9_-]/g, "_")}`)
                    .px(7).py(2).rounded(5).bg(c.raised).border(1).border_color(c.line)
                    .text_size(10.4).text_color(c.accent).cursor_pointer()
                    .hover((st) => st.bg(c.hover).border_color(c.accent))
                    .on_click(() => this.jumpToSpace(s.space, s.host))
                    .child(`${s.space} ↗`)
                )
              )
          )
      )
      .when(Boolean(s.title), (el) => el.child(div().text_size(11.2).text_color(c.dim).truncate().child(s.title)))
      .when(hasCtx, (el) =>
        el.child(this.renderBar(c, "Context window", `${s.ctxPct}% (${fmtK(s.totalIn)} / ${fmtK(s.maxCtx)})`, s.ctxPct, s.ctxPct >= 75 ? c.accent : c.done))
      )
      .when(hasCache, (el) =>
        el.child(this.renderBar(c, "Prompt cache hit", `${s.cachePct}%${s.compactions ? ` · ${s.compactions} compactions` : ""}`, s.cachePct, s.cachePct < 50 ? c.accent : c.done))
      )
      .when(!hasCtx, (el) =>
        el.child(
          h_flex().items_center().justify_between().gap(8)
            .child(div().text_size(11).text_color(c.dim).child(s.msgCount != null ? `${s.msgCount} messages · window ${fmtK(s.maxCtx)}` : `window ${fmtK(s.maxCtx)}`))
            .child(div().text_size(10.5).text_color(c.faint).child("CLI does not expose token/cache counters"))
        )
      );
  }

  renderSessionsView(c) {
    const hub = shared("df.telemetry");
    const sessions = hub?.sessions ?? [];
    const sp = this.activeSpace();
    const spName = String(sp?.name ?? "").toLowerCase();
    const activeMatch =
      sessions.find((s) => String(s.space ?? "").toLowerCase() === spName && (!s.host || s.host === sp?.machine)) ??
      sessions.find((s) => String(s.space ?? "").toLowerCase() === spName) ??
      null;

    const section = (title, children) =>
      v_flex().p(13).gap(10).rounded(12).bg(c.card).border(1).border_color(c.line)
        .child(div().text_size(11).font_weight(600).text_color(c.faint).child(title.toUpperCase()))
        .children(children);

    return v_flex()
      .id("sessions-scroll")
      .flex_1()
      .min_h(0)
      .w_full()
      .px(14)
      .pt(14)
      .pb(36)
      .gap(12)
      .bg(c.bg)
      .overflow_y_scroll()
      .when(Array.isArray(hub?.slots) && hub.slots.some((sl) => sl && (sl.active || sl.taskId)), (el) =>
        el.child(
          section(
            `Worker Slots (${(hub?.slots ?? []).filter((sl) => sl?.active).length}/${(hub?.slots ?? []).length} active)`,
            [
              h_flex().gap(6).flex_wrap().children(
                (hub?.slots ?? []).map((sl) => {
                  const badge = dfSlotBadge(sl) ?? String(sl.slot ?? "S?");
                  const tps = dfFmtTps(sl.tokPerSec);
                  const ctxTxt = typeof sl.ctxPct === "number" ? `${Math.round(sl.ctxPct)}%` : null;
                  const meta = [ctxTxt, tps].filter(Boolean).join(" · ");
                  return h_flex()
                    .px(8)
                    .py(4)
                    .gap(6)
                    .items_center()
                    .rounded(7)
                    .bg(sl.active ? c.accentBg : c.surface)
                    .border(1)
                    .border_color(sl.active ? c.accent : c.line)
                    .child(div().size(6).rounded(3).bg(sl.active ? c.done : c.faint))
                    .child(div().text_size(11).font_weight(600).text_color(sl.active ? c.text : c.dim).child(badge))
                    .when(Boolean(meta), (el2) =>
                      el2.child(div().text_size(10.4).text_color(c.dim).child(meta))
                    );
                })
              ),
            ]
          )
        )
      )
      .child(
        section(`Active Space · ${sp?.name ?? "None"}`, activeMatch
          ? [this.renderSessionCard(c, activeMatch, false)]
          : [div().text_size(12).text_color(c.dim).child(`No recent agent session detected in ${sp?.name ?? "this space"} (last 24h). Switch to a space running agy, pi, or devin.`)]
        )
      )
      .child(
        section(`All Fleet Agent Sessions (${sessions.length})`, sessions.length
          ? sessions.map((s) => this.renderSessionCard(c, s, true))
          : [div().text_size(12).text_color(c.dim).child("Waiting for session telemetry from cloud-hub & cloud-worker…")]
        )
      );
  }

  fmtShortDate(ms) {
    if (!Number.isFinite(ms)) return "";
    const d = new Date(ms);
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return `${months[d.getMonth()]} ${d.getDate()}`;
  }

  fmtShortTime(ms) {
    if (!Number.isFinite(ms)) return "";
    const d = new Date(ms);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${hh}:${mm}`;
  }

  parseResetInMs(str) {
    if (!str) return null;
    let total = 0;
    const dm = String(str).match(/(\d+)d/);
    const hm = String(str).match(/(\d+)h/);
    const mm = String(str).match(/(\d+)m/);
    if (dm) total += Number(dm[1]) * 86400000;
    if (hm) total += Number(hm[1]) * 3600000;
    if (mm) total += Number(mm[1]) * 60000;
    return total > 0 ? total : null;
  }

  inferWindowSec(label = "") {
    const s = String(label).toLowerCase();
    if (/month|30d/.test(s)) return 30 * 86400;
    if (/7d|week/.test(s)) return 7 * 86400;
    if (/daily|24h/.test(s)) return 86400;
    const m = s.match(/\b(\d+)h\b/);
    if (m) return Number(m[1]) * 3600;
    return 5 * 3600;
  }

  computeWindowPace(w) {
    const nowMs = Date.now();
    const usedPct = Math.max(0, Math.min(100, Number(w?.usedPct ?? (100 - Number(w?.remPct ?? 100)))));
    const remPct = Math.max(0, Math.min(100, Number(w?.remPct ?? (100 - usedPct))));
    const winSec = Number(w?.windowSec) > 0 ? Number(w.windowSec) : this.inferWindowSec(w?.label);
    const winMs = winSec * 1000;
    let resetAtMs = Number(w?.resetAtMs);
    if (!Number.isFinite(resetAtMs) || resetAtMs <= nowMs) {
      const remMsFallback = this.parseResetInMs(w?.resetIn);
      resetAtMs = remMsFallback ? nowMs + remMsFallback : null;
    }
    const remMs = resetAtMs ? Math.max(0, resetAtMs - nowMs) : null;
    const startMs = resetAtMs ? resetAtMs - winMs : null;
    const elapsedMs = remMs != null ? Math.max(0, winMs - remMs) : null;
    const elapsedFrac = elapsedMs != null && winMs > 0 ? Math.min(0.99, Math.max(0.03, elapsedMs / winMs)) : null;
    const isShort = winSec <= 86400;
    let ratePerDay = null;
    let ratePerHour = null;
    let projectedEndPct = usedPct;
    let hitAtMs = null;
    let msToCap = null;
    if (elapsedMs != null && elapsedMs >= 600000 && usedPct > 0.1) {
      const ratePerMs = usedPct / elapsedMs;
      ratePerDay = ratePerMs * 86400000;
      ratePerHour = ratePerMs * 3600000;
      projectedEndPct = Math.round(ratePerMs * winMs);
      if (usedPct >= 100) {
        msToCap = 0;
        hitAtMs = nowMs;
      } else if (projectedEndPct > 100) {
        msToCap = (100 - usedPct) / ratePerMs;
        hitAtMs = nowMs + msToCap;
      }
    }
    const hitsCap = projectedEndPct > 100 || usedPct >= 100;
    const urgent = hitsCap && (remPct <= 25 || (msToCap != null && msToCap <= 48 * 3600000));
    return {
      usedPct, remPct, winSec, winMs, isShort,
      nowMs, startMs, resetAtMs, remMs, elapsedMs, elapsedFrac,
      ratePerDay, ratePerHour, projectedEndPct,
      hitsCap, urgent, hitAtMs, msToCap,
    };
  }

  renderForecastChart(c, u, mono, { bars, nowIdx, yMax, capValue, capLabel, hitsCap, axisLabels, footerLeft }) {
    const H = 76;
    const safeMax = Math.max(capValue || 100, yMax || 100);
    const capTopPx = Math.max(4, Math.min(H - 6, Math.round((1 - (capValue / safeMax)) * H)));
    const light = isLight();
    const limitLineColor = light ? "#00000036" : "#ffffff30";
    const fcColor = hitsCap ? (light ? "#c7811c88" : "#e9a23b7a") : (light ? "#4c7d5e58" : "#4a7c5d66");
    const fcOverColor = light ? "#c7811cc4" : "#e9a23bb8";
    const nowColor = c.doneText;

    return v_flex().gap(7)
      .child(
        div().relative().w_full().h(H)
          .child(
            div().absolute().left(0).top(capTopPx).w_full().h(1).bg(limitLineColor)
          )
          .when(Boolean(capLabel), (el) =>
            el.child(
              div().absolute().left(2).top(Math.max(0, capTopPx - 12))
                .text_size(9).font_family(mono).text_color(c.faint)
                .child(capLabel)
            )
          )
          .child(
            h_flex().w_full().h(H).items_end().gap(2).children(
              bars.map((b, idx) => {
                const v = Math.max(0, Math.min(safeMax, Number(b.val) || 0));
                const px = v > 0 ? Math.max(2, Math.round((v / safeMax) * (H - 2))) : 1.5;
                let col = u.barCalm;
                if (b.kind === "now") col = nowColor;
                else if (b.kind === "forecast") {
                  if (b.isHit) col = c.accent;
                  else col = v >= capValue ? fcOverColor : fcColor;
                } else if (v <= 0) col = u.track;
                return div().flex_1().h(px).rounded(1.5).bg(col);
              })
            )
          )
      )
      .when(Array.isArray(axisLabels) && axisLabels.length > 0, (el) =>
        el.child(
          h_flex().w_full().px(4).py(3).rounded(5).bg(u.tileBg).items_center().justify_between().gap(4).children(
            axisLabels.map((lbl) =>
              div().text_size(9.5).font_family(mono).text_color(lbl.tone ?? c.faint).whitespace_nowrap().child(lbl.text)
            )
          )
        )
      )
      .child(
        h_flex().items_center().justify_between().gap(8).flex_wrap()
          .child(div().text_size(10).font_family(mono).text_color(c.dim).truncate().child(footerLeft || ""))
          .child(
            h_flex().items_center().gap(9).flex_none()
              .child(
                h_flex().items_center().gap(4)
                  .child(div().w(6).h(6).rounded(2).bg(u.barCalm))
                  .child(div().text_size(9.5).text_color(c.faint).child("Usage"))
              )
              .child(
                h_flex().items_center().gap(4)
                  .child(div().w(6).h(6).rounded(2).bg(hitsCap ? c.accent : fcColor))
                  .child(div().text_size(9.5).text_color(c.faint).child("Forecast"))
              )
              .child(
                h_flex().items_center().gap(4)
                  .child(div().w(8).h(1.5).bg(limitLineColor))
                  .child(div().text_size(9.5).text_color(c.faint).child("Limit"))
              )
          )
      );
  }

  renderTrendsView(c, u, mono, { providers, hub, todayActual, monthActual, effMonthCap, monthProj }) {
    const cleanWin = (lbl = "") =>
      String(lbl)
        .replace(/^(OpenCode|Devin|Codex|Gemini|Claude\/GPT)\s+/i, "")
        .replace(/^Weekly$/i, "7d")
        .replace(/^Monthly$/i, "30d")
        .replace(/^Daily$/i, "Daily")
        .trim();
    const displayLabel = (pr) => (pr.id === "codex" ? "Codex" : pr.id === "antigravity" ? "Antigravity" : pr.id === "devin" ? "Devin" : pr.id === "opencode" ? "OpenCode" : pr.label);
    const primaryWinOf = (pr) => {
      const ws = pr?.windows ?? [];
      if (!ws.length) return null;
      return (
        ws.find((w) => /month|30d/i.test(w.label)) ??
        ws.find((w) => /gemini.*7d/i.test(w.label)) ??
        ws.find((w) => /7d|week/i.test(w.label)) ??
        ws[ws.length - 1]
      );
    };

    const byId = new Map(providers.map((p) => [p.id, p]));
    const tabDefs = [
      { id: "opencode", label: "OpenCode", pr: byId.get("opencode") },
      { id: "devin", label: "Devin", pr: byId.get("devin") },
      { id: "codex", label: "Codex", pr: byId.get("codex") },
      { id: "antigravity", label: "Antigravity", pr: byId.get("antigravity") },
      { id: "cloud", label: "Cloud €", pr: null },
    ].filter((t) => t.id === "cloud" || Boolean(t.pr));

    const activeId = tabDefs.some((t) => t.id === this.trendProvider) ? this.trendProvider : (tabDefs[0]?.id ?? "cloud");
    const activeTab = tabDefs.find((t) => t.id === activeId);

    const pillStrip = h_flex().gap(5).flex_wrap().children(
      tabDefs.map((t) => {
        const on = t.id === activeId;
        const pWin = t.pr ? primaryWinOf(t.pr) : null;
        const pPace = pWin ? this.computeWindowPace(pWin) : null;
        const dotCol = t.id === "cloud"
          ? (monthActual > effMonthCap ? c.danger : u.barCalm)
          : (pPace?.remPct <= 12 ? c.danger : pPace?.urgent ? c.accent : u.barCalm);
        return h_flex()
          .id(`trend-src-${t.id}`)
          .px(8.5).py(4).gap(5).items_center().rounded(6).cursor_pointer()
          .bg(on ? c.raised : u.cardBg)
          .border(1)
          .border_color(on ? c.accent : u.border)
          .hover((s) => s.border_color(on ? c.accent : c.dim))
          .on_click((_e, cx) => {
            this.trendProvider = t.id;
            this.trendWinIdx = -1;
            cx.notify();
          })
          .child(div().size(5.5).rounded(3).flex_none().bg(dotCol))
          .child(div().text_size(10.8).font_weight(on ? 600 : 400).text_color(on ? c.text : c.dim).whitespace_nowrap().child(t.label));
      })
    );

    let mainCard;
    if (activeId === "cloud") {
      const sd = this.snap?.finops?.spendDynamics ?? {};
      const hubSpend = hub?.cloudSpendHistory ?? {};
      const dailyRows = Array.isArray(sd.series) && sd.series.length > 0
        ? sd.series.map((x) => ({ label: x.date, val: Number(x.eur) || 0 }))
        : (Array.isArray(hubSpend.daily) ? hubSpend.daily.map((x) => ({ label: x.date, val: Number(x.eur) || 0 })) : []);
      const now = new Date();
      const dayOfMonth = now.getDate();
      const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
      const avgDay = Number.isFinite(Number(sd.avgDailyEur)) && Number(sd.avgDailyEur) > 0
        ? Number(sd.avgDailyEur)
        : (dayOfMonth > 0 ? monthActual / dayOfMonth : todayActual);
      const projMo = Number.isFinite(Number(sd.projectedMonthEur ?? monthProj))
        ? Number(sd.projectedMonthEur ?? monthProj)
        : avgDay * daysInMonth;
      const pctOfCap = effMonthCap > 0 ? Math.round((monthActual / effMonthCap) * 100) : 0;
      const hitsCap = projMo > effMonthCap;

      const N = 30;
      const nowIdx = Math.max(1, Math.min(N - 2, Math.round(((dayOfMonth - 1) / Math.max(1, daysInMonth - 1)) * (N - 1))));
      const bars = [];
      for (let i = 0; i < N; i++) {
        if (i <= nowIdx) {
          const frac = nowIdx > 0 ? i / nowIdx : 1;
          bars.push({ val: monthActual * frac, kind: i === nowIdx ? "now" : "actual" });
        } else {
          const frac = (i - nowIdx) / Math.max(1, N - 1 - nowIdx);
          const v = monthActual + (projMo - monthActual) * frac;
          bars.push({ val: v, kind: "forecast", isHit: false });
        }
      }
      const yMax = Math.max(effMonthCap * 1.1, projMo * 1.15, 10);
      const monthName = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][now.getMonth()];
      const axisLabels = [
        { text: `${monthName} 1` },
        { text: `Today €${monthActual.toFixed(2)}`, tone: c.doneText },
        { text: `${monthName} ${daysInMonth}` },
      ];
      const statusText = hitsCap
        ? `On pace for €${projMo.toFixed(2)}/mo · exceeds €${effMonthCap.toFixed(2)} credit`
        : `Safe · proj €${projMo.toFixed(2)}/mo · €0 out of pocket`;

      mainCard = v_flex().p(12).gap(10).rounded(10).bg(u.cardBg).border(1).border_color(u.border)
        .child(
          v_flex().gap(3)
            .child(
              h_flex().items_baseline().justify_between().gap(8)
                .child(div().text_size(14.5).font_weight(600).text_color(u.hero).truncate().child(`Month €${monthActual.toFixed(2)} spent`))
                .child(div().text_size(10.5).font_family(mono).text_color(c.faint).whitespace_nowrap().child(`${pctOfCap}% of credit`))
            )
            .child(div().text_size(10.5).text_color(c.dim).truncate().child(`Today €${todayActual.toFixed(2)} · AI Ultra credit €${effMonthCap.toFixed(2)}/mo`))
            .child(div().text_size(10.8).font_weight(500).text_color(hitsCap ? c.accent : c.doneText).truncate().child(statusText))
        )
        .child(this.renderForecastChart(c, u, mono, {
          bars,
          nowIdx,
          yMax,
          capValue: effMonthCap,
          capLabel: `€${effMonthCap.toFixed(0)} cap`,
          hitsCap,
          axisLabels,
          footerLeft: `Avg €${avgDay.toFixed(2)} / day · ${dailyRows.length}d tracked`,
        }));
    } else if (activeTab?.pr) {
      const pr = activeTab.pr;
      const ws = pr.windows ?? [];
      const defaultIdx = Math.max(0, ws.indexOf(primaryWinOf(pr)));
      const selIdx = (this.trendWinIdx >= 0 && this.trendWinIdx < ws.length) ? this.trendWinIdx : defaultIdx;
      const w = ws[selIdx] ?? ws[0];

      if (!w) {
        mainCard = v_flex().p(12).rounded(10).bg(u.cardBg).border(1).border_color(u.border)
          .child(div().text_size(11.5).text_color(c.dim).child("No quota windows available."));
      } else {
        const pace = this.computeWindowPace(w);
        const winTitle = /month|30d/i.test(w.label)
          ? "Monthly"
          : /7d|week/i.test(w.label)
            ? (/claude/i.test(w.label) ? "Claude/GPT 7d" : /gemini/i.test(w.label) ? "Gemini 7d" : "Weekly")
            : /daily/i.test(w.label)
              ? "Daily"
              : w.label;
        const renewTxt = pace.resetAtMs
          ? (pace.isShort
              ? `Resets ${this.fmtShortTime(pace.resetAtMs)} · ${w.resetIn ?? ""}`
              : `Renews ${this.fmtShortDate(pace.resetAtMs)} · ${w.resetIn ?? ""}`)
          : (w.resetIn ? `Resets in ${w.resetIn}` : "Reset time pending");

        let statusTxt = "Idle in current window";
        let statusCol = c.dim;
        if (pace.usedPct >= 100) {
          statusTxt = "Limit reached · waiting for reset";
          statusCol = c.danger;
        } else if (pace.hitsCap && pace.hitAtMs) {
          const hitWhen = pace.isShort || (pace.msToCap != null && pace.msToCap < 20 * 3600000)
            ? `today ~${this.fmtShortTime(pace.hitAtMs)}`
            : this.fmtShortDate(pace.hitAtMs);
          statusTxt = `On pace to hit limit ${hitWhen} (~${Math.min(999, pace.projectedEndPct)}%)`;
          statusCol = pace.remPct <= 12 ? c.danger : c.accent;
        } else if (pace.usedPct > 0.1) {
          statusTxt = `Safe · projected ~${pace.projectedEndPct}% by reset`;
          statusCol = c.doneText;
        }

        const N = 32;
        const elapsedFrac = pace.elapsedFrac ?? 0.5;
        const nowIdx = Math.max(2, Math.min(N - 2, Math.round(elapsedFrac * (N - 1))));
        const pts = Array.isArray(w.points) ? w.points.filter((pt) => Number.isFinite(pt?.ts) && Number.isFinite(pt?.usedPct)) : [];
        const firstPt = pts[0] ?? null;

        const sampleAt = (tMs) => {
          if (pts.length >= 2 && tMs >= pts[0].ts) {
            for (let k = pts.length - 1; k >= 0; k--) {
              if (pts[k].ts <= tMs) return pts[k].usedPct;
            }
          }
          if (firstPt && pace.startMs != null && firstPt.ts > pace.startMs && tMs < firstPt.ts) {
            const f = Math.max(0, Math.min(1, (tMs - pace.startMs) / (firstPt.ts - pace.startMs)));
            return firstPt.usedPct * Math.pow(f, 0.85);
          }
          const frac = pace.startMs != null && pace.nowMs > pace.startMs
            ? Math.max(0, Math.min(1, (tMs - pace.startMs) / (pace.nowMs - pace.startMs)))
            : 1;
          return pace.usedPct * Math.pow(frac, 0.85);
        };

        const bars = [];
        let markedHit = false;
        for (let i = 0; i < N; i++) {
          if (i < nowIdx) {
            const tMs = pace.startMs != null ? pace.startMs + (i / nowIdx) * (pace.nowMs - pace.startMs) : 0;
            bars.push({ val: sampleAt(tMs), kind: "actual" });
          } else if (i === nowIdx) {
            bars.push({ val: pace.usedPct, kind: "now" });
          } else {
            const frac = (i - nowIdx) / Math.max(1, N - 1 - nowIdx);
            const v = pace.usedPct + (pace.projectedEndPct - pace.usedPct) * frac;
            const isHit = pace.hitsCap && !markedHit && v >= 100;
            if (isHit) markedHit = true;
            bars.push({ val: v, kind: "forecast", isHit });
          }
        }
        const yMax = Math.min(300, Math.max(120, Math.ceil(Math.max(pace.usedPct, pace.projectedEndPct, 100) / 50) * 50));

        const axisLabels = [];
        if (pace.startMs) axisLabels.push({ text: pace.isShort ? this.fmtShortTime(pace.startMs) : this.fmtShortDate(pace.startMs) });
        axisLabels.push({ text: "Now", tone: c.doneText });
        if (pace.hitsCap && pace.hitAtMs && pace.msToCap > 0 && (!pace.resetAtMs || pace.hitAtMs < pace.resetAtMs - 1800000)) {
          axisLabels.push({
            text: pace.isShort || pace.msToCap < 20 * 3600000 ? `Hit ${this.fmtShortTime(pace.hitAtMs)}` : `Hit ${this.fmtShortDate(pace.hitAtMs)}`,
            tone: c.accent,
          });
        }
        if (pace.resetAtMs) axisLabels.push({ text: pace.isShort ? this.fmtShortTime(pace.resetAtMs) : this.fmtShortDate(pace.resetAtMs) });

        const avgText = pace.isShort
          ? (pace.ratePerHour != null ? `Avg ${pace.ratePerHour.toFixed(1)}% / hr` : "Collecting samples…")
          : (pace.ratePerDay != null ? `Avg ${pace.ratePerDay.toFixed(1)}% / day` : "Collecting samples…");

        mainCard = v_flex().p(12).gap(10).rounded(10).bg(u.cardBg).border(1).border_color(u.border)
          .when(ws.length > 1, (el) =>
            el.child(
              h_flex().gap(5).flex_wrap().children(
                ws.map((win, idx) => {
                  const active = idx === selIdx;
                  return div()
                    .id(`trend-win-${pr.id}-${idx}`)
                    .px(7).py(2.5).rounded(5).cursor_pointer()
                    .bg(active ? u.tileBg : "#00000000")
                    .border(1)
                    .border_color(active ? c.line : "#00000000")
                    .text_size(10).font_family(mono).font_weight(active ? 600 : 400)
                    .text_color(active ? c.text : c.faint)
                    .hover((s) => s.text_color(c.text))
                    .on_click((_e, cx) => { this.trendWinIdx = idx; cx.notify(); })
                    .child(pr.id === "antigravity" ? win.label : cleanWin(win.label));
                })
              )
            )
          )
          .child(
            v_flex().gap(3)
              .child(
                h_flex().items_baseline().justify_between().gap(8)
                  .child(div().text_size(14.5).font_weight(600).text_color(u.hero).truncate().child(`${winTitle} ${Math.round(pace.usedPct)}% used`))
                  .child(div().text_size(10.5).font_family(mono).text_color(c.faint).whitespace_nowrap().child(`${Math.round(pace.remPct)}% left`))
              )
              .child(div().text_size(10.5).text_color(c.dim).truncate().child(`${displayLabel(pr)} · ${renewTxt}`))
              .child(div().text_size(10.8).font_weight(500).text_color(statusCol).truncate().child(statusTxt))
          )
          .child(this.renderForecastChart(c, u, mono, {
            bars,
            nowIdx,
            yMax,
            capValue: 100,
            capLabel: "100%",
            hitsCap: pace.hitsCap,
            axisLabels,
            footerLeft: avgText,
          }));
      }
    }

    // All-quotas compact pace table (click any row to focus chart above)
    const summaryRows = [];
    for (const t of tabDefs) {
      if (t.id === "cloud") {
        const sd = this.snap?.finops?.spendDynamics ?? {};
        const projMo = Number(sd.projectedMonthEur ?? monthProj);
        const rightTxt = Number.isFinite(projMo) ? `proj €${projMo.toFixed(2)}/mo` : `€${monthActual.toFixed(2)}`;
        summaryRows.push({
          id: "cloud",
          name: "Cloud · Month",
          usedTxt: `€${monthActual.toFixed(2)}`,
          rightTxt,
          tone: Number.isFinite(projMo) && projMo > effMonthCap ? c.accent : c.doneText,
        });
        continue;
      }
      const pw = primaryWinOf(t.pr);
      if (!pw) continue;
      const p = this.computeWindowPace(pw);
      const rightTxt = p.usedPct >= 100
        ? "at limit"
        : p.hitsCap && p.hitAtMs
          ? (p.msToCap != null && p.msToCap < 20 * 3600000 ? `~${this.fmtShortTime(p.hitAtMs)}` : `${this.fmtShortDate(p.hitAtMs)}`)
          : `safe · ~${p.projectedEndPct}%`;
      const tone = p.remPct <= 12 ? c.danger : p.hitsCap ? c.accent : c.doneText;
      summaryRows.push({
        id: t.id,
        name: `${t.label} · ${cleanWin(pw.label)}`,
        usedTxt: `${Math.round(p.usedPct)}%`,
        rightTxt,
        tone,
      });
    }

    const summaryCard = v_flex().p(11).gap(6).rounded(10).bg(u.cardBg).border(1).border_color(u.border)
      .child(div().text_size(10.5).font_weight(500).text_color(c.dim).child("Pace overview"))
      .children(
        summaryRows.map((row) => {
          const sel = row.id === activeId;
          return h_flex()
            .id(`trend-sum-${row.id}`)
            .px(8).py(5).rounded(6).items_center().justify_between().gap(8).cursor_pointer()
            .bg(sel ? u.tileBg : "#00000000")
            .hover((s) => s.bg(u.tileBg))
            .on_click((_e, cx) => {
              this.trendProvider = row.id;
              this.trendWinIdx = -1;
              cx.notify();
            })
            .child(div().flex_1().min_w(0).text_size(10.8).font_weight(sel ? 600 : 400).text_color(sel ? c.text : c.soft).truncate().child(row.name))
            .child(
              h_flex().items_center().gap(8).flex_none()
                .child(div().text_size(10.5).font_family(mono).text_color(c.dim).whitespace_nowrap().child(row.usedTxt))
                .child(div().text_size(10.2).font_family(mono).text_color(row.tone).whitespace_nowrap().child(row.rightTxt))
            );
        })
      );

    return v_flex().gap(12)
      .child(pillStrip)
      .when(Boolean(mainCard), (el) => el.child(mainCard))
      .child(summaryCard);
  }

  renderTasksTelemetryView(c, u, mono, { hub }) {
    const tt = hub?.taskTelemetry ?? {};
    const rawProjects = Array.isArray(tt.projects) ? tt.projects : [];
    const rawTasks = Array.isArray(tt.tasks) ? tt.tasks : [];
    const prefix = this.effectiveProjectPrefix();

    const PORTFOLIO_PROJECTS = new Set(["darkfactory", "optimization", "music-restoration", "autoresearcher", "bsu-cabinet-skill", "moml-course"]);
    const normProj = (ch) => {
      const s = String(ch ?? "").toLowerCase();
      if (s.startsWith("darkfactory")) return "darkfactory";
      if (s.startsWith("optimization")) return "optimization";
      if (s.startsWith("music")) return "music-restoration";
      if (s.startsWith("autoresearch")) return "autoresearcher";
      if (s.startsWith("bsu") || s.startsWith("bgu")) return "bsu-cabinet-skill";
      if (s.startsWith("moml")) return "moml-course";
      return null;
    };
    const prettyProj = (id) => ({
      "darkfactory": "Darkfactory",
      "optimization": "Optimization",
      "music-restoration": "Music Restoration",
      "autoresearcher": "Autoresearcher",
      "bsu-cabinet-skill": "BSU Cabinet",
      "moml-course": "MOML Course",
    }[id] || id);

    // Build fallback title map from live Board snapshot as well
    const boardTitles = new Map();
    const boardByProj = new Map();
    for (const t of this.allTasks()) {
      if (t.id && t.title) boardTitles.set(String(t.id), String(t.title));
      const k = normProj(t.channel);
      if (!k || !PORTFOLIO_PROJECTS.has(k)) continue;
      const cur = boardByProj.get(k) ?? { ready: 0, claimed: 0, blocked: 0, waiting: 0, total: 0 };
      cur.total += 1;
      if (t.state === "ready") cur.ready += 1;
      else if (t.state === "claimed") cur.claimed += 1;
      else if (t.state === "blocked") cur.blocked += 1;
      else if (t.state === "waiting") cur.waiting += 1;
      boardByProj.set(k, cur);
    }

    const projMap = new Map();
    for (const p of rawProjects) {
      projMap.set(p.repoId, { ...p, queue: boardByProj.get(p.repoId) ?? { ready: 0, claimed: 0, blocked: 0, waiting: 0, total: 0 } });
    }
    for (const [k, q] of boardByProj.entries()) {
      if (!projMap.has(k)) {
        projMap.set(k, {
          repoId: k, runs: 0, done: 0, firstPass: 0, hold: 0, firstPassRate: null,
          totalMs: 0, l1Ms: 0, l2Ms: 0, tokensIn: 0, tokensOut: 0, tokensCached: 0,
          queue: q,
        });
      }
    }
    let projects = [...projMap.values()].sort((a, b) => (b.runs - a.runs) || (b.queue.total - a.queue.total));
    if (prefix) projects = projects.filter((p) => p.repoId === prefix || p.repoId.includes(prefix));

    const scopedRaw = prefix
      ? rawTasks.filter((t) => String(t.repoId ?? "").toLowerCase().includes(prefix))
      : rawTasks;

    // Group multiple attempts (ep1, ep2, ...) into ONE card per taskId
    const byTask = new Map();
    for (const a of scopedRaw) {
      const tid = String(a.taskId ?? "");
      if (!tid) continue;
      if (!byTask.has(tid)) {
        byTask.set(tid, {
          taskId: tid,
          repoId: a.repoId || "darkfactory",
          title: a.title || boardTitles.get(tid) || null,
          attempts: [],
        });
      }
      const g = byTask.get(tid);
      if (!g.title && a.title) g.title = a.title;
      g.attempts.push(a);
    }

    const groupedTasks = [...byTask.values()].map((g) => {
      // attempts are already newest-first from telemetry
      const latest = g.attempts[0];
      const totalMs = g.attempts.reduce((s, a) => s + (Number(a.totalMs) || 0), 0);
      const l1Ms = g.attempts.reduce((s, a) => s + (Number(a.l1Ms) || 0), 0);
      const l2Ms = g.attempts.reduce((s, a) => s + (Number(a.l2Ms) || 0), 0);
      const tokensIn = g.attempts.reduce((s, a) => s + (Number(a.tokensIn) || 0), 0);
      const tokensOut = g.attempts.reduce((s, a) => s + (Number(a.tokensOut) || 0), 0);
      const tokensCached = g.attempts.reduce((s, a) => s + (Number(a.tokensCached) || 0), 0);
      return {
        ...g,
        latest,
        outcome: latest.outcome,
        rework: latest.rework ?? 0,
        reason: latest.reason,
        totalMs,
        l1Ms,
        l2Ms,
        codeMs: Math.max(0, totalMs - l1Ms - l2Ms),
        tokensIn,
        tokensOut,
        tokensCached,
        tokensTotal: tokensIn + tokensOut,
      };
    });

    const fmtCompactMs = (ms) => {
      if (!Number.isFinite(ms) || ms <= 0) return "—";
      const s = Math.round(ms / 1000);
      if (s < 60) return `${s}s`;
      const m = Math.floor(s / 60);
      if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
      const h = (ms / 3600000);
      return h >= 10 ? `${Math.round(h)}h` : `${h.toFixed(1)}h`;
    };
    const fmtTok = (n) => {
      if (!Number.isFinite(n) || n <= 0) return "—";
      if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M`;
      if (n >= 1000) return `${Math.round(n / 1000)}k`;
      return String(Math.round(n));
    };
    const humanModel = (m) => {
      const s = String(m ?? "").toLowerCase();
      if (!s) return "—";
      if (s.includes("fusion")) return "Devin Fusion";
      if (s.includes("neon")) return "Gemini 4 Neon";
      if (s.includes("opus")) return "Claude Opus 5.5";
      if (s.includes("sonnet")) return "Claude Sonnet";
      if (s.includes("gpt-5.4") || s.includes("astra")) return "GPT Astra";
      if (s.includes("deepseek")) return "DeepSeek";
      return trunc(m, 18);
    };
    const humanReason = (r) => {
      const s = String(r ?? "");
      if (!s) return null;
      if (s.includes("review_verdict_subject_mismatch")) return "L2 critic omitted subject_digest in JSON";
      if (s.includes("review_verdict_missing")) return "L2 critic broke JSON format";
      if (s.includes("review_panel_incomplete")) return "L2 panel incomplete";
      if (s.includes("scope_fence")) return "Scope fence violation";
      return s.replace(/^review_error:/, "").replace(/_/g, " ");
    };

    const metricTile = (label, heroVal, subVal, heroColor = u.hero) =>
      v_flex()
        .flex_1()
        .min_w(0)
        .p(9)
        .gap(3)
        .rounded(8)
        .bg(u.tileBg)
        .child(div().text_size(9.8).text_color(c.dim).truncate().child(label))
        .child(div().text_size(14).font_weight(600).text_color(heroColor).truncate().child(heroVal))
        .child(div().text_size(9.5).text_color(c.faint).truncate().child(subVal));

    const projectCards = projects.map((p) => {
      const q = p.queue ?? {};
      const qBits = [
        q.claimed ? `${q.claimed} active` : null,
        q.ready ? `${q.ready} ready` : null,
        q.blocked ? `${q.blocked} blocked` : null,
        q.waiting ? `${q.waiting} waiting` : null,
      ].filter(Boolean).join(" · ") || "idle";
      const r1Text = p.firstPassRate != null ? `${Math.round(p.firstPassRate * 100)}% 1st try` : "no runs";
      const holdSub = p.hold > 0 ? `${r1Text} · ${p.hold} hold` : r1Text;
      const timeSub = p.runs > 0 ? `L1 ${fmtCompactMs(p.l1Ms)} · L2 ${fmtCompactMs(p.l2Ms)}` : "—";
      const tokSub = p.tokensOut > 0 ? `${fmtTok(p.tokensOut)} out` : "—";

      return v_flex()
        .id(`tel-proj-${p.repoId}`)
        .p(12).gap(10).rounded(12)
        .bg(u.cardBg).border(1).border_color(u.border)
        .child(
          h_flex().items_center().justify_between().gap(8)
            .child(div().flex_1().min_w(0).text_size(13).font_weight(600).text_color(u.hero).truncate().child(prettyProj(p.repoId)))
            .child(div().text_size(10.2).text_color(q.claimed ? c.accent : c.dim).whitespace_nowrap().child(qBits))
        )
        .child(
          h_flex().gap(6).w_full()
            .child(metricTile("Completed", p.runs > 0 ? `${p.done}/${p.runs}` : "0", holdSub, p.runs > 0 ? u.hero : c.dim))
            .child(metricTile("Total time", fmtCompactMs(p.totalMs), timeSub))
            .child(metricTile("Tokens", fmtTok(p.tokensIn + p.tokensOut), tokSub))
        );
    });

    const showProjTag = !prefix && projects.length > 1;
    const taskCards = groupedTasks.slice(0, 30).map((t) => {
      const ok = t.outcome === "done";
      const hold = t.outcome === "hold" || t.outcome === "blocked" || t.outcome === "fail";
      const dotCol = ok ? c.doneText : hold ? c.danger : c.accent;
      const expanded = this.expandedTaskId === t.taskId;
      const titleText = t.title || `Task #${t.taskId}`;
      const multi = t.attempts.length > 1;
      const reasonText = hold ? humanReason(t.reason) : null;

      const metaPair = (lbl, val) =>
        h_flex().items_center().gap(3)
          .child(div().text_size(9.8).text_color(c.faint).child(lbl))
          .child(div().text_size(10.2).text_color(c.soft).child(val));

      return v_flex()
        .id(`tel-task-${t.taskId}`)
        .rounded(10)
        .bg(u.cardBg)
        .border(1)
        .border_color(expanded ? c.accent : hold ? c.danger : u.border)
        .hover((s) => s.border_color(expanded ? c.accent : c.dim))
        .child(
          v_flex()
            .id(`tel-task-hdr-${t.taskId}`)
            .p(10).gap(6).cursor_pointer()
            .on_click((_e, cx) => {
              this.expandedTaskId = expanded ? null : t.taskId;
              cx.notify();
            })
            .child(
              h_flex().items_center().justify_between().gap(8)
                .child(
                  h_flex().flex_1().min_w(0).items_center().gap(7)
                    .child(div().size(7).rounded(4).bg(dotCol))
                    .child(div().flex_1().min_w(0).text_size(11.8).font_weight(500).text_color(u.hero).truncate().child(titleText))
                )
                .child(
                  h_flex().items_center().gap(5).whitespace_nowrap()
                    .when(multi, (el) =>
                      el.child(div().px(5).py(1).rounded(4).bg(u.tileBg).text_size(9.5).text_color(c.dim).child(`${t.attempts.length}×`))
                    )
                    .child(
                      hold
                        ? div().px(5).py(1).rounded(4).bg(c.dangerBg).text_size(9.5).font_weight(600).text_color(c.danger).child("hold")
                        : div().text_size(10.8).font_weight(500).text_color(c.soft).child(fmtCompactMs(t.totalMs))
                    )
                )
            )
            .child(
              h_flex().items_center().justify_between().gap(8)
                .child(
                  h_flex().items_center().gap(6).min_w(0)
                    .child(div().text_size(10).text_color(c.faint).child(`#${t.taskId}`))
                    .when(showProjTag, (el) => el.child(div().text_size(9.8).text_color(c.dim).truncate().child(prettyProj(t.repoId))))
                )
                .child(
                  h_flex().items_center().gap(9).whitespace_nowrap()
                    .when(t.l1Ms > 0, (el) => el.child(metaPair("L1", fmtCompactMs(t.l1Ms))))
                    .when(t.l2Ms > 0, (el) => el.child(metaPair("L2", fmtCompactMs(t.l2Ms))))
                    .when(t.tokensTotal > 0, (el) => el.child(metaPair("tok", fmtTok(t.tokensTotal))))
                )
            )
            .when(Boolean(reasonText) && !expanded, (el) =>
              el.child(div().text_size(10).text_color(c.danger).truncate().child(reasonText))
            )
        )
        .when(expanded, (el) =>
          el.child(
            v_flex()
              .mx(8).mb(8).p(10).gap(8).rounded(8)
              .bg(u.tileBg)
              .child(div().text_size(11).text_color(c.soft).child(titleText))
              .child(
                h_flex().gap(6).w_full()
                  .child(
                    v_flex().flex_1().min_w(0).gap(2)
                      .child(div().text_size(9.2).text_color(c.faint).child("Code"))
                      .child(div().text_size(11).font_weight(600).text_color(u.hero).child(fmtCompactMs(t.codeMs)))
                  )
                  .child(
                    v_flex().flex_1().min_w(0).gap(2)
                      .child(div().text_size(9.2).text_color(c.faint).child("Tests (L1)"))
                      .child(div().text_size(11).font_weight(600).text_color(t.latest.l1Status === "ok" ? c.doneText : c.soft).child(fmtCompactMs(t.l1Ms)))
                  )
                  .child(
                    v_flex().flex_1().min_w(0).gap(2)
                      .child(div().text_size(9.2).text_color(c.faint).child("Review (L2)"))
                      .child(div().text_size(11).font_weight(600).text_color(t.latest.l2Status === "ok" ? c.doneText : hold ? c.danger : c.soft).child(fmtCompactMs(t.l2Ms)))
                  )
              )
              .child(
                h_flex().items_center().justify_between().gap(8)
                  .child(div().text_size(9.8).text_color(c.dim).truncate().child(`${humanModel(t.latest.workerModel)} · ${humanModel(t.latest.criticModel)}`))
                  .when(t.tokensTotal > 0, (el2) =>
                    el2.child(div().text_size(9.8).text_color(c.faint).whitespace_nowrap().child(`${fmtTok(t.tokensIn)} in · ${fmtTok(t.tokensOut)} out`))
                  )
              )
              .when(multi || Boolean(reasonText), (el2) =>
                el2.child(
                  v_flex().gap(4).pt(4).border_t(1).border_color(u.border)
                    .children(
                      t.attempts.map((a, idx) => {
                        const aOk = a.outcome === "done";
                        const aRsn = humanReason(a.reason);
                        return h_flex().items_center().justify_between().gap(6)
                          .child(
                            div().flex_1().min_w(0).text_size(9.8)
                              .text_color(aOk ? c.doneText : c.danger).truncate()
                              .child(`Attempt ${a.epoch ?? (t.attempts.length - idx)}${aRsn ? ` · ${aRsn}` : aOk ? " · passed" : ` · ${a.outcome}`}`)
                          )
                          .child(div().text_size(9.5).text_color(c.faint).whitespace_nowrap().child(fmtCompactMs(a.totalMs)));
                      })
                    )
                )
              )
              .child(
                h_flex().items_center().justify_end().gap(6).pt(2)
                  .child(
                    div()
                      .id(`tel-open-card-${t.taskId}`)
                      .px(8).py(3).rounded(6).cursor_pointer()
                      .bg(u.cardBg).border(1).border_color(u.border)
                      .text_size(10).text_color(c.dim)
                      .hover((s) => s.text_color(c.text).border_color(c.dim))
                      .on_click(() => this.openTaskTab({ id: t.taskId, channel: t.repoId, title: titleText, state: t.outcome }))
                      .child("Card")
                  )
                  .child(
                    div()
                      .id(`tel-open-log-${t.taskId}`)
                      .px(8).py(3).rounded(6).cursor_pointer()
                      .bg(u.cardBg).border(1).border_color(u.border)
                      .text_size(10).text_color(c.soft)
                      .hover((s) => s.text_color(c.accent).border_color(c.accent))
                      .on_click(() => this.inspectStage(t.taskId, hold && t.latest.l2Status === "fail" ? "l2" : "all", t.repoId))
                      .child("Raw log ↗")
                  )
              )
          )
        );
    });

    return v_flex().gap(14)
      .child(
        v_flex().gap(8)
          .child(
            h_flex().items_center().justify_between().px(2)
              .child(div().text_size(13).font_weight(600).text_color(u.title).child(projects.length === 1 ? "Project" : "Projects"))
              .when(Boolean(tt.stale), (el) => el.child(div().text_size(9.8).text_color(c.faint).child("cached")))
          )
          .children(projectCards.length ? projectCards : [div().text_size(11.5).text_color(c.dim).child("No project telemetry yet.")])
      )
      .child(
        v_flex().gap(7)
          .child(
            h_flex().items_center().justify_between().px(2)
              .child(div().text_size(13).font_weight(600).text_color(u.title).child("Tasks"))
              .child(div().text_size(10).text_color(c.faint).child(String(groupedTasks.length)))
          )
          .children(taskCards.length ? taskCards : [div().text_size(11.5).text_color(c.dim).child("No recorded tasks yet.")])
      );
  }
  renderFleetView(c) {
    const hub = shared("df.telemetry");
    const providers = hub?.quotas?.providers ?? [];
    const liveHosts = hub?.liveHosts ?? null;
    const fallbackHosts = (this.snap?.fleetTelemetry?.hosts ?? []).map((h) => ({
      host: cleanHostName(h.host),
      live: false,
      memPct: h.memPct,
      diskPct: h.diskPct,
      load1m: h.load1m,
    }));
    const hosts = liveHosts && liveHosts.length ? liveHosts : fallbackHosts;
    const vms = this.snap?.finops?.computeVms ?? [];
    const credits = this.snap?.finops?.cloudCredits ?? [];
    const computeQuotas = this.snap?.finops?.computeQuotas ?? [];
    const monthActual = this.snap?.finops?.estimatedMonthCostEur ?? 0;
    const monthProj = this.snap?.finops?.totals?.projectedMonthCostEur;
    const todayActual = vms.reduce((a, v) => a + (Number(v.costTodayEur) || 0), 0);
    const hubMonth = vms.find((v) => v.id === "cloud-bb-hub");
    const workerMonth = vms.find((v) => v.id === "cloud-bb-worker");
    const colab = computeQuotas.find((q) => q.id === "colab_pro_plus");
    const mList = machines();
    const monthlyCapSum = credits.reduce((s, x) => s + (Number(x.monthlyEur ?? x.monthly_eur) || 0), 0);
    const effMonthCap = monthlyCapSum > 0 ? monthlyCapSum : MONTH_LIMIT_EUR;

    const u = this.uiTokens(c);
    const mono = this.monoFont();

    const section = (title, children) =>
      v_flex().gap(9)
        .child(div().px(2).pt(2).text_size(13).font_weight(600).text_color(u.title).child(title))
        .children(children);

    const viewPill = (id, label) => {
      const on = this.usageView === id;
      return div()
        .id(`usage-view-${id}`)
        .px(10).py(4).rounded(6).cursor_pointer()
        .text_size(11).font_weight(on ? 600 : 400)
        .bg(on ? c.raised : "#00000000")
        .text_color(on ? c.text : c.dim)
        .border(1)
        .border_color(on ? c.line : "#00000000")
        .hover((s) => s.text_color(c.text))
        .on_click((_e, cx) => { this.usageView = id; cx.notify(); })
        .child(label);
    };

    const modeBar = h_flex().items_center().justify_between().gap(8)
      .child(
        h_flex().p(2).gap(2).rounded(8).bg(u.cardBg).border(1).border_color(u.border)
          .child(viewPill("overview", "Overview"))
          .child(viewPill("trends", "Trends"))
          .child(viewPill("tasks", "Tasks"))
      )
      .when(this.usageView === "overview", (el) => {
        const projVal = Number(this.snap?.finops?.spendDynamics?.projectedMonthEur ?? monthProj);
        return Number.isFinite(projVal)
          ? el.child(div().text_size(10).font_family(mono).text_color(c.faint).truncate().child(`proj €${projVal.toFixed(2)}/mo`))
          : el;
      });

    if (this.usageView === "trends") {
      return v_flex()
        .id("fleet-scroll")
        .font_family(mono)
        .flex_1()
        .min_h(0)
        .w_full()
        .px(14)
        .pt(12)
        .pb(36)
        .gap(14)
        .bg(c.bg)
        .overflow_y_scroll()
        .child(modeBar)
        .child(this.renderTrendsView(c, u, mono, { providers, hub, todayActual, monthActual, effMonthCap, monthProj }));
    }

    if (this.usageView === "tasks") {
      return v_flex()
        .id("fleet-scroll")
        .font_family(mono)
        .flex_1()
        .min_h(0)
        .w_full()
        .px(14)
        .pt(12)
        .pb(36)
        .gap(14)
        .bg(c.bg)
        .overflow_y_scroll()
        .child(modeBar)
        .child(this.renderTasksTelemetryView(c, u, mono, { hub }));
    }

    const dayPct = (todayActual / DAY_LIMIT_EUR) * 100;

    return v_flex()
      .id("fleet-scroll")
      .font_family(mono)
      .flex_1()
      .min_h(0)
      .w_full()
      .px(14)
      .pt(12)
      .pb(36)
      .gap(16)
      .bg(c.bg)
      .overflow_y_scroll()
      .child(modeBar)
      .child(
        section("Subscriptions", (() => {
          if (!providers.length) {
            return [div().text_size(11.5).text_color(c.dim).child("Loading subscription quotas…")];
          }
          const rank = (lbl = "") => {
            const s = String(lbl).toLowerCase();
            if (/\b\d+h\b|rolling/.test(s)) return 1;
            if (/daily|24h/.test(s)) return 2;
            if (/7d|week/.test(s)) return 3;
            if (/month|30d/.test(s)) return 4;
            return 5;
          };
          const sortWins = (ws) => [...(ws ?? [])].sort((a, b) => rank(a.label) - rank(b.label));
          const cleanWin = (lbl = "") =>
            String(lbl)
              .replace(/^(OpenCode|Devin|Codex|Gemini|Claude\/GPT)\s+/i, "")
              .replace(/^Weekly$/i, "7d")
              .replace(/^Monthly$/i, "30d")
              .replace(/^Daily$/i, "Daily")
              .trim();
          const barCol = (remPct) => (remPct <= 12 ? c.danger : remPct < 35 ? c.accent : u.barCalm);
          const pctCol = (remPct) => (remPct <= 12 ? c.danger : remPct < 35 ? c.accent : u.hero);
          const thinBar = (remPct) => {
            const cl = Math.max(0, Math.min(100, Number.isFinite(remPct) ? remPct : 0));
            return div().w_full().h(6).rounded(3).bg(u.track)
              .when(cl > 0, (el) => el.child(div().h_full().w(`${Math.max(4, Math.round(cl))}%`).rounded(3).bg(barCol(remPct))));
          };
          const displayLabel = (pr) => (pr.id === "codex" ? "Codex Pro" : pr.id === "antigravity" ? "Antigravity Ultra" : pr.label);

          const paceRiskBadge = (pr) => {
            const ws = pr?.windows ?? [];
            const primary = ws.find((w) => /month|30d/i.test(w.label)) ?? ws.find((w) => /7d|week/i.test(w.label)) ?? ws[ws.length - 1];
            if (!primary) return null;
            const pace = this.computeWindowPace(primary);
            if (!pace.urgent || !pace.hitAtMs) return null;
            const txt = pace.usedPct >= 100
              ? "cap"
              : (pace.msToCap != null && pace.msToCap < 20 * 3600000
                  ? `~${this.fmtShortTime(pace.hitAtMs)}`
                  : `${this.fmtShortDate(pace.hitAtMs)}`);
            return div()
              .id(`pace-jump-${pr.id}`)
              .px(5).py(1).rounded(4).cursor_pointer()
              .bg(pace.remPct <= 12 ? c.dangerBg : c.accentBg)
              .text_size(9.5).font_family(mono)
              .text_color(pace.remPct <= 12 ? c.danger : c.accent)
              .whitespace_nowrap()
              .on_click((_e, cx) => {
                this.trendProvider = pr.id;
                this.trendWinIdx = -1;
                this.usageView = "trends";
                cx.notify();
              })
              .child(txt);
          };

          const cardHeader = (pr) => {
            const risk = pr.status === "ok" ? paceRiskBadge(pr) : null;
            return h_flex().items_center().justify_between().gap(6)
              .child(div().text_size(12).font_weight(500).text_color(u.title).truncate().child(displayLabel(pr)))
              .when(pr.status !== "ok", (el) =>
                el.child(
                  div().text_size(10)
                    .text_color(pr.status === "http_403" ? c.accent : c.dim)
                    .whitespace_nowrap()
                    .child(pr.status === "http_403" ? "no active Go plan" : pr.status)
                )
              )
              .when(Boolean(risk), (el) => el.child(risk));
          };

          const renderTile = (w) => {
            const pct = Math.round(w.remPct);
            return v_flex().flex_1().min_w(0).p(8.5).gap(5).rounded(7).bg(u.tileBg)
              .child(
                h_flex().items_center().justify_between().gap(4)
                  .child(div().text_size(10).font_weight(500).text_color(c.dim).truncate().child(cleanWin(w.label)))
                  .when(Boolean(w.resetIn), (el) =>
                    el.child(div().text_size(10).font_family(mono).text_color(c.faint).whitespace_nowrap().child(w.resetIn))
                  )
              )
              .child(div().text_size(15.5).font_family(mono).font_weight(600).text_color(pctCol(w.remPct)).child(`${pct}%`))
              .child(thinBar(w.remPct));
          };

          const renderAgyCard = (pr) => {
            const sorted = sortWins(pr.windows);
            const groups = [
              { title: "Gemini", items: sorted.filter((w) => /^Gemini\b/i.test(w.label)) },
              { title: "Claude / GPT", items: sorted.filter((w) => !/^Gemini\b/i.test(w.label)) },
            ].filter((g) => g.items.length > 0);
            return v_flex().p(11).gap(8).rounded(10).bg(u.cardBg).border(1).border_color(u.border)
              .child(cardHeader(pr))
              .when(groups.length > 0, (el) =>
                el.child(
                  h_flex().gap(7).children(
                    groups.map((g) =>
                      v_flex().flex_1().min_w(0).p(9).gap(8).rounded(7).bg(u.tileBg)
                        .child(div().text_size(10).font_weight(500).text_color(c.dim).child(g.title))
                        .children(
                          g.items.map((w) =>
                            v_flex().gap(4)
                              .child(
                                h_flex().items_baseline().justify_between().gap(4)
                                  .child(
                                    h_flex().items_baseline().gap(4).min_w(0)
                                      .child(div().text_size(11).text_color(c.soft).child(cleanWin(w.label)))
                                      .when(Boolean(w.resetIn), (e2) =>
                                        e2.child(div().text_size(10).font_family(mono).text_color(c.faint).truncate().child(w.resetIn))
                                      )
                                  )
                                  .child(div().text_size(12.5).font_family(mono).font_weight(600).text_color(pctCol(w.remPct)).whitespace_nowrap().child(`${Math.round(w.remPct)}%`))
                              )
                              .child(thinBar(w.remPct))
                          )
                        )
                    )
                  )
                )
              );
          };

          const renderTilesCard = (pr, extraStyle) => {
            const sorted = sortWins(pr.windows);
            const card = v_flex().min_w(0).p(11).gap(8).rounded(10).bg(u.cardBg).border(1).border_color(u.border)
              .child(cardHeader(pr))
              .when(sorted.length > 0, (el) =>
                el.child(h_flex().gap(6).children(sorted.map((w) => renderTile(w))))
              );
            return extraStyle ? extraStyle(card) : card;
          };

          const byId = new Map(providers.map((p) => [p.id, p]));
          const rows = [];
          const used = new Set();

          const agy = byId.get("antigravity");
          if (agy) { rows.push(renderAgyCard(agy)); used.add("antigravity"); }

          const devin = byId.get("devin");
          const codex = byId.get("codex");
          if (devin && codex) {
            rows.push(
              h_flex().gap(8)
                .child(renderTilesCard(devin, (el) => el.w("63%")))
                .child(renderTilesCard(codex, (el) => el.flex_1()))
            );
            used.add("devin");
            used.add("codex");
          } else {
            if (devin) { rows.push(renderTilesCard(devin)); used.add("devin"); }
            if (codex) { rows.push(renderTilesCard(codex)); used.add("codex"); }
          }

          for (const pr of providers) {
            if (used.has(pr.id)) continue;
            rows.push(renderTilesCard(pr));
          }
          return rows;
        })())
      )
      .child(
        section("Cloud", (() => {
          const fmtHrs = (mins) => {
            const m = Number(mins) || 0;
            return m < 60 ? `${Math.round(m)}m` : `${(m / 60).toFixed(1)}h`;
          };
          const fmtExp = (iso) => {
            if (!iso) return "";
            const m = String(iso).match(/^(\d{4})-(\d{2})/);
            if (!m) return String(iso);
            const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
            const mo = names[Number(m[2]) - 1] || m[2];
            return `${mo} '${m[1].slice(2)}`;
          };
          const hasBackendDraw = credits.some((x) => typeof x.usedMonthEur === "number");
          let uncov = hasBackendDraw ? 0 : Math.max(0, monthActual);
          const effMonthPct = Math.min(100, Math.max(0, (monthActual / effMonthCap) * 100));
          const effDayPct = Math.min(100, Math.max(0, dayPct));
          const spendCol = (pct) => (pct >= 80 ? c.danger : pct >= 50 ? c.accent : u.barCalm);

          const miniBar = (pct, col) => {
            const cl = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0));
            return div().w_full().h(6).rounded(3).bg(u.track)
              .when(cl > 0, (el) => el.child(div().h_full().w(`${Math.max(4, Math.round(cl))}%`).rounded(3).bg(col)));
          };

          const kpiTile = (title, rightHint, rightHintColor, bigVal, subCap, pct) =>
            v_flex().flex_1().min_w(0).p(11).gap(6).rounded(10).bg(u.cardBg).border(1).border_color(u.border)
              .child(
                h_flex().items_center().justify_between().gap(4)
                  .child(div().text_size(10.5).font_weight(500).text_color(c.dim).truncate().child(title))
                  .when(Boolean(rightHint), (el) => el.child(div().text_size(10).font_family(mono).text_color(rightHintColor ?? c.faint).whitespace_nowrap().child(rightHint)))
              )
              .child(
                h_flex().items_baseline().gap(5).min_w(0)
                  .child(div().text_size(15.5).font_family(mono).font_weight(600).text_color(u.hero).whitespace_nowrap().child(bigVal))
                  .child(div().text_size(10.5).font_family(mono).text_color(c.faint).truncate().child(subCap))
              )
              .child(miniBar(pct, spendCol(pct)));

          const vmTile = (name, vm) =>
            v_flex().flex_1().min_w(0).px(11).py(9).gap(4).rounded(10).bg(u.cardBg).border(1).border_color(u.border)
              .child(
                h_flex().items_center().justify_between().gap(4)
                  .child(div().text_size(11).font_weight(500).text_color(c.soft).truncate().child(name))
                  .child(div().text_size(10.5).font_family(mono).text_color(c.faint).whitespace_nowrap().child(fmtHrs(vm?.runningMinutesMonth)))
              )
              .child(
                h_flex().items_baseline().justify_between().gap(4)
                  .child(div().text_size(13.5).font_family(mono).font_weight(600).text_color(u.hero).whitespace_nowrap().child(`€${(vm?.costMonthEur ?? 0).toFixed(2)}`))
                  .child(div().text_size(10).font_family(mono).text_color(c.faint).truncate().child(`today €${(vm?.costTodayEur ?? 0).toFixed(2)}`))
              );

          const creditRows = credits.map((cr) => {
            const total = Number(cr.totalEur ?? cr.total_eur);
            const monthly = Number(cr.monthlyEur ?? cr.monthly_eur);
            const isMonthly = Number.isFinite(monthly) && monthly > 0;
            const cap = Number.isFinite(total) && total > 0 ? total : (isMonthly ? monthly : null);
            const rawRem = Number(cr.remainingEur ?? cr.remaining_eur);
            let rem = Number.isFinite(rawRem) ? rawRem : (cap ?? 0);
            if (!hasBackendDraw && uncov > 0) {
              if (isMonthly) {
                const usedMo = Math.min(rem, uncov);
                rem = Math.max(0, rem - usedMo);
                uncov = Math.max(0, uncov - usedMo);
              } else if (Number.isFinite(total) && total > 0 && monthActual > monthlyCapSum) {
                const overflow = Math.max(0, monthActual - monthlyCapSum);
                const usedMo = Math.min(rem, overflow);
                rem = Math.max(0, rem - usedMo);
              }
            }
            const pct = cap ? Math.min(100, Math.max(0, (rem / cap) * 100)) : 100;
            const col = pct <= 12 ? c.danger : pct < 35 ? c.accent : u.barCalm;
            const shortLabel = isMonthly
              ? cr.label.replace(/Google AI Ultra Cloud Credit/i, "AI Ultra")
              : cr.label.replace(/GCP Welcome Credit/i, "GCP Welcome");
            const unit = isMonthly
              ? `€${rem.toFixed(2)} / €${monthly.toFixed(2)} · mo`
              : Number.isFinite(total) && total > 0
                ? `€${rem.toFixed(2)}${cr.expires ? ` · ${fmtExp(cr.expires)}` : ""}`
                : `€${rem.toFixed(2)}`;
            return { sortKey: isMonthly ? 0 : 1, el: this.renderBar(c, shortLabel, unit, pct, col) };
          }).sort((a, b) => a.sortKey - b.sortKey).map((x) => x.el);

          const quotaCell = (label, value, tone) =>
            h_flex().flex_1().min_w(0).items_center().justify_between().gap(6).px(8).py(5).rounded(6).bg(u.track)
              .child(div().text_size(10.5).text_color(c.soft).truncate().child(label))
              .child(div().text_size(10.5).font_family(mono).text_color(tone ?? u.hero).whitespace_nowrap().child(value));

          const quotaTone = (rem, tot) => {
            const pct = tot > 0 ? (rem / tot) * 100 : 100;
            return pct <= 12 ? c.danger : pct < 35 ? c.accent : u.hero;
          };

          const quotaItems = [];
          if (colab) {
            const tot = Math.round(Number(colab.totalUnits ?? 1006));
            const rem = Math.max(0, tot - Math.round(Number(colab.usedUnits ?? 0)));
            quotaItems.push(quotaCell("Colab GPU", `${rem} CU`, quotaTone(rem, tot)));
          }
          const cloudBuild = computeQuotas.find((q) => /cloud_build/i.test(String(q.id ?? "")));
          if (cloudBuild) {
            const tot = Math.round(Number(cloudBuild.totalUnits ?? 120));
            const rem = Math.max(0, tot - Math.round(Number(cloudBuild.usedUnits ?? 0)));
            quotaItems.push(quotaCell("Cloud Build", `${rem}m / d`, quotaTone(rem, tot)));
          }
          const jules = computeQuotas.find((q) => /jules/i.test(String(q.id ?? "")));
          if (jules) {
            const tot = Math.round(Number(jules.totalUnits ?? 60));
            const rem = Math.max(0, tot - Math.round(Number(jules.usedUnits ?? 0)));
            quotaItems.push(quotaCell("Jules", `${rem} / d`, quotaTone(rem, tot)));
          }
          const gdrive = computeQuotas.find((q) => /gdrive/i.test(String(q.id ?? "")));
          if (gdrive) {
            const tot = Math.round(Number(gdrive.totalUnits ?? 20));
            const usedGib = Math.round(Number(gdrive.usedUnits ?? 0) * 1024);
            const val = usedGib >= 1024 ? `${(usedGib / 1024).toFixed(1)}T / ${tot}T` : `${usedGib}G / ${tot}T`;
            quotaItems.push(quotaCell("Drive", val, c.soft));
          }
          const quotaRows = [];
          for (let i = 0; i < quotaItems.length; i += 2) {
            const row = h_flex().gap(6).child(quotaItems[i]);
            if (quotaItems[i + 1]) row.child(quotaItems[i + 1]);
            quotaRows.push(row);
          }

          return [
            h_flex().gap(8)
              .child(kpiTile("Today", null, null, `€${todayActual.toFixed(2)}`, `/ €${DAY_LIMIT_EUR.toFixed(2)}`, effDayPct))
              .child(kpiTile("Month", monthActual <= effMonthCap ? "€0 pocket" : null, c.doneText, `€${monthActual.toFixed(2)}`, `/ €${effMonthCap.toFixed(2)}`, effMonthPct)),
            h_flex().gap(8)
              .child(vmTile("cloud-hub", hubMonth))
              .child(vmTile("cloud-worker", workerMonth)),
            v_flex().p(11).gap(9).rounded(10).bg(u.cardBg).border(1).border_color(u.border)
              .child(div().text_size(10.5).font_weight(500).text_color(c.dim).child("Credits"))
              .children(creditRows)
              .when(quotaRows.length > 0, (el) => el
                .child(div().w_full().h(1).bg(u.border).my(1))
                .child(div().text_size(10.5).font_weight(500).text_color(c.dim).child("Quotas"))
                .children(quotaRows)),
          ];
        })())
      )
      .child(
        section("Machines", hosts.length ? hosts.map((h) => {
          const nice = cleanHostName(h.host);
          const m = mList.find((x) => x.name === nice || x.name === h.host);
          const isOnline = h.live || m?.layout === "ready";
          const isSleepingWorker = !h.live && nice === "cloud-worker";
          const statusTxt = h.live
            ? ""
            : isSleepingWorker
              ? (this.wakingWorker ? "waking…" : "sleeping")
              : "standby";
          const subParts = [];
          if (h.uptimeText) subParts.push(`up ${h.uptimeText}`);
          if (h.loadAvg) subParts.push(`load ${h.loadAvg}`);
          else if (h.load1m != null) subParts.push(`load ${Number(h.load1m).toFixed(2)}`);
          const subLine = subParts.join(" · ");
          const coresLabel = h.cores ? `CPU · ${h.cores} ${h.cores === 1 ? "core" : "cores"}` : "CPU";
          const cpuValTxt = h.cpuPct != null ? (h.cpuPct < 10 ? `${Number(h.cpuPct).toFixed(1)}%` : `${Math.round(h.cpuPct)}%`) : "—";
          const ramLabel = h.memUsedGb != null && h.memTotalGb != null
            ? `RAM · ${h.memUsedGb.toFixed(1)} GiB / ${h.memTotalGb.toFixed(1)} GiB`
            : "RAM";
          const diskLabel = h.diskUsedGb != null && h.diskTotalGb != null
            ? `Disk · ${h.diskUsedGb.toFixed(1)} GiB / ${h.diskTotalGb.toFixed(1)} GiB`
            : "Disk";
          const hist = h.history ?? {};
          const cpuSeries = Array.isArray(hist.cpu) && hist.cpu.length ? hist.cpu : (h.cpuPct != null ? [h.cpuPct] : []);
          const ramSeries = Array.isArray(hist.ram) && hist.ram.length ? hist.ram : (h.memPct != null ? [h.memPct] : []);
          const rxSeries = Array.isArray(hist.rx) && hist.rx.length ? hist.rx : (h.rxBps != null ? [h.rxBps] : []);
          const txSeries = Array.isArray(hist.tx) && hist.tx.length ? hist.tx : (h.txBps != null ? [h.txBps] : []);
          const cpuCol = h.cpuPct > 85 ? c.danger : h.cpuPct > 60 ? c.accent : u.barWarm;
          const ramCol = h.memPct > 80 ? c.danger : u.barWarm;
          const diskCol = h.diskPct > 80 ? c.danger : u.barWarm;
          const diskPctClamped = Math.max(0, Math.min(100, Number.isFinite(h.diskPct) ? h.diskPct : 0));

          return v_flex().p(12).gap(9).rounded(10).bg(u.cardBg).border(1).border_color(u.border)
            .child(
              v_flex().gap(2)
                .child(
                  h_flex().items_center().justify_between().gap(8)
                    .child(
                      h_flex().items_center().gap(6).min_w(0)
                        .child(div().size(6.5).rounded(4).flex_none().bg(isOnline ? c.doneText : this.wakingWorker && isSleepingWorker ? c.accent : c.faint))
                        .child(div().text_size(12).font_weight(500).text_color(u.title).child(nice))
                    )
                    .child(
                      h_flex().items_center().gap(8).flex_none()
                        .when(Boolean(statusTxt), (el) =>
                          el.child(div().text_size(10.5).text_color(this.wakingWorker && isSleepingWorker ? c.accent : c.faint).child(statusTxt))
                        )
                        .when(isSleepingWorker && !this.wakingWorker, (el) =>
                          el.child(
                            div()
                              .id("wake-cloud-worker")
                              .px(8)
                              .py(2)
                              .rounded(6)
                              .bg(u.tileBg)
                              .border(1)
                              .border_color(u.border)
                              .text_size(10.5)
                              .text_color(c.accent)
                              .hover((s) => s.bg(c.hover).border_color(c.accent))
                              .on_click((_e, cx) => this.wakeWorker(cx))
                              .child("Wake")
                          )
                        )
                    )
                )
                .when(Boolean(subLine), (el) =>
                  el.child(div().text_size(10).font_family(mono).text_color(c.faint).truncate().child(subLine))
                )
            )
            .when(h.cpuPct != null, (el) =>
              el.child(
                v_flex().gap(4)
                  .child(this.renderMetricHeader(c, "cpu.svg", coresLabel, cpuValTxt))
                  .child(this.renderSparkline(c, cpuSeries, 100, cpuCol, u.track))
              )
            )
            .when(h.memPct != null, (el) =>
              el.child(
                v_flex().gap(4)
                  .child(this.renderMetricHeader(c, "ram.svg", ramLabel, `${Math.round(h.memPct)}%`))
                  .child(this.renderSparkline(c, ramSeries, 100, ramCol, u.track))
              )
            )
            .when(h.rxBps != null, (el) =>
              el.child(
                v_flex().gap(4)
                  .child(this.renderMetricHeader(c, "arrow-down.svg", "Download", this.fmtRate(h.rxBps)))
                  .child(this.renderSparkline(c, rxSeries, 0, u.netBar, u.netEmpty))
              )
            )
            .when(h.txBps != null, (el) =>
              el.child(
                v_flex().gap(4)
                  .child(this.renderMetricHeader(c, "arrow-up.svg", "Upload", this.fmtRate(h.txBps)))
                  .child(this.renderSparkline(c, txSeries, 0, u.netBar, u.netEmpty))
              )
            )
            .when(h.diskPct != null, (el) =>
              el.child(
                v_flex().gap(5)
                  .child(this.renderMetricHeader(c, "disk.svg", diskLabel, `${Math.round(h.diskPct)}%`))
                  .child(
                    div().w_full().h(6).rounded(3).bg(u.track)
                      .when(diskPctClamped > 0, (el2) =>
                        el2.child(div().h_full().w(`${Math.max(4, Math.round(diskPctClamped))}%`).rounded(3).bg(diskCol))
                      )
                  )
              )
            );
        }) : [div().text_size(11.5).text_color(c.dim).child("Waiting for live host probe…")])
      );
  }
  render() {
    this.syncRequestedTab();
    const c = palette();
    const sp = this.activeSpace();
    const running = (this.snap?.running ?? []).length;
    const queued = this.scopedTasks().filter((t) => t.state === "ready").length;
    const pulseMode = this.tab === "map" && !this.expanded && (this.size?.width ?? 430) < 640;

    const seg = (id, label) => {
      const on = this.tab === id;
      return div()
        .id(`seg-${id}`)
        .px(9)
        .py(4)
        .rounded(6)
        .text_size(11.5)
        .font_weight(on ? 600 : 400)
        .bg(on ? c.raised : c.surface)
        .text_color(on ? c.text : c.dim)
        .border(1)
        .border_color(on ? c.line : c.surface)
        .hover((s) => s.text_color(c.text))
        .on_click((_e, cx) => { this.tab = id; cx.notify(); })
        .child(label);
    };

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(c.bg)
      .border_l(1)
      .border_color(c.line)
      .child(
        h_flex()
          .h(52)
          .flex_none()
          .px(14)
          .gap(10)
          .items_center()
          .justify_between()
          .bg(c.bg)
          .border_b(1)
          .border_color(c.line)
          .child(
            h_flex().items_center().gap(9).min_w(0)
              .child(svg(`${ASSET}/mark.svg`).size(20).text_color(c.accent))
              .child(
                v_flex().min_w(0)
                  .child(div().text_size(13.2).font_weight(600).text_color(c.text).truncate().child(sp?.name ?? "Darkfactory"))
                  .when(Boolean(this.error), (el) =>
                    el.child(div().text_size(10.5).text_color(c.danger).truncate().whitespace_nowrap().child(this.error))
                  )
              )
          )
          .child(
            h_flex().items_center().gap(4)
              .when(!pulseMode, (el) => el.child(h_flex().p(2).gap(2).rounded(8).bg(c.surface).border(1).border_color(c.line).child(seg("map", "Map")).child(seg("board", "Board")).child(seg("sessions", "Sessions")).child(seg("fleet", "Usage"))))
              .child(
                div()
                  .id("toggle-expand")
                  .size(28)
                  .ml(4)
                  .flex()
                  .items_center()
                  .justify_center()
                  .rounded(7)
                  .border(1)
                  .border_color(c.line)
                  .bg(c.surface)
                  .text_color(c.dim)
                  .hover((s) => s.bg(c.hover).text_color(c.text))
                  .on_click(() => this.toggleExpand())
                  .child(svg(`${ASSET}/${this.expanded ? "collapse" : "expand"}.svg`).size(13.5))
              )
          )
      )
      .child(this.tab === "map" ? this.renderMapView(c) : this.tab === "board" ? this.renderBoardView(c) : this.tab === "sessions" ? this.renderSessionsView(c) : this.renderFleetView(c));
  }
}
