// Browser file access: collecting what to send, and saving what arrives.
//
//   Sender:  fromDirectoryHandle (folder picker), fromFileList (input / webkitdirectory), fromDrop (drag and drop)
//   Receiver: FolderDestination (File System Access API, Chrome and Edge), DownloadDestination (everything else)

import { MANIFEST_NAME } from "./config";
import { parseManifest } from "./manifest";
import { comparePaths } from "./paths";

function sourceFromFile(path, file, extra = {}) {
  return {
    path,
    size: file.size,
    mtime: file.lastModified,
    read: async (start, end) =>
      new Uint8Array(await file.slice(start, end).arrayBuffer()),
    ...extra,
  };
}

/**
 * Turn a list of {path, file} into the sender's sorted file list, using the folder's FileSync
 * manifest for original dates when it has one. Files named like the manifest are not sent.
 */
export async function buildSourceList(items, { root }) {
  let manifest = null;
  const manifestItem = items.find((i) => i.path === MANIFEST_NAME);
  if (manifestItem) manifest = parseManifest(await manifestItem.file.text());
  const files = [];
  for (const { path, file } of items) {
    if (path === MANIFEST_NAME) continue;
    const record = manifest?.files[path];
    const extra =
      record && record.size === file.size
        ? {
            atime: record.atime,
            birth: record.birth,
            times_known: record.times_known,
          }
        : {};
    const source = sourceFromFile(path, file, extra);
    if (record && record.size === file.size) source.mtime = record.mtime * 1000;
    files.push(source);
  }
  files.sort((a, b) => comparePaths(a.path, b.path));
  return { files, root, hadManifest: Boolean(manifest) };
}

async function walk(directory, prefix, out) {
  for await (const [name, handle] of directory.entries()) {
    const path = prefix ? `${prefix}/${name}` : name;
    if (handle.kind === "file")
      out.push({ path, file: await handle.getFile() });
    else if (handle.kind === "directory") await walk(handle, path, out);
  }
}

/** Folder picker (Chrome and Edge). */
export async function pickFolder() {
  const handle = await window.showDirectoryPicker({ mode: "read" });
  const items = [];
  await walk(handle, "", items);
  return buildSourceList(items, { root: handle.name });
}

/** A file input: `webkitdirectory` gives relative paths, plain files give none. */
export async function fromFileList(fileList) {
  const list = Array.from(fileList);
  const withDirs = list.filter((f) => f.webkitRelativePath);
  if (withDirs.length) {
    const root = withDirs[0].webkitRelativePath.split("/")[0];
    const items = withDirs.map((file) => ({
      path: file.webkitRelativePath.split("/").slice(1).join("/"),
      file,
    }));
    return buildSourceList(items, { root });
  }
  return buildSourceList(
    list.map((file) => ({ path: file.name, file })),
    { root: "" },
  );
}

async function readEntries(reader) {
  const all = [];
  for (;;) {
    const batch = await new Promise((resolve, reject) =>
      reader.readEntries(resolve, reject),
    );
    if (!batch.length) return all;
    all.push(...batch);
  }
}

async function walkEntry(entry, prefix, out) {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) =>
      entry.file(resolve, reject),
    );
    out.push({ path: prefix ? `${prefix}/${entry.name}` : entry.name, file });
  } else if (entry.isDirectory) {
    for (const child of await readEntries(entry.createReader())) {
      await walkEntry(
        child,
        prefix ? `${prefix}/${entry.name}` : entry.name,
        out,
      );
    }
  }
}

/** Drag and drop of one folder, or several files. */
export async function fromDrop(dataTransfer) {
  const entries = Array.from(dataTransfer.items ?? [])
    .map((item) => item.webkitGetAsEntry?.())
    .filter(Boolean);
  if (entries.length === 1 && entries[0].isDirectory) {
    const items = [];
    for (const child of await readEntries(entries[0].createReader()))
      await walkEntry(child, "", items);
    return buildSourceList(items, { root: entries[0].name });
  }
  const items = [];
  for (const entry of entries) await walkEntry(entry, "", items);
  return buildSourceList(items, { root: "" });
}

