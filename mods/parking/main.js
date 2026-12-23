// The parking lot: the questions and todos agents leave for you with herdr-park
// (bin/herdr-park, taught by agent/instructions.md), from every space and machine, grouped by
// space. The tab bar reads them (mods/tabs-sandbox/parking.js) into shared "parking.items" and
// shows how many wait. A reply goes to the agent that parked the item or, once that has ended,
// to the one that started it (reply.js); with none left it is kept here, with Resume.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea, TextView } from "gpui-base";
import { theme, shared, terminals, panes, spaces, run, checking } from "herdr";
import { park, target, paneOf, spaceOf, spaceName, deliver, canResume, resume } from "./reply.js";

const APPS = { "claude-code": "Claude Code", codex: "Codex", antigravity: "Antigravity" };
const KINDS = { question: ["Question", "mods/parking/question.svg"], todo: ["To do", "mods/workspace-chrome/square.svg"] };

export default class Parking extends View {
  init(_props, cx) {
    this.showDone = false;
    this.busy = new Set();      // item keys being sent or changed
    this.errors = new Map();    // item key -> what went wrong
    this.open = new Set();      // item keys with their details shown
    this.drafts = new Map();    // item key -> what you've typed, while its box is closed
    this.editing = null;        // the item key with the reply box
    this.box = TextareaState.new({ placeholder: "" });
    this.box.set_auto_grow(2, 8);
    this.box.on("change", (_e, cx) => cx.notify());
    this.box.on("submit", (e, cx) => { if (!e?.shift) this.send(this.item(this.editing), cx); });
    // "2h ago" moves on by the minute.
    if (!checking()) cx.timer.every(60000, (cx) => cx.notify());
  }

  // Every machine's items, each with its machine and a key of its own.
  items() {
    return Object.entries(shared("parking.items") ?? {})
      .flatMap(([m, list]) => list.map((x) => ({ ...x, machine: m || null, key: `${m}/${x.id}` })));
  }
  item(key) { return this.items().find((x) => x.key === key) ?? null; }

  edit(x, text = null) {
    this.close();
    this.editing = x.key;
    this.box.set_value(text ?? this.drafts.get(x.key) ?? "");
    this.box.focus();
  }

  close() {
    if (!this.editing) return;
    const text = this.box.value();
    if (text.trim()) this.drafts.set(this.editing, text); else this.drafts.delete(this.editing);
    this.editing = null;
    this.box.blur();
  }

  // One change to an item at a time; what fails shows under it.
  act(x, work, cx) {
    if (!x || this.busy.has(x.key)) return;
    this.busy.add(x.key);
    this.errors.delete(x.key);
    cx.notify();
    cx.spawn(async (cx) => {
      try { await work(); } catch (e) { this.errors.set(x.key, String(e?.message ?? e)); }
      this.busy.delete(x.key);
      cx.notify();
    });
  }

  // Saved before it's sent, so a reply that can't be delivered stays on the item.
  send(x, cx) {
    const text = this.box.value().trim();
    if (!x || !text) return;
    this.act(x, async () => {
      await park(x, "reply", x.id, `--text=${text}`);
      this.box.set_value("");
      this.close();
      this.drafts.delete(x.key);
      const k = target(x);
      if (k) await deliver(x, k, text);
    }, cx);
  }

