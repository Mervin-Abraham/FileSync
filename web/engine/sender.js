// The sending side of a transfer. A SenderJob outlives connections: if the connection is lost the
// job keeps its state, and attach() runs the protocol again on a new connection, sending only what
// the receiver does not have.
//
// Source file shape: { path, size, mtime (ms), read(start, end) -> Promise<Uint8Array>,
//                      atime?, birth?, times_known? (seconds, from a FileSync manifest) }

import {
  CHUNK_BYTES,
  MAX_FILE_ATTEMPTS,
  MAX_PIECE_ATTEMPTS,
  PIECE_BYTES,
  PREFETCH_PIECES,
  PROTOCOL_VERSION,
  APP_VERSION,
  WINDOW_BYTES,
  WINDOW_PIECES,
} from "./config";
import { Control } from "./control";
import { ChannelClosedError, sendWithBackpressure } from "./flow";
import { encodeFrame, KIND } from "./framing";
import {
  pieceCount,
  pieceLength,
  sha256,
  treeHash,
  treeHashOfRead,
} from "./hash";
import { Progress, STATUS } from "./progress";

export class ConnectionLostError extends Error {
  constructor(message = "Connection lost") {
    super(message);
    this.name = "ConnectionLostError";
  }
}

const TERMINAL = new Set([
  STATUS.DONE,
  STATUS.DONE_EARLIER,
  STATUS.PRESENT,
  STATUS.SKIPPED,
  STATUS.FAILED,
]);

