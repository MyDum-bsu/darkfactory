import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  appHome,
  checking,
  closeOverlay,
  exec,
  focused,
  hc,
  nextCommand,
  notify,
  openOverlay,
  pickFiles,
  props,
  run,
  setShared,
  shared,
  spaces,
  terminals,
  theme,
  window,
  writeTextFile,
} from "herdr";
import {
  buildRestoreText,
  chooseDraftForContext,
  draftAppearedInTranscript,
  extractHarnessDraft,
  isHarnessProgram,
  isShellProgram,
  reconcileDraftText,
  stripImagePills,
} from "./parser.js";

const POLL_MS = 1500;
const EMPTY_CLEAR_POLLS = 3;
const MAX_HISTORY = 30;
const LONG_PASTE_MIN_CHARS = 150;
const RESTORE_SHARED_KEY = "df.draftGuard.restoreId";
const STATE_SHARED_KEY = "df.draftGuard.summary";

// Russian UI labels via ASCII Unicode escapes so source files stay English-clean.
const RU = {
  savedTitle: "\u0427\u0435\u0440\u043d\u043e\u0432\u0438\u043a \u0441\u043f\u0430\u0441\u0451\u043d",
  savedHint: "Alt+R \u0447\u0442\u043e\u0431\u044b \u0432\u0435\u0440\u043d\u0443\u0442\u044c \u0432 \u043f\u043e\u043b\u0435 \u0432\u0432\u043e\u0434\u0430",
  restoredTitle: "\u0427\u0435\u0440\u043d\u043e\u0432\u0438\u043a \u0432\u043e\u0441\u0441\u0442\u0430\u043d\u043e\u0432\u043b\u0435\u043d",
  noDraftTitle: "\u0421\u043e\u0445\u0440\u0430\u043d\u0451\u043d\u043d\u044b\u0445 \u0447\u0435\u0440\u043d\u043e\u0432\u0438\u043a\u043e\u0432 \u043d\u0435\u0442",
  noDraftBody: "\u041e\u0442\u043a\u0440\u043e\u0439 \u0438\u0441\u0442\u043e\u0440\u0438\u044e Alt+Shift+R, \u0435\u0441\u043b\u0438 \u043d\u0443\u0436\u0435\u043d \u0431\u043e\u043b\u0435\u0435 \u0440\u0430\u043d\u043d\u0438\u0439",
  attachedTitle: "\u0424\u0430\u0439\u043b\u044b \u043f\u0440\u0438\u043a\u0440\u0435\u043f\u043b\u0435\u043d\u044b \u0438 \u0441\u043e\u0445\u0440\u0430\u043d\u0435\u043d\u044b",
  confirmTitle: "\u041d\u0435\u043e\u0442\u043f\u0440\u0430\u0432\u043b\u0435\u043d\u043d\u044b\u0439 \u0447\u0435\u0440\u043d\u043e\u0432\u0438\u043a",
  confirmDetailPrefix: "\u0427\u0435\u0440\u043d\u043e\u0432\u0438\u043a \u0443\u0436\u0435 \u0441\u043e\u0445\u0440\u0430\u043d\u0451\u043d \u043d\u0430 \u0434\u0438\u0441\u043a (Alt+R \u0432\u0435\u0440\u043d\u0451\u0442 \u0435\u0433\u043e). \u0412\u0441\u0451 \u0440\u0430\u0432\u043d\u043e \u0437\u0430\u043a\u0440\u044b\u0442\u044c?",
  historyTitle: "\u0421\u043e\u0445\u0440\u0430\u043d\u0451\u043d\u043d\u044b\u0435 \u0447\u0435\u0440\u043d\u043e\u0432\u0438\u043a\u0438",
  historySub: "\u041a\u043b\u0438\u043a \u0438\u043b\u0438 1\u20139 \u2014 \u0432\u0441\u0442\u0430\u0432\u0438\u0442\u044c \u0432 \u043f\u043e\u043b\u0435 \u0432\u0432\u043e\u0434\u0430 \u0431\u0435\u0437 Enter",
  historyEmpty: "\u041f\u043e\u043a\u0430 \u043f\u0443\u0441\u0442\u043e. \u041a\u0430\u043a \u0442\u043e\u043b\u044c\u043a\u043e \u043d\u0430\u0447\u043d\u0451\u0448\u044c \u043f\u0435\u0447\u0430\u0442\u0430\u0442\u044c \u0438\u043b\u0438 \u0432\u0441\u0442\u0430\u0432\u043b\u044f\u0442\u044c \u0444\u0430\u0439\u043b\u044b \u0432 \u0442\u0435\u0440\u043c\u0438\u043d\u0430\u043b \u2014 \u0447\u0435\u0440\u043d\u043e\u0432\u0438\u043a\u0438 \u043f\u043e\u044f\u0432\u044f\u0442\u0441\u044f \u0437\u0434\u0435\u0441\u044c.",
  badgeRescued: "\u0421\u041f\u0410\u0421\u0401\u041d",
  badgeActive: "\u0410\u041a\u0422\u0418\u0412\u0415\u041d",
  badgeCleared: "\u041e\u0427\u0418\u0429\u0415\u041d",
  badgeSent: "\u041e\u0422\u041f\u0420\u0410\u0412\u041b\u0415\u041d",
  chars: "\u0441\u0438\u043c\u0432.",
  files: "\u0444\u0430\u0439\u043b.",
  noText: "(\u0442\u043e\u043b\u044c\u043a\u043e \u0432\u043b\u043e\u0436\u0435\u043d\u0438\u044f)",
};

