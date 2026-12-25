// The receiving side of a transfer. A ReceiverJob outlives connections like the sender's: after a lost
// connection it keeps what it has verified and tells the sender what is missing.
//
// Destination file system shape (see fs.js and the in-memory one used by the tests):
//   size(path) -> number | null          open(path, size) -> writer { write(position, bytes), close(), abort() }
//   readText(path) -> string | null      writeText(path, text)
//   readPiece(path, start, end) -> Uint8Array      remove(path)
//   kind: "folder" | "downloads"

import {
  ACK_FLUSH_MS,
  APP_VERSION,
  LITE_MAX_FILE_BYTES,
  LITE_MAX_TOTAL_BYTES,
  MANIFEST_NAME,
  MAX_FILES,
  MAX_TOTAL_BYTES,
  PIECE_BYTES,
  PROTOCOL_VERSION,
  RECORD_NAME,
  RECORD_SAVE_INTERVAL_MS,
} from "./config";
import { Control } from "./control";
import { decodeFrame, KIND } from "./framing";
import {
  pieceCount,
  pieceLength,
  sha256,
  treeHash,
  treeHashOfRead,
} from "./hash";
import {
  manifestText,
  mergeManifest,
  parseManifest,
  recordFromMs,
} from "./manifest";
import { planDestinationPaths, sanitizePath, withSuffix } from "./paths";
import { Progress, STATUS } from "./progress";
import { planKeyOf } from "./staging";
import { ConnectionLostError } from "./sender";

const SCAN_CONCURRENCY = 32;

export class ReceiverJob {
  /**
   * @param {{rules: {windows: boolean, caseInsensitive: boolean}, tier: string, onChange?: () => void}} options
   */
  constructor({ rules, tier = "full", onChange = () => undefined }) {
    this.rules = rules;
    this.tier = tier;
    this.onChange = onChange;
    this.phase = "idle"; // idle, handshake, waiting-plan, review, scanning, receiving, idle-review, finished, stopped, failed, lost, refused
    this.error = null;
    this.peer = null;
    this.localPaused = false;
    this.peerPaused = false;
    this.readyConfirmed = false;
    this.incoming = null; // the plan being received
    this.review = null; // what the user is asked to confirm
    this.plan = null; // the accepted plan
    this.progress = null;
    this.dest = null;
    this.overwrite = "rename";
    this.fileState = new Map();
    this.record = { version: 1, files: {} };
    this.recordDirty = false;
    this.run = null;
    this.writtenIds = new Set();
    this.entries = [];
    this.finals = [];
    this.root = "";
    this.verifying = false;
    this.ending = false;
  }

  get paused() {
    return this.localPaused || this.peerPaused;
  }

  setPhase(phase) {
    this.phase = phase;
    this.onChange();
  }

  /** This side is ready to start. Called once the connection is open. */
  confirmReady() {
    this.readyConfirmed = true;
    this.run?.control.send({ t: "confirm" }).catch(() => undefined);
    if (this.phase === "handshake") this.setPhase("waiting-plan");
  }

  setPaused(paused) {
    if (this.localPaused === paused) return;
    this.localPaused = paused;
    this.progress?.log(
      paused ? "You paused the transfer" : "You resumed the transfer",
    );
    this.run?.control
      .send({ t: paused ? "pause" : "resume" })
      .catch(() => undefined);
    this.onChange();
  }

  stop() {
    const run = this.run;
    if (run && !run.dead)
      run.control.send({ t: "stop" }).catch(() => undefined);
    this.progress?.log("You stopped the transfer", "warn");
    void this.endRun(run, "stopped");
  }

