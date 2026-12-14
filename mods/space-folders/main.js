// Workspace spaces: stable colored avatars, worktrees under their checkout,
// grouped by machine when more than one is known. After a space's name, the repo
// its first terminal is in now, only where unusual: branch, ahead/behind. Agent state lives in the agents list, not here. Click to
// switch, right-click for its menu, drag to reorder.
//
// Folders (Herdr's own spaces mod, cloned): spaces dragged onto a folder's
// header go in it, dropped on a space they join its folder, dropped below the
// list they leave. A folder folds; right-click colors, edits or deletes it.
// A folder can start its new spaces in a folder, and collect the spaces
// working in folders matching its rules. A folder on this computer collects
// another machine too, with its header and spaces, when a rule matches the
// machine's name or the folder one of its spaces works in.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, HoverCard, ScrollHandle } from "gpui-base";
import { machines, run, openOverlay, closeOverlay, props, exec, hc, theme, shared, setShared, watchFolder, window, layout, pickFolder, home, nextCommand, appHome, readTextFile, notify } from "herdr";
import { spaces, panes, agents, terminals, inRender } from "./live.js";
import { chatAgents } from "./parked.js";
import { freshWorktree } from "./fresh-worktree.js";
import { availableAgents } from "./launch.js";
import { loginExec } from "./shell.js";
import { worktreeArgv } from "./worktree-runtime.js";

// A machine's folders live in a file in its home, so every screen showing its
// spaces shows the same folders: { list: [{ id, name, folded }], of: { spaceId:
// folderId }, at }, with space ids as that machine knows them. While this runs,
// shared state holds them per machine ("" is this computer), so the sidebar, a
// folder's menu and its edit dialog see a change at once.
const FILE = "~/.config/herdr-space-folders.json";
const key = (machine) => machine ?? "";
const all = () => shared("space-folders") ?? {};
const folders = (machine) => all()[key(machine)] ?? { list: [], of: {} };
const localId = (s) => (s.machine ? s.id.slice(s.machine.length + 1) : s.id);
const URGENT = ["blocked", "done", "working"];
// Which of a space's agents its row shows: the one that most needs you.
const RANK = { idle: 1, working: 2, done: 3, blocked: 4 };

async function readFolders(machine) {
  const r = await exec("sh", ["-c", `cat ${FILE} 2>/dev/null`], { on: machine });
  try {
    const d = JSON.parse(r.stdout);
    return { list: d.list ?? [], of: d.of ?? {}, at: d.at ?? 0 };
  } catch { return null; }
}

// A machine's home, asked once, for a start folder written with "~".
const homes = {};
async function expand(machine, path) {
  if (!path?.startsWith("~")) return path;
  homes[key(machine)] ??= (await exec("sh", ["-c", 'printf %s "$HOME"'], { on: machine })).stdout.trim();
  return homes[key(machine)] + path.slice(1);
}

// A new space for a folder starts with a popup asking what to open in it (see
// newSpaceView). Herdr names no id back, so the sidebar puts the first space that
// appears on that machine in the folder (see adopt).
function newSpaceIn(machine, id) {
  openOverlay({ mod: "space-folders", kind: "popup", width: 300, height: 520, props: { newSpace: id, machine } });
}
function expectSpace(machine, id, ms) {
  setShared("space-folders.new", { machine, id, before: spaces().map((s) => s.id), until: Date.now() + ms });
}

// herdr's exec takes an argv list and never goes through a shell.
const execFile = exec;

// The popup's choices, remembered for next time: "main" or "worktree", sandbox or not.
const LAUNCH = "space-folders.launch";
const SHIELD = "mods/agent-bar/shield.svg";
const tilde = (p) => (p && p.startsWith(home()) ? `~${p.slice(home().length)}` : p);
// "DEVX-642 Implement spec" -> "devx-642-implement-spec", for a branch name.
const hyphenate = (s) => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
// programs.json lists Claude and Codex twice, "<key>" sandboxed and "<key>-unsandboxed";
// any other agent goes in the sandbox through agent-sandbox. Only this computer has it.
function argvFor(agent, every, sandbox) {
  const plain = every.find((x) => x.key === `${agent.key}-unsandboxed`);
  if (plain) return sandbox ? agent.run : plain.run;
  return sandbox ? [`${appHome()}/sandbox/agent-sandbox`, ...agent.run] : agent.run;
}

// A rule of "Collect spaces from" takes a folder and everything in it. "~" is
// any home, "*" any one folder name, and a rule starting with neither "/" nor
// "~" is a folder name at any depth ("wbso-ai").
export function rule(pattern) {
  const p = pattern.trim().replace(/\/+$/, "");
  if (!p) return null;
  const body = p.replace(/^~/, "\u0000").split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")
    .replace("\u0000", "(?:/home/[^/]+|/Users/[^/]+|/root)");
  return new RegExp(`${/^[/~]/.test(p) ? "^" : "(?:^|/)"}${body}(?:/|$)`);
}

const collects = (f, path) => Boolean(path) && (f.match ?? "").split(",").some((p) => rule(p)?.test(path));

// Where a space goes: where it was dragged (or "" for out of every folder), else
// the first folder whose rules take the folder it works in.
function folderOf(s, { list, of }, ps, git) {
  const id = of[localId(s)];
  if (id !== undefined) return list.some((f) => f.id === id) ? id : null;
  const main = git?.repo ? JSON.parse(git.repo)[1].replace(/\/\.git$/, "") : null;
  return list.find((f) => collects(f, place(s, ps)) || collects(f, main))?.id ?? null;
}

// The folder on this computer that takes in another machine: the first whose
// rules match its name ("vm-*") or the folder one of its spaces works in.
function machineFolder(m, rows, ps) {
  return folders(null).list.find((f) => collects(f, m) || rows.some((r) => collects(f, place(r.w, ps)) || (r.g?.repo && collects(f, JSON.parse(r.g.repo)[1].replace(/\/\.git$/, "")))))?.id ?? null;
}

function saveFolders(machine, data) {
  const next = { list: data.list, of: data.of, at: Date.now() };
  setShared("space-folders", { ...all(), [key(machine)]: next });
  exec("sh", ["-c", `mkdir -p ~/.config && printf '%s\\n' "$1" > ${FILE}.tmp && mv ${FILE}.tmp ${FILE}`, "sh", JSON.stringify(next)], { on: machine })
    .catch(() => null);
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// The live terminal behind each chat pane, read once per `ps` (each terminals() read copies
// every terminal, and a render asks for every space).
const chatTerminals = new WeakMap();
function chatTerminal(ps, pane) {
  let by = chatTerminals.get(ps);
  if (!by) {
    by = new Map();
    for (const t of terminals()) if (t.state === "live" && t.labels?.["herdr.chat"] && !by.has(t.labels["herdr.chat"])) by.set(t.labels["herdr.chat"], t);
    chatTerminals.set(ps, by);
  }
  return by.get(pane);
}

// Where a space is now: its first terminal's live folder, else where it was made.
// `ps`: panes(), read once by the caller (each read copies every pane).
function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  const terminal = ps.filter((p) => tabs.has(p.tab) && p.mod === "chat").map((p) => chatTerminal(ps, p.pane)).find(Boolean);
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || terminal?.foreground?.cwd || terminal?.cwd || s.folder;
}
const where = (s, ps) => JSON.stringify([s.machine ?? null, place(s, ps)]);
const base = (path) => path.replace(/\/+$/, "").split("/").pop();
// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;

// What a stored color name looks like on an avatar (the same in every mod
// that draws space avatars): one strong color per hue, light and dark alike.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };

// A branch's GitHub PR, for the chip on its row: merged, closed, or open and its checks'
// state. gh from a login shell, where it's installed and signed in.
const PR_EVERY = 60000;
const PR_CHECKS = 'query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){commits(last:1){nodes{commit{statusCheckRollup{state}}}}}}}';
const FAILED = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"]);
function prState(pr) {
  if (pr.state === "MERGED") return "merged";
  if (pr.state === "CLOSED") return "closed";
  if (pr.isDraft) return "draft";
  const checks = pr.statusCheckRollup ?? [];
  if (checks.some((c) => FAILED.has(c.conclusion) || FAILED.has(c.state))) return "error";
  if (checks.some((c) => (c.__typename === "CheckRun" ? c.status !== "COMPLETED" : c.state === "PENDING" || c.state === "EXPECTED"))) return "pending";
  return checks.length ? "passing" : "open";
}
const PR_LOOK = {
  merged: ["ansi5", "git-merge", "merged"], closed: ["dim", "git-pull-request-closed", "closed"],
  draft: ["dim", "git-pull-request", "draft"], error: ["ansi1", "git-pull-request", "checks failing"],
  pending: ["ansi3", "git-pull-request", "checks running"], passing: ["ansi2", "git-pull-request", "checks passed"],
  open: ["muted", "git-pull-request", "open"],
};
// Several PRs' chip takes the color of the one most in need.
const PR_RANK = ["error", "pending", "open", "passing", "draft", "merged", "closed"];