function draftRoot() {
  return `${appHome()}/drafts`;
}

function helperScript() {
  return `${appHome()}/mods/draft-guard/helper.py`;
}

function uid(prefix = "d") {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

function fmtSummary(draft) {
  const parts = [];
  const len = stripImagePills(draft?.text ?? "").length;
  if (len > 0) parts.push(`${len} ${RU.chars}`);
  const count = Array.isArray(draft?.attachments) ? draft.attachments.length : 0;
  if (count > 0) parts.push(`${count} ${RU.files}`);
  return parts.join(", ") || "0";
}

function fmtAge(ts) {
  const sec = Math.max(0, Math.floor((Date.now() - Number(ts || 0)) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

function currentContext() {
  const f = focused();
  if (!f || !f.terminal) return null;
  const sp = spaces().find((s) => s.id === f.space) ?? spaces().find((s) => s.active) ?? null;
  const tabInfo = sp?.tabs?.find((t) => t.id === f.tab) ?? null;
  const term = terminals().find((t) => t.address === f.terminal) ?? null;
  return {
    terminal: f.terminal,
    space: f.space ?? sp?.id ?? null,
    spaceName: sp?.name ?? "",
    tab: f.tab ?? tabInfo?.id ?? null,
    tabName: tabInfo?.name ?? "",
    machine: sp?.machine ?? null,
    cwd: f.cwd ?? term?.cwd ?? sp?.folder ?? null,
    programKey: term?.program?.key ?? null,
    app: term?.report?.app ?? null,
    status: term?.status ?? null,
    state: term?.state ?? "live",
    turn: Number.isSafeInteger(term?.turn) ? term.turn : 0,
  };
}

function scopeKeyFor(ctx) {
  return `${ctx.machine ?? "local"}::${ctx.space ?? ""}::${ctx.tab ?? ctx.terminal}`;
}

function isNonEmptyDraft(draft) {
  if (!draft) return false;
  const hasText = Boolean(stripImagePills(draft.text ?? "").length > 0);
  const hasAtt = Array.isArray(draft.attachments) && draft.attachments.length > 0;
  return hasText || hasAtt;
}

function dedupeAttachments(existing = [], incoming = []) {
  const seen = new Set();
  const out = [];
  for (const item of [...existing, ...incoming]) {
    if (!item || !item.localPath) continue;
    const key = item.sha256 || item.localPath;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

async function runHelper(args) {
  try {
    const res = await exec("python3", ["-B", helperScript(), ...args], { timeout: 10000 });
    if (res.code !== 0 || !res.stdout) return null;
    return JSON.parse(res.stdout.trim());
  } catch {
    return null;
  }
}

async function loadStore() {
  const loaded = await runHelper(["store-load", draftRoot()]);
  if (loaded && typeof loaded === "object") {
    return {
      version: 1,
      active: loaded.active && typeof loaded.active === "object" ? loaded.active : {},
      history: Array.isArray(loaded.history) ? loaded.history : [],
    };
  }
  return { version: 1, active: {}, history: [] };
}

async function saveStore(state) {
  const tmpFile = `${draftRoot()}/.${uid("state")}.json`;
  const payload = JSON.stringify({
    version: 1,
    active: state.active ?? {},
    history: (state.history ?? []).slice(0, MAX_HISTORY),
  });
  try {
    await writeTextFile(tmpFile, payload, null);
    await runHelper(["store-save", draftRoot(), tmpFile]);
  } catch {
    // Ignore transient write errors; next poll retries.
  }
}

async function pasteTextWithoutEnter(text, cx) {
  if (!text) return false;
  const backupFile = `${draftRoot()}/.${uid("clipbak")}.bin`;
  const textFile = `${draftRoot()}/.${uid("cliptxt")}.txt`;
  try {
    await runHelper(["clip-backup", backupFile]);
    await writeTextFile(textFile, text, null);
    const setRes = await runHelper(["clip-set-file", textFile]);
    if (!setRes?.ok) {
      await runHelper(["clip-restore", backupFile]);
      return false;
    }
    run("terminal.paste");
    await cx.sleep(140);
    await runHelper(["clip-restore", backupFile]);
    return true;
  } catch {
    await runHelper(["clip-restore", backupFile]);
    return false;
  }
}

async function uploadAttachmentToTerminal(terminalAddr, att) {
  if (!att?.localPath) return null;
  try {
    const res = await hc(["put", "--json", terminalAddr, att.localPath]);
    if (res.code === 0 && res.stdout) {
      const parsed = JSON.parse(res.stdout.trim());
      if (parsed && typeof parsed.path === "string" && parsed.path.trim()) {
        return parsed.path.trim();
      }
    }
  } catch {
    // Fallback below if local terminal.
  }
  return null;
}

export default class DraftGuard extends View {
  init(p, cx) {
    this.isHistory = p?.mode === "history";
    this.state = { version: 1, active: {}, history: [] };
    this.tracked = new Map();
    this.dirty = false;
    this.lastSavedDigest = "";
    this.restoring = false;

    if (this.isHistory) {
      this.handle = cx.focus_handle();
      this.handle.focus();
      if (!checking()) {
        cx.spawn(async (cx) => {
          this.state = await loadStore();
          cx.notify();
        });
      }
      return;
    }

    if (checking()) return;

    cx.spawn(async (cx) => {
      this.state = await loadStore();
      this.publishSummary();
      this.startPoller(cx);
      for (;;) {
        const cmd = await nextCommand();
        await this.handleCommand(cmd, cx);
      }
    });
  }

  publishSummary() {
    const active = Object.values(this.state.active ?? {}).filter(isNonEmptyDraft);
    const rescued = (this.state.history ?? []).filter((d) => d.status === "rescued" && isNonEmptyDraft(d));
    setShared(STATE_SHARED_KEY, {
      activeCount: active.length,
      rescuedCount: rescued.length,
      updatedAt: Date.now(),
    });
  }

  async persistIfDirty() {
    const serialized = JSON.stringify({ active: this.state.active, history: this.state.history });
    if (serialized === this.lastSavedDigest) return;
    this.lastSavedDigest = serialized;
    await saveStore(this.state);
    this.publishSummary();
  }

  pushHistory(draft, status) {
    if (!isNonEmptyDraft(draft)) return;
    const entry = {
      ...draft,
      id: draft.id || uid("draft"),
      status,
      savedAt: Date.now(),
      updatedAt: Date.now(),
    };
    const filtered = (this.state.history ?? []).filter((item) => item.id !== entry.id);
    this.state.history = [entry, ...filtered].slice(0, MAX_HISTORY);
  }

  upsertActive(ctx, patch = {}) {
    const key = scopeKeyFor(ctx);
    const prev = this.state.active[key] ?? {
      id: uid("draft"),
      scopeKey: key,
      space: ctx.space,
      spaceName: ctx.spaceName,
      tab: ctx.tab,
      tabName: ctx.tabName,
      terminal: ctx.terminal,
      machine: ctx.machine,
      cwd: ctx.cwd,
      harness: ctx.programKey || ctx.app || "agent",
      text: "",
      pastedTexts: [],
      attachments: [],
      status: "active",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const next = {
      ...prev,
      space: ctx.space ?? prev.space,
      spaceName: ctx.spaceName || prev.spaceName,
      tab: ctx.tab ?? prev.tab,
      tabName: ctx.tabName || prev.tabName,
      terminal: ctx.terminal ?? prev.terminal,
      machine: ctx.machine ?? prev.machine,
      cwd: ctx.cwd ?? prev.cwd,
      harness: patch.harness || prev.harness,
      text: patch.text !== undefined ? patch.text : prev.text,
      pastedTexts: patch.pastedTexts !== undefined ? patch.pastedTexts : prev.pastedTexts,
      attachments: patch.attachments !== undefined ? patch.attachments : prev.attachments,
      status: patch.status || "active",
      updatedAt: Date.now(),
    };
    this.state.active[key] = next;
    return next;
  }

  async rescueDraft(key, draft, reason = "exit") {
    if (!isNonEmptyDraft(draft)) {
      delete this.state.active[key];
      return;
    }
    const rescued = {
      ...draft,
      status: "rescued",
      rescueReason: reason,
      updatedAt: Date.now(),
    };
    delete this.state.active[key];
    this.pushHistory(rescued, "rescued");
    await this.persistIfDirty();
    notify({
      title: RU.savedTitle,
      body: `${fmtSummary(rescued)} \u2014 ${RU.savedHint}`,
      level: "info",
      timeout: 7000,
      action: { name: "draft-guard.restore", args: {} },
    });
  }

  async snapshotTerminal(ctx) {
    if (!ctx || !ctx.terminal) return null;
    try {
      const res = await hc(["read", ctx.terminal]);
      if (res.code !== 0 || typeof res.stdout !== "string") return null;
      const parsed = extractHarnessDraft(res.stdout, ctx.programKey || ctx.app);
      const key = scopeKeyFor(ctx);
      const existing = this.state.active[key];

      if (parsed) {
        const reconciled = reconcileDraftText(parsed.text, existing?.pastedTexts ?? []);
        const updated = this.upsertActive(ctx, {
          text: reconciled,
          harness: parsed.harness,
          status: "active",
        });
        this.tracked.set(ctx.terminal, {
          ...ctx,
          scopeKey: key,
          emptyPolls: 0,
        });
        await this.persistIfDirty();
        return updated;
      }

      // Prompt box looks empty or unreadable.
      if (existing && isNonEmptyDraft(existing)) {
        const prevTrack = this.tracked.get(ctx.terminal);
        const emptyPolls = (prevTrack?.emptyPolls ?? 0) + 1;
        this.tracked.set(ctx.terminal, { ...ctx, scopeKey: key, emptyPolls });

        // Check if draft text appeared in transcript above the input box (submitted cleanly).
        if (existing.text && draftAppearedInTranscript(res.stdout, existing.text)) {
          this.pushHistory(existing, "sent");
          delete this.state.active[key];
          await this.persistIfDirty();
          return null;
        }

        // Only clear after several empty polls while same harness stays idle & same turn.
        // Keep substantial cleared drafts in history in case user hit Ctrl+U by mistake.
        if (emptyPolls >= EMPTY_CLEAR_POLLS && isHarnessProgram(ctx.programKey, ctx.app)) {
          if (existing.text.length >= 40 || (existing.attachments?.length ?? 0) > 0) {
            this.pushHistory(existing, "cleared");
          }
          delete this.state.active[key];
          await this.persistIfDirty();
        }
      }
      return existing ?? null;
    } catch {
      return null;
    }
  }

  startPoller(cx) {
    cx.spawn(async (cx) => {
      for (;;) {
        await cx.sleep(POLL_MS);
        if (window()?.visible === false) continue;
        await this.pollTick();
      }
    });
  }

  async pollTick() {
    const liveList = terminals();
    const byAddr = new Map();
    for (const t of liveList) {
      if (t && typeof t.address === "string") byAddr.set(t.address, t);
    }

    // 1. Detect accidental exit / crash / submission on all previously tracked draft terminals.
    for (const [addr, prev] of [...this.tracked.entries()]) {
      const key = prev.scopeKey;
      const activeDraft = this.state.active[key];
      const nowTerm = byAddr.get(addr);

      if (!activeDraft || !isNonEmptyDraft(activeDraft)) {
        if (!nowTerm || nowTerm.state !== "live") this.tracked.delete(addr);
        continue;
      }

      // Case A: terminal disappeared or finished -> RESCUE!
      if (!nowTerm || nowTerm.state !== "live") {
        this.tracked.delete(addr);
        await this.rescueDraft(key, activeDraft, "terminal_closed");
        continue;
      }

      const nowProg = nowTerm.program?.key ?? null;
      const nowApp = nowTerm.report?.app ?? null;
      const nowTurn = Number.isSafeInteger(nowTerm.turn) ? nowTerm.turn : prev.turn;
      const nowStatus = nowTerm.status ?? null;

      // Case B: agent exited back to bash/zsh while draft was non-empty -> RESCUE!
      if (isHarnessProgram(prev.programKey, prev.app) && isShellProgram(nowProg)) {
        this.tracked.delete(addr);
        await this.rescueDraft(key, activeDraft, "harness_exited");
        continue;
      }

      // Case C: agent started working or turn incremented -> SUBMITTED!
      if (nowStatus === "working" || nowTurn > prev.turn) {
        this.pushHistory(activeDraft, "sent");
        delete this.state.active[key];
        this.tracked.set(addr, {
          ...prev,
          programKey: nowProg,
          app: nowApp,
          turn: nowTurn,
          status: nowStatus,
          emptyPolls: 0,
        });
        await this.persistIfDirty();
      }
    }

    // 2. Snapshot currently focused live terminal.
    const ctx = currentContext();
    if (!ctx || ctx.state !== "live") return;
    const key = scopeKeyFor(ctx);
    const hasPending = isNonEmptyDraft(this.state.active[key]);
    if (isHarnessProgram(ctx.programKey, ctx.app) || hasPending) {
      await this.snapshotTerminal(ctx);
    }
  }

  async handlePaste(cx) {
    // Immediate native paste first — zero perceived latency.
    run("terminal.paste");
    const ctx = currentContext();
    if (!ctx || ctx.state !== "live") return;

    // Yield briefly so Herdr's native terminal.paste reads clipboard without contention.
    await cx.sleep(25);
    const cap = await runHelper(["capture-clipboard", draftRoot()]);
    if (!cap?.ok || cap.kind === "empty") return;

    const key = scopeKeyFor(ctx);
    const prev = this.state.active[key];
    if ((cap.kind === "image" || cap.kind === "files") && Array.isArray(cap.attachments) && cap.attachments.length > 0) {
      const merged = dedupeAttachments(prev?.attachments ?? [], cap.attachments);
      this.upsertActive(ctx, { attachments: merged });
      this.tracked.set(ctx.terminal, { ...ctx, scopeKey: key, emptyPolls: 0 });
      await this.persistIfDirty();
    } else if (cap.kind === "text" && typeof cap.text === "string" && cap.text.trim().length >= LONG_PASTE_MIN_CHARS) {
      const pastedTexts = [...(prev?.pastedTexts ?? []), cap.text.trim()].slice(-6);
      const nextText = prev?.text ? prev.text : cap.text.trim();
      this.upsertActive(ctx, { text: nextText, pastedTexts });
      this.tracked.set(ctx.terminal, { ...ctx, scopeKey: key, emptyPolls: 0 });
      await this.persistIfDirty();
    }

    // Take a fresh screen snapshot slightly after paste settles.
    await cx.sleep(250);
    await this.snapshotTerminal(ctx);
  }

  async handleAttach(cx) {
    const ctx = currentContext();
    if (!ctx || ctx.state !== "live") return;
    const picked = await pickFiles({ prompt: "Attach", multiple: true });
    if (!Array.isArray(picked) || picked.length === 0) return;

    const saved = await runHelper(["save-files", draftRoot(), ...picked]);
    const attachments = Array.isArray(saved?.attachments) ? saved.attachments : [];
    if (attachments.length === 0) return;

    const uploadedPaths = [];
    for (const att of attachments) {
      const landed = await uploadAttachmentToTerminal(ctx.terminal, att);
      uploadedPaths.push(landed || att.localPath);
    }

    const key = scopeKeyFor(ctx);
    const prev = this.state.active[key];
    this.upsertActive(ctx, { attachments: dedupeAttachments(prev?.attachments ?? [], attachments) });
    this.tracked.set(ctx.terminal, { ...ctx, scopeKey: key, emptyPolls: 0 });
    await this.persistIfDirty();

    if (uploadedPaths.length > 0) {
      await pasteTextWithoutEnter(`${uploadedPaths.join(" ")} `, cx);
      notify({
        title: RU.attachedTitle,
        body: `${uploadedPaths.length} ${RU.files}`,
        level: "success",
        timeout: 3500,
      });
    }
  }

  async restoreDraft(draft, cx) {
    if (this.restoring) return;
    const ctx = currentContext();
    if (!ctx || ctx.state !== "live") return;
    if (!draft || !isNonEmptyDraft(draft)) {
      notify({ title: RU.noDraftTitle, body: RU.noDraftBody, level: "info", timeout: 4000 });
      return;
    }

    this.restoring = true;
    try {
      const uploadedPaths = [];
      const validAttachments = [];
      for (const att of draft.attachments ?? []) {
        const landed = await uploadAttachmentToTerminal(ctx.terminal, att);
        if (landed) {
          uploadedPaths.push(landed);
          validAttachments.push(att);
        } else if (!ctx.machine && att.localPath) {
          uploadedPaths.push(att.localPath);
          validAttachments.push(att);
        }
      }

      // Paste attachment paths first so harnesses like agy/devin convert them into pills cleanly.
      for (const p of uploadedPaths) {
        await pasteTextWithoutEnter(`${p} `, cx);
        await cx.sleep(120);
      }

      const cleanText = stripImagePills(draft.text ?? "");
      if (cleanText) {
        await pasteTextWithoutEnter(cleanText, cx);
      } else if (uploadedPaths.length === 0) {
        const fallback = buildRestoreText(draft.text ?? "", uploadedPaths);
        if (fallback) await pasteTextWithoutEnter(fallback, cx);
      }

      // Re-arm as active draft for this new terminal so it survives another accidental exit!
      const key = scopeKeyFor(ctx);
      this.upsertActive(ctx, {
        text: cleanText,
        pastedTexts: draft.pastedTexts ?? [],
        attachments: validAttachments,
        status: "active",
      });
      this.tracked.set(ctx.terminal, { ...ctx, scopeKey: key, emptyPolls: 0 });
      await this.persistIfDirty();

      notify({
        title: RU.restoredTitle,
        body: fmtSummary({ text: cleanText, attachments: validAttachments }),
        level: "success",
        timeout: 3500,
      });
    } finally {
      this.restoring = false;
    }
  }

  async handleSafeClose(kind) {
    const ctx = currentContext();
    const closeCmd = kind === "pane" ? "pane.close" : "tab.close";
    if (!ctx || ctx.state !== "live") {
      run(closeCmd);
      return;
    }
    await this.snapshotTerminal(ctx);
    const key = scopeKeyFor(ctx);
    const draft = this.state.active[key];
    if (!isNonEmptyDraft(draft)) {
      run(closeCmd);
      return;
    }
    // Persist active draft immediately before asking so confirming close cannot lose bytes,
    // while canceling keeps editing seamlessly without moving the draft or showing a rescue toast.
    await this.persistIfDirty();
    openOverlay({
      mod: "confirm",
      kind: "dialog",
      width: 440,
      height: 175,
      props: {
        title: RU.confirmTitle,
        detail: `${RU.confirmDetailPrefix} (${fmtSummary(draft)})`,
        command: { name: closeCmd, args: {} },
      },
    });
  }

  async handleCommand(cmd, cx) {
    if (cmd === "paste") {
      await this.handlePaste(cx);
    } else if (cmd === "attach") {
      await this.handleAttach(cx);
    } else if (cmd === "restore") {
      this.state = await loadStore();
      const ctx = currentContext() ?? {};
      const draft = chooseDraftForContext(this.state, ctx);
      await this.restoreDraft(draft, cx);
    } else if (cmd === "restore-selected") {
      const targetId = shared(RESTORE_SHARED_KEY);
      setShared(RESTORE_SHARED_KEY, null);
      if (!targetId) return;
      await cx.sleep(90);
      this.state = await loadStore();
      const all = [...Object.values(this.state.active ?? {}), ...(this.state.history ?? [])];
      const chosen = all.find((d) => d && d.id === targetId) ?? null;
      await this.restoreDraft(chosen, cx);
    } else if (cmd === "history") {
      await this.persistIfDirty();
      openOverlay({
        mod: "draft-guard",
        kind: "dialog",
        width: 580,
        height: 440,
        props: { mode: "history" },
      });
    } else if (cmd === "safe-close-tab") {
      await this.handleSafeClose("tab");
    } else if (cmd === "safe-close-pane") {
      await this.handleSafeClose("pane");
    }
  }

  historyEntries() {
    const active = Object.values(this.state.active ?? {}).filter(isNonEmptyDraft);
    const hist = (this.state.history ?? []).filter(isNonEmptyDraft);
    const seen = new Set();
    const out = [];
    for (const item of [...active, ...hist]) {
      if (!item?.id || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
    return out.sort((a, b) => Number(b.updatedAt || b.savedAt || 0) - Number(a.updatedAt || a.savedAt || 0)).slice(0, 15);
  }

  pickHistoryItem(item) {
    if (!item?.id) return;
    setShared(RESTORE_SHARED_KEY, item.id);
    closeOverlay(props().overlay);
    run("draft-guard.restore-selected");
  }

  renderHistory(cx) {
    const t = theme();
    const items = this.historyEntries();
    const badgeColor = (st) => (st === "rescued" ? t.accent : st === "active" ? t.working : t.dim);
    const badgeLabel = (st) =>
      st === "rescued" ? RU.badgeRescued : st === "active" ? RU.badgeActive : st === "cleared" ? RU.badgeCleared : RU.badgeSent;

    return v_flex()
      .id("draft-history")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          closeOverlay(props().overlay);
          cx.stop_propagation();
          return;
        }
        const n = Number(e.key);
        if (Number.isInteger(n) && n >= 1 && n <= 9 && items[n - 1]) {
          this.pickHistoryItem(items[n - 1]);
          cx.stop_propagation();
        }
      })
      .size_full()
      .min_h(0)
      .p(16)
      .gap(10)
      .rounded(10)
      .bg(t.popover)
      .text_size(13)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(
            v_flex()
              .gap(2)
              .child(div().text_size(15).font_semibold().text_color(t.foreground).child(RU.historyTitle))
              .child(div().text_size(11.5).text_color(t.dim).child(RU.historySub)),
          )
          .child(div().text_size(11).text_color(t.dim).child("Esc")),
      )
      .child(
        v_flex()
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .gap(6)
          .when(items.length === 0, (el) =>
            el.child(div().py(24).text_color(t.muted).child(RU.historyEmpty)),
          )
          .children(
            items.map((item, idx) => {
              const snippet = stripImagePills(item.text ?? "").replace(/\s+/g, " ").trim() || RU.noText;
              const preview = snippet.length > 110 ? `${snippet.slice(0, 110)}\u2026` : snippet;
              const meta = [
                item.spaceName || item.machine || "local",
                fmtSummary(item),
                fmtAge(item.updatedAt || item.savedAt),
              ].filter(Boolean).join(" \u00b7 ");
              const attNames = (item.attachments ?? []).map((a) => a.name).filter(Boolean).slice(0, 3).join(", ");

              return v_flex()
                .id(`draft-row-${idx}`)
                .p(10)
                .gap(4)
                .rounded(8)
                .border_1()
                .border_color(t.border)
                .bg(t.surface)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover).border_color(t.accent))
                .on_click(() => this.pickHistoryItem(item))
                .child(
                  h_flex()
                    .items_center()
                    .gap(8)
                    .child(div().text_size(11).font_semibold().text_color(t.dim).child(idx < 9 ? `${idx + 1}.` : "\u2022"))
                    .child(div().text_size(10.5).font_semibold().text_color(badgeColor(item.status)).child(badgeLabel(item.status)))
                    .child(div().flex_1().text_size(11).text_color(t.dim).child(meta)),
                )
                .child(div().text_size(12.5).text_color(t.foreground).child(preview))
                .when(Boolean(attNames), (el) =>
                  el.child(div().text_size(11).text_color(t.accent).child(`\ud83d\udcce ${attNames}`)),
                );
            }),
          ),
      );
  }

  render(cx) {
    if (this.isHistory) return this.renderHistory(cx);
    return div().size_0();
  }
}
