import { View, div, svg, image } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, run, openOverlay, theme, window, shared, setShared, layout, settings } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Same as the agents mod: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

// A tab Herdr named (unnamed, or after its program) follows its agent's live
// title, as the agents list does; a name the person gave stays.
function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

export class NavigationHistory {
  constructor() { this.entries = []; this.index = -1; }
  push({spaceId, tabId}) {
    if (spaceId == null || tabId == null) return;
    const here = this.entries[this.index];
    if (here?.spaceId === spaceId && here.tabId === tabId) return;
    this.entries.splice(this.index + 1, Infinity, {spaceId, tabId});
    if (this.entries.length > 20) this.entries.shift();
    this.index = this.entries.length - 1;
  }
  nextIndex(step, allowed) {
    for (let i = this.index + step; i >= 0 && i < this.entries.length; i += step) if (allowed(this.entries[i])) return i;
    return -1;
  }
  move(step, allowed) {
    const i = this.nextIndex(step, allowed);
    if (i < 0) return null;
    this.index = i;
    return this.entries[i];
  }
  goBack(allowed = () => true) { return this.move(-1, allowed); }
  goForward(allowed = () => true) { return this.move(1, allowed); }
}

const controllerTab = (tab) => /^(?:DF|L2) #\d+$/.test(String(tab?.name ?? ""));
const samePair = (a, b) => a && b && a.spaceId === b.spaceId && a.tabId === b.tabId;
const pairOf = (space, tab) => space && tab ? { spaceId: space.id, tabId: tab.id } : null;

export default class Tabs extends View {
  init() {
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    this.history = new NavigationHistory();
    this.transition = null;
    try { this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}"); } catch { this.panels = {}; }
    if (!this.panels || typeof this.panels !== "object" || Array.isArray(this.panels)) this.panels = {};
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
  }

  optInKeys(allSpaces) {
    const keys = new Set();
    const list = shared("df.openFactoryTabs");
    if (!Array.isArray(list)) return keys;
    for (const entry of list) {
      const space = allSpaces.find((s) => s.id === entry?.spaceId);
      const tab = space?.tabs?.find((t) => t.id === entry?.tabId);
      if (tab && controllerTab(tab)) keys.add(`${space.id}\0${tab.id}`);
    }
    return keys;
  }

  visibleTabs(space, keys) {
    return (space?.tabs ?? []).filter((tab) => !controllerTab(tab) || keys.has(`${space.id}\0${tab.id}`));
  }

  pairVisible(allSpaces, keys, pair) {
    const space = allSpaces.find((s) => s.id === pair?.spaceId);
    const tab = space?.tabs?.find((t) => t.id === pair?.tabId);
    return Boolean(tab && (!controllerTab(tab) || keys.has(`${space.id}\0${tab.id}`)));
  }

  activePair(allSpaces, keys) {
    const space = allSpaces.find((s) => s.active);
    if (!space) return null;
    return pairOf(space, this.visibleTabs(space, keys).find((t) => t.active));
  }

  pendingTransition() {
    const pending = shared("df.pendingNavigation");
    if (!pending || typeof pending !== "object" || !pending.target) return null;
    return { kind: "open", ...pending };
  }

  clearPending() {
    if (shared("df.pendingNavigation")) setShared("df.pendingNavigation", null);
  }

  targetMatches(allSpaces, current, target) {
    if (!current || current.spaceId !== target?.spaceId) return false;
    if (target.tabId != null) return current.tabId === target.tabId;
    if (target.tabName == null) return false;
    const space = allSpaces.find((s) => s.id === current.spaceId);
    const tab = space?.tabs?.find((t) => t.id === current.tabId);
    return tab?.name === target.tabName;
  }