  attach(conn) {
    this.detach();
    this.readyConfirmed = false;
    this.error = null;
    const control = new Control(conn.control);
    const run = {
      conn,
      control,
      dead: false,
      assemblies: new Map(),
      ackBuffer: [],
      doneBuffer: [],
      ackTimer: null,
      saveTimer: null,
      senderIdle: false,
      verifyPending: 0,
      resolve: () => undefined,
      reject: () => undefined,
    };
    this.run = run;
    const outcome = new Promise((resolve, reject) => {
      run.resolve = resolve;
      run.reject = reject;
    });
    outcome.catch(() => undefined);
    this.progress?.log("Connected");
    this.setPhase("handshake");

    const lost = () => this.loseRun(run);
    control.onClose = lost;
    conn.data.forEach((channel) => {
      channel.addEventListener("close", lost);
      channel.onmessage = (event) => this.onFrame(run, event.data);
    });
    control.startHeartbeat(lost);
    conn.link?.bindControl(control);
    run.saveTimer = setInterval(
      () => void this.saveRecord(),
      RECORD_SAVE_INTERVAL_MS,
    );

    control.on("hello", (m) => {
      this.peer = m;
      if (m.v !== PROTOCOL_VERSION)
        this.failRun(
          run,
          new Error("The other side runs a different version of FileSync Web"),
        );
    });
    control.on("confirm", () => undefined);
    control.on("plan-start", (m) => this.onPlanStart(m));
    control.on("plan", (m) => this.incoming?.files.push(...m.files));
    control.on(
      "plan-end",
      () => void this.onPlanEnd(run).catch((error) => this.failRun(run, error)),
    );
    control.on("file-end", (m) => this.onFileEnd(run, m));
    control.on("file-failed", (m) => this.onFileFailed(run, m.file, m.reason));
    control.on("idle", () => this.onIdle(run));
    control.on(
      "verify-hashes",
      (m) =>
        void this.onVerifyHashes(run, m.items).catch((error) =>
          this.failRun(run, error),
        ),
    );
    control.on("pause", () => {
      this.peerPaused = true;
      this.progress?.log("The sender paused the transfer");
      this.onChange();
    });
    control.on("resume", () => {
      this.peerPaused = false;
      this.progress?.log("The sender resumed the transfer");
      this.onChange();
    });
    control.on("stop", () => {
      this.progress?.log("The sender stopped the transfer", "warn");
      void this.endRun(run, "stopped");
    });

    control
      .send({
        t: "hello",
        v: PROTOCOL_VERSION,
        app: APP_VERSION,
        role: "receiver",
        tier: this.tier,
      })
      .catch(lost);
    return outcome;
  }

  detach() {
    const run = this.run;
    if (!run) return;
    run.dead = true;
    clearInterval(run.saveTimer);
    clearTimeout(run.ackTimer);
    run.control.dispose();
    this.run = null;
  }

  loseRun(run) {
    if (run.dead) return;
    run.dead = true;
    clearInterval(run.saveTimer);
    clearTimeout(run.ackTimer);
    run.control.stopHeartbeat();
    this.progress?.dropInFlight();
    this.progress?.log("Connection lost", "warn");
    void this.saveRecord();
    if (this.phase !== "finished" && this.phase !== "stopped")
      this.setPhase("lost");
    run.reject(new ConnectionLostError());
  }

  failRun(run, error) {
    if (run.dead) return;
    run.dead = true;
    this.error = error;
    this.progress?.log(error.message, "error");
    clearInterval(run.saveTimer);
    clearTimeout(run.ackTimer);
    run.control.stopHeartbeat();
    void this.saveRecord();
    this.setPhase("failed");
    run.reject(error);
  }

  async endRun(run, outcome) {
    if (run) {
      if (run.dead && this.phase === outcome) return;
      run.dead = true;
      clearInterval(run.saveTimer);
      clearTimeout(run.ackTimer);
      run.control.stopHeartbeat();
    }
    this.ending = true;
    await this.abortWriters();
    await this.saveRecord();
    this.setPhase(outcome);
    run?.resolve(outcome);
  }

  async abortWriters() {
    for (const st of this.fileState.values()) {
      if (st.writerPromise) {
        const promise = st.writerPromise;
        st.writerPromise = null;
        try {
          await (await promise).abort();
        } catch {
          /* nothing to clean */
        }
      }
    }
  }

