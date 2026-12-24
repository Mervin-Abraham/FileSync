// A very small MQTT 3.1.1 client over WebSocket: connect, subscribe, publish (retained or not), keep alive.
// Public MQTT brokers are used only as a mailbox for a few hundred bytes of encrypted connection details.
// No file data ever goes through them.

const TYPE = { CONNACK: 0x20, PUBLISH: 0x30, SUBACK: 0x90, PINGRESP: 0xd0 };
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeLength(length) {
  const out = [];
  do {
    let digit = length % 128;
    length = Math.floor(length / 128);
    if (length > 0) digit |= 0x80;
    out.push(digit);
  } while (length > 0);
  return out;
}

function text(value) {
  const bytes = encoder.encode(value);
  return [bytes.length >> 8, bytes.length & 0xff, ...bytes];
}

function packet(first, body) {
  const head = [first, ...encodeLength(body.length)];
  const out = new Uint8Array(head.length + body.length);
  out.set(head);
  out.set(body, head.length);
  return out;
}

export function encodeConnect(clientId, keepAliveSeconds) {
  return packet(
    0x10,
    Uint8Array.from([
      ...text("MQTT"),
      4, // protocol level 3.1.1
      0x02, // clean session
      keepAliveSeconds >> 8,
      keepAliveSeconds & 0xff,
      ...text(clientId),
    ]),
  );
}

export function encodeSubscribe(packetId, topic) {
  return packet(
    0x82,
    Uint8Array.from([packetId >> 8, packetId & 0xff, ...text(topic), 0]),
  );
}

export function encodePublish(topic, payload, retain) {
  const t = text(topic);
  const body = new Uint8Array(t.length + payload.length);
  body.set(t);
  body.set(payload, t.length);
  return packet(0x30 | (retain ? 1 : 0), body);
}

export const PING = Uint8Array.from([0xc0, 0x00]);

/** Collects bytes as they arrive and hands back whole packets: { type, flags, body }. */
export class PacketReader {
  constructor() {
    this.buffer = new Uint8Array(0);
  }

  push(bytes) {
    const joined = new Uint8Array(this.buffer.length + bytes.length);
    joined.set(this.buffer);
    joined.set(bytes, this.buffer.length);
    this.buffer = joined;
    const packets = [];
    for (;;) {
      if (this.buffer.length < 2) break;
      let length = 0;
      let multiplier = 1;
      let i = 1;
      let complete = false;
      for (; i < Math.min(this.buffer.length, 5); i++) {
        length += (this.buffer[i] & 0x7f) * multiplier;
        multiplier *= 128;
        if (!(this.buffer[i] & 0x80)) {
          complete = true;
          i++;
          break;
        }
      }
      if (!complete || this.buffer.length < i + length) break;
      const first = this.buffer[0];
      packets.push({
        type: first & 0xf0,
        flags: first & 0x0f,
        body: this.buffer.slice(i, i + length),
      });
      this.buffer = this.buffer.slice(i + length);
    }
    return packets;
  }
}

export function decodePublish({ flags, body }) {
  const topicLength = (body[0] << 8) | body[1];
  const topic = decoder.decode(body.subarray(2, 2 + topicLength));
  const qos = (flags >> 1) & 3;
  const start = 2 + topicLength + (qos > 0 ? 2 : 0);
  return { topic, payload: body.slice(start) };
}

export class MqttClient {
  /** Connects, and resolves once the broker has accepted us. */
  static open(
    url,
    { timeoutMs = 8000, WebSocketImpl = globalThis.WebSocket } = {},
  ) {
    return new Promise((resolve, reject) => {
      const client = new MqttClient();
      const ws = new WebSocketImpl(url, "mqtt");
      client.ws = ws;
      ws.binaryType = "arraybuffer";
      const timer = setTimeout(() => {
        reject(new Error("The relay did not answer"));
        ws.close();
      }, timeoutMs);
      let accepted = false;
      ws.onopen = () =>
        ws.send(
          encodeConnect(`fsw${Math.random().toString(16).slice(2, 12)}`, 60),
        );
      ws.onmessage = (event) => {
        for (const p of client.reader.push(new Uint8Array(event.data))) {
          if (p.type === TYPE.CONNACK && !accepted) {
            if (p.body[1] !== 0) {
              clearTimeout(timer);
              return reject(new Error("The relay refused the connection"));
            }
            accepted = true;
            clearTimeout(timer);
            client.keepAlive = setInterval(() => client.send(PING), 25_000);
            resolve(client);
          } else if (p.type === TYPE.PUBLISH) {
            const { topic, payload } = decodePublish(p);
            client.onmessage?.(topic, decoder.decode(payload));
          }
        }
      };
      ws.onerror = () => {
        clearTimeout(timer);
        if (!accepted) reject(new Error("Could not reach the relay"));
      };
      ws.onclose = () => {
        clearTimeout(timer);
        clearInterval(client.keepAlive);
        client.closed = true;
        if (!accepted) reject(new Error("Could not reach the relay"));
        client.onclose?.();
      };
    });
  }

  constructor() {
    this.reader = new PacketReader();
    this.nextId = 1;
    this.closed = false;
    this.onmessage = null;
    this.onclose = null;
  }

  send(bytes) {
    if (!this.closed && this.ws.readyState === 1) this.ws.send(bytes);
  }

  subscribe(topic) {
    this.send(encodeSubscribe(this.nextId++, topic));
  }

  /** An empty text with retain removes whatever the broker was holding for the topic. */
  publish(topic, value, retain = true) {
    this.send(encodePublish(topic, encoder.encode(value), retain));
  }

  close() {
    clearInterval(this.keepAlive);
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }
}
