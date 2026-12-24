import { describe, expect, it } from "vitest";
import { SenderJob } from "../engine/sender";
import { ReceiverJob } from "../engine/receiver";
import { PIECE_BYTES, RECORD_NAME, MANIFEST_NAME } from "../engine/config";
import { STATUS } from "../engine/progress";
import { comparePaths } from "../engine/paths";
import {
  closeConn,
  connPair,
  MemoryDest,
  pattern,
  source,
  waitFor,
} from "./helpers";

const MIB = 1024 * 1024;
const RULES = { windows: false, caseInsensitive: false };

function makeFiles(spec) {
  const files = spec.map(([path, size, seed = 1, mtime]) =>
    source(path, pattern(size, seed), mtime),
  );
  return files.sort((a, b) => comparePaths(a.path, b.path));
}

function jobs({
  files,
  root = "Backup",
  tier = "full",
  rules = RULES,
  dest = new MemoryDest(),
}) {
  const sender = new SenderJob({ files, root });
  const receiver = new ReceiverJob({ rules, tier });
  return { sender, receiver, dest, files };
}

/** Connect, confirm the words on both sides, wait for the receiver's review. */
async function connect(s, r) {
  const [a, b] = connPair();
  const sp = s.attach(a);
  const rp = r.attach(b);
  sp.catch(() => undefined);
  rp.catch(() => undefined);
  s.confirmWords();
  r.confirmWords();
  return { a, b, sp, rp };
}

async function run(spec, options = {}) {
  const j = jobs({ files: makeFiles(spec), ...options });
  const link = await connect(j.sender, j.receiver);
  await waitFor(
    () => ["review", "refused", "failed"].includes(j.receiver.phase),
    { label: "review" },
  );
  if (j.receiver.phase === "review")
    await j.receiver.accept({
      dest: j.dest,
      overwrite: options.overwrite ?? "rename",
    });
  return { ...j, ...link };
}

async function finished(j) {
  await waitFor(
    () => j.receiver.phase === "finished" && j.sender.phase === "finished",
    {
      label: `finish (sender ${j.sender.phase}, receiver ${j.receiver.phase})`,
    },
  );
}

const same = (dest, path, bytes) =>
  expect(Buffer.from(dest.files.get(path) ?? [])).toEqual(Buffer.from(bytes));

