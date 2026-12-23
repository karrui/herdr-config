import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
// herdr's exec takes an argv list and never goes through a shell.
import { run, openOverlay, theme, window, shared, layout, settings, home, nextCommand, focused } from "herdr";
import { spaces, panes, terminals, inRender } from "./live.js";
import { KEY_CHANGED, LINKS, linearLocation, readKey, findTicket } from "./linear-resolve.js";
import { chatAgents, tabStatus } from "./parked.js";
import { worktreeExec } from "./worktree-runtime.js";
import { readCounts } from "./git.js";
import { CHANGED as PARKING_CHANGED, readParked, waiting } from "./parking.js";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

export default class Tabs extends View {
  init(_props, cx) {
    this.pressed = null;
    this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}");
    // Each answer is kept for the place it's about, so switching back to a space shows the
    // last one at once while it's asked again: containers this space's worktree setup
    // started (mods/resources), per folder; the Linear ticket, per terminal and branch.
    this.resources = {}; this.ticket = {}; this.changes = {};
    this.asked = {}; this.asking = {};
    cx.timer.every(15000, (cx) => { if (window()?.active) this.countResources(cx, true); });
    cx.timer.every(10000, (cx) => { if (window()?.active) this.countChanges(cx, true); });
    cx.timer.every(300000, (cx) => { if (window()?.active) this.findLinear(cx, true); });
    cx.timer.every(10000, (cx) => { if (window()?.active) this.readParking(cx, true); });
    // "tabs-sandbox.close" in keys.json (cmd-w); "tabs-sandbox.closeConfirmed" from its dialog.
    cx.spawn(async (cx) => {
      for (;;) {
        const c = String(await nextCommand()).split(".").pop();
        if (c === "close") this.closeKey();
        else if (c === "closeConfirmed") this.closeNow();
        cx.notify();
      }
    });
  }

  // cmd-w closes the focused pane when others share its tab, else the tab, as the × does. If
  // that ends an agent (in its pane, or behind a chat pane) it asks first. A worktree space's
  // last tab skips that: its own close dialog asks, and says the agents stop.
  closeKey() {
    const space = spaces().find((s) => s.active), tab = space?.tabs?.find((c) => c.active);
    if (!tab) return;
    const here = panes().filter((p) => p.tab === tab.id), now = here.find((p) => p.pane === focused()?.pane);
    const list = here.length > 1 && now ? [now] : here;
    const names = [...list.filter((p) => p.terminal && p.program?.agent).map((p) => p.program.name),
      ...chatAgents().filter((a) => list.some((p) => p.pane === a.pane)).map((a) => a.program?.name ?? "agent")];
    if (!names.length) return list === here ? this.closeTab(tab, space) : run("pane.close", { pane: now.pane });
    if (list === here && this.worktreeClose(space)) return this.closeTab(tab, space);
    this.closing = { tab: tab.id, panes: list.map((p) => p.pane) };
    openOverlay({ mod: "confirm", kind: "dialog", width: 420, height: 170, props: {
      title: `Close ${names.length === 1 ? names[0] : `${names.length} agents`}?`,
      detail: `This ends ${names.length === 1 ? "the agent" : "them"}. + → Resume a session can pick the conversation up again.`,
      command: { name: "tabs-sandbox.closeConfirmed" } } });
  }

  // The close cmd-w asked about: chat-mode agents have no pane of their own, so they're ended
  // here (as the pane header's × does); closing the panes or tab ends the rest.
  closeNow() {
    const c = this.closing;
    this.closing = null;
    const tab = c && spaces().flatMap((s) => s.tabs ?? []).find((t) => t.id === c.tab);
    if (!tab) return;
    for (const a of chatAgents()) if (c.panes.includes(a.pane)) run("terminal.kill", { terminal: a.address });
    if (panes().filter((p) => p.tab === c.tab).every((p) => c.panes.includes(p.pane))) run("tab.close", { id: c.tab, confirmed: true });
    else for (const pane of c.panes) run("pane.close", { pane });
  }

  // One look at a time per answer; asked for again meanwhile, it looks once more after.
  // `key` is what the answer depends on: a new one (or `force`) asks again.
  look(slot, key, force, cx, work) {
    if (!force && this.asked[slot] === key) return;
    this.asked[slot] = key;
    if (this.asking[slot]) { this.asking[slot] = "again"; return; }
    this.asking[slot] = true;
    cx.spawn(async (cx) => {
      for (;;) {
        try { await work(); } catch {}
        cx.notify();
        if (this.asking[slot] !== "again") break;
        this.asking[slot] = true;
      }
      this.asking[slot] = false;
    });
  }

  // The active space's first terminal's folder: what its branch and containers are about.
  spaceFolder() {
    const space = spaces().find((p) => p.active);
    if (!space) return null;
    const tabs = new Set((space.tabs ?? []).map((c) => c.id));
    const ps = panes(), chats = new Set(ps.filter((p) => tabs.has(p.tab) && p.mod === "chat").map((p) => p.pane));
    const terminal = chats.size && terminals().find((t) => t.state === "live" && chats.has(t.labels?.["herdr.chat"]));
    const folder = ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || terminal?.foreground?.cwd || terminal?.cwd || space.folder;
    return folder ? { space, folder, on: space.machine ?? null, id: `${space.machine ?? null}|${folder}` } : null;
  }

  // The focused pane's branch; the ticket for it is asked again when its links or the API
  // key change, and every 5 minutes while the window is in front (a ticket can be renamed).
  linearPlace(where = linearLocation()) {
    return where.cwd ? { where, id: JSON.stringify(where) } : null;
  }

  findLinear(cx, force = false, where = linearLocation()) {
    const at = this.linearPlace(where);
    if (!at) return;
    this.look(`linear|${at.id}`, JSON.stringify([shared(LINKS) ?? null, shared(KEY_CHANGED) ?? null]), force, cx, async () => {
      const apiKey = await readKey();
      this.ticket[at.id] = apiKey ? await findTicket(apiKey, at.where) : null;
    });
  }

  // Asked again when the popup acted, and every 15 seconds while the window is in front.
  countResources(cx, force = false, at = this.spaceFolder()) {
    if (!at) return;
    this.look(`resources|${at.id}`, String(shared("resources.changed") ?? 0), force, cx, async () => {
      const r = await worktreeExec("resources", at.folder, [], at.on);
      try {
        const d = JSON.parse(r.stdout.trim().split("\n").pop());
        this.resources[at.id] = { running: d.containers.filter((c) => c.state === "running").length, total: d.containers.length + d.volumes.length };
      } catch { this.resources[at.id] = { running: 0, total: 0 }; }
    });
  }

  countChanges(cx, force = false, where = linearLocation()) {
    if (!where.cwd) return;
    const id = JSON.stringify(where);
    this.look(`changes|${id}`, "", force, cx, async () => {
      try { this.changes[id] = await readCounts(where); }
      catch { this.changes[id] = null; }
    });
  }

  // Asked again when the panel changed an item, and every 10 seconds while the window is in front.
  readParking(cx, force = false) {
    this.look("parking", String(shared(PARKING_CHANGED) ?? 0), force, cx, readParked);
  }

  // A worktree space's last tab closes the space through the worktree dialog, so the
  // repo's teardown runs before it goes (worktree-hooks); any other tab as usual.
  // Closing `space`'s last tab here opens the worktree close dialog (closeTab()).
  worktreeClose(space) {
    const at = this.spaceFolder();
    return Boolean(space && (space.tabs ?? []).length === 1 && at?.space.id === space.id
      && (space.machine ? /\/\.herdr\/worktrees\//.test(at.folder) : at.folder.startsWith(`${home()}/.herdr/worktrees/`)));
  }

  closeTab(c, space) {
    if (this.worktreeClose(space)) openOverlay({ mod: "worktree-hooks", kind: "dialog", width: 440, height: 260, props: { space: space.id, action: "close" } });
    else run("tab.close", { id: c.id });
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

  // One copy of Herdr's lists for the whole draw (live.js).
  render(cx) {
    return inRender(() => this.draw(cx));
  }

  draw(cx) {
    const t = theme();
    const space = spaces().find(p => p.active);
    // Where the focused pane and the space are: read once per draw (each read copies every
    // pane or terminal).
    const where = linearLocation(), place = this.spaceFolder();
    this.countResources(cx, false, place);
    this.countChanges(cx, false, where);
    this.findLinear(cx, false, where);
    this.readParking(cx);
    const res = place ? this.resources[place.id] : null;
    const changes = this.changes[JSON.stringify(where)], parked = waiting();
    const shown = space?.tabs ?? [];
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const chats = chatAgents(), ps = panes();
    const item = (c, i) => {
      const program = ps.find(p => p.tab === c.id && p.program?.agent)?.program ?? chats.find(a => a.tab === c.id)?.program ?? ps.find(p => p.tab === c.id)?.program;
      const status = tabStatus(c, chats);
      const name = /^tb\d+$/.test(c.name) ? program?.name ?? "Terminal" : c.name;
      return h_flex().id(`tab-${c.id}`).h(29).px(10).gap(7).rounded(7).items_center().flex_none().text_size(12.8)
        .border(1).border_color(c.active ? t.border : t.chrome).bg(c.active ? t.raised : t.chrome).text_color(c.active ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover))
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = i; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from !== null && from !== i) run("tab.move", { id: shown[from].id, index: space.tabs.findIndex(x => x.id === c.id) + 1 });
          else run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu-hooks", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14)))
        .child(div().max_w(170).truncate().child(c.zoomed ? `${name} Z` : name))
        .when(status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(status === "blocked" || status === "done", el => el.child(div().size(6).rounded(3).bg(t[status])))
        .when(c.active, el => el.child(div().id(`close-${c.id}`).text_color(t.dim).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); this.closeTab(c, space); }).child(svg("mods/pane/close.svg").size(12))));
    };
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 10;
    const panel = find(root, "panel"), body = find(root, "panel-body");
    // The ones added here aren't Herdr's panels, so the welcome's choice never lists them.
    const enabled = [...(shared("workspace.panels") ?? ["files"]).filter(id => id !== "review"), "changes", "graph", "linear", "artifacts", "parking", "subagents"];
    this.syncPanel(space, panel, body, enabled);
    const panelButton = (id, label, icon, tip, menu) => {
      const on = panel && !panel.hidden && body?.active === id;
      return h_flex().id(`panel-${id}`).h(26).px(8).gap(5).flex_none().items_center().rounded(6)
        .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click(() => {
          if (on) run("layout.hide", { id: "panel" });
          else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
        }).when(Boolean(menu), el => el.on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); menu(); }))
        .when(Boolean(tip), el => el.tooltip(tip)).child(svg(icon).size(14)).when(Boolean(label), el => el.child(label));
    };
    return h_flex().size_full().min_w(0).px(10).pl(lightsPadding).gap(3).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .on_mouse_up("left", () => { this.pressed = null; })
      .on_scroll_wheel(e => { if (Math.abs(e.delta.y) >= 1) run(e.delta.y > 0 ? "tab.prev" : "tab.next"); })
      .child(h_flex().id("tab-scroll").flex_1().min_w(0).h_full().items_center().gap(3).overflow_x_scrollbar().children(shown.map(item)))
      .child(button("tab-new", "+", () => openOverlay({ mod: "new-menu-sandbox", kind: "popup", width: 250, height: 574 })))
      // Only on a space whose worktree setup started something: how much is running.
      .when((res?.total ?? 0) > 0, el => el.child(
        h_flex().id("resources").h(26).px(8).gap(5).flex_none().items_center().rounded(6).text_size(12).bg(t.chrome)
          .text_color(res.running ? t.foreground : t.muted).hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
          .tooltip("Containers this worktree's setup started")
          .on_click(() => openOverlay({ mod: "resources", kind: "popup", width: 380, height: 380,
            props: { folder: place.folder, machine: place.on, pane: panes().find((p) => p.focused)?.pane } }))
          .child(svg("mods/resources/container.svg").size(14))
          .child(div().size(6).rounded(3).bg(res.running ? t.ansi2 : t.dim))
          .child(String(res.running))))
      .when(enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
      .child(panelButton("changes", h_flex().gap(5).items_center()
        .when(Boolean(changes), el => el.child(div().text_color(t.ansi2).child(`+${changes.add}`))
          .child(div().text_color(t.ansi1).child(`−${changes.del}`))), "mods/changes-sandbox/changes.svg",
        changes ? `${changes.files} changed files · uncommitted changes` : "Uncommitted changes"))
      .child(panelButton("graph", null, "mods/git-graph/icons/graph.svg", "Git graph"))
      .child((() => {
        // The ticket's id once found for this branch; just the icon otherwise.
        const lp = this.linearPlace(where), found = lp ? this.ticket[lp.id] : null, issue = found?.issue ?? null;
        // Linking and the API key: the menu is the `linear` mod as a popup.
        const menu = () => openOverlay({ mod: "linear", kind: "popup", width: 220, props: {
          view: "menu", repo: found?.repo ?? null, branch: found?.branch ?? null, source: found?.source ?? null,
          issue: issue && { identifier: issue.identifier, url: issue.url } } });
        return panelButton("linear", issue?.identifier ?? null, "mods/linear/ticket.svg", issue ? `${issue.identifier}: ${issue.title}` : "Linear ticket", menu);
      })())
      // What agents made to show you (herdr-artifact): reports, boards, forms.
      .child(panelButton("artifacts", null, "mods/artifacts/artifacts.svg", "Artifacts"))
      // Questions and todos agents left for you (herdr-park), and how many wait.
      .child(panelButton("parking", parked ? String(parked) : null, "mods/parking/parking.svg", parked ? `Parking lot: ${parked} waiting on you` : "Parking lot"))
      .child(panelButton("subagents", null, "mods/chat/subagents.svg", "Subagents"))
      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/tabs-sandbox/win-min.svg").size(16) : "−", () => run("window.minimize")))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/tabs-sandbox/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
        .child(button("close-window", w.platform === "windows" ? svg("mods/tabs-sandbox/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"))));
  }
}
