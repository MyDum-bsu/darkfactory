import { View, div, svg, PathBuilder } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { checking, exec, focused, machines, notify, props, run, settings, setShared, shared, spaces } from "herdr";
import { PROJECTS, validTask, lodForZoom, buildBreadcrumbs } from "./workspace.js";

const MOD = "factory-map";
const ASSET = `mods/${MOD}`;
const TAB_NAME = "Factory Map";
const SNAPSHOT_URL = "__DF_SNAPSHOT_URL__";
const POLL_MS = 10000;
const WORKER_USAGE_FRESH_MS = 120_000; // GCE telemetry is polled once per minute.
const DOT = 24;
const CARD_W = 304;
const CARD_H = 128;
const MONTH_LIMIT_EUR = 35.0;
const DAY_LIMIT_EUR = 2.0;
const NEEDS_YOU_MAX_SELECTIONS = 20;
const NEEDS_YOU_TASK_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const NEEDS_YOU_QUESTION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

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

function finopsProvenanceBadge(prov) {
  if (!prov || typeof prov !== "object") return null;
  const source = typeof prov.source === "string"
    ? prov.source
    : (typeof prov.provenanceSource === "string" ? prov.provenanceSource : null);
  const verifiedAt = typeof prov.verified_at === "string"
    ? prov.verified_at
    : (typeof prov.verifiedAt === "string" ? prov.verifiedAt : null);
  if (source === "bigquery_live") return { label: "BQ Live", tone: "done" };
  if (source === "vm_uptime_estimate") return { label: "VM est.", tone: "dim" };
  if (source === "metered_api_log") return { label: "API log", tone: "dim" };
  if (source === "manual_snapshot") {
    const day = verifiedAt ? String(verifiedAt).match(/^(\d{4}-\d{2}-\d{2})/) : null;
    return day
      ? { label: `Snapshot ${day[1]}`, tone: "dim" }
      : { label: "Snapshot undated", tone: "accent" };
  }
  return null;
}


function trunc(s, n) {
  const str = String(s ?? "");
  return str.length > n ? `${str.slice(0, n - 1)}…` : str;
}

function fmtMsExact(ms) {
  if (!Number.isFinite(ms)) return "unavailable";
  if (ms === 0) return "0ms";
  return fmtMs(ms);
}

function safeLogText(value, limit = 8192) {
  return String(value ?? "")
    .replace(/\u001b(?:\][^\u0007]*(?:\u0007|\u001b\\)|\[[0-?]*[ -/]*[@-~])/g, "")
    .replace(/[\u0000-\u0008\u000b-\u000d\u000e-\u001f\u007f\u0080-\u009f]/g, "")
    .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/gi, "[REDACTED]")
    .split("\n")
    .map((line) => /(?:authorization|cookie|token|secret|password|passwd|credential|api[_-]?key|access[_-]?key(?:[_-]?id)?|private[_-]?key)["']?\s*[:=]|--(?:token|password|api-key)\s/i.test(line) ? "[REDACTED]" : line)
    .join("\n")
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+|(?:sk-|gh[pousr]_|github_pat_|AIza|ya29\.|xox[baprs]-|AKIA|ASIA)[A-Za-z\d._-]{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|:\/\/[^\s/@]+:[^\s/@]+@/gi, "[REDACTED]")
    .replace(/^[A-Za-z0-9+/=]{32,}\s*$/gm, (line) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})\s*$/i.test(line) ? line : "[REDACTED]")
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, "[redacted-email]")
    .replace(/[a-z0-9._%+-]+%40[a-z0-9.-]+\.[a-z]{2,}/gi, "[redacted-email]")
    .replace(/\/(?:home|users)\/[\w.-]+/gi, "[redacted-home]")
    .slice(0, limit);
}


function exactNeedsYouOption(option) {
  return typeof option === "string" && option.length > 0 &&
    !/[\u0000-\u001f\u007f-\u009f]/.test(option) &&
    safeLogText(option, option.length) === option;
}

function execResultCode(result) {
  return result && typeof result === "object" && Number.isFinite(result.code) ? result.code : null;
}

function cleanHostName(name) {
  if (name === "cloud-bb-hub") return "cloud-hub";
  if (name === "cloud-bb-worker") return "cloud-worker";
  return name ?? "host";
}

function channelRoot(value) {
  const root = String(value ?? "").trim().toLowerCase().split("/")[0].trim();
  return root || null;
}

const repoIdOf = (value) => {
  const raw = typeof value === "string" ? value.trim() : "";
  const id = raw === "aro-discovery" ? "autoresearcher" : raw;
  return Object.hasOwn(PROJECTS, id) ? id : null;
};
const explicitRepo = (value) => {
  if (value == null) return { present: false, valid: false, repo: null };
  const repo = repoIdOf(value);
  return { present: true, valid: Boolean(repo), repo };
};
const projectBySpace = new Map([
  ["mo tracker", "optimization"],
  ["optimization", "optimization"],
  ["darkfactory", "darkfactory"],
  ["autoresearcher", "autoresearcher"],
  ["music restoration", "music-restoration"],
  ["bsu cabinet", "bsu-cabinet-skill"],
  ["moml course", "moml-course"],
]);
const spaceProject = (space) => {
  const explicit = explicitRepo(space?.repo_id ?? space?.repoId);
  if (explicit.present) return explicit.repo;
  return projectBySpace.get(String(space?.name ?? "").trim().toLowerCase()) ?? null;
};

function runProject(tree) {
  const slot = explicitRepo(tree?.slot?.repo_id ?? tree?.slot?.repoId);
  const owner = explicitRepo(tree?.repoId ?? tree?.repo_id);
  if ((slot.present && !slot.valid) || (owner.present && !owner.valid)) return null;
  if (slot.repo && owner.repo && slot.repo !== owner.repo) return null;
  return slot.repo ?? owner.repo ?? repoIdOf(channelRoot(tree?.channel));
}

// Board column summaries carry optional ownership in labels, not in the tree shape.
function runningRepo(row) {
  return explicitRepo(row?.repoId ?? row?.repo_id ?? row?.labels?.repo_id ?? row?.labels?.repoId ?? row?.labels?.project);
}

