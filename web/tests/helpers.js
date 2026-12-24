// Test doubles: connected fake data channels, an in-memory destination, in-memory sources.

class FakeChannel {
  constructor() {
    this.readyState = "open";
    this.bufferedAmount = 0;
    this.bufferedAmountLowThreshold = 0;
    this.listeners = new Map();
    this.onmessage = null;
    this.peer = null;
    this.sent = [];
    this.tap = null; // (data) => data | null, to corrupt or drop what is sent
  }
  send(data) {
    if (this.readyState !== "open") throw new Error("closed");
    let out = data;
    if (this.tap) out = this.tap(data);
    this.sent.push({ byteLength: data.byteLength ?? data.length });
    if (out === null) return;
    queueMicrotask(() => {
      if (this.peer.readyState === "open") this.peer.onmessage?.({ data: out });
    });
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }
  emit(type) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn({ type });
  }
  close() {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.emit("close");
    this.peer.close();
  }
}

export function channelPair() {
  const a = new FakeChannel();
  const b = new FakeChannel();
  a.peer = b;
  b.peer = a;
  return [a, b];
}

/** Two connected ends of a connection: one control channel and `n` data channels. */
export function connPair(n = 4) {
  const [ca, cb] = channelPair();
  const data = Array.from({ length: n }, () => channelPair());
  const a = { control: ca, data: data.map((d) => d[0]) };
  const b = { control: cb, data: data.map((d) => d[1]) };
  return [a, b];
}

export function closeConn(conn) {
  [conn.control, ...conn.data].forEach((c) => c.close());
}

export class MemoryDest {
  constructor() {
    this.kind = "folder";
    this.files = new Map();
    this.open_ = 0;
    this.writes = [];
  }
  async size(path) {
    return this.files.has(path) ? this.files.get(path).length : null;
  }
  async open(path) {
    this.open_++;
    const chunks = [];
    return {
      write: async (position, bytes) => {
        chunks.push({ position, bytes: bytes.slice() });
        this.writes.push(path);
      },
      close: async () => {
        this.open_--;
        const end = chunks.reduce(
          (m, c) => Math.max(m, c.position + c.bytes.length),
          0,
        );
        const out = new Uint8Array(end);
        for (const c of chunks) out.set(c.bytes, c.position);
        this.files.set(path, out);
      },
      abort: async () => {
        this.open_--;
      },
    };
  }
  async readText(path) {
    return this.files.has(path)
      ? new TextDecoder().decode(this.files.get(path))
      : null;
  }
  async writeText(path, text) {
    this.files.set(path, new TextEncoder().encode(text));
  }
  async readPiece(path, start, end) {
    return this.files.get(path).slice(start, end);
  }
  async remove(path) {
    this.files.delete(path);
  }
}

export function pattern(size, seed = 1) {
  // A small pseudo-random block repeated, with each 64 KiB block tweaked so pieces differ.
  const base = new Uint8Array(65536);
  let x = (seed * 2654435761) >>> 0;
  for (let i = 0; i < base.length; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    base[i] = x >>> 24;
  }
  const out = new Uint8Array(size);
  for (let at = 0, block = 0; at < size; at += base.length, block++) {
    out.set(base.subarray(0, Math.min(base.length, size - at)), at);
    out[at] ^= block & 0xff;
    if (at + 1 < size) out[at + 1] ^= (block >> 8) & 0xff;
  }
  return out;
}

export function source(path, bytes, mtime = 1_700_000_000_000, extra = {}) {
  return {
    path,
    size: bytes.length,
    mtime,
    read: async (start, end) => bytes.slice(start, end),
    ...extra,
  };
}

export async function waitFor(
  predicate,
  { timeout = 20_000, label = "condition" } = {},
) {
  const start = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - start > timeout)
      throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
