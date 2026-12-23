// A chat with an agent on another machine: the files its messages link to are copied here, and
// each link points at its copy, so a click opens the file in this computer's app for it, as a
// link to a file here does. (A link in a message opens through the system, not the chat: a row
// of the chat's list can't take a click handler of its own.)
import { exec as run, appHome } from "herdr";
import { FETCH } from "./attach.js";
import { codeTarget } from "./links.js";

// A copy older than this is fetched again while its link shows, so it follows the agent's edits.
const FRESH = 10000;
// A markdown link's target: [words](target "title"), or (<target>) for one with spaces.
const LINK = /(\]\(\s*)(<[^>\n]+>|[^)\s]+)((?:\s+"[^"\n]*")?\s*\))/g;

export class RemoteFiles {
  constructor(machine) {
    this.machine = machine;
    this.dir = `${appHome()}/data/chat-attach/remote`;
    this.copies = new Map(); // path there -> { local, at }
    this.want = new Set();
    this.home = undefined;
    this.busy = false;
  }

  // The text with its links to files there pointing at their copies here. Ones not copied yet
  // keep their target and are asked for (fetch()). Code spans and blocks stay as written.
  links(text, cwd) {
    return String(text).split(/(```[\s\S]*?```|`[^`\n]*`)/).map((part, i) => i % 2 ? part : part.replace(LINK, (m, open, url, close) => {
      if (this.home === undefined) { this.want.add(null); return m; }
      const target = codeTarget(url.replace(/^<|>$/g, ""), cwd, this.home);
      if (!target) return m;
      const copy = this.copies.get(target.path);
      if (!copy || Date.now() - copy.at > FRESH) this.want.add(target.path);
      return copy?.local ? `${open}<${copy.local}>${close}` : m;
    })).join("");
  }

  // Copies what links() asked for (from the chat's timer): true when a link's target changed.
  async fetch() {
    if (this.busy || !this.want.size) return false;
    this.busy = true;
    const paths = [...this.want].filter(Boolean);
    this.want.clear();
    try {
      if (this.home === undefined) {
        const r = await run("sh", ["-c", 'printf %s "$HOME"'], { on: this.machine }).catch(() => null);
        this.home = r?.code === 0 && r.stdout.startsWith("/") ? r.stdout : null;
        return true;
      }
      if (!paths.length) return false;
      // ponytail: each shown link's file is copied whole every FRESH; cap by size if huge files
      // get linked.
      const r = await run("sh", ["-c", FETCH, "fetch", this.machine, this.dir, ...paths]).catch(() => null);
      const got = new Map((r?.stdout ?? "").split("\n").map((l) => l.split("\t")).filter(([p, l]) => p && l));
      let changed = false;
      for (const p of paths) {
        const local = got.get(p) ?? null;
        if ((this.copies.get(p)?.local ?? null) !== local) changed = true;
        this.copies.set(p, { local, at: Date.now() });
      }
      return changed;
    } finally { this.busy = false; }
  }
}
