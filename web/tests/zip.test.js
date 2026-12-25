import { crc32 as nodeCrc32 } from "node:zlib";
import { describe, expect, it } from "vitest";
import { crc32, ZipArchive, zipped } from "../engine/zip-source";
import { ReceiverJob } from "../engine/receiver";
import { SenderJob } from "../engine/sender";
import { connPair, MemoryDest, pattern, source, waitFor } from "./helpers";

const decode = (b) => new TextDecoder().decode(b);

/** A zip reader written separately from the builder, to check its output rather than trust it. */
function readZip(zip) {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = zip.length - 22;
  expect(v.getUint32(eocd, true)).toBe(0x06054b50);
  let count = v.getUint16(eocd + 10, true);
  let cdSize = v.getUint32(eocd + 12, true);
  let cdOffset = v.getUint32(eocd + 16, true);
  let zip64 = false;
  if (cdOffset === 0xffffffff) {
    zip64 = true;
    const locator = eocd - 20;
    expect(v.getUint32(locator, true)).toBe(0x07064b50);
    const record = Number(v.getBigUint64(locator + 8, true));
    expect(v.getUint32(record, true)).toBe(0x06064b50);
    count = Number(v.getBigUint64(record + 32, true));
    cdSize = Number(v.getBigUint64(record + 40, true));
    cdOffset = Number(v.getBigUint64(record + 48, true));
  }
  const entries = [];
  let at = cdOffset;
  for (let i = 0; i < count; i++) {
    expect(v.getUint32(at, true)).toBe(0x02014b50);
    const flags = v.getUint16(at + 8, true);
    const method = v.getUint16(at + 10, true);
    const crc = v.getUint32(at + 16, true);
    let size = v.getUint32(at + 24, true);
    const nameLength = v.getUint16(at + 28, true);
    const extraLength = v.getUint16(at + 30, true);
    let offset = v.getUint32(at + 42, true);
    const name = decode(zip.subarray(at + 46, at + 46 + nameLength));
    let extra = at + 46 + nameLength;
    const extraEnd = extra + extraLength;
    while (extra < extraEnd) {
      const id = v.getUint16(extra, true);
      const length = v.getUint16(extra + 2, true);
      if (id === 0x0001) {
        let p = extra + 4;
        if (size === 0xffffffff) {
          size = Number(v.getBigUint64(p, true));
          p += 16;
        }
        if (offset === 0xffffffff) offset = Number(v.getBigUint64(p, true));
      }
      extra += 4 + length;
    }
    // The local header must agree and be followed by exactly the file's bytes.
    expect(v.getUint32(offset, true)).toBe(0x04034b50);
    const localName = v.getUint16(offset + 26, true);
    const localExtra = v.getUint16(offset + 28, true);
    expect(v.getUint32(offset + 14, true)).toBe(crc);
    const start = offset + 30 + localName + localExtra;
    entries.push({
      name,
      crc,
      size,
      flags,
      method,
      data: zip.subarray(start, start + size),
    });
    at = extraEnd;
  }
  expect(at).toBe(cdOffset + cdSize);
  return { entries, zip64 };
}

const files = () => [
  source("a.txt", pattern(1000, 1), 1_700_000_000_000),
  source("dir/sub/b.bin", pattern(100_000, 2), 1_650_000_000_000),
  source("empty", new Uint8Array(0), 1_600_000_000_000),
  source("naïve — 文件 (1).dat", pattern(77, 3), 1_700_000_005_000),
];

describe("CRC-32", () => {
  it("matches the standard check value and Node's own, in one go or in parts", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
    for (const length of [0, 1, 7, 8, 9, 63, 64, 1000, 65_537]) {
      const data = pattern(length, length + 1);
      expect(crc32(data)).toBe(nodeCrc32(data));
      const mid = Math.floor(length / 3);
      expect(crc32(data.subarray(mid), crc32(data.subarray(0, mid)))).toBe(
        nodeCrc32(data),
      );
    }
  });
});