describe("a whole transfer", () => {
  it("moves a folder byte for byte, verifies it, and writes the date manifest", async () => {
    const spec = [
      ["DCIM/a.jpg", 5000, 1, 1_700_000_001_500],
      ["DCIM/big.mp4", 9 * MIB + 17, 2, 1_700_000_002_000],
      ["DCIM/exact.bin", 2 * PIECE_BYTES, 3],
      ["empty.txt", 0, 4],
      ["notes/readme.txt", 100, 5],
    ];
    const j = await run(spec);
    await finished(j);
    for (const f of j.files)
      same(j.dest, `Backup/${f.path}`, await f.read(0, f.size));
    expect(j.sender.progress.counts[STATUS.DONE]).toBe(5);
    expect(j.receiver.progress.counts[STATUS.DONE]).toBe(5);
    const manifest = JSON.parse(
      await j.dest.readText(`Backup/${MANIFEST_NAME}`),
    );
    expect(manifest.files["DCIM/a.jpg"]).toMatchObject({
      size: 5000,
      mtime: 1_700_000_001,
      atime: 1_700_000_001,
      birth: 0,
      times_known: true,
    });
    expect(manifest.files["empty.txt"].size).toBe(0);
    expect(j.dest.files.has(RECORD_NAME)).toBe(false);
    expect(j.dest.open_).toBe(0);
  });

  it("keeps original dates from a FileSync manifest the sender had", async () => {
    const files = makeFiles([["a.txt", 10, 1, 1_000]]);
    files[0] = {
      ...files[0],
      mtime: 1_600_000_000_000,
      atime: 1_600_000_500,
      birth: 1_500_000_000,
      times_known: false,
    };
    const j = jobs({ files });
    await connect(j.sender, j.receiver);
    await waitFor(() => j.receiver.phase === "review");
    await j.receiver.accept({ dest: j.dest });
    await finished(j);
    const manifest = JSON.parse(
      await j.dest.readText(`Backup/${MANIFEST_NAME}`),
    );
    expect(manifest.files["a.txt"]).toEqual({
      size: 10,
      mtime: 1_600_000_000,
      atime: 1_600_000_500,
      birth: 1_500_000_000,
      times_known: false,
    });
  });

  it("sends loose files without a folder name", async () => {
    const j = await run([["one.bin", 300]], { root: "" });
    await finished(j);
    expect(j.dest.files.has("one.bin")).toBe(true);
    expect(j.dest.files.has(MANIFEST_NAME)).toBe(true);
  });

  it("sends nothing on the data channels until both sides confirmed and the receiver accepted", async () => {
    const files = makeFiles([["a.bin", 3 * MIB]]);
    const j = jobs({ files });
    const [a, b] = connPair();
    j.sender.attach(a).catch(() => undefined);
    j.receiver.attach(b).catch(() => undefined);
    j.sender.confirmWords();
    await new Promise((r) => setTimeout(r, 50));
    expect(a.data.every((c) => c.sent.length === 0)).toBe(true);
    expect(j.receiver.phase).toBe("words");
    j.receiver.confirmWords();
    await waitFor(() => j.receiver.phase === "review");
    await new Promise((r) => setTimeout(r, 50));
    expect(a.data.every((c) => c.sent.length === 0)).toBe(true);
    await j.receiver.accept({ dest: j.dest });
    await finished(j);
    expect(a.data.some((c) => c.sent.length > 0)).toBe(true);
  });
});

describe("integrity", () => {
  it("re-sends a piece that arrives damaged and still finishes", async () => {
    const files = makeFiles([["a.bin", 6 * MIB, 7]]);
    const j = jobs({ files });
    const [a, b] = connPair();
    let damaged = false;
    a.data.forEach((c) => {
      c.tap = (data) => {
        if (!damaged && data.byteLength > 1000) {
          damaged = true;
          const copy = data.slice(0);
          new Uint8Array(copy)[100] ^= 0xff;
          return copy;
        }
        return data;
      };
    });
    j.sender.attach(a).catch(() => undefined);
    j.receiver.attach(b).catch(() => undefined);
    j.sender.confirmWords();
    j.receiver.confirmWords();
    await waitFor(() => j.receiver.phase === "review");
    await j.receiver.accept({ dest: j.dest });
    await finished(j);
    expect(damaged).toBe(true);
    same(j.dest, "Backup/a.bin", await files[0].read(0, files[0].size));
    expect(
      j.sender.progress.events.some((e) => /did not match/.test(e.message)),
    ).toBe(true);
  });

  it("fails a file whose piece is damaged every time, and still finishes the others", async () => {
    const files = makeFiles([
      ["bad.bin", 5 * MIB, 1],
      ["good.bin", 1000, 2],
    ]);
    const j = jobs({ files });
    const [a, b] = connPair();
    a.data.forEach((c) => {
      c.tap = (data) => {
        // the first piece of bad.bin (file id 0) is always damaged
        if (
          data.byteLength > 1000 &&
          new DataView(data).getUint32(1) === 0 &&
          new DataView(data).getUint32(5) === 0
        ) {
          const copy = data.slice(0);
          new Uint8Array(copy)[200] ^= 1;
          return copy;
        }
        return data;
      };
    });
    j.sender.attach(a).catch(() => undefined);
    j.receiver.attach(b).catch(() => undefined);
    j.sender.confirmWords();
    j.receiver.confirmWords();
    await waitFor(() => j.receiver.phase === "review");
    await j.receiver.accept({ dest: j.dest });
    await finished(j);
    expect(j.sender.progress.status[0]).toBe(STATUS.FAILED);
    expect(j.sender.progress.details.get(0)).toBe(
      "piece 0 failed verification 3 times",
    );
    expect(j.receiver.progress.status[0]).toBe(STATUS.FAILED);
    expect(j.dest.files.has("Backup/bad.bin")).toBe(false);
    same(j.dest, "Backup/good.bin", await files[1].read(0, 1000));
    // a failure keeps the progress record so the finished files are skipped next time
    expect(j.dest.files.has(RECORD_NAME)).toBe(true);
  });
});

