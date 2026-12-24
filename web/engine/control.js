// The control channel: JSON messages, one handler per message type, plus a heartbeat that notices
// when the other side has silently gone away.

import {
  CONTROL_BATCH_BYTES,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
} from "./config";
import { sendWithBackpressure } from "./flow";

export class Control {
  /** @param {import("./flow").Channel} channel */
  constructor(channel) {
    this.channel = channel;
    this.handlers = new Map();
    this.lastSeen = Date.now();
    this.timer = null;
    this.onClose = null;
    const early = channel.earlyMessages ?? [];
    channel.earlyMessages = null;
    const receive = (event) => {
      this.lastSeen = Date.now();
      if (typeof event.data !== "string") return;
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!message || typeof message.t !== "string") return;
      if (message.t === "ping") {
        this.send({ t: "pong" }).catch(() => undefined);
        return;
      }
      if (message.t === "pong") return;
      this.handlers.get(message.t)?.(message);
    };
    channel.onmessage = receive;
    // Messages that arrived before this existed are handled as soon as the caller has set its handlers.
    queueMicrotask(() => early.forEach(receive));
    this.closeListener = () => this.onClose?.();
    channel.addEventListener("close", this.closeListener);
  }

  on(type, handler) {
    this.handlers.set(type, handler);
  }

  send(message) {
    return sendWithBackpressure(this.channel, JSON.stringify(message));
  }

  /** Send many items as several messages, each under the size limit. */
  async sendBatches(type, key, items, extra = {}) {
    let batch = [];
    let size = 0;
    for (const item of items) {
      const length = JSON.stringify(item).length + 1;
      if (batch.length && size + length > CONTROL_BATCH_BYTES) {
        await this.send({ t: type, ...extra, [key]: batch });
        batch = [];
        size = 0;
      }
      batch.push(item);
      size += length;
    }
    if (batch.length) await this.send({ t: type, ...extra, [key]: batch });
  }

  startHeartbeat(onLost) {
    this.stopHeartbeat();
    this.lastSeen = Date.now();
    this.timer = setInterval(() => {
      if (Date.now() - this.lastSeen > HEARTBEAT_TIMEOUT_MS) {
        this.stopHeartbeat();
        onLost();
        return;
      }
      this.send({ t: "ping" }).catch(() => undefined);
    }, HEARTBEAT_INTERVAL_MS);
  }

  stopHeartbeat() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  dispose() {
    this.stopHeartbeat();
    this.channel.removeEventListener("close", this.closeListener);
    this.channel.onmessage = null;
    this.handlers.clear();
  }
}
