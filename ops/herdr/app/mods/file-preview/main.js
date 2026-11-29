import { View, div, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { appHome, checking, exec, notify, props, theme, settings, shared, setShared } from "herdr";

const INVERT_KEY = "file-preview.invert";

export default class FilePreview extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.sourcePath = p.sourcePath ?? "";
    this.machine = p.machine ?? "";
    this.label = p.label ?? (this.sourcePath.split("/").pop() || "Preview");
    this.zoom = 1.0;
    this.rotation = 0; // 0 | 90 | 180 | 270 (clockwise)
    this.paneWidth = 560;
    this.invert = Boolean(shared(INVERT_KEY) ?? false);
    this.loading = true;
    this.rotating = false;
    this.error = null;
    this.data = null;
    this.lastMtime = null;
    this.renderScript = `${appHome()}/mods/file-preview/render.py`;
    this.isPdfHint = this.sourcePath.toLowerCase().endsWith(".pdf");

    if (checking()) {
      this.loading = false;
      return;
    }

    cx.spawn(async (cx) => {
      await this.load();
      cx.notify();
      // Silent background auto-refresh when remote/local PDF changes on disk
      for (;;) {
        await cx.sleep(4000);
        if (!this.isPdfHint || !this.sourcePath || this.loading || this.rotating) continue;
        try {
          const r = await exec("python3", [this.renderScript, this.sourcePath, this.machine || "", "mtime"], { timeout: 10000 });
          if (r.code === 0 && r.stdout) {
            const j = JSON.parse(r.stdout.trim());
            if (j.ok && j.mtime && j.mtime !== this.lastMtime) {
              await this.load();
              cx.notify();
            }
          }
        } catch {}
      }
    });
  }

  adjustZoom(delta) {
    const next = Math.round((this.zoom + delta) * 100) / 100;
    this.zoom = Math.max(0.4, Math.min(2.6, next));
  }

  toggleInvert() {
    this.invert = !this.invert;
    setShared(INVERT_KEY, this.invert);
  }

  async rotateBy(delta, cx) {
    if (this.loading || this.rotating || !this.sourcePath) return;
    const prev = this.rotation;
    this.rotation = (this.rotation + delta + 360) % 360;
    this.rotating = true;
    cx.notify();
    try {
      await this.load(this.lastMtime ? "rotate" : "render");
    } catch {
      this.rotation = prev;
    } finally {
      this.rotating = false;
      cx.notify();
    }
  }

  async load(mode = "render") {
    if (!this.sourcePath) {
      this.loading = false;
      this.error = "No file specified";
      return;
    }
    this.loading = true;
    try {
      const args = [this.renderScript, this.sourcePath, this.machine || "", mode, String(this.rotation)];
      if (mode === "rotate" && this.lastMtime != null) args.push(String(this.lastMtime));
      const r = await exec("python3", args, { timeout: 28000 });
      if (r.code === 0 && r.stdout) {
        const j = JSON.parse(r.stdout.trim());
        if (j.ok) {
          this.data = j;
          this.lastMtime = j.mtime;
          this.error = null;
        } else {
          this.error = j.error || "Failed to render file";
        }
      } else {
        this.error = (r.stderr || "Preview process failed").trim();
      }
    } catch (e) {
      this.error = String(e?.message || e);
    } finally {
      this.loading = false;
    }
  }

  async openExternal(cx) {
    let target = this.data?.localFile;
    if (target) {
      const probe = await exec("test", ["-f", target], { timeout: 2000 }).catch(() => ({ code: 1 }));
      if (probe.code !== 0) {
        await this.load();
        if (cx) cx.notify();
        target = this.data?.localFile;
      }
    }
    if (!target) {
      notify({ title: "File unavailable", body: this.label, level: "warning", timeout: 2500 });
      return;
    }
    await exec("sh", ["-c", 'nohup xdg-open "$1" >/dev/null 2>&1 </dev/null &', "_", target], { timeout: 5000 });
    notify({ title: "Opened externally", body: this.label, level: "info", timeout: 2000 });
  }

  render() {
    const t = theme();
    const isLight = settings()?.dark === false;
    const mono = settings()?.font_family || "JetBrains Mono";
    const bg = isLight ? "#f3f1ed" : "#111111";
    const barBg = isLight ? "#faf8f5" : "#181818";
    const border = isLight ? "#0000001c" : "#2c2a27";
    const text = isLight ? "#1c1917" : "#f4f4f5";
    const dim = isLight ? "#66615b" : "#9b9b9b";
    const accent = isLight ? "#955f12" : "#e9a23b";
    const accentBg = isLight ? "#fdf5e9" : "#2f271c";
    const danger = isLight ? "#b5443e" : "#db6b67";

    const btn = (id, label, onClick, active = false) =>
      div()
        .id(id)
        .px(7).py(2.5).rounded(6).cursor_pointer()
        .bg(active ? accentBg : t.raised)
        .border(1).border_color(active ? accent : border)
        .text_size(10.5).font_family(mono)
        .text_color(active ? accent : text)
        .hover((s) => s.border_color(accent))
        .on_click(onClick)
        .child(label);

    const pages = this.data?.pages ?? [];
    const isPdf = this.data?.kind === "pdf";
    const baseW = Math.max(240, this.paneWidth - 36);
    const targetW = Math.max(180, Math.round(baseW * this.zoom));

    const toolbar = h_flex()
      .h(38).px(12).gap(8).items_center().justify_between()
      .bg(barBg).border_b(1).border_color(border)
      .child(
        h_flex().flex_1().min_w(0).items_center().gap(7)
          .child(div().text_size(12).font_weight(600).text_color(text).truncate().child(this.label))
          .when(Boolean(this.machine), (el) =>
            el.child(div().px(5).py(1).rounded(4).bg(t.raised).text_size(9.5).font_family(mono).text_color(dim).whitespace_nowrap().child(this.machine))
          )
          .when(isPdf && pages.length > 0, (el) =>
            el.child(div().text_size(10).font_family(mono).text_color(dim).whitespace_nowrap().child(`${pages.length}${this.data?.truncated ? `/${this.data.totalPages}` : ""}p`))
          )
      )
      .child(
        h_flex().items_center().gap(5).whitespace_nowrap()
          .child(btn("fp-zout", "−", (_e, cx) => { this.adjustZoom(-0.15); cx.notify(); }))
          .child(
            div()
              .id("fp-zreset")
              .px(5).py(2).rounded(5).cursor_pointer()
              .text_size(10).font_family(mono).text_color(this.zoom === 1.0 ? dim : accent)
              .hover((s) => s.bg(t.raised))
              .on_click((_e, cx) => { this.zoom = 1.0; cx.notify(); })
              .child(`${Math.round(this.zoom * 100)}%`)
          )
          .child(btn("fp-zin", "+", (_e, cx) => { this.adjustZoom(0.15); cx.notify(); }))
          .child(btn("fp-rotl", "↺", (_e, cx) => { cx.spawn(async (cx) => { await this.rotateBy(-90, cx); }); }, this.rotation !== 0 && this.rotating))
          .when(this.rotation !== 0, (el) =>
            el.child(
              div()
                .id("fp-rotreset")
                .px(4).py(2).rounded(5).cursor_pointer()
                .text_size(9.8).font_family(mono).text_color(accent)
                .hover((s) => s.bg(t.raised))
                .on_click((_e, cx) => { cx.spawn(async (cx) => { await this.rotateBy(-this.rotation, cx); }); })
                .child(`${this.rotation}°`)
            )
          )
          .child(btn("fp-rotr", "↻", (_e, cx) => { cx.spawn(async (cx) => { await this.rotateBy(90, cx); }); }, this.rotation !== 0 && this.rotating))
          .child(btn("fp-invert", this.invert ? "◐ Dark" : "☀ Light", (_e, cx) => { this.toggleInvert(); cx.notify(); }, this.invert))
          .when(Boolean(this.data?.localFile), (el) =>
            el.child(btn("fp-open", isPdf ? "Evince ↗" : "Open ↗", (_e, cx) => {
              cx.spawn(async (cx) => { await this.openExternal(cx); });
            }))
          )
      );

    const handleWheel = (e, cx) => {
      if (!(e?.modifiers?.control || e?.modifiers?.platform)) return;
      const dy = (e.delta_lines?.y ?? 0) !== 0 ? e.delta_lines.y : (e.delta?.y ?? 0);
      if (!dy) return;
      cx.stop_propagation();
      this.adjustZoom(dy > 0 ? 0.12 : -0.12);
      cx.notify();
    };

    return v_flex()
      .size_full()
      .bg(bg)
      .on_pinch((e, cx) => {
        if (!e?.delta) return;
        cx.stop_propagation();
        this.adjustZoom(e.delta);
        cx.notify();
      })
      .child(toolbar)
      .child(
        v_flex()
          .id("fp-scroll")
          .flex_1()
          .min_h(0)
          .w_full()
          .overflow_y_scroll()
          .items_center()
          .p(16)
          .gap(14)
          .on_scroll_wheel(handleWheel)
          .on_resize((sz, cx) => {
            const w = Math.round(sz?.width || 0);
            if (w > 160 && Math.abs(w - this.paneWidth) > 12) {
              this.paneWidth = w;
              cx.notify();
            }
          })
          .when(this.loading && !pages.length, (el) =>
            el.child(div().pt(40).text_size(12).font_family(mono).text_color(dim).child(`Rendering ${this.label}…`))
          )
          .when(Boolean(this.error), (el) =>
            el.child(div().p(14).rounded(8).bg(barBg).border(1).border_color(danger).text_size(11.5).font_family(mono).text_color(danger).child(this.error))
          )
          .children(
            pages.map((pg) => {
              const aspect = (pg.w > 0 && pg.h > 0) ? (pg.h / pg.w) : 1.414;
              const tw = targetW;
              const th = Math.max(120, Math.round(tw * aspect));
              const imgPath = (this.invert && pg.invRelPath) ? pg.invRelPath : pg.relPath;
              return v_flex()
                .id(`fp-pg-${pg.pageNum}-${this.rotation}-${this.invert ? "inv" : "std"}`)
                .items_center()
                .gap(5)
                .child(
                  div()
                    .p(isPdf ? 0 : 4)
                    .rounded(isPdf ? 4 : 8)
                    .bg(isPdf ? (this.invert ? "#080d16" : "#ffffff") : barBg)
                    .border(1)
                    .border_color(border)
                    .overflow_hidden()
                    .child(image(imgPath).w(tw).h(th))
                )
                .when(isPdf, (el) =>
                  el.child(div().text_size(9.8).font_family(mono).text_color(dim).child(`${pg.pageNum} / ${this.data?.totalPages ?? pages.length}`))
                );
            })
          )
      );
  }
}
