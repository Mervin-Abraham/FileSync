import { describe, expect, it } from "vitest";
import { PIECE_BYTES } from "../engine/config";
import { closeConn, connPair, pattern, source, waitFor } from "./helpers";
import { comparePaths } from "../engine/paths";
import { ReceiverJob } from "../engine/receiver";
import { SenderJob } from "../engine/sender";
import {
  discardStaged,
  listStaged,
  planKeyOf,
  StagedDestination,
  STAGING_DIR,
} from "../engine/staging";
import { bytesBelow, FakeDir } from "./fake-opfs";

const MIB = 1024 * 1024;

/** Where finished files go: stands in for the browser's downloads. */
function fakeDownloads({ refuseFirst = 0 } = {}) {
  const got = new Map();
  let refused = 0;
  return {
    got,
    async open(path) {
      if (refused < refuseFirst) {
        refused++;
        throw new Error("The download was cancelled or blocked");
      }
      const chunks = [];
      return {
        write: async (position, bytes) =>
          chunks.push([position, bytes.slice()]),
        close: async () => {
          chunks.sort((a, b) => a[0] - b[0]);
          got.set(path, Buffer.concat(chunks.map((c) => Buffer.from(c[1]))));
        },
        abort: async () => undefined,
      };
    },
    dispose() {},
  };
}

const filesOf = (spec) =>
  spec
    .map(([path, size, seed, mtime]) =>
      source(path, pattern(size, seed), mtime ?? 1_700_000_000_000),
    )
    .sort((a, b) => comparePaths(a.path, b.path));

/** One visit: a sender and a receiver connected, the receiver reviewing. */
async function visit(
  files,
  dest,
  { root = "Backup", stallAfter = Infinity } = {},
) {
  const sender = new SenderJob({ files, root });
  const receiver = new ReceiverJob({
    rules: { windows: false, caseInsensitive: false },
    tier: "full",
  });
  const [a, b] = connPair();
  // To stop a transfer part way: after this many bytes of file data, the link silently drops everything.
  let passed = 0;
  const sent = new Set(); // which pieces of which files the sender put on the wire
  for (const channel of a.data)
    channel.tap = (data) => {
      if (typeof data === "string" || data.byteLength < 13) return data;
      const view = new DataView(data);
      if (view.getUint8(0) === 1)
        sent.add(`${view.getUint32(1)}:${view.getUint32(5)}`);
      passed += data.byteLength;
      return passed > stallAfter ? null : data;
    };
  sender.attach(a).catch(() => undefined);
  receiver.attach(b).catch(() => undefined);
  sender.confirmReady();
  receiver.confirmReady();
  await waitFor(() => receiver.phase === "review", { label: "review" });
  await receiver.accept({ dest, overwrite: "rename" });
  return { sender, receiver, a, b, sent };
}

const both = (v) =>
  v.receiver.phase === "finished" && v.sender.phase === "finished";
const sameBytes = (got, f) =>
  f
    .read(0, f.size)
    .then((want) => expect(Buffer.compare(got, Buffer.from(want))).toBe(0));

