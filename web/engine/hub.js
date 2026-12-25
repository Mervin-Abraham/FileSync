// A sender that serves several receivers through one link.
//
// Every receiver who opens the link picks a random id and leaves a sealed "join" note for it on the relay.
// The hub answers each one separately: it makes a connection just for that receiver, leaves the offer on that
// receiver's own topic, and waits for the answer there. Each receiver gets its own SenderJob, so each has its own
// progress, can pause or stop on its own, and picks up where it left off if it drops and comes back with the
// same id. Nobody learns who else opened the link.

import { CONNECT_TIMEOUT_S } from "./config";
import { newPeerId, open, seal } from "./invite";
import { SenderJob } from "./sender";
import { SenderLink } from "./session";

// Peers that still take a place: waiting to be let in, connecting, transferring, or lost and expected back.
const ACTIVE = new Set(["waiting", "connecting", "open", "lost"]);
const PEER_ID = /^[0-9a-f]{16}$/;

const DEFAULT_MAX_PEERS = 5;

// What the sender leaves, unsealed, for a receiver whose join note it could not read: the password is wrong.
export const BAD_KEY = "filesync:bad-key";

function parse(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

/** Keep only a short, harmless description of where a receiver says it is. */
function cleanPlace(place) {
  if (!place || typeof place !== "object") return null;
  const lat = Number(place.lat);
  const lon = Number(place.lon);
  if (!(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180)) return null;
  return {
    lat,
    lon,
    city: String(place.city ?? "").slice(0, 60),
    tz: String(place.tz ?? "").slice(0, 60),
  };
}

export class SenderHub {
  /**
   * @param {object} options
   * @param {Uint8Array} options.secret the link's secret (it is also inside every offer)
   * @param {CryptoKey} options.key the key made from the secret and the password
   * @param {Uint8Array} options.channelSecret what the post-quantum handshake mixes in (also from the secret and password)
   * @param {object} options.topics from roomTopics()
   * @param {import("./mailbox").Mailbox} options.mailbox
   * @param {{files: object[], root: string, tier: string}} options.source
   * @param {object|null} options.place where this sender says it is (see places.js), shown to each receiver
   */
  constructor({
    secret,
    key,
    channelSecret,
    topics,
    mailbox,
    source,
    maxPeers = DEFAULT_MAX_PEERS,
    requireApproval = false,
    place = null,
    connectTimeoutMs = CONNECT_TIMEOUT_S * 1000,
    createLink = () => new SenderLink(),
    createJob = (job) => new SenderJob(job),
    onChange = () => undefined,
  }) {
    Object.assign(this, {
      secret,
      key,
      channelSecret,
      topics,
      mailbox,
      source,
      maxPeers,
      requireApproval,
      place,
      connectTimeoutMs,
      createLink,
      createJob,
      onChange,
    });
    this.peers = new Map();
    this.order = 0;
    this.refused = new Set();
    this.closed = false;
    this.stopListening = null;
  }

  start() {
    this.stopListening = this.mailbox.listen(
      this.topics.joinAll,
      (sealed, topic) => void this.onJoin(sealed, topic),
    );
  }

  get list() {
    return [...this.peers.values()].sort((a, b) => a.order - b.order);
  }

  get activeCount() {
    return this.list.filter((peer) => ACTIVE.has(peer.state)).length;
  }

  /** What the screen needs about each receiver: plain data, cheap to build. */
  summaries() {
    return this.list.map((peer) => {
      const job = peer.job;
      const progress = job.progress;
      const done = Math.min(progress.bytesVerified, progress.bytesToMove);
      return {
        id: peer.id,
        order: peer.order,
        name: peer.name,
        place: peer.place,
        state: peer.state,
        phase: job.phase,
        paused: job.paused,
        type: peer.type,
        error: peer.error || job.error?.message || "",
        bytesDone: done,
        bytesToMove: progress.bytesToMove,
        totalBytes: progress.totalBytes,
        speed: progress.rate.bytesPerSecond(Date.now()),
        joinedAt: peer.joinedAt,
      };
    });
  }

  // ---- hearing from receivers ----

  async onJoin(sealed, topic) {
    if (this.closed) return;
    const id = this.topics.peerOf(topic);
    if (!PEER_ID.test(id)) return;
    let note;
    try {
      note = parse(await open(this.key, "join", sealed));
    } catch {
      // Not made with this link and password. Say so once, so the person knocking learns it is the password.
      if (!this.refused.has(id)) {
        this.refused.add(id);
        void this.mailbox.post(this.topics.offer(id), BAD_KEY).catch(() => {});
      }
      return;
    }
    if (!note || this.closed) return;
    const peer = this.peers.get(id);
    if (peer?.lastJoin === sealed) return; // the same note arriving twice
    if (peer) peer.lastJoin = sealed;

    if (peer && (peer.state === "removed" || peer.state === "declined")) {
      return void this.reply(id, { status: peer.state });
    }
    if (peer?.state === "done") return;
    if (!peer || !ACTIVE.has(peer.state)) {
      if (this.activeCount >= this.maxPeers)
        return void this.reply(id, { status: "full", max: this.maxPeers });
    }
    const known = peer ?? this.addPeer(id, note, sealed);
    if (peer) this.refreshProfile(known, note);
    if (
      known.state === "waiting" ||
      (this.requireApproval && !known.approved)
    ) {
      known.state = "waiting";
      this.onChange();
      return void this.reply(id, { status: "pending" });
    }
    void this.connect(known);
  }

  addPeer(id, note, sealed) {
    const job = this.createJob({
      ...this.source,
      onChange: () => this.onChange(),
    });
    const peer = {
      id,
      order: ++this.order,
      job,
      link: null,
      state: "connecting",
      approved: !this.requireApproval,
      attempt: 0,
      timer: null,
      stopAnswer: null,
      type: "unknown",
      error: "",
      joinedAt: Date.now(),
      lastJoin: sealed,
      name: "",
      place: null,
    };
    this.peers.set(id, peer);
    this.refreshProfile(peer, note);
    return peer;
  }

  refreshProfile(peer, note) {
    peer.name = String(note.name ?? "").slice(0, 40);
    peer.place = cleanPlace(note.place);
    peer.job.peerPlace = peer.place;
  }

  /** Leave a sealed reply on the receiver's own topic. */
  async reply(id, message) {
    if (this.closed) return;
    try {
      await this.mailbox.post(
        this.topics.offer(id),
        await seal(this.key, "offer", JSON.stringify(message)),
      );
    } catch {
      /* the relay is unreachable; the receiver will ask again */
    }
  }

  // ---- connecting one receiver ----

  /** Make a connection for this receiver, leave the offer for it, and wait for its answer. */
  async connect(peer) {
    const attempt = ++peer.attempt;
    const stale = () => this.closed || peer.attempt !== attempt;
    this.endAttempt(peer);
    peer.state = "connecting";
    peer.error = "";
    this.onChange();
    const link = this.createLink();
    link.channelSecret = this.channelSecret;
    peer.pending = link;
    link.subscribe((state) => this.onLinkState(peer, link, state, attempt));
    try {
      const blob = await link.createOffer(this.secret);
      if (stale()) return link.close();
      const offerId = newPeerId();
      const answerTopic = this.topics.answer(peer.id);
      peer.stopAnswer = this.mailbox.listen(answerTopic, async (sealed) => {
        if (stale() || peer.answered === offerId) return;
        const message = await open(this.key, "answer", sealed)
          .then(parse)
          .catch(() => null);
        if (
          !message ||
          message.id !== offerId ||
          typeof message.blob !== "string"
        )
          return;
        if (stale() || peer.answered === offerId) return;
        peer.answered = offerId;
        peer.stopAnswer?.();
        peer.stopAnswer = null;
        link.acceptReply(message.blob).catch(() => undefined);
      });
      await this.mailbox.post(
        this.topics.offer(peer.id),
        await seal(
          this.key,
          "offer",
          JSON.stringify({ id: offerId, blob, place: this.place }),
        ),
      );
      if (stale()) return;
      peer.timer = setTimeout(() => {
        if (stale() || link.state === "open") return;
        this.endAttempt(peer);
        link.close();
        peer.state = peer.everOpened ? "lost" : "failed";
        peer.error =
          "Could not connect. They can open the link again to retry.";
        this.onChange();
      }, this.connectTimeoutMs);
    } catch (error) {
      if (stale()) return;
      link.close();
      peer.state = peer.everOpened ? "lost" : "failed";
      peer.error = error?.message ?? String(error);
      this.onChange();
    }
  }

  endAttempt(peer) {
    clearTimeout(peer.timer);
    peer.timer = null;
    peer.stopAnswer?.();
    peer.stopAnswer = null;
    if (peer.pending && peer.pending !== peer.link) peer.pending.close();
    peer.pending = null;
    peer.answered = null;
  }

  onLinkState(peer, link, state, attempt) {
    if (this.closed) return;
    if (state === "open" && peer.attempt === attempt) {
      void this.onOpen(peer, link);
    } else if ((state === "lost" || state === "closed") && peer.link === link) {
      if (peer.state === "open") peer.state = "lost";
      this.onChange();
    }
  }

  async onOpen(peer, link) {
    clearTimeout(peer.timer);
    peer.timer = null;
    peer.stopAnswer?.();
    peer.stopAnswer = null;
    peer.pending = null;
    this.mailbox.clear(this.topics.offer(peer.id));
    this.mailbox.clear(this.topics.answer(peer.id));
    if (peer.link && peer.link !== link) peer.link.close();
    peer.link = link;
    peer.everOpened = true;
    peer.state = "open";
    peer.error = "";
    peer.type = await link.type().catch(() => "unknown");
    if (this.closed || peer.link !== link) return;
    const run = peer.job.attach(link.conn);
    run.then(
      (outcome) => {
        if (peer.link !== link) return;
        peer.state = outcome === "finished" ? "done" : "stopped";
        this.onChange();
      },
      () => undefined, // a lost connection: the receiver comes back through the same link
    );
    // Being let in was already decided before this connection existed, so there is nothing more to wait for.
    peer.job.confirmReady();
    this.onChange();
  }

  // ---- what the sender can do about each receiver ----

  approve(id) {
    const peer = this.peers.get(id);
    if (!peer || peer.state !== "waiting") return;
    peer.approved = true;
    void this.connect(peer);
  }

  decline(id) {
    const peer = this.peers.get(id);
    if (!peer || peer.state !== "waiting") return;
    peer.state = "declined";
    this.onChange();
    void this.reply(id, { status: "declined" });
  }

  /** Stop sending to one receiver and close its connection. It cannot come back with the same id. */
  remove(id) {
    const peer = this.peers.get(id);
    if (!peer || peer.state === "removed") return;
    this.endAttempt(peer);
    if (peer.link && peer.link.state !== "closed") {
      if (
        ["handshake", "waiting", "sending", "idle-sent"].includes(
          peer.job.phase,
        )
      )
        peer.job.stop();
      peer.link.close();
    }
    peer.state = "removed";
    this.onChange();
    void this.reply(id, { status: "removed" });
  }

  setPaused(id, paused) {
    this.peers.get(id)?.job.setPaused(paused);
  }

  stopPeer(id) {
    const peer = this.peers.get(id);
    if (!peer) return;
    peer.job.stop();
    peer.state = "stopped";
    this.onChange();
  }

  /** Close every connection and take everything this sender left on the relay away. */
  close() {
    if (this.closed) return;
    this.closed = true;
    this.stopListening?.();
    for (const peer of this.peers.values()) {
      this.endAttempt(peer);
      peer.link?.close();
      peer.job.detach?.();
      this.mailbox.clear(this.topics.offer(peer.id));
      this.mailbox.clear(this.topics.answer(peer.id));
      this.mailbox.clear(this.topics.join(peer.id));
    }
    for (const id of this.refused) this.mailbox.clear(this.topics.offer(id));
  }
}
