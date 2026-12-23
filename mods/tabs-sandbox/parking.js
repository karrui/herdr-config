// The parking lot: the questions and todos agents leave for you with herdr-park, on every
// machine. Read here because the tab bar always shows: into shared "parking.items" =
// { "<machine, or "" here>": [item] }, for its count and the panel (mods/parking). The panel
// bumps shared "parking.changed" after a change of its own, to have it read again at once.
import { exec, machines, shared, setShared } from "herdr";

export const ITEMS = "parking.items", CHANGED = "parking.changed";
const READ = 'f="$HOME/.herdr/parked/parked.json"; [ ! -e "$f" ] || cat "$f"';

const str = (v, most) => (typeof v === "string" && v ? v.slice(0, most) : null);
const num = (v) => (Number.isFinite(v) ? v : null);

// An item with only the fields the panel uses, or null. Any agent can write the file, a
// sandboxed one too, so nothing in it is taken as given.
function item(x) {
  if (!/^p[0-9a-f]{6}$/.test(x?.id) || !str(x.text, 1)) return null;
  const chain = (Array.isArray(x.chain) ? x.chain : []).filter((c) => /^t[0-9a-z]+$/.test(c?.terminal)).slice(0, 8);
  return {
    id: x.id, kind: x.kind === "todo" ? "todo" : "question", text: str(x.text, 1000), detail: str(x.detail, 8000),
    at: num(x.at), done: num(x.done_at), reply: str(x.reply, 8000), sent: num(x.sent_at),
    chain: chain.map((c) => ({ terminal: c.terminal, chat: str(c.chat, 200) })),
    app: str(x.app, 40), name: str(x.name, 40), space: str(x.space, 200), repo: str(x.repo, 1000), cwd: str(x.cwd, 1000),
    session: /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(x.session) ? x.session : null,
  };
}

export const parse = (text) => (JSON.parse(text || "{}").items ?? []).map(item).filter(Boolean);

// A machine that's away, or whose file can't be read now, keeps what it last had.
export async function readParked() {
  const was = shared(ITEMS) ?? {};
  const now = Object.fromEntries(await Promise.all(machines().map(async (m) => {
    const key = m.name ?? "";
    try {
      if (m.name && m.layout !== "ready") throw 0;
      const r = await exec("sh", ["-c", READ], { on: m.name, timeout: 8000 });
      if (r.code !== 0) throw 0;
      return [key, parse(r.stdout)];
    } catch { return [key, was[key] ?? []]; }
  })));
  if (JSON.stringify(now) !== JSON.stringify(was)) setShared(ITEMS, now);
}

export const waiting = () => Object.values(shared(ITEMS) ?? {}).flat().filter((x) => !x.done).length;
