import { describe, expect, it } from "vitest";
import { secureConnection } from "../engine/secure-channel";
import { SenderJob } from "../engine/sender";
import { ReceiverJob } from "../engine/receiver";
import { comparePaths } from "../engine/paths";
import { connPair, MemoryDest, pattern, source, waitFor } from "./helpers";

const secret = (fill) => new Uint8Array(32).fill(fill);

/** Both ends of a raw fake connection, sealed with the same link secret (or different ones). */
async function sealedPair(a = secret(7), b = secret(7)) {
  const [rawA, rawB] = connPair();
  const [sa, sb] = await Promise.allSettled([
    secureConnection(rawA, { initiator: true, channelSecret: a }),
    secureConnection(rawB, { initiator: false, channelSecret: b }),
  ]);
  return { rawA, rawB, sa, sb };
}

const next = (channel) =>
  new Promise((resolve) => {
    channel.onmessage = (event) => resolve(event.data);
  });

describe("the post-quantum sealed connection", () => {
  it("carries text and bytes in both directions on every channel", async () => {
    const { sa, sb } = await sealedPair();
    expect(sa.status).toBe("fulfilled");
    const [a, b] = [sa.value, sb.value];
    const gotText = next(b.control);
    a.control.send(JSON.stringify({ t: "hello", n: "café ✓" }));
    expect(JSON.parse(await gotText)).toEqual({ t: "hello", n: "café ✓" });
    for (let i = 0; i < a.data.length; i++) {
      const bytes = pattern(70_000, i + 1);
      const got = next(b.data[i]);
      a.data[i].send(bytes.buffer.slice(0));
      expect(Buffer.from(await got)).toEqual(Buffer.from(bytes));
      const back = next(a.data[i]);
      b.data[i].send(Uint8Array.of(1, 2, 3));
      expect(Buffer.from(await back)).toEqual(Buffer.from([1, 2, 3]));
    }
  });

  it("keeps messages in the order they were sent even when they differ in size", async () => {
    const { sa, sb } = await sealedPair();
    const [a, b] = [sa.value, sb.value];
    const seen = [];
    b.data[0].onmessage = (event) => seen.push(new Uint8Array(event.data)[0]);
    for (let i = 0; i < 40; i++)
      a.data[0].send(new Uint8Array(i % 3 === 0 ? 60_000 : 20).fill(i).buffer);
    await waitFor(() => seen.length === 40, { label: "40 messages" });
    expect(seen).toEqual(Array.from({ length: 40 }, (_, i) => i));
  });

  it("refuses to connect when the two sides hold different link secrets", async () => {
    const { sa, sb } = await sealedPair(secret(1), secret(2));
    expect(sa.status).toBe("rejected");
    expect(sb.status).toBe("rejected");
    expect(sa.reason.message).toMatch(/security check failed/);
  });

  it("refuses a secret that is too short to protect anything", async () => {
    const [raw] = connPair();
    await expect(
      secureConnection(raw, {
        initiator: true,
        channelSecret: new Uint8Array(16),
      }),
    ).rejects.toThrow(/No link secret/);
  });

  it("sends nothing readable on the wire", async () => {
    const [rawA, rawB] = connPair();
    const wire = [];
    for (const c of [rawA.control, ...rawA.data]) {
      const send = c.send.bind(c);
      c.send = (data) => {
        wire.push(
          typeof data === "string"
            ? data
            : Buffer.from(data).toString("latin1"),
        );
        send(data);
      };
    }
    const [a, b] = await Promise.all([
      secureConnection(rawA, { initiator: true, channelSecret: secret(7) }),
      secureConnection(rawB, { initiator: false, channelSecret: secret(7) }),
    ]);
    const got = next(b.control);
    a.control.send(JSON.stringify({ t: "plan", path: "tax-return-2026.pdf" }));
    await got;
    const marker = "tax-return-2026";
    expect(wire.some((w) => w.includes(marker))).toBe(false);
    // The handshake messages themselves are the only readable ones.
    expect(
      wire.filter((w) => w.startsWith("{")).map((w) => JSON.parse(w).t),
    ).toEqual(["pq-hello", "pq-confirm"]);
  });

  it("closes the link when a sealed message is altered", async () => {
    const { rawA, sa, sb } = await sealedPair();
    const [a, b] = [sa.value, sb.value];
    rawA.data[0].tap = (data) => {
      const copy = new Uint8Array(data.slice(0));
      copy[copy.length - 1] ^= 1;
      return copy.buffer;
    };
    let closed = false;
    b.data[0].addEventListener("close", () => (closed = true));
    let delivered = false;
    b.data[0].onmessage = () => (delivered = true);
    a.data[0].send(pattern(1000).buffer.slice(0));
    await waitFor(() => closed, { label: "close after tampering" });
    expect(delivered).toBe(false);
    expect(b.data[0].readyState).toBe("closed");
  });

  it("closes the link when a sealed message is played back a second time", async () => {
    const { rawB, sa, sb } = await sealedPair();
    const [a, b] = [sa.value, sb.value];
    const captured = [];
    const original = rawB.data[0].onmessage;
    rawB.data[0].onmessage = (event) => {
      captured.push(event.data);
      original(event);
    };
    const first = next(b.data[0]);
    a.data[0].send(Uint8Array.of(9, 9, 9).buffer);
    await first;
    let closed = false;
    b.data[0].addEventListener("close", () => (closed = true));
    rawB.data[0].onmessage({ data: captured[0] });
    await waitFor(() => closed, { label: "close after replay" });
  });

  it("counts bytes waiting to be sealed as buffered, so flow control still works", async () => {
    const { sa } = await sealedPair();
    const a = sa.value;
    expect(a.data[0].bufferedAmount).toBe(0);
    a.data[0].send(new Uint8Array(50_000).buffer);
    expect(a.data[0].bufferedAmount).toBe(50_000);
    await waitFor(() => a.data[0].bufferedAmount === 0, { label: "sealed" });
  });
});

describe("a whole transfer over the sealed connection", () => {
  it("moves files byte for byte and the sealed layer is what carried them", async () => {
    const files = [
      ["a.bin", 3_000_000, 1],
      ["sub/b.txt", 40, 2],
      ["empty", 0, 3],
    ]
      .map(([path, size, seed]) => source(path, pattern(size, seed)))
      .sort((x, y) => comparePaths(x.path, y.path));
    const sender = new SenderJob({ files, root: "Docs" });
    const receiver = new ReceiverJob({
      rules: { windows: false, caseInsensitive: false },
      tier: "full",
    });
    const dest = new MemoryDest();
    const [rawA, rawB] = connPair();
    const [a, b] = await Promise.all([
      secureConnection(rawA, { initiator: true, channelSecret: secret(5) }),
      secureConnection(rawB, { initiator: false, channelSecret: secret(5) }),
    ]);
    sender.attach(a).catch(() => undefined);
    receiver.attach(b).catch(() => undefined);
    sender.confirmReady();
    receiver.confirmReady();
    await waitFor(() => receiver.phase === "review", { label: "review" });
    await receiver.accept({ dest, overwrite: "rename" });
    await waitFor(
      () => receiver.phase === "finished" && sender.phase === "finished",
      { label: "finish" },
    );
    for (const f of files)
      expect(Buffer.from(dest.files.get(`Docs/${f.path}`))).toEqual(
        Buffer.from(await f.read(0, f.size)),
      );
  });
});
