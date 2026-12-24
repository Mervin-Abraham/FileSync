// The "verification words": eight words both people read aloud to prove nobody sits in the middle.
// They come from both sides' DTLS fingerprints plus the secret in the link, so a swapped link or a
// swapped reply code shows up as different words on the two screens.
import { VERIFY_WORD_COUNT } from "./config";
import { sha256 } from "./hash";
import { WORDS } from "./words";
export function fingerprintOf(sdp) {
  const match = /^a=fingerprint:(\S+ \S+)/im.exec(sdp);
  if (!match) throw new Error("no fingerprint");
  return match[1].toLowerCase();
}
export function hex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
export async function verificationWords(offerSdp, answerSdp, secret) {
  const text = `${fingerprintOf(offerSdp)}|${fingerprintOf(answerSdp)}|${hex(secret)}`;
  const digest = await sha256(new TextEncoder().encode(text));
  return Array.from(digest.subarray(0, VERIFY_WORD_COUNT), (b) => WORDS[b]);
}
