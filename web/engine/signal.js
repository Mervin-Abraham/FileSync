// Turning a WebRTC offer or answer into a short piece of text (a link or a reply code) and back.
// Nothing here talks to a network: the text is carried between the two people by themselves.
import { LINK_SECRET_BYTES } from "./config";
export class SignalError extends Error {
  constructor(message) {
    super(message);
    this.name = "SignalError";
  }
}
const FORMAT = 1;
const TYPE_BYTE = { offer: 1, answer: 2 };
export function toBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
export function fromBase64Url(text) {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}
async function pipeThrough(bytes, stream) {
  const writer = stream.writable.getWriter();
  void writer.write(bytes).catch(() => undefined);
  void writer.close().catch(() => undefined);
  return new Uint8Array(await new Response(stream.readable).arrayBuffer());
}
export async function encodeSignal(desc, secret) {
  const sdp = new TextEncoder().encode(desc.sdp);
  const secretBytes =
    desc.type === "offer"
      ? (secret ?? new Uint8Array(LINK_SECRET_BYTES))
      : new Uint8Array(0);
  const raw = new Uint8Array(2 + secretBytes.length + sdp.length);
  raw[0] = FORMAT;
  raw[1] = TYPE_BYTE[desc.type];
  raw.set(secretBytes, 2);
  raw.set(sdp, 2 + secretBytes.length);
  return toBase64Url(
    await pipeThrough(raw, new CompressionStream("deflate-raw")),
  );
}
export async function decodeSignal(text) {
  const clean = text.replace(/\s+/g, "");
  if (!clean) throw new SignalError("Code is damaged or cut short");
  try {
    const raw = await pipeThrough(
      fromBase64Url(clean),
      new DecompressionStream("deflate-raw"),
    );
    if (raw[0] !== FORMAT) throw new Error("format");
    const type =
      raw[1] === TYPE_BYTE.offer
        ? "offer"
        : raw[1] === TYPE_BYTE.answer
          ? "answer"
          : null;
    if (!type) throw new Error("type");
    const secretLength = type === "offer" ? LINK_SECRET_BYTES : 0;
    const secret = type === "offer" ? raw.slice(2, 2 + secretLength) : null;
    const sdp = new TextDecoder("utf-8", { fatal: true }).decode(
      raw.subarray(2 + secretLength),
    );
    if (!sdp.startsWith("v=0")) throw new Error("sdp");
    return { desc: { type, sdp }, secret };
  } catch {
    throw new SignalError("Code is damaged or cut short");
  }
}