describe("files already at the destination", () => {
  it("treats same-size files as present, not verified, and does not send them", async () => {
    const files = makeFiles([
      ["a.bin", 1000, 1],
      ["b.bin", 2000, 2],
    ]);
    const dest = new MemoryDest();
    dest.files.set("Backup/a.bin", pattern(1000, 99)); // same size, different bytes
    const j = await run(
      [
        ["a.bin", 1000, 1],
        ["b.bin", 2000, 2],
      ],
      { dest },
    );
    await waitFor(() => j.receiver.phase === "idle-review");
    expect(j.receiver.progress.status[0]).toBe(STATUS.PRESENT);
    expect(j.receiver.progress.counts[STATUS.DONE]).toBe(1);
    same(dest, "Backup/a.bin", pattern(1000, 99)); // untouched
    // verifying notices the difference and sends the file again
    j.receiver.verifyPresent();
    await finished(j);
    same(dest, "Backup/a.bin", await files[0].read(0, 1000));
    expect(j.sender.progress.status[0]).toBe(STATUS.DONE);
  });

  it("marks present files verified when the check agrees", async () => {
    const dest = new MemoryDest();
    dest.files.set("Backup/a.bin", pattern(1000, 1));
    const j = await run([["a.bin", 1000, 1]], { dest });
    await waitFor(() => j.receiver.phase === "idle-review");
    j.receiver.verifyPresent();
    await finished(j);
    expect(j.receiver.progress.status[0]).toBe(STATUS.DONE);
    expect(j.receiver.writtenIds.size).toBe(0);
  });

  it("saves a different-size file next to the existing one instead of replacing it", async () => {
    const dest = new MemoryDest();
    dest.files.set("Backup/a.bin", pattern(77, 5));
    const j = await run([["a.bin", 1000, 1]], { dest });
    await finished(j);
    same(dest, "Backup/a.bin", pattern(77, 5));
    same(dest, "Backup/a (received 2).bin", pattern(1000, 1));
    const manifest = JSON.parse(await dest.readText(`Backup/${MANIFEST_NAME}`));
    expect(Object.keys(manifest.files)).toEqual(["a (received 2).bin"]);
  });

  it("replaces it when the overwrite setting is on", async () => {
    const dest = new MemoryDest();
    dest.files.set("Backup/a.bin", pattern(77, 5));
    const j = await run([["a.bin", 1000, 1]], { dest, overwrite: "overwrite" });
    await finished(j);
    same(dest, "Backup/a.bin", pattern(1000, 1));
  });

  it("merges the date manifest already there instead of replacing it", async () => {
    const dest = new MemoryDest();
    const old = { size: 1, mtime: 5, atime: 5, birth: 0, times_known: true };
    await dest.writeText(
      `Backup/${MANIFEST_NAME}`,
      JSON.stringify({ version: 1, source: {}, files: { "earlier.txt": old } }),
    );
    const j = await run([["new.txt", 10, 1, 1_700_000_000_000]], { dest });
    await finished(j);
    const manifest = JSON.parse(await dest.readText(`Backup/${MANIFEST_NAME}`));
    expect(Object.keys(manifest.files).sort()).toEqual([
      "earlier.txt",
      "new.txt",
    ]);
    expect(manifest.files["earlier.txt"]).toEqual(old);
  });
});