  // ---- plan and review ----

  onPlanStart(m) {
    this.incoming = {
      planId: m.planId,
      root: m.root ?? "",
      fileCount: m.fileCount,
      totalBytes: m.totalBytes,
      files: [],
    };
  }

  async onPlanEnd(run) {
    const incoming = this.incoming;
    if (!incoming) return;
    if (this.plan && this.plan.planId === incoming.planId && this.dest) {
      // The same transfer, after a reconnect: no need to ask again.
      this.progress.log("Reconnected to the same transfer");
      await this.sendAccept(run);
      return;
    }
    const rootCheck = incoming.root
      ? sanitizePath(incoming.root, this.rules)
      : { ok: true, path: "", notes: [] };
    const problems = [];
    if (!rootCheck.ok)
      problems.push(`The folder name is not safe: ${rootCheck.reason}`);
    if (incoming.files.length !== incoming.fileCount)
      problems.push("The list of files is incomplete");
    if (incoming.fileCount > MAX_FILES)
      problems.push(`Too many files (limit ${MAX_FILES.toLocaleString()})`);
    if (incoming.totalBytes > MAX_TOTAL_BYTES)
      problems.push("The transfer is larger than the limit");
    if (this.tier !== "full") {
      if (
        incoming.totalBytes > LITE_MAX_TOTAL_BYTES ||
        incoming.files.some((f) => f.size > LITE_MAX_FILE_BYTES)
      ) {
        problems.push(
          "This browser can only receive small transfers. Open the link in Chrome or Edge on a computer to receive this.",
        );
      }
    }
    const root = rootCheck.ok ? rootCheck.path : "";
    // Each path is checked on its own first (so "C:\\x" or "/x" are caught before the folder name is
    // put in front of them), then all the survivors are made unique together.
    const checked = incoming.files.map((f) => sanitizePath(f.path, this.rules));
    const candidates = [];
    const origin = [];
    checked.forEach((c, i) => {
      if (c.ok) {
        candidates.push(root ? `${root}/${c.path}` : c.path);
        origin.push(i);
      }
    });
    const planned = planDestinationPaths(candidates, this.rules);
    const final = new Array(incoming.files.length).fill(null);
    planned.final.forEach((path, k) => {
      final[origin[k]] = path;
    });
    const reasons = new Map();
    checked.forEach((c, i) => reasons.set(i, c.ok ? [...c.notes] : [c.reason]));
    planned.issues.forEach((issue) => {
      const i = origin[issue.index];
      reasons
        .get(i)
        .push(
          ...issue.reason
            .split("; ")
            .filter((r) => !reasons.get(i).includes(r)),
        );
    });
    const issues = [];
    incoming.files.forEach((f, i) => {
      const list = reasons.get(i).filter(Boolean);
      if (list.length)
        issues.push({
          index: i,
          original: f.path,
          final: final[i],
          reason: list.join("; "),
        });
    });
    const key = await planKeyOf(root, incoming.files);
    this.review = {
      root,
      key,
      largestBytes: incoming.files.reduce((m, f) => Math.max(m, f.size), 0),
      fileCount: incoming.fileCount,
      totalBytes: incoming.totalBytes,
      issues,
      rejected: final.filter((p) => p === null).length,
      problems,
      sample: incoming.files.slice(0, 8).map((f) => f.path),
    };
    this.pending = { incoming, final, root, key };
    if (problems.length) {
      await run.control.send({ t: "reject", reason: problems[0] });
      this.error = new Error(problems[0]);
      this.setPhase("refused");
      return;
    }
    this.setPhase("review");
  }

