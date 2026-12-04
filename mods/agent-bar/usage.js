// Context comes from Claude's or agy's status line, or Codex's rollout. Account limits use
// shared API caches, with session reports as fallback. All give
// { model, ctx, ctx_tokens, ctx_size, five, five_reset, week, week_reset, cost? }.
// herdr's exec takes an argv list and never goes through a shell.
import { exec as execFile, appHome, readTextFile } from "herdr";
import { agents, terminals } from "./live.js";
import * as fs from "fs/promises";
import { chatAgents } from "./parked.js";

export const DIR = `${appHome()}/usage`;
export const CLAUDE = `${DIR}/claude`;
export const AGY = `${DIR}/agy`;
const APPS = ["claude-code", "codex", "antigravity"];

// Agents parked behind a chat pane aren't in agents(): chatAgents() adds them back.
export function agentAt(address) {
  return [...agents(), ...chatAgents()].find(a => a.address === address && APPS.includes(a.app)) ?? null;
}

// Keep session context and cost; prefer the API cache over limits repeated by a status line.
async function claudeUsage(address) {
  const [files, r] = await Promise.all([fs.readdir(CLAUDE).catch(() => []),
    execFile("python3", [`${DIR}/account-limits`, "claude"]).catch(() => null)]);
  const all = (await Promise.all(files.filter(f => f.endsWith(".json"))
    .map(async f => { try { return { f, u: JSON.parse(await readTextFile(`${CLAUDE}/${f}`)) }; } catch { return null; } })))
    .filter(Boolean);
  const own = all.find(x => x.f === `${address}.json`)?.u;
  let api = null;
  try { api = JSON.parse(r?.stdout.trim() || "null"); } catch {}
  const latest = api ?? all.map(x => x.u).filter(u => u?.five != null || u?.week != null)
    .reduce((a, b) => !a || (b.at ?? 0) > (a.at ?? 0) ? b : a, null);
  if (!latest) return own ?? null;
  const { five, five_reset, week, week_reset, limits, source } = latest;
  return { ...own, five, five_reset, week, week_reset, limits, source, limits_at: latest.at };
}

// agy's limits are per model group ("Gemini Models", "Claude and GPT models"): the group of the
// model its status line last reported, else Gemini's.
async function agyUsage(address) {
  const [own, r] = await Promise.all([readTextFile(`${AGY}/${address}.json`).then(JSON.parse).catch(() => null),
    execFile("python3", [`${DIR}/account-limits`, "agy"]).catch(() => null)]);
  let api = null;
  try { api = JSON.parse(r?.stdout.trim() || "null"); } catch {}
  const groups = api?.groups ?? [];
  const model = own?.model ?? "";
  const g = groups.find(g => g.models?.some(m => model.startsWith(m))) ?? groups.find(g => g.id === "gemini") ?? groups[0];
  if (!g) return own;
  const { five, five_reset, week, week_reset } = g;
  return { ...own, five, five_reset, week, week_reset, group: g.name, source: api.source, limits_at: api.at };
}

export async function loadUsage(agent) {
  try {
    if (agent?.app === "claude-code") return await claudeUsage(agent.address);
    if (agent?.app === "antigravity") return await agyUsage(agent.address);
    if (agent?.app === "codex") {
      const pid = terminals().find(t => t.address === agent.address)?.pid;
      const u = JSON.parse((await execFile(`${DIR}/codex-usage`, [String(pid)])).stdout.trim() || "null");
      return u && { ...u, limits_at: u.at };
    }
  } catch { /* no reading yet */ }
  return null;
}

// Agent changes refresh context; the footer's timer also refreshes account limits.
export function usageKey(agent) {
  return agent ? `${agent.address}:${agent.app === "codex" ? `${agent.status}:${agent.seq}` : ""}` : null;
}

// A plan limit as last reported (at, in seconds): 0 once its window has reset since; stale when
// older than half an hour, as use elsewhere (the web, another machine) hasn't reached it.
const STALE = 1800;
export function limitShown(pct, reset, at) {
  const now = Date.now() / 1000;
  if (reset && reset <= now) return { pct: 0, passed: true };
  if (at && now - at > STALE) return { pct, stale: true, ago: ago(at) };
  return { pct };
}
export function ago(sec) {
  const m = Math.floor((Date.now() / 1000 - sec) / 60);
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.floor(m / 60)}h ago` : `${Math.floor(m / 1440)}d ago`;
}

export function tokens(n) {
  return n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n);
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function resetAt(sec) {
  const d = new Date(sec * 1000), h = d.getHours();
  const time = `${String(h % 12 || 12).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
  return d.toDateString() === new Date().toDateString() ? time : `${DAYS[d.getDay()]} ${time}`;
}

// Text color for a share used: plain, then warning, then urgent.
export const level = (t, pct) => pct >= 90 ? t.blocked : pct >= 75 ? t.ansi3 : t.foreground;