describe("hostile and unusual input", () => {
  it("never writes outside the chosen folder and reports what it skipped or changed", async () => {
    const files = [
      source("../escape.txt", pattern(10)),
      source("/abs.txt", pattern(10)),
      source("C:\\win.txt", pattern(10)),
      source("ok/CON.txt", pattern(10)),
      source("ok/fine.txt", pattern(10)),
    ];
    const dest = new MemoryDest();
    const sender = new SenderJob({ files, root: "Backup" });
    const receiver = new ReceiverJob({
      rules: { windows: true, caseInsensitive: true },
    });
    await connect(sender, receiver);
    await waitFor(() => receiver.phase === "review");
    expect(receiver.review.rejected).toBe(3);
    expect(receiver.review.issues.map((i) => i.reason)).toContain(
      "name is reserved on Windows",
    );
    await receiver.accept({ dest });
    await finished({ sender, receiver });
    expect(
      [...dest.files.keys()].filter((k) => !k.endsWith(MANIFEST_NAME)).sort(),
    ).toEqual(["Backup/ok/_CON.txt", "Backup/ok/fine.txt"]);
    expect(sender.progress.status[0]).toBe(STATUS.SKIPPED);
  });

  it("refuses a hostile folder name", async () => {
    const files = makeFiles([["a.txt", 5]]);
    const dest = new MemoryDest();
    const sender = new SenderJob({ files, root: "../up" });
    const receiver = new ReceiverJob({ rules: RULES });
    await connect(sender, receiver);
    await waitFor(() => receiver.phase === "refused");
    await waitFor(() => sender.phase === "failed");
    expect(dest.files.size).toBe(0);
  });

  it("refuses a transfer a limited browser cannot hold", async () => {
    const huge = {
      path: "huge.bin",
      size: 3 * 1024 * MIB,
      mtime: 0,
      read: async () => new Uint8Array(0),
    };
    const sender = new SenderJob({ files: [huge], root: "R" });
    const receiver = new ReceiverJob({ rules: RULES, tier: "basic" });
    await connect(sender, receiver);
    await waitFor(() => receiver.phase === "refused");
    expect(receiver.review.problems[0]).toMatch(/Chrome or Edge/);
    await waitFor(() => sender.phase === "failed");
    expect(sender.error.message).toMatch(/Chrome or Edge/);
  });

  it("copes with a sender whose file shrinks while sending", async () => {
    const real = pattern(6 * MIB);
    const files = [
      {
        path: "shrinks.bin",
        size: real.length,
        mtime: 0,
        read: async (s, e) => real.slice(s, Math.min(e, 1000)),
      },
      source("ok.txt", pattern(50)),
    ];
    const j = jobs({ files });
    await connect(j.sender, j.receiver);
    await waitFor(() => j.receiver.phase === "review");
    await j.receiver.accept({ dest: j.dest });
    await finished(j);
    expect(j.sender.progress.status[0]).toBe(STATUS.FAILED);
    expect(j.sender.progress.details.get(0)).toMatch(
      /changed while it was being sent/,
    );
    expect(j.dest.files.has("Backup/ok.txt")).toBe(true);
  });
});

