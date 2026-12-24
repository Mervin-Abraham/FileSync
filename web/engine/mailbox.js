// A mailbox on public MQTT brokers. Two browsers that share a secret use it to hand each other their
// connection details once, encrypted (see invite.js), so nobody has to copy and paste anything.
// It talks to several brokers at once, so one being down or slow does not stop a transfer starting.

import { RELAY_BROKERS } from "./config";
import { MqttClient } from "./mqtt";

const RETRY_MS = 3000;

/** True when `topic` fits `filter`, where a "+" in the filter stands for any one part (as MQTT defines it). */
export function matchesTopic(filter, topic) {
  if (!filter.includes("+")) return filter === topic;
  const want = filter.split("/");
  const have = topic.split("/");
  return (
    want.length === have.length &&
    want.every((part, i) => part === "+" || part === have[i])
  );
}

export class Mailbox {
  /** `connect(url)` resolves to a client; replaced in tests. */
  constructor({
    brokers = RELAY_BROKERS,
    connect = (url) => MqttClient.open(url),
  } = {}) {
    this.brokers = brokers;
    this.connect = connect;
    this.clients = new Map(); // url -> connected client
    this.listeners = new Map(); // topic -> Set(callback)
    this.seen = new Set(); // topic + text, so the same message arriving from two brokers counts once
    this.posted = new Map(); // topic -> text still to be kept on every broker
    this.closed = false;
    this.timers = new Set();
    this.waiters = [];
    this.brokers.forEach((url) => void this.attach(url));
  }

  async attach(url) {
    if (this.closed || this.clients.has(url)) return;
    try {
      const client = await this.connect(url);
      if (this.closed) return client.close();
      this.clients.set(url, client);
      client.onmessage = (topic, value) => this.deliver(topic, value);
      client.onclose = () => {
        this.clients.delete(url);
        this.retryLater(url);
      };
      for (const topic of this.listeners.keys()) client.subscribe(topic);
      for (const [topic, value] of this.posted)
        client.publish(topic, value, true);
      this.waiters.splice(0).forEach((resolve) => resolve());
    } catch {
      this.retryLater(url);
    }
  }

  retryLater(url) {
    if (this.closed) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      void this.attach(url);
    }, RETRY_MS);
    this.timers.add(timer);
  }

  deliver(topic, value) {
    if (!value) return; // a removed message
    const key = `${topic}\n${value}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    for (const [filter, callbacks] of this.listeners) {
      if (matchesTopic(filter, topic))
        callbacks.forEach((callback) => callback(value, topic));
    }
  }

  /** Resolves when at least one broker is connected, or rejects after `timeoutMs`. */
  connected(timeoutMs) {
    if (this.clients.size) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            new Error(
              "Could not reach the relay that connects the two browsers. Check your internet connection and try again.",
            ),
          ),
        timeoutMs,
      );
      this.waiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** Leaves `text` in the topic, on every broker, until it is cleared. */
  async post(topic, text, { timeoutMs = 12_000 } = {}) {
    await this.connected(timeoutMs);
    this.posted.set(topic, text);
    this.clients.forEach((client) => client.publish(topic, text, true));
  }

  clear(topic) {
    this.posted.delete(topic);
    this.clients.forEach((client) => client.publish(topic, "", true));
  }

  /** Calls `callback(text, topic)` for each new message in the topic (a "+" matches any one part), including one left earlier. Returns a stop function. */
  listen(topic, callback) {
    let set = this.listeners.get(topic);
    if (!set) {
      set = new Set();
      this.listeners.set(topic, set);
      this.clients.forEach((client) => client.subscribe(topic));
    }
    set.add(callback);
    return () => set.delete(callback);
  }

  close() {
    this.closed = true;
    this.timers.forEach((timer) => clearTimeout(timer));
    this.clients.forEach((client) => client.close());
    this.clients.clear();
  }
}
