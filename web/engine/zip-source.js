// A zip file that does not exist anywhere: it is worked out on demand from the files being sent.
//
// To the transfer engine it is one ordinary file with a size and a read(start, end), so everything that
// already works for a file works for it: pieces, checks, and carrying on after an interruption (the same files
// always give byte-for-byte the same zip, so pieces that were kept from an earlier visit still fit).
//
// Nothing is compressed ("stored"): phone photos, videos and archives do not shrink, and it keeps the size
// known before the first byte is sent. Every entry has its checksum in its header (no trailing "data
// descriptors"), the form that Windows, macOS and Linux all open without complaint. The zip64 extensions are
// used only when the archive needs them (4 GiB or more, or 65,535 files or more).
//
// The price: a header carries the file's CRC-32, so each file is read once for the checksum before it is read
// again to send. The checksums are worked out in the background, one file ahead of the sending.

const KIB = 1024;
const CHUNK = 4 * 1024 * KIB;
const LIMIT_32 = 0xffffffff;
const LIMIT_16 = 0xffff;
const encoder = new TextEncoder();

// ---- CRC-32 (the zip checksum), eight bytes per step ----

const TABLES = (() => {
  const tables = Array.from({ length: 8 }, () => new Uint32Array(256));
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    tables[0][n] = c >>> 0;
  }
  for (let n = 0; n < 256; n++)
    for (let t = 1; t < 8; t++) {
      const prev = tables[t - 1][n];
      tables[t][n] = (tables[0][prev & 0xff] ^ (prev >>> 8)) >>> 0;
    }
  return tables;
})();

