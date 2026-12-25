// A data channel whose every message is sealed with AES-256-GCM under the keys from the post-quantum
// handshake (seal.js). It behaves like the channel it wraps, so Control, the sender and the receiver do
// not know the difference.
//
// Wire format of one message:  kind (1 byte: 1 text, 2 binary)  +  AES-GCM ciphertext and tag.
// The nonce is not sent: it is the channel number plus a counter that both sides keep, so a message that is
// dropped, repeated, reordered or replayed fails to open and ends the link (the channels are ordered and
// reliable, so an honest connection never trips this). The kind and the channel number are authenticated.

import { handshake } from "./seal";

const KIND_TEXT = 1;
const KIND_BINARY = 2;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function nonceFor(channelId, counter) {
  const nonce = new Uint8Array(12);
  const view = new DataView(nonce.buffer);
  view.setUint8(0, channelId);
  view.setUint32(4, Math.floor(counter / 2 ** 32));
  view.setUint32(8, counter >>> 0);
  return nonce;
}

const authData = (channelId, kind) => Uint8Array.of(channelId, kind);

function toBytes(data) {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw new TypeError("A channel can only send text or bytes");
}

class SecureChannel {
  #raw;
  #id;
  #sendKey;
  #receiveKey;
  #sent = 0;
  #received = 0;
  #pending = 0; // plain bytes accepted by send() but not yet handed to the raw channel
  #sendChain = Promise.resolve();
  #receiveChain = Promise.resolve();
  #handler = null;
  #events = new EventTarget();
  #failed = false;

  constructor(raw, { id, sendKey, receiveKey, leftover = [] }) {
    this.#raw = raw;
    this.#id = id;
    this.#sendKey = sendKey;
    this.#receiveKey = receiveKey;
    this.earlyMessages = [];
    this.binaryType = "arraybuffer";
    raw.binaryType = "arraybuffer";
    raw.addEventListener("close", () => this.#emit("close"));
    raw.addEventListener("bufferedamountlow", () => this.#checkLow());
    leftover.forEach((event) => this.#receive(event.data));
    raw.onmessage = (event) => this.#receive(event.data);
  }

  get label() {
    return this.#raw.label;
  }
  get readyState() {
    return this.#failed ? "closed" : this.#raw.readyState;
  }
  get bufferedAmount() {
    return this.#raw.bufferedAmount + this.#pending;
  }
  get bufferedAmountLowThreshold() {
    return this.#raw.bufferedAmountLowThreshold;
  }
  set bufferedAmountLowThreshold(value) {
    this.#raw.bufferedAmountLowThreshold = value;
  }
  set onmessage(handler) {
    this.#handler = handler;
  }
  get onmessage() {
    return this.#handler;
  }

  addEventListener(type, listener, options) {
    this.#events.addEventListener(type, listener, options);
  }
  removeEventListener(type, listener, options) {
    this.#events.removeEventListener(type, listener, options);
  }
  #emit(type) {
    this.#events.dispatchEvent(new Event(type));
  }

  #checkLow() {
    if (this.bufferedAmount <= this.bufferedAmountLowThreshold)
      this.#emit("bufferedamountlow");
  }

  send(data) {
    if (this.readyState !== "open") throw new Error("channel closed");
    const isText = typeof data === "string";
    const plain = isText ? encoder.encode(data) : toBytes(data);
    const kind = isText ? KIND_TEXT : KIND_BINARY;
    const counter = this.#sent++;
    this.#pending += plain.byteLength;
    // Encryption starts at once; only the hand-over to the raw channel waits its turn, to keep the order.
    const sealing = crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: nonceFor(this.#id, counter),
        additionalData: authData(this.#id, kind),
      },
      this.#sendKey,
      plain,
    );
    this.#sendChain = this.#sendChain
      .then(() => sealing)
      .then((cipher) => {
        this.#pending -= plain.byteLength;
        if (this.#raw.readyState === "open") {
          const out = new Uint8Array(1 + cipher.byteLength);
          out[0] = kind;
          out.set(new Uint8Array(cipher), 1);
          this.#raw.send(out.buffer);
        }
        this.#checkLow();
      })
      .catch(() => this.#fail());
  }

  #receive(data) {
    if (this.#failed) return;
    const counter = this.#received++;
    const bytes =
      data instanceof ArrayBuffer ? new Uint8Array(data) : toBytesOrNull(data);
    // Decrypt in parallel, deliver in order.
    const opening =
      bytes &&
      bytes.length >= 17 &&
      (bytes[0] === KIND_TEXT || bytes[0] === KIND_BINARY)
        ? crypto.subtle.decrypt(
            {
              name: "AES-GCM",
              iv: nonceFor(this.#id, counter),
              additionalData: authData(this.#id, bytes[0]),
            },
            this.#receiveKey,
            bytes.subarray(1),
          )
        : Promise.reject(new Error("malformed"));
    opening.catch(() => undefined);
    const kind = bytes?.[0];
    this.#receiveChain = this.#receiveChain
      .then(() => opening)
      .then((plain) => {
        if (this.#failed) return;
        const message = {
          data: kind === KIND_TEXT ? decoder.decode(plain) : plain,
        };
        if (this.#handler) this.#handler(message);
        else this.earlyMessages?.push(message);
      })
      .catch(() => this.#fail());
  }

  /** A message that does not open is never skipped: the link is closed. */
  #fail() {
    if (this.#failed) return;
    this.#failed = true;
    this.#pending = 0;
    try {
      this.#raw.close();
    } catch {
      /* already closed */
    }
    this.#emit("close");
  }

  close() {
    this.#raw.close();
  }
}

function toBytesOrNull(data) {
  try {
    return toBytes(data);
  } catch {
    return null;
  }
}

/**
 * Take the raw channels of a freshly opened connection, run the handshake on the control channel, and
 * return sealed versions of all of them. Channel numbers match the negotiated ids (control 0, data 1..n).
 */
export async function secureConnection(
  { control, data },
  { initiator, channelSecret },
) {
  const { sendKey, receiveKey, leftover } = await handshake(control, {
    initiator,
    channelSecret,
  });
  const dataLeftovers = data.map((channel) => {
    const early = channel.earlyMessages ?? [];
    channel.earlyMessages = null;
    return early;
  });
  return {
    control: new SecureChannel(control, {
      id: 0,
      sendKey,
      receiveKey,
      leftover,
    }),
    data: data.map(
      (channel, i) =>
        new SecureChannel(channel, {
          id: i + 1,
          sendKey,
          receiveKey,
          leftover: dataLeftovers[i],
        }),
    ),
  };
}
