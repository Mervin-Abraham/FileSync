// Flow control for data channels, and the speed meter.
import {
  HIGH_WATER_BYTES,
  LOW_WATER_BYTES,
  SPEED_HISTORY_SECONDS,
  SPEED_WINDOW_MS,
} from "./config";
export class ChannelClosedError extends Error {
  constructor() {
    super("channel closed");
    this.name = "ChannelClosedError";
  }
}
/**
 * Send one frame. Above the high mark this waits until the browser has drained the queue below the
 * low mark, so memory use stays bounded however fast the file is read.
 */
export function sendWithBackpressure(
  channel,
  frame,
  { high = HIGH_WATER_BYTES, low = LOW_WATER_BYTES } = {},
) {
  if (channel.readyState !== "open")
    return Promise.reject(new ChannelClosedError());
  channel.bufferedAmountLowThreshold = low;
  if (channel.bufferedAmount <= high) {
    try {
      channel.send(frame);
    } catch {
      return Promise.reject(new ChannelClosedError());
    }
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      channel.removeEventListener("bufferedamountlow", onLow);
      channel.removeEventListener("close", onClose);
    };
    const onLow = () => {
      cleanup();
      try {
        channel.send(frame);
        resolve();
      } catch {
        reject(new ChannelClosedError());
      }
    };
    const onClose = () => {
      cleanup();
      reject(new ChannelClosedError());
    };
    channel.addEventListener("bufferedamountlow", onLow);
    channel.addEventListener("close", onClose);
  });
}
/** Speed over a sliding window. */
export class RateMeter {
  windowMs;
  samples = [];
  constructor(windowMs = SPEED_WINDOW_MS) {
    this.windowMs = windowMs;
  }
  add(bytes, nowMs) {
    this.samples.push([nowMs, bytes]);
    this.trim(nowMs);
  }
  trim(nowMs) {
    const cutoff = nowMs - this.windowMs;
    let drop = 0;
    while (drop < this.samples.length && this.samples[drop][0] < cutoff) drop++;
    if (drop) this.samples.splice(0, drop);
  }
  bytesPerSecond(nowMs) {
    this.trim(nowMs);
    if (this.samples.length === 0) return 0;
    const total = this.samples.reduce((sum, [, bytes]) => sum + bytes, 0);
    const span = Math.max(
      1000,
      Math.min(this.windowMs, nowMs - this.samples[0][0]),
    );
    return total / (span / 1000);
  }
  etaSeconds(remainingBytes, nowMs) {
    const speed = this.bytesPerSecond(nowMs);
    return speed > 0 ? remainingBytes / speed : null;
  }
}
/** Bytes per second, one value per second, for the speed graph. */
export class SpeedHistory {
  values = [];
  bucketSecond = 0;
  bucketBytes = 0;
  add(bytes, nowMs) {
    const second = Math.floor(nowMs / 1000);
    if (this.bucketSecond === 0) this.bucketSecond = second;
    while (this.bucketSecond < second) {
      this.values.push(this.bucketBytes);
      this.bucketBytes = 0;
      this.bucketSecond++;
    }
    this.bucketBytes += bytes;
    if (this.values.length > SPEED_HISTORY_SECONDS)
      this.values.splice(0, this.values.length - SPEED_HISTORY_SECONDS);
  }
}