  /** The user confirmed the total and chose where to save. */
  async accept({ dest, overwrite = "rename" }) {
    const run = this.run;
    const pending = this.pending;
    if (!run || !pending || this.phase !== "review") return;
    this.dest = dest;
    this.overwrite = overwrite;
    this.setPhase("scanning");
    try {
      const { incoming, final, root, key } = pending;
      this.root = root;
      this.entries = incoming.files;
      this.finals = final;
      const files = incoming.files.map((f, i) => ({
        path: final[i] ?? f.path,
        size: f.size,
      }));
      this.progress = new Progress(files);
      this.progress.log(
        `Accepted ${incoming.fileCount.toLocaleString()} files`,
      );
      this.plan = {
        planId: incoming.planId,
        root,
        fileCount: incoming.fileCount,
        totalBytes: incoming.totalBytes,
      };
      // A destination that can keep progress safe (see staging.js) is told which transfer this is, by what the
      // files are rather than by who sends them, so the same files from a new link continue where they stopped.
      if (dest.begin)
        await dest.begin({
          key,
          root,
          fileCount: incoming.fileCount,
          totalBytes: incoming.totalBytes,
        });
      const text = await dest.readText(RECORD_NAME);
      try {
        const parsed = text ? JSON.parse(text) : null;
        if (parsed && typeof parsed.files === "object")
          this.record = { version: 1, files: parsed.files ?? {} };
      } catch {
        this.record = { version: 1, files: {} };
      }
      await this.classifyFiles(run);
      await this.restorePartials(run);
      await this.sendAccept(run);
    } catch (error) {
      this.failRun(run, error);
    }
  }

  async classifyFiles(run) {
    const progress = this.progress;
    const taken = new Set(this.finals.filter(Boolean));
    let next = 0;
    const worker = async () => {
      while (next < this.entries.length) {
        const i = next++;
        const entry = this.entries[i];
        let path = this.finals[i];
        if (path === null) {
          progress.setStatus(i, STATUS.SKIPPED, "name not allowed");
          continue;
        }
        const existing = await this.dest.size(path);
        if (
          existing === entry.size &&
          this.record.files[path]?.size === entry.size
        ) {
          progress.setStatus(
            i,
            STATUS.DONE_EARLIER,
            "already there, verified earlier",
          );
        } else if (existing === entry.size) {
          progress.setStatus(i, STATUS.PRESENT, "already there, not verified");
        } else if (existing !== null && this.overwrite === "rename") {
          let n = 2;
          let candidate = withSuffix(path, `received ${n}`);
          while (
            taken.has(candidate) ||
            (await this.dest.size(candidate)) !== null
          ) {
            candidate = withSuffix(path, `received ${++n}`);
          }
          taken.add(candidate);
          this.finals[i] = candidate;
          progress.paths[i] = candidate;
          progress.setStatus(
            i,
            STATUS.WAITING,
            `a different file with this name exists, saving as ${candidate.slice(candidate.lastIndexOf("/") + 1)}`,
          );
        }
        if (run.dead) return;
      }
    };
    await Promise.all(Array.from({ length: SCAN_CONCURRENCY }, worker));
  }

  /** Pieces kept from an earlier visit count as received: the sender is told and skips them. */
  async restorePartials(run) {
    if (!this.dest.partialPieces) return;
    let restored = 0;
    for (let i = 0; i < this.entries.length && !run.dead; i++) {
      const path = this.finals[i];
      if (path === null || this.progress.status[i] !== STATUS.WAITING) continue;
      const size = this.entries[i].size;
      const found = await this.dest.partialPieces(path, size);
      if (!found.length) continue;
      const st = this.stateOf(i);
      for (const { piece, hash } of found) {
        st.verified.add(piece);
        st.hashes[piece] = hash;
        this.progress.pieceVerified(i, piece, pieceLength(size, piece));
      }
      restored += found.length;
    }
    if (restored)
      this.progress.log(
        `Found ${restored.toLocaleString()} pieces from an earlier visit, carrying on from there`,
      );
  }