// A space nobody named shows what its agent says the session is about (Claude Code and
// Codex title their sessions), else Herdr's name for it. Shown here only: renaming it
// would mark it named, and it would stop following the agent.
function shownName(w, lead) {
  if (w.named) return w.name;
  const title = (lead?.title ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();
  const generic = !title || [lead.program?.name, "Claude Code", "Codex"].some((n) => n && n.toLowerCase() === title.toLowerCase());
  return generic ? w.name : title;
}

// A space speaks up only when something in it needs you.
export function glyph(status) {
  return status === "blocked" || status === "done" ? "●" : "·";
}

export function tone(t, status) {
  return t[status] ?? t.unknown;
}

export default class Spaces extends View {
  init(_props, cx) {
    // As an overlay of the sidebar: a folder's menu, or the dialog editing one.
    const { folderMenu, edit, newSpace, machine = null, overlay } = props() ?? {};
    if (folderMenu) { this.folderMenu = { id: folderMenu, machine, overlay }; return; }
    if (newSpace) { this.initNewSpace(newSpace, machine, overlay, cx); return; }
    if (edit) {
      const f = folders(machine).list.find((x) => x.id === edit) ?? {};
      this.editing = { id: edit, machine, overlay };
      this.name = InputState.new({ value: f.name ?? "" });
      this.path = InputState.new({ value: f.path ?? "", placeholder: "e.g. ~/Documents/github.com/owner/repo" });
      this.match = InputState.new({ value: f.match ?? "", placeholder: "e.g. wbso-ai, ~/code/client-*" });
      // The rules follow the start folder until they're given rules of their own.
      this.mirror = !f.match || f.match === f.path;
      this.path.on("change", (_e, cx) => { if (this.mirror) { this.match.set_value(this.path.value()); cx.notify(); } });
      this.match.on("change", () => { this.mirror = this.match.value() === this.path.value(); });
      for (const input of [this.name, this.path, this.match]) input.on("submit", () => this.saveFolder());
      this.name.set_selected_range({ start: 0, end: this.name.value().length });
      this.name.focus();
      cx.timer.after(300, () => this.name.focus());
      return;
    }
    this.overFolder = null;
    // The list's scroll position, held here: an area without a name or a handle keeps none
    // across redraws, so every refresh sent it back to the top.
    this.scroll = ScrollHandle.new();
    this.moving = null; // a folder being dragged: { machine, id, index }
    this.overMove = null;
    this.git = {}; // where() -> { name, branch, ahead, behind, repo, linked }, null: not a repo
    this.prs = {}; // "<repo>|<branch>" or a PR's URL -> { at, pr: { number, url, title, state } | null }
    this.spacePRs = {}; // space -> its keys in this.prs
    // CI and reviews move on GitHub, not here: asked again every minute while in front.
    cx.timer.every(PR_EVERY, (cx) => { if (window()?.active) this.refreshPRs(cx, true); });
    this.checked = {}; // where() -> when it was last looked at
    this.unsure = new Set(); // where()s git couldn't answer for (a machine away)
    this.pending = new Set(); // where()s to look at next
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.ready = {}; // machine -> its layout was readable at the last look
    this.at = {}; // space -> its where() at the last look
    this.watching = new Set(); // local repos' git folders
    // Spaces made while this runs wait (at most a moment) for their git, so a
    // worktree appears under its repo instead of jumping there.
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.pressed = null;
    this.over = null;
    this.machines = [];
    this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]"));
    this.idleFolded = new Set(JSON.parse(localStorage.getItem("idle.folded") ?? "[]")); // "<machine>|<folder>"
    this.refreshMachines(cx);
    cx.timer.every(15000, cx => this.refreshMachines(cx));
    // Another screen may have changed them: read every machine's file again now and then.
    this.loadFolders(cx);
    cx.timer.every(15000, cx => this.loadFolders(cx));
    // `git status` walks the whole tree, on another machine a process there:
    // only when its answer could have changed (see `due`).
    cx.timer.every(250, (cx) => this.checkNew(cx));
    this.teardown = {};
    cx.timer.every(700, (cx) => this.watchTeardown(cx));
    // Herdr's worktree spaces shown at the last look: id -> { top }.
    this.worktrees = {};
    cx.timer.every(1000, (cx) => { this.watchClosed(cx); this.watchArtifacts(cx); });
    // "space-folders.next" and ".prev" in keys.json: the next space down the
    // list as it shows, where Herdr's own space.next goes by its own order.
    this.seen = [];
    cx.spawn(async (cx) => {
      for (;;) {
        const c = String(await nextCommand()).split(".").pop();
        if (c === "next" || c === "prev") this.step(c === "next" ? 1 : -1);
        cx.notify();
      }
    });
  }

  // One space down (1) or up (-1) from the one in front, past the spaces in
  // folded folders and machines, round from the end to the top.
  step(dir) {
    const seen = this.seen, len = seen.length;
    if (!len) return;
    const at = seen.findIndex((s) => s.id === spaces().find((w) => w.active)?.id);
    const from = at >= 0 ? at : dir > 0 ? -1 : len;
    for (let n = 1; n <= len; n++) {
      const s = seen[(((from + dir * n) % len) + len) % len];
      if (s.shown) { run("space.select", { id: s.id }); return; }
    }
  }

  checkNew(cx) {
    const now = Date.now();
    const sp = spaces();
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    this.adopt(sp, now);
    const due = this.due(now, sp, panes());
    if (due.size) this.refreshGit(due, cx);
    if (sp.some((s) => !this.shown.has(s.id))) cx.notify();
  }

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, sp, ps) {
    // Moved there: what it knew of that place may be old.
    const at = {};
    for (const s of sp) at[s.id] = where(s, ps);
    const keys = new Set(Object.values(at).filter((k) => JSON.parse(k)[1]));
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const spaceOf = {};
    for (const s of sp) for (const t of s.tabs ?? []) spaceOf[t.id] = s;
    const busy = {};
    for (const p of ps) {
      if (!p.terminal || !spaceOf[p.tab]) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[spaceOf[p.tab].id], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    for (const m of machines()) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const k of keys) if (JSON.parse(k)[0] === m.name) due.add(k);
      this.ready[m.name] = ready;
    }
    if (window().active) {
      for (const k of keys) {
        const asks = this.git[k] || this.unsure.has(k);
        if (asks && !this.folded.has(JSON.parse(k)[0]) && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
      }
    }
    return due;
  }

  // `key` and the other places in its repo (a commit there moves their ahead/behind).
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  refreshMachines(cx) {
    cx.spawn(async cx => {
      try { const r = await hc(["machine", "ls", "--json"]); if (r.code === 0) this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary); } catch {}
      cx.notify();
    });
  }

  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        for (const key of keys) await this.check(key, cx);
      }
      const used = new Set(Object.values(this.git).filter(Boolean).map((g) => JSON.parse(g.repo)).filter(([on]) => !on).map(([, repo]) => repo));
      for (const repo of this.watching) if (!used.has(repo)) this.watching.delete(repo);
      this.refreshing = false;
      this.refreshPRs(cx);
      cx.notify();
    });
  }

  // One place's git: branch, ahead/behind, its repo.
  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      // No optional locks: a status that touched the index would wake the watch again.
      // Writes nothing under .git (index lock, fsmonitor cookie): watch() would wake on it.
      const r = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v2", "--branch"], { cwd, on });
      if (r.code !== 0) {
        // Only git's own "no" is remembered as no repo; anything else is asked again.
        if (!/not a git repository/i.test(r.stderr)) this.unsure.add(key);
        this.git[key] = null;
        return;
      }
      // The repo's own .git folder names it; a worktree's top differs from it.
      const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
      const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on });
      const repo = common.stdout.trim();
      const name = repo.endsWith("/.git") ? base(repo.slice(0, -5)) : base(repo).replace(/\.git$/, "");
      const info = { name, branch: null, ahead: 0, behind: 0, repo: JSON.stringify([on, repo]), top: top.stdout.trim(), linked: repo !== `${top.stdout.trim()}/.git` };
      for (const line of r.stdout.split("\n")) {
        if (line.startsWith("# branch.head ")) info.branch = line.slice(14);
        else if (line.startsWith("# branch.ab ")) {
          const [a, b] = line.slice(12).split(" ");
          info.ahead = Math.abs(parseInt(a, 10)) || 0;
          info.behind = Math.abs(parseInt(b, 10)) || 0;
        }
      }
      this.git[key] = info;
      if (!on) this.watch(repo, cx);
    } catch {
      // Couldn't ask (the machine is away): keep what it showed, look again later.
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  // A space's PRs: its branch's, the rest of a gh stack holding that branch, and every
  // PR its Claude Code sessions opened (Claude Code notes each as a pr-link in its
  // transcript, which the status line feed names), unless its branch pins a list in git
  // config. One gh at a time; `force` asks again
  // for ones already known, merged ones aside.
  // ponytail: the trunk branches are skipped by name, since a PR "from main" is usually a fork's.
  refreshPRs(cx, force = false) {
    if (this.prBusy) return;
    this.prBusy = true;
    cx.spawn(async (cx) => {
      try { await this.findPRs(cx, force); } finally { this.prBusy = false; }
    });
  }

  async findPRs(cx, force) {
    const asks = new Map(), stacks = {}, found = {}, all = terminals(), ps = panes();
    const ask = (k, place, how) => {
      const known = this.prs[k];
      const stale = force && known && known.pr?.state !== "merged" && Date.now() - known.at > PR_EVERY / 2;
      if (!asks.has(k) && (!known || stale)) asks.set(k, { place, how });
    };
    for (const s of spaces()) {
      const place = this.at[s.id], g = this.git[place];
      if (!place) continue;
      const keys = [];
      if (g?.branch && g.branch !== "(detached)" && !["main", "master", "develop"].includes(g.branch)) {
        let branches = [g.branch];
        const [on, common] = JSON.parse(g.repo);
        // Pinned with `git config branch.<branch>.prs "559 710"` (numbers or URLs): exactly
        // those, in that order, instead of the branch's, its stack's and its sessions'.
        const pin = await exec("git", ["config", "--get", `branch.${g.branch}.prs`], { cwd: JSON.parse(place)[1], on }).catch(() => null);
        const pinned = (pin?.code === 0 ? pin.stdout : "").split(/[\s,]+/).map((p) => p.replace(/^#/, "")).filter(Boolean);
        if (pinned.length) {
          for (const p of pinned) { const k = /^\d+$/.test(p) ? `${g.repo}|#${p}` : p; keys.push(k); ask(k, place, [p]); }
          found[s.id] = keys;
          continue;
        }
        // gh stack's catalog, in the repo's .git.
        if (!stacks[g.repo]) {
          const text = await readTextFile(`${common}/gh-stack`, { on }).catch(() => null);
          try { stacks[g.repo] = JSON.parse(text ?? "{}").stacks ?? []; } catch { stacks[g.repo] = []; }
        }
        const stack = stacks[g.repo].find((st) => (st.branches ?? []).some((b) => b.branch === g.branch));
        if (stack) branches = stack.branches.map((b) => b.branch);
        for (const b of branches) { keys.push(`${g.repo}|${b}`); ask(`${g.repo}|${b}`, place, ["--head", b]); }
      }
      if (!s.machine) {
        // Its terminals, the agents its chat panes show (parked behind them: herdr.chat, no
        // herdr.space), and the ones they started (sub-agents, which carry no space).
        const tabs = new Set((s.tabs ?? []).map((c) => c.id));
        const mine = new Set(all.filter((x) => x.labels?.["herdr.space"] === s.id).map((x) => x.address));
        for (const p of ps) if (tabs.has(p.tab) && p.mod === "chat") { const t = chatTerminal(ps, p.pane); if (t) mine.add(t.address); }
        for (let more = true; more;) {
          more = false;
          for (const x of all) if (mine.has(x.parent) && !mine.has(x.address)) { mine.add(x.address); more = true; }
        }
        const transcripts = [];
        for (const address of mine) {
          const feed = await readTextFile(`${appHome()}/usage/claude/${address}.json`).catch(() => null);
          try { const f = JSON.parse(feed ?? "null")?.transcript; if (f) transcripts.push(f); } catch {}
        }
        if (transcripts.length) {
          const r = await exec("/usr/bin/grep", ["-h", "-e", '"type":"pr-link"', "--", ...transcripts]).catch(() => null);
          for (const line of (r?.stdout ?? "").split("\n")) {
            try { const url = JSON.parse(line).prUrl; if (url && !keys.includes(url)) { keys.push(url); ask(url, place, [url]); } } catch {}
          }
        }
      }
      found[s.id] = keys;
    }
    this.spacePRs = found;
    for (const [k, { place, how }] of asks) {
      const [on, cwd] = JSON.parse(place);
      const fields = ["--json", "number,url,title,state,isDraft"];
      const args = how[0] === "--head" ? ["pr", "list", ...how, "--state", "all", "--limit", "1", ...fields] : ["pr", "view", ...how, ...fields];
      const r = await loginExec("gh", args, { cwd, on }).catch(() => null);
      // gh missing, signed out or offline: keep what showed, try again next round.
      if (r?.code !== 0) continue;
      try {
        const out = JSON.parse(r.stdout), pr = Array.isArray(out) ? out[0] : out;
        if (pr?.state === "OPEN" && !pr.isDraft) {
          // The aggregate is readable with status access even when individual check runs aren't.
          const checks = await loginExec("gh", ["api", "graphql", "-F", "owner={owner}", "-F", "repo={repo}", "-F", `number=${pr.number}`, "-f", `query=${PR_CHECKS}`], { cwd, on }).catch(() => null);
          try {
            const state = checks?.code === 0 && JSON.parse(checks.stdout).data?.repository?.pullRequest?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;
            if (state) pr.statusCheckRollup = [{ state }];
          } catch {}
        }
        this.prs[k] = { at: Date.now(), pr: pr ? { number: pr.number, url: pr.url, title: pr.title, state: prState(pr) } : null };
      } catch {}
      cx.notify();
    }
    cx.notify();
  }

  // A space's PRs, each once: a stack bottom to top, then its sessions' in the order opened.
  prsOf(w) {
    const seen = new Set();
    return (this.spacePRs[w.id] ?? []).map((k) => this.prs[k]?.pr).filter((pr) => pr && !seen.has(pr.url) && seen.add(pr.url));
  }

  // The PR chip on a row's title line: its number, colored by state; opens it. Several:
  // how many, colored by the one most in need, and a list of them on hover.
  prChip(id, prs, t) {
    const stop = (el) => el
      // Not a press on the row: it would select or start dragging the space.
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_mouse_up("left", (_e, cx) => cx.stop_propagation());
    const chip = (state) => stop(h_flex().id(`pr-${id}`).h(18).px(5).gap(3).flex_none().items_center().rounded(5).cursor_pointer()
      .text_size(11).text_color(t[PR_LOOK[state][0]]).hover((s) => s.bg(t.hover))
      .child(svg(`mods/space-folders/${PR_LOOK[state][1]}.svg`).size(11)));
    if (prs.length === 1) {
      const [pr] = prs;
      return chip(pr.state).tooltip(`PR #${pr.number}: ${PR_LOOK[pr.state][2]}`)
        .on_click((_e, cx) => { cx.stop_propagation(); exec("open", [pr.url]); })
        .child(`#${pr.number}`);
    }
    const worst = PR_RANK.find((s) => prs.some((pr) => pr.state === s));
    // From more than one repo: each says which.
    const repo = (pr) => pr.url.split("/")[4];
    const many = new Set(prs.map(repo)).size > 1;
    const item = (pr) => stop(h_flex().id(`pr-${id}-${pr.url}`).px(8).py(5).gap(7).items_start().rounded(6).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { cx.stop_propagation(); exec("open", [pr.url]); })
      .child(svg(`mods/space-folders/${PR_LOOK[pr.state][1]}.svg`).size(12).mt(2).flex_none().text_color(t[PR_LOOK[pr.state][0]]))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(h_flex().gap(6).child(div().flex_none().text_color(t[PR_LOOK[pr.state][0]]).child(`#${pr.number}`))
          .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(pr.title ?? "")))
        .child(div().truncate().text_size(11).text_color(t.dim).child([...(many ? [repo(pr)] : []), PR_LOOK[pr.state][2]].join(" \u00b7 ")))));
    return HoverCard.new(`prs-${id}`).open_delay(150).anchor("top_right")
      .trigger(chip(worst).child(`${prs.length} PRs`))
      .content(v_flex().w(320).p(4).gap(1).rounded(10).bg(t.popover).border(1).border_color(t.border).text_size(12.5)
        .children(prs.map(item)));
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    this.watching.add(repo);
    cx.spawn(async (cx) => {
      try {
        while (this.watching.has(repo)) {
          await watchFolder(repo);
          const mine = JSON.stringify([null, repo]);
          if (this.watching.has(repo)) this.refreshGit(Object.keys(this.git).filter((k) => this.git[k]?.repo === mine), cx);
        }
      } catch { this.watching.delete(repo); }
    });
  }

  menu(w) {
    // A popup is as tall as its items; height is only the most.
    openOverlay({ mod: "menu-hooks", kind: "popup", width: 200, height: 260, props: { tab: "space", target: { id: w.id } } });
  }

  // ---- folders ----

  // Each machine's file, read again; a newer copy here (a save on its way) wins.
  loadFolders(cx) {
    const names = [null, ...this.machines.filter((m) => m.state === "connected").map((m) => m.name)];
    cx.spawn(async (cx) => {
      for (const m of names) {
        const read = await readFolders(m).catch(() => null), now = all()[key(m)];
        if (read && (!now || read.at > now.at)) setShared("space-folders", { ...all(), [key(m)]: read });
      }
      cx.notify();
    });
  }

  newFolder(machine) {
    const f = folders(machine), id = `f${Date.now().toString(36)}`;
    saveFolders(machine, { ...f, list: [...f.list, { id, name: "New folder", folded: false }] });
    openOverlay({ mod: "space-folders", kind: "dialog", width: 460, props: { edit: id, machine } });
  }

  reorder(machine, from, to) {
    const f = folders(machine), list = [...f.list], i = list.findIndex((x) => x.id === from), j = list.findIndex((x) => x.id === to);
    if (i < 0 || j < 0) return;
    list.splice(j, 0, ...list.splice(i, 1));
    saveFolders(machine, { ...f, list });
  }

  // One of the spaces' avatar colors, or null for grey.
  paint(machine, id, color) {
    const f = folders(machine);
    saveFolders(machine, { ...f, list: f.list.map((x) => x.id === id ? { ...x, color } : x) });
  }

  toggleFolder(machine, id) {
    const f = folders(machine);
    saveFolders(machine, { ...f, list: f.list.map((x) => x.id === id ? { ...x, folded: !x.folded } : x) });
  }

  // A space dropped into a folder (or out of one, with null): only one of its own
  // machine's. Out of a folder its rules would put it in, it stays out ("").
  drop(index, id) {
    const s = spaces()[index], machine = s?.machine ?? null, f = folders(machine);
    if (!s || (id && !f.list.some((x) => x.id === id))) return;
    const of = { ...f.of };
    if (id) of[localId(s)] = id;
    else if (folderOf(s, f, panes(), this.git[where(s, panes())])) of[localId(s)] = "";
    else delete of[localId(s)];
    saveFolders(machine, { ...f, of });
  }

  // A space made from a folder (its + or its menu) goes in it: the first new space
  // on that machine, once Herdr has made it.
  adopt(sp, now) {
    const want = shared("space-folders.new");
    if (!want) return;
    const before = new Set(want.before), fresh = sp.find((s) => !before.has(s.id) && (s.machine ?? null) === (want.machine ?? null));
    if (fresh || now > want.until) setShared("space-folders.new", null);
    if (!fresh) return;
    const f = folders(want.machine);
    if (f.list.some((x) => x.id === want.id)) saveFolders(want.machine, { ...f, of: { ...f.of, [localId(fresh)]: want.id } });
  }

  saveFolder() {
    const { id, machine, overlay } = this.editing, f = folders(machine);
    const name = this.name.value().trim(), path = this.path.value().trim() || null, match = this.match.value().trim() || null;
    saveFolders(machine, { ...f, list: f.list.map((x) => x.id === id ? { ...x, name: name || x.name, path, match } : x) });
    closeOverlay(overlay);
  }

  // The system's folder picker, for this computer: home written as "~".
  choose(cx) {
    cx.spawn(async (cx) => {
      const picked = await pickFolder({ prompt: "Start new spaces in" });
      if (!picked) return;
      this.path.set_value(picked.startsWith(home()) ? `~${picked.slice(home().length)}` : picked);
      if (this.mirror) this.match.set_value(this.path.value());
      cx.notify();
    });
  }

  // A machine's folders, each with its spaces and the machines it takes in,
  // then the spaces in none. A worktree goes where its checkout's space goes.
  // Every space goes in `seen` in this order, folded away (`hidden`) or not,
  // for the keys that step through the list.
  foldered(rows, machine, t, collapsed, { guests = [], nested = false, hidden = false, seen = [] } = {}) {
    const draw = (r, away) => {
      seen.push({ id: r.w.id, shown: !away });
      return away ? [] : [collapsed ? this.compact(r, t) : this.row(r, t)];
    };
    const f = folders(machine), { list } = f, ps = panes();
    let parent = null;
    const placed = rows.map((r) => {
      if (!r.tree) parent = folderOf(r.w, f, ps, r.g);
      return { ...r, folder: parent, nested };
    });
    // A space is active while it has an agent, idle or not; a worktree goes
    // with its checkout's space, the pair active when either is.
    const agentIn = (r) => this.now.agents.some((a) => a.space === r.w.id);
    const spacesOf = (rows) => {
      const groups = [];
      for (const r of rows) r.tree && groups.length ? groups.at(-1).push(r) : groups.push([r]);
      return groups.map((g) => ({ busy: Boolean(machine) || g.some(agentIn), shown: g.some((r) => r.w.active), draw: (away) => g.flatMap((r) => draw(r, away)) }));
    };
    // Chat agents keep their folder active even though their terminals are parked.
    const open = (r) => Boolean(r.w.machine) || agentIn(r) || this.now.terminals.some((x) => x.labels?.["herdr.space"] === localId(r.w));
    const folderItems = list.map((f, n) => {
      const inside = placed.filter((r) => r.folder === f.id);
      const visitors = guests.filter((g) => g.folder === f.id);
      const counted = [...inside, ...visitors.flatMap((g) => g.rows)];
      return {
        busy: counted.some(open), shown: counted.some((r) => r.w.active),
        draw: (hide) => [
          ...(hide ? [] : [this.folderHead(f, n, machine, counted, t, collapsed)]),
          ...this.split(spacesOf(inside), `${key(machine)}|${f.id}`, true, hide || f.folded, t, collapsed),
          ...visitors.flatMap((g) => this.machineSection(g.m, g.rows, t, collapsed, { nested: true, hidden: hide || f.folded, seen })),
        ],
      };
    });
    return this.split([...folderItems, ...spacesOf(placed.filter((r) => !r.folder))], `${key(machine)}|`, nested, hidden, t, collapsed);
  }

  // Active items (folders, spaces) first, then the rest under a line that folds
  // them away; whatever holds the shown space stays.
  split(items, id, indent, away, t, collapsed) {
    const on = items.filter((x) => x.busy), off = items.filter((x) => !x.busy);
    if (!on.length || !off.length) return items.flatMap((x) => x.draw(away));
    const folded = this.idleFolded.has(id);
    return [
      ...on.flatMap((x) => x.draw(away)),
      ...(away ? [] : [this.idleHead(id, off.length, folded, indent, t, collapsed)]),
      ...off.flatMap((x) => x.draw(away || (folded && !x.shown))),
    ];
  }

  idleHead(id, count, folded, indent, t, collapsed) {
    // As tall as a folder's header, to hit easily.
    const head = h_flex().id(`idle-${id}`).h(30).flex_none().pl(collapsed ? 2 : indent ? 26 : 8).pr(8).gap(7).items_center().rounded(8)
      .text_size(12).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.muted))
      .on_click((_e, cx) => {
        folded ? this.idleFolded.delete(id) : this.idleFolded.add(id);
        localStorage.setItem("idle.folded", JSON.stringify([...this.idleFolded]));
        cx.notify();
      })
      // A space dragged here goes nowhere (not out of its folder, as below the list).
      .on_mouse_move((_e, cx) => { if (this.pressed !== null && this.over !== null) { this.over = null; cx.notify(); } })
      .on_mouse_up("left", (_e, cx) => { if (this.pressed !== null) { this.pressed = null; this.over = null; cx.stop_propagation(); cx.notify(); } });
    if (collapsed) return head.justify_center().child(div().w_full().h(1).bg(t.border));
    return head
      .child(div().flex_1().min_w(0).truncate().child("Inactive"))
      .child(div().flex_none().text_size(11.5).child(String(count)))
      .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none());
  }

  folderHead(f, n, machine, inside, t, collapsed) {
    const status = URGENT.find((s) => inside.some((r) => r.w.status === s));
    const target = this.pressed !== null && this.overFolder === f.id;
    // A folder dragged over this one: a line where it would go, as for spaces.
    const moving = this.moving, aimed = moving && moving.id !== f.id && this.overMove === f.id;
    // As tall as a space's row, with an 18px tile where a space has its avatar.
    const head = h_flex().relative().id(`folder-${f.id}`).h(30).flex_none().px(collapsed ? 2 : 8).gap(9).items_center().rounded(8)
      .text_color(t.foreground).cursor_pointer()
      .when(target, (el) => el.bg(t.selected).border_1().border_color(t.accent))
      .when(!target, (el) => el.hover((s) => s.bg(t.hover)))
      .when(Boolean(moving) && moving.id === f.id && this.overMove !== f.id, (el) => el.opacity(0.5))
      .when(Boolean(aimed), (el) => el.child(div().absolute().left(0).right(0).h(2).bg(t.accent)
        .when(moving.index < n, (line) => line.bottom(0)).when(moving.index > n, (line) => line.top(0))))
      .on_mouse_down("left", () => { this.moving = { machine, id: f.id, index: n }; this.overMove = f.id; })
      .on_mouse_move((_e, cx) => {
        if (this.pressed !== null && this.overFolder !== f.id) { this.overFolder = f.id; this.over = null; cx.notify(); }
        const over = this.moving && (this.moving.machine ?? null) === (machine ?? null) ? f.id : null;
        if (this.moving && this.overMove !== over) { this.overMove = over; cx.notify(); }
      })
      .on_mouse_up("left", (_e, cx) => {
        if (this.pressed !== null) this.drop(this.pressed, f.id);
        else if (this.moving && this.moving.id !== f.id && this.overMove === f.id) this.reorder(machine, this.moving.id, f.id);
        this.pressed = null; this.over = null; this.overFolder = null; this.moving = null; this.overMove = null;
        cx.notify();
      })
      .on_click(() => this.toggleFolder(machine, f.id))
      .on_mouse_down("right", () => openOverlay({ mod: "space-folders", kind: "popup", width: 210, height: 192, props: { folderMenu: f.id, machine } }));
    // Built like a space's avatar: a filled 18px tile in the folder's color, its mark in white.
    const tile = h_flex().size(18).flex_none().rounded(5).items_center().justify_center().bg(f.color ? (MARK[f.color] ?? f.color) : t.dim)
      .child(svg("mods/workspace-chrome/folder.svg").size(13).text_color("#ffffff"));
    if (collapsed) return head.justify_center().child(tile);
    return head
      .child(tile)
      .child(div().flex_1().min_w(0).truncate().font_medium().child(f.name))
      // Folded, it still says when something in it is running or needs you.
      .when(f.folded && status === "working", (el) => el.child(svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.working).spin(900)))
      .when(f.folded && Boolean(status) && status !== "working", (el) => el.child(div().flex_none().text_color(tone(t, status)).child(glyph(status))))
      .child(div().id(`folder-add-${f.id}`).flex_none().px(4).rounded(4).text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => { cx.stop_propagation(); newSpaceIn(machine, f.id); }).child("+"))
      .child(div().flex_none().text_size(11.5).text_color(t.dim).child(String(inside.length)))
      .child(svg(`mods/workspace-chrome/chevron-${f.folded ? "right" : "down"}.svg`).size(11).flex_none().text_color(t.dim));
  }

  folderMenuView(t) {
    const { id, machine, overlay } = this.folderMenu;
    const item = (key, label, action) => div().id(key).h(30).px(10).flex().items_center().rounded(6).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click(() => { closeOverlay(overlay); action(); }).child(label);
    const current = folders(machine).list.find((x) => x.id === id)?.color ?? null;
    const path = folders(machine).list.find((x) => x.id === id)?.path ?? null;
    const swatch = (color) => div().id(`folder-color-${color ?? "grey"}`).size(20).flex_none().rounded(10).cursor_pointer()
      .bg(color ? MARK[color] : t.dim).border_2().border_color(color === current ? t.foreground : t.popover)
      .hover((s) => s.border_color(t.muted)).on_click(() => { this.paint(machine, id, color); closeOverlay(overlay); });
    return v_flex().id("folder-menu").size_full().p(5).gap(1).bg(t.popover).text_color(t.foreground).text_size(12.5)
      .child(h_flex().px(8).pt(6).pb(8).gap(6).items_center().children([null, ...Object.keys(MARK)].map(swatch)))
      .child(item("folder-space", "New space here", () => newSpaceIn(machine, id)))
      .child(item("folder-edit", "Edit folder…", () => openOverlay({ mod: "space-folders", kind: "dialog", width: 460, props: { edit: id, machine } })))
      .when(Boolean(path), (el) => el.child(item("folder-worktree", "Edit worktree setup…", () => openOverlay({
        mod: "worktree-setup", kind: "window", key: `worktree-setup:${machine ?? ""}:${path}`, width: 640, height: 620,
        props: { folder: machine ? path : path.replace(/^~(?=\/|$)/, home()), machine } }))))
      .child(item("folder-delete", "Delete folder", () => {
        const f = folders(machine);
        saveFolders(machine, { list: f.list.filter((x) => x.id !== id), of: Object.fromEntries(Object.entries(f.of).filter(([, v]) => v !== id)) });
      }));
  }

  // ---- a new space in a folder: what to open in it ----

  initNewSpace(id, machine, overlay, cx) {
    const prefs = shared(LAUNCH) ?? {};
    this.launching = { id, machine, overlay, path: null, repo: false, agents: null };
    this.mode = prefs.mode ?? "main";
    this.sandbox = prefs.sandbox ?? true;
    // The space's title; the branch follows it, hyphenated, until it's edited by hand.
    this.title = InputState.new({ placeholder: "Title (optional)" });
    this.branch = InputState.new({ placeholder: "branch-name" });
    this.title.on("change", (_e, cx) => { if (!this.branchEdited) this.branch.set_value(hyphenate(this.title.value())); cx.notify(); });
    this.branch.on("change", (_e, cx) => { this.branchEdited = this.branch.value() !== hyphenate(this.title.value()); this.error = null; cx.notify(); });
    // Enter starts the default agent, the first one listed.
    for (const input of [this.title, this.branch]) input.on("submit", (_e, cx) => {
      const l = this.launching, a = this.choices()[0];
      if (a?.installed && !this.busy) this.startSpace(argvFor(a, l.agents, !l.machine && this.sandbox), a.name, cx);
    });
    this.title.focus();
    cx.timer.after(300, () => this.title.focus());
    cx.spawn(async (cx) => {
      const raw = folders(machine).list.find((f) => f.id === id)?.path;
      const path = raw ? await expand(machine, raw).catch(() => null) : null;
      const git = (args) => (path ? execFile("git", ["-C", path, ...args], { on: machine }).catch(() => null) : null);
      const [agents, top, base] = await Promise.all([
        availableAgents(machine).catch(() => []),
        git(["rev-parse", "--show-toplevel"]),
        // Worktrees start from the remote's default branch, not whatever is checked out.
        git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]),
      ]);
      const repo = top?.code === 0 ? top.stdout.trim() : null;
      Object.assign(this.launching, { path, agents, repo, base: base?.code === 0 ? base.stdout.trim() : "HEAD" });
      cx.notify();
    });
  }

  // argv: an agent to run, or none for a terminal. In a worktree, the space opens on
  // a new checkout at ~/.herdr/worktrees/<repo>/<branch>, where Herdr's own go, and
  // the repo's worktree setup (agent/worktree) runs there before the agent starts.
  startSpace(argv, name, cx) {
    const { id, machine, overlay, path, repo } = this.launching;
    const open = (folder, fresh) => {
      const cmd = fresh ? worktreeArgv("start", folder, argv ? ["--", ...argv] : [], machine) : argv;
      setShared(LAUNCH, { mode: this.mode, sandbox: this.sandbox });
      expectSpace(machine, id, 60000);
      closeOverlay(overlay);
      const title = this.title.value().trim();
      // machine "" is this computer: left out, Herdr would use the focused space's machine.
      run("space.new", { machine: machine ?? "", ...(folder ? { folder } : {}), ...(title ? { name: title } : {}), ...(cmd ? { argv: cmd } : {}), ...(name ? { tab: name } : {}) });
    };
    if (!(repo && this.mode === "worktree")) return open(path);
    const branch = this.branch.value().trim();
    if (!branch) { this.error = "Name the branch first."; this.branch.focus(); return cx.notify(); }
    this.busy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      const root = `${await expand(machine, "~")}/.herdr/worktrees/${base(repo)}`;
      const r = await freshWorktree(repo, branch, (b) => `${root}/${b.replace(/[^A-Za-z0-9._-]+/g, "-")}`, machine);
      this.busy = false;
      if (r.error) { this.error = r.error; return cx.notify(); }
      if (r.branch !== branch) notify({ title: `Made branch ${r.branch}`, body: `${branch} was taken.`, level: "info" });
      open(r.dir, true);
    });
  }

  // The agents the popup offers: the installed ones, then two that aren't.
  choices() {
    const listed = (this.launching.agents ?? []).filter((a) => !a.key.endsWith("-unsandboxed"));
    return [...listed.filter((a) => a.installed), ...listed.filter((a) => !a.installed).slice(0, 2)];
  }

  newSpaceView(t) {
    const l = this.launching;
    const sandboxable = !l.machine, sandbox = sandboxable && this.sandbox;
    const choices = this.choices();
    const row = (key, icon, name, hint, enabled, action) => h_flex().id(`new-${key}`).h(32).px(9).gap(10).flex_none().items_center().rounded(7)
      .text_color(enabled ? t.foreground : t.dim).when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(action))
      .child(h_flex().w(16).flex_none().justify_center().child(icon)).child(div().flex_1().min_w(0).truncate().child(name))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(hint));
    const iconOf = (a) => (a.icon ? (a.tint ? svg(a.icon).size(15).text_color(t.foreground) : image(a.icon).size(15)) : div());
    const mode = (m, icon, label) => h_flex().id(`mode-${m}`).flex_1().h(28).gap(6).items_center().justify_center().rounded(6).cursor_pointer()
      .when(this.mode === m, (el) => el.bg(t.solid).text_color(t.solid_foreground))
      .when(this.mode !== m, (el) => el.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
      .on_click((_e, cx) => { this.mode = m; cx.notify(); })
      .child(svg(`mods/workspace-chrome/${icon}.svg`).size(13)).child(label);
    const worktree = Boolean(l.repo) && this.mode === "worktree";
    const where = worktree ? `A new branch from the latest ${l.base} in its own folder, so agents work in parallel without touching the main checkout.`
      : l.path ? `Opens in ${tilde(l.path)}.` : "Opens in your home folder. Set a start folder with Edit folder…";
    const field = (key, icon, state, bad) => h_flex().id(`field-${key}`).mx(4).mb(4).h(30).px(9).gap(8).items_center().rounded(7).border_1()
      .border_color(bad ? t.blocked : t.input).bg(t.background)
      .child(svg(`mods/workspace-chrome/${icon}.svg`).size(13).flex_none().text_color(t.dim))
      .child(Input.new(state).flex_1().text_size(12.5).text_color(t.foreground));
    return v_flex().id("new-space").size_full().p(5).gap(1).bg(t.popover).text_size(12.8).text_color(t.foreground)
      .when(Boolean(l.repo), (el) => el.child(h_flex().m(4).p(2).gap(2).rounded(8).bg(t.background).border_1().border_color(t.border)
        .child(mode("main", "folder", "Main checkout")).child(mode("worktree", "git-branch", "Worktree"))))
      .child(div().px(9).pt(4).pb(6).text_size(11.5).text_color(t.dim).child(where))
      .child(field("title", "square-pen", this.title, false))
      .when(worktree, (el) => el.child(field("branch", "git-branch", this.branch, Boolean(this.error))))
      .when(Boolean(this.error), (el) => el.child(div().px(9).pb(4).text_size(11.5).text_color(t.blocked).child(this.error)))
      .when(Boolean(this.busy), (el) => el.child(div().px(9).pb(4).text_size(11.5).text_color(t.dim).child("Fetching and creating the worktree…")))
      .when(sandboxable, (el) => el.child(row("sandbox", svg(SHIELD).size(14).text_color(sandbox ? t.ansi2 : t.dim),
        sandbox ? "Sandboxed: home folder and writes blocked" : "Not sandboxed", sandbox ? "On" : "Off", true,
        (_e, cx) => { this.sandbox = !this.sandbox; cx.notify(); })))
      .child(div().h(1).mx(4).my(4).bg(t.border))
      .when(!l.agents, (el) => el.child(div().px(9).py(6).text_color(t.dim).child("Checking installed agents…")))
      .children(choices.map((a, i) => row(a.key, iconOf(a), a.name, a.installed ? (i === 0 ? "default" : "") : "not installed", a.installed,
        (_e, cx) => this.startSpace(argvFor(a, l.agents, sandbox), a.name, cx))))
      .child(div().h(1).mx(4).my(4).bg(t.border))
      .child(row("terminal", svg("icons/shell.svg").size(14), "Terminal", "", true, (_e, cx) => this.startSpace(null, null, cx)));
  }

  editView(t) {
    const { machine, overlay } = this.editing;
    const button = (key, label, primary, action) => h_flex().id(key).h(32).px(14).flex_none().items_center().rounded(8).border_1()
      .border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .text_size(12.5).font_medium().cursor_pointer().hover((s) => s.opacity(0.88)).on_click(action).child(label);
    const field = (label, input, hint, extra = null) => v_flex().gap(6)
      .child(div().text_size(12).font_medium().text_color(t.muted).child(label))
      .child(h_flex().gap(8)
        .child(div().flex_1().min_w(0).h(34).px(10).flex().items_center().rounded(8).border_1().border_color(t.input).bg(t.background)
          .child(Input.new(input).w_full().text_size(13).text_color(t.foreground)))
        .when(Boolean(extra), (el) => el.child(extra)))
      .when(Boolean(hint), (el) => el.child(div().text_size(11.5).text_color(t.dim).child(hint)));
    return v_flex().id("folder-edit").w_full().p(20).gap(16).bg(t.popover).text_color(t.foreground)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(overlay); cx.stop_propagation(); } })
      .child(div().text_size(15).font_semibold().child("Edit folder"))
      .child(field("Name", this.name, null))
      .child(field("Start new spaces in", this.path, "Its + and New space here open a space there.",
        machine ? null : button("folder-choose", "Choose…", false, (_e, cx) => this.choose(cx))))
      .child(field("Collect spaces from", this.match,
        "Spaces working in these folders join this one. Comma-separated: a folder name like wbso-ai, or a path like ~/code/client-*."))
      .child(h_flex().pt(4).gap(8).justify_end()
        .child(button("folder-cancel", "Cancel", false, () => closeOverlay(overlay)))
        .child(button("folder-save", "Save", true, () => this.saveFolder())));
  }

  // Spaces in order, each worktree space moved under its main checkout's.
  ordered() {
    const sp = spaces(), ps = panes();
    const ready = (w) => this.shown.has(w.id) || where(w, ps) in this.git || Date.now() - (this.born[w.id] ??= Date.now()) > 1500;
    for (const w of sp) if (!this.shown.has(w.id) && ready(w)) this.shown.add(w.id);
    const list = sp.map((w, i) => ({ w, i, g: this.git[where(w, ps)] ?? null })).filter((r) => this.shown.has(r.w.id));
    const mains = new Set(list.filter((r) => r.g && !r.g.linked).map((r) => r.g.repo));
    const nested = (r) => r.g?.linked && mains.has(r.g.repo);
    const out = [];
    const placed = new Set(); // repos whose worktrees are listed (under the first of its spaces)
    for (const r of list) {
      if (nested(r)) continue;
      out.push({ ...r, tree: null });
      if (!r.g || r.g.linked || placed.has(r.g.repo)) continue;
      placed.add(r.g.repo);
      const kids = list.filter((k) => nested(k) && k.g.repo === r.g.repo);
      kids.forEach((k, n) => out.push({ ...k, tree: n === kids.length - 1 ? "└─" : "├─" }));
    }
    return out;
  }

  // Whether a machine's spaces are still coming in.
  machineLoading(m) {
    const layout = machines().find(k => k.name === m)?.layout;
    return layout === "loading" || (!layout && this.machines.some(k => k.name === m && k.state === "connected"))
      || spaces().some(s => (s.machine ?? null) === m && !this.shown.has(s.id));
  }

  loadingRow(m, t, collapsed) {
    return div().id(`machine-loading-${m ?? "local"}`).h(28).flex_none().px(8).text_size(12).text_color(t.dim).child(collapsed ? "…" : "Loading…");
  }

  // A machine's header and, unless it's folded, its folders and spaces. In a
  // folder on this computer (`nested`) the header is indented like the
  // folder's spaces, and so are the machine's spaces.
  machineSection(m, mine, t, collapsed, { nested = false, guests = [], hidden = false, seen = [] } = {}) {
    const machine = this.machines.find(k => k.name === m);
    const connected = !m || machine?.state === "connected";
    const folded = this.folded.has(m);
    const head = h_flex().id(`machine-${m ?? "local"}`).h(26).flex_none().pl(collapsed ? 2 : nested ? 26 : 8).pr(collapsed ? 2 : 8).gap(7).items_center().text_size(11).text_color(t.dim)
      .cursor_pointer().hover(s => s.bg(t.hover))
      .on_click((_e, cx) => {
        folded ? this.folded.delete(m) : this.folded.add(m);
        localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
        cx.notify();
      })
      .child(svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(13).flex_none())
      .when(!collapsed, el => el.child(div().flex_1().truncate().child(m ?? "This computer"))
        .when(!connected, el => el.child(div().flex_none().child((machine?.state ?? "asleep").replace(/_/g, " "))))
        .when(connected, el => el.child(div().id(`machine-folder-${m ?? "local"}`).flex_none().px(3).rounded(4).hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { cx.stop_propagation(); this.newFolder(m); }).child(svg("mods/workspace-chrome/folder-plus.svg").size(12))))
        .when(connected, el => el.child(div().id(`machine-add-${m ?? "local"}`).flex_none().px(4).rounded(4).hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", { machine: m ?? "" }); }).child("+")))
        .child(div().size(6).rounded(3).flex_none().bg(connected ? t.ansi2 : t.dim))
        .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none()));
    const empty = h_flex().id(`machine-new-${m ?? "local"}`).h(28).flex_none().pl(nested ? 26 : 8).pr(8).gap(7).items_center().rounded(7)
      .text_size(12).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_click(() => run("space.new", { machine: m ?? "" }))
      .child(svg("mods/workspace-chrome/plus.svg").size(12)).when(!collapsed, el => el.child("New space there"));
    const body = mine.length || guests.length ? this.foldered(mine, m, t, collapsed, { guests, nested, hidden: hidden || folded, seen })
      : [this.machineLoading(m) ? this.loadingRow(m, t, collapsed) : empty];
    return hidden ? [] : [head, ...(folded ? [] : body)];
  }

  // The rows, under a header per machine once one isn't this computer. A
  // machine a folder here takes in shows in that folder instead. `seen`
  // collects the spaces in this order (see foldered).
  grouped(t, collapsed, seen = []) {
    const rows = this.ordered(), ps = panes();
    const remote = [...new Set([...rows.map(r => r.w.machine).filter(Boolean), ...this.machines.map(m => m.name)])].sort();
    const guests = remote.map((m) => {
      const mine = rows.filter((r) => r.w.machine === m);
      return { m, rows: mine, folder: machineFolder(m, mine, ps) };
    });
    const housed = guests.filter((g) => g.folder);
    const loose = guests.filter((g) => !g.folder);
    const local = rows.filter((r) => !r.w.machine);
    if (!loose.length) {
      return this.machineLoading(null) && !local.length && !housed.length ? [this.loadingRow(null, t, collapsed)] : this.foldered(local, null, t, collapsed, { guests: housed, seen });
    }
    return [
      ...this.machineSection(null, local, t, collapsed, { guests: housed, seen }),
      ...loose.flatMap((g) => this.machineSection(g.m, g.rows, t, collapsed, { seen })),
    ];
  }

  // What a space's row says, from its terminals and panes (read once per render into this.now):
  // its most urgent agent, its working sub-agents, and whether one runs in the sandbox.
  facts(w) {
    const id = localId(w);
    const agents = this.now.agents.filter((a) => a.space === w.id);
    const parked = new Set(agents.map((a) => a.address));
    const mine = this.now.terminals.filter((x) => x.labels?.["herdr.space"] === id || parked.has(x.address));
    const addresses = new Set(mine.map((x) => x.address));
    const lead = agents.reduce((m, a) => (!m || (RANK[a.status] ?? 0) > (RANK[m.status] ?? 0) ? a : m), null);
    const subs = this.now.terminals.filter((x) => addresses.has(x.parent) && x.status === "working").length;
    const sandboxed = mine.some((x) => x.labels?.["herdr.sandbox"]);
    return { lead, subs, sandboxed };
  }

  // Three lines, the way an agent list reads: the repo; the
  // space's title and its agent; then the branch and what's running, when there's news.
  row({ w, i, g, tree, folder, nested }, t) {
    const on = w.active;
    const colors = shared("space.colors") ?? {};
    const color = colors[w.id] ?? "ansi6";
    const fill = color.startsWith("#") ? color : (MARK[color] ?? t[color]);
    const { lead, subs, sandboxed } = this.facts(w);
    // Not a repo: where it is now (not where it was made) names it.
    const here = place(w, this.now.panes);
    const repo = g?.name ?? (here && here !== home() ? base(here) : "~");
    const branch = g?.branch ?? (g ? "detached" : null);
    const prs = this.prsOf(w);
    const tearing = this.teardown[w.id];
    const news = [
      ...(branch ? [branch] : []),
      ...(g?.ahead ? [`\u2191${g.ahead}`] : []), ...(g?.behind ? [`\u2193${g.behind}`] : []),
      ...(subs ? [`${subs} sub-agent${subs === 1 ? "" : "s"} working`] : []),
    ];
    const third = tearing ? tearing.line || "Tearing down" : on || subs || g?.ahead || g?.behind ? news.join(" \u00b7 ") : "";
    const folderName = folder ? folders(w.machine ?? null).list.find((f) => f.id === folder)?.name : null;
    // The repo line goes when it would only repeat the folder or the title.
    const title = shownName(w, lead);
    // A home space's "~" says nothing either.
    const inline = repo === "~" || [folderName, title].some((n) => n?.trim().toLowerCase() === repo.toLowerCase());
    // A dot in the space's color, as Herdr's own sidebar marks spaces (its theme color, not MARK's).
    const badge = h_flex().size(14).flex_none().items_center().justify_center()
      .child(div().size(9).rounded(3).bg(color.startsWith("#") ? color : (t[color] ?? fill)));
    const icon = lead?.program?.icon ? (lead.program.tint ? svg(lead.program.icon).size(14).text_color(t.muted) : image(lead.program.icon).size(14)) : null;
    const state = lead?.status === "working" ? svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.working).spin(900)
      : lead && (lead.status === "blocked" || lead.status === "done") ? div().size(6).flex_none().rounded(3).bg(tone(t, lead.status)) : null;
    return v_flex()
      .relative()
      .id(`space-${w.id}`)
      .pl(folder || nested ? 26 : 8)
      .pr(8)
      .py(6)
      .gap(2)
      .flex_none()
      .rounded(8)
      .when(on, (el) => el.bg(t.selected))
      .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
      .when(this.pressed === i && this.over !== i, (el) => el.opacity(0.5))
      .when(this.pressed !== null && this.over === i && this.pressed !== i, (el) => el.child(
        div().absolute().left(0).right(0).h(2).bg(t.accent)
          .when(this.pressed < i, line => line.bottom(0))
          .when(this.pressed > i, line => line.top(0)),
      ))
      .on_mouse_down("left", () => {
        this.pressed = i;
        this.over = i;
      })
      .on_mouse_move((_e, cx) => {
        const source = spaces()[this.pressed];
        const over = source && (source.machine ?? null) === (w.machine ?? null) ? i : null;
        if (this.pressed !== null && (this.over !== over || this.overFolder !== null)) {
          this.over = over;
          this.overFolder = null;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const from = this.pressed;
        const over = this.over;
        this.pressed = null;
        this.over = null;
        // Dropped on a space: it goes to that place, and into that space's folder.
        if (from !== null && over === i && from !== i) { this.drop(from, folder); run("space.move", { id: spaces()[from].id, index: i + 1 }); }
        else if (from === i) run("space.select", { id: w.id });
        cx.notify();
      })
      .on_mouse_down("right", () => this.menu(w))
      // The repo (a worktree under its checkout: its branch);
      // in a folder named after the repo, that line would only repeat the folder.
      .when(!inline, (el) => el.child(h_flex().gap(6).items_center().text_size(11.5).text_color(t.dim)
        .when(Boolean(tree), (el) => el.pl(14).child(svg("mods/workspace-chrome/branch.svg").size(12).flex_none()))
        .when(!tree, (el) => el.child(badge))
        .child(div().flex_1().min_w(0).truncate().child(tree ? branch ?? repo : repo))))
      // The title, struck through while it's torn down (worktree-hooks), and its agent.
      .child(h_flex().gap(6).items_center().text_size(13)
        // On a folder's rows the agent's icon stands in for the repo badge (kept with no agent).
        .when(inline, (el) => el.child(icon ?? badge))
        .child(div().relative().flex_1().min_w(0).truncate().font_medium().text_color(tearing ? t.dim : t.foreground).child(title)
          .when(Boolean(tearing), (el) => el.child(div().absolute().left(0).right(0).top(0).bottom(0).flex().items_center()
            .child(div().w_full().h(1).bg(t.dim)))))
        .when(sandboxed, (el) => el.child(div().id(`sbx-${w.id}`).flex_none().text_color(t.ansi2).tooltip("Sandboxed")
          .child(svg("mods/agent-bar/shield.svg").size(12))))
        .when(prs.length > 0, (el) => el.child(this.prChip(w.id, prs, t)))
        .when(Boolean(state), (el) => el.child(state))
        .when(Boolean(icon) && !inline, (el) => el.child(icon)))
      .when(Boolean(third), (el) => el.child(h_flex().gap(5).items_center().text_size(11.5).text_color(t.dim)
        .child(div().flex_1().min_w(0).truncate().child(third))
        .when(Boolean(tearing), (el) => el.child(svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().spin(900)))));
  }

  // Spaces worktree-hooks is tearing down (shared "worktree.teardown": id -> since), and
  // the last line of each one's log. Read only while one is going; the script closes the
  // space when it's done, which ends its entry here.
  // A worktree space closed any way but Remove worktree (the menu's Close, its last tab,
  // cmd-w): the repo's teardown runs, and the worktree goes when that loses nothing
  // uncommitted (agent/worktree closed). Only Herdr's own, under ~/.herdr/worktrees, here.
  watchClosed(cx) {
    // A disconnected machine can look empty: retain its worktrees until its layout returns.
    const ready = new Set(machines().filter((m) => m.layout === "ready").map((m) => m.name ?? null));
    const sp = spaces(), ps = panes(), ids = new Set(sp.map((s) => s.id));
    const now = Object.fromEntries(Object.entries(this.worktrees).filter(([, w]) => !ready.has(w.on ?? null)));
    for (const s of sp) {
      if (!ready.has(s.machine ?? null)) continue;
      const g = this.git[where(s, ps)];
      const managed = g?.top && (s.machine ? /\/\.herdr\/worktrees\//.test(g.top) : g.top.startsWith(`${home()}/.herdr/worktrees/`));
      if (g?.linked && managed) now[s.id] = { top: g.top, on: s.machine ?? null };
      // Not looked at yet (just moved): keep what it was.
      else if (g === undefined && this.worktrees[s.id]) now[s.id] = this.worktrees[s.id];
    }
    const open = new Set(Object.values(now).map((w) => JSON.stringify([w.on ?? null, w.top])));
    for (const [id, w] of Object.entries(this.worktrees)) {
      if (!ready.has(w.on ?? null) || ids.has(id) || open.has(JSON.stringify([w.on ?? null, w.top]))) continue;
      if (!(id in (shared("worktree.teardown") ?? {}))) this.cleanUp(id, w, cx);
      // Closed by the Close dialog after its teardown: say so if the worktree stayed.
      else cx.spawn(async () => {
        const log = await readTextFile(`${appHome()}/agent/logs/${id}.log`).catch(() => null);
        if (/^Kept: /m.test(log ?? "")) notify({ title: `Kept worktree ${base(w.top)}`, body: "Teardown ran. It has uncommitted changes.", level: "warning" });
      });
    }
    this.worktrees = now;
  }

  // A closed space takes its agents' artifacts with it. Only those its own agents published
  // (every version): the Artifacts panel lists by folder, which other spaces may share. Each
  // space's agents are gathered while it runs: its panes' terminals, the chat agents parked
  // behind it (parked.js), and their sub-agents.
  watchArtifacts(cx) {
    if (machines().find((m) => m.name === null)?.layout !== "ready") return;
    const sp = spaces().filter((s) => !s.machine), ids = new Set(sp.map((s) => s.id));
    const ps = panes(), ts = terminals(), chats = chatAgents();
    this.spaceAgents ??= {};
    for (const s of sp) {
      const tabs = new Set(s.tabs.map((t) => t.id));
      const mine = new Set(this.spaceAgents[s.id]?.who ?? []);
      for (const p of ps) if (tabs.has(p.tab) && p.terminal) mine.add(p.terminal);
      for (const c of chats) if (c.space === s.id) mine.add(c.address);
      for (const k of ts) if (k.parent && mine.has(k.parent)) mine.add(k.address);
      this.spaceAgents[s.id] = { name: s.name, who: [...mine] };
    }
    for (const [id, x] of Object.entries(this.spaceAgents)) {
      if (ids.has(id)) continue;
      delete this.spaceAgents[id];
      if (x.who.length) this.dropArtifacts(id, x.name, new Set(x.who), cx);
    }
  }

  dropArtifacts(id, name, who, cx) {
    cx.spawn(async () => {
      // Gone for good, not a blip: still gone a moment later.
      await exec("sleep", ["3"]);
      if (spaces().some((s) => s.id === id)) return;
      const cli = `${appHome()}/mods/artifacts/bin/herdr-artifact`;
      let arts = [];
      try { arts = JSON.parse((await exec(cli, ["list", "--all", "--json"])).stdout || "{}").artifacts ?? []; } catch {}
      const gone = arts.filter((a) => who.has(a.publisher) && (a.versions ?? []).every((v) => !v.publisher || who.has(v.publisher)));
      let n = 0;
      for (const a of gone) if ((await exec(cli, ["rm", a.id]).catch(() => ({ code: 1 }))).code === 0) n++;
      if (n) notify({ title: `Removed ${n} artifact${n === 1 ? "" : "s"}`, body: `${name ? `${name} closed` : "Its space closed"}, and its agents made ${n === 1 ? "it" : "them"}.`, level: "info" });
    });
  }

  cleanUp(id, w, cx) {
    const name = base(w.top);
    cx.spawn(async (cx) => {
      // Gone for good, not a blip: still gone a moment later, and no Remove worktree under way.
      await exec("sleep", ["3"]);
      if (spaces().some((s) => s.id === id) || id in (shared("worktree.teardown") ?? {})) return;
      notify({ title: `Tearing down worktree ${name}`, body: "Its space closed. Removing it after, if it's clean.", level: "info" });
      if (w.on) {
        setShared("worktree.teardown", { ...(shared("worktree.teardown") ?? {}), [id]: Date.now() });
        const r = await hc(["run", "--bg", "--cwd", home(), "--", `${appHome()}/agent/worktree`, "remote", w.on, "cleanup", w.top, id]);
        if (r.code !== 0) notify({ title: `Couldn't start teardown of ${name}`, body: r.stderr, level: "error" });
        return;
      }
      // ponytail: runs from here, so quitting Herdr mid-teardown stops it; hc run --bg if teardowns get long.
      const r = await exec("/bin/zsh", ["-lic", 'exec "$0" closed "$1"', `${appHome()}/agent/worktree`, w.top]).catch(() => ({ code: 1 }));
      if (r.code === 0) notify({ title: `Removed worktree ${name}`, body: "Teardown ran. Its branch is kept.", level: "info" });
      else if (r.code === 3) notify({ title: `Kept worktree ${name}`, body: "Teardown ran. It has uncommitted changes.", level: "warning" });
      else notify({ title: `Couldn't clean up worktree ${name}`, body: `See ~/.config/herdr-app/agent/logs/closed-${name}.log`, level: "error" });
      cx.notify();
    });
  }

  watchTeardown(cx) {
    const going = shared("worktree.teardown") ?? {}, ids = new Set(spaces().map((s) => s.id));
    // A gone space's entry stays two minutes: watchClosed reads it to leave Remove worktree's close alone.
    const live = Object.fromEntries(Object.entries(going).filter(([id, at]) => (ids.has(id) || Date.now() - at < 120000) && Date.now() - at < 30 * 60000));
    if (Object.keys(live).length !== Object.keys(going).length) setShared("worktree.teardown", live);
    if (!Object.keys(live).length && !Object.keys(this.teardown).length) return;
    cx.spawn(async (cx) => {
      const next = {};
      for (const id of Object.keys(live)) {
        const log = await readTextFile(`${appHome()}/agent/logs/${id}.log`).catch(() => null);
        const exit = await readTextFile(`${appHome()}/agent/logs/${id}.log.exit`).catch(() => null);
        if (exit !== null && !["0", "3"].includes(exit.trim())) {
          this.teardownErrors ??= {};
          if (this.teardownErrors[id] !== live[id]) {
            this.teardownErrors[id] = live[id];
            notify({ title: "Worktree teardown failed", body: (log ?? "").trim().split("\n").pop() || `See agent/logs/${id}.log`, level: "error" });
          }
          // A failed hook leaves its space open and available for a retry.
          const current = shared("worktree.teardown") ?? {};
          if (ids.has(id) && current[id] === live[id]) setShared("worktree.teardown", Object.fromEntries(Object.entries(current).filter(([key]) => key !== id)));
          continue;
        }
        next[id] = { line: (log ?? "").split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean).pop() ?? "" };
      }
      this.teardown = next;
      cx.notify();
    });
  }

  compact({ w, i }, t) {
    return h_flex()
      .id(`space-${w.id}`)
      .h(26)
      .flex_none()
      .justify_center()
      .gap(4)
      .when(w.active, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      .on_click(() => run("space.select", { id: w.id }))
      .child(div().text_color(w.active ? t.foreground : t.muted).child(String(i + 1)))
      .child(div().text_color(tone(t, w.status)).child(glyph(w.status)));
  }

  close() {
    this.scroll?.release();
  }

  // One copy of Herdr's lists for the whole draw (live.js).
  render() {
    return inRender(() => this.draw());
  }

  draw() {
    const t = theme();
    if (this.folderMenu) return this.folderMenuView(t);
    if (this.launching) return this.newSpaceView(t);
    if (this.editing) return this.editView(t);
    const collapsed = narrow();
    const palette = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
    const sp = spaces();
    const ids = new Set(sp.map(p => p.id));
    const kept = Object.fromEntries(Object.entries(shared("space.colors") ?? {}).filter(([id]) => ids.has(id)));
    let changed = Object.keys(kept).length !== Object.keys(shared("space.colors") ?? {}).length;
    for (const p of sp) {
      if (kept[p.id] || p.name === "~") continue;
      const uses = c => Object.values(kept).filter(v => v === c).length;
      kept[p.id] = palette.reduce((best, c) => uses(c) < uses(best) ? c : best);
      changed = true;
    }
    if (changed) setShared("space.colors", kept);
    // While a space in a folder is dragged, a place to drop it out of the folder.
    const dragged = this.pressed !== null ? spaces()[this.pressed] : null;
    const leaving = Boolean(dragged && folderOf(dragged, folders(dragged.machine ?? null), panes(), this.git[where(dragged, panes())]));
    const button = (id, icon, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6)
      .hover(s => s.bg(t.hover).text_color(t.foreground)).on_click(action).child(svg(`mods/workspace-chrome/${icon}.svg`).size(14));
    this.now = { terminals: terminals(), panes: panes(), agents: [...agents(), ...chatAgents()] };
    const seen = [], rows = this.grouped(t, collapsed, seen);
    this.seen = seen;
    return v_flex().size_full().min_h(0).bg(t.chrome).text_size(13)
      .child(h_flex().h(31).pl(16).pr(10).items_center().justify_between().text_size(11.5).text_color(t.dim)
        .when(!collapsed, el => el.child("Spaces"))
        .child(h_flex().gap(2)
          .when(!collapsed, el => el.child(button("folder-new", "folder-plus", () => this.newFolder(null))))
          .child(button("space-new", "plus", () => run("space.new")))))
      .child(v_flex().id("spaces-list").flex_1().min_h(0).px(8).pb(14).overflow_y_scrollbar().mode("always").track_scroll(this.scroll)
        // Released anywhere but on a space or a folder: out of its folder.
        .on_mouse_up("left", (_e, cx) => {
          if (this.pressed !== null) this.drop(this.pressed, null);
          this.pressed = null; this.over = null; this.overFolder = null; this.moving = null; this.overMove = null;
          cx.notify();
        })
        .children(rows)
        .when(leaving && !collapsed, el => el.child(div().id("folder-out").mt(6).h(34).flex_none().flex().items_center().justify_center()
          .rounded(8).border_1().border_dashed().border_color(this.overFolder === "out" ? t.accent : t.border)
          .text_size(12).text_color(this.overFolder === "out" ? t.foreground : t.dim)
          .on_mouse_move((_e, cx) => { if (this.overFolder !== "out") { this.overFolder = "out"; this.over = null; cx.notify(); } })
          .child("Drop here to take it out of its folder"))));
  }
}