/** Continue a CRC-32 over `bytes`. Start from 0; the result can be passed back in for the next piece. */
export function crc32(bytes, previous = 0) {
  const [t0, t1, t2, t3, t4, t5, t6, t7] = TABLES;
  let crc = ~previous >>> 0;
  let i = 0;
  const end8 = bytes.length - (bytes.length % 8);
  for (; i < end8; i += 8) {
    const lo =
      (crc ^
        (bytes[i] |
          (bytes[i + 1] << 8) |
          (bytes[i + 2] << 16) |
          (bytes[i + 3] << 24))) >>>
      0;
    crc =
      t7[lo & 0xff] ^
      t6[(lo >>> 8) & 0xff] ^
      t5[(lo >>> 16) & 0xff] ^
      t4[lo >>> 24] ^
      t3[bytes[i + 4]] ^
      t2[bytes[i + 5]] ^
      t1[bytes[i + 6]] ^
      t0[bytes[i + 7]];
  }
  for (; i < bytes.length; i++) crc = t0[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return ~crc >>> 0;
}

// ---- dates ----

/** DOS date and time, in UTC so the same file gives the same bytes whatever time zone this browser is in. */
function dosDateTime(ms) {
  const d = new Date(Math.max(ms, Date.UTC(1980, 0, 1)));
  const date =
    ((Math.min(d.getUTCFullYear(), 2107) - 1980) << 9) |
    ((d.getUTCMonth() + 1) << 5) |
    d.getUTCDate();
  const time =
    (d.getUTCHours() << 11) |
    (d.getUTCMinutes() << 5) |
    (d.getUTCSeconds() >> 1);
  return { date, time };
}

// ---- the archive ----

class Writer {
  constructor(length) {
    this.bytes = new Uint8Array(length);
    this.view = new DataView(this.bytes.buffer);
    this.at = 0;
  }
  u8(v) {
    this.view.setUint8(this.at, v);
    this.at += 1;
  }
  u16(v) {
    this.view.setUint16(this.at, v, true);
    this.at += 2;
  }
  u32(v) {
    this.view.setUint32(this.at, v >>> 0, true);
    this.at += 4;
  }
  u64(v) {
    this.view.setBigUint64(this.at, BigInt(v), true);
    this.at += 8;
  }
  raw(bytes) {
    this.bytes.set(bytes, this.at);
    this.at += bytes.length;
  }
}

export class ZipArchive {
  /**
   * @param {{path: string, size: number, mtime?: number, read(start: number, end: number): Promise<Uint8Array>}[]} files
   * @param {{root?: string, zip64?: boolean}} [options] `root` becomes the folder everything unpacks into;
   *   `zip64` forces the large-archive form (for tests)
   */
  constructor(files, { root = "", zip64 } = {}) {
    this.entries = files.map((file) => {
      const name = encoder.encode(root ? `${root}/${file.path}` : file.path);
      if (name.length > LIMIT_16)
        throw new Error("A file name is too long for a zip");
      return { file, name, size: file.size, mtime: file.mtime ?? 0 };
    });
    this.zip64 =
      zip64 ??
      (this.entries.length >= LIMIT_16 ||
        this.entries.some((e) => e.size >= LIMIT_32) ||
        this.layout(false).total >= LIMIT_32);
    Object.assign(this, this.layout(this.zip64));
    this.mtime = this.entries.reduce((m, e) => Math.max(m, e.mtime), 0);
    this.crcs = new Map();
    this.warming = null;
    this.tail = null;
  }

  /** Where everything sits, worked out from sizes and names alone. */
  layout(zip64) {
    const localExtra = 9 + (zip64 ? 20 : 0);
    const centralExtra = 9 + (zip64 ? 28 : 0);
    let at = 0;
    const offsets = [];
    const dataStarts = [];
    for (const e of this.entries) {
      offsets.push(at);
      at += 30 + e.name.length + localExtra;
      dataStarts.push(at);
      at += e.size;
    }
    const cdOffset = at;
    const cdSize = this.entries.reduce(
      (n, e) => n + 46 + e.name.length + centralExtra,
      0,
    );
    const tailSize = (zip64 ? 56 + 20 : 0) + 22;
    return {
      offsets,
      dataStarts,
      cdOffset,
      cdSize,
      localExtra,
      centralExtra,
      total: cdOffset + cdSize + tailSize,
    };
  }

  get size() {
    return this.total;
  }

  /** The checksum of one file (read once, remembered). */
  crcOf(i) {
    let promise = this.crcs.get(i);
    if (!promise) {
      const { file } = this.entries[i];
      promise = (async () => {
        let crc = 0;
        for (let at = 0; at < file.size; at += CHUNK)
          crc = crc32(
            await file.read(at, Math.min(at + CHUNK, file.size)),
            crc,
          );
        return crc;
      })();
      promise.catch(() => undefined);
      this.crcs.set(i, promise);
    }
    return promise;
  }

  /** Work out every checksum in the background, in order, so the headers are ready by the time they are needed. */
  warm() {
    this.warming ??= (async () => {
      for (let i = 0; i < this.entries.length; i++) await this.crcOf(i);
    })();
    this.warming.catch(() => undefined);
    return this.warming;
  }

  async localHeader(i) {
    const e = this.entries[i];
    const crc = await this.crcOf(i);
    const { date, time } = dosDateTime(e.mtime);
    const w = new Writer(30 + e.name.length + this.localExtra);
    w.u32(0x04034b50);
    w.u16(this.zip64 ? 45 : 20);
    w.u16(0x0800); // names are UTF-8
    w.u16(0); // stored
    w.u16(time);
    w.u16(date);
    w.u32(crc);
    w.u32(this.zip64 ? LIMIT_32 : e.size);
    w.u32(this.zip64 ? LIMIT_32 : e.size);
    w.u16(e.name.length);
    w.u16(this.localExtra);
    w.raw(e.name);
    w.u16(0x5455); // exact modification time
    w.u16(5);
    w.u8(1);
    w.u32(Math.floor(e.mtime / 1000));
    if (this.zip64) {
      w.u16(0x0001);
      w.u16(16);
      w.u64(e.size);
      w.u64(e.size);
    }
    return w.bytes;
  }

  async centralAndEnd() {
    const w = new Writer(this.cdSize + (this.zip64 ? 56 + 20 : 0) + 22);
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i];
      const crc = await this.crcOf(i);
      const { date, time } = dosDateTime(e.mtime);
      w.u32(0x02014b50);
      w.u16((3 << 8) | 45); // made on Unix, format 4.5
      w.u16(this.zip64 ? 45 : 20);
      w.u16(0x0800);
      w.u16(0);
      w.u16(time);
      w.u16(date);
      w.u32(crc);
      w.u32(this.zip64 ? LIMIT_32 : e.size);
      w.u32(this.zip64 ? LIMIT_32 : e.size);
      w.u16(e.name.length);
      w.u16(this.centralExtra);
      w.u16(0); // no comment
      w.u16(0); // disk
      w.u16(0); // text file flag
      w.u32((0o100644 << 16) >>> 0); // an ordinary file, rw-r--r--
      w.u32(this.zip64 ? LIMIT_32 : this.offsets[i]);
      w.raw(e.name);
      w.u16(0x5455);
      w.u16(5);
      w.u8(1);
      w.u32(Math.floor(e.mtime / 1000));
      if (this.zip64) {
        w.u16(0x0001);
        w.u16(24);
        w.u64(e.size);
        w.u64(e.size);
        w.u64(this.offsets[i]);
      }
    }
    const count = this.entries.length;
    if (this.zip64) {
      const recordAt = this.cdOffset + this.cdSize;
      w.u32(0x06064b50);
      w.u64(44);
      w.u16((3 << 8) | 45);
      w.u16(45);
      w.u32(0);
      w.u32(0);
      w.u64(count);
      w.u64(count);
      w.u64(this.cdSize);
      w.u64(this.cdOffset);
      w.u32(0x07064b50);
      w.u32(0);
      w.u64(recordAt);
      w.u32(1);
    }
    w.u32(0x06054b50);
    w.u16(0);
    w.u16(0);
    w.u16(this.zip64 ? LIMIT_16 : count);
    w.u16(this.zip64 ? LIMIT_16 : count);
    w.u32(this.zip64 ? LIMIT_32 : this.cdSize);
    w.u32(this.zip64 ? LIMIT_32 : this.cdOffset);
    w.u16(0);
    return w.bytes;
  }

  /** Bytes `start` up to (not including) `end` of the zip. */
  async read(start, end) {
    end = Math.min(end, this.total);
    const out = new Uint8Array(Math.max(end - start, 0));
    let pos = start;
    while (pos < end) {
      if (pos >= this.cdOffset) {
        this.tail ??= this.centralAndEnd();
        const tail = await this.tail;
        const from = pos - this.cdOffset;
        const part = tail.subarray(from, from + (end - pos));
        out.set(part, pos - start);
        pos += part.length;
        continue;
      }
      const i = this.entryAt(pos);
      if (pos < this.dataStarts[i]) {
        const header = await this.localHeader(i);
        const from = pos - this.offsets[i];
        const part = header.subarray(from, from + (end - pos));
        out.set(part, pos - start);
        pos += part.length;
      } else {
        const e = this.entries[i];
        const dataEnd = this.dataStarts[i] + e.size;
        const upTo = Math.min(end, dataEnd);
        const part = await e.file.read(
          pos - this.dataStarts[i],
          upTo - this.dataStarts[i],
        );
        if (part.length !== upTo - pos)
          throw new Error(`${e.file.path} changed while it was being sent`);
        out.set(part, pos - start);
        pos = upTo;
      }
    }
    return out;
  }

  /** Which entry's header or data holds this position (the last one that starts at or before it). */
  entryAt(pos) {
    let lo = 0;
    let hi = this.offsets.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.offsets[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  /** The zip as one file for the transfer engine. */
  asFile(path) {
    this.warm();
    return {
      path,
      size: this.size,
      mtime: this.mtime,
      read: (start, end) => this.read(start, end),
    };
  }
}

/**
 * Turn a chosen folder or set of files into a source made of one zip, in the shape the controller keeps:
 * `{files, root, tier}`. The zip is named after the folder.
 */
export function zipped({ files, root, tier }) {
  const name = `${(root || "files").replace(/[\\/]/g, "_")}.zip`;
  const archive = new ZipArchive(files, { root });
  return { files: [archive.asFile(name)], root: "", tier };
}