describe("the zip made from the files being sent", () => {
  for (const zip64 of [false, true]) {
    it(`holds every file byte for byte under the folder name (${zip64 ? "zip64" : "standard"} form)`, async () => {
      const source_ = files();
      const archive = new ZipArchive(source_, { root: "Backup", zip64 });
      const bytes = await archive.read(0, archive.size);
      expect(bytes.length).toBe(archive.size);
      const parsed = readZip(bytes);
      expect(parsed.zip64).toBe(zip64);
      expect(parsed.entries.map((e) => e.name)).toEqual(
        source_.map((f) => `Backup/${f.path}`),
      );
      for (const [i, entry] of parsed.entries.entries()) {
        expect(entry.method).toBe(0);
        expect(entry.flags & 0x0800).toBe(0x0800);
        expect(entry.size).toBe(source_[i].size);
        expect(Buffer.from(entry.data)).toEqual(
          Buffer.from(await source_[i].read(0, source_[i].size)),
        );
        expect(entry.crc).toBe(nodeCrc32(entry.data));
      }
    });
  }

  it("gives the same bytes from any slice, including across headers, data and the final directory", async () => {
    const archive = new ZipArchive(files(), { root: "R" });
    const whole = await archive.read(0, archive.size);
    let seed = 12345;
    const next = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0);
    for (let i = 0; i < 60; i++) {
      const start = next() % archive.size;
      const end = Math.min(archive.size, start + 1 + (next() % 40_000));
      expect(Buffer.from(await archive.read(start, end))).toEqual(
        Buffer.from(whole.subarray(start, end)),
      );
    }
    expect(
      (await archive.read(archive.size - 5, archive.size + 100)).length,
    ).toBe(5);
  });

  it("is identical every time for the same files, which is what lets a stopped transfer carry on", async () => {
    const a = await new ZipArchive(files(), { root: "R" }).read(0, 1e9);
    const b = await new ZipArchive(files(), { root: "R" }).read(0, 1e9);
    expect(Buffer.from(a)).toEqual(Buffer.from(b));
    const other = files();
    other[0] = source("a.txt", pattern(1000, 99), 1_700_000_000_000);
    expect(
      Buffer.from(await new ZipArchive(other, { root: "R" }).read(0, 1e9)),
    ).not.toEqual(Buffer.from(a));
  });

  it("switches to the large-archive form only when it has to", () => {
    const big = {
      path: "huge",
      size: 5 * 1024 ** 3,
      mtime: 0,
      read: async () => new Uint8Array(0),
    };
    expect(new ZipArchive([big]).zip64).toBe(true);
    expect(new ZipArchive(files()).zip64).toBe(false);
    const many = Array.from({ length: 70_000 }, (_, i) => ({
      path: `f${i}`,
      size: 0,
      mtime: 0,
      read: async () => new Uint8Array(0),
    }));
    const t = Date.now();
    const archive = new ZipArchive(many, { root: "R" });
    expect(archive.zip64).toBe(true);
    expect(Date.now() - t).toBeLessThan(3000);
    expect(archive.size).toBeGreaterThan(70_000 * 70);
  });

  it("says so when a file changed under it, instead of sending a damaged zip", async () => {
    const f = source("x.bin", pattern(5000, 1));
    let reads = 0;
    // The checksum pass sees the whole file; by the time it is sent the file has been cut short.
    const archive = new ZipArchive([
      {
        ...f,
        read: async (s, e) =>
          reads++ === 0 ? f.read(s, e) : f.read(s, Math.min(e, 100)),
      },
    ]);
    await expect(archive.read(0, archive.size)).rejects.toThrow(
      /changed while it was being sent/,
    );
  });
});

describe("sending a folder as one zip", () => {
  it("arrives as a single zip whose contents are the original files", async () => {
    const original = files();
    const sourceOfZip = zipped({
      files: original,
      root: "Holiday photos",
      tier: "full",
    });
    expect(sourceOfZip.files).toHaveLength(1);
    expect(sourceOfZip.files[0].path).toBe("Holiday photos.zip");
    const sender = new SenderJob({ ...sourceOfZip });
    const receiver = new ReceiverJob({
      rules: { windows: false, caseInsensitive: false },
      tier: "full",
    });
    const dest = new MemoryDest();
    const [a, b] = connPair();
    sender.attach(a).catch(() => undefined);
    receiver.attach(b).catch(() => undefined);
    sender.confirmReady();
    receiver.confirmReady();
    await waitFor(() => receiver.phase === "review", { label: "review" });
    expect(receiver.review.fileCount).toBe(1);
    await receiver.accept({ dest, overwrite: "rename" });
    await waitFor(
      () => receiver.phase === "finished" && sender.phase === "finished",
      { label: "finish" },
    );
    const got = dest.files.get("Holiday photos.zip");
    const parsed = readZip(got);
    expect(parsed.entries.map((e) => e.name)).toEqual(
      original.map((f) => `Holiday photos/${f.path}`),
    );
    for (const [i, entry] of parsed.entries.entries())
      expect(Buffer.from(entry.data)).toEqual(
        Buffer.from(await original[i].read(0, original[i].size)),
      );
  });
});