  async sendAccept(run) {
    const progress = this.progress;
    const done = [];
    const present = [];
    const skip = [];
    const partial = [];
    for (let i = 0; i < progress.fileCount; i++) {
      const status = progress.status[i];
      if (status === STATUS.DONE || status === STATUS.DONE_EARLIER)
        done.push(i);
      else if (status === STATUS.PRESENT) present.push(i);
      else if (status === STATUS.SKIPPED)
        skip.push([i, progress.details.get(i) ?? "skipped"]);
      else {
        const st = this.fileState.get(i);
        if (st && st.verified.size)
          partial.push({ file: i, pieces: [...st.verified] });
      }
    }
    await run.control.sendBatches("accept", "done", done);
    await run.control.sendBatches("accept", "present", present);
    await run.control.sendBatches("accept", "skip", skip);
    await run.control.sendBatches("accept", "partial", partial);
    await run.control.send({ t: "accept-end" });
    this.setPhase("receiving");
  }

  // ---- receiving data ----

  stateOf(file) {
    let st = this.fileState.get(file);
    if (!st) {
      st = {
        verified: new Set(),
        hashes: [],
        writerPromise: null,
        chain: Promise.resolve(),
        fileEnd: null,
        attempts: 0,
        finalizing: false,
        done: false,
      };
      this.fileState.set(file, st);
    }
    return st;
  }

  onFrame(run, data) {
    if (run.dead || !this.progress || !(data instanceof ArrayBuffer)) return;
    let frame;
    try {
      frame = decodeFrame(data);
    } catch {
      return;
    }
    const { file, piece } = frame;
    if (file >= this.progress.fileCount) return;
    const status = this.progress.status[file];
    if (
      status !== STATUS.WAITING &&
      status !== STATUS.SENDING &&
      status !== STATUS.VERIFYING
    )
      return;
    const size = this.progress.sizes[file];
    if (piece >= pieceCount(size)) return;
    const key = `${file}:${piece}`;
    if (frame.kind === KIND.DATA) {
      let assembly = run.assemblies.get(key);
      if (!assembly) {
        assembly = { chunks: [], bytes: 0, broken: false };
        run.assemblies.set(key, assembly);
        if (status === STATUS.WAITING)
          this.progress.setStatus(file, STATUS.SENDING);
        this.progress.pieceInFlight(file, piece);
      }
      if (
        frame.offset !== assembly.bytes ||
        assembly.bytes + frame.payload.length > pieceLength(size, piece)
      )
        assembly.broken = true;
      else {
        assembly.chunks.push(frame.payload);
        assembly.bytes += frame.payload.length;
      }
    } else if (frame.kind === KIND.END) {
      const assembly = run.assemblies.get(key);
      run.assemblies.delete(key);
      void this.finishPiece(run, file, piece, assembly, frame.payload).catch(
        (error) => this.fileProblem(run, file, error),
      );
    }
  }

  async finishPiece(run, file, piece, assembly, expectedHash) {
    const size = this.progress.sizes[file];
    const length = pieceLength(size, piece);
    let bytes = null;
    if (assembly && !assembly.broken && assembly.bytes === length) {
      bytes = new Uint8Array(length);
      let at = 0;
      for (const chunk of assembly.chunks) {
        bytes.set(chunk, at);
        at += chunk.length;
      }
    }
    const hash = bytes ? await sha256(bytes) : null;
    const matches =
      hash &&
      hash.length === expectedHash.length &&
      hash.every((b, i) => b === expectedHash[i]);
    if (!bytes || !matches) {
      run.control.send({ t: "nack", file, piece }).catch(() => undefined);
      return;
    }
    const st = this.stateOf(file);
    if (st.done) return;
    st.chain = st.chain.then(async () => {
      if (this.ending) return;
      if (!st.writerPromise)
        st.writerPromise = this.dest.open(this.finals[file], size);
      const writer = await st.writerPromise;
      await writer.write(piece * PIECE_BYTES, bytes, hash);
    });
    await st.chain;
    st.hashes[piece] = hash;
    st.verified.add(piece);
    this.progress.pieceVerified(file, piece, length);
    this.progress.addSpeed(length);
    run.ackBuffer.push(file, piece);
    this.scheduleAck(run);
    await this.maybeCompleteFile(run, file);
    this.onChange();
  }