describe("pause, stop and recovery", () => {
  it("sends nothing while paused and carries on after resuming", async () => {
    const files = makeFiles([["a.bin", 12 * MIB, 3]]);
    const j = jobs({ files });
    const [a, b] = connPair();
    j.sender.attach(a).catch(() => undefined);
    j.receiver.attach(b).catch(() => undefined);
    j.sender.confirmWords();
    j.receiver.confirmWords();
    await waitFor(() => j.receiver.phase === "review");
    j.receiver.setPaused(true);
    await waitFor(() => j.sender.peerPaused);
    await j.receiver.accept({ dest: j.dest });
    await new Promise((r) => setTimeout(r, 100));
    expect(a.data.every((c) => c.sent.length === 0)).toBe(true);
    j.receiver.setPaused(false);
    await finished(j);
    same(j.dest, "Backup/a.bin", await files[0].read(0, files[0].size));
  });

  it("stop discards the file being written and ends both sides", async () => {
    const files = makeFiles([["a.bin", 40 * MIB, 3]]);
    const j = jobs({ files });
    const [a, b] = connPair();
    j.sender.attach(a).catch(() => undefined);
    j.receiver.attach(b).catch(() => undefined);
    j.sender.confirmWords();
    j.receiver.confirmWords();
    await waitFor(() => j.receiver.phase === "review");
    await j.receiver.accept({ dest: j.dest });
    await waitFor(() => j.receiver.progress.bytesVerified > 0);
    j.sender.stop();
    await waitFor(
      () => j.receiver.phase === "stopped" && j.sender.phase === "stopped",
    );
    expect(j.dest.files.has("Backup/a.bin")).toBe(false);
    expect(j.dest.open_).toBe(0);
  });

  it("carries on after the connection drops, sending only what is missing", async () => {
    const files = makeFiles([
      ["big.bin", 40 * MIB, 8],
      ["small.txt", 400, 9],
    ]);
    const j = jobs({ files });
    const [a, b] = connPair();
    const first = j.sender.attach(a);
    first.catch(() => undefined);
    j.receiver.attach(b).catch(() => undefined);
    j.sender.confirmWords();
    j.receiver.confirmWords();
    await waitFor(() => j.receiver.phase === "review");
    await j.receiver.accept({ dest: j.dest });
    await waitFor(() => j.receiver.progress.bytesVerified >= 12 * MIB);
    closeConn(a);
    await expect(first).rejects.toThrow("Connection lost");
    await waitFor(() => j.receiver.phase === "lost");
    const verifiedBefore = j.receiver.progress.bytesVerified;
    expect(verifiedBefore).toBeLessThan(40 * MIB);

    const [a2, b2] = connPair();
    const bytesSecondRun = () =>
      a2.data.reduce(
        (n, c) => n + c.sent.reduce((m, d) => m + d.byteLength, 0),
        0,
      );
    j.sender.attach(a2).catch(() => undefined);
    j.receiver.attach(b2).catch(() => undefined);
    j.sender.confirmWords();
    j.receiver.confirmWords();
    await finished(j);
    same(j.dest, "Backup/big.bin", await files[0].read(0, files[0].size));
    expect(bytesSecondRun()).toBeLessThan(40 * MIB - verifiedBefore + 2 * MIB);
    expect(j.receiver.progress.counts[STATUS.DONE]).toBe(2);
  });

  it("another computer can continue from the progress record: finished files are skipped", async () => {
    const spec = [
      ["a/one.bin", 5 * MIB, 1],
      ["b/two.bin", 5 * MIB, 2],
      ["c/three.bin", 40 * MIB, 3],
    ];
    const files = makeFiles(spec);
    const dest = new MemoryDest();
    const first = jobs({ files, dest });
    await connect(first.sender, first.receiver);
    await waitFor(() => first.receiver.phase === "review");
    await first.receiver.accept({ dest });
    await waitFor(() => first.receiver.progress.counts[STATUS.DONE] >= 2);
    await first.receiver.saveRecord();
    first.receiver.stop();
    await waitFor(() => first.sender.phase === "stopped");
    expect(dest.files.has(RECORD_NAME)).toBe(true);

    const second = jobs({ files, dest });
    const link = await connect(second.sender, second.receiver);
    await waitFor(() => second.receiver.phase === "review");
    await second.receiver.accept({ dest });
    await finished(second);
    expect(
      second.receiver.progress.counts[STATUS.DONE_EARLIER],
    ).toBeGreaterThanOrEqual(2);
    for (const f of files)
      same(dest, `Backup/${f.path}`, await f.read(0, f.size));
    const sentBytes = link.a.data.reduce(
      (n, c) => n + c.sent.reduce((m, d) => m + d.byteLength, 0),
      0,
    );
    expect(sentBytes).toBeLessThan(45 * MIB);
  });
});
