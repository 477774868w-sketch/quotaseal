// Tells whether a file is committed, ignored or about to be committed.
// Reads .git/index and the .gitignore files directly: no git binary, no child process.
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

const read = (file) => { try { return readFileSync(file); } catch { return null; } };
const isFolder = (file) => { try { return statSync(file).isDirectory(); } catch { return false; } };

/** Returns a function (absolute path) => "tracked" | "ignored" | "untracked", or null outside a git repository. */
export function openRepository(start) {
  let root = path.resolve(start);
  while (read(path.join(root, ".git", "HEAD")) === null && !/^gitdir: /.test(read(path.join(root, ".git")) ?? "")) {
    const parent = path.dirname(root);
    if (parent === root) return null;
    root = parent;
  }
  // In a worktree or a submodule, .git is a file that points to the real folder.
  const pointer = isFolder(path.join(root, ".git")) ? null : /^gitdir: (.+)/.exec(read(path.join(root, ".git")).toString())[1].trim();
  const gitDir = path.resolve(root, pointer ?? ".git");
  const tracked = readIndex(gitDir);
  if (tracked === null) return null;
  const ignored = ignoreRules(root, gitDir);
  return (file) => {
    const relative = path.relative(root, file).split(path.sep).join("/");
    return tracked.has(relative) ? "tracked" : ignored(relative) ? "ignored" : "untracked";
  };
}

/** Paths listed in .git/index (format versions 2 to 4). Null when the file cannot be understood. */
function readIndex(gitDir) {
  const data = read(path.join(gitDir, "index"));
  const paths = new Set();
  if (data === null) return paths; // nothing committed yet
  if (data.length < 12 || data.toString("latin1", 0, 4) !== "DIRC") return null;
  const version = data.readUInt32BE(4);
  if (version < 2 || version > 4) return null;
  const idBytes = /^\s*objectformat\s*=\s*sha256/im.test(read(path.join(gitDir, "config")) ?? "") ? 32 : 20;
  let at = 12;
  let name = Buffer.alloc(0);
  try {
    for (let left = data.readUInt32BE(8); left > 0; left--) {
      const start = at;
      at += 40 + idBytes; // timestamps, mode, owner, size, then the object id
      const extended = version >= 3 && (data.readUInt16BE(at) & 0x4000) !== 0;
      at += extended ? 4 : 2;
      let kept = 0;
      if (version === 4) { // paths are stored as a difference with the previous one
        let byte = data.readUInt8(at++);
        let dropped = byte & 0x7f;
        while (byte & 0x80) { byte = data.readUInt8(at++); dropped = ((dropped + 1) << 7) | (byte & 0x7f); }
        kept = name.length - dropped;
      }
      const end = data.indexOf(0, at);
      if (end < 0 || kept < 0) return null;
      name = Buffer.concat([name.subarray(0, kept), data.subarray(at, end)]);
      paths.add(name.toString());
      at = version === 4 ? end + 1 : start + ((end - start + 8) & ~7);
    }
  } catch { return null; } // truncated file
  return paths;
}

/** Same rules as git: the last matching line wins, and nothing can be re-included below an ignored folder. */
function ignoreRules(root, gitDir) {
  const cache = new Map();
  const rulesIn = (folder) => {
    if (!cache.has(folder)) {
      const text = `${folder === "" ? read(path.join(gitDir, "info", "exclude")) ?? "" : ""}\n${read(path.join(root, folder, ".gitignore")) ?? ""}`;
      cache.set(folder, text.replace(/^\uFEFF/, "").split(/\r?\n/).map(parseRule).filter(Boolean));
    }
    return cache.get(folder);
  };
  return (file) => {
    const parts = file.split("/");
    for (let depth = 1; depth <= parts.length; depth++) {
      let ignored = false;
      for (let level = 0; level < depth; level++) {
        for (const rule of rulesIn(parts.slice(0, level).join("/"))) {
          if (rule.folderOnly && depth === parts.length) continue;
          const target = rule.anchored ? parts.slice(level, depth) : [parts[depth - 1]];
          if (matchPath(rule.pieces, target)) ignored = !rule.negated;
        }
      }
      if (ignored) return true;
    }
    return false;
  };
}

function parseRule(line) {
  let pattern = line.replace(/(?<!\\) +$/, "");
  if (pattern === "" || pattern.startsWith("#")) return null;
  const negated = pattern.startsWith("!");
  if (negated) pattern = pattern.slice(1);
  const folderOnly = pattern.endsWith("/");
  if (folderOnly) pattern = pattern.slice(0, -1);
  const anchored = pattern.includes("/");
  const pieces = pattern.replace(/^\//, "").split("/").map((piece) => (piece === "**" ? "**" : tokens(piece)));
  return { negated, folderOnly, anchored, pieces };
}

function matchPath(pieces, parts) {
  let reach = [true, ...parts.map(() => false)]; // reach[n]: the pieces seen so far can consume n parts
  pieces.forEach((piece, i) => {
    const next = reach.map(() => false);
    if (piece === "**") {
      const last = i === pieces.length - 1; // "a/**" matches what is inside "a", not "a" itself
      let open = false;
      reach.forEach((ok, n) => { if (!last) open ||= ok; next[n] = open; if (last) open ||= ok; });
    } else {
      for (let n = 1; n < reach.length; n++) next[n] = reach[n - 1] && matchPiece(piece, parts[n - 1]);
    }
    reach = next;
  });
  return reach[parts.length];
}

const STAR = Symbol("*");

/** Splits "*.py[co]" into testers, one per character, with STAR for a run of any length. */
function tokens(piece) {
  const out = [];
  for (let i = 0; i < piece.length; i++) {
    const char = piece[i];
    const close = char === "[" ? piece.indexOf("]", i + (/[!^]/.test(piece[i + 1] ?? "") ? 3 : 2)) : -1;
    if (char === "*") { if (out.at(-1) !== STAR) out.push(STAR); }
    else if (char === "?") out.push(() => true);
    else if (close > 0) { out.push(charClass(piece.slice(i + 1, close))); i = close; }
    else { const literal = char === "\\" && i + 1 < piece.length ? piece[++i] : char; out.push((c) => c === literal); }
  }
  return out;
}

function charClass(body) {
  const negated = /^[!^]/.test(body);
  const set = negated ? body.slice(1) : body;
  return (c) => {
    let hit = false;
    for (let i = 0; i < set.length; i++) {
      if (set[i + 1] === "-" && i + 2 < set.length) { hit ||= c >= set[i] && c <= set[i + 2]; i += 2; } else hit ||= c === set[i];
    }
    return hit !== negated;
  };
}

/** Linear-time wildcard match: a hostile .gitignore cannot freeze the scan. */
function matchPiece(piece, text) {
  let p = 0, t = 0, star = -1, mark = 0;
  while (t < text.length) {
    if (piece[p] === STAR) { star = p++; mark = t; }
    else if (p < piece.length && piece[p](text[t])) { p++; t++; }
    else if (star >= 0) { p = star + 1; t = ++mark; }
    else return false;
  }
  while (piece[p] === STAR) p++;
  return p === piece.length;
}