function mapStageStatus(st) {
  if (!st) return "idle";
  const s = String(st).toLowerCase();
  if (["pass", "passed", "ok", "done", "completed", "review_ok"].includes(s)) return "done";
  if (["running", "active", "working", "in_progress"].includes(s)) return "active";
  if (["fail", "failed", "blocked", "error"].includes(s)) return "blocked";
  return "idle";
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
    this.boardView = "active";
    this.forceFullMap = false;
    this.selectedStage = null;
    this.evidence = null;
    this.evidenceKey = null;
    this.evidenceStatus = "none";
    this.evidenceError = null;
    this.evidenceTicket = 0;
    this.sleepConfirm = false;
    this.sleepingWorker = false;
    this.machineActionStatus = null;
    this.workerDiff = null;
    this.workerDiffStatus = "none";
    this.workerDiffError = null;
    this.workerDiffKey = null;
    this.workerDiffTicket = 0;
    this.needsYouSelections = new Map();
    this.needsYouSubmitting = false;
    this.needsYouReceipt = null;
    this.needsYouClipboardError = null;
    this.inspectTaskTs = null;

    if (checking()) return;
    cx.spawn(async (cx) => {
      for (;;) {
        await this.refresh();
        cx.notify();
        await cx.sleep(POLL_MS);
      }
    });
  }

  checkpointLine(runInfo) {
    if (this.error) return null;
    const cp = runInfo?.checkpoint;
    if (cp === null || typeof cp !== "object" || Array.isArray(cp)) return null;
    if (!["worker", "controller"].includes(cp.source) || typeof cp.phase !== "string" || !cp.phase) return null;
    const phase = runInfo?.slot?.phase ?? runInfo?.worker?.phase ?? runInfo?.phase ?? runInfo?.status;
    if (cp.phase !== phase || (cp.source === "worker" && phase !== "working")) return null;
    if (typeof cp.text !== "string") return null;
    const text = safeLogText(cp.text, 300)
      .replace(/\s+/g, " ")
      .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
      .trim();
    const stamp = Date.parse(cp.updatedAt ?? "");
    if (!text || !Number.isFinite(stamp) || stamp > Date.now()) return null;
    return `${this.fmtAge((Date.now() - stamp) / 1000)} · ${cp.source === "worker" ? "Worker" : "Controller"}: ${text}`;
  }

  publishCheckpointTabs() {
    const liveStatuses = new Set(["running", "working", "active", "in_progress", "rework"]);
    const rows = [];
    for (const runInfo of Array.isArray(this.snap?.activeTrees) ? this.snap.activeTrees : []) {
      if (!liveStatuses.has(String(runInfo?.status ?? "").toLowerCase())) continue;
      const line = this.checkpointLine(runInfo);
      for (const role of ["worker", "critic"]) {
        const target = this.factoryTab(runInfo, role);
        if (!target) continue;
        rows.push({ ...target, tabName: `${role === "worker" ? "DF" : "L2"} #${runInfo.taskId}`, line });
      }
    }
    setShared("df.checkpointTabs", { at: Date.now(), rows });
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
    if (this.error) {
      setShared("df.checkpointTabs", null);
      if (this.evidenceKey || this.evidenceStatus !== "none") this.clearEvidence();
      this.pruneNeedsYouSelections();
      return;
    }
    this.publishCheckpointTabs();
    const portfolio = this.effectiveProjectPrefix() == null;
    const level = lodForZoom(this.zoom, portfolio);
    const runInfo = this.selectedRun();
    const isPulse = !this.expanded && !this.forceFullMap && (this.size?.width ?? 430) < 640;
    if (this.tab === "map" && !isPulse && level === "level2_artifacts" && this.evidenceIdentity(runInfo)) {
      await this.loadEvidence(runInfo);
    } else if (this.selectedRunId && !runInfo) {
      this.clearEvidence();
    }
    this.pruneNeedsYouSelections();
  }

  needsYouRows() {
    const rows = Array.isArray(this.snap?.needsYou) ? this.snap.needsYou : [];
    const seen = new Set();
    return rows.filter((row) => {
      if (row === null || typeof row !== "object" || typeof row.id !== "string" || !row.id) return false;
      if (seen.has(row.id)) return false;
      seen.add(row.id);
      return true;
    });
  }

  needsYouLive() {
    return this.snap?.ownerWriteEnabled === true && this.snap?.boardStatus?.ok === true && this.snapshotFresh();
  }

  needsYouRowForWrite(row) {
    if (!row || typeof row.id !== "string" || !row.id || typeof row.taskId !== "string" ||
        !NEEDS_YOU_TASK_ID_RE.test(row.taskId) || row.action?.type !== "answer" ||
        typeof row.action.questionId !== "string" || !NEEDS_YOU_QUESTION_ID_RE.test(row.action.questionId) ||
        !Array.isArray(row.options)) return null;
    return row;
  }

  pruneNeedsYouSelections() {
    if (!(this.needsYouSelections instanceof Map)) this.needsYouSelections = new Map();
    if (!this.needsYouLive()) {
      this.needsYouSelections.clear();
      return;
    }
    const rows = new Map(this.needsYouRows().map((row) => [row.id, row]));
    for (const [id, selection] of this.needsYouSelections) {
      const row = this.needsYouRowForWrite(rows.get(id));
      if (!row || !Number.isSafeInteger(selection?.optionIndex) || selection.optionIndex < 0 ||
          row.options[selection.optionIndex] !== selection.option) {
        this.needsYouSelections.delete(id);
      }
    }
  }

  syncRequestedTab() {
    if (this.expanded) return;
    const req = shared("df.mapTab");
    if (!req) return;
    if (req === "needsYou") {
      this.tab = "board";
      this.boardView = "needsYou";
    } else if (["map", "board", "sessions", "fleet"].includes(req)) {
      this.tab = req;
      if (req === "board") this.boardView = "active";
    }
    setShared("df.mapTab", null);
  }

  syncInspectTask() {
    if (this.expanded) return;
    const req = shared("df.inspectTask");
    if (!req || typeof req !== "object") return;
    const id = req.taskId;
    const now = Date.now();
    if (typeof id !== "string" || !/^\d{1,7}$/.test(id) ||
        !Number.isSafeInteger(req.ts) || req.ts <= 0 || req.ts > now + 1000 || now - req.ts > 60000) return;
    if (this.inspectTaskTs !== null && req.ts <= this.inspectTaskTs) return;
    if (!this.snap && !this.error) return;
    this.inspectTaskTs = req.ts;

    const offline = Boolean(this.error) || this.snap?.boardStatus?.ok === false;
    const rows = offline ? [] : this.boardRows(null).filter(row =>
      String(row.taskId) === id && (row.board || row.tree));
    const row = rows.length === 1 ? rows[0] : null;
    const poisoned = row ? this.taskIdentityPoisoned(id, row.repoId) : false;
    if (offline || !row || poisoned) {
      const cause = offline ? "factory snapshot is offline" :
        !rows.length ? "task was not found" : "task is ambiguous across projects";
      notify({
        title: `Cannot inspect #${id}`,
        body: cause,
        level: "warning",
        timeout: 3500,
      });
      return;
    }

    this.showProject(row.repoId);
    this.forceFullMap = true;
    this.tab = "map";
    this.selectTask(id);
    this.expandedTaskId = row.key;
  }

  isMachineReady(machineName) {
    if (!machineName) return true;
    const matches = machines().filter((x) => x.name === machineName);
    return matches.length === 1 && matches[0]?.layout === "ready";
  }

  // Control Plane UI tabs (Factory Map, read-only Task Cards) ALWAYS live on 24/7 cloud-hub (CTO) or local laptop —
  // NEVER on ephemeral sleeping cloud-worker!
  controlPlaneSpace() {
    const all = spaces();
    return (
      all.find((s) => s.name === "CTO" && this.isMachineReady(s.machine)) ??
      all.find((s) => (s.machine === "cloud-hub" || s.machine == null) && this.isMachineReady(s.machine)) ??
      all.find((s) => s.machine !== "cloud-worker" && this.isMachineReady(s.machine)) ??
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

  taskCardTarget(task) {
    const id = String(task?.id ?? task?.taskId ?? "");
    if (!validTask(id)) return null;
    const explicit = explicitRepo(task?.repoId ?? task?.repo_id);
    if (explicit.present && !explicit.valid) return null;
    const repoId = explicit.repo ?? repoIdOf(channelRoot(task?.channel));
    if (!repoId) return null;
    const candidates = spaces().filter((space) => spaceProject(space) === repoId);
    if (candidates.length !== 1) return null;
    const preferred = candidates[0];
    let hostSp = null;
    if (this.isMachineReady(preferred.machine)) hostSp = preferred;
    else if (preferred.machine === "cloud-worker" && machines().filter((machineInfo) => machineInfo?.name === "cloud-worker").length === 1) {
      const cto = spaces().filter((space) => space.name === "CTO" && this.isMachineReady(space.machine));
      if (cto.length === 1) hostSp = cto[0];
    }
    return hostSp ? { id, repoId, preferred, hostSp } : null;
  }

  // Opens a native Task Card tab only through an exact unambiguous project route;
  // a unique ready CTO may preview it when the configured cloud-worker Space is asleep.
  openTaskTab(task) {
    const target = this.taskCardTarget(task);
    if (!target) return;
    const { id, repoId, preferred, hostSp } = target;
    const tabTitle = `#${id}`;
    const existing = (hostSp.tabs ?? []).find((tab) => tab.name === tabTitle);
    this.navigateTab(hostSp, existing, {
      space: hostSp.id,
      name: tabTitle,
      mod: "task-card",
      props: {
        id,
        title: task.title ?? `Task #${id}`,
        channel: task.channel ?? repoId,
        repoId,
        state: task.state ?? task.status ?? "ready",
        folder: preferred?.folder ?? null,
        machine: preferred?.machine ?? null,
        hostedOn: hostSp.machine ?? "local",
      },
    });
  }


  registeredMachineReady(machineName) {
    if (!machineName) return false;
    const matches = machines().filter((machineInfo) => machineInfo?.name === machineName);
    return matches.length === 1 && matches[0]?.layout === "ready";
  }

  canInspectStage(runInfo, stage = "all") {
    const id = String(runInfo?.taskId ?? "");
    const st = String(stage ?? "all").toLowerCase();
    const repoId = runProject(runInfo);
    if (!validTask(id) || !["worker", "l1", "tamper", "l2", "all"].includes(st) || !repoId || this.taskIdentityPoisoned(id, repoId)) return false;
    const owner = this.factoryOwnerSpace(runInfo);
    return Boolean(owner && owner.machine === "cloud-worker" && this.registeredMachineReady(owner.machine) && spaceProject(owner) === repoId);
  }


  taskIdentityPoisoned(id, repoId) {
    for (const tree of this.snap?.activeTrees ?? []) {
      if (String(tree?.taskId ?? tree?.task_id ?? "") !== String(id)) continue;
      if (runProject(tree) !== repoId) return true;
    }
    for (const running of this.snap?.running ?? []) {
      if (String(running?.taskId ?? running?.task_id ?? "") !== String(id)) continue;
      const owner = runningRepo(running);
      if (owner.present && owner.repo !== repoId) return true;
    }
    for (const attempt of shared("df.telemetry")?.taskTelemetry?.tasks ?? []) {
      if (String(attempt?.taskId ?? attempt?.task_id ?? "") !== String(id)) continue;
      const explicit = explicitRepo(attempt?.repoId ?? attempt?.repo_id);
      if (!explicit.valid || explicit.repo !== repoId) return true;
    }
    return this.allTasks().some(task => task.id === id && task.repoId !== repoId);
  }

  inspectStage(taskId, stage = "all", channel = null) {
    const id = String(taskId ?? "");
    const st = String(stage ?? "all").toLowerCase();
    if (!validTask(id) || !["worker", "l1", "tamper", "l2", "all"].includes(st)) return false;
    const repoId = repoIdOf(channel) ?? repoIdOf(channelRoot(channel));
    if (!repoId) return false;
    const runInfo = this.availableRuns().find((candidate) => String(candidate.taskId) === id && runProject(candidate) === repoId) ?? { taskId: id, repoId };
    if (!this.canInspectStage(runInfo, st)) {
      this.machineActionStatus = "raw log unavailable: exact ready project worker is unavailable";
      return false;
    }
    const owner = this.factoryOwnerSpace(runInfo);
    const tabName = `#${id} ${st.toUpperCase()}`;
    const existing = (owner.tabs ?? []).find((tab) => tab.name === tabName);
    this.navigateTab(owner, existing, {
      space: owner.id,
      name: tabName,
      argv: ["__DF_WORKER_HOME__/.local/bin/df-inspect-stage", id, st],
    });
    return true;
  }

  factoryOwnerSpace(runInfo, allSpaces = spaces()) {
    const slotRepo = repoIdOf(runInfo?.slot?.repo_id ?? runInfo?.slot?.repoId);
    const treeRepo = repoIdOf(runInfo?.repoId ?? runInfo?.repo_id);
    if (slotRepo && treeRepo && slotRepo !== treeRepo) return null;
    const repo = runProject(runInfo);
    if (!repo) return null;
    const pinned = runInfo?.slot?.herdrSpaceId;
    if (pinned != null) {
      const owners = allSpaces.filter((space) => space.id === pinned);
      if (owners.length !== 1) return null;
      const owner = owners[0];
      if (!this.isMachineReady(owner.machine)) return null;
      const ownerRepo = spaceProject(owner);
      if (ownerRepo !== repo) return null;
      return owner;
    }
    const matches = allSpaces.filter((space) => spaceProject(space) === repo);
    if (matches.length !== 1) return null;
    return this.isMachineReady(matches[0].machine) ? matches[0] : null;
  }

  factoryTab(runInfo, role) {
    const taskId = String(runInfo?.taskId ?? "").trim();
    if (!validTask(taskId) || !["worker", "critic"].includes(role)) return null;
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

  activeSpace() {
    return spaces().find((s) => s.active) ?? null;
  }

  effectiveProjectPrefix() {
    if (this.channelFilter === "all") return null;
    if (Object.hasOwn(PROJECTS, this.channelFilter)) return this.channelFilter;
    if (this.channelFilter !== "auto") return "__unknown_project__";
    const space = this.activeSpace();
    const name = String(space?.name ?? "").trim().toLowerCase();
    if (!space || name === "cto") return null;
    return spaceProject(space) ?? "__unknown_project__";
  }

  laneState(lane, fallback) {
    if (fallback) return fallback;
    return lane === "running" ? "claimed" : lane === "needsOwner" ? "waiting" : lane ?? "unknown";
  }

  allTasks() {
    const explorer = this.snap?.boardExplorer;
    const list = [];
    if (Array.isArray(explorer?.projects)) {
      for (const project of explorer.projects) {
        const repoId = repoIdOf(project?.id ?? project?.repo_id ?? project?.repoId);
        if (!repoId) continue;
        for (const [lane, rows] of Object.entries(project?.lanes ?? {})) {
          if (!Array.isArray(rows)) continue;
          for (const task of rows) {
            const id = String(task?.id ?? task?.task_id ?? "");
            if (!validTask(id)) continue;
            const explicit = explicitRepo(task?.repoId ?? task?.repo_id);
            if (explicit.present && (!explicit.valid || explicit.repo !== repoId)) continue;
            list.push({
              ...task,
              id,
              taskId: id,
              repoId,
              lane,
              channel: task?.channel ?? repoId,
              state: this.laneState(lane, task?.state ?? task?.status),
            });
          }
        }
      }
      return list;
    }
    for (const channel of explorer?.channels ?? []) {
      for (const task of channel?.tasks ?? []) {
        const id = String(task?.id ?? task?.task_id ?? "");
        if (!validTask(id)) continue;
        const explicit = explicitRepo(task?.repoId ?? task?.repo_id);
        if (explicit.present && !explicit.valid) continue;
        const repoId = explicit.repo ?? repoIdOf(channelRoot(task?.channel ?? channel?.name));
        if (!repoId) continue;
        list.push({
          ...task,
          id,
          taskId: id,
          repoId,
          lane: null,
          channel: task?.channel ?? channel?.name ?? repoId,
          state: task?.state ?? task?.status ?? "unknown",
        });
      }
    }
    return list;
  }

  scopedTasks() {
    const project = this.effectiveProjectPrefix();
    const all = this.allTasks();
    if (project == null) return all;
    if (!Object.hasOwn(PROJECTS, project)) return [];
    return all.filter((task) => task.repoId === project);
  }

  // Live runs first, then Board-addressable historical rows. IDs are scoped by
  // exact canonical project so identical task numbers in another repository can
  // never become evidence or navigation targets here.
  availableRuns() {
    const project = this.effectiveProjectPrefix();
    if (project && !Object.hasOwn(PROJECTS, project)) return [];
    const inScope = (candidate) => project == null || candidate === project;
    const liveKeys = new Set((this.snap?.running ?? []).map((running) => {
      const id = String(running?.task_id ?? running?.taskId ?? "");
      const repoId = runningRepo(running).repo;
      return validTask(id) && repoId ? `${repoId}:${id}` : null;
    }).filter(Boolean));
    const byKey = new Map();
    const upsert = (runInfo) => {
      const id = String(runInfo?.taskId ?? runInfo?.task_id ?? "");
      if (!validTask(id)) return;
      const repoId = runProject(runInfo);
      if (!repoId || !inScope(repoId)) return;
      const key = `${repoId}:${id}`;
      const isLive = liveKeys.has(key) || ["running", "working", "active", "in_progress", "rework"].includes(String(runInfo?.status ?? "").toLowerCase());
      const prior = byKey.get(key);
      byKey.set(key, { ...(prior ?? {}), ...runInfo, taskId: id, repoId, isLive: Boolean(isLive || prior?.isLive) });
    };
    for (const tree of [...(this.snap?.activeTrees ?? [])].reverse()) upsert(tree);
    for (const task of this.scopedTasks()) {
      const key = `${task.repoId}:${task.id}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          taskId: task.id,
          repoId: task.repoId,
          channel: task.channel,
          title: task.title,
          state: task.state,
          status: task.state,
          lane: task.lane,
          boardOnly: true,
          isLive: ["claimed", "running", "working", "rework"].includes(String(task.state ?? "").toLowerCase()),
        });
      } else {
        const existing = byKey.get(key);
        byKey.set(key, { ...existing, title: existing.title ?? task.title, lane: existing.lane ?? task.lane, board: task });
      }
    }
    const telemetryLatest = new Map();
    for (const rawAttempt of shared("df.telemetry")?.taskTelemetry?.tasks ?? []) {
      const id = String(rawAttempt?.taskId ?? rawAttempt?.task_id ?? "");
      if (!validTask(id)) continue;
      const explicit = explicitRepo(rawAttempt?.repoId ?? rawAttempt?.repo_id);
      if (!explicit.valid || !inScope(explicit.repo)) continue;
      const key = `${explicit.repo}:${id}`;
      const epoch = Number(rawAttempt?.epoch);
      const prior = telemetryLatest.get(key);
      const priorEpoch = Number(prior?.epoch);
      if (!prior || (Number.isFinite(epoch) && (!Number.isFinite(priorEpoch) || epoch > priorEpoch))) {
        telemetryLatest.set(key, { ...rawAttempt, taskId: id, repoId: explicit.repo, attemptId: rawAttempt.attemptId ?? rawAttempt.attempt_id ?? null });
      }
    }
    for (const attempt of telemetryLatest.values()) {
      const key = `${attempt.repoId}:${attempt.taskId}`;
      const seeded = {
        ...attempt,
        channel: attempt.channel ?? attempt.repoId,
        status: attempt.outcome ?? "recorded",
        state: attempt.outcome ?? "recorded",
        historyOnly: true,
        isLive: false,
      };
      // Telemetry is completed-attempt history. Never give its epoch, SHA or
      // reason to a current run simply because both refer to the same card.
      if (!byKey.has(key)) byKey.set(key, seeded);
    }
    return [...byKey.values()].sort((a, b) => (b.isLive ? 1 : 0) - (a.isLive ? 1 : 0));
  }

  selectedRun() {
    if (!validTask(this.selectedRunId)) return null;
    const id = String(this.selectedRunId);
    return this.availableRuns().find((runInfo) => String(runInfo.taskId) === id) ?? null;
  }

  buildPipelineData() {
    const tasks = this.scopedTasks();
    const readyTasks = tasks.filter((t) => t.state === "ready");
    const blockedTasks = tasks.filter((t) => t.state === "blocked");
    const runs = this.availableRuns();
    const activeRun = this.selectedRunId
      ? runs.find((r) => String(r.taskId) === String(this.selectedRunId)) ?? null
      : runs[0] ?? null;

    const findStage = (kind) => activeRun?.stages?.find((st) => st.kind === kind) ?? null;
    const l1 = findStage("l1_local");
    const tamper = findStage("tamper");
    const fence = findStage("scope_fence");
    const l2 = findStage("l2_critic");
    const rawReason = l2?.reason ?? activeRun?.reason;
    const shortReason = rawReason
      ? String(rawReason)
          .replace(/^review_error:review_panel_incomplete:/, "panel: ")
          .replace(/^review_error:/, "")
      : null;

    const activeRunStatus = String(activeRun?.status ?? "").toLowerCase();
    const workerStatus = activeRun?.isLive
      ? "active"
      : ["review_ok", "done"].includes(activeRunStatus)
        ? "done"
        : ["blocked", "failed", "hold"].includes(activeRunStatus)
          ? "blocked"
          : "idle";
    const workerTab = activeRun ? this.factoryTab(activeRun, "worker") : null;
    const criticTab = activeRun ? this.factoryTab(activeRun, "critic") : null;

    const identity = activeRun ? this.evidenceIdentity(activeRun) : null;
    const boundArtifact = identity && this.evidenceKey === identity.key && this.artifactMatches(this.evidence, identity) ? this.evidence : null;
    const receipt = boundArtifact?.receipt && typeof boundArtifact.receipt === "object" ? boundArtifact.receipt : null;
    const verifiedReceipt = receipt?.outcome === "verified" ? receipt : null;
    const receiptSha = verifiedReceipt?.candidate_sha ?? verifiedReceipt?.candidateSha ?? null;
    const boardState = activeRun?.board?.state ?? (activeRun?.boardOnly ? activeRun?.state ?? activeRun?.status ?? null : null);
    const canonicalTask = activeRun ? {
      ...(activeRun.board ?? {}),
      id: activeRun.taskId,
      repoId: activeRun.repoId,
      channel: activeRun.channel ?? activeRun.repoId,
      title: activeRun.title,
      state: boardState ?? activeRun.status,
    } : null;
    const cardItem = canonicalTask && this.taskCardTarget(canonicalTask)
      ? { label: "Card", pill: "card", task: canonicalTask }
      : null;
    const rawItem = (stage) => activeRun && this.canInspectStage(activeRun, stage)
      ? { label: "Raw log", pill: "log", inspectStage: stage, runInfo: activeRun }
      : null;
    const actionsFor = (stage, role = null, roleTab = null) => activeRun ? [
      ...(role && roleTab ? [{ label: `Open ${role} tab`, pill: "native", factoryRole: role, runInfo: activeRun }] : []),
      ...(rawItem(stage) ? [rawItem(stage)] : []),
      ...(cardItem ? [cardItem] : []),
    ] : [];
    const elapsedText = (value) => Number.isFinite(value) && value > 0 ? fmtMs(value) : null;
    const workerMeta = activeRun
      ? [
          Number.isFinite(activeRun.rounds) ? `round ${activeRun.rounds}` : null,
          elapsedText(activeRun.elapsedMs),
        ].filter(Boolean).join(" · ") || "activity unavailable"
      : "no selected run";
    const combinedGateStatus = (...statuses) => {
      const normalized = statuses.filter(Boolean).map((status) => mapStageStatus(status));
      if (normalized.includes("blocked")) return "blocked";
      if (normalized.includes("active")) return "active";
      if (normalized.length && normalized.every((status) => status === "done")) return "done";
      return "idle";
    };
    const artifactChecks = Array.isArray(boundArtifact?.checks) ? boundArtifact.checks.filter(Boolean) : [];
    const artifactTamper = boundArtifact?.tamper && typeof boundArtifact.tamper === "object" ? boundArtifact.tamper : null;
    const artifactFence = boundArtifact?.scope_fence && typeof boundArtifact.scope_fence === "object" ? boundArtifact.scope_fence : null;
    const artifactReviews = Array.isArray(boundArtifact?.reviews) ? boundArtifact.reviews.filter(Boolean) : [];
    const evidenceWaiting = activeRun && this.evidenceStatus === "loading" ? "loading artifact evidence" : "artifact evidence unavailable";
    const releaseStatus = verifiedReceipt ? "done" : mapStageStatus(boardState);
    const releaseMeta = !activeRun
      ? "no selected run"
      : verifiedReceipt
        ? `verified receipt${receiptSha ? ` · ${String(receiptSha).slice(0, 12)}` : ""}`
        : `board ${boardState ?? "unknown"} · no verified receipt`;

    const nodes = [
      {
        id: "board", col: 0, row: 0,
        eyebrow: this.effectiveProjectPrefix() ? `board · ${this.effectiveProjectPrefix()}` : "board · all projects",
        title: "Intake & Board",
        meta: `${readyTasks.length} ready · ${blockedTasks.length} blocked`,
        status: blockedTasks.length > 0 ? "blocked" : "idle",
        badge: `${tasks.length} cards`,
        items: actionsFor("all"),
      },
      {
        id: "worker", col: 0, row: 1,
        eyebrow: activeRun?.worker?.model ? `${activeRun.worker.provider ?? "worker"} · ${activeRun.worker.model}` : "worker identity unavailable",
        title: activeRun ? `Worker · #${activeRun.taskId}` : "Factory Worker",
        meta: workerMeta,
        status: workerStatus,
        badge: activeRun?.status ?? "idle",
        items: actionsFor("worker", "worker", workerTab),
      },
      {
        id: "l1", col: 1, row: 0,
        eyebrow: "docker sandbox · unit tests",
        title: "L1 Local & Tests",
        meta: l1 ? [Number.isFinite(l1.round) ? `round ${l1.round}` : null, elapsedText(l1.elapsedMs)].filter(Boolean).join(" · ") || l1.status : artifactChecks.length ? `${artifactChecks.length} artifact checks` : evidenceWaiting,
        status: mapStageStatus(l1?.status),
        badge: l1?.status ?? "unknown",
        items: actionsFor("l1"),
      },
      {
        id: "tamper", col: 1, row: 1,
        eyebrow: "integrity · allowed_paths",
        title: "Tamper & Scope Fence",
        meta: tamper || fence ? `tamper ${tamper?.status ?? "unknown"} · fence ${fence?.status ?? "unknown"}` : artifactTamper || artifactFence ? `tamper ${artifactTamper?.ok == null ? "unreported" : artifactTamper.ok ? "pass" : "fail"} · fence ${artifactFence?.ok == null ? "unreported" : artifactFence.ok ? "pass" : "fail"}` : evidenceWaiting,
        status: combinedGateStatus(tamper?.status, fence?.status),
        badge: [tamper?.status, fence?.status].filter(Boolean).join(" · ") || "unknown",
        items: actionsFor("tamper"),
      },
      {
        id: "l2", col: 2, row: 0,
        eyebrow: l2?.model ? `cross-family · ${l2.model}` : "cross-family model unavailable",
        title: "L2 Critic Review",
        meta: l2
          ? (shortReason ? `${l2.status} · ${trunc(shortReason, 30)}` : [l2.status, Number.isFinite(l2.round) ? `round ${l2.round}` : null, elapsedText(l2.elapsedMs)].filter(Boolean).join(" · "))
          : artifactReviews.length ? `${artifactReviews.length} artifact reviews` : evidenceWaiting,
        status: mapStageStatus(l2?.status),
        badge: l2?.status ?? "unknown",
        items: actionsFor("l2", "critic", criticTab),
      },
      {
        id: "release", col: 2, row: 1,
        eyebrow: "receipt · owner release gate",
        title: "Release Evidence",
        meta: releaseMeta,
        status: releaseStatus,
        badge: verifiedReceipt ? "verified" : boardState ?? "unverified",
        items: actionsFor("all"),
      },
    ];

    const COL_STEP = CARD_W + 84;
    const ROW_STEP = CARD_H + 62;
    const colExtraY = [0, 0, 0];
    const pos = {};
    for (const n of nodes) {
      const artifactOpen = lodForZoom(this.zoom, false) === "level2_artifacts" && this.selectedStage === n.id;
      const openH = artifactOpen ? 236 : 0;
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
    const portfolio = this.effectiveProjectPrefix() == null;
    const level = lodForZoom(this.zoom, portfolio);
    const [minZoom, maxZoom] = level === "level2_artifacts" ? [1.15, 1.5] : level === "level0_portfolio" ? [0.4, 0.649] : [0.65, 1.149];
    this.zoom = Math.max(minZoom, Math.min(maxZoom, z));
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
      .max_h(42)
      .overflow_x_scrollbar()
      .bg(c.surface)
      .border_b(1)
      .border_color(c.line)
      .child(
        div().text_size(10.5).font_weight(600).text_color(c.faint)
          .child(liveCount > 1 ? `PARALLEL (${liveCount} LIVE):` : liveCount === 1 ? "LIVE RUN:" : "RUNS:")
      )
      .children(
        g.runs.map((r) => {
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
            .on_click((_e, cx) => {
              this.selectedRunId = String(r.taskId);
              if (lodForZoom(this.zoom, false) === "level2_artifacts") this.selectStage(this.selectedStage ?? "worker", cx, r);
              else cx.notify();
            })
            .child(div().size(6).rounded(3).bg(r.isLive ? c.accent : r.status === "done" || r.status === "review_ok" ? c.done : c.faint))
            .child(`#${r.taskId}`);
        })
      );
  }

  renderDrawer(c, n, widthStyle, z = 1) {
    const items = (n.items ?? []).filter((item) => item && (item.task || item.inspectStage || (item.factoryRole && item.runInfo)));
    if (!items.length) return div();
    return v_flex()
      .when(widthStyle != null, (el) => el.w(widthStyle))
      .when(widthStyle == null, (el) => el.w_full())
      .p(7 * z)
      .gap(5 * z)
      .rounded(8 * z)
      .bg(c.surface)
      .border(1)
      .border_color(c.line)
      .max_h(120 * z)
      .overflow_y_scroll()
      .children(
        items.map((it, idx) =>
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
            .cursor_pointer()
            .on_click((_e, cx) => {
              cx?.stop_propagation?.();
              if (it.factoryRole && it.runInfo) this.openFactoryTab(it.runInfo, it.factoryRole);
              else if (it.inspectStage) this.inspectStage(it.runInfo?.taskId, it.inspectStage, runProject(it.runInfo));
              else if (it.task) this.openTaskTab(it.task);
            })
            .child(div().flex_1().min_w(0).text_size(11.4 * z).text_color(c.soft).child(it.label))
            .child(
              div().px(6 * z).py(1.5 * z).rounded(4 * z).text_size(9.8 * z)
                .bg(c.card)
                .text_color(c.dim)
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
      const artifactOpen = lodForZoom(this.zoom, false) === "level2_artifacts" && this.selectedStage === n.id;
      const isAmber = n.status === "active" || n.status === "needs_owner";
      const checkpoint = n.id === "worker" && g.activeRun?.isLive ? this.checkpointLine(g.activeRun) : null;

      return v_flex()
        .id(`card-${n.id}`)
        .absolute()
        .left(p.x * z)
        .top(p.y * z)
        .w(p.w * z)
        .gap(6 * z)
        .child(
          v_flex()
            .id(`stage-${n.id}`)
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
            .cursor_pointer()
            .on_click((_e, cx) => this.selectStage(n.id, cx, g.activeRun))
            .child(
              h_flex()
                .items_center()
                .justify_between()
                .gap(8 * z)
                .child(div().text_size(10.5 * z).text_color(c.faint).truncate().child(n.eyebrow))
                .child(this.renderStatusGlyph(c, n.status, z))
            )
            .child(div().text_size(14.5 * z).font_weight(600).text_color(c.text).truncate().child(n.title))
            .child(div().text_size(11.6 * z).text_color(c.dim).truncate().child(n.meta))
            .when(Boolean(checkpoint), (el) => el.child(div().text_size(10.5 * z).text_color(c.dim).truncate().child(checkpoint)))
            .child(div().mt(4 * z).text_size(10 * z).text_color(isAmber ? c.accent : c.faint).child(`status: ${String(n.badge).toUpperCase()}`))
        )
        .when(artifactOpen, (el) => el.child(
          v_flex()
            .w(p.w * z)
            .max_h(236 * z)
            .gap(5 * z)
            .rounded(10 * z)
            .bg(c.card)
            .border(1)
            .border_color(c.line)
            .p(5 * z)
            .overflow_y_scroll()
            .child(this.renderEvidence(c, n, z, g.activeRun))
            .when((n.items ?? []).length > 0, (detail) => detail.child(this.renderDrawer(c, n, null, z)))
        ));
    });

    const activeRun = g.activeRun;
    const scopeName = (this.effectiveProjectPrefix() ?? "ALL PROJECTS").toUpperCase();
    const regionLabel = activeRun
      ? `${scopeName} · RUN #${activeRun.taskId} (${String(activeRun.status ?? "idle").toUpperCase()})`
      : `${scopeName} · PIPELINE STANDBY`;
    const activeCardTarget = activeRun ? this.taskCardTarget({ id: activeRun.taskId, repoId: activeRun.repoId, channel: activeRun.channel }) : null;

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
        this.setZoomSemantic(this.zoom * factor, cx);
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
          .child(div().id("z-out").px(6).py(2).rounded(5).hover((s) => s.bg(c.hover).text_color(c.text)).on_click((_e, cx) => this.setZoomSemantic(this.zoom * 0.86, cx)).child("−"))
          .child(div().px(4).text_color(c.soft).child(`${Math.round(this.zoom * 100)}%`))
          .child(div().id("z-in").px(6).py(2).rounded(5).hover((s) => s.bg(c.hover).text_color(c.text)).on_click((_e, cx) => this.setZoomSemantic(this.zoom * 1.15, cx)).child("+"))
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
                    .child(div().text_size(11).text_color(c.dim).child(activeRun.worker?.model ? `· ${activeRun.worker.model}` : ""))
                )
                .child(div().text_size(11).text_color(c.faint).child(fmtMs(activeRun.elapsedMs)))
            )
            .child(
              h_flex().items_center().justify_between().gap(8)
                .child(div().text_size(11).text_color(c.dim).truncate().child(`status: ${activeRun.status ?? "unknown"}${Number.isFinite(activeRun.rounds) ? ` · rounds: ${activeRun.rounds}` : ""}`))
                .when(Boolean(activeCardTarget), (rowEl) => rowEl.child(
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
                    .on_click(() => this.openTaskTab({ id: activeRun.taskId, repoId: activeRun.repoId, channel: activeRun.channel, title: activeRun.title, state: activeRun.state ?? activeRun.status }))
                    .child("Card")
                ))
            )
        )
      );
  }

  pulseScope() {
    const space = this.activeSpace();
    if (!space) return { kind: "unknown", label: "Unknown project", repoId: null };
    const explicit = explicitRepo(space.repo_id ?? space.repoId);
    if (explicit.present) return explicit.repo ? { kind: "project", label: space.name ?? explicit.repo, repoId: explicit.repo } : { kind: "unknown", label: space.name ?? "Unknown project", repoId: null };
    const name = String(space.name ?? "").trim().toLowerCase();
    if (name === "cto") return { kind: "portfolio", label: "Portfolio", repoId: null };
    const repoId = spaceProject(space);
    if (repoId) return { kind: "project", label: space.name ?? repoId, repoId };
    return { kind: "unknown", label: space.name ?? "Unknown project", repoId: null };
  }

  pulseLaneCount(project, lane) {
    if (Array.isArray(project?.lanes?.[lane])) {
      const repoId = repoIdOf(project?.id ?? project?.repo_id ?? project?.repoId);
      if (!repoId) return null;
      return project.lanes[lane].filter((task) => {
        const explicit = explicitRepo(task?.repoId ?? task?.repo_id);
        return !explicit.present || (explicit.valid && explicit.repo === repoId);
      }).length;
    }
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
        ? explorer.projects.filter((project) => repoIdOf(project?.id ?? project?.repo_id ?? project?.repoId))
        : explorer.projects.filter((project) => repoIdOf(project?.id ?? project?.repo_id ?? project?.repoId) === scope.repoId);
      if (scope.kind !== "portfolio" && projects.length !== 1) return null;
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
      let observedProject = scope.kind === "portfolio";
      for (const channel of explorer.channels) {
        const channelProject = repoIdOf(channelRoot(channel?.name));
        if (scope.kind === "project" && channelProject === scope.repoId) observedProject = true;
        for (const task of channel?.tasks ?? []) {
          const explicit = explicitRepo(task?.repoId ?? task?.repo_id);
          if (explicit.present && !explicit.valid) continue;
          const project = explicit.repo ?? repoIdOf(channelRoot(task?.channel ?? channel?.name));
          if (!project) continue;
          if (scope.kind === "project" && project !== scope.repoId) continue;
          observedProject = true;
          const state = String(task?.state ?? task?.status ?? "").toLowerCase();
          if (state === "ready") total.ready++;
          else if (state === "blocked") total.blocked++;
          else if (["running", "claimed", "working", "rework"].includes(state)) total.running++;
          else if (["needs_owner", "needsowner", "owner", "awaiting_answer", "hold"].includes(state)) total.owner++;
        }
      }
      return observedProject ? total : null;
    }
    return null;
  }

  pulseRuns(scope) {
    if (this.error || scope.kind === "unknown" || !Array.isArray(this.snap?.activeTrees)) return null;
    const liveStatuses = new Set(["running", "working", "active", "in_progress", "rework"]);
    return this.snap.activeTrees.filter((tree) => {
      if (!validTask(tree?.taskId ?? tree?.task_id)) return false;
      if (!liveStatuses.has(String(tree?.status ?? "").toLowerCase())) return false;
      if (scope.kind === "portfolio") return runProject(tree) != null;
      return runProject(tree) === scope.repoId;
    }).map((tree) => ({ ...tree, taskId: String(tree.taskId ?? tree.task_id) }));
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
          .children(runList.map((runInfo) => {
            const checkpoint = this.checkpointLine(runInfo);
            return v_flex().gap(2)
              .child(value(`#${runInfo.taskId} · ${this.pulseStage(runInfo)}`))
              .when(Boolean(checkpoint), (el) => el.child(div().text_size(10.5).text_color(c.dim).truncate().child(checkpoint)));
          }))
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

  clearEvidence() {
    this.evidence = null;
    this.evidenceKey = null;
    this.evidenceStatus = "none";
    this.evidenceError = null;
    this.evidenceTicket++;
    this.workerDiff = null;
    this.workerDiffStatus = "none";
    this.workerDiffError = null;
    this.workerDiffKey = null;
    this.workerDiffTicket++;
  }

  projectTelemetry(repoId) {
    const telemetry = shared("df.telemetry")?.taskTelemetry;
    const matches = (telemetry?.projects ?? []).filter((project) => repoIdOf(project?.repoId ?? project?.repo_id) === repoId);
    const row = matches.length === 1 ? matches[0] : null;
    const rawStamp = telemetry?.ts ?? telemetry?.at ?? shared("df.telemetry")?.ts;
    const stamp = typeof rawStamp === "number" ? rawStamp : Date.parse(rawStamp ?? "");
    const stale = telemetry?.stale === true || (Number.isFinite(stamp) && Date.now() - stamp > POLL_MS * 2);
    return { row, stale };
  }

  showProject(repoId, cx) {
    if (!Object.hasOwn(PROJECTS, repoId)) return;
    this.channelFilter = repoId;
    this.forceFullMap = false;
    this.selectedRunId = null;
    this.selectedStage = null;
    this.zoom = 0.85;
    this.pan = { x: 24, y: 24 };
    this.placed = true;
    this.clearEvidence();
    cx?.notify?.();
  }

  showPortfolio(cx) {
    this.channelFilter = "all";
    this.forceFullMap = false;
    this.selectedRunId = null;
    this.selectedStage = null;
    this.placed = true;
    this.pan = { x: 24, y: 24 };
    this.clearEvidence();
    cx?.notify?.();
  }

  focusStage(stage) {
    const pos = {
      board: { x: 40, y: 60 }, worker: { x: 40, y: 250 },
      l1: { x: 428, y: 60 }, tamper: { x: 428, y: 250 },
      l2: { x: 816, y: 60 }, release: { x: 816, y: 250 },
    }[stage];
    if (!pos) return;
    const width = this.size?.width ?? 900;
    const height = this.size?.height ?? 600;
    this.pan = {
      x: Math.min(32, width / 2 - (pos.x + CARD_W / 2) * this.zoom),
      y: Math.min(40, height / 2 - (pos.y + CARD_H / 2) * this.zoom),
    };
    this.placed = true;
  }

  evidenceIdentity(runInfo) {
    const id = String(runInfo?.taskId ?? "");
    if (!validTask(id)) return null;
    const repoId = runProject(runInfo);
    if (!repoId) return null;
    const scope = this.effectiveProjectPrefix();
    if (!Object.hasOwn(PROJECTS, scope) || scope !== repoId) return null;
    if (this.taskIdentityPoisoned(id, repoId)) return null;
    const attempt = runInfo?.slot?.attemptId ?? runInfo?.attemptId ?? null;
    const sha = runInfo?.sha ?? runInfo?.slot?.sha ?? runInfo?.worker?.sha ?? null;
    const rawEpoch = runInfo?.epoch ?? runInfo?.slot?.epoch ?? null;
    const epoch = rawEpoch != null && Number.isFinite(Number(rawEpoch)) ? Number(rawEpoch) : rawEpoch;
    const key = JSON.stringify([repoId, id, attempt ?? null, epoch ?? null, sha ?? null]);
    return { id, repoId, attempt, sha, epoch, key };
  }

  artifactMatches(artifact, identity) {
    if (!artifact || typeof artifact !== "object") return false;
    if (String(artifact.taskId ?? "") !== identity.id) return false;
    if (identity.attempt && artifact.attemptId !== identity.attempt) return false;
    const artifactEpoch = artifact.epoch != null && Number.isFinite(Number(artifact.epoch)) ? Number(artifact.epoch) : artifact.epoch;
    if (identity.epoch != null && artifactEpoch !== identity.epoch) return false;
    if (identity.sha && artifact.sha !== identity.sha) return false;
    return true;
  }

  async loadEvidence(runInfo) {
    const identity = this.evidenceIdentity(runInfo);
    if (!identity) {
      this.clearEvidence();
      this.evidenceStatus = "unavailable";
      this.evidenceError = "task is outside the canonical project scope";
      return null;
    }
    const ticket = ++this.evidenceTicket;
    if (this.evidenceKey !== identity.key) {
      this.evidence = null;
      this.evidenceKey = identity.key;
      this.resetWorkerDiff();
    }
    this.evidenceStatus = "loading";
    this.evidenceError = null;
    const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(5000)
      : null;
    try {
      const response = await fetch(`__DF_CONTROL_ROOM_URL__/api/attempt-artifacts/${encodeURIComponent(identity.id)}`, {
        method: "GET",
        redirect: "error",
        ...(signal ? { signal } : {}),
      });
      if (response?.status === 404) throw Object.assign(new Error("artifact not found"), { code: "not_found" });
      if (!response?.ok) throw Object.assign(new Error(`artifact unavailable${response?.status ? ` · HTTP ${response.status}` : ""}`), { code: "unavailable" });
      const artifact = await response.json();
      if (ticket !== this.evidenceTicket) return null;
      const current = this.evidenceIdentity(this.selectedRun());
      if (!current || current.key !== identity.key) return null;
      if (!this.artifactMatches(artifact, identity)) {
        this.evidence = null;
        this.resetWorkerDiff();
        this.evidenceStatus = "mismatch";
        this.evidenceError = "artifact identity did not match the selected run";
        return null;
      }
      const previousDiffKey = this.evidence ? this.workerDiffKeyFor(identity, this.evidence) : null;
      const nextDiffKey = this.workerDiffKeyFor(identity, artifact);
      if (previousDiffKey !== nextDiffKey) this.resetWorkerDiff();
      this.evidence = artifact;
      const dataKeys = Object.keys(artifact).filter((key) => !["taskId", "attemptId", "epoch"].includes(key));
      this.evidenceStatus = dataKeys.length ? "ready" : "empty";
      this.evidenceError = null;
      return artifact;
    } catch (error) {
      if (ticket !== this.evidenceTicket) return null;
      this.evidence = null;
      this.resetWorkerDiff();
      this.evidenceStatus = error?.code === "not_found" ? "not_found" : "error";
      this.evidenceError = error?.code === "not_found" ? "artifact not found" : `artifact unavailable: ${safeLogText(error?.message ?? error, 160)}`;
      return null;
    }
  }

  scheduleEvidence(cx) {
    const isPulse = !this.expanded && !this.forceFullMap && (this.size?.width ?? 430) < 640;
    const portfolio = this.effectiveProjectPrefix() == null;
    const runInfo = this.selectedRun();
    if (this.tab !== "map" || isPulse || lodForZoom(this.zoom, portfolio) !== "level2_artifacts" || !this.evidenceIdentity(runInfo)) return;
    const load = async (child) => {
      await this.loadEvidence(runInfo);
      (child ?? cx)?.notify?.();
    };
    if (cx?.spawn) cx.spawn(load);
    else void load(null);
  }

  selectStage(stage, cx, runInfo = null) {
    if (!["board", "worker", "l1", "tamper", "l2", "release"].includes(String(stage))) return;
    const run = runInfo ?? this.selectedRun() ?? this.buildPipelineData().activeRun;
    if (!run || !validTask(run.taskId)) return;
    this.selectedRunId = String(run.taskId);
    this.selectedStage = stage;
    this.zoom = Math.max(1.15, this.zoom);
    this.focusStage(stage);
    const load = async (child) => {
      await this.loadEvidence(run);
      (child ?? cx)?.notify?.();
    };
    if (cx?.spawn) cx.spawn(load);
    else void load(null);
    cx?.notify?.();
  }

  selectTask(taskId, cx, stage = null) {
    const id = String(taskId ?? "");
    const run = this.availableRuns().find((candidate) => String(candidate.taskId) === id);
    if (!run) return;
    this.selectedRunId = id;
    const activeKind = (run.stages ?? []).find((item) => mapStageStatus(item?.status) === "active")?.kind;
    const stageAliases = { l1_local: "l1", l2_critic: "l2", scope_fence: "tamper", tamper: "tamper", worker: "worker", release: "release" };
    this.selectedStage = stage ?? stageAliases[activeKind] ?? "worker";
    this.clearEvidence();
    if (lodForZoom(this.zoom, false) === "level2_artifacts") this.selectStage(this.selectedStage, cx, run);
    else cx?.notify?.();
  }

  setZoomSemantic(nextZoom, cx) {
    const beforeProject = this.effectiveProjectPrefix();
    const beforePortfolio = beforeProject == null;
    const beforeLevel = lodForZoom(this.zoom, beforePortfolio);
    this.zoom = Math.max(0.4, Math.min(1.5, nextZoom));
    const afterLevel = lodForZoom(this.zoom, beforePortfolio);
    if (Object.hasOwn(PROJECTS, beforeProject) && beforeLevel !== "level0_portfolio" && afterLevel === "level0_portfolio") {
      this.selectedStage = null;
      this.clearEvidence();
    }
    const scopedProject = this.effectiveProjectPrefix();
    const visualPortfolio = scopedProject == null || lodForZoom(this.zoom, scopedProject == null) === "level0_portfolio";
    const finalLevel = lodForZoom(this.zoom, visualPortfolio);
    if (!visualPortfolio && finalLevel === "level2_artifacts" && beforeLevel !== "level2_artifacts") {
      const run = this.selectedRun() ?? this.buildPipelineData().activeRun;
      this.selectedStage ??= "worker";
      if (run) {
        this.selectedRunId = String(run.taskId);
        const load = async (child) => {
          await this.loadEvidence(run);
          (child ?? cx)?.notify?.();
        };
        if (cx?.spawn) cx.spawn(load);
        else void load(null);
      }
    }
    if (finalLevel !== "level2_artifacts" && beforeLevel === "level2_artifacts") this.clearEvidence();
    cx?.notify?.();
  }

  renderBreadcrumbs(c) {
    const scopedProject = Object.hasOwn(PROJECTS, this.channelFilter) ? this.channelFilter : this.effectiveProjectPrefix();
    const visualPortfolio = scopedProject == null || lodForZoom(this.zoom, scopedProject == null) === "level0_portfolio";
    const crumbs = visualPortfolio ? [{ id: "portfolio", label: "Portfolio" }] : buildBreadcrumbs(scopedProject, this.selectedRunId);
    const crumb = (item) => div()
      .id(`crumb-${item.id}`)
      .px(7)
      .py(3)
      .rounded(5)
      .text_size(11)
      .text_color(c.dim)
      .hover((s) => s.bg(c.hover).text_color(c.text))
      .on_click((_e, cx) => {
        if (item.id === "portfolio") this.showPortfolio(cx);
        else if (item.id === "project") {
          this.selectedRunId = null;
          this.selectedStage = null;
          this.zoom = 0.85;
          this.pan = { x: 24, y: 24 };
          this.placed = true;
          this.clearEvidence();
          cx.notify();
        } else if (item.id === "task") this.selectTask(this.selectedRunId, cx);
      })
      .child(item.label);
    const parts = [];
    crumbs.forEach((item, index) => {
      if (index) parts.push(div().px(1).text_size(10).text_color(c.faint).child("›"));
      parts.push(crumb(item));
    });
    return h_flex()
      .id("map-breadcrumbs")
      .px(12)
      .py(6)
      .gap(4)
      .items_center()
      .bg(c.surface)
      .border_b(1)
      .border_color(c.line)
      .children(parts);
  }

  renderPortfolioView(c) {
    const zoomControl = (id, label, factor) => div()
      .id(id)
      .px(7)
      .py(3)
      .rounded(5)
      .bg(c.raised)
      .border(1)
      .border_color(c.line)
      .text_color(c.soft)
      .on_click((_e, cx) => this.setZoomSemantic(this.zoom * factor, cx))
      .child(label);
    const cards = Object.entries(PROJECTS).map(([repoId, label]) => {
      const scope = { kind: "project", repoId };
      const queue = this.pulseQueue(scope);
      const runs = this.pulseRuns(scope);
      const { row: telemetry, stale } = this.projectTelemetry(repoId);
      const rawTotalMs = telemetry?.totalMs ?? telemetry?.total_ms;
      const rawTokensIn = telemetry?.tokensIn ?? telemetry?.tokens_in;
      const rawTokensOut = telemetry?.tokensOut ?? telemetry?.tokens_out;
      const totalMs = Number.isFinite(rawTotalMs) && rawTotalMs >= 0 ? rawTotalMs : null;
      const tokenTotal = Number.isFinite(rawTokensIn) && Number.isFinite(rawTokensOut) && rawTokensIn >= 0 && rawTokensOut >= 0
        ? rawTokensIn + rawTokensOut
        : null;
      return v_flex()
        .id(`project-${repoId}`)
        .w(330)
        .min_h(142)
        .p(13)
        .gap(7)
        .rounded(12)
        .bg(c.card)
        .border(1)
        .border_color(c.line)
        .hover((s) => s.border_color(c.accent))
        .cursor_pointer()
        .on_click((_e, cx) => this.showProject(repoId, cx))
        .child(
          h_flex().items_center().justify_between().gap(8)
            .child(div().text_size(14).font_weight(600).text_color(c.text).child(label))
            .child(div().text_size(10.5).text_color(c.dim).child(runs ? `${runs.length} live` : "live unavailable"))
        )
        .child(div().text_size(11.5).text_color(c.soft).child(
          queue ? `${queue.ready} ready · ${queue.blocked} blocked · ${queue.running} running · ${queue.owner} owner` : "queue unavailable"
        ))
        .child(div().text_size(11).text_color(c.dim).child(
          runs == null ? "live unavailable" : runs.length ? runs.slice(0, 3).map((runInfo) => `#${runInfo.taskId} ${this.pulseStage(runInfo)}`).join(" · ") : "no live run"
        ))
        .child(div().text_size(11).text_color(c.dim).child(
          `${totalMs != null ? fmtMsExact(totalMs) : "time unavailable"} · ${tokenTotal == null ? "tokens unavailable" : `${tokenTotal} tokens`}${stale ? " · telemetry stale" : ""}`
        ));
    });
    return v_flex()
      .id("portfolio-scroll")
      .flex_1()
      .min_h(0)
      .w_full()
      .px(16)
      .py(14)
      .gap(12)
      .bg(c.bg)
      .overflow_y_scroll()
      .on_scroll_wheel((e, cx) => {
        const dy = e.delta_lines ? e.delta_lines.y * 20 : e.delta.y;
        this.setZoomSemantic(this.zoom * (dy > 0 ? 1.08 : 0.92), cx);
      })
      .child(
        h_flex().items_center().justify_between()
          .child(div().text_size(15).font_weight(600).text_color(c.text).child("Portfolio"))
          .child(h_flex().gap(4).child(zoomControl("portfolio-z-out", "−", 0.86)).child(zoomControl("portfolio-z-in", "+", 1.15)))
      )
      .child(h_flex().gap(12).flex_wrap().children(cards));
  }

  workerDiffKeyFor(identity, artifact) {
    const sha = String(artifact?.sha ?? "");
    if (!identity || !sha) return null;
    return JSON.stringify([identity.key, artifact?.attemptId ?? null, sha]);
  }

  workerDiffTarget(runInfo, artifact) {
    const sha = String(artifact?.sha ?? "");
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha)) return { error: "diff unavailable: artifact has no validated commit SHA" };
    const owner = this.factoryOwnerSpace(runInfo);
    if (!owner) return { error: "diff unavailable: exact project worker space is unavailable" };
    if (!owner.machine || !this.registeredMachineReady(owner.machine)) return { error: "diff unavailable: exact project worker machine is not ready" };
    if (typeof owner.folder !== "string" || !owner.folder.startsWith("/")) return { error: "diff unavailable: project checkout path is not absolute" };
    return { sha, owner };
  }

  currentDiffRequest(runInfo) {
    const identity = this.evidenceIdentity(runInfo);
    if (!identity || this.evidenceKey !== identity.key || this.evidenceStatus !== "ready" || !this.artifactMatches(this.evidence, identity)) {
      return { error: "diff unavailable: artifact identity is stale or mismatched" };
    }
    const target = this.workerDiffTarget(runInfo, this.evidence);
    if (target.error) return target;
    const key = this.workerDiffKeyFor(identity, this.evidence);
    if (!key) return { error: "diff unavailable: artifact identity is incomplete" };
    return { ...target, identity, key };
  }

  resetWorkerDiff() {
    this.workerDiff = null;
    this.workerDiffStatus = "none";
    this.workerDiffError = null;
    this.workerDiffKey = null;
    this.workerDiffTicket++;
  }

  showWorkerDiff(runInfo, cx) {
    const request = this.currentDiffRequest(runInfo);
    if (request.error) {
      this.resetWorkerDiff();
      this.workerDiffStatus = "unavailable";
      this.workerDiffError = request.error;
      cx?.notify?.();
      return;
    }
    if (this.workerDiffStatus === "loading" && this.workerDiffKey === request.key) return;
    const ticket = ++this.workerDiffTicket;
    this.workerDiff = null;
    this.workerDiffStatus = "loading";
    this.workerDiffError = null;
    this.workerDiffKey = request.key;
    const load = async (child) => {
      try {
        const result = await exec("bash", [
          "-c",
          'set -o pipefail; git --no-pager show --format= --no-color --no-ext-diff --no-textconv --stat --patch --unified=1 "$1" -- 2>/dev/null | head -c 32768; status=$?; if [ "$status" -eq 141 ]; then status=0; fi; exit "$status"',
          "git-preview",
          request.sha,
        ], { on: request.owner.machine, cwd: request.owner.folder, timeout: 4000 });
        const code = execResultCode(result);
        if (code == null) throw new Error("git preview returned no exit status");
        if (code !== 0 && code !== 141) throw new Error(`git preview exited ${code}`);
        const current = this.currentDiffRequest(this.selectedRun());
        if (ticket !== this.workerDiffTicket || current.error || current.key !== request.key) return;
        const text = result?.stdout ?? "";
        this.workerDiff = safeLogText(text, 8192);
        this.workerDiffStatus = "ready";
        this.workerDiffError = null;
      } catch (error) {
        const current = this.currentDiffRequest(this.selectedRun());
        if (ticket !== this.workerDiffTicket || current.error || current.key !== request.key) return;
        this.workerDiff = null;
        this.workerDiffStatus = "error";
        this.workerDiffError = `diff unavailable: ${safeLogText(error?.message ?? error, 160)}`;
      }
      (child ?? cx)?.notify?.();
    };
    if (cx?.spawn) cx.spawn(load);
    else void load(null);
    cx?.notify?.();
  }

  workerActivityLines(runInfo) {
    if (!runInfo) return [];
    const parts = [
      runInfo.slot?.phase ?? runInfo.worker?.phase ?? null,
      runInfo.worker?.model ?? null,
      runInfo.worker?.branch ?? null,
      Number.isFinite(runInfo.elapsedMs) && runInfo.elapsedMs > 0 ? fmtMs(runInfo.elapsedMs) : null,
    ].filter(Boolean);
    if (!parts.length) return [];
    return [`${runInfo.isLive ? "live activity" : "activity"}: ${safeLogText(parts.join(" · "))}`];
  }

  evidenceLines(stage, artifact, runInfo = null) {
    const lines = [];
    const push = (label, value) => {
      const text = safeLogText(value ?? "");
      if (text) lines.push(`${label}${text}`);
    };
    const pushGate = (label, gate) => {
      if (!gate || typeof gate !== "object") return;
      push(`${label}: `, gate.ok === true ? "pass" : gate.ok === false ? "fail" : "");
      push(`${label} reason: `, gate.reason ?? "");
      push(`${label} excerpt: `, gate.excerpt ?? "");
      for (const violation of Array.isArray(gate.violations ?? gate.findings) ? (gate.violations ?? gate.findings) : []) {
        if (!violation) continue;
        if (typeof violation === "string") push(`${label} file: `, violation);
        else push(`${label} file: `, `${violation.file ?? ""}${violation.line != null ? `:${violation.line}` : ""} ${violation.summary ?? violation.message ?? ""}`.trim());
      }
    };
    if (artifact?.evidenceGap) push("evidence gap: ", artifact.evidenceGap);
    if (stage === "l1") {
      for (const check of Array.isArray(artifact?.checks) ? artifact.checks : []) {
        if (!check) continue;
        push("", `${check.file ?? "check"} · ${check.status ?? "unknown"}
${check.tail ?? ""}`);
      }
    } else if (stage === "tamper") {
      pushGate("tamper", artifact?.tamper);
      pushGate("scope fence", artifact?.scope_fence);
    } else if (stage === "l2") {
      for (const review of Array.isArray(artifact?.reviews) ? artifact.reviews.filter((item) => item?.role === "critic") : []) {
        if (!review) continue;
        push("", `${review.verdict ?? "unknown"} ${review.excerpt ?? ""}`.trim());
        for (const finding of Array.isArray(review.findings) ? review.findings : []) {
          if (!finding) continue;
          push("", `${finding.file ?? "file"}${finding.line != null ? `:${finding.line}` : ""} ${finding.summary ?? finding.message ?? ""}`.trim());
        }
      }
    } else if (stage === "worker") {
      push("candidate sha: ", artifact?.sha ?? "");
      lines.push(...this.workerActivityLines(runInfo));
      const identity = this.evidenceIdentity(runInfo);
      const candidateAttempt = identity?.attempt ?? artifact?.attemptId ?? null;
      const expectedAttempt = candidateAttempt != null && String(candidateAttempt) ? String(candidateAttempt) : null;
      const events = identity && expectedAttempt
        ? (Array.isArray(this.snap?.eventsTail) ? this.snap.eventsTail : []).filter((event) => {
            if (String(event?.task_id ?? event?.taskId ?? "") !== identity.id) return false;
            return String(event?.attempt_id ?? event?.attemptId ?? "") === expectedAttempt;
          })
        : [];
      for (const event of events.slice(-6)) {
        push("", [event?.kind, event?.phase, event?.ts].filter((part) => part != null && part !== "").join(" · "));
      }
    } else if (stage === "release") {
      const receipt = artifact?.receipt && typeof artifact.receipt === "object" ? artifact.receipt : null;
      if (receipt?.outcome) push("receipt outcome: ", receipt.outcome);
      if (receipt?.outcome === "verified") push("receipt candidate sha: ", receipt.candidate_sha ?? receipt.candidateSha ?? "");
      if (!receipt || receipt.outcome !== "verified") lines.push("no verified receipt");
    }
    return lines;
  }

  renderEvidence(c, n, z, runInfo) {
    const identity = this.evidenceIdentity(runInfo);
    let body;
    if (!identity) {
      body = ["evidence unavailable: task is not pinned to this canonical project"];
    } else if (this.evidenceKey !== identity.key || this.evidenceStatus === "loading") {
      body = ["loading artifact evidence…"];
    } else if (this.evidenceStatus === "ready" && this.artifactMatches(this.evidence, identity)) {
      body = this.evidenceLines(n.id, this.evidence, runInfo);
      if (!body.length) body = ["artifact has no rows for this stage"];
    } else if (this.evidenceStatus === "ready") {
      body = ["artifact mismatch: identity mismatch"];
    } else if (this.evidenceStatus === "empty") {
      body = ["artifact returned no data"];
    } else if (this.evidenceStatus === "not_found") {
      body = ["artifact not found"];
    } else if (this.evidenceStatus === "mismatch") {
      body = [`artifact mismatch: ${this.evidenceError ?? "identity mismatch"}`];
    } else {
      body = [this.evidenceError ?? "artifact unavailable"];
    }
    if (n.id === "worker" && this.evidenceStatus !== "ready") body = [...this.workerActivityLines(runInfo), ...body];
    return v_flex()
      .id(`evidence-${n.id}`)
      .w_full()
      .max_h(210 * z)
      .mt(6 * z)
      .p(7 * z)
      .gap(4 * z)
      .rounded(7 * z)
      .bg(c.raised)
      .border(1)
      .border_color(c.line)
      .overflow_y_scroll()
      .children(body.map((line) => div().text_size(10.5 * z).text_color(c.soft).child(line)))
      .when(n.id === "worker" && this.evidenceStatus === "ready", (el) => {
        const request = this.currentDiffRequest(runInfo);
        const diffCurrent = !request.error && this.workerDiffKey === request.key;
        const button = div()
          .id("show-worker-diff")
          .px(7 * z)
          .py(3 * z)
          .rounded(5 * z)
          .bg(request.error ? c.card : c.accentBg)
          .text_size(10 * z)
          .text_color(request.error ? c.dim : c.accent)
          .when(!request.error, (el2) => el2.on_click((_e, cx) => { cx?.stop_propagation?.(); this.showWorkerDiff(runInfo, cx); }))
          .child(request.error ? "Show diff unavailable" : "Show diff");
        el.child(button);
        return el
          .when(Boolean(request.error), (el2) => el2.child(div().text_size(9.5 * z).text_color(c.dim).child(request.error ?? "")))
          .when(diffCurrent && this.workerDiffStatus === "loading", (el2) => el2.child(div().text_size(10 * z).text_color(c.dim).child("loading diff…")))
          .when(diffCurrent && Boolean(this.workerDiffError), (el2) => el2.child(div().text_size(10 * z).text_color(c.danger).child(this.workerDiffError)))
          .when(diffCurrent && Boolean(this.workerDiff), (el2) => el2.child(div().text_size(10 * z).text_color(c.soft).child(this.workerDiff)));
      });
  }

  renderMapView(c) {
    const width = this.size?.width ?? 430;
    const isNarrow = !this.expanded && !this.forceFullMap && width < 640;
    const wasNarrow = this.wasPulse === true;
    this.wasPulse = isNarrow;
    if (!isNarrow && wasNarrow) this.placed = false;
    const resize = (sz, cx) => {
      const next = { width: sz.width, height: sz.height + 52 };
      const changed = !this.size || this.size.width !== next.width || this.size.height !== next.height;
      this.size = next;
      if (changed) {
        this.scheduleEvidence(cx);
        cx.notify();
      }
    };
    if (isNarrow) {
      return v_flex()
        .flex_1()
        .min_h(0)
        .size_full()
        .on_size_change(resize)
        .child(this.renderProjectPulse(c));
    }
    const scopedProject = this.effectiveProjectPrefix();
    const explicitPortfolio = scopedProject == null;
    const level = lodForZoom(this.zoom, explicitPortfolio);
    const portfolio = explicitPortfolio || level === "level0_portfolio";
    const g = portfolio ? null : this.buildPipelineData();
    return v_flex()
      .flex_1()
      .min_h(0)
      .size_full()
      .on_size_change(resize)
      .child(this.renderBreadcrumbs(c))
      .when(!portfolio, (el) => el.child(this.renderRunStrip(c, g)))
      .child(portfolio ? this.renderPortfolioView(c) : this.renderCanvasDag(c, g));
  }

  boardRows(project = this.effectiveProjectPrefix()) {
    const rows = new Map();
    const rowFor = (repoId, id) => {
      const key = `${repoId}:${id}`;
      if (!rows.has(key)) {
        rows.set(key, {
          key: `${repoId}:${id}`,
          taskId: id,
          repoId,
          title: null,
          board: null,
          tree: null,
          lane: null,
          state: "unknown",
          attempts: [],
        });
      }
      return rows.get(key);
    };
    for (const task of this.allTasks()) {
      if (!Object.hasOwn(PROJECTS, task.repoId) || !validTask(task.id)) continue;
      const row = rowFor(task.repoId, String(task.id));
      row.board = task;
      row.lane = task.lane;
      row.state = task.state ?? row.state;
      row.title = task.title ?? row.title;
      row.channel = task.channel;
    }
    for (const tree of this.snap?.activeTrees ?? []) {
      const id = String(tree?.taskId ?? tree?.task_id ?? "");
      const repoId = runProject(tree);
      if (!validTask(id) || !repoId) continue;
      const row = rowFor(repoId, id);
      row.tree = tree;
      row.title = row.title ?? tree.title ?? null;
      if (["running", "working", "active", "in_progress", "rework"].includes(String(tree.status ?? "").toLowerCase())) row.state = tree.status;
    }
    const telemetryTasks = shared("df.telemetry")?.taskTelemetry?.tasks;
    for (const rawAttempt of Array.isArray(telemetryTasks) ? telemetryTasks : []) {
      const id = String(rawAttempt?.taskId ?? rawAttempt?.task_id ?? "");
      const explicit = explicitRepo(rawAttempt?.repoId ?? rawAttempt?.repo_id);
      let repoId = explicit.repo;
      if (explicit.present && !explicit.valid) continue;
      if (!validTask(id) || !repoId) continue;
      const attempt = {
        ...rawAttempt,
        taskId: id,
        repoId,
        attemptId: rawAttempt.attemptId ?? rawAttempt.attempt_id ?? null,
        totalMs: rawAttempt.totalMs ?? rawAttempt.total_ms,
        l1Ms: rawAttempt.l1Ms ?? rawAttempt.l1_ms,
        l2Ms: rawAttempt.l2Ms ?? rawAttempt.l2_ms,
        tokensIn: rawAttempt.tokensIn ?? rawAttempt.tokens_in,
        tokensOut: rawAttempt.tokensOut ?? rawAttempt.tokens_out,
      };
      const row = rowFor(repoId, id);
      row.title = row.title ?? attempt.title ?? null;
      row.attempts.push(attempt);
    }
    return [...rows.values()].filter((row) => {
      if (project == null) return true;
      return Object.hasOwn(PROJECTS, project) && row.repoId === project;
    }).map((row) => {
      const seenAttempt = new Set();
      const deduped = [];
      row.attempts.forEach((attempt, index) => {
        const attemptKey = attempt.attemptId ? `attempt:${attempt.attemptId}` : null;
        const epochKey = attempt.epoch != null ? `epoch:${attempt.epoch}` : null;
        if ((attemptKey && seenAttempt.has(attemptKey)) || (epochKey && seenAttempt.has(epochKey))) return;
        if (attemptKey) seenAttempt.add(attemptKey);
        if (epochKey) seenAttempt.add(epochKey);
        deduped.push({ ...attempt, originalIndex: index });
      });
      deduped.sort((a, b) => {
        const ae = Number(a.epoch), be = Number(b.epoch);
        if (Number.isFinite(ae) && Number.isFinite(be) && ae !== be) return be - ae;
        return a.originalIndex - b.originalIndex;
      });
      row.attempts = deduped;
      row.latest = deduped[0] ?? null;
      const boardState = String(row.board?.state ?? "").toLowerCase();
      const activeBoard = row.board && !["completed", "done"].includes(boardState) && row.lane !== "completed";
      const treeState = String(row.tree?.status ?? "").toLowerCase();
      const activeTree = ["running", "working", "active", "in_progress", "rework"].includes(treeState);
      const treeCompleted = ["completed", "done", "review_ok"].includes(treeState);
      row.active = Boolean(activeBoard || activeTree);
      row.completed = Boolean((row.board && (["completed", "done"].includes(boardState) || row.lane === "completed")) || treeCompleted || row.latest);
      row.headerOutcome = activeTree ? treeState : activeBoard ? boardState || "claimed" : boardState || treeState || row.latest?.outcome || "unknown";
      const firstTitle = [row.board?.title, row.tree?.title, row.latest?.title].find((value) => typeof value === "string" && value.trim());
      row.title = firstTitle ?? `Task #${row.taskId}`;
      const sum = (field) => {
        if (!row.attempts.length) return null;
        let total = 0;
        for (const attempt of row.attempts) {
          const value = attempt[field];
          if (!Number.isFinite(value) || value < 0) return null;
          total += value;
        }
        return total;
      };
      row.totalMs = sum("totalMs");
      row.l1Ms = sum("l1Ms");
      row.l2Ms = sum("l2Ms");
      row.tokensIn = sum("tokensIn");
      row.tokensOut = sum("tokensOut");
      row.tokensTotal = row.tokensIn != null && row.tokensOut != null ? row.tokensIn + row.tokensOut : null;
      return row;
    }).sort((a, b) => {
      const activeOrder = (b.active ? 1 : 0) - (a.active ? 1 : 0);
      if (activeOrder) return activeOrder;
      const an = Number(a.taskId), bn = Number(b.taskId);
      if (Number.isFinite(an) && Number.isFinite(bn)) return bn - an;
      return String(b.taskId).localeCompare(String(a.taskId));
    });
  }

  jumpToMapStage(row, stage, cx) {
    if (!Object.hasOwn(PROJECTS, row?.repoId) || !validTask(row?.taskId)) return;
    this.tab = "map";
    this.channelFilter = row.repoId;
    this.selectedRunId = String(row.taskId);
    this.selectedStage = stage;
    this.zoom = 1.15;
    this.forceFullMap = true;
    this.pan = { x: 24, y: 24 };
    this.placed = true;
    this.clearEvidence();
    const runInfo = this.availableRuns().find((candidate) => String(candidate.taskId) === String(row.taskId) && candidate.repoId === row.repoId);
    if (runInfo) this.selectStage(stage, cx, runInfo);
    else cx?.notify?.();
  }

  fmtCompactMs(ms) {
    if (!Number.isFinite(ms) || ms < 0) return "—";
    if (ms === 0) return "0s";
    const sec = Math.max(1, Math.round(ms / 1000));
    if (sec < 60) return `${sec}s`;
    const min = Math.floor(sec / 60);
    if (min < 60) return sec % 60 ? `${min}m ${sec % 60}s` : `${min}m`;
    const hours = ms / 3600000;
    return hours >= 10 ? `${Math.round(hours)}h` : `${hours.toFixed(1)}h`;
  }

  renderTaskHistory(c, rows) {
    const u = this.uiTokens(c);
    const fmtTok = (value) => {
      if (!Number.isFinite(value) || value < 0) return "—";
      if (value === 0) return "0";
      if (value >= 1000000) return `${(value / 1000000).toFixed(1)}M`;
      if (value >= 1000) return `${Math.round(value / 1000)}k`;
      return String(Math.round(value));
    };
    const action = (id, label, onClick, tone = c.dim) => div()
      .id(id)
      .px(7)
      .py(3)
      .rounded(6)
      .cursor_pointer()
      .bg(u.cardBg)
      .border(1)
      .border_color(u.border)
      .text_size(10)
      .text_color(tone)
      .hover((s) => s.text_color(c.text).border_color(c.dim))
      .on_click(onClick)
      .child(label);
    const idCounts = new Map();
    for (const row of rows) idCounts.set(String(row.taskId), (idCounts.get(String(row.taskId)) ?? 0) + 1);
    return v_flex().gap(8).children(rows.map((row) => {
      const domId = idCounts.get(String(row.taskId)) > 1 ? `${row.repoId}-${row.taskId}` : String(row.taskId);
      const expanded = this.expandedTaskId === row.key;
      const active = row.active;
      const failed = ["hold", "blocked", "fail", "failed"].includes(String(row.headerOutcome ?? ""));
      const statusColor = active ? c.accent : failed ? c.danger : c.doneText;
      return v_flex()
        .id(`tel-task-${domId}`)
        .rounded(10)
        .bg(u.cardBg)
        .border(1)
        .border_color(expanded ? c.accent : failed ? c.danger : u.border)
        .child(
          v_flex()
            .id(`tel-task-hdr-${domId}`)
            .p(10)
            .gap(6)
            .cursor_pointer()
            .on_click((_e, cx) => {
              this.expandedTaskId = expanded ? null : row.key;
              cx.notify();
            })
            .child(
              h_flex().items_center().justify_between().gap(8)
                .child(
                  h_flex().flex_1().min_w(0).items_center().gap(7)
                    .child(div().size(7).rounded(4).bg(statusColor))
                    .child(div().flex_1().min_w(0).text_size(11.8).font_weight(500).text_color(u.hero).truncate().child(row.title))
                )
                .child(
                  h_flex().items_center().gap(5).whitespace_nowrap()
                    .when(row.attempts.length > 1, (el) => el.child(div().px(5).py(1).rounded(4).bg(u.tileBg).text_size(9.5).text_color(c.dim).child(`${row.attempts.length}×`)))
                    .child(div().text_size(10.8).font_weight(500).text_color(statusColor).child(active ? row.headerOutcome : `${row.headerOutcome}${row.totalMs != null ? ` · ${this.fmtCompactMs(row.totalMs)}` : ""}`))
                )
            )
            .child(
              h_flex().items_center().justify_between().gap(8)
                .child(div().text_size(10).text_color(c.faint).child(`#${row.taskId} · ${PROJECTS[row.repoId]}`))
                .child(div().text_size(10).text_color(c.faint).child(
                  row.attempts.length
                    ? `total ${this.fmtCompactMs(row.totalMs)} · L1 ${this.fmtCompactMs(row.l1Ms)} · L2 ${this.fmtCompactMs(row.l2Ms)} · tok ${fmtTok(row.tokensTotal)}`
                    : `status ${row.headerOutcome} · no recorded attempts`
                ))
            )
        )
        .when(expanded, (el) => el.child(
          v_flex().mx(8).mb(8).p(10).gap(7).rounded(8).bg(u.tileBg)
            .child(div().text_size(11).text_color(c.soft).child(row.title))
            .when(row.attempts.length === 0, (el2) => el2.child(div().text_size(10).text_color(c.dim).child(`No recorded attempts · current status ${row.headerOutcome}`)))
            .children(row.attempts.map((attempt, index) => h_flex().items_center().justify_between().gap(6)
              .child(div().flex_1().min_w(0).text_size(9.8).text_color(attempt.outcome === "done" ? c.doneText : c.danger).child(
                `Attempt ${attempt.epoch ?? row.attempts.length - index} · ${attempt.outcome ?? "unknown"}${attempt.reason ? ` · ${safeLogText(attempt.reason, 120)}` : ""}`
              ))
              .child(div().text_size(9.5).text_color(c.faint).whitespace_nowrap().child(this.fmtCompactMs(Number.isFinite(attempt.totalMs) ? attempt.totalMs : null)))
            ))
            .child((() => {
              const card = { ...row.board, id: row.taskId, repoId: row.repoId, channel: row.channel ?? row.repoId, title: row.title, state: row.headerOutcome };
              const runInfo = this.availableRuns().find((candidate) => String(candidate.taskId) === String(row.taskId) && candidate.repoId === row.repoId);
              const canCard = Boolean(this.taskCardTarget(card));
              const canRaw = Boolean(runInfo && this.canInspectStage(runInfo, "all"));
              return h_flex().items_center().justify_end().gap(6).pt(2)
                .when(canCard, (el2) => el2.child(action(`tel-open-card-${row.repoId}-${row.taskId}`, "Card", () => this.openTaskTab(card))))
                .when(canRaw, (el2) => el2.child(action(`tel-raw-log-${row.repoId}-${row.taskId}`, "Raw log", () => this.inspectStage(row.taskId, "all", row.repoId))))
                .child(action(`tel-stage-worker-${row.repoId}-${row.taskId}`, "Worker", (_e, cx) => this.jumpToMapStage(row, "worker", cx), c.accent))
                .child(action(`tel-stage-l1-${row.repoId}-${row.taskId}`, "L1", (_e, cx) => this.jumpToMapStage(row, "l1", cx), c.accent))
                .child(action(`tel-stage-l2-${row.repoId}-${row.taskId}`, "L2", (_e, cx) => this.jumpToMapStage(row, "l2", cx), c.accent));
            })())
        ));
    }));
  }

  copyNeedsYouCli(cli, cx) {
    if (!/^question-gate answer [A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(String(cli))) return;
    this.needsYouClipboardError = null;
    cx.spawn(async (cx2) => {
      try {
        const result = await exec("sh", ["-c", 'if command -v wl-copy >/dev/null; then printf %s "$1" | wl-copy; elif command -v pbcopy >/dev/null; then printf %s "$1" | pbcopy; else printf %s "$1" | xclip -selection clipboard; fi', "copy-cli", cli], { timeout: 4000 });
        if (execResultCode(result) !== 0) this.needsYouClipboardError = "Clipboard unavailable; copy the command shown.";
      } catch {
        this.needsYouClipboardError = "Clipboard unavailable; copy the command shown.";
      } finally {
        cx2.notify();
      }
    });
  }

  selectNeedsYouOption(row, optionIndex, cx) {
    if (!this.needsYouLive() || this.needsYouSubmitting || row?.action?.type !== "answer" ||
        typeof row.id !== "string" || !row.id) return;
    const current = this.needsYouRowForWrite(this.needsYouRows().find(candidate => candidate.id === row.id));
    if (!current) return;
    const option = current.options[optionIndex];
    if (typeof option !== "string" || !option || !exactNeedsYouOption(option)) return;
    this.pruneNeedsYouSelections();
    const existing = this.needsYouSelections.get(current.id);
    if (existing?.optionIndex === optionIndex && existing.option === option) {
      this.needsYouSelections.delete(current.id);
    } else {
      if (!existing && this.needsYouSelections.size >= NEEDS_YOU_MAX_SELECTIONS) return;
      this.needsYouSelections.set(current.id, { optionIndex, option });
    }
    cx.notify();
  }

  needsYouItems() {
    this.pruneNeedsYouSelections();
    if (!this.needsYouLive()) return [];
    const rows = new Map(this.needsYouRows().map((row) => [row.id, row]));
    const items = [];
    for (const [id, selection] of this.needsYouSelections) {
      const row = this.needsYouRowForWrite(rows.get(id));
      if (!row || !Number.isSafeInteger(selection?.optionIndex) || selection.optionIndex < 0 ||
          row.options[selection.optionIndex] !== selection.option ||
          !exactNeedsYouOption(selection.option)) continue;
      const idempotencyKey = `herdr:${id}:${selection.optionIndex}`;
      if (idempotencyKey.length > 128) continue;
      items.push({
        id,
        taskId: row.taskId,
        answer: selection.option,
        choice: selection.option,
        idempotencyKey,
      });
    }
    return items;
  }

  typedCurlRejection(stdout) {
    let body;
    try {
      body = JSON.parse(String(stdout ?? "").trim());
    } catch {
      return null;
    }
    const error = body?.error;
    if (body?.ok !== false || typeof error !== "string") return null;
    const typed = ["write_api_disabled", "forbidden", "unauthorized", "body_too_large", "unsupported_media_type"].includes(error) ||
      error.startsWith("invalid_");
    return typed ? error.slice(0, 80) : null;
  }

  submitNeedsYou(cx) {
    if (this.needsYouSubmitting) return;
    const items = this.needsYouItems();
    if (!items.length || items.length > NEEDS_YOU_MAX_SELECTIONS) return;
    this.needsYouSubmitting = true;
    cx.spawn(async (cx2) => {
      try {
        const result = await exec("curl", [
          "--disable", "--silent", "--show-error", "--fail-with-body", "--max-time", "10",
          "--proto", "=http,https",
          "--variable", "%DF_CONTROL_ROOM_WRITE_TOKEN",
          "--expand-header", "Authorization: Bearer {{DF_CONTROL_ROOM_WRITE_TOKEN}}",
          "--json", JSON.stringify({ items }),
          "--url", "__DF_CONTROL_ROOM_URL__/api/owner/answer-batch",
        ], { timeout: 12000 });
        const code = execResultCode(result);
        if (code !== 0) {
          const typed = code === 22 ? this.typedCurlRejection(result?.stdout) : null;
          if (!typed) throw new Error("network_failure");
          this.needsYouReceipt = {
            entries: items.map((item) => ({ id: item.id, status: "rejected", error: typed })),
          };
          return;
        }
        let receipt;
        try {
          receipt = JSON.parse(String(result?.stdout ?? "").trim());
        } catch {
          throw new Error("malformed_receipt");
        }
        const known = new Set(["applied", "duplicate", "rejected"]);
        const valid = receipt !== null && typeof receipt === "object" && !Array.isArray(receipt) &&
          typeof receipt.ok === "boolean" && Array.isArray(receipt.results) &&
          receipt.results.length === items.length &&
          receipt.results.every((entry, index) => entry?.id === items[index].id && known.has(entry?.status)) &&
          receipt.ok === receipt.results.every((entry) => entry.status !== "rejected");
        if (!valid) throw new Error("malformed_receipt");
        this.needsYouReceipt = {
          entries: receipt.results.map((entry) => ({
            id: entry.id,
            status: entry.status,
            error: typeof entry.error === "string" ? safeLogText(entry.error, 120) : null,
          })),
        };
        for (const entry of receipt.results) {
          if (entry.status === "applied" || entry.status === "duplicate") this.needsYouSelections.delete(entry.id);
        }
      } catch (error) {
        const message = error?.message === "malformed_receipt"
          ? "Malformed receipt; answer status unknown."
          : "Network unavailable; owner needs configured local DF_CONTROL_ROOM_WRITE_TOKEN and curl >=8.3.";
        this.needsYouReceipt = {
          entries: items.map((item) => ({ id: item.id, status: "unknown", error: message })),
        };
      } finally {
        this.needsYouSubmitting = false;
        cx2.notify();
      }
    });
  }

  renderNeedsYouInbox(c) {
    this.pruneNeedsYouSelections();
    const rows = this.needsYouRows();
    const live = this.needsYouLive();
    const rowsEl = rows.map((row, rowIndex) => {
      const questionId = typeof row?.action?.questionId === "string" ? row.action.questionId : "";
      const safeQuestion = row?.action?.type === "answer" && NEEDS_YOU_QUESTION_ID_RE.test(questionId);
      const cli = safeQuestion ? `question-gate answer ${questionId}` : null;
      const title = safeLogText(row.title ?? "Untitled", 160) || "Untitled";
      const prompt = safeLogText(row.prompt ?? "", 500);
      const evidence = safeLogText(row.evidence ?? "", 700);
      const rawOptions = Array.isArray(row.options) ? row.options : [];
      const selected = this.needsYouSelections.get(row.id);
      const optionsEnabled = live && Boolean(this.needsYouRowForWrite(row));
      let hasInertOption = false;
      const optionNodes = [];
      rawOptions.forEach((option, optionIndex) => {
        if (typeof option !== "string" || !option) return;
        if (!exactNeedsYouOption(option)) {
          hasInertOption = true;
          optionNodes.push(div()
            .id(`needs-option-${rowIndex}-${optionIndex}`)
            .px(7).py(3).rounded(6)
            .bg(c.raised).border(1).border_color(c.line)
            .text_size(10.5).text_color(c.faint)
            .child("[redacted option]"));
          return;
        }
        const on = selected?.optionIndex === optionIndex && selected.option === option;
        const selectionFull = this.needsYouSelections.size >= NEEDS_YOU_MAX_SELECTIONS &&
          !this.needsYouSelections.has(row.id);
        const disabled = !optionsEnabled || this.needsYouSubmitting || (selectionFull && !on);
        optionNodes.push(div()
          .id(`needs-option-${rowIndex}-${optionIndex}`)
          .px(7).py(3).rounded(6)
          .bg(on ? c.accentBg : c.raised)
          .border(1).border_color(on ? c.accent : c.line)
          .text_size(10.5).text_color(on ? c.accent : c.dim)
          .when(!disabled, el => el.cursor_pointer()
            .hover((st) => st.bg(c.hover))
            .on_click((_e, cx) => this.selectNeedsYouOption(row, optionIndex, cx)))
          .child(option));
      });
      const copyFallback = Boolean(cli) && (!live || hasInertOption);
      return v_flex()
        .id(`needs-row-${rowIndex}`)
        .p(11)
        .gap(5)
        .rounded(10)
        .bg(c.card)
        .border(1)
        .border_color(c.line)
        .child(
          h_flex().items_center().justify_between().gap(8)
            .child(div().text_size(12.2).font_weight(600).text_color(c.text).child(title))
            .child(div().text_size(10).text_color(c.faint).child(`${safeLogText(row.kind ?? "", 40)} · ${safeLogText(row.project ?? "global", 60)}`))
        )
        .when(Boolean(prompt), el => el.child(div().text_size(11.5).text_color(c.soft).child(prompt)))
        .when(Boolean(evidence), el => el.child(div().text_size(10.5).text_color(c.dim).child(evidence)))
        .when(Boolean(row.taskId), el => el.child(div().text_size(10).text_color(c.faint).child(`#${safeLogText(row.taskId, 64)}`)))
        .when(Boolean(cli), el => el.child(div().text_size(10).font_family(this.monoFont()).text_color(c.dim).child(cli)))
        .when(copyFallback, el => el.child(
          div()
            .id(`needs-copy-${rowIndex}`)
            .px(7).py(3).rounded(6).cursor_pointer()
            .bg(c.raised).border(1).border_color(c.line)
            .text_size(10.5).text_color(c.accent)
            .hover((st) => st.bg(c.hover))
            .on_click((_e, cx) => this.copyNeedsYouCli(cli, cx))
            .child("Copy CLI")
        ))
        .when(optionNodes.length > 0, el => el.child(
          h_flex().gap(5).flex_wrap().children(optionNodes)
        ));
    });
    const receipt = this.needsYouReceipt?.entries?.length
      ? v_flex().gap(3).p(9).rounded(8).bg(c.surface).border(1).border_color(c.line)
        .child(div().text_size(10.5).font_weight(600).text_color(c.dim).child("Answer receipt"))
        .children(this.needsYouReceipt.entries.map(entry =>
          div().text_size(10.5).text_color(entry.status === "rejected" || entry.status === "unknown" ? c.danger : c.doneText)
            .child(`${safeLogText(entry.id, 80)}: ${entry.status}${entry.error ? ` · ${entry.error}` : ""}`)))
      : null;
    const missingInbox = !Array.isArray(this.snap?.needsYou);
    const emptyText = missingInbox
      ? (this.snap ? "Needs You inbox unavailable." : "Board offline.")
      : "Needs You inbox is empty.";
    const selectionCount = this.needsYouSelections.size;
    return v_flex().gap(7)
      .child(div().id("needs-you-heading").text_size(13).font_weight(700).text_color(c.text).child("Needs You"))
      .when(rows.length === 0, el => el.child(div().p(20).text_size(12.5).text_color(c.dim).child(emptyText)))
      .children(rowsEl)
      .when(Boolean(this.needsYouClipboardError), el => el.child(
        div().id("needs-copy-error").text_size(10.5).text_color(c.danger).child(this.needsYouClipboardError)
      ))
      .when(Boolean(receipt), el => el.child(receipt))
      .when(live, el => el.child(
        div().id("needs-selection-count").text_size(10.5).text_color(c.dim)
          .child(`${selectionCount} of ${NEEDS_YOU_MAX_SELECTIONS} selected`)
      ))
      .when(live && selectionCount > 0, el => el.child(
        div()
          .id("needs-submit")
          .px(9).py(5).rounded(7).cursor_pointer()
          .bg(c.accentBg).border(1).border_color(c.accent)
          .text_size(11).font_weight(600).text_color(c.accent)
          .hover((st) => st.bg(c.hover))
          .on_click((_e, cx) => this.submitNeedsYou(cx))
          .child(this.needsYouSubmitting ? "Submitting…" : `Submit ${selectionCount} answer(s)`)
      ));
  }

  renderBoardView(c) {
    const rows = this.boardRows();
    const stateGroup = (row) => {
      const state = String(row.headerOutcome ?? row.state ?? "").toLowerCase();
      if (["ready", "queued"].includes(state)) return "ready";
      if (["blocked", "hold", "fail", "failed"].includes(state)) return "blocked";
      if (["waiting", "needs_owner", "needsowner", "owner", "awaiting_answer"].includes(state)) return "waiting";
      if (["claimed", "running", "working", "active", "in_progress", "rework"].includes(state)) return "running";
      return "other";
    };
    const activeRows = rows.filter((row) => row.active && (this.stateFilter === "all" || stateGroup(row) === this.stateFilter));
    const historyRows = rows.filter((row) => row.active || row.completed || row.attempts.length > 0);
    const chip = (id, label, activeView, onClick) => div()
      .id(id)
      .px(9)
      .py(4)
      .rounded(6)
      .text_size(11.2)
      .bg(activeView ? c.accentBg : c.surface)
      .border(1)
      .border_color(activeView ? c.accent : c.line)
      .text_color(activeView ? c.accent : c.dim)
      .hover((s) => s.bg(c.hover))
      .on_click((_e, cx) => { onClick(); cx.notify(); })
      .child(label);
    const action = (id, label, onClick) => div()
      .id(id)
      .px(7)
      .py(3)
      .rounded(6)
      .cursor_pointer()
      .bg(c.raised)
      .border(1)
      .border_color(c.line)
      .text_size(10.5)
      .text_color(c.accent)
      .hover((s) => s.bg(c.hover))
      .on_click(onClick)
      .child(label);
    const activeGroups = Object.keys(PROJECTS).map((repoId) => [repoId, activeRows.filter((row) => row.repoId === repoId)]).filter(([, group]) => group.length);
    const activeEls = activeGroups.map(([repoId, group]) => {
      const counts = [
        group.filter((row) => stateGroup(row) === "running").length ? `${group.filter((row) => stateGroup(row) === "running").length} running` : null,
        group.filter((row) => stateGroup(row) === "ready").length ? `${group.filter((row) => stateGroup(row) === "ready").length} ready` : null,
        group.filter((row) => stateGroup(row) === "blocked").length ? `${group.filter((row) => stateGroup(row) === "blocked").length} blocked` : null,
        group.filter((row) => stateGroup(row) === "waiting").length ? `${group.filter((row) => stateGroup(row) === "waiting").length} waiting` : null,
      ].filter(Boolean).join(" · ");
      return v_flex()
        .id(`board-grp-${repoId}`)
        .gap(6)
        .mb(4)
        .child(
          h_flex().items_center().justify_between().px(4).pt(4)
            .child(div().text_size(11.5).font_weight(600).text_color(c.text).child(PROJECTS[repoId]))
            .child(div().text_size(10.5).text_color(c.dim).child(counts || `${group.length} cards`))
        )
        .children(group.map((row) => {
          const card = { ...row.board, id: row.taskId, repoId: row.repoId, channel: row.channel ?? row.repoId, title: row.title, state: row.headerOutcome };
          const canCard = Boolean(this.taskCardTarget(card));
          const checkpoint = stateGroup(row) === "running" ? this.checkpointLine(row.tree) : null;
          return v_flex()
            .id(`board-task-${repoId}-${row.taskId}`)
            .p(11)
            .gap(5)
            .rounded(10)
            .bg(c.card)
            .border(1)
            .border_color(c.line)
            .child(
              h_flex().items_center().justify_between().gap(8)
                .child(
                  h_flex().items_center().gap(7).min_w(0)
                    .child(div().text_size(11.5).font_weight(600).text_color(c.accent).child(`#${row.taskId}`))
                    .child(div().px(6).py(1.5).rounded(4).bg(c.accentBg).text_size(10.5).text_color(c.accent).child(row.headerOutcome))
                    .child(div().text_size(10.5).text_color(c.faint).child(PROJECTS[row.repoId]))
                )
                .child(h_flex().items_center().gap(5)
                  .child(action(`board-map-${repoId}-${row.taskId}`, "Map", (_e, cx) => this.jumpToMapStage(row, "worker", cx)))
                  .when(canCard, (el) => el.child(action(`open-task-${repoId}-${row.taskId}`, "Card", () => this.openTaskTab(card))))
                )
            )
            .child(div().text_size(12.2).text_color(c.text).child(row.title))
            .when(Boolean(checkpoint), (el) => el.child(div().text_size(10).text_color(c.dim).truncate().child(checkpoint)));
        }));
    });

    const isHistory = this.boardView === "history";
    const isNeedsYou = this.boardView === "needsYou";
    const visibleRows = isHistory ? historyRows : activeRows;
    const needsCount = Number.isSafeInteger(this.snap?.needsYouCount)
      ? this.snap.needsYouCount
      : this.needsYouRows().length;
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
          .child(chip("board-active", "Active", this.boardView === "active", () => { this.boardView = "active"; }))
          .child(chip("board-history", "History", isHistory, () => { this.boardView = "history"; }))
          .child(chip("board-needs-you", needsCount > 0 ? `Needs You · ${needsCount}` : "Needs You", isNeedsYou, () => { this.boardView = "needsYou"; }))
      )
      .when(!isHistory && !isNeedsYou && this.boardView === "active" && needsCount > 0,
        (el) => el.child(this.renderNeedsYouInbox(c)))
      .when(!isHistory && !isNeedsYou, (el) => el.child(
        h_flex().gap(6).flex_wrap()
          .child(chip("st-all", "All", this.stateFilter === "all", () => { this.stateFilter = "all"; }))
          .child(chip("st-ready", "Ready", this.stateFilter === "ready", () => { this.stateFilter = "ready"; }))
          .child(chip("st-blocked", "Blocked", this.stateFilter === "blocked", () => { this.stateFilter = "blocked"; }))
          .child(chip("st-waiting", "Waiting", this.stateFilter === "waiting", () => { this.stateFilter = "waiting"; }))
          .child(chip("st-running", "Running", this.stateFilter === "running", () => { this.stateFilter = "running"; }))
      ))
      .when(!isNeedsYou, (el) => el.child(
        h_flex().gap(6).flex_wrap()
          .child(chip("ch-auto", `Project (${this.activeSpace()?.name ?? "All"})`, this.channelFilter === "auto", () => { this.channelFilter = "auto"; }))
          .child(chip("ch-all", "All projects", this.channelFilter === "all", () => { this.channelFilter = "all"; }))
          .children(Object.entries(PROJECTS).map(([repoId, label]) => chip(`ch-${repoId}`, label, this.channelFilter === repoId, () => { this.channelFilter = repoId; })))
      ))
      .when(!isNeedsYou && visibleRows.length === 0, (el) => el.child(div().p(20).text_size(12.5).text_color(c.dim).child(isHistory ? "No board or recorded task history." : "No active canonical project tasks.")))
      .child(isNeedsYou ? this.renderNeedsYouInbox(c) : isHistory ? this.renderTaskHistory(c, visibleRows) : v_flex().gap(7).children(activeEls));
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

  renderProvenancePill(c, u, mono, badge, id = null) {
    if (!badge) return null;
    const bg = badge.tone === "done" ? c.doneBg : badge.tone === "accent" ? c.accentBg : u.tileBg;
    const col = badge.tone === "done" ? c.doneText : badge.tone === "accent" ? c.accent : c.dim;
    const el = div()
      .px(5.5).py(1).rounded(4)
      .bg(bg)
      .text_size(9.5).font_family(mono).font_weight(500)
      .text_color(col)
      .whitespace_nowrap()
      .child(badge.label);
    return id ? el.id(id) : el;
  }

  finopsApiSpendInfo() {
    const totals = this.snap?.finops?.totals;
    const prov = this.snap?.finops?.provenance?.apiSpend ?? null;
    const usd = typeof totals?.api_spend_usd === "number" && Number.isFinite(totals.api_spend_usd)
      ? totals.api_spend_usd
      : null;
    const eur = typeof totals?.api_spend_eur === "number" && Number.isFinite(totals.api_spend_eur)
      ? totals.api_spend_eur
      : null;
    const present = (usd !== null && usd > 0) || (eur !== null && eur > 0) ||
      (usd !== null && Boolean(prov?.verified_at));
    if (!present) return null;
    return { usd: usd ?? 0, eur, badge: finopsProvenanceBadge(prov) };
  }

  renderScorecardCard(c, u, mono) {
    const sc = this.snap?.scorecard;
    if (!sc || typeof sc !== "object" || (!sc.factory && !sc.hilbert)) return null;
    const fmtNum = (v) => (typeof v === "number" && Number.isFinite(v) ? String(Math.round(v)) : "—");
    const fmtPct = (v) => (typeof v === "number" && Number.isFinite(v)
      ? (Math.abs(v - Math.round(v)) < 0.05 ? `${Math.round(v)}%` : `${v.toFixed(1)}%`)
      : "—");
    const fmtRounds = (v) => (typeof v === "number" && Number.isFinite(v) ? `${Number(v.toFixed(1))}r` : "—");
    const fmtTok = (v) => (typeof v === "number" && Number.isFinite(v)
      ? (v >= 1_000_000 ? `${(v / 1_000_000).toFixed(1)}M` : v >= 1000 ? `${Math.round(v / 1000)}k` : String(Math.round(v)))
      : "—");
    const fmtUsd = (v) => (typeof v === "number" && Number.isFinite(v)
      ? (v > 0 && v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`)
      : "—");
    const fmtDur = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0
      ? (v === 0 ? "0s" : fmtMs(v))
      : "—");

    const blocks = [];
    const renderWinRow = (winKey, primary, secondary) =>
      v_flex().px(8).py(5.5).gap(2.5).rounded(6).bg(u.tileBg)
        .child(
          h_flex().items_center().justify_between().gap(6)
            .child(div().text_size(9.8).font_family(mono).font_weight(600).text_color(c.dim).whitespace_nowrap().child(winKey))
            .child(div().flex_1().min_w(0).text_size(10.2).font_family(mono).text_color(u.hero).truncate().child(primary))
        )
        .child(div().text_size(9.8).font_family(mono).text_color(c.faint).truncate().child(secondary));

    if (sc.factory && typeof sc.factory === "object") {
      const fRows = ["24h", "7d"]
        .filter((k) => sc.factory[k] && typeof sc.factory[k] === "object")
        .map((k) => {
          const w = sc.factory[k];
          const primary = `${fmtNum(w.merged)} merged · ${fmtPct(w.first_pass_pct)} 1st · ${fmtRounds(w.avg_rounds)} · ${fmtDur(w.median_duration_ms)}`;
          const secondary = `${fmtTok(w.tokens)} tok · ${fmtPct(w.cache_hit_pct)} cache · API ${fmtUsd(w.api_equivalent_usd)} · pocket ${fmtUsd(w.pocket_usd)}`;
          return renderWinRow(k, primary, secondary);
        });
      if (fRows.length) {
        blocks.push(
          v_flex().gap(5)
            .child(div().text_size(10.2).font_weight(500).text_color(c.soft).child("Factory"))
            .children(fRows)
        );
      }
    }

    if (sc.hilbert && typeof sc.hilbert === "object") {
      const hRows = ["24h", "7d"]
        .filter((k) => sc.hilbert[k] && typeof sc.hilbert[k] === "object")
        .map((k) => {
          const w = sc.hilbert[k];
          const primary = `${fmtNum(w.turns)} turns · ${fmtNum(w.tool_calls)} tools · ${fmtPct(w.cache_hit_pct)} cache`;
          const secondary = `${fmtTok(w.tokens)} tok · API ${fmtUsd(w.api_equivalent_usd)} · pocket ${fmtUsd(w.pocket_usd)}`;
          return renderWinRow(k, primary, secondary);
        });
      if (hRows.length) {
        blocks.push(
          v_flex().gap(5)
            .child(div().text_size(10.2).font_weight(500).text_color(c.soft).child("Hilbert"))
            .children(hRows)
        );
      }
    }

    if (!blocks.length) return null;
    return v_flex()
      .id("scorecard-card")
      .p(11).gap(8).rounded(10).bg(u.cardBg).border(1).border_color(u.border)
      .child(
        h_flex().items_center().justify_between().gap(6)
          .child(div().text_size(10.5).font_weight(500).text_color(c.dim).child("Scorecard"))
          .child(div().text_size(9.8).font_family(mono).text_color(c.faint).whitespace_nowrap().child("24h / 7d"))
      )
      .children(blocks);
  }

  renderBar(c, label, valueText, pct, color, badge = null) {
    const u = this.uiTokens(c);
    const mono = this.monoFont();
    const clamped = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0));
    return v_flex().gap(5)
      .child(
        h_flex().items_center().justify_between().gap(8)
          .child(
            h_flex().items_center().gap(6).min_w(0)
              .child(div().text_size(11.5).text_color(c.soft).truncate().child(label))
              .when(Boolean(badge), (el) => el.child(this.renderProvenancePill(c, u, mono, badge)))
          )
          .child(div().text_size(11).font_family(mono).text_color(c.dim).whitespace_nowrap().child(valueText))
      )
      .child(
        div().w_full().h(6).rounded(3).bg(u.track)
          .when(clamped > 0, (el) => el.child(div().h_full().w(`${Math.max(3, Math.round(clamped))}%`).rounded(3).bg(color)))
      );
  }

  snapshotFresh() {
    if (this.error || !this.snap?.ts) return false;
    const rawTs = this.snap.ts;
    const ts = typeof rawTs === "number" ? rawTs : Date.parse(rawTs);
    if (!Number.isFinite(ts)) return false;
    const age = Date.now() - ts;
    return age >= 0 && age <= POLL_MS * 2;
  }

  workerMachineState() {
    const machineMatches = machines().filter((machineInfo) => machineInfo?.name === "cloud-worker");
    const vmMatches = (this.snap?.finops?.computeVms ?? []).filter((item) => ["cloud-bb-worker", "cloud-worker"].includes(String(item?.id ?? item?.name ?? "")));
    const machine = machineMatches.length === 1 ? machineMatches[0] : null;
    const vm = vmMatches.length === 1 ? vmMatches[0] : null;
    const state = String(vm?.state ?? vm?.status ?? vm?.powerState ?? vm?.power_state ?? "").toLowerCase();
    const rawUsageTs = vm?.usageUpdatedAt ?? vm?.usage_updated_at ?? vm?.sampledAt ?? vm?.sampled_at ?? null;
    const usageTs = typeof rawUsageTs === "number" ? rawUsageTs : Date.parse(rawUsageTs);
    const usageAge = Number.isFinite(usageTs) ? Date.now() - usageTs : Infinity;
    const stopped = ["stopped", "terminated", "suspended"].includes(state);
    const machineReady = machine?.layout === "ready";
    const consistent = Boolean(machine && vm) && (
      (state === "running" && machineReady) ||
      (stopped && typeof machine?.layout === "string" && !machineReady)
    );
    return {
      machine,
      vm,
      state,
      metered: vm?.source === "metered",
      ready: machineReady && state === "running",
      fresh: this.snapshotFresh() && usageAge >= 0 && usageAge <= WORKER_USAGE_FRESH_MS,
      consistent,
      exact: machineMatches.length === 1 && vmMatches.length === 1,
    };
  }

  factoryIdle() {
    if (this.snap?.boardStatus?.ok !== true) return false;
    if (!Array.isArray(this.snap?.slots) || !Array.isArray(this.snap?.running) || !Array.isArray(this.snap?.activeTrees)) return false;
    if (this.snap.slots.length || this.snap.running.length) return false;
    return !this.snap.activeTrees.some((tree) => ["running", "working", "active", "in_progress", "rework"].includes(String(tree?.status ?? "").toLowerCase()));
  }

  workerVmIdle() {
    const vm = this.workerMachineState().vm;
    if (!vm) return false;
    let observedZero = false;
    const fields = [
      ["activeTasks", "active_tasks", "activeTaskCount", "active_task_count"],
      ["activeSlots", "active_slots", "activeSlotCount", "active_slot_count"],
      ["claimedTasks", "claimed_tasks", "claimedTaskCount", "claimed_task_count"],
    ];
    for (const aliases of fields) {
      for (const field of aliases.filter((name) => vm[name] != null)) {
        const value = vm[field];
        if (Array.isArray(value)) return false;
        if (!Number.isInteger(value) || value < 0) return false;
        if (value > 0) return false;
        observedZero = true;
      }
    }
    return observedZero;
  }

  canWakeWorker() {
    const state = this.workerMachineState();
    return state.exact && state.consistent && state.fresh && state.metered && ["stopped", "terminated", "suspended"].includes(state.state);
  }

  canSleepWorker() {
    const state = this.workerMachineState();
    return state.exact && state.consistent && state.fresh && state.metered && state.ready && state.state === "running" && this.workerVmIdle() && this.factoryIdle();
  }

  wakeWorker(cx) {
    if (this.wakingWorker) return;
    if (!this.canWakeWorker()) {
      this.machineActionStatus = "wake unavailable: worker VM state is not a fresh stopped/terminated/suspended metered state";
      cx?.notify?.();
      return;
    }
    this.wakingWorker = true;
    this.machineActionStatus = "wake requested";
    cx?.notify?.();
    cx?.spawn?.(async (cx2) => {
      try {
        const result = await exec("__DF_WORKER_HOME__/.local/bin/df-wake-worker", [], { on: "cloud-brain", timeout: 12000 });
        const code = execResultCode(result);
        this.machineActionStatus = code === 0 ? "wake command accepted" : `wake failed with status ${code ?? "unknown"}`;
      } catch (error) {
        this.machineActionStatus = `wake failed: ${safeLogText(error?.message ?? error, 160)}`;
      }
      await cx2.sleep?.(30000);
      this.wakingWorker = false;
      cx2.notify?.();
    });
  }

  requestSleepWorker(cx) {
    if (!this.canSleepWorker()) {
      this.machineActionStatus = "sleep unavailable: worker is not verified running, ready and idle from a fresh snapshot";
      cx?.notify?.();
      return;
    }
    this.sleepConfirm = true;
    this.machineActionStatus = "confirm worker VM stop";
    cx?.notify?.();
  }

  cancelSleepWorker(cx) {
    this.sleepConfirm = false;
    this.machineActionStatus = "worker stop cancelled";
    cx?.notify?.();
  }

  confirmSleepWorker(cx) {
    if (this.sleepingWorker) return;
    if (!this.sleepConfirm || !this.canSleepWorker()) {
      this.sleepConfirm = false;
      this.machineActionStatus = "sleep rejected: worker state changed or snapshot is stale";
      cx?.notify?.();
      return;
    }
    this.sleepingWorker = true;
    this.sleepConfirm = false;
    this.machineActionStatus = "graceful worker stop requested";
    cx?.notify?.();
    cx?.spawn?.(async (cx2) => {
      let markerArmed = false;
      try {
        const markRes = await exec("__DF_WORKER_HOME__/.local/bin/df-sleep-worker", [], { on: "cloud-brain", timeout: 12000 });
        const markCode = execResultCode(markRes);
        if (markCode !== 0) {
          this.machineActionStatus = `worker sleep marker failed with status ${markCode ?? "unknown"}`;
        } else {
          markerArmed = true;
          const result = await exec("sudo", ["-n", "systemctl", "--no-ask-password", "--no-block", "poweroff"], { on: "cloud-worker", timeout: 12000 });
          const code = execResultCode(result);
          if (code === 0) {
            this.machineActionStatus = "graceful worker stop accepted";
          } else {
            await exec("__DF_WORKER_HOME__/.local/bin/df-sleep-worker", ["--clear"], { on: "cloud-brain", timeout: 8000 }).catch(() => {});
            this.machineActionStatus = `worker stop failed with status ${code ?? "unknown"}`;
          }
        }
      } catch (error) {
        if (markerArmed) {
          await exec("__DF_WORKER_HOME__/.local/bin/df-sleep-worker", ["--clear"], { on: "cloud-brain", timeout: 8000 }).catch(() => {});
        }
        this.machineActionStatus = `worker stop failed: ${safeLogText(error?.message ?? error, 160)}`;
      }
      this.sleepingWorker = false;
      cx2.notify?.();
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
    const minElapsedMs = isShort ? 600_000 : winSec <= 8 * 86400 ? 6 * 3_600_000 : 24 * 3_600_000;
    const warmingUp = usedPct > 0.1 && usedPct < 85 && elapsedMs != null && elapsedMs < minElapsedMs;
    const highUsageAtReset = !isShort && usedPct >= 85 && elapsedMs === 0;
    let ratePerDay = null;
    let ratePerHour = null;
    let projectedEndPct = usedPct;
    let hitAtMs = null;
    let msToCap = null;
    if (elapsedMs > 0 && usedPct > 0.1 && (elapsedMs >= minElapsedMs || (!isShort && usedPct >= 85))) {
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
    const hitsCap = projectedEndPct > 100 || usedPct >= 100 || highUsageAtReset;
    const urgent = hitsCap && (remPct <= 25 || (msToCap != null && msToCap <= 48 * 3600000));
    return {
      usedPct, remPct, winSec, winMs, isShort,
      nowMs, startMs, resetAtMs, remMs, elapsedMs, elapsedFrac,
      ratePerDay, ratePerHour, projectedEndPct,
      hitsCap, urgent, hitAtMs, msToCap, warmingUp, highUsageAtReset,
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
                if (b.kind === "pending") return div().flex_1();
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
      const cloudBadge = finopsProvenanceBadge(
        sd.provenance ?? this.snap?.finops?.totals?.provenance ?? this.snap?.finops?.provenance?.billing
      );
      const todayCloudBadge = finopsProvenanceBadge(
        this.snap?.finops?.totals?.todayProvenance ??
        this.snap?.finops?.provenance?.todaySpend ??
        this.snap?.finops?.provenance?.vmSpend ??
        sd.provenance ?? this.snap?.finops?.totals?.provenance ?? this.snap?.finops?.provenance?.billing
      );
      const todayBadgeNote = todayCloudBadge && (!cloudBadge || todayCloudBadge.label !== cloudBadge.label)
        ? ` (${todayCloudBadge.label})`
        : "";
      const apiSpend = this.finopsApiSpendInfo();

      mainCard = v_flex().p(12).gap(10).rounded(10).bg(u.cardBg).border(1).border_color(u.border)
        .child(
          v_flex().gap(3)
            .child(
              h_flex().items_center().justify_between().gap(8)
                .child(
                  h_flex().items_center().gap(6).min_w(0)
                    .child(div().text_size(14.5).font_weight(600).text_color(u.hero).truncate().child(`Month €${monthActual.toFixed(2)} spent`))
                    .when(Boolean(cloudBadge), (el) => el.child(this.renderProvenancePill(c, u, mono, cloudBadge, "trends-cloud-provenance")))
                )
                .child(div().text_size(10.5).font_family(mono).text_color(c.faint).whitespace_nowrap().child(`${pctOfCap}% of credit`))
            )
            .child(div().text_size(10.5).text_color(c.dim).truncate().child(`Today €${todayActual.toFixed(2)}${todayBadgeNote} · AI Ultra credit €${effMonthCap.toFixed(2)}/mo`))
            .when(Boolean(apiSpend), (el) => {
              const usdTxt = apiSpend.usd > 0 && apiSpend.usd < 0.01 ? apiSpend.usd.toFixed(4) : apiSpend.usd.toFixed(2);
              const eurTxt = apiSpend.eur !== null
                ? (apiSpend.eur > 0 && apiSpend.eur < 0.01 ? apiSpend.eur.toFixed(4) : apiSpend.eur.toFixed(2))
                : null;
              return el.child(
                div().text_size(10.2).font_family(mono).text_color(c.soft).truncate()
                  .child(`Metered API $${usdTxt}${eurTxt !== null ? ` (€${eurTxt})` : ""}`)
              );
            })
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
        } else if (pace.highUsageAtReset) {
          statusTxt = "Near limit · pace unavailable";
          statusCol = pace.remPct <= 12 ? c.danger : c.accent;
        } else if (pace.warmingUp) {
          statusTxt = "Early window · warming up";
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
        let pts = Array.isArray(w.points) ? w.points.filter((pt) =>
          Number.isFinite(pt?.ts) && Number.isFinite(pt?.usedPct) && (pace.startMs == null || pt.ts >= pace.startMs)
        ) : [];
        for (let k = pts.length - 1; k > 0; k--) {
          if (pts[k - 1].usedPct - pts[k].usedPct >= 20) {
            pts = pts.slice(k);
            break;
          }
        }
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
          } else if (pace.warmingUp || pace.highUsageAtReset) {
            bars.push({ kind: "pending" });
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
      let rightTxt;
      if (p.usedPct >= 100) rightTxt = "at limit";
      else if (p.highUsageAtReset) rightTxt = "near limit";
      else if (p.warmingUp) rightTxt = "warming up";
      else if (p.hitsCap && p.hitAtMs) {
        rightTxt = p.msToCap != null && p.msToCap < 20 * 3600000 ? `~${this.fmtShortTime(p.hitAtMs)}` : this.fmtShortDate(p.hitAtMs);
      } else rightTxt = `safe · ~${p.projectedEndPct}%`;
      const tone = p.warmingUp ? c.dim : p.remPct <= 12 ? c.danger : p.hitsCap ? c.accent : c.doneText;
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

    const scorecardCard = this.renderScorecardCard(c, u, mono);
    return v_flex().gap(12)
      .child(pillStrip)
      .when(Boolean(mainCard), (el) => el.child(mainCard))
      .child(summaryCard)
      .when(Boolean(scorecardCard), (el) => el.child(scorecardCard));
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
    const monthFromTotals = this.snap?.finops?.totals?.spentMonthCostEur;
    const monthActual = typeof monthFromTotals === "number" && Number.isFinite(monthFromTotals)
      ? monthFromTotals
      : (this.snap?.finops?.estimatedMonthCostEur ?? 0);
    const monthProj = this.snap?.finops?.totals?.projectedMonthCostEur;
    const todayFromTotals = this.snap?.finops?.totals?.spentTodayCostEur;
    const todayActual = typeof todayFromTotals === "number" && Number.isFinite(todayFromTotals)
      ? todayFromTotals
      : vms.reduce((a, v) => a + (Number(v.costTodayEur) || 0), 0);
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
            if (!pace.urgent || (!pace.hitAtMs && !pace.highUsageAtReset)) return null;
            const txt = pace.usedPct >= 100
              ? "cap"
              : (pace.highUsageAtReset
                  ? "near cap"
                  : (pace.msToCap != null && pace.msToCap < 20 * 3600000
                  ? `~${this.fmtShortTime(pace.hitAtMs)}`
                  : `${this.fmtShortDate(pace.hitAtMs)}`));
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
        section("FinOps", (() => {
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

          const monthSpendBadge = finopsProvenanceBadge(
            this.snap?.finops?.totals?.provenance ?? this.snap?.finops?.provenance?.billing ?? this.snap?.finops?.spendDynamics?.provenance
          );
          const todaySpendBadge = finopsProvenanceBadge(
            this.snap?.finops?.totals?.todayProvenance ??
            this.snap?.finops?.provenance?.todaySpend ??
            this.snap?.finops?.provenance?.vmSpend ??
            this.snap?.finops?.totals?.provenance ??
            this.snap?.finops?.provenance?.billing ??
            this.snap?.finops?.spendDynamics?.provenance
          );
          const creditsBadge = finopsProvenanceBadge(this.snap?.finops?.provenance?.credits);
          const apiSpend = this.finopsApiSpendInfo();

          const kpiTile = (title, rightHint, rightHintColor, bigVal, subCap, pct, badge = null, tileId = null) => {
            const tile = v_flex().flex_1().min_w(0).p(11).gap(6).rounded(10).bg(u.cardBg).border(1).border_color(u.border)
              .child(
                h_flex().items_center().justify_between().gap(4)
                  .child(
                    h_flex().items_center().gap(5).min_w(0)
                      .child(div().text_size(10.5).font_weight(500).text_color(c.dim).truncate().child(title))
                      .when(Boolean(badge), (el) => el.child(this.renderProvenancePill(c, u, mono, badge)))
                  )
                  .when(Boolean(rightHint), (el) => el.child(div().text_size(10).font_family(mono).text_color(rightHintColor ?? c.faint).whitespace_nowrap().child(rightHint)))
              )
              .child(
                h_flex().items_baseline().gap(5).min_w(0)
                  .child(div().text_size(15.5).font_family(mono).font_weight(600).text_color(u.hero).whitespace_nowrap().child(bigVal))
                  .child(div().text_size(10.5).font_family(mono).text_color(c.faint).truncate().child(subCap))
              )
              .child(miniBar(pct, spendCol(pct)));
            return tileId ? tile.id(tileId) : tile;
          };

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
            const rawLabel = String(cr.label ?? cr.id ?? "Credit");
            const shortLabel = isMonthly
              ? rawLabel.replace(/Google AI Ultra Cloud Credit/i, "AI Ultra")
              : rawLabel.replace(/GCP Welcome Credit/i, "GCP Welcome");
            const rowBadge = finopsProvenanceBadge(
              cr.provenanceSource ? { source: cr.provenanceSource, verified_at: cr.verifiedAt ?? null } : null
            );
            const unit = isMonthly
              ? `€${rem.toFixed(2)} / €${monthly.toFixed(2)} · mo`
              : Number.isFinite(total) && total > 0
                ? `€${rem.toFixed(2)}${cr.expires ? ` · ${fmtExp(cr.expires)}` : ""}`
                : `€${rem.toFixed(2)}`;
            return { sortKey: isMonthly ? 0 : 1, el: this.renderBar(c, shortLabel, unit, pct, col, rowBadge) };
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

          const scorecardCard = this.renderScorecardCard(c, u, mono);
          const finopsChildren = [
            h_flex().gap(8)
              .child(kpiTile("Today", null, null, `€${todayActual.toFixed(2)}`, `/ €${DAY_LIMIT_EUR.toFixed(2)}`, effDayPct, todaySpendBadge, "finops-spend-today"))
              .child(kpiTile("Month", monthActual <= effMonthCap ? "€0 pocket" : null, c.doneText, `€${monthActual.toFixed(2)}`, `/ €${effMonthCap.toFixed(2)}`, effMonthPct, monthSpendBadge, "finops-spend-month")),
            ...(apiSpend ? [
              h_flex().id("finops-api-spend").px(11).py(8).items_center().justify_between().gap(8)
                .rounded(10).bg(u.cardBg).border(1).border_color(u.border)
                .child(
                  h_flex().items_center().gap(6).min_w(0)
                    .child(div().text_size(10.8).font_weight(500).text_color(c.soft).truncate().child("Metered API"))
                    .when(Boolean(apiSpend.badge), (el) => el.child(this.renderProvenancePill(c, u, mono, apiSpend.badge)))
                )
                .child(
                  div().text_size(11.5).font_family(mono).font_weight(600).text_color(u.hero).whitespace_nowrap()
                    .child(`$${apiSpend.usd > 0 && apiSpend.usd < 0.01 ? apiSpend.usd.toFixed(4) : apiSpend.usd.toFixed(2)}${apiSpend.eur !== null ? ` · €${apiSpend.eur > 0 && apiSpend.eur < 0.01 ? apiSpend.eur.toFixed(4) : apiSpend.eur.toFixed(2)}` : ""}`)
                ),
            ] : []),
            h_flex().gap(8)
              .child(vmTile("cloud-hub", hubMonth))
              .child(vmTile("cloud-worker", workerMonth)),
            v_flex().p(11).gap(9).rounded(10).bg(u.cardBg).border(1).border_color(u.border)
              .child(
                h_flex().items_center().justify_between().gap(6)
                  .child(div().text_size(10.5).font_weight(500).text_color(c.dim).child("Credits"))
                  .when(Boolean(creditsBadge), (el) => el.child(this.renderProvenancePill(c, u, mono, creditsBadge, "finops-credits-provenance")))
              )
              .children(creditRows)
              .when(quotaRows.length > 0, (el) => el
                .child(div().w_full().h(1).bg(u.border).my(1))
                .child(div().text_size(10.5).font_weight(500).text_color(c.dim).child("Quotas"))
                .children(quotaRows)),
            ...(scorecardCard ? [scorecardCard] : []),
          ];
          return finopsChildren;
        })())
      )
      .child(
        section("Machines", hosts.length ? hosts.map((h) => {
          const nice = cleanHostName(h.host);
          const m = mList.find((x) => x.name === nice || x.name === h.host);
          const workerState = nice === "cloud-worker" ? this.workerMachineState() : null;
          const canWake = nice === "cloud-worker" && this.canWakeWorker();
          const canSleep = nice === "cloud-worker" && this.canSleepWorker();
          const isOnline = h.live === true || m?.layout === "ready";
          const isWorker = nice === "cloud-worker";
          const statusTxt = isWorker
            ? this.wakingWorker
              ? "waking…"
              : this.sleepingWorker
                ? "stopping…"
                : workerState?.fresh
                  ? workerState.state || "unknown"
                  : "stale/unknown"
            : h.live === true
              ? ""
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
                        .child(div().size(6.5).rounded(4).flex_none().bg(isOnline ? c.doneText : (this.wakingWorker || this.sleepingWorker) && isWorker ? c.accent : c.faint))
                        .child(div().text_size(12).font_weight(500).text_color(u.title).child(nice))
                    )
                    .child(
                      h_flex().items_center().gap(8).flex_none()
                        .when(Boolean(statusTxt), (el) =>
                          el.child(div().text_size(10.5).text_color((this.wakingWorker || this.sleepingWorker) && isWorker ? c.accent : c.faint).child(statusTxt))
                        )
                        .when(canWake && !this.wakingWorker, (el) =>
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
                        .when(canSleep && !this.sleepingWorker && !this.sleepConfirm, (el) =>
                          el.child(
                            div()
                              .id("sleep-cloud-worker")
                              .px(8)
                              .py(2)
                              .rounded(6)
                              .bg(u.tileBg)
                              .border(1)
                              .border_color(u.border)
                              .text_size(10.5)
                              .text_color(c.accent)
                              .hover((s) => s.bg(c.hover).border_color(c.accent))
                              .on_click((_e, cx) => this.requestSleepWorker(cx))
                              .child("Sleep")
                          )
                        )
                        .when(isWorker && this.sleepConfirm, (el) =>
                          el.child(
                            h_flex().gap(4)
                              .child(div().id("confirm-sleep-cloud-worker").px(8).py(2).rounded(6).bg(c.dangerBg).border(1).border_color(c.danger).text_size(10.5).text_color(c.danger).on_click((_e, cx) => this.confirmSleepWorker(cx)).child("Confirm stop VM"))
                              .child(div().id("cancel-sleep-cloud-worker").px(8).py(2).rounded(6).bg(u.tileBg).border(1).border_color(u.border).text_size(10.5).text_color(c.dim).on_click((_e, cx) => this.cancelSleepWorker(cx)).child("Cancel"))
                          )
                        )
                    )
                )
                .when(Boolean(subLine), (el) =>
                  el.child(div().text_size(10).font_family(mono).text_color(c.faint).truncate().child(subLine))
                )
                .when(isWorker && Boolean(this.machineActionStatus), (el) =>
                  el.child(div().text_size(10).font_family(mono).text_color(c.dim).truncate().child(this.machineActionStatus))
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
    this.syncInspectTask();
    const c = palette();
    const sp = this.activeSpace();
    const running = (this.snap?.running ?? []).length;
    const queued = this.scopedTasks().filter((t) => t.state === "ready").length;
    const pulseMode = this.tab === "map" && !this.expanded && !this.forceFullMap && (this.size?.width ?? 430) < 640;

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
        .on_click((_e, cx) => {
          this.tab = id;
          if (id === "map") this.scheduleEvidence(cx);
          cx.notify();
        })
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