  button(id, label, onClick, { primary = false, off = false } = {}) {
    const t = theme();
    return h_flex().id(id).h(24).px(8).flex_none().items_center().rounded(6).text_size(12).font_medium().whitespace_nowrap()
      .bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .when(off, (el) => el.opacity(0.5))
      .when(!off, (el) => el.cursor_pointer().hover((s) => s.opacity(0.88))
        .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); cx.notify(); }))
      .child(label);
  }

  who(x) {
    return [APPS[x.app] ?? "Agent", x.name].filter(Boolean).join(" · ");
  }

  replyBox(x, k, t) {
    const busy = this.busy.has(x.key), off = busy || !this.box.value().trim();
    const to = k ? `To ${k.name || k.program?.name || "the agent"}` : canResume(x) ? "Its agent has ended: saved, then you can resume it" : "Its agent has ended: saved here";
    return v_flex().id(`box-${x.id}`).mt(6).p(8).gap(6).rounded(8).border_1().border_color(t.accent).bg(t.background)
      .on_key_down((e, cx) => { if (e.key === "escape") { cx.stop_propagation(); this.close(); cx.notify(); } })
      .child(Textarea.new(this.box).w_full().text_size(13).text_color(t.foreground))
      .child(h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(to))
        .child(this.button(`cancel-${x.id}`, "Cancel", () => this.close()))
        .child(this.button(`send-${x.id}`, busy ? "Sending…" : k ? "Send" : "Save", (cx) => this.send(x, cx), { primary: true, off })));
  }

  // What you answered: sent, or kept because nobody was there to take it.
  replied(x, k, t) {
    const busy = this.busy.has(x.key);
    return v_flex().mt(6).px(10).py(8).gap(6).rounded(8).bg(t.raised)
      .child(div().text_size(12).text_color(t.dim).child(x.sent ? "You replied" : "Your reply, not sent yet"))
      .child(div().text_color(t.foreground).child(x.reply))
      .when(!x.sent && !x.done, (el) => el.child(h_flex().gap(6).items_center()
        .when(Boolean(k), (el) => el.child(this.button(`resend-${x.id}`, busy ? "Sending…" : `Send to ${k.name || k.program?.name || "the agent"}`,
          (cx) => this.act(x, () => deliver(x, k, x.reply), cx), { primary: true, off: busy })))
        .when(!k && canResume(x), (el) => el.child(this.button(`resume-${x.id}`, busy ? "Resuming…" : "Resume",
          (cx) => this.act(x, () => resume(x, x.reply), cx), { primary: true, off: busy })
          .tooltip(`Opens its ${APPS[x.app]} session again, in the sandbox, in ${x.cwd ?? "its folder"}`)))
        .when(!k && !canResume(x), (el) => el.child(div().text_size(12).text_color(t.dim).child("Its agent has ended. Agents in this repo can still read it.")))));
  }

  row(x, k, ps, t) {
    const [kind, icon] = KINDS[x.kind], open = this.open.has(x.key), busy = this.busy.has(x.key), error = this.errors.get(x.key);
    const pane = paneOf(k, ps);
    return v_flex().id(`item-${x.key}`).flex_none().px(8).py(8).rounded(8)
      .child(h_flex().gap(10).items_start()
        .child(h_flex().h(18).flex_none().items_center().child(svg(x.done ? "mods/workspace-chrome/circle-check.svg" : icon).size(14).flex_none().text_color(x.done ? t.dim : t.accent)))
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(div().text_color(x.done ? t.muted : t.foreground).child(x.text))
          .child(div().truncate().text_size(12).text_color(t.dim).child([kind, this.who(x), ago(x.done ?? x.at), !x.done && !k ? "ended" : null].filter(Boolean).join(" · ")))
          .when(open && Boolean(x.detail), (el) => el.child(div().mt(6).text_size(12.5).text_color(t.muted)
            .child(TextView.markdown(`detail-${x.key}`, x.detail).raw_html(false).selectable(true))))
          .when(Boolean(x.reply), (el) => el.child(this.replied(x, k, t)))
          .when(Boolean(error), (el) => el.child(div().mt(4).text_size(12).text_color(t.blocked).child(error)))
          .when(this.editing === x.key, (el) => el.child(this.replyBox(x, k, t)))
          .when(this.editing !== x.key, (el) => el.child(h_flex().mt(6).gap(6).flex_wrap()
            .when(!x.done, (el) => el
              .child(this.button(`reply-${x.id}`, x.reply ? "Change reply" : "Reply", () => this.edit(x, x.reply)))
              .child(this.button(`done-${x.id}`, "Done", (cx) => this.act(x, () => park(x, "done", x.id), cx), { off: busy })))
            // The old reply comes back as a draft, so a resume that went wrong loses nothing.
            .when(Boolean(x.done), (el) => el.child(this.button(`reopen-${x.id}`, "Reopen",
              (cx) => this.act(x, async () => { await park(x, "reopen", x.id); if (x.reply) this.drafts.set(x.key, x.reply); }, cx), { off: busy })))
            .when(Boolean(x.detail), (el) => el.child(this.button(`detail-${x.id}`, open ? "Hide details" : "Details",
              () => (open ? this.open.delete(x.key) : this.open.add(x.key)))))
            .when(Boolean(pane), (el) => el.child(this.button(`go-${x.id}`, "Go to agent", () => run("pane.focus", { pane: pane.pane }))))))));
  }

  render() {
    const t = theme(), list = terminals(), ps = panes(), all = spaces();
    const items = this.items(), waiting = items.filter((x) => !x.done);
    const shown = (this.showDone ? items.filter((x) => x.done) : waiting).sort((a, b) => (b.done ?? b.at ?? 0) - (a.done ?? a.at ?? 0));
    // By space, in the sidebar's order; then the ones whose space is gone, by name.
    const groups = new Map();
    for (const x of shown) {
      const s = spaceOf(x, list, ps, all), name = (s && spaceName(s, list, ps)) ?? x.space ?? (x.repo ?? "").split("/").pop() ?? "";
      const key = s?.id ?? `${x.machine ?? ""}|${name}`;
      if (!groups.has(key)) groups.set(key, { space: s, name: name || "Elsewhere", machine: x.machine, at: s ? all.indexOf(s) : all.length, items: [] });
      groups.get(key).items.push(x);
    }
    return v_flex().id("parking").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .child(h_flex().h(42).flex_none().pl(14).pr(8).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("Parking lot"))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(waiting.length ? `${waiting.length} waiting on you` : ""))
        .child(h_flex().id("show-done").h(24).px(8).flex_none().items_center().rounded(6).cursor_pointer().text_size(12).font_medium()
          .bg(this.showDone ? t.selected : t.background).text_color(this.showDone ? t.foreground : t.muted)
          .hover((s) => s.bg(this.showDone ? t.selected : t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.showDone = !this.showDone; this.close(); cx.notify(); }).child("Done")))
      .child(v_flex().id("parking-list").flex_1().min_h(0).overflow_y_scrollbar().p(6).gap(2)
        .when(!shown.length, (el) => el.child(v_flex().px(18).py(28).gap(6).items_center()
          .child(svg("mods/parking/parking.svg").size(16).flex_none().text_color(t.dim))
          .child(div().pt(4).font_medium().child(this.showDone ? "Nothing done yet." : "Nothing parked."))
          .child(div().max_w(250).text_center().text_size(12).text_color(t.muted)
            .child(this.showDone ? "Items you answer or tick off stay here for 14 days." : "Questions and todos agents leave for you, from every space, show here."))))
        .children([...groups.entries()].sort(([, a], [, b]) => a.at - b.at || a.name.localeCompare(b.name)).map(([key, g]) => v_flex().flex_none()
          .child(h_flex().id(`group-${key}`).h(28).px(8).gap(6).items_center().rounded(6).text_size(12).font_medium().text_color(t.dim)
            .when(Boolean(g.space), (el) => el.cursor_pointer().hover((s) => s.text_color(t.foreground)).on_click(() => run("space.select", { id: g.space.id })))
            .child(div().min_w(0).truncate().child(g.name))
            .when(Boolean(g.machine), (el) => el.child(div().flex_none().font_normal().child(`on ${g.machine}`))))
          .children(g.items.map((x) => this.row(x, x.done ? null : target(x, list), ps, t))))));
  }
}

function ago(ms) {
  if (!ms) return null;
  const m = Math.floor((Date.now() - ms) / 60000);
  if (m < 1) return "just now";
  return m < 60 ? `${m}m ago` : m < 1440 ? `${Math.floor(m / 60)}h ago` : `${Math.floor(m / 1440)}d ago`;
}