describe("receiving into safe storage first", () => {
  it("hands every file over only after it is complete, byte for byte, and gives the space back", async () => {
    const storage = new FakeDir();
    const out = fakeDownloads();
    const files = filesOf([
      ["DCIM/a.jpg", 5000, 1],
      ["DCIM/big.mp4", 9 * MIB + 17, 2],
      ["empty.txt", 0, 3],
    ]);
    const dest = new StagedDestination({ out, storage });
    const v = await visit(files, dest);
    await waitFor(() => both(v), { label: "finish" });
    await waitFor(() => !dest.state, { label: "clean up" });
    for (const f of files) await sameBytes(out.got.get(`Backup/${f.path}`), f);
    // Exactly the files that were sent: no extra download for the date manifest.
    expect([...out.got.keys()].sort()).toEqual(
      files.map((f) => `Backup/${f.path}`).sort(),
    );
    const root = await storage.getDirectoryHandle(STAGING_DIR);
    expect(bytesBelow(root)).toBe(0);
    expect(await listStaged({ storage })).toEqual([]);
  });

  it("carries on from the last safe piece when the page is closed and the transfer is opened again", async () => {
    const storage = new FakeDir();
    const files = filesOf([["Backup/huge.bin", 5 * PIECE_BYTES + 123, 7]]);
    // First visit: stop once two pieces are safe.
    const out1 = fakeDownloads();
    const first = new StagedDestination({ out: out1, storage });
    const v1 = await visit(files, first, { stallAfter: 2.5 * PIECE_BYTES });
    await waitFor(
      () =>
        v1.receiver.progress.counts &&
        first.state.pieces[`Backup/${files[0].path}`] &&
        Object.keys(first.state.pieces[`Backup/${files[0].path}`]).length >= 2,
      { label: "two pieces safe" },
    );
    closeConn(v1.a);
    first.dispose();
    expect(out1.got.size).toBe(0); // nothing half-finished reached the downloads
    const kept = await listStaged({ storage });
    expect(kept).toHaveLength(1);

    // Second visit: a new page, a new link, a new sender with the same files.
    const out2 = fakeDownloads();
    const second = new StagedDestination({ out: out2, storage });
    const v2 = await visit(files, second);
    await waitFor(() => both(v2), { label: "finish after resume" });
    await sameBytes(out2.got.get(`Backup/${files[0].path}`), files[0]);
    expect(out2.got.size).toBeGreaterThan(0);
    // The pieces that were safe were not sent again; only the rest travelled.
    expect(v2.sent.has("0:0") || v2.sent.has("0:1")).toBe(false);
    expect(v2.sent.size).toBeLessThan(6);
    expect(v2.sent.has("0:5")).toBe(true);
  });

  it("ignores a piece that was only half written when the page closed", async () => {
    const storage = new FakeDir();
    const files = filesOf([["f.bin", 3 * PIECE_BYTES, 9]]);
    const dest = new StagedDestination({ out: fakeDownloads(), storage });
    await dest.begin({
      key: "k",
      root: "Backup",
      fileCount: 1,
      totalBytes: files[0].size,
    });
    const writer = await dest.open("Backup/f.bin", files[0].size);
    await writer.write(0, await files[0].read(0, PIECE_BYTES));
    // A crash in the middle of piece 1: the browser never committed it, so no file exists for it.
    const handle = await (
      await storage.getDirectoryHandle(STAGING_DIR)
    ).getDirectoryHandle("k");
    const fileDir = [...handle.dirs.values()][0];
    fileDir.files.set("2", new Uint8Array(1000)); // and a stray, too-short leftover
    dest.dispose();

    const again = new StagedDestination({ out: fakeDownloads(), storage });
    await again.begin({
      key: "k",
      root: "Backup",
      fileCount: 1,
      totalBytes: files[0].size,
    });
    const found = await again.partialPieces("Backup/f.bin", files[0].size);
    expect(found.map((p) => p.piece)).toEqual([0]);
    expect(fileDir.files.has("2")).toBe(false);
  });

  it("never hands over a file whose pieces belonged to different content, and fetches it again", async () => {
    const storage = new FakeDir();
    const original = filesOf([
      ["f.bin", 3 * PIECE_BYTES, 1, 1_700_000_000_000],
    ]);
    const first = new StagedDestination({ out: fakeDownloads(), storage });
    const v1 = await visit(original, first, { stallAfter: 1.5 * PIECE_BYTES });
    await waitFor(
      () => Object.keys(first.state.pieces["Backup/f.bin"] ?? {}).length >= 1,
      { label: "one piece safe" },
    );
    closeConn(v1.a);
    first.dispose();

    // The sender's file changed in the meantime but kept its size and date.
    const changed = filesOf([["f.bin", 3 * PIECE_BYTES, 2, 1_700_000_000_000]]);
    const out = fakeDownloads();
    const second = new StagedDestination({ out, storage });
    const v2 = await visit(changed, second);
    await waitFor(() => both(v2), { label: "finish with changed file" });
    await sameBytes(out.got.get("Backup/f.bin"), changed[0]);
  });

  it("keeps a verified file safe when the browser refuses the download, and lets it be saved again", async () => {
    const storage = new FakeDir();
    const out = fakeDownloads({ refuseFirst: 1 });
    const files = filesOf([["only.bin", 1234, 4]]);
    const dest = new StagedDestination({ out, storage });
    const v = await visit(files, dest);
    await waitFor(() => both(v), { label: "finish" });
    await waitFor(() => dest.saved.length === 1 && dest.saved[0].problem, {
      label: "refused",
    });
    expect(dest.saved[0].problem).toMatch(/cancelled or blocked/);
    expect(out.got.has("Backup/only.bin")).toBe(false);
    await dest.saved[0].save();
    await waitFor(() => out.got.has("Backup/only.bin"), {
      label: "saved again",
    });
    await sameBytes(out.got.get("Backup/only.bin"), files[0]);
    await waitFor(() => !dest.state, { label: "clean up" });
    expect(bytesBelow(await storage.getDirectoryHandle(STAGING_DIR))).toBe(0);
  });
});

describe("the same transfer, however it arrives", () => {
  it("is the same for the same files and a different transfer when anything differs", async () => {
    const f = (size, mtime = 5) => [{ path: "a", size, mtime }];
    expect(await planKeyOf("R", f(10))).toBe(await planKeyOf("R", f(10)));
    expect(await planKeyOf("R", f(10))).not.toBe(await planKeyOf("R", f(11)));
    expect(await planKeyOf("R", f(10))).not.toBe(
      await planKeyOf("R", f(10, 6)),
    );
    expect(await planKeyOf("R", f(10))).not.toBe(await planKeyOf("S", f(10)));
  });

  it("lists unfinished transfers and lets the person discard one", async () => {
    const storage = new FakeDir();
    const dest = new StagedDestination({ out: fakeDownloads(), storage });
    await dest.begin({
      key: "abc",
      root: "Photos",
      fileCount: 3,
      totalBytes: 9_000,
    });
    const [item] = await listStaged({ storage });
    expect(item).toMatchObject({
      key: "abc",
      root: "Photos",
      fileCount: 3,
      totalBytes: 9_000,
    });
    dest.dispose();
    await discardStaged("abc", { storage });
    expect(await listStaged({ storage })).toEqual([]);
  });
});
