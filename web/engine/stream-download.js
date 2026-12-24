// Saving received files as ordinary browser downloads that stream straight to disk. No folder permission is
// asked for and a file never has to fit in memory: each piece goes to the service worker (public/sw.js), which
// feeds the browser's download manager while the file is still arriving.
//
// Same shape as the other destinations (see fs.js): open(path, size) -> writer { write, close, abort }.

import { MANIFEST_NAME } from "./config";

const START_TIMEOUT_MS = 20_000;
const MAX_OUT_OF_ORDER_BYTES = 256 * 1024 * 1024;
const FRAME_LINGER_MS = 10_000;

/** Whether this browser can stream a download from a service worker. */
export function canStream(win = globalThis, framed = false) {
  return (
    Boolean(win.navigator?.serviceWorker) &&
    win.isSecureContext !== false &&
    !framed &&
    typeof win.ReadableStream === "function" &&
    typeof win.MessageChannel === "function"
  );
}

/**
 * Pieces arrive in any order but a download can only be written front to back. Pieces that arrive early wait
 * here until the ones before them have come; `emit` is called with the bytes in order and its promise is the
 * back-pressure.
 */
export class OrderedSink {
  constructor(emit) {
    this.emit = emit;
    this.next = 0;
    this.waiting = new Map();
    this.waitingBytes = 0;
  }

  async write(position, bytes) {
    if (position < this.next) return; // a piece that was already written
    if (!this.waiting.has(position)) {
      this.waiting.set(position, bytes);
      this.waitingBytes += bytes.length;
    }
    if (this.waitingBytes > MAX_OUT_OF_ORDER_BYTES)
      throw new Error("Too much of this file arrived out of order");
    while (this.waiting.has(this.next)) {
      const chunk = this.waiting.get(this.next);
      this.waiting.delete(this.next);
      this.waitingBytes -= chunk.length;
      this.next += chunk.length;
      await this.emit(chunk);
    }
  }

  /** True when nothing is still waiting for an earlier piece. */
  get complete() {
    return this.waiting.size === 0;
  }
}

const randomId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

/** The page's end of one download: sends chunks one at a time and waits for the worker to take each. */
class StreamLink {
  constructor(port) {
    this.port = port;
    this.cancelled = false;
    this.waiters = { ready: null, started: null, ack: null };
    this.seen = new Set();
    port.onmessage = ({ data }) => this.onMessage(data.type);
  }

  onMessage(type) {
    if (type === "cancelled") {
      this.cancelled = true;
      for (const key of Object.keys(this.waiters)) this.waiters[key]?.reject();
      return;
    }
    this.seen.add(type);
    this.waiters[type]?.resolve();
    this.waiters[type] = null;
  }

  /** Resolves when the worker has sent `type` (immediately if it already has). Rejects if the download is cancelled. */
  once(type, timeoutMs) {
    if (this.cancelled) return Promise.reject(this.cancelError());
    if (this.seen.delete(type)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(
            () =>
              reject(
                new Error(
                  "The browser did not start the download. Allow downloads from this site and try again.",
                ),
              ),
            timeoutMs,
          )
        : null;
      this.waiters[type] = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: () => {
          clearTimeout(timer);
          reject(this.cancelError());
        },
      };
    });
  }

  cancelError() {
    return new Error(
      "The download was cancelled or blocked by the browser. Allow this site to download several files and try again.",
    );
  }

  async send(bytes) {
    if (this.cancelled) throw this.cancelError();
    const copy =
      bytes.buffer.byteLength === bytes.length ? bytes : bytes.slice();
    this.port.postMessage({ type: "chunk", bytes: copy.buffer }, [copy.buffer]);
    await this.once("ack");
  }

  end() {
    this.port.postMessage({ type: "end" });
  }

  abort() {
    this.port.postMessage({ type: "abort" });
  }
}

export class StreamDestination {
  /**
   * @param {{onFrames?: (frames: {id: string, url: string}[]) => void, scope?: string}} options
   *   `onFrames` is told which hidden frames the page must show: each frame's address is what makes the
   *   browser start one download.
   */
  constructor({ onFrames = () => undefined } = {}) {
    this.kind = "downloads";
    this.name = "your downloads";
    this.saved = []; // always empty: the browser's own download list shows them
    this.frames = [];
    this.onFrames = onFrames;
    this.links = new Set();
    this.worker = null;
  }

  async size() {
    return null;
  }

  async register() {
    this.worker ??= navigator.serviceWorker
      .register(new URL("sw.js", document.baseURI).href, {
        scope: new URL("./", document.baseURI).pathname,
      })
      .then(() => navigator.serviceWorker.ready);
    return this.worker;
  }

  setFrames(frames) {
    this.frames = frames;
    this.onFrames(frames);
  }

  async open(path, size) {
    const registration = await this.register();
    const id = randomId();
    const channel = new MessageChannel();
    const link = new StreamLink(channel.port1);
    this.links.add(link);
    const name = path.replace(/\//g, " - ");
    registration.active.postMessage(
      { type: "open", id, name, size: Number.isFinite(size) ? size : null },
      [channel.port2],
    );
    await link.once("ready", START_TIMEOUT_MS);
    const url = new URL(
      `_filesync-download/${id}/${encodeURIComponent(name)}`,
      registration.scope,
    ).href;
    this.setFrames([...this.frames, { id, url }]);
    const finish = () => {
      this.links.delete(link);
      setTimeout(() => channel.port1.close(), FRAME_LINGER_MS);
      setTimeout(
        () => this.setFrames(this.frames.filter((f) => f.id !== id)),
        FRAME_LINGER_MS,
      );
    };
    try {
      await link.once("started", START_TIMEOUT_MS);
    } catch (error) {
      finish();
      throw error;
    }
    const sink = new OrderedSink((chunk) => link.send(chunk));
    return {
      write: (position, bytes) => sink.write(position, bytes),
      close: async () => {
        if (!sink.complete) {
          link.abort();
          finish();
          throw new Error("The file was incomplete when it was closed");
        }
        link.end();
        finish();
      },
      abort: async () => {
        link.abort();
        finish();
      },
    };
  }

  keep(path, text) {
    return this.open(path, new TextEncoder().encode(text).length).then(
      async (writer) => {
        await writer.write(0, new TextEncoder().encode(text));
        await writer.close();
      },
    );
  }

  async readText() {
    return null;
  }

  /** Only the date manifest is worth giving the person; the resume record is for folders. */
  async writeText(path, text) {
    if (path.split("/").pop() === MANIFEST_NAME) await this.keep(path, text);
  }

  async readPiece() {
    throw new Error("Files saved as downloads cannot be checked again");
  }

  async remove() {}

  /** Stops every download still open and clears the frames. */
  dispose() {
    for (const link of this.links) link.abort();
    this.links.clear();
    this.setFrames([]);
  }
}
