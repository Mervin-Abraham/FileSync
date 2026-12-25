// WebRTC plumbing: builds the connection, produces the link and the reply code, and exposes the
// channels the engine needs. There is no server: the two people swap the link and the reply code.
//
// Channels are "negotiated", so both sides create the same ones with the same ids and no
// "datachannel" event race is possible.

import {
  DATA_CHANNELS,
  ICE_GATHER_TIMEOUT_MS,
  ICE_RESTART_AFTER_MS,
  LINK_SECRET_BYTES,
  STUN_URLS,
} from "./config";
import { loadIceServers } from "./ice";
import { secureConnection } from "./secure-channel";
import { decodeSignal, encodeSignal, SignalError } from "./signal";

function newPeerConnection() {
  return new RTCPeerConnection({ iceServers: [{ urls: STUN_URLS }] });
}

function openChannels(pc) {
  const control = pc.createDataChannel("control", {
    negotiated: true,
    id: 0,
    ordered: true,
  });
  const data = Array.from({ length: DATA_CHANNELS }, (_, i) =>
    pc.createDataChannel(`data${i}`, {
      negotiated: true,
      id: i + 1,
      ordered: true,
    }),
  );
  [control, ...data].forEach((channel) => {
    channel.binaryType = "arraybuffer";
    // The other side may be ready a moment before this one is. Keep what it says until the handshake
    // and then the transfer job take over, so nothing is lost in between (see seal.js and Control).
    channel.earlyMessages = [];
    channel.onmessage = (event) => channel.earlyMessages?.push(event);
  });
  return { control, data };
}

function waitForGathering(pc) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      pc.removeEventListener("icegatheringstatechange", onChange);
      clearTimeout(timer);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === "complete") done();
    };
    const timer = setTimeout(done, ICE_GATHER_TIMEOUT_MS);
    pc.addEventListener("icegatheringstatechange", onChange);
  });
}

function allOpen(channels) {
  return Promise.all(
    channels.map(
      (channel) =>
        new Promise((resolve, reject) => {
          if (channel.readyState === "open") return resolve();
          channel.addEventListener("open", () => resolve(), { once: true });
          channel.addEventListener(
            "close",
            () => reject(new Error("The connection closed before it opened")),
            { once: true },
          );
        }),
    ),
  );
}

/** What the browser says about the path the data takes: "direct" or "relayed" (unknown until open). */
async function connectionType(pc) {
  try {
    const stats = await pc.getStats();
    let pairId = null;
    stats.forEach((report) => {
      if (report.type === "transport" && report.selectedCandidatePairId)
        pairId = report.selectedCandidatePairId;
    });
    let pair = pairId ? stats.get(pairId) : null;
    if (!pair)
      stats.forEach(
        (r) =>
          r.type === "candidate-pair" &&
          r.nominated &&
          r.state === "succeeded" &&
          (pair = r),
      );
    if (!pair) return "unknown";
    const local = stats.get(pair.localCandidateId);
    const remote = stats.get(pair.remoteCandidateId);
    return local?.candidateType === "relay" || remote?.candidateType === "relay"
      ? "relayed"
      : "direct";
  } catch {
    return "unknown";
  }
}

class Link {
  constructor() {
    this.pc = newPeerConnection();
    this.channels = openChannels(this.pc);
    this.state = "new"; // new, waiting-reply, connecting, open, lost, closed
    this.listeners = new Set();
    this.secret = null;
    // What the post-quantum handshake mixes in: made from the link secret and the password (see invite.js).
    this.channelSecret = null;
    this.secured = null;
    this.offerSdp = "";
    this.answerSdp = "";
    this.restartTimer = null;
    this.candidates = { host: 0, srflx: 0, relay: 0 };
    this.pc.addEventListener("icecandidate", (event) => {
      const kind = event.candidate?.type;
      if (kind && kind in this.candidates) this.candidates[kind] += 1;
    });
    this.pc.addEventListener("connectionstatechange", () =>
      this.onConnectionState(),
    );
    this.channels.control.addEventListener("close", () =>
      this.setState("lost"),
    );
  }

  /** What the sender and receiver jobs attach to. */
  get conn() {
    const channels = this.secured ?? this.channels;
    return { control: channels.control, data: channels.data, link: this };
  }

