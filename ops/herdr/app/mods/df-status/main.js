import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { checking, spaces, theme, run, exec, setShared, focused, nextCommand, notify } from "herdr";
import { quoteSelectionIntoTerminal } from "../df-menu/quote.js";

const SNAPSHOT_URL = "__DF_SNAPSHOT_URL__";
const POLL_MS = 15000;
const MONTH_LIMIT_EUR = 35.0;

function shortModel(model = "") {
  const s = String(model || "").trim();
  if (/fusion-gpt-6-2/i.test(s)) return "devin-fusion";
  return s
    .replace(/^opencode-go\//i, "")
    .replace(/^openai\//i, "")
    .replace(/^acp-devin\//i, "")
    .replace(/^gemini-4-neon-?/i, "neon-")
    .replace(/^claude-opus-/i, "opus-")
    .replace(/^claude-sonnet-/i, "sonnet-")
    .replace(/-medium$/i, "-med")
    .replace(/-$/, "")
    .slice(0, 18);
}

function numericTask(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return value;
  return null;
}

function nativeIdentity(name) {
  const match = String(name ?? "").match(/^(DF|L2) #(\d+)$/);
  return match ? { taskId: match[2], role: match[1] === "DF" ? "worker" : "critic" } : null;
}

function knownRole(value) {
  const role = String(value ?? "").toLowerCase();
  if (role === "worker") return "worker";
  if (["critic", "l2", "l2_critic"].includes(role)) return "critic";
  return null;
}

function sessionIdentity(session) {
  const tab = nativeIdentity(session?.tabName);
  const taskId = numericTask(session?.taskId ?? session?.task_id);
  const role = knownRole(session?.role);
  const conflict = Boolean(
    (taskId && tab && taskId !== tab.taskId) ||
    (role && tab && role !== tab.role)
  );
  return { taskId: taskId ?? tab?.taskId ?? null, role: tab?.role ?? role, conflict };
}

function activeNativeIdentity(space) {
  const tab = space?.tabs?.find((t) => t.active);
  return { tab, ...(nativeIdentity(tab?.name) ?? { taskId: null, role: null }) };
}

function newest(candidates) {
  return candidates.reduce((best, session) => !best || session.ageSec < best.ageSec ? session : best, null);
}

function machineName(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "local";
}

function consistentWithNative(session, active) {
  const identity = sessionIdentity(session);
  if (identity.conflict) return false;
  if (active.taskId && identity.taskId && identity.taskId !== active.taskId) return false;
  if (active.role && identity.role && identity.role !== active.role) return false;
  return true;
}

function matchSpaceSession(sessions, space) {
  if (!Array.isArray(sessions) || !sessions.length || !space) return null;
  const spaceName = String(space.name ?? "").toLowerCase();
  const machine = machineName(space.machine);
  const candidates = sessions.filter((session) =>
    Number.isFinite(session?.ageSec) && session.ageSec >= 0 && session.ageSec < 3600 &&
    String(session.space ?? "").toLowerCase() === spaceName &&
    machineName(session.host) === machine
  );
  if (!candidates.length) return null;

  const active = activeNativeIdentity(space);
  if (active.tab?.id != null) {
    const tabBound = candidates.filter((session) => session.tabId != null && String(session.tabId) === String(active.tab.id));
    if (tabBound.length) {
      const exactTab = tabBound.filter((session) => consistentWithNative(session, active));
      return exactTab.length ? newest(exactTab) : null;
    }
  }
  if (!active.taskId) {
    const unbound = candidates.filter((session) => session.tabId == null);
    return unbound.length ? newest(unbound) : null;
  }

  const identified = candidates.filter((session) => session.tabId == null && sessionIdentity(session).taskId === active.taskId && consistentWithNative(session, active));
  if (identified.length === 1) return identified[0];
  const matchingRole = identified.filter((session) => sessionIdentity(session).role === active.role);
  return matchingRole.length === 1 ? matchingRole[0] : null;
}

function snapshotNativeSession(snapshot, space, active) {
  if (!active.taskId || !Array.isArray(snapshot?.activeTrees)) return null;
  const live = new Set(["running", "working", "rework"]);
  const matches = snapshot.activeTrees.filter((tree) =>
    String(tree?.taskId ?? "") === active.taskId &&
    tree?.slot?.herdrSpaceId === space?.id &&
    live.has(String(tree?.status ?? "").toLowerCase())
  );
  if (matches.length !== 1) return null;
  const tree = matches[0];
  if (active.role === "worker") return { model: tree.worker?.model, ctxPct: tree.worker?.contextPct };
  const stage = (tree.stages ?? []).find((item) => item?.kind === "l2_critic" && String(item?.status ?? "").toLowerCase() === "running");
  return stage ? { model: stage.model, ctxPct: stage.contextPct } : null;
}

export default class DarkfactoryStatus extends View {
  init(_props, cx) {
    this.hub = null;
    this.snap = null;
    if (checking()) return;
    cx.spawn(async (cx) => {
      for (;;) {
        await this.refresh();
        cx.notify();
        await cx.sleep(POLL_MS);
      }
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "quote") {
          const focus = focused();
          const terminal = focus?.shown ?? focus?.terminal;
          if (focus?.selection != null && typeof terminal === "string" && terminal.length) {
            try {
              await quoteSelectionIntoTerminal({ terminal, run, exec, notify });
            } catch (error) {
              notify({ title: "Quote failed", body: String(error?.message ?? error), level: "warning", timeout: 2500 });
            }
          }
        }
        cx.notify();
      }
    });
  }

  async refresh() {
    try {
      const res = await exec("__DF_HUB_HOME__/.local/bin/df-herdr-telemetry", [], { on: "cloud-hub", timeout: 15000 });
      if (res.code === 0 && res.stdout) {
        const parsed = JSON.parse(res.stdout.trim());
        this.hub = parsed;
        setShared("df.telemetry", parsed);
      } else {
        this.hub = null;
        setShared("df.telemetry", null);
      }
    } catch {
      this.hub = null;
      setShared("df.telemetry", null);
    }
    setShared("df.roles", this.hub?.roles ?? null);
    try {
      const r = await fetch(SNAPSHOT_URL);
      if (r.ok) {
        const data = await r.json();
        this.snap = data;
        setShared("df.snapshot", {
          ts: data.ts ?? null,
          boardOk: typeof data.boardStatus?.ok === "boolean" ? data.boardStatus.ok : null,
          running: Array.isArray(data.running) ? data.running.length : null,
          queued: Array.isArray(data.queued) ? data.queued.length : null,
          needsOwner: Array.isArray(data.needsOwner) ? data.needsOwner.length : null,
          needsYouCount: Number.isSafeInteger(data.needsYouCount) ? data.needsYouCount : null,
          monthEur: Number.isFinite(data.finops?.estimatedMonthCostEur) ? data.finops.estimatedMonthCostEur : null,
        });
      } else {
        this.snap = null;
        setShared("df.snapshot", null);
      }
    } catch {
      this.snap = null;
      setShared("df.snapshot", null);
    }
  }

  toggleFactoryMap(tab) {
    if (tab) setShared("df.mapTab", tab);
    run("layout.select", { stack: "panel-body", child: "factory-map" });
    run("layout.show", { id: "panel" });
  }

  render() {
    const t = theme();
    const space = spaces().find((s) => s.active);
    const activeNative = activeNativeIdentity(space);
    const activeSess = matchSpaceSession(this.hub?.sessions, space) ?? snapshotNativeSession(this.snap, space, activeNative);

    const board = this.snap?.boardStatus;
    const running = this.snap?.running;
    const queued = this.snap?.queued;
    const needsOwner = this.snap?.needsOwner;
    const canonicalNeeds = Number.isSafeInteger(this.snap?.needsYouCount) ? this.snap.needsYouCount : null;
    const queueText = !this.snap
      ? "Board offline"
      : board?.ok === true && Array.isArray(running) && Array.isArray(queued) && Array.isArray(needsOwner)
        ? canonicalNeeds === null
          ? `${running.length} running · ${queued.length} queued · ${needsOwner.length} owner`
          : `${running.length} running · ${queued.length} queued`
        : "Queue unavailable";

    const windows = this.hub?.agyQuota?.windows;
    const quotaPart = (label) => {
      const win = Array.isArray(windows) ? windows.find((w) => w?.label === label && Number.isFinite(w.remPct)) : null;
      return win ? `${label} ${Math.round(win.remPct)}%` : null;
    };
    const monthEur = this.snap?.finops?.estimatedMonthCostEur;
    const budgetParts = [quotaPart("Gemini 5h"), quotaPart("Gemini 7d")].filter(Boolean);
    if (this.snap?.finops?.ok !== false && Number.isFinite(monthEur)) budgetParts.push(`€${monthEur.toFixed(2)}/€${MONTH_LIMIT_EUR}`);
    const budgetText = budgetParts.length ? budgetParts.join(" · ") : "Quota / budget unavailable";

    const ctx = Number.isFinite(activeSess?.ctxPct) ? `${Math.round(activeSess.ctxPct)}%` : "—";
    const modelText = `${shortModel(activeSess?.model) || "Model unavailable"} · ctx ${ctx}`;
    const machine = space ? machineName(space.machine) : null;
    const hostText = !space ? "Host unavailable" : machine === "local" ? "This computer" : machine;

    const pill = (id, text, onClick) => h_flex().id(id).px(7).h(20).rounded(5).items_center().min_w(0)
      .when(Boolean(onClick), el => el.cursor_pointer().hover(s => s.bg(t.hover)).on_click(onClick))
      .child(div().truncate().child(text));

    return h_flex()
      .size_full()
      .px(12)
      .gap(8)
      .items_center()
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(11.4)
      .text_color(t.muted)
      .child(pill("df-host-pill", hostText, null))
      .child(pill("df-ctx-pill", modelText, () => this.toggleFactoryMap("sessions")))
      .child(pill("df-board-pill", queueText, () => this.toggleFactoryMap("board")))
      .when(Number.isSafeInteger(canonicalNeeds) && canonicalNeeds > 0, el =>
        el.child(pill("df-needs-you-pill", `Needs you · ${canonicalNeeds}`, () => this.toggleFactoryMap("needsYou"))))
      .child(pill("df-quota-pill", budgetText, () => this.toggleFactoryMap("fleet")));
  }
}
