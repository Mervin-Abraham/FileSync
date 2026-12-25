import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MANIFEST_NAME, PIECE_BYTES } from "../engine/config";
import { comparePaths } from "../engine/paths";
import { ReceiverJob } from "../engine/receiver";
import { SenderJob } from "../engine/sender";
import { OrderedSink, StreamDestination } from "../engine/stream-download";
import { connPair, pattern, source, waitFor } from "./helpers";

const bytes = (...values) => Uint8Array.from(values);

describe("putting pieces back in order", () => {
  it("writes pieces in order even when they arrive out of order", async () => {
    const out = [];
    const sink = new OrderedSink(async (chunk) => out.push([...chunk]));
    await sink.write(4, bytes(5, 6));
    await sink.write(2, bytes(3, 4));
    expect(out).toEqual([]); // nothing can be written before the first piece
    await sink.write(0, bytes(1, 2));
    expect(out).toEqual([
      [1, 2],
      [3, 4],
      [5, 6],
    ]);
    expect(sink.complete).toBe(true);
  });

  it("ignores a piece it has already written", async () => {
    const out = [];
    const sink = new OrderedSink(async (chunk) => out.push([...chunk]));
    await sink.write(0, bytes(1, 2));
    await sink.write(0, bytes(1, 2));
    expect(out).toEqual([[1, 2]]);
  });

  it("is not complete while an earlier piece is missing, and gives up on a runaway buffer", async () => {
    const sink = new OrderedSink(async () => undefined);
    await sink.write(2, bytes(3, 4));
    expect(sink.complete).toBe(false);
    await expect(
      sink.write(4, new Uint8Array(300 * 1024 * 1024)),
    ).rejects.toThrow("out of order");
  });

  it("does not finish a write until the consumer has taken the piece", async () => {
    let release;
    let taken = false;
    const sink = new OrderedSink(
      () =>
        new Promise((resolve) => {
          release = () => {
            taken = true;
            resolve();
          };
        }),
    );
    let settled = false;
    const write = sink.write(0, bytes(1, 2)).then(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    release();
    await write;
    expect(taken && settled).toBe(true);
  });
});

// A stand-in for public/sw.js: answers the same messages and collects what the page sends.
function fakeWorker({ refuse = false } = {}) {
  const files = new Map();
  const worker = {
    scope: "http://localhost/",
    files,
    postMessage(message, [port]) {
      const received = {
        name: message.name,
        size: message.size,
        chunks: [],
        ended: false,
        aborted: false,
      };
      files.set(message.id, received);
      port.onmessage = ({ data }) => {
        if (data.type === "chunk") {
          received.chunks.push(Buffer.from(data.bytes));
          port.postMessage({ type: "ack" });
        } else if (data.type === "end") received.ended = true;
        else if (data.type === "abort") received.aborted = true;
      };
      port.postMessage({ type: "ready" });
      // The page's hidden frame loading the address is what starts the download.
      setTimeout(
        () => port.postMessage({ type: refuse ? "cancelled" : "started" }),
        0,
      );
    },
  };
  return worker;
}

const realNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
let worker;
beforeEach(() => {
  worker = fakeWorker();
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      serviceWorker: {
        register: async () => undefined,
        ready: Promise.resolve({ active: worker, scope: worker.scope }),
      },
    },
  });
  globalThis.document = { baseURI: "http://localhost/" };
});
afterEach(() => {
  if (realNavigator)
    Object.defineProperty(globalThis, "navigator", realNavigator);
  delete globalThis.document;
});

describe("saving as streamed downloads", () => {
  it("receives a folder as separate files whose bytes match, with folders turned into names", async () => {
    const spec = [
      ["DCIM/a.jpg", 5000, 1],
      ["DCIM/Camera/big.mp4", 9 * 1024 * 1024 + 17, 2],
      ["DCIM/exact.bin", 2 * PIECE_BYTES, 3],
      ["empty.txt", 0, 4],
    ];
    const files = spec
      .map(([path, size, seed]) => source(path, pattern(size, seed)))
      .sort((a, b) => comparePaths(a.path, b.path));
    const sender = new SenderJob({ files, root: "Backup" });
    const receiver = new ReceiverJob({
      rules: { windows: false, caseInsensitive: false },
      tier: "full",
    });
    const frames = [];
    const dest = new StreamDestination({
      onFrames: (f) => frames.push(f.length),
    });
    const [a, b] = connPair();
    sender.attach(a).catch(() => undefined);
    receiver.attach(b).catch(() => undefined);
    sender.confirmReady();
    receiver.confirmReady();
    await waitFor(() => receiver.phase === "review", { label: "review" });
    await receiver.accept({ dest, overwrite: "rename" });
    await waitFor(
      () => receiver.phase === "finished" && sender.phase === "finished",
      { label: "finish" },
    );

    const got = new Map([...worker.files.values()].map((f) => [f.name, f]));
    for (const f of files) {
      const entry = got.get(`Backup - ${f.path.replace(/\//g, " - ")}`);
      expect(entry, f.path).toBeTruthy();
      expect(entry.ended).toBe(true);
      expect(entry.size).toBe(f.size);
      expect(Buffer.concat(entry.chunks)).toEqual(
        Buffer.from(await f.read(0, f.size)),
      );
    }
    // No extra download for the date manifest, and no file was held back, aborted or left open.
    expect([...got.keys()].some((n) => n.endsWith(MANIFEST_NAME))).toBe(false);
    expect(got.size).toBe(files.length);
    expect([...worker.files.values()].every((f) => f.ended && !f.aborted)).toBe(
      true,
    );
    expect(Math.max(...frames)).toBeGreaterThan(0);
    dest.dispose();
    expect(dest.frames).toEqual([]);
  });

  it("tells the receiver when the browser cancels or blocks the download", async () => {
    worker = fakeWorker({ refuse: true });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        serviceWorker: {
          register: async () => undefined,
          ready: Promise.resolve({ active: worker, scope: worker.scope }),
        },
      },
    });
    const dest = new StreamDestination();
    await expect(dest.open("a/b.bin", 10)).rejects.toThrow(
      /cancelled or blocked/,
    );
    dest.dispose();
  });
});
