import { describe, expect, it } from "vitest";
import { SenderHub } from "../engine/hub";
import { ReceiverJob } from "../engine/receiver";
import { matchesTopic } from "../engine/mailbox";
import { deriveKey, newPeerId, open, roomTopics, seal } from "../engine/invite";
import { comparePaths } from "../engine/paths";
import { connPair, MemoryDest, pattern, source, waitFor } from "./helpers";

const RULES = { windows: false, caseInsensitive: false };
const secret = Uint8Array.from({ length: 16 }, (_, i) => i + 1);

/** A relay that lives in memory: retained messages, "+" filters, and every listener hears every post. */
class MemoryRelay {
  constructor() {
    this.retained = new Map();
    this.listeners = new Set();
  }
  async connected() {}
  async post(topic, text) {
    this.retained.set(topic, text);
    for (const l of [...this.listeners])
      if (matchesTopic(l.filter, topic))
        queueMicrotask(() => l.fn(text, topic));
  }
  clear(topic) {
    this.retained.delete(topic);
  }
  listen(filter, fn) {
    const entry = { filter, fn };
    this.listeners.add(entry);
    for (const [topic, text] of this.retained)
      if (matchesTopic(filter, topic)) queueMicrotask(() => fn(text, topic));
    return () => this.listeners.delete(entry);
  }
}

/** Stands in for the two WebRTC ends: the "offer" is a token, and "accepting the reply" opens fake channels. */
class FakeSenderLink {
  static all = new Map();
  constructor() {
    this.state = "new";
    this.listeners = new Set();
    this.pair = null;
  }
  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  setState(state) {
    if (this.state === "closed" || this.state === state) return;
    this.state = state;
    this.listeners.forEach((fn) => fn(state));
  }
  async createOffer(secretBytes) {
    this.secret = secretBytes;
    this.token = `offer-${FakeSenderLink.all.size + 1}`;
    FakeSenderLink.all.set(this.token, this);
    this.setState("waiting-reply");
    return this.token;
  }
  async acceptReply() {
    this.pair = connPair();
    this.setState("connecting");
    await Promise.resolve();
    this.setState("open");
  }
  get conn() {
    return { ...this.pair[0], link: this };
  }
  bindControl() {}
  async type() {
    return "direct";
  }
  close() {
    this.setState("closed");
    this.pair?.forEach((end) =>
      [end.control, ...end.data].forEach((c) => c.close()),
    );
  }
}

function setup({ files, hubOptions = {} } = {}) {
  FakeSenderLink.all.clear();
  const relay = new MemoryRelay();
  const changes = { n: 0 };
  return (async () => {
    const key = await deriveKey(secret);
    const topics = await roomTopics(secret);
    const hub = new SenderHub({
      secret,
      key,
      topics,
      mailbox: relay,
      source: { files, root: "Backup", tier: "full" },
      createLink: () => new FakeSenderLink(),
      connectTimeoutMs: 400,
      onChange: () => changes.n++,
      ...hubOptions,
    });
    hub.start();
    return { hub, relay, key, topics, changes };
  })();
}

/** What a receiver's page does, with the fake connection: leave a join note, wait for the offer, answer it. */
async function receiverJoins(
  world,
  { peerId = newPeerId(), place = null } = {},
) {
  const { relay, key, topics } = world;
  const receiver = new ReceiverJob({ rules: RULES, tier: "full" });
  const result = { peerId, receiver, replies: [], dest: new MemoryDest() };
  let used = null;
  relay.listen(topics.offer(peerId), async (sealed) => {
    const message = JSON.parse(await open(key, "offer", sealed));
    result.replies.push(message);
    if (!message.blob || message.id === used) return;
    used = message.id;
    const link = FakeSenderLink.all.get(message.blob);
    await relay.post(
      topics.answer(peerId),
      await seal(
        key,
        "answer",
        JSON.stringify({ id: message.id, blob: "reply" }),
      ),
    );
    await waitFor(() => link.pair, { label: "fake link to open" });
    const run = receiver.attach(link.pair[1]);
    run.catch(() => undefined);
    receiver.confirmReady();
  });
  await relay.post(
    topics.join(peerId),
    await seal(key, "join", JSON.stringify({ place })),
  );
  return result;
}

const makeFiles = (spec) =>
  spec
    .map(([path, size, seed]) => source(path, pattern(size, seed)))
    .sort((a, b) => comparePaths(a.path, b.path));

async function acceptAndFinish(r) {
  await waitFor(() => r.receiver.phase === "review", { label: "review" });
  await r.receiver.accept({ dest: r.dest, overwrite: "rename" });
  await waitFor(() => r.receiver.phase === "finished", { label: "finish" });
}

describe("matching relay topics", () => {
  it("lets + stand for exactly one part", () => {
    expect(matchesTopic("a/join/+", "a/join/x")).toBe(true);
    expect(matchesTopic("a/join/+", "a/join/x/y")).toBe(false);
    expect(matchesTopic("a/join/+", "a/offer/x")).toBe(false);
    expect(matchesTopic("a/offer/x", "a/offer/x")).toBe(true);
  });
});

