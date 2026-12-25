// A safe place for received bytes: the browser's private storage (OPFS), one small file per piece.
//
//   1. Each piece is checked (SHA-256) and only then written, as a file of its own. A file appears whole or
//      not at all, so closing the browser, a crash or a power cut never leaves half a piece behind.
//   2. A progress record (which pieces are safe, by their hashes) is saved every few seconds.
//   3. When the sender opens a transfer with the same files again, the receiver reads that record and the
//      sender skips every piece that is already safe: it carries on from the last piece, not from zero.
//   4. A finished file is checked as a whole (the receiver does that), and only then handed to the browser as
//      one ordinary download, straight from the safe copy. A file that fails the check is never handed over.
//      Once the browser has taken it, the safe copy is deleted to give the space back.
//
// The cost is disk space: while a file is being received it exists twice (here, and then as the download),
// so the biggest file needs about double its size free. Folders and plain streaming need no such space.

import { PIECE_BYTES, RECORD_NAME } from "./config";
import { hexOf, pieceCount, pieceLength, sha256 } from "./hash";

export const STAGING_DIR = "filesync-staging";
const STATE_NAME = "state.json";
const RECORD_FILE = "record.json";
const SAVE_DELAY_MS = 3000;

/** Can this browser keep files in private storage, and write each one in one go? */
export function canStage(win = globalThis) {
  return Boolean(
    win.navigator?.storage?.getDirectory &&
    typeof win.FileSystemFileHandle === "function" &&
    typeof win.FileSystemFileHandle.prototype?.createWritable === "function",
  );
}

/** Same files, same sizes, same dates: the same transfer, whichever link or sender it comes through. */
export async function planKeyOf(root, files) {
  const text = JSON.stringify([
    root,
    files.map((f) => [f.path, f.size, f.mtime ?? 0]),
  ]);
  return hexOf(await sha256(new TextEncoder().encode(text))).slice(0, 32);
}

const fileKeys = new Map();
async function fileKey(path) {
  let key = fileKeys.get(path);
  if (!key) {
    key = hexOf(await sha256(new TextEncoder().encode(path))).slice(0, 24);
    fileKeys.set(path, key);
    if (fileKeys.size > 50_000) fileKeys.clear();
  }
  return key;
}

async function stagingRoot(storage) {
  const root = storage ?? (await navigator.storage.getDirectory());
  return root.getDirectoryHandle(STAGING_DIR, { create: true });
}

async function writeWhole(dir, name, data) {
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(data);
    await writable.close();
  } catch (error) {
    await writable.abort?.().catch(() => undefined);
    throw error;
  }
}

async function readText(dir, name) {
  try {
    return await (await (await dir.getFileHandle(name)).getFile()).text();
  } catch {
    return null;
  }
}

async function removeQuietly(dir, name) {
  try {
    await dir.removeEntry(name, { recursive: true });
  } catch {
    /* already gone */
  }
}

