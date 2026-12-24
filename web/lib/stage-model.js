// What the globe and the receivers list show, worked out from the app's state. Plain data in, plain data out.

const HIDDEN = new Set(["removed", "declined"]);

/** How fast the packets should fly, from 0 (none) to 1 (as fast as they go), on a scale that spreads 100 KB/s to 100 MB/s. */
export function intensity(bytesPerSecond) {
  if (!(bytesPerSecond > 0)) return 0;
  return Math.min(
    1,
    Math.max(0.12, (Math.log10(bytesPerSecond + 1) - 4.5) / 3.3),
  );
}

const city = (place) => place?.city || "";

/** Short name for a receiver: its city when it shares one, otherwise a number. */
export function peerName(peer) {
  return peer.place?.city || `Receiver ${peer.order}`;
}

/** What this receiver is doing, in words, and a tone for its colour. */
export function peerStatus(peer) {
  switch (peer.state) {
    case "waiting":
      return { text: "Waiting to be let in", tone: "wait" };
    case "connecting":
      return { text: "Connecting…", tone: "wait" };
    case "lost":
      return { text: "Connection lost, reconnecting", tone: "wait" };
    case "failed":
      return { text: peer.error || "Could not connect", tone: "bad" };
    case "declined":
      return { text: "Not let in", tone: "bad" };
    case "removed":
      return { text: "Removed", tone: "bad" };
    case "stopped":
      return { text: "Stopped", tone: "bad" };
    case "done":
      return { text: "Done", tone: "good" };
    default:
  }
  switch (peer.phase) {
    case "handshake":
    case "idle":
      return { text: "Getting ready", tone: "wait" };
    case "waiting":
      return { text: "Choosing where to save", tone: "wait" };
    case "finished":
      return { text: "Done", tone: "good" };
    case "failed":
      return { text: peer.error || "Failed", tone: "bad" };
    default:
      return { text: peer.paused ? "Paused" : "Receiving", tone: "run" };
  }
}

const ratio = (done, total) => (total > 0 ? Math.min(1, done / total) : 0);

/** Sender: every receiver as a pin. Receiver: the sender as a pin, with the flight coming towards this browser. */
export function stageModel(state) {
  const place = state.place;
  if (state.role === "send") {
    return {
      me: place ? { place, label: `You · ${city(place)}` } : null,
      peers: state.peers
        .filter((p) => !HIDDEN.has(p.state))
        .map((p) => ({
          id: p.id,
          place: p.place,
          label: peerName(p),
          state:
            p.state === "open" && p.phase === "finished" ? "done" : p.state,
          progress:
            p.phase === "finished" ? 1 : ratio(p.bytesDone, p.bytesToMove),
          speed: p.paused || p.phase !== "sending" ? 0 : intensity(p.speed),
          paused: p.paused,
        })),
    };
  }
  const job = state.job;
  const snapshot = job?.snapshot;
  let link = "open";
  if (job?.phase === "finished") link = "done";
  else if (job?.phase === "lost") link = "lost";
  else if (state.step !== "transfer") link = "connecting";
  const sender = state.peerPlace;
  return {
    me: place
      ? { place, label: `You · ${city(place)}`, color: "var(--receiver)" }
      : null,
    peers: sender
      ? [
          {
            id: "sender",
            place: sender,
            label: `Sender · ${city(sender)}`,
            state: link,
            incoming: true,
            color: "var(--sender)",
            progress:
              job?.phase === "finished"
                ? 1
                : ratio(snapshot?.bytesDone, snapshot?.bytesToMove),
            speed:
              job?.paused || job?.phase !== "receiving"
                ? 0
                : intensity(snapshot?.speed),
            paused: job?.paused,
          },
        ]
      : [],
  };
}