describe("one link, several receivers", () => {
  const spec = [
    ["a.bin", 300_000, 1],
    ["sub/b.bin", 2_000_000, 2],
  ];

  it("sends the same folder to three receivers at once, each with its own progress", async () => {
    const files = makeFiles(spec);
    const world = await setup({ files });
    const joined = await Promise.all([1, 2, 3].map(() => receiverJoins(world)));
    await Promise.all(joined.map(acceptAndFinish));
    for (const r of joined)
      for (const f of files)
        expect(Buffer.from(r.dest.files.get(`Backup/${f.path}`))).toEqual(
          Buffer.from(await f.read(0, f.size)),
        );
    const summaries = world.hub.summaries();
    expect(summaries).toHaveLength(3);
    expect(summaries.map((s) => s.state)).toEqual(["done", "done", "done"]);
    expect(new Set(summaries.map((s) => s.id)).size).toBe(3);
    world.hub.close();
  });

  it("tells a receiver the sender is full when the limit is reached, and frees the place when one is removed", async () => {
    const files = makeFiles(spec);
    const world = await setup({ files, hubOptions: { maxPeers: 2 } });
    const a = await receiverJoins(world);
    const b = await receiverJoins(world);
    await waitFor(
      () =>
        world.hub.summaries().filter((s) => s.state === "open").length === 2,
    );
    const c = await receiverJoins(world);
    await waitFor(() => c.replies.length > 0, {
      label: "a reply to the third",
    });
    expect(c.replies[0]).toEqual({ status: "full", max: 2 });
    expect(world.hub.summaries()).toHaveLength(2);
    world.hub.remove(a.peerId);
    expect(world.hub.summaries().find((s) => s.id === a.peerId).state).toBe(
      "removed",
    );
    const d = await receiverJoins(world);
    await waitFor(() => world.hub.summaries().length === 3, {
      label: "the new receiver to be let in",
    });
    expect(d.replies.some((m) => m.status === "full")).toBe(false);
    expect(b.replies.some((m) => m.status)).toBe(false);
    world.hub.close();
  });

  it("holds a receiver at the door until the sender approves, and refuses one that is declined", async () => {
    const files = makeFiles(spec);
    const world = await setup({ files, hubOptions: { requireApproval: true } });
    const a = await receiverJoins(world);
    const b = await receiverJoins(world);
    await waitFor(() => a.replies.length && b.replies.length, {
      label: "replies",
    });
    expect(a.replies[0]).toEqual({ status: "pending" });
    expect(world.hub.summaries().map((s) => s.state)).toEqual([
      "waiting",
      "waiting",
    ]);
    expect(FakeSenderLink.all.size).toBe(0); // no connection exists yet, so nothing about them has been exchanged
    world.hub.approve(a.peerId);
    world.hub.decline(b.peerId);
    await acceptAndFinish(a);
    await waitFor(() => b.replies.some((m) => m.status === "declined"), {
      label: "decline",
    });
    expect(b.receiver.phase).toBe("idle");
    world.hub.close();
  });

  it("lets a dropped receiver come back through the same link and carry on", async () => {
    const files = makeFiles([["big.bin", 6_000_000, 7]]);
    const world = await setup({ files });
    const r = await receiverJoins(world);
    await waitFor(() => r.receiver.phase === "review");
    await r.receiver.accept({ dest: r.dest, overwrite: "rename" });
    await waitFor(() => r.receiver.progress.bytesVerified > 0);
    const first = world.hub.list[0].link;
    first.close(); // the connection drops
    await waitFor(() => world.hub.summaries()[0].state === "lost", {
      label: "lost",
    });
    // the receiver's page notices and joins again with the same id (its earlier listener answers the new offer)
    await world.relay.post(
      world.topics.join(r.peerId),
      await seal(world.key, "join", JSON.stringify({ again: Math.random() })),
    );
    await waitFor(() => r.receiver.phase === "finished", {
      label: "finish after reconnecting",
    });
    expect(world.hub.summaries()).toHaveLength(1);
    expect(world.hub.summaries()[0].state).toBe("done");
    world.hub.close();
  });

  it("ignores notes that were not made with this link, and ids that are not ids", async () => {
    const files = makeFiles(spec);
    const world = await setup({ files });
    const otherKey = await deriveKey(new Uint8Array(16).fill(9));
    await world.relay.post(
      world.topics.join(newPeerId()),
      await seal(otherKey, "join", "{}"),
    );
    await world.relay.post(
      world.topics.join("not-an-id"),
      await seal(world.key, "join", "{}"),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(world.hub.summaries()).toHaveLength(0);
    world.hub.close();
  });

  it("gives up on a receiver that never answers, and keeps its place for another try", async () => {
    const files = makeFiles(spec);
    const world = await setup({ files });
    const id = newPeerId();
    await world.relay.post(
      world.topics.join(id),
      await seal(world.key, "join", "{}"),
    );
    await waitFor(() => world.hub.summaries()[0]?.state === "failed", {
      label: "failure",
      timeout: 3000,
    });
    expect(world.hub.summaries()[0].error).toMatch(/open the link again/);
    world.hub.close();
  });

  it("only shows a receiver a place that is a real position", async () => {
    const files = makeFiles(spec);
    const world = await setup({ files });
    await receiverJoins(world, {
      place: { lat: 999, lon: 0, city: "Nowhere", tz: "x" },
    });
    const good = await receiverJoins(world, {
      place: { lat: 52.5, lon: 13.4, city: "Berlin", tz: "Europe/Berlin" },
    });
    await waitFor(() => world.hub.summaries().length === 2);
    const byId = Object.fromEntries(
      world.hub.summaries().map((s) => [s.id, s]),
    );
    expect(byId[good.peerId].place).toEqual({
      lat: 52.5,
      lon: 13.4,
      city: "Berlin",
      tz: "Europe/Berlin",
    });
    expect(Object.values(byId).filter((s) => s.place === null)).toHaveLength(1);
    world.hub.close();
  });
});