/** The unfinished transfers kept on this device, newest first. */
export async function listStaged({ storage } = {}) {
  let base;
  try {
    base = await stagingRoot(storage);
  } catch {
    return [];
  }
  const out = [];
  for await (const [key, handle] of base.entries()) {
    if (handle.kind !== "directory") continue;
    try {
      const state = JSON.parse((await readText(handle, STATE_NAME)) ?? "null");
      if (!state) continue;
      const sizes = (m) => Object.values(m ?? {}).reduce((n, v) => n + v, 0);
      const pieces = Object.values(state.pieces ?? {}).reduce(
        (n, p) => n + Object.keys(p).length,
        0,
      );
      out.push({
        key,
        root: state.root,
        fileCount: state.fileCount,
        totalBytes: state.totalBytes,
        savedBytes:
          sizes(state.delivered) + sizes(state.staged) + pieces * PIECE_BYTES,
        updatedAt: state.updatedAt ?? 0,
      });
    } catch {
      /* not one of ours */
    }
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function discardStaged(key, { storage } = {}) {
  await removeQuietly(await stagingRoot(storage), key);
}

export class StagedDestination {
  /**
   * @param {object} options
   * @param {{open(path: string, size: number): Promise<object>, dispose?(): void}} options.out where a finished,
   *   verified file goes: a StreamDestination, which turns it into a browser download
   * @param {() => void} [options.onChange] called when the list of files waiting to be saved changes
   * @param {FileSystemDirectoryHandle} [options.storage] the private storage root (tests give their own)
   */
  constructor({ out, onChange = () => undefined, storage = null }) {
    this.kind = "staged";
    this.name = "your downloads";
    this.resumable = true;
    this.out = out;
    this.onChange = onChange;
    this.storage = storage;
    this.dir = null;
    this.state = null;
    this.saveTimer = null;
    this.queue = Promise.resolve();
    this.delivering = new Set();
    this.failed = new Map(); // path -> message, for files the browser would not take
    this.finishing = false;
    this.disposed = false;
  }

  // ---- the part the receiver talks to ----

  /** Called once the list of files is known. Finds what an earlier visit already stored. */
  async begin({ key, root, fileCount, totalBytes }) {
    const base = await stagingRoot(this.storage);
    this.key = key;
    this.dir = await base.getDirectoryHandle(key, { create: true });
    let saved = null;
    try {
      saved = JSON.parse((await readText(this.dir, STATE_NAME)) ?? "null");
    } catch {
      saved = null;
    }
    this.resuming = Boolean(saved);
    this.state = {
      version: 1,
      root,
      fileCount,
      totalBytes,
      startedAt: saved?.startedAt ?? Date.now(),
      updatedAt: Date.now(),
      delivered: saved?.delivered ?? {},
      staged: saved?.staged ?? {},
      pieces: saved?.pieces ?? {},
    };
    await this.persist();
    // Files that were verified last time but never reached the downloads: offer them again.
    for (const path of Object.keys(this.state.staged)) this.deliverLater(path);
  }

  async size(path) {
    const done = this.state?.delivered[path] ?? this.state?.staged[path];
    return done ?? null;
  }

  async readText(path) {
    if (path !== RECORD_NAME || !this.dir) return null;
    // Every file kept here passed the whole-file check before it was kept, whether or not the receiver's own
    // record was saved in time, so say so.
    let record = {};
    try {
      record = JSON.parse((await readText(this.dir, RECORD_FILE)) ?? "{}");
    } catch {
      record = {};
    }
    record.files ??= {};
    for (const [file, size] of [
      ...Object.entries(this.state.delivered),
      ...Object.entries(this.state.staged),
    ])
      record.files[file] ??= { size, treeHash: "" };
    return JSON.stringify(record);
  }

  async writeText(path, text) {
    if (path === RECORD_NAME) {
      await writeWhole(this.dir, RECORD_FILE, text);
      await this.persist();
    }
    // The date manifest is for folders (see stream-download.js), so it is not given as a download.
  }

  async remove(path) {
    if (path === RECORD_NAME) {
      // The transfer is over. Keep the safe copies until the last file has reached the downloads.
      this.finishing = true;
      await this.queue.catch(() => undefined);
      await this.cleanUpIfDone();
    }
  }

  /** Which pieces of this file survived from an earlier visit, with their hashes. */
  async partialPieces(path, size) {
    if (
      !this.dir ||
      !this.resuming ||
      this.state.delivered[path] ||
      this.state.staged[path]
    )
      return [];
    const fileDir = await this.fileDir(path, false);
    if (!fileDir) return [];
    const known = this.state.pieces[path] ?? {};
    const out = [];
    const n = pieceCount(size);
    for await (const [name, handle] of fileDir.entries()) {
      const piece = Number(name);
      if (handle.kind !== "file" || !Number.isInteger(piece) || piece >= n)
        continue;
      const file = await handle.getFile();
      if (file.size !== pieceLength(size, piece)) {
        await removeQuietly(fileDir, name);
        continue;
      }
      let hash = known[piece] ? hexToBytes(known[piece]) : null;
      if (!hash) {
        hash = await sha256(new Uint8Array(await file.arrayBuffer()));
        (this.state.pieces[path] ??= {})[piece] = hexOf(hash);
      }
      out.push({ piece, hash });
    }
    this.schedule();
    return out;
  }

  async open(path, size) {
    const fileDir = await this.fileDir(path, true);
    return {
      write: async (position, bytes, hash) => {
        if (position % PIECE_BYTES !== 0)
          throw new Error("Pieces are written whole, one at a time");
        const piece = position / PIECE_BYTES;
        await writeWhole(fileDir, String(piece), bytes);
        if (hash) (this.state.pieces[path] ??= {})[piece] = hexOf(hash);
        this.schedule();
      },
      close: async () => {
        // Verified as a whole by the receiver before this is called: now it can be handed over.
        this.state.staged[path] = size;
        delete this.state.pieces[path];
        await this.persist();
        this.deliverLater(path);
        this.onChange();
      },
      abort: async () => {
        delete this.state.pieces[path];
        await removeQuietly(this.dir, await fileKey(path));
        this.schedule();
      },
    };
  }

  async readPiece(path, start, end) {
    if (this.state.delivered[path])
      throw new Error("That file has already been saved to your downloads");
    const fileDir = await this.fileDir(path, false);
    if (!fileDir) throw new Error("That file is not stored here");
    const first = Math.floor(start / PIECE_BYTES);
    const parts = [];
    for (let piece = first; piece * PIECE_BYTES < end; piece++) {
      const file = await (await fileDir.getFileHandle(String(piece))).getFile();
      const from = Math.max(start - piece * PIECE_BYTES, 0);
      const to = Math.min(end - piece * PIECE_BYTES, file.size);
      parts.push(new Uint8Array(await file.slice(from, to).arrayBuffer()));
    }
    if (parts.length === 1) return parts[0];
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }

  // ---- what the page shows ----

  /** Verified files waiting for the browser to take them (or that it refused), as list entries with a Save action. */
  get saved() {
    if (!this.state) return [];
    return Object.entries(this.state.staged).map(([path, size]) => ({
      key: path,
      name: path.replace(/\//g, " - "),
      size,
      busy: this.delivering.has(path),
      problem: this.failed.get(path) ?? "",
      save: () => this.deliverLater(path, true),
    }));
  }

  get summary() {
    const s = this.state;
    if (!s) return null;
    return {
      key: this.key,
      delivered: Object.keys(s.delivered).length,
      waiting: Object.keys(s.staged).length,
    };
  }

  /** Stops what is in flight. What is stored stays, so the transfer can be continued. */
  dispose() {
    this.disposed = true;
    clearTimeout(this.saveTimer);
    void this.persist().catch(() => undefined);
    this.out?.dispose?.();
  }

  // ---- inside ----

  async fileDir(path, create) {
    const name = await fileKey(path);
    try {
      return await this.dir.getDirectoryHandle(name, { create });
    } catch {
      return null;
    }
  }

  schedule() {
    if (this.saveTimer || this.disposed) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.persist().catch(() => undefined);
    }, SAVE_DELAY_MS);
  }

  async persist() {
    if (!this.dir || !this.state) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.state.updatedAt = Date.now();
    await writeWhole(this.dir, STATE_NAME, JSON.stringify(this.state));
  }

  /** Give a verified file to the browser, one file at a time. */
  deliverLater(path, explicit = false) {
    if (this.disposed || this.delivering.has(path)) return Promise.resolve();
    if (!explicit && this.failed.has(path)) return Promise.resolve();
    this.delivering.add(path);
    this.failed.delete(path);
    this.onChange();
    this.queue = this.queue
      .then(() => this.deliver(path))
      .catch(() => undefined);
    return this.queue;
  }

  async deliver(path) {
    const size = this.state.staged[path];
    if (size === undefined || this.disposed) {
      this.delivering.delete(path);
      return;
    }
    let writer = null;
    try {
      writer = await this.out.open(path, size);
      const fileDir = await this.fileDir(path, false);
      for (let piece = 0; piece < pieceCount(size); piece++) {
        const file = await (
          await fileDir.getFileHandle(String(piece))
        ).getFile();
        await writer.write(
          piece * PIECE_BYTES,
          new Uint8Array(await file.arrayBuffer()),
        );
      }
      await writer.close();
      delete this.state.staged[path];
      this.state.delivered[path] = size;
      await removeQuietly(this.dir, await fileKey(path));
      await this.persist();
    } catch (error) {
      await writer?.abort?.().catch(() => undefined);
      this.failed.set(path, error?.message || "The browser did not take it");
    } finally {
      this.delivering.delete(path);
      this.onChange();
    }
    await this.cleanUpIfDone();
  }

  /** The transfer is finished and nothing is waiting: the safe copies are no longer needed. */
  async cleanUpIfDone() {
    if (!this.finishing || !this.state || this.disposed) return;
    if (Object.keys(this.state.staged).length || this.delivering.size) return;
    await removeQuietly(await stagingRoot(this.storage), this.key);
    this.dir = null;
    this.state = null;
    this.onChange();
  }
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++)
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
