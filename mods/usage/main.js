// Account-wide limits use shared API caches; session reports are the fallback.
// herdr's exec takes an argv list and never goes through a shell.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec as execFile, theme, appHome, readTextFile, watchFolder, window, props, closeOverlay, run, spaces, panes } from "herdr";
import * as fs from "fs/promises";

const DIR = `${appHome()}/usage`;
const CLAUDE = `${DIR}/claude`;
// Helpers share their API caches with the footer.
const EVERY = 30000;

// Token history (mods/insights): its tab in this space if there is one, else a new one, as the mod's
// own toolbar button does (it's only reached from here).
function showInsights() {
  const space = spaces().find((s) => s.active);
  const tabs = new Set(space?.tabs.map((t) => t.id) ?? []);
  const open = panes().find((p) => p.mod === "insights" && tabs.has(p.tab));
  if (open) return run("pane.focus", { pane: open.pane });
  run("tab.new", { name: "Insights", mod: "insights", space: space?.id });
}

// resetAt and level are copies of mods/agent-bar/usage.js's: mods can't import each other.
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function resetAt(sec) {
  const d = new Date(sec * 1000), h = d.getHours();
  const time = `${String(h % 12 || 12).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
  return d.toDateString() === new Date().toDateString() ? time : `${DAYS[d.getDay()]} ${time}`;
}
const level = (t, pct) => pct >= 90 ? t.blocked : pct >= 75 ? t.ansi3 : t.foreground;

function ago(sec) {
  const m = Math.floor((Date.now() / 1000 - sec) / 60);
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.floor(m / 60)}h ago` : `${Math.floor(m / 1440)}d ago`;
}

// "seven_day_opus" -> "Weekly, Opus": the name Claude Code gives a window, for its row.
function windowName(key) {
  const [, span, model] = key.match(/^(five_hour|seven_day)_?(.*)$/) ?? [];
  const name = { five_hour: "5-hour", seven_day: "Weekly" }[span] ?? key.replace(/_/g, " ");
  return model ? `${name}, ${model[0].toUpperCase()}${model.slice(1).replace(/_/g, " ")}` : name;
}

// Claude's API reports model-specific windows too; status-line reports are the fallback.
async function claude() {
  const [files, r] = await Promise.all([fs.readdir(CLAUDE).catch(() => []),
    execFile("python3", [`${DIR}/account-limits`, "claude"]).catch(() => null)]);
  const all = await Promise.all(files.filter(f => f.endsWith(".json")).map(async (f) => { try { return JSON.parse(await readTextFile(`${CLAUDE}/${f}`)); } catch { return null; } }));
  let api = null;
  try { api = JSON.parse(r?.stdout.trim() || "null"); } catch {}
  const u = api ?? all.filter((u) => u?.five != null || u?.week != null).reduce((a, b) => (!a || (b.at ?? 0) > (a.at ?? 0) ? b : a), null);
  if (!u) return null;
  const windows = u.limits ? Object.entries(u.limits).filter(([, w]) => w?.used_percentage != null)
    .map(([key, w]) => ({ key, name: windowName(key), pct: w.used_percentage, reset: w.resets_at }))
    : [["five_hour", u.five, u.five_reset], ["seven_day", u.week, u.week_reset]].filter(([, pct]) => pct != null)
      .map(([key, pct, reset]) => ({ key, name: windowName(key), pct, reset }));
  return { at: u.at, windows };
}

async function codex() {
  const r = await execFile(`${DIR}/codex-usage`, []).catch(() => null);
  let u = null;
  try { u = JSON.parse(r?.stdout.trim() || "null"); } catch {}
  return u && { at: u.at, windows: [["five_hour", u.five, u.five_reset], ["seven_day", u.week, u.week_reset]].filter(([, pct]) => pct != null)
    .map(([key, pct, reset]) => ({ key, name: windowName(key), pct, reset })) };
}

// agy's limits are per model group; a group agy doesn't track yet has none.
async function agy() {
  const r = await execFile("python3", [`${DIR}/account-limits`, "agy"]).catch(() => null);
  let u = null;
  try { u = JSON.parse(r?.stdout.trim() || "null"); } catch {}
  return u && { at: u.at, windows: (u.groups ?? []).flatMap((g) => [["five_hour", g.five, g.five_reset], ["seven_day", g.week, g.week_reset]]
    .filter(([, pct]) => pct != null).map(([key, pct, reset]) => ({ key: `${key}-${g.id}`, name: `${windowName(key)}, ${g.name}`, pct, reset }))) };
}

