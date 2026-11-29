import { View, div } from "gpui-kit";
import { h_flex, v_flex, TextView, ScrollHandle } from "gpui-base";
import { checking, exec, machines, panes, props, run, settings, shared, terminals } from "herdr";

const SNAPSHOT_URL = "__DF_SNAPSHOT_URL__";

const DARK = {
  bg: "#0c0c0e", surface: "#161618", raised: "#1e1e22", hover: "#26262b",
  line: "#2b2b30", text: "#fafafa", soft: "#d4d4d8", dim: "#9b9b9b", faint: "#686868",
  accent: "#e9a23b", accentBg: "#2f271c", done: "#3f7f57", doneText: "#70a784", doneBg: "#3f7f572e",
  danger: "#db6b67", dangerBg: "#db6b6724",
};
const LIGHT = {
  bg: "#faf8f5", surface: "#f3f1ed", raised: "#ece9e3", hover: "#e6e2da",
  line: "#0000001e", text: "#1c1917", soft: "#292524", dim: "#66615b", faint: "#8c867e",
  accent: "#955f12", accentBg: "#fdf5e9", done: "#3f7f57", doneText: "#2f6745", doneBg: "#3f7f571c",
  danger: "#b5443e", dangerBg: "#b5443e1c",
};

const palette = () => (settings()?.dark === false ? LIGHT : DARK);

function fmtMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem ? `${m}m ${rem}s` : `${m}m`;
}

