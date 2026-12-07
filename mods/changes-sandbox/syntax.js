// Syntax colors for diff lines. Herdr's code highlighter lives inside its editor and
// gives no tokens out, so this is a small word-level one: comments, strings, numbers,
// keywords, types, calls and constants, one line at a time.
// ponytail: a line at a time, so a block comment or string that spans lines colors only
// its first line; carry the open state across rows if that shows up often.

const KEYWORDS = new Set(("as async await break case catch class const continue def default del do elif else enum " +
  "export extends final finally fn for from func function go if impl import in interface is let match mod module " +
  "mut new not of or and package pass private protected pub public raise return self static struct super switch " +
  "then this throw trait try type typeof use var void where while with yield local end fi done esac echo").split(" "));
const CONSTANTS = new Set("true false null undefined nil None True False NaN Infinity".split(" "));
// Line comment markers by file extension; C-style `//` (and /* */) otherwise.
const HASH = new Set("py sh bash zsh fish rb yml yaml toml conf ini cfg mk makefile dockerfile r pl nix tf gitignore env".split(" "));
const DASH = new Set("sql lua hs elm".split(" "));

const pattern = (comment) => new RegExp([
  `(${comment}.*|/\\*.*?(?:\\*/|$))`,
  "(\"(?:\\\\.|[^\"\\\\])*\"?|'(?:\\\\.|[^'\\\\])*'?|`(?:\\\\.|[^`\\\\])*`?)",
  "(\\b\\d[\\w.]*)",
  "([A-Za-z_$][\\w$]*)",
].join("|"), "g");
const PATTERNS = { "#": pattern("#"), "--": pattern("--"), "//": pattern("//") };

// The language's comment marker, from the file's extension or name.
export function commentOf(path) {
  const name = (path ?? "").split("/").pop().toLowerCase(), ext = name.includes(".") ? name.split(".").pop() : name;
  return HASH.has(ext) ? "#" : DASH.has(ext) ? "--" : "//";
}

// [text, kind] pieces of one line, kind null for plain text. Plain runs are merged.
export function tokens(line, comment = "//") {
  const out = [];
  const push = (text, kind) => {
    const last = out[out.length - 1];
    if (last && last[1] === kind) last[0] += text; else out.push([text, kind]);
  };
  let at = 0;
  for (const m of line.matchAll(PATTERNS[comment] ?? PATTERNS["//"])) {
    const [word] = m, end = m.index + word.length;
    if (m.index > at) push(line.slice(at, m.index), null);
    let kind = null;
    if (m[1] !== undefined) kind = "comment";
    else if (m[2] !== undefined) kind = "string";
    else if (m[3] !== undefined) kind = "number";
    else if (KEYWORDS.has(word)) kind = "keyword";
    else if (CONSTANTS.has(word) || (word.length > 1 && /^[A-Z][A-Z\d_]+$/.test(word))) kind = "constant";
    else if (/^[A-Z]/.test(word)) kind = "type";
    else if (line[end] === "(") kind = "function";
    push(word, kind);
    at = end;
  }
  if (at < line.length) push(line.slice(at), null);
  return out;
}
