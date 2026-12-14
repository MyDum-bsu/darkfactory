// Native Herdr GPUI panel for live Darkfactory v3 (Book + Observatory API).
// Compact 4-tab instrument (430px sidebar + expanded full tab) inspired by mdf.majento.ai.

import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, Textarea, TextareaState } from "gpui-base";
import {
  checking,
  exec,
  focused,
  machines,
  notify,
  panes,
  props,
  run,
  settings,
  shared,
  spaces,
  terminals,
} from "herdr";
import {
  DF3_BIN_REL,
  DF3_BOOK_REL,
  DF3_LOCAL_ANSWER_URL,
  DF3_LOCAL_API_URL,
  DF3_REMOTE_ANSWER_URL,
  DF3_REMOTE_API_URL,
  DF3_SERVE_ENV_REL,
  DF3_WEB_URL,
  PROFILES,
  PROJECTS,
  buildAnswerPayload,
  buildRequestCommandArgs,
  buildTaskPipeline,
  dagLayers,
  findHerdrTargetForTask,
  groupByProject,
  normalizeDf3State,
  pickActiveRequest,
  sortRequests,
  statusLabel,
  statusTone,
} from "./workspace.js";

const MOD = "factory-map";
const ASSET = `mods/${MOD}`;
const TAB_NAME = "Factory Map";
const POLL_MS = 10000;

const DARK = {
  bg: "#16171a",
  surface: "#202226",
  well: "#131418",
  key: "#2c3036",
  hover: "#32373e",
  line: "#393d43",
  text: "#f2f2ee",
  soft: "#d6d8dc",
  dim: "#9ea3ad",
  accent: "#f7b461",
  accentBg: "#2e2418",
  done: "#83cfab",
  doneBg: "#1b2c24",
  danger: "#ff9989",
  dangerBg: "#311e1c",
};
const LIGHT = {
  bg: "#ebece9",
  surface: "#fafaf8",
  well: "#e4e6e3",
  key: "#ffffff",
  hover: "#dfe2de",
  line: "#c8ccc9",
  text: "#1a2023",
  soft: "#333c42",
  dim: "#556068",
  accent: "#924400",
  accentBg: "#f9efe2",
  done: "#136643",
  doneBg: "#e3f2eb",
  danger: "#a22a21",
  dangerBg: "#f9e7e5",
};

const palette = () => (settings()?.dark === false ? LIGHT : DARK);

const LOCAL_API_SH = [
  "set -eu",
  `ENV_FILE="$HOME/${DF3_SERVE_ENV_REL}"`,
  '[ -r "$ENV_FILE" ] || exit 2',
  'KEY=$(sed -n \'s/^DF3_OWNER_KEY=//p\' "$ENV_FILE" | head -n 1 | tr -d \'\\r"\\\'\')',
  '[ -n "$KEY" ] || exit 3',
  `printf 'header = "Authorization: Bearer %s"\\n' "$KEY" | curl -fsS --max-time 4 -K - '${DF3_LOCAL_API_URL}'`,
].join("; ");

const LOCAL_STATUS_SH = `exec "$HOME/${DF3_BIN_REL}" status --book "$HOME/${DF3_BOOK_REL}" --json`;

const LOCAL_ANSWER_SH = [
  "set -eu",
  `ENV_FILE="$HOME/${DF3_SERVE_ENV_REL}"`,
  '[ -r "$ENV_FILE" ] || exit 2',
  'KEY=$(sed -n \'s/^DF3_OWNER_KEY=//p\' "$ENV_FILE" | head -n 1 | tr -d \'\\r"\\\'\')',
  '[ -n "$KEY" ] || exit 3',
  'PAYLOAD="$1"',
  `printf 'header = "Authorization: Bearer %s"\\n' "$KEY" | curl -fsS --max-time 6 -X POST -H 'Content-Type: application/json' -K - --data-raw "$PAYLOAD" '${DF3_LOCAL_ANSWER_URL}'`,
].join("; ");

function trunc(s, n) {
  const v = String(s ?? "");
  return v.length > n ? `${v.slice(0, n - 1)}…` : v;
}

function toneColors(c, tone) {
  if (tone === "done") return { fg: c.done, bg: c.doneBg };
  if (tone === "danger") return { fg: c.danger, bg: c.dangerBg };
  if (tone === "accent") return { fg: c.accent, bg: c.accentBg };
  return { fg: c.dim, bg: c.well };
}

