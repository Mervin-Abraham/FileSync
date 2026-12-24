import { describe, expect, it } from "vitest";
import {
  intensity,
  peerName,
  peerStatus,
  stageModel,
} from "../lib/stage-model";

const berlin = { lat: 52.5, lon: 13.4, city: "Berlin", tz: "Europe/Berlin" };
const mumbai = { lat: 19.1, lon: 72.9, city: "Mumbai", tz: "Asia/Kolkata" };
const peer = (over) => ({
  id: "p1",
  order: 1,
  place: berlin,
  state: "open",
  phase: "sending",
  paused: false,
  bytesDone: 50,
  bytesToMove: 100,
  speed: 5_000_000,
  error: "",
  ...over,
});

describe("what the globe shows", () => {
  it("scales packet speed from nothing to full", () => {
    expect(intensity(0)).toBe(0);
    expect(intensity(NaN)).toBe(0);
    expect(intensity(100_000)).toBeGreaterThan(0);
    expect(intensity(5_000_000)).toBeGreaterThan(intensity(100_000));
    expect(intensity(10_000_000_000)).toBe(1);
  });

  it("names a receiver by its city, or by a number when it hides where it is", () => {
    expect(peerName(peer())).toBe("Berlin");
    expect(peerName(peer({ place: null, order: 3 }))).toBe("Receiver 3");
  });

  it("describes each stage in plain words", () => {
    expect(peerStatus(peer({ state: "waiting" })).text).toMatch(/let in/);
    expect(peerStatus(peer({ state: "lost" })).text).toMatch(/reconnecting/);
    expect(peerStatus(peer({ phase: "sending", paused: true })).text).toBe(
      "Paused",
    );
    expect(peerStatus(peer({ phase: "sending" })).text).toBe("Receiving");
    expect(peerStatus(peer({ state: "done", phase: "finished" })).tone).toBe(
      "good",
    );
    expect(peerStatus(peer({ state: "failed", error: "No route" })).text).toBe(
      "No route",
    );
  });

  it("for a sender, shows every receiver with its own progress and no packets while paused or idle", () => {
    const model = stageModel({
      role: "send",
      place: mumbai,
      peers: [
        peer(),
        peer({ id: "p2", order: 2, paused: true }),
        peer({ id: "p3", order: 3, phase: "waiting", bytesDone: 0 }),
        peer({ id: "p4", order: 4, state: "removed" }),
      ],
    });
    expect(model.me.label).toBe("You · Mumbai");
    expect(model.peers.map((p) => p.id)).toEqual(["p1", "p2", "p3"]); // the removed one is gone
    expect(model.peers[0].progress).toBe(0.5);
    expect(model.peers[0].speed).toBeGreaterThan(0);
    expect(model.peers[1].speed).toBe(0);
    expect(model.peers[2].speed).toBe(0);
  });

  it("marks a finished receiver as done", () => {
    const model = stageModel({
      role: "send",
      place: mumbai,
      peers: [peer({ phase: "finished" })],
    });
    expect(model.peers[0]).toMatchObject({ state: "done", progress: 1 });
  });

  it("for a receiver, shows the sender with the flight coming towards this browser", () => {
    const model = stageModel({
      role: "receive",
      place: berlin,
      peerPlace: mumbai,
      step: "transfer",
      job: {
        phase: "receiving",
        paused: false,
        snapshot: { bytesDone: 30, bytesToMove: 120, speed: 2_000_000 },
      },
      peers: [],
    });
    expect(model.me.label).toBe("You · Berlin");
    expect(model.peers[0]).toMatchObject({
      label: "Sender · Mumbai",
      incoming: true,
      progress: 0.25,
    });
  });

  it("copes with places being hidden on either side", () => {
    expect(
      stageModel({
        role: "receive",
        place: null,
        peerPlace: null,
        step: "transfer",
        job: null,
        peers: [],
      }),
    ).toEqual({ me: null, peers: [] });
    const model = stageModel({
      role: "send",
      place: null,
      peers: [peer({ place: null })],
    });
    expect(model.me).toBeNull();
    expect(model.peers[0].place).toBeNull();
  });
});
