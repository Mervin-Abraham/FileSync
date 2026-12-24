import { describe, expect, it } from "vitest";
import { decodeFrame, encodeFrame, KIND } from "../engine/framing";
import { decodeSignal, encodeSignal, SignalError } from "../engine/signal";
import {
  buildInvite,
  deriveKey,
  open,
  parseInvite,
  roomTopics,
  seal,
} from "../engine/invite";
import { Mailbox } from "../engine/mailbox";
import {
  decodePublish,
  encodeConnect,
  encodePublish,
  encodeSubscribe,
  PacketReader,
} from "../engine/mqtt";
import { fingerprintOf, verificationWords } from "../engine/sas";
import { WORDS } from "../engine/words";
import { Control } from "../engine/control";
import {
  ChannelClosedError,
  RateMeter,
  sendWithBackpressure,
} from "../engine/flow";
import {
  comparePaths,
  planDestinationPaths,
  sanitizePath,
} from "../engine/paths";
import { mergeManifest, parseManifest, recordFromMs } from "../engine/manifest";
import { pieceCount, pieceLength, treeHash, sha256 } from "../engine/hash";
import { Progress, STATUS } from "../engine/progress";
import { channelPair } from "./helpers";

const SDP = (fp) =>
  `v=0\r\na=fingerprint:sha-256 ${fp}\r\na=candidate:1 1 udp 1 1.2.3.4 5000 typ host\r\n`;

describe("framing", () => {
  it("round trips a data frame", () => {
    const payload = Uint8Array.from([1, 2, 3, 4]);
    const frame = decodeFrame(encodeFrame(KIND.DATA, 7, 3, 65536, payload));
    expect(frame).toMatchObject({ kind: 1, file: 7, piece: 3, offset: 65536 });
    expect([...frame.payload]).toEqual([1, 2, 3, 4]);
  });
  it("carries a 32 byte hash in an END frame and allows an empty payload", () => {
    expect(
      decodeFrame(encodeFrame(KIND.END, 0, 0, 0, new Uint8Array(32))).payload
        .length,
    ).toBe(32);
    expect(
      decodeFrame(encodeFrame(KIND.DATA, 0, 0, 0, new Uint8Array(0))).payload
        .length,
    ).toBe(0);
  });
  it("rejects a buffer shorter than the header", () => {
    expect(() => decodeFrame(new ArrayBuffer(12))).toThrow("frame too short");
  });
});

describe("link and reply code", () => {
  const offer = { type: "offer", sdp: SDP("AA:BB") };
  it("round trips an offer with its secret and an answer without one", async () => {
    const secret = Uint8Array.from({ length: 16 }, (_, i) => i);
    const a = await decodeSignal(await encodeSignal(offer, secret));
    expect(a.desc).toEqual(offer);
    expect([...a.secret]).toEqual([...secret]);
    const b = await decodeSignal(
      await encodeSignal({ type: "answer", sdp: SDP("CC:DD") }),
    );
    expect(b.secret).toBeNull();
  });
  it("ignores spaces and line breaks added when pasting", async () => {
    const blob = await encodeSignal(offer, new Uint8Array(16));
    const wrapped = blob.match(/.{1,40}/g).join("\n  ");
    expect((await decodeSignal(wrapped)).desc).toEqual(offer);
  });
  it.each([
    ["truncated", async () => (await encodeSignal(offer)).slice(0, 20)],
    ["empty", async () => ""],
    ["garbage", async () => "!!!not-a-code!!!"],
  ])("a %s code says it is damaged", async (_name, make) => {
    await expect(decodeSignal(await make())).rejects.toThrow(
      new SignalError("Code is damaged or cut short"),
    );
  });
});

