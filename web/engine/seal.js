// The post-quantum handshake that runs on the control channel before anything else is said.
//
// WebRTC already encrypts the data channels (DTLS), but with key exchange that a future quantum computer
// could break, and traffic can be recorded today and opened later. So the two browsers also agree a key of
// their own, with a hybrid exchange (X-Wing: X25519 plus ML-KEM-768). An attacker would have to break both
// halves. The 256-bit link secret (and the password, if any) is mixed in too, which is what proves that the
// other end is the person the link was meant for and not someone in the middle of the relay.
//
//   initiator -> responder   pq-hello    { v, pk, n }       public key (1216 bytes), random number
//   responder -> initiator   pq-accept   { v, ct, n }       ciphertext (1120 bytes), random number
//   both ways                pq-confirm  { tag }            HMAC over the whole conversation
//
// Everything after that is sealed with AES-256-GCM under keys that come out of this (see secure-channel.js).
// A wrong link secret, a wrong password or a tampered message makes the confirmation fail and the link close.
// There is no fallback to an unsealed link.

import { fromBase64Url, toBase64Url } from "./signal";

const SEAL_VERSION = 2;
const HANDSHAKE_TIMEOUT_MS = 20_000;
const LABEL = "filesync-web pq v2";
const encoder = new TextEncoder();

class HandshakeError extends Error {
  constructor(message) {
    super(message);
    this.name = "HandshakeError";
  }
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

/** Reads JSON messages from a channel that may already hold some (see session.js, openChannels). */
function reader(channel) {
  const queue = channel.earlyMessages ?? [];
  channel.earlyMessages = null;
  const waiting = [];
  const accept = (event) => {
    if (waiting.length) waiting.shift().resolve(event);
    else queue.push(event);
  };
  channel.onmessage = accept;
  const closed = () =>
    waiting
      .splice(0)
      .forEach((w) =>
        w.reject(
          new HandshakeError("The connection closed during the handshake"),
        ),
      );
  channel.addEventListener("close", closed);
  return {
    next(type, ms = HANDSHAKE_TIMEOUT_MS) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () =>
            reject(
              new HandshakeError(
                "The other side did not answer the security handshake. It may be running an older version.",
              ),
            ),
          ms,
        );
        const take = (event) => {
          clearTimeout(timer);
          try {
            const message = JSON.parse(event.data);
            if (message?.t === type) return resolve(message);
          } catch {
            /* fall through */
          }
          reject(new HandshakeError("Unexpected message during the handshake"));
        };
        if (queue.length) take(queue.shift());
        else
          waiting.push({
            resolve: take,
            reject: (e) => {
              clearTimeout(timer);
              reject(e);
            },
          });
      });
    },
    /** Hand the channel back, with anything that arrived after the handshake messages. */
    release() {
      channel.removeEventListener("close", closed);
      channel.onmessage = null;
      return queue.splice(0);
    },
  };
}

async function sessionKeys(sharedSecret, channelSecret, transcript) {
  const base = await crypto.subtle.importKey(
    "raw",
    concat(sharedSecret, channelSecret),
    "HKDF",
    false,
    ["deriveKey"],
  );
  const derive = (info, algorithm, usages) =>
    crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: transcript,
        info: encoder.encode(`${LABEL} ${info}`),
      },
      base,
      algorithm,
      false,
      usages,
    );
  const aes = { name: "AES-GCM", length: 256 };
  const [initiatorToResponder, responderToInitiator, confirm] =
    await Promise.all([
      derive("initiator to responder", aes, ["encrypt", "decrypt"]),
      derive("responder to initiator", aes, ["encrypt", "decrypt"]),
      derive("confirm", { name: "HMAC", hash: "SHA-256", length: 256 }, [
        "sign",
        "verify",
      ]),
    ]);
  return { initiatorToResponder, responderToInitiator, confirm };
}

const tagInput = (role, transcript) =>
  concat(encoder.encode(`${LABEL} confirm ${role}`), transcript);

/**
 * Run the handshake on `control` (a raw channel). Resolves with the two keys and whatever raw messages
 * arrived after the handshake, which the sealed channel must still handle.
 * @param {{initiator: boolean, channelSecret: Uint8Array}} options
 */
export async function handshake(control, { initiator, channelSecret }) {
  if (!(channelSecret instanceof Uint8Array) || channelSecret.length < 32)
    throw new HandshakeError("No link secret to protect the connection with");
  const { ml_kem768_x25519: xwing } =
    await import("@noble/post-quantum/hybrid.js");
  const incoming = reader(control);
  const say = (message) => control.send(JSON.stringify(message));
  try {
    let transcript;
    let sharedSecret;
    if (initiator) {
      const keys = xwing.keygen();
      const nonce = crypto.getRandomValues(new Uint8Array(16));
      say({
        t: "pq-hello",
        v: SEAL_VERSION,
        pk: toBase64Url(keys.publicKey),
        n: toBase64Url(nonce),
      });
      const reply = await incoming.next("pq-accept");
      if (reply.v !== SEAL_VERSION)
        throw new HandshakeError("The other side runs a different version");
      const cipherText = fromBase64Url(reply.ct);
      sharedSecret = xwing.decapsulate(cipherText, keys.secretKey);
      transcript = await sha256(
        concat(
          encoder.encode(LABEL),
          nonce,
          fromBase64Url(reply.n),
          keys.publicKey,
          cipherText,
        ),
      );
    } else {
      const hello = await incoming.next("pq-hello");
      if (hello.v !== SEAL_VERSION)
        throw new HandshakeError("The other side runs a different version");
      const publicKey = fromBase64Url(hello.pk);
      const theirNonce = fromBase64Url(hello.n);
      if (theirNonce.length !== 16)
        throw new HandshakeError("Malformed handshake");
      const nonce = crypto.getRandomValues(new Uint8Array(16));
      const sealed = xwing.encapsulate(publicKey);
      sharedSecret = sealed.sharedSecret;
      say({
        t: "pq-accept",
        v: SEAL_VERSION,
        ct: toBase64Url(sealed.cipherText),
        n: toBase64Url(nonce),
      });
      transcript = await sha256(
        concat(
          encoder.encode(LABEL),
          theirNonce,
          nonce,
          publicKey,
          sealed.cipherText,
        ),
      );
    }
    const keys = await sessionKeys(sharedSecret, channelSecret, transcript);
    const mine = initiator ? "initiator" : "responder";
    const theirs = initiator ? "responder" : "initiator";
    say({
      t: "pq-confirm",
      tag: toBase64Url(
        new Uint8Array(
          await crypto.subtle.sign(
            "HMAC",
            keys.confirm,
            tagInput(mine, transcript),
          ),
        ),
      ),
    });
    const confirmation = await incoming.next("pq-confirm");
    const good = await crypto.subtle
      .verify(
        "HMAC",
        keys.confirm,
        fromBase64Url(confirmation.tag),
        tagInput(theirs, transcript),
      )
      .catch(() => false);
    if (!good)
      throw new HandshakeError(
        "The security check failed: the link or the password is not the one the other side used",
      );
    return {
      sendKey: initiator
        ? keys.initiatorToResponder
        : keys.responderToInitiator,
      receiveKey: initiator
        ? keys.responderToInitiator
        : keys.initiatorToResponder,
      leftover: incoming.release(),
    };
  } catch (error) {
    incoming.release();
    throw error instanceof HandshakeError
      ? error
      : new HandshakeError("The security handshake could not be completed");
  }
}
