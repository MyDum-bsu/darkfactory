import { View, div } from "gpui-kit";
import { h_flex, v_flex, Textarea, TextareaState } from "gpui-base";
import { checking, closeOverlay, exec, focused, notify, openOverlay, panes, props, run, setShared, shared, terminals, theme } from "herdr";

const CAPTURE_COMMANDS = [
  ["wl-paste", ["-p"]],
  ["wl-paste", []],
  ["xclip", ["-o", "-selection", "primary"]],
  ["xclip", ["-o", "-selection", "clipboard"]],
  ["pbpaste", []],
];
const CAPTURE_TIMEOUT = 750;

function normalizeText(value) {
  return String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
    .replace(/^(?:[^\S\n]*\n)+/, "")
    .trimEnd();
}

function firstLine(value) {
  const text = String(value ?? "");
  const end = text.search(/[\r\n]/);
  return normalizeText(end === -1 ? text : text.slice(0, end));
}

function formatItem(item) {
  const quote = normalizeText(item?.quote);
  if (!quote) return "";
  const comment = normalizeText(item?.comment);
  return quote.split("\n").map(line => line ? `> ${line}` : ">").join("\n") + (comment ? `\n\n${comment}` : "");
}

function activeTerminal() {
  const f = focused();
  if (!f) return null;
  if (f.pane != null && !panes().some(p => p.focused && p.pane === f.pane && p.tab === f.tab && p.terminal === f.terminal)) return null;
  const address = f.shown ?? f.terminal;
  return typeof address === "string" && address.length && terminals().some(t => t.address === address) ? address : null;
}

function batchItems(value) {
  return Array.isArray(value) ? value.filter(entry => entry && typeof entry === "object") : [];
}

async function captureClipboard() {
  for (const [command, args] of CAPTURE_COMMANDS) {
    try {
      const result = await exec(command, args, { timeout: CAPTURE_TIMEOUT });
      if (result?.code === 0) {
        const text = normalizeText(result.stdout);
        if (text) return text;
      }
    } catch {
      // Missing platform clipboard tools are expected; try the next fixed source.
    }
  }
  return "";
}