export async function fetchLiveDf3State({ ownerKey = "", workerHost = "cloud-worker" } = {}) {
  // 1. Optional direct authenticated HTTPS endpoint when an owner key is explicitly supplied.
  if (ownerKey && typeof globalThis.fetch === "function") {
    try {
      const res = await globalThis.fetch(DF3_REMOTE_API_URL, {
        method: "GET",
        headers: { Authorization: `Bearer ${ownerKey}` },
      });
      if (res?.ok) {
        return normalizeDf3State(await res.json(), "api_https");
      }
    } catch {
      // Fall through to cloud-worker local loopback API / df3 status.
    }
  }

  // 2. Primary zero-setup path: loopback live API on cloud-worker (key stays on cloud-worker).
  try {
    const res = await exec("sh", ["-c", LOCAL_API_SH], { on: workerHost, timeout: 8000 });
    if (res?.code === 0 && res.stdout) {
      return normalizeDf3State(JSON.parse(res.stdout), "api_local");
    }
  } catch {
    // Fall through to read-only df3 status against Book.
  }

  // 3. Guaranteed fallback: read-only `df3 status --book ... --json` on cloud-worker.
  const statusRes = await exec("sh", ["-c", LOCAL_STATUS_SH], { on: workerHost, timeout: 10000 });
  if (statusRes?.code === 0 && statusRes.stdout) {
    return normalizeDf3State(JSON.parse(statusRes.stdout), "book_status");
  }
  throw new Error(statusRes?.stderr?.trim() || "df3 Book unreachable on cloud-worker");
}

