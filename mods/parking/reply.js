// Where a reply to a parked item goes, how it reads, and resuming an agent that has ended.
import { exec, hc, terminals, panes, spaces, shared, setShared, run, appHome, readTextFile } from "herdr";
import { availableAgents } from "./launch.js";

const CLI = 'exec "${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods/parking/bin/herdr-park" "$@"';
const RESUMED = "parking.session";

// herdr-park on the item's machine; the tab bar then reads the items again.
export async function park(x, ...args) {
  const r = await exec("sh", ["-c", CLI, "herdr-park", ...args, "--json"], { on: x.machine });
  let out = null;
  try { out = JSON.parse(r.stdout.trim().split("\n").pop()); } catch {}
  if (r.code !== 0 || !out || out.error) throw new Error(out?.error || r.stderr.trim() || "herdr-park failed.");
  setShared("parking.changed", (shared("parking.changed") ?? 0) + 1);
}

// The nearest agent still there: the one that parked it, else the one that started that, and
// so on; or the session resumed from here. The chat pane finds one that was restarted.
export function target(x, list = terminals()) {
  const live = list.filter((k) => k.state === "live" && k.report?.app && (k.address.includes("/") ? k.address.split("/")[0] : null) === x.machine);
  for (const c of x.chain) {
    const k = live.find((k) => k.address.split("/").pop() === c.terminal || (c.chat && k.labels?.["herdr.chat"] === c.chat));
    if (k) return k;
  }
  return (x.session && live.find((k) => k.labels?.[RESUMED] === x.session)) || null;
}

// The pane an agent shows in: its own, or the chat it's behind (null for a helper without one).
export const paneOf = (k, ps = panes()) => (k && ps.find((p) => p.terminal === k.address || (p.mod === "chat" && p.pane === k.labels?.["herdr.chat"]))) ?? null;

// The space an item belongs to: where one of its agents shows, else the one so named.
export function spaceOf(x, list = terminals(), ps = panes(), all = spaces()) {
  for (const c of x.chain) {
    const pane = paneOf(list.find((k) => k.address === (x.machine ? `${x.machine}/${c.terminal}` : c.terminal)), ps);
    const s = pane && all.find((s) => s.tabs.some((t) => t.id === pane.tab));
    if (s) return s;
  }
  return all.find((s) => s.machine === x.machine && s.name === x.space) ?? null;
}

// A space's name as the sidebar shows it (mods/space-folders shownName()): one nobody named goes
// by what its agent says the session is about.
export function spaceName(s, list = terminals(), ps = panes()) {
  if (s.named) return s.name;
  const tabs = new Set(s.tabs.map((t) => t.id));
  const k = list.find((k) => k.state === "live" && k.report?.app && tabs.has(paneOf(k, ps)?.tab));
  const title = (k?.title ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();
  return !title || [k.program?.name, "Claude Code", "Codex"].some((n) => n?.toLowerCase() === title.toLowerCase()) ? s.name : title;
}

// The reply as the agent gets it. The chat shows its first line as a reply to those words and
// hides the herdr-parked block, which carries the whole item: the reader may be another agent
// than the one that parked it, or have compacted since.
export function message(x, text) {
  const plain = (s) => String(s ?? "").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").replace(/<(\/?)herdr-/gi, "<$1 herdr-");
  const first = plain(x.text).replace(/[`*_#>]/g, "").replace(/\s+/g, " ").trim().replace(/"/g, "”");
  return `<hc reply-to="${first.length > 60 ? `${first.slice(0, 59).trimEnd()}…` : first}" parked="${x.id}"/>\n${plain(text)}\n`
    + `<herdr-parked id="${x.id}" kind="${x.kind}">\n${plain(x.text)}${x.detail ? `\n\n${plain(x.detail)}` : ""}\n</herdr-parked>`;
}

// Sends the saved reply to agent `k`, then closes the item. Asked of the core first: text sent
// to a terminal whose agent has just exited would run in its shell.
export async function deliver(x, k, text) {
  const address = k.address.split("/").pop();
  // On the agent's machine: hc forwarding across machines would sign it as another agent's.
  const on = (args) => (x.machine ? exec("hc", args, { on: x.machine, timeout: 90000 }) : hc(args));
  const now = JSON.parse((await on(["get", address, "--json"])).stdout || "null");
  if (now?.state !== "live" || !now.status?.app) throw new Error("The agent has ended.");
  if (now.status.state === "blocked") throw new Error("The agent is waiting on a prompt of its own. Answer that, then send this.");
  const r = await on(["send", address, message(x, text)]);
  if (r.code !== 0) throw new Error("The agent didn't take the message. Look at its chat, then send again.");
  await park(x, "sent", x.id);
}

export const canResume = (x) => Boolean(x.session && ["claude-code", "codex"].includes(x.app));

// Opens the item's session again, sandboxed and as a chat, with the reply as its next message.
export async function resume(x, text) {
  // Resumed some other way (the + menu): the same session must not run twice.
  // ponytail: Claude Code here only, from its status line feed; Codex and other machines have none.
  if (!x.machine && x.app === "claude-code") {
    for (const k of terminals()) {
      if (k.state !== "live" || k.report?.app !== x.app || k.address.includes("/")) continue;
      const feed = await readTextFile(`${appHome()}/usage/claude/${k.address}.json`).catch(() => null);
      let session = null;
      try { session = JSON.parse(feed)?.session; } catch {}
      if (session === x.session) return deliver(x, k, text);
    }
  }
  const key = x.app === "codex" ? "codex" : "claude";
  const a = (await availableAgents(x.machine)).find((a) => a.key === key);
  if (!a?.installed) throw new Error(`${key === "codex" ? "Codex" : "Claude Code"} isn't installed there.`);
  const argv = ["sh", "-c", `hc label "$HC_TERMINAL_ID" chat.start=1 ${RESUMED}=${x.session} >/dev/null 2>&1; exec "$@"`, "sh",
    ...a.run, ...(key === "codex" ? ["resume", x.session] : ["--resume", x.session]), message(x, text)];
  const space = spaceOf(x);
  const at = { folder: x.cwd ?? undefined, argv };
  if (space) { run("tab.new", { space: space.id, name: a.name, ...at }); run("space.select", { id: space.id }); }
  else run("space.new", { machine: x.machine ?? "", ...(x.space ? { name: x.space } : {}), ...at });
  await park(x, "sent", x.id);
}