// ---- saving ----

async function directoryFor(root, path, create, cache) {
  const parts = path.split("/").slice(0, -1);
  let current = root;
  let key = "";
  for (const part of parts) {
    key += `/${part}`;
    let next = cache.get(key);
    if (!next) {
      next = await current.getDirectoryHandle(part, { create });
      cache.set(key, next);
    }
    current = next;
  }
  return current;
}

const baseName = (path) => path.slice(path.lastIndexOf("/") + 1);

/** Saves into a folder the user picked. Files appear under their final name when each one is complete. */
export class FolderDestination {
  constructor(rootHandle) {
    this.kind = "folder";
    this.root = rootHandle;
    this.name = rootHandle.name;
    this.dirs = new Map();
  }

  static async pick() {
    const handle = await window.showDirectoryPicker({ mode: "readwrite" });
    return new FolderDestination(handle);
  }

  async handleFor(path, create = false) {
    try {
      const dir = await directoryFor(this.root, path, create, this.dirs);
      return await dir.getFileHandle(baseName(path), { create });
    } catch (error) {
      if (
        error?.name === "NotFoundError" ||
        error?.name === "TypeMismatchError"
      )
        return null;
      throw error;
    }
  }

  async size(path) {
    const handle = await this.handleFor(path);
    return handle ? (await handle.getFile()).size : null;
  }

  async open(path) {
    const handle = await this.handleFor(path, true);
    const writable = await handle.createWritable({ keepExistingData: false });
    return {
      write: (position, bytes) =>
        writable.write({ type: "write", position, data: bytes }),
      close: () => writable.close(),
      abort: () => writable.abort(),
    };
  }

  async readText(path) {
    const handle = await this.handleFor(path);
    return handle ? (await handle.getFile()).text() : null;
  }

  async writeText(path, text) {
    const handle = await this.handleFor(path, true);
    const writable = await handle.createWritable();
    await writable.write(text);
    await writable.close();
  }

  async readPiece(path, start, end) {
    const handle = await this.handleFor(path);
    return new Uint8Array(
      await (await handle.getFile()).slice(start, end).arrayBuffer(),
    );
  }

  async remove(path) {
    try {
      const dir = await directoryFor(this.root, path, false, this.dirs);
      await dir.removeEntry(baseName(path));
    } catch {
      /* already gone */
    }
  }
}

/**
 * For browsers that cannot save into a folder: each finished file is kept ready and listed on the page
 * with a Save link. (A page cannot save files by itself without a folder, so the person clicks each one.)
 */
export class DownloadDestination {
  constructor() {
    this.kind = "downloads";
    this.name = "the list on this page";
    this.saved = []; // { name, url, size }
    this.onSaved = null;
  }

  async size() {
    return null;
  }

  async open(path) {
    const parts = [];
    return {
      write: async (position, bytes) => {
        parts.push({ position, bytes: bytes.slice() });
      },
      close: async () => {
        parts.sort((a, b) => a.position - b.position);
        this.keep(path, new Blob(parts.map((p) => p.bytes)));
      },
      abort: async () => {
        parts.length = 0;
      },
    };
  }

  keep(path, blob) {
    // Browsers cannot create folders when downloading, so the folder structure goes into the name.
    this.saved = [
      ...this.saved,
      {
        name: path.replace(/\//g, " - "),
        url: URL.createObjectURL(blob),
        size: blob.size,
      },
    ];
    this.onSaved?.();
  }

  /** Frees the memory held for the Save links. */
  dispose() {
    for (const item of this.saved) URL.revokeObjectURL(item.url);
    this.saved = [];
  }

  async readText() {
    return null;
  }

  async writeText(path, text) {
    if (baseName(path) === MANIFEST_NAME)
      this.keep(path, new Blob([text], { type: "application/json" }));
  }

  async readPiece() {
    throw new Error("Files saved as downloads cannot be checked again");
  }

  async remove() {}
}