describe("verification words", () => {
  it("has 256 distinct words and no word starts another", () => {
    expect(new Set(WORDS).size).toBe(256);
    for (const a of WORDS)
      for (const b of WORDS) if (a !== b) expect(b.startsWith(a)).toBe(false);
  });
  const secret = new Uint8Array(16).fill(9);
  it("is the same on both sides and has 8 words", async () => {
    const one = await verificationWords(SDP("AA"), SDP("BB"), secret);
    expect(one).toHaveLength(8);
    expect(await verificationWords(SDP("AA"), SDP("BB"), secret)).toEqual(one);
  });
  it("changes if a fingerprint, the secret, or the order changes", async () => {
    const base = (await verificationWords(SDP("AA"), SDP("BB"), secret)).join(
      " ",
    );
    expect(
      (await verificationWords(SDP("AC"), SDP("BB"), secret)).join(" "),
    ).not.toBe(base);
    expect(
      (await verificationWords(SDP("AA"), SDP("BC"), secret)).join(" "),
    ).not.toBe(base);
    expect(
      (await verificationWords(SDP("AA"), SDP("BB"), new Uint8Array(16))).join(
        " ",
      ),
    ).not.toBe(base);
    expect(
      (await verificationWords(SDP("BB"), SDP("AA"), secret)).join(" "),
    ).not.toBe(base);
  });
  it("needs a fingerprint", () => {
    expect(() => fingerprintOf("v=0\r\n")).toThrow("no fingerprint");
  });
});

