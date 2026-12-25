// The invitation: a short link that carries only a secret, in the part after the # sign (which browsers
// never send to any server). The secret decides where the two browsers meet on the relay and is the key
// that encrypts what they leave there, so the relay sees nothing it can read, change or forge.
// An optional password is mixed into that key; it is never put in the link.

import { LINK_SECRET_BYTES, PASSWORD_ROUNDS } from "./config";
import { hexOf, sha256 } from "./hash";
import { fromBase64Url, SignalError, toBase64Url } from "./signal";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function buildInvite(baseUrl, secret, hasPassword) {
  return `${baseUrl.split("#")[0]}#r=${toBase64Url(secret)}${hasPassword ? "&p=1" : ""}`;
}

export function parseInvite(url) {
  const hash = url.includes("#") ? url.slice(url.indexOf("#") + 1) : "";
  const params = new URLSearchParams(hash.trim());
  const code = params.get("r");
  if (!code) throw new SignalError("That link is not a FileSync invitation");
  let secret;
  try {
    secret = fromBase64Url(code);
  } catch {
    throw new SignalError("That link is damaged or cut short");
  }
  if (secret.length === 16)
    throw new SignalError(
      "That link was made by an older version of FileSync Web. Ask the sender to make a new one",
    );
  if (secret.length !== LINK_SECRET_BYTES)
    throw new SignalError("That link is damaged or cut short");
  return { secret, hasPassword: params.get("p") === "1" };
}

/**
 * Where the browsers meet: the same for everyone with the link, and it reveals nothing about the secret.
 * One sender can serve several receivers, so each receiver gets its own three topics (join, offer, answer)
 * named by a random id it picks, and the sender listens for every join at once.
 */
export async function roomTopics(secret) {
  const room = hexOf(
    await sha256(
      encoder.encode(`filesync-web room v3\n${toBase64Url(secret)}`),
    ),
  ).slice(0, 40);
  const base = `filesync-web/${room}`;
  return {
    joinAll: `${base}/join/+`,
    join: (peer) => `${base}/join/${peer}`,
    offer: (peer) => `${base}/offer/${peer}`,
    answer: (peer) => `${base}/answer/${peer}`,
    peerOf: (topic) => topic.slice(topic.lastIndexOf("/") + 1),
  };
}

export function newPeerId() {
  return hexOf(crypto.getRandomValues(new Uint8Array(8)));
}

export async function deriveKey(secret, password = "") {
  return (await deriveKeys(secret, password)).key;
}

/**
 * Two things from the link secret (and the password, if there is one): the key that seals what is left on
 * the relay, and a separate 32-byte secret that the post-quantum handshake mixes in so only the holder of the
 * link can complete it. They come from different labels, so one reveals nothing about the other.
 */
export async function deriveKeys(secret, password = "") {
  let material = secret;
  if (password) {
    const passwordKey = await crypto.subtle.importKey(
      "raw",
      encoder.encode(password),
      "PBKDF2",
      false,
      ["deriveBits"],
    );
    const stretched = new Uint8Array(
      await crypto.subtle.deriveBits(
        {
          name: "PBKDF2",
          hash: "SHA-256",
          salt: secret,
          iterations: PASSWORD_ROUNDS,
        },
        passwordKey,
        256,
      ),
    );
    material = new Uint8Array(secret.length + stretched.length);
    material.set(secret);
    material.set(stretched, secret.length);
  }
  const base = await crypto.subtle.importKey("raw", material, "HKDF", false, [
    "deriveKey",
    "deriveBits",
  ]);
  const key = await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(0),
      info: encoder.encode("filesync-web signalling v1"),
    },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  const channelSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: new Uint8Array(0),
        info: encoder.encode("filesync-web channel v2"),
      },
      base,
      256,
    ),
  );
  return { key, channelSecret };
}

/** Encrypts and signs `text`. `kind` ("join", "offer" or "answer") is bound in, so one cannot be passed off as the other. */
export async function seal(key, kind, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(kind) },
      key,
      encoder.encode(text),
    ),
  );
  const out = new Uint8Array(iv.length + body.length);
  out.set(iv);
  out.set(body, iv.length);
  return toBase64Url(out);
}

/** Returns the text, or throws if it was not made with this key (wrong link, wrong password, or tampered with). */
export async function open(key, kind, sealed) {
  try {
    const bytes = fromBase64Url(sealed);
    const plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: bytes.slice(0, 12),
        additionalData: encoder.encode(kind),
      },
      key,
      bytes.slice(12),
    );
    return decoder.decode(plain);
  } catch {
    throw new SignalError(
      "That could not be read: the link or the password is not the right one",
    );
  }
}
