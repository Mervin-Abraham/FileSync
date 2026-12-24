// Live state of a transfer, shared by the sender and the receiver: one status per file, one state per
// piece, speed, and an event log. The screen reads snapshots of this, a few times a second.

import { EVENT_LOG_MAX, PIECE_BYTES, PIECE_MAP_CELLS } from "./config";
import { RateMeter, SpeedHistory } from "./flow";
import { pieceCount } from "./hash";

export const STATUS = {
  WAITING: 0,
  SENDING: 1, // being transferred (sending, or receiving on the other side)
  VERIFYING: 2, // every piece is across, waiting for the whole-file check
  DONE: 3, // verified
  DONE_EARLIER: 4, // verified in an earlier session
  PRESENT: 5, // already at the destination with the same size, not verified
  SKIPPED: 6,
  FAILED: 7,
};
export const STATUS_COUNT = 8;

export const PIECE = { PENDING: 0, IN_FLIGHT: 1, VERIFIED: 2 };

export class Progress {
  /**
   * @param {{path: string, size: number}[]} files in transfer order
   * @param {number} pieceBytes
   */
  constructor(files, pieceBytes = PIECE_BYTES) {
    this.pieceBytes = pieceBytes;
    this.fileCount = files.length;
    this.paths = files.map((f) => f.path);
    this.sizes = Float64Array.from(files, (f) => f.size);
    this.status = new Uint8Array(files.length);
    this.counts = new Array(STATUS_COUNT).fill(0);
    this.counts[STATUS.WAITING] = files.length;
    this.details = new Map();
    this.pieceStart = new Uint32Array(files.length + 1);
    files.forEach((f, i) => {
      this.pieceStart[i + 1] =
        this.pieceStart[i] + pieceCount(f.size, pieceBytes);
    });
    this.totalPieces = this.pieceStart[files.length];
    this.pieceState = new Uint8Array(this.totalPieces);
    this.totalBytes = this.sizes.reduce((a, b) => a + b, 0);
    // The piece ribbon is weighted by bytes, like the percentage: a cell stands for an equal share of
    // the data, so thousands of tiny photos and a few huge videos both look right.
    this.cellCount = Math.max(1, Math.min(PIECE_MAP_CELLS, this.totalPieces));
    this.cellWidth = this.totalBytes / this.cellCount;
    this.cellTotal = new Float64Array(this.cellCount);
    this.cellVerified = new Float64Array(this.cellCount);
    this.cellInFlight = new Float64Array(this.cellCount);
    this.cellSettled = new Float64Array(this.cellCount); // bytes in files that do not need to move
    this.pieceA = new Float64Array(this.totalPieces); // where each piece starts, in bytes from the very beginning
    this.pieceLen = new Uint32Array(this.totalPieces);
    let offset = 0;
    files.forEach((f, i) => {
      const n = this.pieceStart[i + 1] - this.pieceStart[i];
      for (let p = 0; p < n; p++) {
        const g = this.pieceStart[i] + p;
        this.pieceA[g] = offset + p * pieceBytes;
        this.pieceLen[g] = Math.min(pieceBytes, f.size - p * pieceBytes);
        this.forCells(g, (cell, bytes) => {
          this.cellTotal[cell] += bytes;
        });
      }
      offset += f.size;
    });
    this.settledBytes = 0; // bytes of files that do not need to move (done earlier, present, skipped)
    this.failedBytes = 0;
    this.bytesVerified = 0;
    this.startedAt = 0;
    this.rate = new RateMeter();
    this.history = new SpeedHistory();
    this.events = [];
    this.version = 0;
    this.activeFiles = new Set();
  }

  /** A piece may cover part of a cell or several cells: call fn(cell, bytes of the piece inside it). */
  forCells(g, fn) {
    const a = this.pieceA[g];
    const b = a + this.pieceLen[g];
    const w = this.cellWidth;
    if (!(w > 0)) return;
    const last = Math.min(this.cellCount - 1, Math.floor((b - 1e-6) / w));
    for (
      let c = Math.min(this.cellCount - 1, Math.floor(a / w));
      c <= last;
      c++
    ) {
      const overlap = Math.min(b, (c + 1) * w) - Math.max(a, c * w);
      if (overlap > 0) fn(c, overlap);
    }
  }

  global(file, piece) {
    return this.pieceStart[file] + piece;
  }

  touch() {
    this.version++;
  }

  setStatus(file, status, detail) {
    const before = this.status[file];
    if (before !== status) {
      this.counts[before]--;
      this.counts[status]++;
      this.status[file] = status;
      const size = this.sizes[file];
      const wasSettled =
        before === STATUS.DONE_EARLIER ||
        before === STATUS.PRESENT ||
        before === STATUS.SKIPPED;
      const isSettled =
        status === STATUS.DONE_EARLIER ||
        status === STATUS.PRESENT ||
        status === STATUS.SKIPPED;
      if (wasSettled !== isSettled) {
        this.settledBytes += isSettled ? size : -size;
        for (
          let g = this.pieceStart[file];
          g < this.pieceStart[file + 1];
          g++
        ) {
          this.forCells(g, (cell, bytes) => {
            this.cellSettled[cell] += isSettled ? bytes : -bytes;
          });
        }
      }
      if (before === STATUS.FAILED) this.failedBytes -= size;
      if (status === STATUS.FAILED) this.failedBytes += size;
      if (status === STATUS.SENDING || status === STATUS.VERIFYING)
        this.activeFiles.add(file);
      else this.activeFiles.delete(file);
    }
    if (detail === undefined) {
      if (before !== status) this.details.delete(file);
    } else if (detail === "") this.details.delete(file);
    else this.details.set(file, detail);
    this.touch();
  }

