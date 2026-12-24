// Binary frames on the data channels: kind (1 byte), file (4), piece (4), offset (4), payload.
// All numbers are big-endian.
export const KIND = { DATA: 1, END: 2 };
export const HEADER_BYTES = 13;
export function encodeFrame(kind, file, piece, offset, payload) {
  const out = new ArrayBuffer(HEADER_BYTES + payload.byteLength);
  const view = new DataView(out);
  view.setUint8(0, kind);
  view.setUint32(1, file);
  view.setUint32(5, piece);
  view.setUint32(9, offset);
  new Uint8Array(out, HEADER_BYTES).set(payload);
  return out;
}
export function decodeFrame(buffer) {
  if (buffer.byteLength < HEADER_BYTES) throw new Error("frame too short");
  const view = new DataView(buffer);
  return {
    kind: view.getUint8(0),
    file: view.getUint32(1),
    piece: view.getUint32(5),
    offset: view.getUint32(9),
    payload: new Uint8Array(buffer, HEADER_BYTES),
  };
}