  observeNavigation(allSpaces, keys) {
    const current = this.activePair(allSpaces, keys);
    const transition = this.transition ?? this.pendingTransition();
    if (transition) {
      if (Date.now() >= (transition.until ?? 0)) {
        this.transition = null;
        this.clearPending();
      } else {
        const targetGone = transition.target.tabId != null && !this.pairVisible(allSpaces, keys, transition.target);
        if (this.targetMatches(allSpaces, current, transition.target)) {
          if (transition.kind !== "replay") this.history.push(current);
          this.transition = null;
          this.clearPending();
          return;
        }
        if (!current || samePair(current, transition.source) || samePair(current, transition.previous)) {
          if (targetGone) {
            this.transition = null;
            this.clearPending();
          }
          return;
        }
        this.transition = null;
        this.clearPending();
      }
    }
    if (current) this.history.push(current);
  }

  replay(step) {
    const allSpaces = spaces();
    const keys = this.optInKeys(allSpaces);
    const allowed = (pair) => this.pairVisible(allSpaces, keys, pair);
    const target = step < 0 ? this.history.goBack(allowed) : this.history.goForward(allowed);
    if (!target) return;
    const targetSpace = allSpaces.find((s) => s.id === target.spaceId);
    if (!targetSpace) return;
    const activeSpace = allSpaces.find((s) => s.active);
    const source = pairOf(activeSpace, activeSpace?.tabs?.find((t) => t.active));
    const previous = pairOf(targetSpace, targetSpace.tabs?.find((t) => t.active));
    this.transition = { kind: "replay", source, previous, target, until: Date.now() + 1000 };
    setShared("df.pendingNavigation", this.transition);
    if (activeSpace?.id !== target.spaceId) run("space.select", { id: target.spaceId });
    run("tab.select", { id: target.tabId });
  }

  checkpointTooltip(space, tab) {
    if (!controllerTab(tab)) return null;
    const state = shared("df.checkpointTabs");
    const age = Number.isFinite(state?.at) ? Date.now() - state.at : Infinity;
    if (!state || !Array.isArray(state.rows) || age < 0 || age > 2 * 10000) return null;
    const matches = state.rows.filter((row) => row?.spaceId === space?.id && row?.tabId === tab?.id && row?.tabName === tab?.name);
    if (matches.length !== 1) return null;
    const row = matches[0];
    return typeof row.line === "string" && row.line ? row.line : null;
  }

  visibleNeighbor(direction) {
    const allSpaces = spaces();
    const keys = this.optInKeys(allSpaces);
    const space = allSpaces.find((s) => s.active);
    const shown = this.visibleTabs(space, keys);
    if (!space || !shown.length) return;
    const active = shown.findIndex((tab) => tab.active);
    let next;
    if (active >= 0) next = shown[(active + direction + shown.length) % shown.length];
    else next = direction > 0 ? shown[0] : shown[shown.length - 1];
    if (next) run("tab.select", { id: next.id });
  }

  // One tab per wheel notch. A touchpad or smooth-scrolling mouse sends many
  // small events per gesture: a short swipe or one smoothed notch (about
  // 25 px) switches one tab, a longer swipe keeps going a tab per 60 px, at
  // most one every 100 ms so each shows.
  wheel(e) {
    if (e.delta_lines) {
      if (e.delta_lines.y) this.visibleNeighbor(e.delta_lines.y > 0 ? -1 : 1);
      return;
    }
    const s = this.swipe, now = Date.now();
    // Phases often arrive only as moves (a macOS touchpad included): a pause
    // or a turn starts a new gesture.
    if (e.touch_phase === "started" || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || now - s.last < 100) return;
    s.acc -= Math.sign(s.acc) * need;
    s.steps++;
    s.last = now;
    this.visibleNeighbor(e.delta.y > 0 ? -1 : 1);
  }

