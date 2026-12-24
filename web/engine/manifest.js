// FileSync's date manifest (`.filesync-manifest.json`), the same format the Python tool reads and
// writes: { version, source, files: { "relative/path": { size, mtime, atime, birth, times_known } } }.
// Times are whole seconds since 1970.

import { APP_NAME, APP_VERSION } from "./config";

/** Parse manifest text; null when it is missing or unreadable (the same leniency as the CLI). */
export function parseManifest(text) {
  if (!text) return null;
  try {
    const raw = JSON.parse(text);
    if (
      !raw ||
      typeof raw !== "object" ||
      typeof raw.files !== "object" ||
      raw.files === null
    )
      return null;
    const files = {};
    for (const [key, value] of Object.entries(raw.files)) {
      const size = Number(value?.size);
      const mtime = Number(value?.mtime);
      const atime = Number(value?.atime);
      if (
        !Number.isFinite(size) ||
        !Number.isFinite(mtime) ||
        !Number.isFinite(atime)
      )
        return null;
      files[key.replace(/\\/g, "/")] = {
        size: Math.trunc(size),
        mtime: Math.trunc(mtime),
        atime: Math.trunc(atime),
        birth: Math.trunc(Number(value.birth ?? 0)) || 0,
        times_known:
          value.times_known === undefined ? true : Boolean(value.times_known),
      };
    }
    return {
      version: Math.trunc(Number(raw.version ?? 1)) || 1,
      source: raw.source ?? {},
      files,
    };
  } catch {
    return null;
  }
}

/** A manifest record for a file we only know the last-modified time of (milliseconds). */
export function recordFromMs(size, mtimeMs) {
  const mtime = Math.floor(mtimeMs / 1000);
  return { size, mtime, atime: mtime, birth: 0, times_known: true };
}

/**
 * Merge what this transfer learned into the manifest already at the destination.
 * - files saved by this transfer replace the old entry (the new copy's dates are the ones to restore)
 * - files that were skipped keep their existing entry, or take the incoming one if there was none
 * - every other existing entry is kept
 *
 * @param {object|null} existing
 * @param {Record<string, object>} incoming entries for every planned file, keyed by relative path
 * @param {Set<string>} written paths saved by this transfer
 * @param {Set<string>} skipped paths that were not re-sent (already there)
 */
export function mergeManifest(existing, incoming, written, skipped) {
  const files = { ...(existing?.files ?? {}) };
  for (const key of written) if (incoming[key]) files[key] = incoming[key];
  for (const key of skipped)
    if (!files[key] && incoming[key]) files[key] = incoming[key];
  return {
    version: 1,
    source: {
      ...(existing?.source ?? {}),
      tool: APP_NAME,
      version: APP_VERSION,
      merged: new Date().toISOString(),
    },
    files,
  };
}

export function manifestText(manifest) {
  return JSON.stringify(manifest, null, 2);
}