  scheduleAck(run) {
    if (run.ackTimer) return;
    run.ackTimer = setTimeout(() => this.flush(run), ACK_FLUSH_MS);
  }

  flush(run) {
    run.ackTimer = null;
    if (run.dead) return;
    if (run.ackBuffer.length) {
      const items = run.ackBuffer.splice(0);
      run.control.send({ t: "ack", items }).catch(() => undefined);
    }
    if (run.doneBuffer.length) {
      const files = run.doneBuffer.splice(0);
      run.control.send({ t: "file-done", files }).catch(() => undefined);
    }
  }

  onFileEnd(run, m) {
    if (!this.progress || m.file >= this.progress.fileCount) return;
    const st = this.stateOf(m.file);
    st.fileEnd = m;
    if (this.progress.status[m.file] === STATUS.WAITING)
      this.progress.setStatus(m.file, STATUS.SENDING);
    void this.maybeCompleteFile(run, m.file).catch((error) =>
      this.fileProblem(run, m.file, error),
    );
  }

  async maybeCompleteFile(run, file) {
    const st = this.stateOf(file);
    const size = this.progress.sizes[file];
    const n = pieceCount(size);
    if (
      this.ending ||
      st.done ||
      st.finalizing ||
      !st.fileEnd ||
      st.verified.size < n
    )
      return;
    st.finalizing = true;
    try {
      this.progress.setStatus(file, STATUS.VERIFYING);
      await st.chain;
      const mine = await treeHash(
        Array.from({ length: n }, (_, i) => st.hashes[i]),
      );
      if (mine !== st.fileEnd.treeHash) {
        await this.discardFile(file);
        this.progress.log(
          `${this.progress.paths[file]}: whole-file check failed, asking for it again`,
          "warn",
        );
        this.progress.setStatus(file, STATUS.WAITING, "");
        run.control.send({ t: "file-nack", file }).catch(() => undefined);
        return;
      }
      // Nothing was written this time round for an empty file, or for one whose pieces were all kept from before.
      st.writerPromise ??= this.dest.open(this.finals[file], size);
      const writer = await st.writerPromise;
      st.writerPromise = null;
      await writer.close();
      st.done = true;
      st.hashes = [];
      this.writtenIds.add(file);
      this.record.files[this.finals[file]] = { size, treeHash: mine };
      this.recordDirty = true;
      this.progress.setStatus(file, STATUS.DONE, "verified");
      run.doneBuffer.push(file);
      this.scheduleAck(run);
    } finally {
      st.finalizing = false;
    }
  }

  async discardFile(file) {
    const st = this.stateOf(file);
    const promise = st.writerPromise;
    st.writerPromise = null;
    if (promise) {
      try {
        await (await promise).abort();
      } catch {
        /* nothing to clean */
      }
    }
    st.verified.clear();
    st.hashes = [];
    st.fileEnd = null;
    this.progress.resetFile(file);
  }

  fileProblem(run, file, error) {
    if (run.dead || !this.progress) return;
    const reason = `could not be saved: ${error.message}`;
    this.progress.setStatus(file, STATUS.FAILED, reason);
    this.progress.log(`${this.progress.paths[file]} ${reason}`, "error");
    void this.discardFile(file);
    run.control.send({ t: "file-failed", file, reason }).catch(() => undefined);
  }

  onFileFailed(run, file, reason) {
    if (!this.progress || file >= this.progress.fileCount) return;
    this.progress.setStatus(file, STATUS.FAILED, reason || "failed");
    this.progress.log(
      `${this.progress.paths[file]}: ${reason || "failed"}`,
      "error",
    );
    void this.discardFile(file);
  }

  // ---- finishing ----

  get presentCount() {
    return this.progress ? this.progress.counts[STATUS.PRESENT] : 0;
  }

  onIdle(run) {
    run.senderIdle = true;
    if (this.verifying) return;
    if (this.presentCount > 0) this.setPhase("idle-review");
    else void this.finish().catch((error) => this.failRun(run, error));
  }

