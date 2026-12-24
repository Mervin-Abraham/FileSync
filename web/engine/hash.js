// SHA-256 helpers. WebCrypto cannot hash incrementally, so a file's hash is a "tree hash": the
// SHA-256 of all its piece hashes joined in order. Both sides compute it the same way.
import { PIECE_BYTES } from "./config";
export async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}
const HEX = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, "0"),
);

export function hexOf(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += HEX[bytes[i]];
  return out;
}
export async function treeHash(pieceHashes) {
  const joined = new Uint8Array(pieceHashes.length * 32);
  pieceHashes.forEach((hash, i) => joined.set(hash, i * 32));
  return hexOf(await sha256(joined));
}
export function pieceCount(size, pieceBytes = PIECE_BYTES) {
  return size === 0 ? 0 : Math.ceil(size / pieceBytes);
}
export function pieceLength(size, piece, pieceBytes = PIECE_BYTES) {
  return Math.min(pieceBytes, size - piece * pieceBytes);
}
/** Tree hash of a whole file that is read piece by piece. */
export async function treeHashOfRead(size, read, pieceBytes = PIECE_BYTES) {
  const hashes = [];
  for (let i = 0; i < pieceCount(size, pieceBytes); i++) {
    const start = i * pieceBytes;
    hashes.push(
      await sha256(await read(start, start + pieceLength(size, i, pieceBytes))),
    );
  }
  return treeHash(hashes);
}