describe("flow control", () => {
  it("sends at once below the high mark", async () => {
    const [a] = channelPair();
    await sendWithBackpressure(a, new ArrayBuffer(8));
    expect(a.sent).toHaveLength(1);
  });
  it("waits above the high mark and sends once the queue drains", async () => {
    const [a] = channelPair();
    a.bufferedAmount = 100;
    let done = false;
    const p = sendWithBackpressure(a, new ArrayBuffer(8), {
      high: 50,
      low: 10,
    }).then(() => (done = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(done).toBe(false);
    expect(a.sent).toHaveLength(0);
    expect(a.bufferedAmountLowThreshold).toBe(10);
    a.bufferedAmount = 0;
    a.emit("bufferedamountlow");
    await p;
    expect(a.sent).toHaveLength(1);
  });
  it("rejects if the channel closes while waiting, and when already closed", async () => {
    const [a] = channelPair();
    a.bufferedAmount = 100;
    const p = sendWithBackpressure(a, new ArrayBuffer(8), {
      high: 50,
      low: 10,
    });
    a.close();
    await expect(p).rejects.toBeInstanceOf(ChannelClosedError);
    await expect(
      sendWithBackpressure(a, new ArrayBuffer(8)),
    ).rejects.toBeInstanceOf(ChannelClosedError);
  });
});

describe("speed meter", () => {
  it("averages inside the window only, and has no ETA at zero speed", () => {
    const m = new RateMeter(10_000);
    expect(m.etaSeconds(1000, 0)).toBeNull();
    m.add(10_000_000, 1000);
    m.add(10_000_000, 5000);
    expect(m.bytesPerSecond(6000)).toBeCloseTo(4_000_000, -4);
    expect(m.bytesPerSecond(100_000)).toBe(0);
    m.add(8_000_000, 100_000);
    expect(m.etaSeconds(16_000_000, 100_500)).toBeCloseTo(2, 0);
  });
});

describe("path safety", () => {
  const linux = { windows: false, caseInsensitive: false };
  const win = { windows: true, caseInsensitive: true };
  it.each([
    ["", "empty path"],
    ["/etc/passwd", "absolute path"],
    ["C:\\Windows\\x", "absolute path"],
    ["a/../b", "path has an empty, . or .. part"],
    ["a//b", "path has an empty, . or .. part"],
    ["a/b\u0000c", "name has control characters"],
    [".filesync-manifest.json", "name is used by FileSync itself"],
    [".filesync-transfer.json", "name is used by FileSync itself"],
    ["x".repeat(300), "name is too long"],
    [Array(70).fill("d").join("/"), "path is nested too deeply"],
  ])("rejects %j", (raw, reason) => {
    expect(sanitizePath(raw, linux)).toEqual({ ok: false, reason });
  });
  it("rewrites what Windows cannot hold, but only on Windows", () => {
    expect(sanitizePath("a/CON.txt", win)).toMatchObject({
      ok: true,
      path: "a/_CON.txt",
    });
    expect(sanitizePath("a/b?.txt", win)).toMatchObject({
      ok: true,
      path: "a/b_.txt",
    });
    expect(sanitizePath("a/name. ", win)).toMatchObject({
      ok: true,
      path: "a/name",
    });
    expect(sanitizePath("a/CON.txt", linux)).toMatchObject({
      ok: true,
      path: "a/CON.txt",
    });
    expect(sanitizePath("a\\b", linux)).toMatchObject({
      ok: true,
      path: "a_b",
    });
  });
  it("keeps names unique, including names that differ only by case on Windows", () => {
    const { final } = planDestinationPaths(
      ["A/x.txt", "a/X.txt", "a/x.txt"],
      win,
    );
    expect(new Set(final.map((p) => p.toLowerCase())).size).toBe(3);
    const lin = planDestinationPaths(["A/x.txt", "a/X.txt"], linux);
    expect(lin.final).toEqual(["A/x.txt", "a/X.txt"]);
  });
  it("refuses a file placed under a name already used by a file", () => {
    const { final, issues } = planDestinationPaths(["a/b", "a/b/c"], linux);
    expect(final).toEqual(["a/b", null]);
    expect(issues[0].reason).toMatch(/same name as one of its folders/);
  });
  it("orders names with numbers as numbers, folder by folder", () => {
    const sorted = ["s/E10.mkv", "s/E2.mkv", "a/z.txt", "s/E1.mkv"].sort(
      comparePaths,
    );
    expect(sorted).toEqual(["a/z.txt", "s/E1.mkv", "s/E2.mkv", "s/E10.mkv"]);
  });
});

describe("manifest", () => {
  const rec = (mtime) => ({
    size: 1,
    mtime,
    atime: mtime,
    birth: 0,
    times_known: true,
  });
  it("parses the FileSync CLI format and refuses junk", () => {
    const text = JSON.stringify({
      version: 1,
      source: { a: 1 },
      files: {
        "a\\b.txt": {
          size: 3,
          mtime: 10,
          atime: 11,
          birth: 9,
          times_known: false,
        },
      },
    });
    expect(parseManifest(text).files["a/b.txt"]).toEqual({
      size: 3,
      mtime: 10,
      atime: 11,
      birth: 9,
      times_known: false,
    });
    expect(parseManifest("nope")).toBeNull();
    expect(parseManifest(null)).toBeNull();
    expect(
      parseManifest(JSON.stringify({ files: { x: { size: "a" } } })),
    ).toBeNull();
  });
  it("stores whole seconds", () => {
    expect(recordFromMs(5, 1_700_000_000_999)).toEqual({
      size: 5,
      mtime: 1_700_000_000,
      atime: 1_700_000_000,
      birth: 0,
      times_known: true,
    });
  });
  it("merges: saved replace, skipped keep, others stay", () => {
    const existing = {
      version: 1,
      source: {},
      files: { old: rec(1), kept: rec(2), replaced: rec(3) },
    };
    const incoming = {
      replaced: rec(30),
      kept: rec(20),
      fresh: rec(40),
      skippedNew: rec(50),
    };
    const merged = mergeManifest(
      existing,
      incoming,
      new Set(["replaced", "fresh"]),
      new Set(["kept", "skippedNew"]),
    );
    expect(merged.files).toEqual({
      old: rec(1),
      kept: rec(2),
      replaced: rec(30),
      fresh: rec(40),
      skippedNew: rec(50),
    });
  });
});

describe("hashing", () => {
  it("counts pieces and lengths, including empty and exact multiples", () => {
    expect(pieceCount(0, 4)).toBe(0);
    expect(pieceCount(8, 4)).toBe(2);
    expect(pieceCount(9, 4)).toBe(3);
    expect(pieceLength(9, 2, 4)).toBe(1);
  });
  it("tree hash depends on every piece and their order", async () => {
    const a = await sha256(Uint8Array.of(1));
    const b = await sha256(Uint8Array.of(2));
    expect(await treeHash([a, b])).not.toBe(await treeHash([b, a]));
    expect(await treeHash([a, b])).toBe(await treeHash([a, b]));
  });
});

describe("progress", () => {
  it("tracks pieces, settled bytes and the piece map", () => {
    const p = new Progress(
      [
        { path: "a", size: 10 },
        { path: "b", size: 6 },
      ],
      4,
    );
    expect(p.totalPieces).toBe(3 + 2);
    p.setStatus(1, STATUS.PRESENT);
    expect(p.bytesToMove).toBe(10);
    p.pieceInFlight(0, 0);
    p.pieceVerified(0, 0, 4);
    p.pieceVerified(0, 1, 4);
    expect(p.snapshot().bytesDone).toBe(8);
    p.pieceReset(0, 1, 4);
    expect(p.snapshot().bytesDone).toBe(4);
    expect(p.snapshot().counts.present).toBe(1);
    p.setStatus(0, STATUS.FAILED, "x");
    expect(p.bytesToMove).toBe(0);
  });
});

describe("piece ribbon", () => {
  it("is weighted by bytes, so a few big files and many tiny ones both look right", () => {
    const files = [
      { path: "big", size: 4 * 100 },
      ...Array.from({ length: 100 }, (_, i) => ({ path: `t${i}`, size: 1 })),
    ];
    const p = new Progress(files, 4);
    // 100 big pieces hold 400 of 500 bytes; the 100 tiny files hold the last 100 bytes
    for (let piece = 0; piece < 10; piece++) {
      p.pieceInFlight(0, piece);
      p.pieceVerified(0, piece, 4);
    }
    const snap = p.snapshot();
    const filled = Array.from(
      { length: snap.cells.length / 2 },
      (_, c) => snap.cells[c * 2],
    );
    const share = filled.reduce((a, b) => a + b, 0) / filled.length;
    expect(share).toBeCloseTo(40 / 500, 1); // 10% of the pieces of the big file, 8% of all bytes
  });
  it("shows files that need no sending as complete", () => {
    const p = new Progress([{ path: "a", size: 8 }], 4);
    p.setStatus(0, STATUS.PRESENT);
    const snap = p.snapshot();
    expect(
      [...snap.cells].filter((_, i) => i % 2 === 0).every((v) => v === 1),
    ).toBe(true);
  });
});

describe("invitation link", () => {
  const secret = new Uint8Array(16).map((_, i) => i + 1);
  it("builds and parses, with or without a password flag", () => {
    expect(
      parseInvite(buildInvite("https://x.test/app/", secret, false)),
    ).toEqual({ secret, hasPassword: false });
    expect(
      parseInvite(buildInvite("https://x.test/app/#old", secret, true)),
    ).toEqual({ secret, hasPassword: true });
  });
  it("explains a link that is not an invitation or is cut short", () => {
    expect(() => parseInvite("https://x.test/app/")).toThrow(
      "not a FileSync invitation",
    );
    expect(() => parseInvite("https://x.test/app/#r=")).toThrow(
      "not a FileSync invitation",
    );
    expect(() => parseInvite("https://x.test/app/#r=AAAA")).toThrow(
      "damaged or cut short",
    );
  });
  it("keeps the secret out of the meeting place, and gives both sides the same one", async () => {
    const a = await roomTopics(secret);
    const b = await roomTopics(new Uint8Array(secret));
    expect(a).toEqual(b);
    expect(a.offer).not.toContain("AQIDBA");
    expect(a.offer).not.toBe(a.answer);
  });
  it("encrypts so only the right link (and password) can read it", async () => {
    const key = await deriveKey(secret);
    const sealed = await seal(key, "offer", "v=0 secret sdp");
    expect(sealed).not.toContain("secret");
    expect(await open(key, "offer", sealed)).toBe("v=0 secret sdp");
    await expect(
      open(await deriveKey(new Uint8Array(16)), "offer", sealed),
    ).rejects.toThrow("not the right one");
    await expect(open(key, "answer", sealed)).rejects.toThrow(
      "not the right one",
    ); // an offer cannot pass as an answer
    const tampered =
      sealed.slice(0, -2) + (sealed.endsWith("AA") ? "BB" : "AA");
    await expect(open(key, "offer", tampered)).rejects.toThrow(
      "not the right one",
    );
  });
  it("needs the same password on both sides", async () => {
    const sealed = await seal(
      await deriveKey(secret, "swordfish"),
      "offer",
      "hello",
    );
    expect(
      await open(await deriveKey(secret, "swordfish"), "offer", sealed),
    ).toBe("hello");
    await expect(
      open(await deriveKey(secret, "swordfisH"), "offer", sealed),
    ).rejects.toThrow();
    await expect(
      open(await deriveKey(secret), "offer", sealed),
    ).rejects.toThrow();
  }, 60_000);
});

describe("relay messages", () => {
  it("round-trips MQTT packets, split at any point", () => {
    const bytes = encodePublish(
      "filesync-web/abc/offer",
      new TextEncoder().encode("hello"),
      true,
    );
    const reader = new PacketReader();
    const got = [
      ...reader.push(bytes.slice(0, 5)),
      ...reader.push(bytes.slice(5, 9)),
      ...reader.push(bytes.slice(9)),
    ];
    expect(got).toHaveLength(1);
    expect(got[0].flags & 1).toBe(1); // retained
    const { topic, payload } = decodePublish(got[0]);
    expect(topic).toBe("filesync-web/abc/offer");
    expect(new TextDecoder().decode(payload)).toBe("hello");
  });
  it("handles a long message (length needs several bytes)", () => {
    const big = "x".repeat(5000);
    const [packet] = new PacketReader().push(
      encodePublish("t", new TextEncoder().encode(big), false),
    );
    expect(new TextDecoder().decode(decodePublish(packet).payload)).toBe(big);
  });
  it("builds connect and subscribe packets the way brokers expect", () => {
    expect([...encodeConnect("abc", 60).slice(0, 12)]).toEqual([
      0x10, 15, 0, 4, 77, 81, 84, 84, 4, 2, 0, 60,
    ]);
    expect([...encodeSubscribe(1, "a/b")]).toEqual([
      0x82, 8, 0, 1, 0, 3, 97, 47, 98, 0,
    ]);
  });
});

// A stand-in broker that keeps retained messages, like the real ones.
function fakeBrokers(count, { down = [] } = {}) {
  const retained = new Map();
  const subscribers = [];
  const connect = async (url) => {
    const index = Number(url.slice(-1));
    if (down.includes(index)) throw new Error("down");
    const client = {
      onmessage: null,
      onclose: null,
      topics: new Set(),
      subscribe(topic) {
        client.topics.add(topic);
        if (retained.has(topic))
          queueMicrotask(() => client.onmessage?.(topic, retained.get(topic)));
      },
      publish(topic, value, retain) {
        if (retain) value ? retained.set(topic, value) : retained.delete(topic);
        subscribers.forEach(
          (c) =>
            c.topics.has(topic) &&
            queueMicrotask(() => c.onmessage?.(topic, value)),
        );
      },
      close() {},
    };
    subscribers.push(client);
    return client;
  };
  return {
    connect,
    brokers: Array.from({ length: count }, (_, i) => `ws://broker${i}`).map(
      (u, i) => u + i,
    ),
    retained,
  };
}

describe("mailbox", () => {
  it("hands an offer to a receiver who opens the link later, and the answer back", async () => {
    const world = fakeBrokers(3);
    const sender = new Mailbox({
      brokers: world.brokers,
      connect: world.connect,
    });
    await sender.post("room/offer", "OFFER");
    const answers = [];
    sender.listen("room/answer", (t) => answers.push(t));
    const receiver = new Mailbox({
      brokers: world.brokers,
      connect: world.connect,
    });
    const offers = [];
    receiver.listen("room/offer", (t) => offers.push(t));
    await new Promise((r) => setTimeout(r, 20));
    expect(offers).toEqual(["OFFER"]); // once, even though three brokers had it
    await receiver.post("room/answer", "ANSWER");
    await new Promise((r) => setTimeout(r, 20));
    expect(answers).toEqual(["ANSWER"]);
    sender.clear("room/offer");
    expect(world.retained.has("room/offer")).toBe(false);
    sender.close();
    receiver.close();
  });
  it("still works when some brokers are down, and says so when all are", async () => {
    const some = fakeBrokers(3, { down: [0, 1] });
    const box = new Mailbox({ brokers: some.brokers, connect: some.connect });
    await box.post("t", "hi", { timeoutMs: 500 });
    expect(some.retained.get("t")).toBe("hi");
    box.close();
    const none = fakeBrokers(2, { down: [0, 1] });
    const dead = new Mailbox({ brokers: none.brokers, connect: none.connect });
    await expect(dead.post("t", "hi", { timeoutMs: 100 })).rejects.toThrow(
      "Could not reach the relay",
    );
    dead.close();
  });
});

describe("control channel", () => {
  it("does not lose what the other side said before this side was ready", async () => {
    const channel = {
      earlyMessages: [
        { data: JSON.stringify({ t: "confirm" }) },
        { data: JSON.stringify({ t: "hello", v: 1 }) },
      ],
      addEventListener() {},
      removeEventListener() {},
    };
    const control = new Control(channel);
    const got = [];
    control.on("confirm", () => got.push("confirm"));
    control.on("hello", (m) => got.push(`hello ${m.v}`));
    await Promise.resolve();
    expect(got).toEqual(["confirm", "hello 1"]);
    channel.onmessage({ data: JSON.stringify({ t: "confirm" }) }); // and later ones still arrive
    expect(got).toHaveLength(3);
  });
});