  /** Check files that were already at the destination against the sender's copy. */
  verifyPresent() {
    const run = this.run;
    if (!run || run.dead || !this.progress) return;
    const ids = [];
    for (let i = 0; i < this.progress.fileCount; i++)
      if (this.progress.status[i] === STATUS.PRESENT) ids.push(i);
    if (!ids.length) return;
    this.verifying = true;
    run.verifyPending = ids.length;
    this.progress.log(
      `Checking ${ids.length.toLocaleString()} files that were already here`,
    );
    this.setPhase("receiving");
    void run.control
      .sendBatches("verify-request", "files", ids)
      .catch(() => undefined);
  }

  async onVerifyHashes(run, items) {
    const wanted = [];
    for (const [id, theirs] of items) {
      const path = this.finals[id];
      let same = false;
      let known = Boolean(theirs);
      if (known) {
        try {
          const mine = await treeHashOfRead(this.progress.sizes[id], (s, e) =>
            this.dest.readPiece(path, s, e),
          );
          same = mine === theirs;
        } catch {
          known = false;
        }
      }
      if (same) this.progress.setStatus(id, STATUS.DONE, "verified");
      else if (known) {
        this.progress.setStatus(
          id,
          STATUS.WAITING,
          "different from the sender's copy, sending it again",
        );
        wanted.push(id);
      } else
        this.progress.setStatus(id, STATUS.PRESENT, "could not be checked");
      run.verifyPending--;
    }
    if (wanted.length) await run.control.sendBatches("want", "files", wanted);
    if (run.verifyPending <= 0) {
      this.verifying = false;
      if (!wanted.length) {
        if (this.presentCount > 0) this.setPhase("idle-review");
        else await this.finish();
      } else this.setPhase("receiving");
    }
    this.onChange();
  }

  /** Write the date manifest and the progress record, then tell the sender we are done. */
  async finish() {
    const run = this.run;
    if (!run || !this.progress || this.phase === "finished") return;
    await this.abortWriters();
    const incoming = {};
    const written = new Set();
    const skipped = new Set();
    const prefix = this.root ? `${this.root}/` : "";
    this.entries.forEach((entry, i) => {
      const path = this.finals[i];
      if (path === null || !path.startsWith(prefix)) return;
      const key = path.slice(prefix.length);
      const rec = recordFromMs(entry.size, entry.mtime);
      if (entry.atime !== undefined) rec.atime = entry.atime;
      if (entry.birth !== undefined) rec.birth = entry.birth;
      if (entry.k !== undefined) rec.times_known = entry.k;
      incoming[key] = rec;
      const status = this.progress.status[i];
      if (this.writtenIds.has(i)) written.add(key);
      else if (
        status === STATUS.DONE ||
        status === STATUS.DONE_EARLIER ||
        status === STATUS.PRESENT
      )
        skipped.add(key);
    });
    const manifestPath = `${prefix}${MANIFEST_NAME}`;
    try {
      const existing = parseManifest(await this.dest.readText(manifestPath));
      const merged = mergeManifest(existing, incoming, written, skipped);
      await this.dest.writeText(manifestPath, manifestText(merged));
    } catch (error) {
      this.progress.log(
        `Could not update the date manifest: ${error.message}`,
        "error",
      );
    }
    const failed = this.progress.counts[STATUS.FAILED] > 0;
    if (failed) await this.saveRecord();
    else {
      this.recordDirty = false;
      await this.dest.remove(RECORD_NAME).catch(() => undefined);
    }
    this.flush(run);
    await run.control.send({ t: "finish" }).catch(() => undefined);
    this.progress.log("Transfer finished");
    clearInterval(run.saveTimer);
    run.control.stopHeartbeat();
    run.dead = true;
    this.setPhase("finished");
    run.resolve("finished");
  }

  async saveRecord() {
    if (!this.dest || !this.recordDirty) return;
    this.recordDirty = false;
    try {
      await this.dest.writeText(RECORD_NAME, JSON.stringify(this.record));
    } catch {
      this.recordDirty = true;
    }
  }
}