  /** Add the relay servers (when the site has them) to this connection's settings. */
  async useRelay() {
    try {
      this.pc.setConfiguration({ iceServers: await loadIceServers() });
    } catch {
      /* the connection keeps the STUN servers it started with */
    }
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setState(state) {
    if (this.state === "closed" || this.state === state) return;
    this.state = state;
    this.listeners.forEach((l) => l(state));
  }

  onConnectionState() {
    const s = this.pc.connectionState;
    if (s === "connected") {
      clearTimeout(this.restartTimer);
    } else if (s === "disconnected") {
      clearTimeout(this.restartTimer);
      this.restartTimer = setTimeout(
        () => void this.tryIceRestart(),
        ICE_RESTART_AFTER_MS,
      );
    } else if (s === "failed" || s === "closed") {
      this.setState("lost");
    }
  }

  async opened() {
    await allOpen([this.channels.control, ...this.channels.data]);
    try {
      // Nothing is said on any channel until both ends have agreed sealing keys (see seal.js).
      this.secured = await secureConnection(this.channels, {
        initiator: this.isOfferer === true,
        channelSecret: this.channelSecret ?? this.secret,
      });
    } catch (error) {
      this.setState("lost");
      throw error;
    }
    this.setState("open");
  }

  type() {
    return connectionType(this.pc);
  }

  /** What this browser can tell about the connection attempt, for the screen shown while waiting. */
  diagnostics() {
    return {
      connection: this.pc.connectionState,
      ice: this.pc.iceConnectionState,
      gathering: this.pc.iceGatheringState,
      found: { ...this.candidates },
    };
  }

  close() {
    clearTimeout(this.restartTimer);
    this.setState("closed");
    try {
      [this.channels.control, ...this.channels.data].forEach((c) => c.close());
      this.pc.close();
    } catch {
      /* already closed */
    }
  }

  /**
   * ICE restart over the live control channel, for when the network path changes but the channel
   * survives (Wi-Fi to cable, a router restart). The job calls this with its Control.
   */
  bindControl(control) {
    this.control = control;
    control.on(
      "ice-offer",
      (m) => void this.onIceOffer(control, m.sdp).catch(() => undefined),
    );
    control.on(
      "ice-answer",
      (m) =>
        void this.pc
          .setRemoteDescription({ type: "answer", sdp: m.sdp })
          .catch(() => undefined),
    );
  }

  async onIceOffer(control, sdp) {
    await this.useRelay();
    await this.pc.setRemoteDescription({ type: "offer", sdp });
    await this.pc.setLocalDescription(await this.pc.createAnswer());
    await waitForGathering(this.pc);
    await control.send({ t: "ice-answer", sdp: this.pc.localDescription.sdp });
  }

  async tryIceRestart() {
    if (
      !this.isOfferer ||
      !this.control ||
      this.channels.control.readyState !== "open"
    )
      return;
    await this.useRelay();
    await this.pc.setLocalDescription(
      await this.pc.createOffer({ iceRestart: true }),
    );
    await waitForGathering(this.pc);
    await this.control.send({
      t: "ice-offer",
      sdp: this.pc.localDescription.sdp,
    });
  }
}

export class SenderLink extends Link {
  isOfferer = true;

  /** Create the offer. Resolves with the text for the link (everything after the # sign). */
  async createOffer(secret = null) {
    // A reconnect reuses the invitation's secret, so the same link keeps working.
    this.secret =
      secret ?? crypto.getRandomValues(new Uint8Array(LINK_SECRET_BYTES));
    await this.useRelay();
    await this.pc.setLocalDescription(await this.pc.createOffer());
    await waitForGathering(this.pc);
    this.offerSdp = this.pc.localDescription.sdp;
    this.setState("waiting-reply");
    return encodeSignal({ type: "offer", sdp: this.offerSdp }, this.secret);
  }

  /** Apply the reply code from the receiver. */
  async acceptReply(code) {
    const { desc } = await decodeSignal(code);
    if (desc.type !== "answer")
      throw new SignalError(
        "That is a link, not a reply code. Paste the reply code the other person sent back.",
      );
    this.answerSdp = desc.sdp;
    this.setState("connecting");
    await this.pc.setRemoteDescription(desc);
    await this.opened();
  }
}

export class ReceiverLink extends Link {
  /** Take the sender's offer (as opened from the relay) and produce the answer to send back. */
  async acceptOffer(blob) {
    const { desc, secret } = await decodeSignal(blob);
    if (desc.type !== "offer" || !secret)
      throw new SignalError("That is not an invitation from a sender.");
    this.secret = secret;
    this.offerSdp = desc.sdp;
    await this.useRelay();
    await this.pc.setRemoteDescription(desc);
    await this.pc.setLocalDescription(await this.pc.createAnswer());
    await waitForGathering(this.pc);
    this.answerSdp = this.pc.localDescription.sdp;
    this.setState("connecting");
    void this.opened().catch(() => this.setState("lost"));
    return encodeSignal({ type: "answer", sdp: this.answerSdp });
  }
}