function stripDuplicateTitle(raw, title) {
  if (!raw) return "";
  const lines = raw.split(/\r?\n/);
  const first = (lines[0] ?? "").replace(/^#+\s*/, "").trim();
  const cleanTitle = String(title ?? "").replace(/^#+\s*/, "").trim();
  if (first && cleanTitle && first === cleanTitle && lines.length > 1) {
    return lines.slice(1).join("\n").replace(/^\s*\n/, "");
  }
  return raw;
}

export default class TaskCardView extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.taskId = String(p.id ?? "");
    this.title = p.title ?? `Task #${this.taskId}`;
    this.channel = p.channel ?? "darkfactory";
    this.state = p.state ?? "ready";
    this.folder = p.folder ?? null;
    this.machine = p.machine ?? "cloud-worker";
    this.hostedOn = p.hostedOn ?? "cloud-hub";
    this.liveAttempt = null;
    this.detail = null;
    this.runInfo = null;
    this.gitInfo = null;
    this.loading = true;
    this.waking = false;
    this.showRaw = false;
    this.scroll = ScrollHandle.new();
    this.inspectTaskTs = null;

    if (checking()) return;
    cx.spawn(async (cx) => {
      await this.loadAll();
      cx.notify();
    });
  }

  async loadAll() {
    this.loading = true;
    // 1. Fetch live snapshot for run stages & board task metadata
    try {
      const r = await fetch(SNAPSHOT_URL);
      if (r.ok) {
        const snap = await r.json();
        const trees = [...(snap.activeTrees ?? [])].reverse();
        this.runInfo = trees.find((tr) => String(tr.taskId) === this.taskId) ?? null;
        for (const ch of snap.boardExplorer?.channels ?? []) {
          const hit = (ch.tasks ?? []).find((t) => String(t.id) === this.taskId);
          if (hit) {
            this.title = hit.title ?? this.title;
            this.state = hit.state ?? this.state;
            this.channel = hit.channel ?? ch.name;
            break;
          }
        }
      }
    } catch {}

    // 2. Fetch full Board card description from cloud-brain
    try {
      const res = await exec(
        "bash",
        ["-lc", `TOK=$(cat ~/.config/darkfactory/board-token); curl -sS -H "Authorization: Bearer $TOK" "http://127.0.0.1:44100/api/board/messages/${this.taskId}?limit=1"`],
        { on: "cloud-brain", timeout: 4000 }
      );
      if (res.code === 0 && res.stdout) {
        const d = JSON.parse(res.stdout);
        const msg = d.message ?? d.task ?? d;
        this.detail = msg;
        if (msg?.text) {
          const firstLine = String(msg.text).split("\n")[0].replace(/^#+\s*/, "").trim();
          if (firstLine) this.title = firstLine;
        }
        if (msg?.task?.state) this.state = msg.task.state;
      }
    } catch {}

    // 3. Fetch live attempt.json + git info ONLY if target worker is online
    if (this.isWorkerOnline()) {
      try {
        const aRes = await exec("cat", ["__DF_WORKER_HOME__/.local/state/darkfactory/daemon-state/attempt.json"], { on: "cloud-worker", timeout: 3000 });
        if (aRes.code === 0 && aRes.stdout) {
          const att = JSON.parse(aRes.stdout);
          const attId = att?.taskId ?? att?.task_id;
          if (att && String(attId) === this.taskId) this.liveAttempt = att;
        }
      } catch {}
    }
    if (this.folder && this.isWorkerOnline()) {
      try {
        const res = await exec(
          "bash",
          ["-lc", "git rev-parse --abbrev-ref HEAD 2>/dev/null; echo '---'; git log --oneline -n 5 2>/dev/null; echo '---'; git status -s 2>/dev/null | head -n 8"],
          { on: this.machine || null, cwd: this.folder, timeout: 4000 }
        );
        if (res.code === 0 && res.stdout) {
          const [branch, commits, dirty] = res.stdout.split("---\n");
          this.gitInfo = {
            branch: (branch ?? "").trim(),
            commits: (commits ?? "").trim().split("\n").filter(Boolean),
            dirty: (dirty ?? "").trim().split("\n").filter(Boolean),
          };
        }
      } catch {}
    }
    this.loading = false;
  }

  isWorkerOnline() {
    if (!this.machine) return true;
    const m = machines().find((x) => x.name === this.machine || x.name === "cloud-worker" || x.name === "cloud-worker");
    return Boolean(m && m.layout === "ready");
  }

  wakeWorker(cx) {
    if (this.waking) return;
    this.waking = true;
    cx.notify();
    cx.spawn(async (cx2) => {
      try {
        await exec("__DF_WORKER_HOME__/.local/bin/df-wake-worker", [], { on: "cloud-brain", timeout: 12000 });
      } catch {}
      await cx2.sleep(30000);
      this.waking = false;
      cx2.notify();
    });
  }

  openShellPane() {
    const dir = this.folder || "~/projects/darkfactory";
    if (this.hostedOn === "cloud-worker") {
      run("terminal.open", { place: "right", folder: dir, name: `#${this.taskId} shell` });
      return;
    }
    run("terminal.open", {
      place: "right",
      name: `#${this.taskId} shell`,
      argv: ["ssh", "-t", "cloud-worker", `cd ${dir} && exec bash -l`],
    });
  }

  findLiveHcTerminal() {
    const prefix = `df-${this.taskId}-`;
    return (
      terminals().find((t) => String(t.name ?? "").startsWith(prefix)) ??
      terminals().find((t) => String(t.labels?.["darkfactory.task"] ?? "") === this.taskId) ??
      null
    );
  }

  openLiveAgentPane() {
    const liveTerm = this.findLiveHcTerminal();
    if (liveTerm) {
      const existingPane = panes().find((p) => p.terminal === liveTerm.address);
      if (existingPane) {
        run("pane.focus", { id: existingPane.id });
        return;
      }
      run("terminal.keep", { terminal: liveTerm.address });
      return;
    }
    if (this.hostedOn === "cloud-worker") {
      run("terminal.open", {
        place: "right",
        name: `#${this.taskId} live`,
        argv: ["__DF_WORKER_HOME__/.local/bin/df-watch-task", String(this.taskId)],
      });
      return;
    }
    run("terminal.open", {
      place: "right",
      name: `#${this.taskId} live`,
      argv: ["__DF_HUB_HOME__/.local/bin/df-watch-task", this.taskId],
    });
  }

  syncInspectTask() {
    const req = shared("df.inspectTask");
    if (!req || typeof req !== "object" || typeof req.taskId !== "string" ||
        !/^\d{1,7}$/.test(this.taskId) || req.taskId !== this.taskId) return;
    const now = Date.now();
    if (!Number.isSafeInteger(req.ts) || req.ts <= 0 || req.ts > now + 1000 || now - req.ts > 60000) return;
    if (this.inspectTaskTs !== null && req.ts <= this.inspectTaskTs) return;
    this.inspectTaskTs = req.ts;
    this.showRaw = false;
    this.scroll?.scroll_to_item?.(0);
  }

  render() {
    this.syncInspectTask();
    const c = palette();
    const stColor = this.state === "ready" || this.state === "done" ? c.doneText : this.state === "blocked" ? c.danger : c.accent;
    const stBg = this.state === "ready" || this.state === "done" ? c.doneBg : this.state === "blocked" ? c.dangerBg : c.accentBg;
    const rawDesc = String(this.detail?.text ?? this.detail?.description ?? this.detail?.body ?? "").trim();
    const specMd = stripDuplicateTitle(rawDesc, this.title);
    const stages = this.runInfo?.stages ?? [];
    const workerOnline = this.isWorkerOnline();

    const btn = (id, label, accent, onClick) =>
      div()
        .id(id)
        .px(11)
        .py(6)
        .rounded(7)
        .text_size(12)
        .font_weight(500)
        .bg(accent ? c.accentBg : c.surface)
        .border(1)
        .border_color(accent ? c.accent : c.line)
        .text_color(accent ? c.accent : c.soft)
        .cursor_pointer()
        .hover((s) => s.bg(c.hover).text_color(c.text))
        .on_click(onClick)
        .child(label);

    const card = (title, children, headerRight = null) =>
      v_flex()
        .p(16)
        .gap(10)
        .rounded(12)
        .bg(c.surface)
        .border(1)
        .border_color(c.line)
        .child(
          h_flex().items_center().justify_between().gap(8)
            .child(div().text_size(10.8).font_weight(600).text_color(c.faint).child(title.toUpperCase()))
            .when(Boolean(headerRight), (el) => el.child(headerRight))
        )
        .children(children);

    const modeToggle = rawDesc
      ? div()
          .id("tc-md-toggle")
          .px(7)
          .py(2)
          .rounded(5)
          .bg(c.raised)
          .border(1)
          .border_color(c.line)
          .text_size(10.5)
          .text_color(c.dim)
          .cursor_pointer()
          .hover((s) => s.bg(c.hover).text_color(c.text))
          .on_click((_e, cx) => {
            this.showRaw = !this.showRaw;
            cx.notify();
          })
          .child(this.showRaw ? "Formatted" : "Raw MD")
      : null;

    return v_flex()
      .id("task-card-scroll")
      .size_full()
      .min_h(0)
      .px(22)
      .py(20)
      .pb(36)
      .gap(14)
      .bg(c.bg)
      .overflow_y_scroll()
      .track_scroll(this.scroll)
      // Header
      .child(
        v_flex().gap(8)
          .child(
            h_flex().items_center().justify_between().gap(10)
              .child(
                h_flex().items_center().gap(8)
                  .child(div().px(8).py(2.5).rounded(6).bg(c.accentBg).border(1).border_color(c.accent).text_size(11.8).font_weight(600).text_color(c.accent).child(`#${this.taskId}`))
                  .child(div().px(8).py(2.5).rounded(6).bg(stBg).text_size(11.5).font_weight(500).text_color(stColor).child(this.state))
                  .child(div().text_size(11.5).text_color(c.dim).child(this.channel))
              )
              .child(
                h_flex().items_center().gap(6)
                  .child(
                    div()
                      .id("tc-settle")
                      .px(8)
                      .py(3)
                      .rounded(6)
                      .bg(c.surface)
                      .border(1)
                      .border_color(c.line)
                      .text_size(11)
                      .text_color(c.dim)
                      .cursor_pointer()
                      .hover((s) => s.bg(c.hover).text_color(c.text))
                      .on_click(() => run("tab.settle", {}))
                      .child("Settle")
                  )
                  .child(
                    div()
                      .id("tc-refresh")
                      .px(8)
                      .py(3)
                      .rounded(6)
                      .bg(c.surface)
                      .border(1)
                      .border_color(c.line)
                      .text_size(11)
                      .text_color(c.dim)
                      .cursor_pointer()
                      .hover((s) => s.bg(c.hover).text_color(c.text))
                      .on_click((_e, cx) => { cx.spawn(async (cx2) => { await this.loadAll(); cx2.notify(); }); })
                      .child(this.loading ? "Loading…" : "Refresh")
                  )
              )
          )
          .child(div().text_size(17).font_weight(600).text_color(c.text).child(this.title))
          .child(
            h_flex().gap(8).pt(4).items_center().flex_wrap()
              .when(workerOnline, (el) =>
                el
                  .child(btn("tc-logs", "Watch Live Agent & Checks ↗", true, () => this.openLiveAgentPane()))
                  .child(btn("tc-shell", "Split Worker Terminal", false, () => this.openShellPane()))
              )
              .when(!workerOnline, (el) =>
                el
                  .child(
                    div().px(10).py(5).rounded(7).bg(c.surface).border(1).border_color(c.line).text_size(11.5).text_color(c.dim)
                      .child(this.waking ? "cloud-worker waking…" : "cloud-worker sleeping · read-only preview")
                  )
                  .when(!this.waking, (el2) =>
                    el2.child(btn("tc-wake", "Wake worker", true, (_e, cx) => this.wakeWorker(cx)))
                  )
              )
          )
      )
      // Pipeline run summary if this task has run history
      .when(Boolean(this.runInfo || this.liveAttempt), (el) => {
        const execModel = this.liveAttempt?.executor?.model ?? this.liveAttempt?.model ?? this.liveAttempt?.triad?.worker?.model;
        const execProvider = this.liveAttempt?.executor?.provider ?? this.liveAttempt?.triad?.worker?.provider;
        const modelLabel = execModel
          ? `${execModel}${execProvider ? ` (${execProvider})` : ""}`
          : (this.runInfo?.worker?.model && this.runInfo.worker.model !== "default" ? this.runInfo.worker.model : "default");
        const statusLabel = this.liveAttempt?.phase ?? this.runInfo?.status ?? "running";
        const elapsedLabel = fmtMs(this.runInfo?.elapsedMs);
        return el.child(
          card(`Factory Run · ${statusLabel}${elapsedLabel !== "—" ? ` (${elapsedLabel})` : ""}`, [
            h_flex().gap(8).flex_wrap()
              .child(div().px(8).py(4).rounded(6).bg(c.raised).text_size(11.5).text_color(c.soft).child(`Model: ${modelLabel}`))
              .child(div().px(8).py(4).rounded(6).bg(c.raised).text_size(11.5).text_color(c.soft).child(`Rounds: ${this.runInfo?.rounds ?? 0}`))
              .child(div().px(8).py(4).rounded(6).bg(c.raised).text_size(11.5).text_color(c.soft).child(`Rework: ${this.runInfo?.reworkRounds ?? 0}`)),
            h_flex().gap(6).flex_wrap().children(
              stages.map((st) => {
                const isHoldCritic = st.kind === "l2_critic" && (statusLabel === "hold" || this.state === "blocked");
                const ok = !isHoldCritic && ["pass", "passed", "ok", "done"].includes(String(st.status));
                const bad = isHoldCritic || ["fail", "failed", "blocked"].includes(String(st.status));
                return h_flex().px(9).py(5).gap(6).items_center().rounded(7).bg(c.raised).border(1).border_color(ok ? c.done : bad ? c.danger : c.line)
                  .child(div().size(6).rounded(3).bg(ok ? c.done : bad ? c.danger : c.faint))
                  .child(div().text_size(11.5).text_color(c.soft).child(st.kind))
                  .child(div().text_size(10.8).text_color(ok ? c.doneText : bad ? c.danger : c.dim).child(st.status ?? "pending"));
              })
            ),
          ])
        );
      })
      // Specification / Description (Native GPUI Markdown via TextView.markdown)
      .child(
        card(
          "Specification & Criteria",
          [
            rawDesc
              ? (this.showRaw
                  ? div().text_size(12.2).text_color(c.soft).font_family("monospace").child(rawDesc)
                  : div().w_full().text_size(13).text_color(c.soft).child(
                      TextView.markdown(`tc-spec-md-${this.taskId}`, specMd || rawDesc)
                        .selectable(true)
                        .raw_html(false)
                    ))
              : div().text_size(12.6).text_color(c.dim).child(
                  this.loading ? "Loading card details from Board…" : "No extended specification recorded on this card."
                ),
          ],
          modeToggle
        )
      )
      // Repository & Recent Commits
      .when(Boolean(this.gitInfo), (el) =>
        el.child(
          card(`Repository · ${this.gitInfo.branch || "detached"}`, [
            ...this.gitInfo.commits.map((line) => {
              const sp = line.indexOf(" ");
              const sha = sp > 0 ? line.slice(0, sp) : line;
              const msg = sp > 0 ? line.slice(sp + 1) : "";
              return h_flex().gap(8).items_center()
                .child(div().px(6).py(1.5).rounded(4).bg(c.raised).text_size(11).text_color(c.accent).child(sha))
                .child(div().flex_1().min_w(0).text_size(12).text_color(c.soft).truncate().child(msg));
            }),
            ...(this.gitInfo.dirty.length ? [div().pt(4).text_size(11).text_color(c.dim).child(`Uncommitted changes: ${this.gitInfo.dirty.length} files`)] : []),
          ])
        )
      );
  }
}