function randomId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export class SenderJob {
  /**
   * @param {{files: object[], root: string, tier: string, onChange?: () => void}} options
   * files must already be in transfer order.
   */
  constructor({ files, root, tier = "full", onChange = () => undefined }) {
    this.files = files;
    this.root = root;
    this.tier = tier;
    this.onChange = onChange;
    this.planId = randomId();
    this.progress = new Progress(files);
    this.phase = "idle"; // idle, handshake, waiting, sending, idle-sent, finished, stopped, failed, lost
    this.error = null;
    this.peer = null;
    this.localPaused = false;
    this.peerPaused = false;
    this.hashes = new Map(); // file -> piece hashes while the file is in progress
    this.pieceAttempts = new Map();
    this.fileAttempts = new Map();
    this.run = null;
    this.pauseWaiters = [];
    this.readyConfirmed = false;
  }

  get paused() {
    return this.localPaused || this.peerPaused;
  }

  setPhase(phase) {
    this.phase = phase;
    this.onChange();
  }

  /** This side is ready to start. Called once the connection is open; the plan goes out when both sides have said so. */
  confirmReady() {
    this.readyConfirmed = true;
    const run = this.run;
    if (!run) return;
    run.control.send({ t: "confirm" }).catch(() => undefined);
    this.maybeStartPlan(run);
  }

  setPaused(paused) {
    if (this.localPaused === paused) return;
    this.localPaused = paused;
    this.progress.log(
      paused ? "You paused the transfer" : "You resumed the transfer",
    );
    this.run?.control
      .send({ t: paused ? "pause" : "resume" })
      .catch(() => undefined);
    if (!this.paused) this.wakePauseWaiters();
    this.onChange();
  }

  stop() {
    const run = this.run;
    if (!run || run.dead) {
      this.finishRun(null, "stopped");
      return;
    }
    run.control.send({ t: "stop" }).catch(() => undefined);
    this.progress.log("You stopped the transfer", "warn");
    this.finishRun(run, "stopped");
  }

  /**
   * Run the protocol on a connection. Resolves with "finished" or "stopped"; rejects with
   * ConnectionLostError if the connection drops (call attach again with a new one).
   */
  attach(conn) {
    this.detach();
    this.readyConfirmed = false;
    this.error = null;
    const control = new Control(conn.control);
    const run = {
      conn,
      control,
      dead: false,
      peerConfirmed: false,
      planSent: false,
      accepted: false,
      idleSent: false,
      queue: [],
      resend: [],
      partial: new Map(),
      unacked: new Map(), // "file:piece" -> bytes
      unackedBytes: 0,
      windowWaiters: [],
      eventWaiters: [],
      roundRobin: 0,
      acceptBuffer: { done: [], present: [], skip: [], partial: [] },
      resolve: () => undefined,
      reject: () => undefined,
    };
    this.run = run;
    const outcome = new Promise((resolve, reject) => {
      run.resolve = resolve;
      run.reject = reject;
    });
    outcome.catch(() => undefined);
    this.progress.dropInFlight();
    this.progress.log("Connected");
    this.setPhase("handshake");

    const lost = () => this.loseRun(run);
    control.onClose = lost;
    conn.data.forEach((channel) => channel.addEventListener("close", lost));
    control.startHeartbeat(lost);
    conn.link?.bindControl(control);

    control.on("hello", (m) => {
      this.peer = m;
      if (m.v !== PROTOCOL_VERSION)
        this.failRun(
          run,
          new Error("The other side runs a different version of FileSync Web"),
        );
    });
    control.on("confirm", () => {
      run.peerConfirmed = true;
      this.maybeStartPlan(run);
    });
    control.on("reject", (m) =>
      this.failRun(
        run,
        new Error(m.reason || "The receiver refused the transfer"),
      ),
    );
    control.on("accept", (m) => this.onAccept(run, m));
    control.on("accept-end", () => this.onAcceptEnd(run));
    control.on("ack", (m) => this.onAck(run, m.items));
    control.on("nack", (m) => this.onNack(run, m.file, m.piece));
    control.on("file-done", (m) => this.onFileDone(run, m.files));
    control.on("file-nack", (m) => this.onFileNack(run, m.file));
    control.on("file-failed", (m) =>
      this.onReceiverFileFailed(run, m.file, m.reason),
    );
    control.on("verify-request", (m) => void this.answerVerify(run, m.files));
    control.on("want", (m) => this.onWant(run, m.files));
    control.on("pause", () => {
      this.peerPaused = true;
      this.progress.log("The receiver paused the transfer");
      this.onChange();
    });
    control.on("resume", () => {
      this.peerPaused = false;
      this.progress.log("The receiver resumed the transfer");
      this.wakePauseWaiters();
      this.onChange();
    });
    control.on("stop", () => {
      this.progress.log("The receiver stopped the transfer", "warn");
      this.finishRun(run, "stopped");
    });
    control.on("finish", () => {
      this.progress.log("Transfer finished");
      this.finishRun(run, "finished");
    });

    control
      .send({
        t: "hello",
        v: PROTOCOL_VERSION,
        app: APP_VERSION,
        role: "sender",
        tier: this.tier,
      })
      .catch(() => lost());
    return outcome;
  }

  detach() {
    const run = this.run;
    if (!run) return;
    run.dead = true;
    run.control.dispose();
    this.wake(run);
    this.wakeWindow(run);
    this.run = null;
  }

  // ---- ending a run ----

  loseRun(run) {
    if (run.dead) return;
    run.dead = true;
    this.progress.dropInFlight();
    this.progress.log("Connection lost", "warn");
    run.control.stopHeartbeat();
    this.wake(run);
    this.wakeWindow(run);
    this.wakePauseWaiters();
    if (this.phase !== "finished" && this.phase !== "stopped")
      this.setPhase("lost");
    run.reject(new ConnectionLostError());
  }

  /** Give up on one file: mark it, log why, and tell the receiver. */
  failFile(run, file, reason) {
    this.progress.setStatus(file, STATUS.FAILED, reason);
    this.progress.log(`${this.files[file].path}: ${reason}`, "error");
    run.control.send({ t: "file-failed", file, reason }).catch(() => undefined);
  }

  failRun(run, error) {
    if (run.dead) return;
    run.dead = true;
    this.error = error;
    this.progress.log(error.message, "error");
    run.control.stopHeartbeat();
    this.wake(run);
    this.wakeWindow(run);
    this.wakePauseWaiters();
    this.setPhase("failed");
    run.reject(error);
  }

  finishRun(run, outcome) {
    if (run) {
      if (run.dead) return;
      run.dead = true;
      run.control.stopHeartbeat();
      this.wake(run);
      this.wakeWindow(run);
      run.resolve(outcome);
    }
    this.wakePauseWaiters();
    this.setPhase(outcome);
  }

  // ---- plan ----

  maybeStartPlan(run) {
    if (run.dead || run.planSent || !this.readyConfirmed || !run.peerConfirmed)
      return;
    run.planSent = true;
    this.setPhase("waiting");
    void this.sendPlan(run).catch((error) => {
      if (!(error instanceof ChannelClosedError)) this.failRun(run, error);
    });
  }

  async sendPlan(run) {
    const { control } = run;
    await control.send({
      t: "plan-start",
      planId: this.planId,
      root: this.root,
      fileCount: this.files.length,
      totalBytes: this.progress.totalBytes,
      tier: this.tier,
    });
    const entries = this.files.map((f, id) => {
      const entry = { id, path: f.path, size: f.size, mtime: f.mtime };
      if (f.atime !== undefined) entry.atime = f.atime;
      if (f.birth !== undefined) entry.birth = f.birth;
      if (f.times_known !== undefined) entry.k = f.times_known;
      return entry;
    });
    await control.sendBatches("plan", "files", entries);
    await control.send({ t: "plan-end" });
    this.progress.log(
      `Sent the list of ${this.files.length.toLocaleString()} files; waiting for the receiver to accept`,
    );
  }

  onAccept(run, m) {
    const buffer = run.acceptBuffer;
    buffer.done.push(...(m.done ?? []));
    buffer.present.push(...(m.present ?? []));
    buffer.skip.push(...(m.skip ?? []));
    buffer.partial.push(...(m.partial ?? []));
  }

  onAcceptEnd(run) {
    const { done, present, skip, partial } = run.acceptBuffer;
    const progress = this.progress;
    progress.log("The receiver accepted the transfer");
    // Whatever the receiver says it holds is the truth; everything else starts again from the receiver's state.
    const doneSet = new Set(done);
    const presentSet = new Set(present);
    const skipMap = new Map(skip);
    const partialMap = new Map(partial.map((p) => [p.file, new Set(p.pieces)]));
    for (let id = 0; id < this.files.length; id++) {
      const status = progress.status[id];
      if (skipMap.has(id)) {
        progress.setStatus(id, STATUS.SKIPPED, skipMap.get(id));
      } else if (doneSet.has(id)) {
        if (status !== STATUS.DONE)
          progress.setStatus(
            id,
            STATUS.DONE_EARLIER,
            "already there, verified earlier",
          );
      } else if (presentSet.has(id)) {
        progress.setStatus(id, STATUS.PRESENT, "already there, not verified");
      } else if (!TERMINAL.has(status) || status === STATUS.FAILED) {
        const have = partialMap.get(id);
        const n = pieceCount(this.files[id].size);
        for (let p = 0; p < n; p++) {
          const len = pieceLength(this.files[id].size, p);
          if (have?.has(p)) progress.pieceVerified(id, p, len);
          else progress.pieceReset(id, p, len);
        }
        if (status === STATUS.FAILED)
          progress.setStatus(id, STATUS.WAITING, "");
        else if (status !== STATUS.WAITING && !have)
          progress.setStatus(id, STATUS.WAITING, "");
        if (have) run.partial.set(id, have);
      }
    }
    run.queue = [];
    for (let id = 0; id < this.files.length; id++) {
      if (!TERMINAL.has(progress.status[id])) run.queue.push(id);
    }
    run.accepted = true;
    this.setPhase("sending");
    void this.mainLoop(run).catch((error) => {
      if (error instanceof ChannelClosedError) this.loseRun(run);
      else if (!run.dead) this.failRun(run, error);
    });
  }

  // ---- the send loop ----

  wake(run) {
    const waiters = run.eventWaiters.splice(0);
    waiters.forEach((resolve) => resolve());
  }

  waitForEvent(run) {
    return new Promise((resolve) => run.eventWaiters.push(resolve));
  }

  wakeWindow(run) {
    run.windowWaiters.splice(0).forEach((resolve) => resolve());
  }

  wakePauseWaiters() {
    this.pauseWaiters.splice(0).forEach((resolve) => resolve());
  }

  async waitUnpaused(run) {
    while (this.paused && !run.dead)
      await new Promise((resolve) => this.pauseWaiters.push(resolve));
  }

  async mainLoop(run) {
    while (!run.dead) {
      await this.waitUnpaused(run);
      if (run.dead) return;
      if (run.resend.length) {
        await this.doResends(run);
        continue;
      }
      const id = run.queue.shift();
      if (id !== undefined) {
        run.idleSent = false;
        await this.sendFile(run, id);
        continue;
      }
      const allSettled =
        this.progress.counts[STATUS.WAITING] +
          this.progress.counts[STATUS.SENDING] +
          this.progress.counts[STATUS.VERIFYING] ===
        0;
      if (allSettled && run.unacked.size === 0 && !run.idleSent) {
        run.idleSent = true;
        this.setPhase("idle-sent");
        await run.control.send({ t: "idle" });
      }
      await this.waitForEvent(run);
    }
  }

  async waitWindow(run, bytes) {
    while (
      !run.dead &&
      run.unacked.size > 0 &&
      (run.unacked.size >= WINDOW_PIECES ||
        run.unackedBytes + bytes > WINDOW_BYTES)
    ) {
      await new Promise((resolve) => run.windowWaiters.push(resolve));
    }
    if (run.dead) throw new ChannelClosedError();
  }

  async loadPiece(id, piece) {
    const file = this.files[id];
    const start = piece * PIECE_BYTES;
    const length = pieceLength(file.size, piece);
    const bytes = await file.read(start, start + length);
    if (bytes.length !== length)
      throw new Error("The file changed while it was being sent");
    const hash = await sha256(bytes);
    let list = this.hashes.get(id);
    if (!list) {
      list = [];
      this.hashes.set(id, list);
    }
    list[piece] = hash;
    return { bytes, hash };
  }

  async sendFile(run, id) {
    const file = this.files[id];
    const progress = this.progress;
    if (progress.status[id] === STATUS.WAITING)
      progress.setStatus(id, STATUS.SENDING);
    const n = pieceCount(file.size);
    const have = run.partial.get(id) ?? new Set();
    const wanted = [];
    for (let p = 0; p < n; p++) if (!have.has(p)) wanted.push(p);
    try {
      const loads = [];
      let next = 0;
      const fill = () => {
        while (loads.length < PREFETCH_PIECES && next < wanted.length) {
          const piece = wanted[next++];
          const promise = this.loadPiece(id, piece).then((data) => ({
            piece,
            ...data,
          }));
          promise.catch(() => undefined);
          loads.push(promise);
        }
      };
      fill();
      while (loads.length) {
        const item = await loads.shift();
        fill();
        await this.waitUnpaused(run);
        if (run.resend.length) await this.doResends(run);
        await this.waitWindow(run, item.bytes.length);
        if (progress.status[id] === STATUS.FAILED) return;
        await this.transmit(run, id, item.piece, item.bytes, item.hash);
      }
      // Pieces the receiver already holds still count towards the whole-file hash.
      const list = this.hashes.get(id) ?? [];
      for (let p = 0; p < n; p++) if (!list[p]) await this.loadPiece(id, p);
      const hash = await treeHash(this.hashes.get(id) ?? []);
      progress.setStatus(id, STATUS.VERIFYING);
      await run.control.send({
        t: "file-end",
        file: id,
        treeHash: hash,
        pieces: n,
      });
    } catch (error) {
      if (error instanceof ChannelClosedError || run.dead) throw error;
      progress.setStatus(id, STATUS.FAILED, error.message);
      progress.log(`${file.path}: ${error.message}`, "error");
      await run.control.send({
        t: "file-failed",
        file: id,
        reason: error.message,
      });
    }
  }

  async transmit(run, id, piece, bytes, hash) {
    const key = `${id}:${piece}`;
    this.progress.pieceInFlight(id, piece);
    if (!run.unacked.has(key)) {
      run.unacked.set(key, bytes.length);
      run.unackedBytes += bytes.length;
    }
    const channel = run.conn.data[run.roundRobin++ % run.conn.data.length];
    for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
      const chunk = bytes.subarray(
        offset,
        Math.min(bytes.length, offset + CHUNK_BYTES),
      );
      await sendWithBackpressure(
        channel,
        encodeFrame(KIND.DATA, id, piece, offset, chunk),
      );
      this.progress.addSpeed(chunk.length);
    }
    await sendWithBackpressure(
      channel,
      encodeFrame(KIND.END, id, piece, bytes.length, hash),
    );
    this.onChange();
  }

  async doResends(run) {
    while (run.resend.length && !run.dead) {
      const { file, piece } = run.resend.shift();
      if (this.progress.status[file] === STATUS.FAILED) continue;
      const { bytes, hash } = await this.loadPiece(file, piece);
      await this.transmit(run, file, piece, bytes, hash);
    }
  }

  // ---- messages from the receiver ----

  onAck(run, items) {
    for (let i = 0; i + 1 < items.length; i += 2) {
      const file = items[i];
      const piece = items[i + 1];
      const key = `${file}:${piece}`;
      const bytes = run.unacked.get(key);
      if (bytes === undefined) continue;
      run.unacked.delete(key);
      run.unackedBytes -= bytes;
      this.progress.pieceVerified(file, piece, bytes);
    }
    this.wakeWindow(run);
    this.wake(run);
    this.onChange();
  }

  onNack(run, file, piece) {
    const key = `${file}:${piece}`;
    const bytes = run.unacked.get(key) ?? 0;
    const attempts = (this.pieceAttempts.get(key) ?? 1) + 1;
    this.pieceAttempts.set(key, attempts);
    this.progress.log(
      `${this.files[file]?.path ?? "file"}: piece ${piece} did not match, sending it again`,
      "warn",
    );
    if (attempts > MAX_PIECE_ATTEMPTS) {
      if (bytes) {
        run.unacked.delete(key);
        run.unackedBytes -= bytes;
      }
      this.failFile(
        run,
        file,
        `piece ${piece} failed verification ${MAX_PIECE_ATTEMPTS} times`,
      );
      this.wakeWindow(run);
    } else {
      run.resend.push({ file, piece });
    }
    this.wake(run);
  }

  onFileDone(run, files) {
    for (const id of files) {
      this.progress.setStatus(id, STATUS.DONE, "verified");
      this.hashes.delete(id);
      run.partial.delete(id);
    }
    this.wake(run);
    this.onChange();
  }

  onFileNack(run, file) {
    const attempts = (this.fileAttempts.get(file) ?? 1) + 1;
    this.fileAttempts.set(file, attempts);
    this.hashes.delete(file);
    run.partial.delete(file);
    const n = pieceCount(this.files[file].size);
    for (let p = 0; p < n; p++) {
      const key = `${file}:${p}`;
      const bytes = run.unacked.get(key);
      if (bytes !== undefined) {
        run.unacked.delete(key);
        run.unackedBytes -= bytes;
      }
    }
    this.progress.resetFile(file);
    if (attempts > MAX_FILE_ATTEMPTS) {
      this.failFile(
        run,
        file,
        `the whole-file check failed ${MAX_FILE_ATTEMPTS} times`,
      );
    } else {
      this.progress.log(
        `${this.files[file].path}: the whole-file check failed, sending the file again`,
        "warn",
      );
      this.progress.setStatus(file, STATUS.WAITING, "");
      run.queue.unshift(file);
      run.idleSent = false;
    }
    this.wakeWindow(run);
    this.wake(run);
  }

  onReceiverFileFailed(run, file, reason) {
    if (!this.files[file]) return;
    const n = pieceCount(this.files[file].size);
    for (let p = 0; p < n; p++) {
      const key = `${file}:${p}`;
      const bytes = run.unacked.get(key);
      if (bytes !== undefined) {
        run.unacked.delete(key);
        run.unackedBytes -= bytes;
      }
    }
    this.progress.setStatus(
      file,
      STATUS.FAILED,
      reason || "the receiver could not save it",
    );
    this.progress.log(
      `${this.files[file].path}: ${reason || "the receiver could not save it"}`,
      "error",
    );
    this.wakeWindow(run);
    this.wake(run);
  }

  onWant(run, files) {
    for (const id of files) {
      if (!this.files[id]) continue;
      this.hashes.delete(id);
      run.partial.delete(id);
      this.progress.resetFile(id);
      this.progress.setStatus(id, STATUS.WAITING, "");
      run.queue.push(id);
    }
    run.idleSent = false;
    this.setPhase("sending");
    this.wake(run);
  }

  async answerVerify(run, files) {
    const items = [];
    for (const id of files) {
      const file = this.files[id];
      if (!file) continue;
      try {
        items.push([id, await treeHashOfRead(file.size, file.read)]);
      } catch {
        items.push([id, ""]);
      }
      if (run.dead) return;
    }
    await run.control
      .sendBatches("verify-hashes", "items", items)
      .catch(() => undefined);
  }
}