export default class QuoteComment extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.overlay = p.overlay;
    this.preview = p.preview ?? null;
    this.address = this.preview
      ? (typeof p.address === "string" && p.address.length ? p.address : null)
      : activeTerminal();
    this.closed = false;
    this.quoteEdited = false;
    if (this.preview) return;

    this.quote = TextareaState.new({ placeholder: "Select or type a quote", rows: 3 });
    this.comment = TextareaState.new({ placeholder: "Comment", rows: 3 });
    this.quote.on("change", (_e, cx) => { this.quoteEdited = true; cx.notify(); });
    this.comment.focus();

    this.capturePending = Boolean(this.address && !checking());
    if (!this.capturePending) return;
    cx.spawn(async cx => {
      const captured = await captureClipboard();
      this.capturePending = false;
      if (captured && !this.quoteEdited && this.targetUsable()) {
        this.quote.set_value(captured);
      }
      cx.notify();
    });
  }

  key() {
    return `quote-comment.batch:${this.address}`;
  }

  items() {
    return this.address ? batchItems(shared(this.key())) : [];
  }

  targetUsable() {
    return this.overlay != null && !this.closed && Boolean(this.address) && this.address === activeTerminal();
  }

  validateTarget() {
    if (this.targetUsable()) return true;
    const reason = !this.address ? "terminal_missing" : activeTerminal() !== this.address ? "terminal_changed" : "overlay_closed";
    notify({
      title: "Quote target unavailable",
      body: `${reason}: the pinned terminal or overlay is no longer active`,
      level: "warning",
      timeout: 3500,
    });
    return false;
  }

  editorQuote() {
    return normalizeText(this.quote.value());
  }

  editorComment() {
    return normalizeText(this.comment.value());
  }

  close() {
    this.closed = true;
  }

  dismiss() {
    if (!this.closed && this.overlay != null) {
      this.closed = true;
      closeOverlay(this.overlay);
    }
  }

  addToBatch() {
    if (!this.validateTarget()) return;
    const quote = this.editorQuote();
    if (!quote) {
      notify({ title: "Quote required", body: "Select or type a quote before adding it", level: "warning", timeout: 2500 });
      return;
    }
    const next = this.items();
    next.push({ quote, comment: this.editorComment(), createdAt: Date.now() });
    setShared(this.key(), next);
    this.dismiss();
  }

  removeAt(index, entry) {
    if (!this.validateTarget()) return;
    const next = this.items();
    const current = next[index];
    if (!entry || !current || current.quote !== entry.quote || current.comment !== entry.comment || current.createdAt !== entry.createdAt) return;
    next.splice(index, 1);
    setShared(this.key(), next);
  }

  clearBatch() {
    if (!this.validateTarget()) return;
    if (this.items().length) setShared(this.key(), []);
  }

  insertNow(cx) {
    const quote = this.editorQuote();
    if (!quote) {
      if (this.validateTarget()) notify({ title: "Quote required", body: "Select or type a quote before inserting", level: "warning", timeout: 2500 });
      return;
    }
    this.insertPayload(formatItem({ quote, comment: this.editorComment() }), false, cx);
  }

  insertBatch(cx) {
    if (!this.validateTarget()) return;
    const payload = this.items().map(formatItem).filter(Boolean).join("\n\n");
    if (!payload) return;
    this.insertPayload(payload, true, cx);
  }

  insertPayload(payload, batch, cx) {
    if (this.closed || !payload) return;
    if (!this.validateTarget()) return;
    try {
      cx.write_to_clipboard(payload);
      run("terminal.paste");
    } catch (error) {
      notify({
        title: "Insert failed",
        body: `The terminal paste could not be dispatched: ${error?.message ?? error}`,
        level: "error",
        timeout: 4000,
      });
      return;
    }
    if (batch) setShared(this.key(), []);
    this.dismiss();
  }

  openDetail(item) {
    if (!this.validateTarget()) return;
    openOverlay({ mod: "quote-comment", kind: "dialog", width: 540, height: 0.65, props: { preview: item, address: this.address } });
  }

  button(id, label, action, enabled = true, accent = false) {
    const t = theme();
    return h_flex().id(id).px(8).h(26).rounded(6).flex_none().text_size(12).items_center().justify_center()
      .bg(enabled ? (accent ? t.solid : t.raised) : t.border)
      .text_color(enabled ? (accent ? t.solid_foreground : t.foreground) : t.dim)
      .when(enabled, el => el.cursor_pointer().hover(s => s.bg(accent ? t.accent : t.hover)))
      .on_click((_e, cx) => { if (enabled) action(cx); })
      .child(label);
  }

  queueRow(entry, index) {
    const t = theme();
    const first = firstLine(entry.quote) || "(empty quote)";
    const comment = firstLine(entry.comment);
    return h_flex().id(`qc-row-${index}`).gap(6).items_center().min_h(28).flex_none()
      .child(div().id(`qc-item-${index}`).flex_1().min_w(0).px(6).py(4).rounded(5).cursor_pointer()
        .hover(s => s.bg(t.hover))
        .on_click(() => this.openDetail(entry))
        .child(div().truncate().child(first))
        .when(Boolean(comment), el => el.child(div().truncate().text_size(11).text_color(t.dim).child(comment))))
      .child(this.button(`qc-remove-${index}`, "Remove", () => this.removeAt(index, entry), true));
  }

  renderPreview(t) {
    const item = this.preview;
    const visible = !this.closed && Boolean(this.address) && this.address === activeTerminal();
    const quote = visible ? normalizeText(item.quote) : "";
    const comment = visible ? normalizeText(item.comment) : "";
    return v_flex().id("qc-preview").size_full().min_h(0).bg(t.popover).text_color(t.foreground).text_size(13)
      .child(div().px(12).py(9).border_b(1).border_color(t.border).child("Quote & Comment"))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar().px(12).py(10).gap(10)
        .when(!visible, el => el.child(div().text_color(t.dim).child("Terminal focus changed")))
        .when(visible, el => el
          .child(div().text_size(11).text_color(t.dim).child("Quote"))
          .child(div().p(8).rounded(6).bg(t.background).border(1).border_color(t.border).child(quote))
          .when(Boolean(comment), inner => inner
            .child(div().text_size(11).text_color(t.dim).child("Comment"))
            .child(div().p(8).rounded(6).bg(t.background).border(1).border_color(t.border).child(comment)))))
      .child(h_flex().px(12).py(9).gap(6).justify_end().border_t(1).border_color(t.border).flex_none()
        .child(this.button("qc-preview-close", "Close", () => this.dismiss(), true)));
  }

  render() {
    const t = theme();
    if (this.preview) return this.renderPreview(t);

    const usableForDisplay = this.targetUsable();
    const items = usableForDisplay ? this.items() : [];
    const quoteNow = usableForDisplay ? this.editorQuote() : "";
    const targetText = !this.address
      ? "No focused terminal"
      : activeTerminal() === this.address ? this.address : `${this.address} - focus changed`;

    return v_flex().id("quote-comment").size_full().min_h(0).bg(t.popover).text_color(t.foreground).text_size(13)
      .child(h_flex().px(12).py(9).items_center().border_b(1).border_color(t.border).flex_none()
        .child(div().flex_1().child("Quote & Comment"))
        .child(div().text_size(11).text_color(t.dim).truncate().child(targetText)))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar().px(12).py(10).gap(9)
        .child(div().text_size(11).text_color(t.dim).child("Quote"))
        .when(this.capturePending, el => el.child(div().text_size(11).text_color(t.dim).child("Reading the clipboard selection...")))
        .child(div().border(1).border_color(t.border).rounded(7).bg(t.background).child(Textarea.new(this.quote)))
        .child(div().text_size(11).text_color(t.dim).child("Comment"))
        .child(div().border(1).border_color(t.border).rounded(7).bg(t.background).child(Textarea.new(this.comment)))
        .child(div().h(1).bg(t.border))
        .child(h_flex().items_center().child(div().flex_1().text_size(11).text_color(t.dim).child(`Batch - ${items.length}`)))
        .when(items.length === 0, el => el.child(div().text_color(t.dim).py(4).child(usableForDisplay ? "No queued quotes" : "Terminal focus changed")))
        .children(items.map((entry, index) => this.queueRow(entry, index))))
      .child(h_flex().px(12).py(9).gap(6).items_center().justify_end().border_t(1).border_color(t.border).flex_none()
        .child(this.button("qc-add", "Add to Batch", () => this.addToBatch(), usableForDisplay && Boolean(quoteNow)))
        .child(this.button("qc-insert-now", "Insert Now", cx => this.insertNow(cx), usableForDisplay && Boolean(quoteNow), true))
        .child(this.button("qc-insert-batch", `Insert Batch (${items.length})`, cx => this.insertBatch(cx), usableForDisplay && items.length > 0))
        .child(this.button("qc-clear", "Clear Batch", () => this.clearBatch(), usableForDisplay && items.length > 0))
        .child(this.button("qc-cancel", "Cancel", () => this.dismiss(), true)));
  }
}
