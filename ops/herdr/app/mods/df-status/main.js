import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { checking, spaces, agents, machines, theme, settings, run, window, keys, exec, setShared, layout } from "herdr";

const SNAPSHOT_URL = "__DF_SNAPSHOT_URL__";
const POLL_MS = 15000;
const MONTH_LIMIT_EUR = 35.0;
const DAY_LIMIT_EUR = 2.0;

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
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

function matchSpaceSession(sessions, space) {
  if (!Array.isArray(sessions) || !sessions.length || !space) return null;
  const spName = String(space.name ?? "").toLowerCase();
  const spMachine = space.machine ?? "local";
  const exact = sessions.find(
    (s) => String(s.space ?? "").toLowerCase() === spName && (!s.host || s.host === spMachine) && (s.ageSec ?? 999999) < 3600
  );
  if (exact) return exact;
  return sessions.find((s) => String(s.space ?? "").toLowerCase() === spName && (s.ageSec ?? 999999) < 3600) ?? null;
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
  }

  async refresh() {
    try {
      const res = await exec("__DF_HUB_HOME__/.local/bin/df-herdr-telemetry", [], { on: "cloud-hub", timeout: 15000 });
      if (res.code === 0 && res.stdout) {
        const parsed = JSON.parse(res.stdout.trim());
        this.hub = parsed;
        setShared("df.telemetry", parsed);
      }
    } catch {}
    try {
      const r = await fetch(SNAPSHOT_URL);
      if (r.ok) {
        const data = await r.json();
        this.snap = data;
        setShared("df.snapshot", {
          ts: data.ts,
          boardOk: Boolean(data.boardStatus?.ok),
          running: (data.running ?? []).length,
          queued: (data.queued ?? []).length,
          needsOwner: (data.needsOwner ?? []).length,
          monthEur: data.finops?.estimatedMonthCostEur ?? null,
        });
      }
    } catch {}
  }

  hint() {
    const mac = window()?.platform === "macos";
    const mod = { cmd: mac ? "⌘" : "Ctrl+", ctrl: mac ? "⌃" : "Ctrl+", shift: mac ? "⇧" : "Shift+", alt: mac ? "⌥" : "Alt+", option: mac ? "⌥" : "Alt+" };
    const b = keys().find((k) => k.section === "global" && k.action === "app.palette");
    const parts = b && b.keys.endsWith("--") ? [...b.keys.slice(0, -2).split("-"), "-"] : b?.keys.split("-");
    const key = parts && parts.map((p) => mod[p.toLowerCase()] ?? p.toUpperCase()).join("");
    return key ? `${key} commands` : "commands";
  }

  toggleFactoryMap(tab = null) {
    if (tab) setShared("df.mapTab", tab);
    const root = layout();
    const panel = findNode(root, "panel");
    const body = findNode(root, "panel-body");
    const open = panel && !panel.hidden && body?.active === "factory-map";
    if (open && !tab) {
      run("layout.hide", { id: "panel" });
    } else {
      run("layout.select", { stack: "panel-body", child: "factory-map" });
      run("layout.show", { id: "panel" });
    }
  }

  render() {
    const t = theme();
    const isLight = settings()?.dark === false;
    const amber = isLight ? "#955f12" : "#e9a23b";
    const sage = "#3f7f57";
    const red = "#db6b67";

    const space = spaces().find((s) => s.active);
    const list = agents();
    const needs = list.filter((a) => a.status === "blocked").length;

    const allSessions = this.hub?.sessions ?? [];
    const activeSess = matchSpaceSession(allSessions, space);
    const liveCount = allSessions.filter((s) => (s.ageSec ?? 999999) < 900).length;
    const activeSlots = (
      Array.isArray(this.hub?.slots) && this.hub.slots.length
        ? this.hub.slots.filter((sl) => sl && sl.active && sl.taskId)
        : (this.hub?.sessions ?? []).filter((s) => s && s.slot && s.taskId && (s.ageSec ?? 999999) < 900)
    );

    const liveHosts = this.hub?.liveHosts ?? [];
    const targetHostName = space?.machine === "cloud-worker" || space?.machine === "cloud-brain" ? space.machine : "cloud-hub";
    const activeHost = liveHosts.find((h) => h.host === targetHostName && h.live) ?? liveHosts.find((h) => h.live) ?? null;
    const fmtCompactNet = (bps) => {
      if (bps == null || !Number.isFinite(bps)) return "0";
      if (bps < 1024) return `${Math.round(bps)}`;
      if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)}K`;
      return `${(bps / (1024 * 1024)).toFixed(1)}M`;
    };
    const metricChip = (icon, text, color = t.muted) =>
      h_flex().gap(4).items_center()
        .child(svg(`mods/factory-map/${icon}.svg`).size(12.5).text_color(t.dim))
        .child(div().text_color(color).child(text));

    const quotaWins = this.hub?.agyQuota?.windows ?? [];
    const gem5h = quotaWins.find((w) => w.label === "Gemini 5h");
    const gem7d = quotaWins.find((w) => w.label === "Gemini 7d");
    const monthEur = this.snap?.finops?.estimatedMonthCostEur;
    const todayEur = (this.snap?.finops?.computeVms ?? []).reduce((a, v) => a + (Number(v.costTodayEur) || 0), 0);
    const queued = (this.snap?.queued ?? []).length;
    const running = (this.snap?.running ?? []).length;
    const needsOwner = (this.snap?.needsOwner ?? []).length;

    const budgetWarn = (typeof monthEur === "number" && monthEur >= MONTH_LIMIT_EUR * 0.5) || todayEur >= DAY_LIMIT_EUR * 0.5;
    const budgetHot = (typeof monthEur === "number" && monthEur >= MONTH_LIMIT_EUR * 0.8) || todayEur >= DAY_LIMIT_EUR;

    const mList = machines();
    const mState = (name) => {
      const m = mList.find((x) => x.name === name);
      if (!m) return "off";
      if (m.layout === "ready") return "ok";
      if (m.layout === "loading") return "warn";
      return "off";
    };
    const dotColor = (st) => (st === "ok" ? sage : st === "warn" ? amber : red);

    const hasCtx = activeSess && typeof activeSess.ctxPct === "number";
    const sessColor = !activeSess
      ? t.dim
      : hasCtx && activeSess.ctxPct >= 90
        ? red
        : activeSess.warn || !activeSess.cacheWarm
          ? amber
          : t.muted;
    const sessDot = !activeSess
      ? t.dim
      : hasCtx && activeSess.ctxPct >= 90
        ? red
        : activeSess.warn || !activeSess.cacheWarm
          ? amber
          : sage;

    const label = (icon, text) =>
      h_flex().gap(5).items_center().child(svg(`mods/workspace-chrome/${icon}.svg`).size(12.5)).child(text);

    const hostDot = (short, name) =>
      h_flex().gap(4).items_center()
        .child(div().size(6).rounded(3).bg(dotColor(mState(name))))
        .child(short);

    return h_flex()
      .size_full()
      .px(12)
      .gap(14)
      .items_center()
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(11.4)
      .text_color(t.muted)
      .child(label(space?.machine ? "server" : "monitor", space?.machine ?? "This computer"))
      .when(Boolean(space?.branch), (el) => el.child(label("branch", space.branch)))
      .child(
        h_flex().gap(5).items_center()
          .child(div().size(6).rounded(3).bg(needs > 0 ? amber : t.dim))
          .child(`${list.length} ${list.length === 1 ? "agent" : "agents"}`)
          .when(needs > 0, (el) => el.child(div().text_color(amber).child(`· ${needs} need you`)))
      )
      // Dynamic per-space session context/cache pill (click -> Sessions tab)
      .when(Boolean(activeSess), (el) =>
        el.child(
          h_flex()
            .id("df-ctx-pill")
            .px(7)
            .h(20)
            .gap(6)
            .items_center()
            .rounded(5)
            .cursor_pointer()
            .text_color(sessColor)
            .hover((s) => s.bg(t.hover))
            .on_click(() => this.toggleFactoryMap("sessions"))
            .child(div().size(6).rounded(3).bg(sessDot))
            .child(`${activeSess.role} · ${shortModel(activeSess.model)}`)
            .when(hasCtx, (el2) =>
              el2
                .child(div().text_color(t.dim).child("·"))
                .child(`ctx ${Math.round(activeSess.ctxPct)}% (${fmtK(activeSess.totalIn)}/${fmtK(activeSess.maxCtx)})`)
                .when(typeof activeSess.cachePct === "number", (el3) =>
                  el3.child(div().text_color(t.dim).child("·")).child(`cache ${Math.round(activeSess.cachePct)}%`)
                )
                .when((activeSess.compactions ?? 0) > 0, (el3) =>
                  el3.child(div().text_color(t.dim).child(`· ${activeSess.compactions}×`))
                )
            )
            .when(!hasCtx && activeSess.msgCount != null, (el2) =>
              el2.child(div().text_color(t.dim).child(`· ${activeSess.msgCount} msgs`))
            )
            .when(Boolean(dfFmtTps(activeSess.tokPerSec)), (el2) =>
              el2.child(div().text_color(t.dim).child("·")).child(dfFmtTps(activeSess.tokPerSec))
            )
        )
      )
      .when(!activeSess && liveCount > 0, (el) =>
        el.child(
          h_flex()
            .id("df-sessions-pill")
            .px(7)
            .h(20)
            .gap(6)
            .items_center()
            .rounded(5)
            .cursor_pointer()
            .text_color(t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.muted))
            .on_click(() => this.toggleFactoryMap("sessions"))
            .child(div().size(6).rounded(3).bg(sage))
            .child(`${liveCount} live ${liveCount === 1 ? "session" : "sessions"}`)
        )
      )
      .when(activeSlots.length > 0, (el) =>
        el.child(
          h_flex()
            .id("df-slots-pill")
            .px(6)
            .h(20)
            .gap(5)
            .items_center()
            .rounded(5)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click(() => this.toggleFactoryMap("sessions"))
            .children(
              activeSlots.slice(0, 4).map((sl) =>
                h_flex()
                  .px(5)
                  .py(1)
                  .gap(4)
                  .items_center()
                  .rounded(4)
                  .bg(t.hover)
                  .text_size(10.4)
                  .text_color(t.muted)
                  .child(div().size(5).rounded(3).bg(sage))
                  .child(dfSlotBadge(sl) ?? String(sl.slot ?? "S?"))
                  .when(Boolean(dfFmtTps(sl.tokPerSec)), (el2) =>
                    el2.child(div().text_color(t.dim).child(dfFmtTps(sl.tokPerSec)))
                  )
              )
            )
        )
      )
      .child(div().flex_1())
      .when(this.snap != null, (el) =>
        el.child(
          h_flex()
            .id("df-board-pill")
            .px(7)
            .h(20)
            .gap(6)
            .items_center()
            .rounded(5)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click(() => this.toggleFactoryMap("board"))
            .child(div().size(6).rounded(3).bg(running > 0 ? amber : needsOwner > 0 ? amber : sage))
            .child(running > 0 ? `factory ${running} live` : `board ${queued} ready`)
            .when(needsOwner > 0, (el2) => el2.child(div().text_color(amber).child(`· ${needsOwner} owner`)))
        )
      )
      .when(Boolean(gem5h || gem7d || monthEur != null), (el) =>
        el.child(
          h_flex()
            .id("df-quota-pill")
            .px(7)
            .h(20)
            .gap(6)
            .items_center()
            .rounded(5)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click(() => this.toggleFactoryMap("fleet"))
            .when(Boolean(gem5h), (el2) => el2.child(`Gem 5h ${Math.round(gem5h.remPct)}%`))
            .when(Boolean(gem7d), (el2) => el2.child(div().text_color(t.dim).child(`7d ${Math.round(gem7d.remPct)}%`)))
            .when(typeof monthEur === "number", (el2) =>
              el2.child(div().text_color(budgetHot ? red : budgetWarn ? amber : t.dim).child(`${gem5h || gem7d ? "· " : ""}€${monthEur.toFixed(2)}/€${MONTH_LIMIT_EUR}`))
            )
        )
      )
      .when(Boolean(activeHost), (el) =>
        el.child(
          h_flex()
            .id("df-host-metrics-pill")
            .px(7)
            .h(20)
            .gap(8)
            .items_center()
            .rounded(5)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click(() => this.toggleFactoryMap("fleet"))
            .when(activeHost.cpuPct != null, (e2) =>
              e2.child(metricChip("cpu", activeHost.cpuPct < 10 ? `${Number(activeHost.cpuPct).toFixed(1)}%` : `${Math.round(activeHost.cpuPct)}%`, activeHost.cpuPct > 85 ? red : activeHost.cpuPct > 60 ? amber : t.muted))
            )
            .when(activeHost.memPct != null, (e2) =>
              e2.child(metricChip("ram", `${Math.round(activeHost.memPct)}%`, activeHost.memPct > 80 ? red : t.muted))
            )
            .when(activeHost.diskPct != null, (e2) =>
              e2.child(metricChip("disk", `${Math.round(activeHost.diskPct)}%`, activeHost.diskPct > 80 ? red : t.muted))
            )
            .when(activeHost.rxBps != null && activeHost.txBps != null, (e2) =>
              e2.child(metricChip("arrow-down-up", `${fmtCompactNet(activeHost.rxBps)} / ${fmtCompactNet(activeHost.txBps)}`, t.dim))
            )
        )
      )
      .child(
        h_flex().gap(8).items_center()
          .child(hostDot("hub", "cloud-hub"))
          .child(hostDot("brain", "cloud-brain"))
          .child(hostDot("worker", "cloud-worker"))
      )
      .child(div().text_color(t.dim).child(this.hint()));
  }
}
