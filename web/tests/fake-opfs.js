// An in-memory stand-in for the browser's private storage (OPFS): directories, files that are written whole
// and appear only when closed, and the handful of calls staging.js uses.

class NotFound extends Error {
  constructor(name) {
    super(`${name} not found`);
    this.name = "NotFoundError";
  }
}

class FakeFile {
  constructor(bytes) {
    this.bytes = bytes;
    this.size = bytes.length;
  }
  async arrayBuffer() {
    return this.bytes.slice().buffer;
  }
  async text() {
    return new TextDecoder().decode(this.bytes);
  }
  slice(from, to) {
    return new FakeFile(this.bytes.slice(from, to));
  }
}

class FakeFileHandle {
  constructor(store, name) {
    this.kind = "file";
    this.store = store;
    this.name = name;
  }
  async getFile() {
    return new FakeFile(this.store.get(this.name));
  }
  async createWritable() {
    const chunks = [];
    return {
      write: async (data) => {
        chunks.push(
          typeof data === "string"
            ? new TextEncoder().encode(data)
            : new Uint8Array(data).slice(),
        );
      },
      close: async () => {
        const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
        let at = 0;
        for (const c of chunks) {
          out.set(c, at);
          at += c.length;
        }
        this.store.set(this.name, out); // only now does the file exist
      },
      abort: async () => undefined,
    };
  }
}

export class FakeDir {
  constructor(name = "") {
    this.kind = "directory";
    this.name = name;
    this.files = new Map(); // name -> Uint8Array
    this.dirs = new Map(); // name -> FakeDir
  }
  async getDirectoryHandle(name, { create = false } = {}) {
    if (!this.dirs.has(name)) {
      if (!create) throw new NotFound(name);
      this.dirs.set(name, new FakeDir(name));
    }
    return this.dirs.get(name);
  }
  async getFileHandle(name, { create = false } = {}) {
    if (!this.files.has(name)) {
      if (!create) throw new NotFound(name);
      this.files.set(name, new Uint8Array(0));
    }
    return new FakeFileHandle(this.files, name);
  }
  async removeEntry(name) {
    if (!this.files.delete(name) && !this.dirs.delete(name))
      throw new NotFound(name);
  }
  async *entries() {
    for (const name of [...this.dirs.keys()]) yield [name, this.dirs.get(name)];
    for (const name of [...this.files.keys()])
      yield [name, new FakeFileHandle(this.files, name)];
  }
}

/** Total bytes of every file below `dir`, to check that space was given back. */
export function bytesBelow(dir) {
  let total = 0;
  for (const bytes of dir.files.values()) total += bytes.length;
  for (const child of dir.dirs.values()) total += bytesBelow(child);
  return total;
}