export default class Usage extends View {
  init(_props, cx) {
    this.claude = undefined; // undefined: reading, null: no reading
    this.codex = undefined;
    this.agy = undefined;
    this.load(cx);
    cx.timer.every(EVERY, (cx) => { if (window()?.active) this.load(cx); });
    // "3m ago" and resets that have passed move with the clock.
    cx.timer.every(60000, (cx) => cx.notify());
    cx.spawn(async (cx) => {
      for (;;) {
        try { await watchFolder(CLAUDE); } catch { return; }
        this.load(cx);
      }
    });
  }

  load(cx) {
    cx.spawn(async (cx) => {
      [this.claude, this.codex, this.agy] = await Promise.all([claude(), codex(), agy()]);
      cx.notify();
    });
  }

  // A window's share used, and when it resets. Past its reset, the reading is old news: 0%.
  // Older than half an hour, it's dimmed: use elsewhere (the web, another machine) isn't in it.
  meter(id, w, t, stale = false) {
    const passed = Boolean(w.reset) && w.reset * 1000 <= Date.now(), p = passed ? 0 : w.pct;
    const old = stale && !passed;
    return v_flex().id(id).gap(5)
      .child(h_flex().gap(6).items_baseline()
        .child(div().text_color(t.foreground).child(w.name))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(passed ? "reset since" : w.reset ? `resets ${resetAt(w.reset)}` : ""))
        .child(div().text_color(old ? t.dim : level(t, p)).child(`${Math.round(p)}%`)))
      .child(div().h(5).w_full().rounded(3).bg(t.raised)
        .child(div().h(5).w(`${Math.max(2, Math.min(100, p))}%`).rounded(3).bg(p >= 75 ? level(t, p) : t.muted)));
  }

  section(id, name, icon, u, missing, t) {
    const note = (text) => div().text_size(11.5).text_color(t.dim).child(text);
    const stale = Boolean(u?.at) && Date.now() / 1000 - u.at > 1800;
    return v_flex().id(id).px(14).py(10).gap(9)
      .child(h_flex().gap(7).items_center().child(image(icon).size(14)).child(div().flex_1().font_semibold().child(name))
        .when(Boolean(u?.at), (el) => el.child(note(stale ? `${ago(u.at)} · may be higher` : ago(u.at)))))
      .when(u === undefined, (el) => el.child(note("Reading…")))
      .when(u === null, (el) => el.child(note(missing)))
      .children((u?.windows ?? []).map((w) => this.meter(`${id}-${w.key}`, w, t, stale)));
  }

  render(cx) {
    const t = theme();
    return v_flex().id("usage").size_full().bg(t.popover).text_color(t.foreground).text_size(13)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(props()?.overlay); cx.stop_propagation(); } })
      .child(h_flex().h(36).flex_none().pl(14).pr(6).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().font_semibold().child("Usage limits"))
        .child(div().id("usage-refresh").size(24).flex().items_center().justify_center().rounded(6).cursor_pointer()
          .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Read account limits (Codex and Antigravity cached for 1 minute; Claude for 3 minutes)")
          .on_click((_e, cx) => this.load(cx)).child(svg("mods/menu-hooks/rotate-ccw.svg").size(13))))
      .child(this.section("claude", "Claude Code", "icons/claude.svg", this.claude,
        "No reading yet. Check your Claude Code sign-in; account limits refresh automatically.", t))
      .child(div().h(1).mx(14).bg(t.border))
      .child(this.section("codex", "Codex", "icons/codex.svg", this.codex, "No reading yet. Check your Codex sign-in; account limits refresh automatically.", t))
      .child(div().h(1).mx(14).bg(t.border))
      .child(this.section("agy", "Antigravity", "icons/antigravity.svg", this.agy, "No reading yet. Check your agy sign-in; account limits refresh automatically.", t))
      .child(div().flex_1())
      // Where the tokens went, by model and day, from the agents' session logs.
      .child(h_flex().id("usage-insights").flex_none().h(36).mx(6).mb(6).px(8).gap(8).items_center().rounded(7).cursor_pointer()
        .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => { cx.stop_propagation(); closeOverlay(props()?.overlay); showInsights(); })
        .child(svg("mods/insights/insights.svg").size(14).flex_none())
        .child(div().flex_1().child("Token insights"))
        .child(svg("mods/workspace-chrome/chevron-right.svg").size(12).flex_none()));
  }
}