export default class FactoryMap extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.expanded = Boolean(p.expanded);
    this.from = p.from ?? null;
    this.ownerKey = typeof p.ownerKey === "string" ? p.ownerKey : "";
    this.tab = "schema"; // "schema" | "queue" | "machines" | "book"
    this.selectedReqId = "";
    this.state = null;
    this.error = null;
    this.loading = false;
    this.actionMessage = null;
    this.composerOpen = false;
    this.composerProject = "darkfactory";
    this.composerProfile = PROJECTS.darkfactory.defaultProfile;
    this.composerBusy = false;
    this.answeringId = null;

    if (typeof TextareaState?.new === "function") {
      this.taskInput = TextareaState.new({ placeholder: "Опишите задачу для df3…", rows: 3 });
      this.outcomeInput = TextareaState.new({ placeholder: "Критерий приёмки (тесты / результат)", rows: 2 });
    } else {
      this.taskInput = { _v: "", value() { return this._v; }, set_value(v) { this._v = String(v ?? ""); } };
      this.outcomeInput = { _v: "", value() { return this._v; }, set_value(v) { this._v = String(v ?? ""); } };
    }

    if (checking()) return;
    cx.spawn(async (cx) => {
      for (;;) {
        await this.refresh();
        cx.notify();
        await cx.sleep(POLL_MS);
      }
    });
  }

  effectiveOwnerKey() {
    const sharedKey = shared("df3.ownerKey");
    return this.ownerKey || (typeof sharedKey === "string" ? sharedKey : "");
  }

  async refresh() {
    this.loading = true;
    try {
      this.state = await fetchLiveDf3State({ ownerKey: this.effectiveOwnerKey() });
      this.error = null;
    } catch (err) {
      this.error = String(err?.message ?? err ?? "df3 unavailable");
    } finally {
      this.loading = false;
    }
  }

  async openWebObservatory() {
    try {
      await exec("sh", ["-c", 'nohup xdg-open "$1" >/dev/null 2>&1 </dev/null &', "_", DF3_WEB_URL], { timeout: 5000 });
      notify({ title: "df3 Observatory", body: DF3_WEB_URL, level: "info", timeout: 2500 });
    } catch {
      notify({ title: "Не удалось открыть браузер", body: DF3_WEB_URL, level: "warning", timeout: 3500 });
    }
  }

  toggleExpand() {
    const f = focused();
    if (this.expanded) {
      if (this.from && spaces().some((s) => s.tabs?.some((t) => t.id === this.from))) {
        run("tab.select", { id: this.from });
      }
      if (f?.tab) run("tab.close", { id: f.tab });
      run("layout.select", { stack: "panel-body", child: MOD });
      run("layout.show", { id: "panel" });
      return;
    }
    run("layout.hide", { id: "panel" });
    const all = spaces();
    const hostSp =
      all.find((s) => s.name === "CTO") ??
      all.find((s) => s.active) ??
      all[0] ??
      null;
    if (!hostSp) return;
    const existing = hostSp.tabs?.find((t) => t.name === TAB_NAME);
    run("space.select", { id: hostSp.id });
    if (existing) run("tab.select", { id: existing.id });
    else run("tab.new", { space: hostSp.id, name: TAB_NAME, mod: MOD, props: { expanded: true, from: f?.tab ?? null } });
  }

  focusTaskTerminal(task) {
    if (!this.state || !task) return false;
    const target = findHerdrTargetForTask(task, this.state, spaces(), terminals(), panes());
    if (!target) {
      notify({
        title: `Терминал ${task.id} не найден`,
        body: `Проект ${task.project} не открыт в Herdr Spaces`,
        level: "warning",
        timeout: 2500,
      });
      return false;
    }
    if (target.kind === "pane") {
      if (target.spaceId) run("space.select", { id: target.spaceId });
      run("pane.focus", { terminal: target.terminal });
      return true;
    }
    if (target.kind === "keep") {
      if (target.spaceId) run("space.select", { id: target.spaceId });
      run("terminal.keep", { terminal: target.terminal });
      return true;
    }
    run("space.select", { id: target.spaceId });
    if (target.tabId) run("tab.select", { id: target.tabId });
    return true;
  }

  async submitNewTask({ project, profile, text, outcome } = {}) {
    if (this.composerBusy) return false;
    const proj = project ?? this.composerProject;
    const prof = profile ?? this.composerProfile;
    const rawText = text ?? this.taskInput.value();
    const rawOutcome = outcome ?? this.outcomeInput.value();
    let argv;
    try {
      argv = buildRequestCommandArgs({ project: proj, profile: prof, text: rawText, outcome: rawOutcome });
    } catch (err) {
      this.actionMessage = `Ошибка формы: ${err.message}`;
      return false;
    }
    this.composerBusy = true;
    this.actionMessage = null;
    try {
      const argsWithHome = [
        "sh",
        "-c",
        `BIN="$HOME/${DF3_BIN_REL}"; BOOK="$HOME/${DF3_BOOK_REL}"; shift 0; exec "$BIN" request --write --book "$BOOK" --project "$1" --profile "$2" --text "$3" --outcome "$4"`,
        "_",
        proj,
        prof,
        argv[argv.indexOf("--text") + 1],
        argv[argv.indexOf("--outcome") + 1],
      ];
      const res = await exec(argsWithHome[0], argsWithHome.slice(1), { on: "cloud-worker", timeout: 12000 });
      if (res?.code !== 0) {
        this.actionMessage = `df3 request отклонён: ${res?.stderr?.trim() || `код ${res?.code ?? "?"}`}`;
        return false;
      }
      this.taskInput.set_value("");
      this.outcomeInput.set_value("");
      this.composerOpen = false;
      this.actionMessage = `Задача записана в ${proj} (${prof})`;
      await this.refresh();
      return true;
    } catch (err) {
      this.actionMessage = `Ошибка отправки: ${err?.message ?? err}`;
      return false;
    } finally {
      this.composerBusy = false;
    }
  }

  async answerQuestion(question, choice, reason = "") {
    if (this.answeringId) return false;
    let payload;
    try {
      payload = buildAnswerPayload({ question, choice, reason });
    } catch (err) {
      this.actionMessage = `Ошибка ответа: ${err.message}`;
      return false;
    }
    this.answeringId = question.id;
    this.actionMessage = null;
    try {
      const token = this.effectiveOwnerKey();
      if (token && typeof globalThis.fetch === "function") {
        const res = await globalThis.fetch(DF3_REMOTE_ANSWER_URL, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!res?.ok) throw new Error(`HTTP ${res?.status ?? "err"}`);
      } else {
        const res = await exec("sh", ["-c", LOCAL_ANSWER_SH, "_", JSON.stringify(payload)], {
          on: "cloud-worker",
          timeout: 10000,
        });
        if (res?.code !== 0) {
          throw new Error(res?.stderr?.trim() || `код ${res?.code ?? "?"}`);
        }
      }
      this.actionMessage = `Ответ на ${question.id} записан в книгу`;
      await this.refresh();
      return true;
    } catch (err) {
      this.actionMessage = `Ответ отклонён: ${err?.message ?? err}`;
      return false;
    } finally {
      this.answeringId = null;
    }
  }

  renderHeader(c) {
    const srcLabel = !this.state
      ? "Офлайн"
      : this.state.source === "book_status"
        ? "Book"
        : "Live API";
    const srcColor = !this.state ? c.danger : c.done;
    const openQCount = this.state?.openQuestions?.length ?? 0;

    return h_flex()
      .px_3()
      .py_2()
      .items_center()
      .justify_between()
      .gap_2()
      .bg(c.surface)
      .border_b_1()
      .border_color(c.line)
      .child(
        h_flex()
          .items_center()
          .gap_2()
          .child(svg().path(`${ASSET}/mark.svg`).size(16).text_color(c.accent))
          .child(div().text_sm().font_semibold().text_color(c.text).child("df3"))
          .child(
            div()
              .id("df3-source-badge")
              .px_2()
              .py(2)
              .rounded_md()
              .bg(c.well)
              .border_1()
              .border_color(c.line)
              .text_xs()
              .text_color(srcColor)
              .child(srcLabel),
          )
          .when(openQCount > 0, (el) =>
            el.child(
              div()
                .id("df3-open-q-pill")
                .px_2()
                .py(2)
                .rounded_md()
                .bg(c.accentBg)
                .text_xs()
                .text_color(c.accent)
                .cursor_pointer()
                .on_click((_e, cx) => {
                  this.tab = "book";
                  cx.notify();
                })
                .child(`Q:${openQCount}`),
            ),
          ),
      )
      .child(
        h_flex()
          .items_center()
          .gap_1()
          .child(
            div()
              .id("df3-web-btn")
              .px_2()
              .py_1()
              .rounded_md()
              .bg(c.key)
              .border_1()
              .border_color(c.line)
              .text_xs()
              .font_semibold()
              .text_color(c.accent)
              .cursor_pointer()
              .on_click((_e, cx) => {
                cx.spawn(async () => this.openWebObservatory());
              })
              .child("Web ↗"),
          )
          .child(
            div()
              .id("df3-refresh-btn")
              .px_2()
              .py_1()
              .rounded_md()
              .bg(c.well)
              .border_1()
              .border_color(c.line)
              .text_xs()
              .text_color(c.soft)
              .cursor_pointer()
              .on_click((_e, cx) => {
                cx.spawn(async (cx) => {
                  await this.refresh();
                  cx.notify();
                });
              })
              .child("↻"),
          )
          .child(
            div()
              .id("df3-expand-btn")
              .px_2()
              .py_1()
              .rounded_md()
              .bg(c.well)
              .border_1()
              .border_color(c.line)
              .text_xs()
              .text_color(c.soft)
              .cursor_pointer()
              .on_click(() => this.toggleExpand())
              .child(this.expanded ? "⤡" : "⤢"),
          ),
      );
  }

  renderTabBar(c) {
    const items = [
      ["schema", "Схема"],
      ["queue", "Очередь"],
      ["machines", "Машины"],
      ["book", "Книга"],
    ];
    return h_flex()
      .px_2()
      .py_1()
      .gap_1()
      .bg(c.well)
      .border_b_1()
      .border_color(c.line)
      .children(
        items.map(([id, label]) => {
          const active = this.tab === id;
          return div()
            .id(`tab-${id}`)
            .flex_1()
            .px_2()
            .py_1()
            .rounded_md()
            .bg(active ? c.key : "transparent")
            .border_1()
            .border_color(active ? c.line : "transparent")
            .text_xs()
            .font_semibold()
            .text_color(active ? c.text : c.dim)
            .text_center()
            .cursor_pointer()
            .on_click((_e, cx) => {
              this.tab = id;
              cx.notify();
            })
            .child(label);
        }),
      );
  }

  renderTaskPipelineCard(c, task) {
    const stages = buildTaskPipeline(task, this.state);
    const tone = toneColors(c, statusTone(task.status));
    return v_flex()
      .id(`schema-task-${task.id}`)
      .p_3()
      .gap_2()
      .rounded_lg()
      .bg(c.surface)
      .border_1()
      .border_color(c.line)
      .cursor_pointer()
      .on_click((_e, cx) => {
        this.focusTaskTerminal(task);
        cx.notify();
      })
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .gap_2()
          .child(
            h_flex()
              .items_center()
              .gap_2()
              .child(div().text_xs().font_semibold().text_color(c.accent).child(task.id))
              .when(Boolean(task.sha), (el) =>
                el.child(div().text_xs().text_color(c.dim).child(task.sha.slice(0, 7))),
              )
              .child(div().text_xs().text_color(c.dim).child(`P${task.priority}`)),
          )
          .child(
            div()
              .px_2()
              .py(2)
              .rounded_md()
              .bg(tone.bg)
              .text_xs()
              .text_color(tone.fg)
              .child(statusLabel(task.status)),
          ),
      )
      .child(div().text_sm().font_semibold().text_color(c.text).child(trunc(task.title, 110)))
      .child(
        h_flex()
          .gap_1()
          .children(
            stages.map((st, idx) => {
              const sc = toneColors(c, statusTone(st.status));
              return h_flex()
                .flex_1()
                .items_center()
                .gap_1()
                .child(
                  v_flex()
                    .id(`stage-${task.id}-${st.key}`)
                    .flex_1()
                    .p_2()
                    .rounded_md()
                    .bg(sc.bg)
                    .border_1()
                    .border_color(c.line)
                    .child(div().text_xs().font_semibold().text_color(sc.fg).child(st.label))
                    .child(div().text_xs().text_color(c.dim).child(trunc(st.sub, 18))),
                )
                .when(idx < stages.length - 1, (el) =>
                  el.child(div().text_xs().text_color(c.dim).child("→")),
                );
            }),
          ),
      );
  }

  renderSchemaTab(c) {
    const reqs = sortRequests(this.state);
    const active = pickActiveRequest(this.state, this.selectedReqId);
    if (!active) {
      return div().p_4().text_sm().text_color(c.dim).child("В книге пока нет просьб.");
    }
    const tasks = this.state.tasks.filter((t) => t.request === active.id);
    const layers = dagLayers(tasks);
    const reqTone = toneColors(c, statusTone(active.status));

    return v_flex()
      .p_3()
      .gap_3()
      .child(
        h_flex()
          .gap_1()
          .flex_wrap()
          .children(
            reqs.slice(0, 8).map((r) => {
              const sel = r.id === active.id;
              return div()
                .id(`req-pill-${r.id}`)
                .px_2()
                .py_1()
                .rounded_md()
                .bg(sel ? c.key : c.well)
                .border_1()
                .border_color(sel ? c.accent : c.line)
                .text_xs()
                .text_color(sel ? c.text : c.dim)
                .cursor_pointer()
                .on_click((_e, cx) => {
                  this.selectedReqId = r.id;
                  cx.notify();
                })
                .child(`${r.id} · ${statusLabel(r.status)}`);
            }),
          ),
      )
      .child(
        v_flex()
          .p_3()
          .gap_1()
          .rounded_lg()
          .bg(c.surface)
          .border_1()
          .border_color(c.line)
          .child(
            h_flex()
              .items_center()
              .justify_between()
              .gap_2()
              .child(
                div()
                  .text_xs()
                  .text_color(c.dim)
                  .child(`${PROJECTS[active.project]?.name ?? active.project} · ${active.id} · ${active.profile}`),
              )
              .child(
                div()
                  .px_2()
                  .py(2)
                  .rounded_md()
                  .bg(reqTone.bg)
                  .text_xs()
                  .text_color(reqTone.fg)
                  .child(statusLabel(active.status)),
              ),
          )
          .child(div().text_sm().font_semibold().text_color(c.text).child(active.title))
          .when(Boolean(active.outcome), (el) =>
            el.child(div().text_xs().text_color(c.dim).child(trunc(active.outcome, 180))),
          ),
      )
      .child(
        tasks.length === 0
          ? div().p_3().text_xs().text_color(c.dim).child("Задачи ещё не спланированы")
          : this.expanded && layers.length > 1
            ? h_flex()
                .gap_3()
                .items_start()
                .children(
                  layers.map((col, idx) =>
                    v_flex()
                      .flex_1()
                      .gap_2()
                      .child(div().text_xs().text_color(c.dim).child(`Этап ${idx + 1}`))
                      .children(col.map((t) => this.renderTaskPipelineCard(c, t))),
                  ),
                )
            : v_flex()
                .gap_2()
                .children(tasks.map((t) => this.renderTaskPipelineCard(c, t))),
      );
  }

  renderQueueTab(c) {
    const groups = groupByProject(this.state);
    const projectIds = this.state.projects.map((p) => p.id);

    return v_flex()
      .p_3()
      .gap_3()
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(
            div()
              .text_xs()
              .text_color(c.dim)
              .child(`Проектов: ${groups.length} · Слотов: ${this.state.slots || "—"}`),
          )
          .child(
            div()
              .id("df3-new-task-toggle")
              .px_3()
              .py_1()
              .rounded_md()
              .bg(c.key)
              .border_1()
              .border_color(c.accent)
              .text_xs()
              .font_semibold()
              .text_color(c.text)
              .cursor_pointer()
              .on_click((_e, cx) => {
                this.composerOpen = !this.composerOpen;
                cx.notify();
              })
              .child(this.composerOpen ? "Скрыть форму" : "+ Новая задача"),
          ),
      )
      .when(this.composerOpen, (el) =>
        el.child(
          v_flex()
            .id("df3-composer")
            .p_3()
            .gap_2()
            .rounded_lg()
            .bg(c.surface)
            .border_1()
            .border_color(c.accent)
            .child(div().text_xs().font_semibold().text_color(c.text).child("Новая задача в df3 Book"))
            .child(
              h_flex()
                .gap_1()
                .flex_wrap()
                .children(
                  projectIds.map((pid) => {
                    const sel = this.composerProject === pid;
                    return div()
                      .id(`compose-proj-${pid}`)
                      .px_2()
                      .py(2)
                      .rounded_md()
                      .bg(sel ? c.key : c.well)
                      .border_1()
                      .border_color(sel ? c.accent : c.line)
                      .text_xs()
                      .text_color(sel ? c.text : c.dim)
                      .cursor_pointer()
                      .on_click((_e, cx) => {
                        this.composerProject = pid;
                        this.composerProfile = PROJECTS[pid]?.defaultProfile ?? "feature";
                        cx.notify();
                      })
                      .child(PROJECTS[pid]?.name ?? pid);
                  }),
                ),
            )
            .child(
              h_flex()
                .gap_1()
                .children(
                  PROFILES.map((prof) => {
                    const sel = this.composerProfile === prof;
                    return div()
                      .id(`compose-prof-${prof}`)
                      .px_2()
                      .py(2)
                      .rounded_md()
                      .bg(sel ? c.accentBg : c.well)
                      .border_1()
                      .border_color(sel ? c.accent : c.line)
                      .text_xs()
                      .text_color(sel ? c.accent : c.dim)
                      .cursor_pointer()
                      .on_click((_e, cx) => {
                        this.composerProfile = prof;
                        cx.notify();
                      })
                      .child(prof);
                  }),
                ),
            )
            .child(
              typeof Textarea?.new === "function"
                ? Textarea.new(this.taskInput)
                : div().id("compose-text-fallback").text_xs().text_color(c.dim).child(this.taskInput.value() || "Текст задачи"),
            )
            .child(
              typeof Textarea?.new === "function"
                ? Textarea.new(this.outcomeInput)
                : div().id("compose-outcome-fallback").text_xs().text_color(c.dim).child(this.outcomeInput.value() || "Критерий приёмки"),
            )
            .child(
              div()
                .id("df3-compose-submit")
                .px_3()
                .py_1()
                .rounded_md()
                .bg(c.key)
                .border_1()
                .border_color(c.accent)
                .text_xs()
                .font_semibold()
                .text_color(c.accent)
                .text_center()
                .cursor_pointer()
                .on_click((_e, cx) => {
                  cx.spawn(async (cx) => {
                    await this.submitNewTask();
                    cx.notify();
                  });
                })
                .child(this.composerBusy ? "Записываем…" : "Записать в книгу"),
            ),
        ),
      )
      .children(
        groups.map(({ project, requests, tasks, activeCount }) =>
          v_flex()
            .id(`queue-project-${project.id}`)
            .p_3()
            .gap_2()
            .rounded_lg()
            .bg(c.surface)
            .border_1()
            .border_color(c.line)
            .child(
              h_flex()
                .items_center()
                .justify_between()
                .child(div().text_xs().font_semibold().text_color(c.text).child(`№${project.rank} ${project.name}`))
                .child(
                  div()
                    .text_xs()
                    .text_color(activeCount > 0 ? c.accent : c.dim)
                    .child(`${tasks.length} зад. · ${project.defaultProfile}`),
                ),
            )
            .when(requests.length > 0, (el) =>
              el.children(
                requests.slice(0, 4).map((req) => {
                  const tc = toneColors(c, statusTone(req.status));
                  return h_flex()
                    .id(`queue-req-${req.id}`)
                    .px_2()
                    .py_1()
                    .rounded_md()
                    .bg(c.well)
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .cursor_pointer()
                    .on_click((_e, cx) => {
                      this.selectedReqId = req.id;
                      this.tab = "schema";
                      cx.notify();
                    })
                    .child(div().text_xs().text_color(c.soft).child(`${req.id} · ${trunc(req.title, 48)}`))
                    .child(div().text_xs().text_color(tc.fg).child(statusLabel(req.status)));
                }),
              ),
            ),
        ),
      );
  }

  renderMachinesTab(c) {
    return v_flex()
      .p_3()
      .gap_3()
      .child(
        v_flex()
          .gap_2()
          .child(div().text_xs().font_semibold().text_color(c.dim).child("Узлы парка"))
          .children(
            this.state.hosts.map((h) => {
              const usedMiB = h.totalMiB > 0 ? Math.max(0, h.totalMiB - h.freeMiB) : 0;
              const ramPct = h.totalMiB > 0 ? Math.round((usedMiB * 100) / h.totalMiB) : 0;
              return v_flex()
                .id(`machine-card-${h.id}`)
                .p_3()
                .gap_1()
                .rounded_lg()
                .bg(c.surface)
                .border_1()
                .border_color(c.line)
                .child(
                  h_flex()
                    .items_center()
                    .justify_between()
                    .child(
                      h_flex()
                        .items_center()
                        .gap_2()
                        .child(div().text_xs().text_color(h.online ? c.done : c.dim).child(h.online ? "●" : "○"))
                        .child(div().text_sm().font_semibold().text_color(c.text).child(h.id)),
                    )
                    .child(div().text_xs().text_color(c.dim).child(h.hasSample ? h.role : "Нет замера")),
                )
                .when(h.hasSample, (el) =>
                  el.child(
                    h_flex()
                      .justify_between()
                      .text_xs()
                      .text_color(c.soft)
                      .child(`CPU ${h.cpu}%`)
                      .child(`RAM ${h.freeMiB}/${h.totalMiB} MiB (${ramPct}%)`)
                      .child(`Disk ${h.disk}%`),
                  ),
                )
                .when(!h.hasSample && h.freeMiB > 0, (el) =>
                  el.child(div().text_xs().text_color(c.dim).child(`RAM свободно: ${h.freeMiB} MiB · ждёт df3 meter`)),
                );
            }),
          ),
      )
      .child(
        v_flex()
          .p_3()
          .gap_2()
          .rounded_lg()
          .bg(c.surface)
          .border_1()
          .border_color(c.line)
          .child(div().text_xs().font_semibold().text_color(c.text).child("Квоты провайдеров"))
          .children(
            this.state.quota.map((q) => {
              const fg = q.pct < 15 ? c.danger : q.pct < 40 ? c.accent : c.done;
              return v_flex()
                .id(`quota-bar-${q.key}`)
                .gap_1()
                .child(
                  h_flex()
                    .justify_between()
                    .child(div().text_xs().text_color(c.soft).child(q.key))
                    .child(div().text_xs().font_semibold().text_color(fg).child(`${q.pct}%`)),
                )
                .child(
                  div()
                    .h(6)
                    .w_full()
                    .rounded_md()
                    .bg(c.well)
                    .child(div().h(6).w(`${q.pct}%`).rounded_md().bg(fg)),
                );
            }),
          )
          .children(
            this.state.probes.map((pr) =>
              h_flex()
                .id(`probe-row-${pr.provider}`)
                .justify_between()
                .child(div().text_xs().text_color(c.dim).child(pr.provider))
                .child(div().text_xs().text_color(c.dim).child(statusLabel(pr.state))),
            ),
          ),
      );
  }

  renderBookTab(c) {
    return v_flex()
      .p_3()
      .gap_3()
      .child(
        v_flex()
          .gap_2()
          .child(
            div()
              .text_xs()
              .font_semibold()
              .text_color(this.state.openQuestions.length ? c.accent : c.dim)
              .child(`Нужен владелец (${this.state.openQuestions.length})`),
          )
          .when(this.state.openQuestions.length === 0, (el) =>
            el.child(div().p_2().rounded_md().bg(c.surface).text_xs().text_color(c.dim).child("Открытых вопросов нет")),
          )
          .children(
            this.state.openQuestions.map((q) =>
              v_flex()
                .id(`question-card-${q.id}`)
                .p_3()
                .gap_2()
                .rounded_lg()
                .bg(c.accentBg)
                .border_1()
                .border_color(c.accent)
                .child(
                  h_flex()
                    .justify_between()
                    .child(div().text_xs().font_semibold().text_color(c.accent).child(`${q.id} · ${q.task || q.project}`))
                    .child(div().text_xs().text_color(c.dim).child(q.kind)),
                )
                .child(div().text_xs().text_color(c.text).child(q.text))
                .child(
                  h_flex()
                    .gap_2()
                    .flex_wrap()
                    .children(
                      q.options.map((opt, idx) =>
                        div()
                          .id(`answer-${q.id}-${idx}`)
                          .px_2()
                          .py_1()
                          .rounded_md()
                          .bg(opt.recommended ? c.key : c.surface)
                          .border_1()
                          .border_color(opt.recommended ? c.accent : c.line)
                          .text_xs()
                          .font_semibold()
                          .text_color(c.text)
                          .cursor_pointer()
                          .on_click((_e, cx) => {
                            cx.spawn(async (cx) => {
                              await this.answerQuestion(q, idx, opt.text);
                              cx.notify();
                            });
                          })
                          .child(opt.recommended ? `${opt.text} ★` : opt.text),
                      ),
                    ),
                ),
            ),
          ),
      )
      .child(
        v_flex()
          .gap_2()
          .child(div().text_xs().font_semibold().text_color(c.dim).child(`Доказательства в книге (${this.state.proofs.length})`))
          .when(this.state.proofs.length === 0, (el) =>
            el.child(div().p_2().rounded_md().bg(c.surface).text_xs().text_color(c.dim).child("Подтверждённых доказательств пока нет")),
          )
          .children(
            this.state.proofs.map((p) => {
              const ok = p.published || p.accepted;
              return h_flex()
                .id(`proof-row-${p.id}`)
                .p_3()
                .rounded_lg()
                .bg(c.surface)
                .border_1()
                .border_color(c.line)
                .items_center()
                .justify_between()
                .gap_2()
                .child(
                  v_flex()
                    .gap_1()
                    .child(
                      div()
                        .text_xs()
                        .font_semibold()
                        .text_color(c.text)
                        .child(`${p.id} · ${p.task} · ${p.sha.slice(0, 7)}`),
                    )
                    .child(
                      div()
                        .text_xs()
                        .text_color(c.dim)
                        .child(`L1: ${p.checks} · ${p.l2Skipped ? "L2 quick" : p.l2 ? "L2 ✓" : "—"}`),
                    ),
                )
                .child(
                  div()
                    .px_2()
                    .py(2)
                    .rounded_md()
                    .bg(ok ? c.doneBg : c.dangerBg)
                    .text_xs()
                    .text_color(ok ? c.done : c.danger)
                    .child(p.published ? "Выпуск ✓" : p.accepted ? "Книга ✓" : p.failed || "Сбой"),
                );
            }),
          ),
      );
  }

  render() {
    const c = palette();
    return v_flex()
      .id("df3-factory-map")
      .size_full()
      .bg(c.bg)
      .text_color(c.text)
      .child(this.renderHeader(c))
      .child(this.renderTabBar(c))
      .when(Boolean(this.actionMessage), (el) =>
        el.child(
          div()
            .id("df3-action-banner")
            .px_3()
            .py_1()
            .bg(c.well)
            .border_b_1()
            .border_color(c.line)
            .text_xs()
            .text_color(c.accent)
            .child(this.actionMessage),
        ),
      )
      .child(
        !this.state
          ? v_flex()
              .p_4()
              .gap_2()
              .child(div().text_sm().font_semibold().text_color(c.text).child(this.error ? "Книга df3 недоступна" : "Загружаем df3 Book…"))
              .when(Boolean(this.error), (el) =>
                el.child(div().text_xs().text_color(c.danger).child(this.error)),
              )
          : this.tab === "schema"
            ? this.renderSchemaTab(c)
            : this.tab === "queue"
              ? this.renderQueueTab(c)
              : this.tab === "machines"
                ? this.renderMachinesTab(c)
                : this.renderBookTab(c),
      );
  }
}
