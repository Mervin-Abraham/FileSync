// Path safety on the receiver. Every path the sender lists is untrusted: it is checked and, where
// possible, rewritten before anything is written. Each rewrite or rejection is reported.
import {
  MANIFEST_NAME,
  MAX_NAME_BYTES,
  MAX_PATH_CHARS,
  MAX_PATH_DEPTH,
  RECORD_NAME,
} from "./config";
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const FORBIDDEN_WINDOWS = /[<>:"|?*]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const RESERVED_FILES = new Set([MANIFEST_NAME, RECORD_NAME]);
export function sanitizePath(raw, rules) {
  if (typeof raw !== "string" || raw === "")
    return { ok: false, reason: "empty path" };
  if (CONTROL.test(raw))
    return { ok: false, reason: "name has control characters" };
  if (raw.startsWith("/") || raw.startsWith("\\") || /^[A-Za-z]:/.test(raw)) {
    return { ok: false, reason: "absolute path" };
  }
  const parts = raw.split("/");
  if (parts.length > MAX_PATH_DEPTH)
    return { ok: false, reason: "path is nested too deeply" };
  const notes = [];
  const clean = [];
  for (const part of parts) {
    if (part === "" || part === "." || part === "..")
      return { ok: false, reason: "path has an empty, . or .. part" };
    let name = part;
    if (name.includes("\\")) {
      name = name.replace(/\\/g, "_");
      notes.push("backslash replaced");
    }
    if (rules.windows) {
      if (FORBIDDEN_WINDOWS.test(name)) {
        name = name.replace(FORBIDDEN_WINDOWS, "_");
        notes.push("characters Windows does not allow were replaced");
      }
      FORBIDDEN_WINDOWS.lastIndex = 0;
      const trimmed = name.replace(/[. ]+$/, "");
      if (trimmed !== name) {
        name = trimmed === "" ? "_" : trimmed;
        notes.push("trailing dots or spaces removed");
      }
      if (RESERVED.test(name)) {
        name = `_${name}`;
        notes.push("name is reserved on Windows");
      }
    }
    if (new TextEncoder().encode(name).length > MAX_NAME_BYTES)
      return { ok: false, reason: "name is too long" };
    clean.push(name);
  }
  if (clean.length === 1 && RESERVED_FILES.has(clean[0]))
    return { ok: false, reason: "name is used by FileSync itself" };
  const path = clean.join("/");
  if (path.length > MAX_PATH_CHARS)
    return { ok: false, reason: "path is too long" };
  return { ok: true, path, notes: [...new Set(notes)] };
}
/**
 * Final destination path for every listed file (null when rejected), made unique on the receiver's
 * file system. A file may not sit where another file already acts as a folder, and the reverse.
 */
export function planDestinationPaths(paths, rules) {
  const final = [];
  const issues = [];
  const files = new Set();
  const folders = new Set();
  const key = (p) => (rules.caseInsensitive ? p.toLowerCase() : p);
  const ancestors = (p) => {
    const parts = p.split("/");
    return parts
      .slice(0, -1)
      .map((_, i) => key(parts.slice(0, i + 1).join("/")));
  };
  paths.forEach((original, index) => {
    const result = sanitizePath(original, rules);
    if (!result.ok) {
      final.push(null);
      issues.push({ index, original, final: null, reason: result.reason });
      return;
    }
    let path = result.path;
    const notes = [...result.notes];
    if (ancestors(path).some((a) => files.has(a))) {
      final.push(null);
      issues.push({
        index,
        original,
        final: null,
        reason: "a file has the same name as one of its folders",
      });
      return;
    }
    if (files.has(key(path)) || folders.has(key(path))) {
      let n = 2;
      while (
        files.has(key(withSuffix(path, n))) ||
        folders.has(key(withSuffix(path, n)))
      )
        n++;
      path = withSuffix(path, n);
      notes.push("name already used, renamed");
    }
    files.add(key(path));
    ancestors(path).forEach((a) => folders.add(a));
    final.push(path);
    if (path !== original)
      issues.push({
        index,
        original,
        final: path,
        reason: notes.join("; ") || "changed",
      });
  });
  return { final, issues };
}
const collator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});
/** Folder by folder, with numbers in names compared as numbers, so E2 comes before E10. */
export function comparePaths(a, b) {
  const pa = a.split("/");
  const pb = b.split("/");
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    if (pa[i] === pb[i]) continue;
    const c = collator.compare(pa[i], pb[i]);
    return c !== 0 ? c : pa[i] < pb[i] ? -1 : 1;
  }
  return pa.length - pb.length;
}

/** `dir/name.ext` becomes `dir/name (suffix).ext`. */
export function withSuffix(path, suffix) {
  const slash = path.lastIndexOf("/");
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  return `${path.slice(0, slash + 1)}${stem} (${suffix})${ext}`;
}