  // The side panel is remembered per space: switching shows that space's choice
  // (closed if it never had one), and opening or closing it records it.
  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null, want = enabled.includes(stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) { run("layout.select", { stack: "panel-body", child: want }); run("layout.show", { id: "panel" }); }
          else run("layout.hide", { id: "panel" });
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  render() {
    const t = theme();
    const allSpaces = spaces();
    const keys = this.optInKeys(allSpaces);
    const space = allSpaces.find(p => p.active);
    const shown = this.visibleTabs(space, keys);
    this.observeNavigation(allSpaces, keys);
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const allowed = (pair) => this.pairVisible(allSpaces, keys, pair);
    const backIndex = this.history.nextIndex(-1, allowed);
    const forwardIndex = this.history.nextIndex(1, allowed);
    const nav = (id, glyph, index, step) => {
      const enabled = index >= 0;
      return div().id(id).size(24).flex_none().flex().items_center().justify_center().rounded(6).text_size(13)
        .text_color(enabled ? t.dim : t.faint ?? t.dim)
        .on_mouse_down("left", stop)
        .when(enabled, el => el.cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground)).on_click(() => this.replay(step)))
        .child(glyph);
    };
    const item = (c, i) => {
      const lead = panes().find(p => p.tab === c.id && p.program?.agent) ?? panes().find(p => p.tab === c.id);
      const program = lead?.program;
      const name = label(c, lead);
      const tooltip = this.checkpointTooltip(space, c);
      return h_flex().id(`tab-${c.id}`).h(29).px(10).gap(7).rounded(7).items_center().flex_none().text_size(12.8)
        .when(Boolean(tooltip), el => el.tooltip(tooltip))
        // A rename or status dot on this or an earlier tab can push the active one out.
        .when(i <= active, el => el.on_size_change((_size, cx) => { this.scroll.scroll_to_item(active); cx.notify(); }))
        .border(1).border_color(c.active ? t.border : t.chrome).bg(c.active ? t.raised : t.chrome).text_color(c.active ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover))
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = i; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          const liveSpace = spaces().find((s) => s.id === space.id);
          const dragged = from == null ? null : liveSpace?.tabs?.find((tab) => tab.id === shown[from]?.id);
          const target = liveSpace?.tabs?.find((tab) => tab.id === c.id);
          if (!target) return;
          if (from !== null && from !== i && dragged) run("tab.move", { id: dragged.id, index: liveSpace.tabs.findIndex(x => x.id === target.id) + 1 });
          else run("tab.select", { id: target.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14)))
        .child(div().max_w(170).truncate().child(c.zoomed ? `${name} Z` : name))
        .when(c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(c.status === "blocked" || c.status === "done", el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active, el => el.child(div().id(`close-${c.id}`).text_color(t.dim).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
    };
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 10;
    const panel = find(root, "panel"), body = find(root, "panel-body");
    const enabled = [...new Set([...(shared("workspace.panels") ?? ["files", "changes"]), "factory-map"])];
    this.syncPanel(space, panel, body, enabled);
    const panelButton = (id, label, icon) => {
      const on = panel && !panel.hidden && body?.active === id;
      return h_flex().id(`panel-${id}`).h(26).px(8).gap(5).flex_none().items_center().rounded(6)
        .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click(() => {
          if (on) run("layout.hide", { id: "panel" });
          else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
        }).child(svg(icon).size(14)).child(label);
    };
    return h_flex().size_full().min_w(0).px(10).pl(lightsPadding).gap(3).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .on_mouse_up("left", () => { this.pressed = null; })
      .on_scroll_wheel(e => this.wheel(e))
      .child(nav("nav-back", "←", backIndex, -1))
      .child(nav("nav-forward", "→", forwardIndex, 1))
      .child(h_flex().id("tab-scroll").flex_1().min_w(0).h_full().items_center().gap(3).overflow_x_scrollbar().track_scroll(this.scroll)
        .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } })
        .children(shown.map(item)))
      .child(button("tab-new", "+", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 })))
      .when(enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
      .when(enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))
      .child(panelButton("factory-map", "Map", "mods/factory-map/mark.svg"))
      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/df-tabs/win-min.svg").size(16) : "−", () => run("window.minimize")))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/df-tabs/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
        .child(button("close-window", w.platform === "windows" ? svg("mods/df-tabs/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"))));
  }
}