  pieceInFlight(file, piece) {
    const g = this.global(file, piece);
    if (this.pieceState[g] !== PIECE.PENDING) return;
    this.pieceState[g] = PIECE.IN_FLIGHT;
    this.forCells(g, (cell, bytes) => {
      this.cellInFlight[cell] += bytes;
    });
    this.touch();
  }

  /** Piece is acknowledged (sender) or checked and written (receiver). */
  pieceVerified(file, piece, bytes, nowMs = Date.now()) {
    const g = this.global(file, piece);
    const state = this.pieceState[g];
    if (state === PIECE.VERIFIED) return false;
    this.forCells(g, (cell, bytes) => {
      if (state === PIECE.IN_FLIGHT) this.cellInFlight[cell] -= bytes;
      this.cellVerified[cell] += bytes;
    });
    this.pieceState[g] = PIECE.VERIFIED;
    this.bytesVerified += bytes;
    if (!this.startedAt) this.startedAt = nowMs;
    this.touch();
    return true;
  }

  /** A piece goes back to "not sent yet" (re-send after a failed check, or after a reconnect). */
  pieceReset(file, piece, bytes) {
    const g = this.global(file, piece);
    const state = this.pieceState[g];
    if (state === PIECE.PENDING) return;
    this.forCells(g, (cell, part) => {
      if (state === PIECE.IN_FLIGHT) this.cellInFlight[cell] -= part;
      else this.cellVerified[cell] -= part;
    });
    if (state !== PIECE.IN_FLIGHT) this.bytesVerified -= bytes;
    this.pieceState[g] = PIECE.PENDING;
    this.touch();
  }

  fileLength(file, piece) {
    return Math.min(
      this.pieceBytes,
      this.sizes[file] - piece * this.pieceBytes,
    );
  }

  resetFile(file) {
    const n = this.pieceStart[file + 1] - this.pieceStart[file];
    for (let p = 0; p < n; p++)
      this.pieceReset(file, p, this.fileLength(file, p));
  }

  filePiecesVerified(file) {
    let done = 0;
    for (let g = this.pieceStart[file]; g < this.pieceStart[file + 1]; g++)
      if (this.pieceState[g] === PIECE.VERIFIED) done++;
    return done;
  }

  /** Forget everything in flight (a connection was lost). Verified pieces stay verified. */
  dropInFlight() {
    for (let g = 0; g < this.totalPieces; g++) {
      if (this.pieceState[g] === PIECE.IN_FLIGHT) {
        this.pieceState[g] = PIECE.PENDING;
        this.forCells(g, (cell, bytes) => {
          this.cellInFlight[cell] -= bytes;
        });
      }
    }
    this.touch();
  }

  addSpeed(bytes, nowMs = Date.now()) {
    this.rate.add(bytes, nowMs);
    this.history.add(bytes, nowMs);
  }

  log(message, level = "info", nowMs = Date.now()) {
    this.events.push({ at: nowMs, level, message });
    if (this.events.length > EVENT_LOG_MAX)
      this.events.splice(0, this.events.length - EVENT_LOG_MAX);
    this.touch();
  }

  get bytesToMove() {
    return Math.max(0, this.totalBytes - this.settledBytes - this.failedBytes);
  }

  row(i) {
    return {
      path: this.paths[i],
      size: this.sizes[i],
      status: this.status[i],
      detail: this.details.get(i) ?? "",
    };
  }

  /** Plain data for the screen. Cheap: nothing here loops over files. */
  snapshot(nowMs = Date.now()) {
    const cells = new Float32Array(this.cellCount * 2);
    for (let c = 0; c < this.cellCount; c++) {
      const total = this.cellTotal[c] - this.cellSettled[c];
      // A cell that holds only files which need no sending counts as complete.
      cells[c * 2] =
        total <= 1e-6 ? 1 : Math.min(1, this.cellVerified[c] / total);
      cells[c * 2 + 1] =
        total <= 1e-6 ? 0 : Math.min(1, this.cellInFlight[c] / total);
    }
    const speed = this.rate.bytesPerSecond(nowMs);
    const remaining = Math.max(0, this.bytesToMove - this.bytesVerified);
    const current = [];
    for (const file of this.activeFiles) {
      if (current.length >= 4) break;
      const n = this.pieceStart[file + 1] - this.pieceStart[file];
      current.push({
        index: file,
        path: this.paths[file],
        size: this.sizes[file],
        pieces: n,
        piecesDone: n ? this.filePiecesVerified(file) : 0,
      });
    }
    return {
      version: this.version,
      fileCount: this.fileCount,
      totalBytes: this.totalBytes,
      bytesToMove: this.bytesToMove,
      bytesDone: Math.min(this.bytesVerified, this.bytesToMove),
      speed,
      etaSeconds: speed > 0 ? remaining / speed : null,
      history: this.history.values.slice(),
      counts: {
        done: this.counts[STATUS.DONE] + this.counts[STATUS.DONE_EARLIER],
        active: this.counts[STATUS.SENDING] + this.counts[STATUS.VERIFYING],
        waiting: this.counts[STATUS.WAITING],
        present: this.counts[STATUS.PRESENT],
        skipped: this.counts[STATUS.SKIPPED],
        failed: this.counts[STATUS.FAILED],
        verified: this.counts[STATUS.DONE],
        earlier: this.counts[STATUS.DONE_EARLIER],
      },
      current,
      cells,
      events: this.events.slice(-60),
      startedAt: this.startedAt,
    };
  }
}
