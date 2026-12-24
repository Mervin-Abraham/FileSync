import { describe, expect, it } from "vitest";
import {
  approachAngle,
  arc,
  faces,
  framing,
  screen,
  toVector,
  turn,
} from "../lib/globe-math";

const near = (a, b, digits = 6) => expect(a).toBeCloseTo(b, digits);

describe("globe geometry", () => {
  it("puts the place we face in the middle of the disc, and the far side out of sight", () => {
    const front = screen(turn(toVector(0, 40), 40, 0), 100, 200, 150);
    near(front.x, 200);
    near(front.y, 150);
    expect(front.z).toBeGreaterThan(0.99);
    const back = turn(toVector(0, 40 + 180), 40, 0);
    expect(faces(back)).toBe(false);
  });

  it("puts east to the right and north up", () => {
    const east = screen(turn(toVector(0, 30), 0, 0), 100, 0, 0);
    const north = screen(turn(toVector(30, 0), 0, 0), 100, 0, 0);
    expect(east.x).toBeGreaterThan(0);
    expect(north.y).toBeLessThan(0); // screen y grows downwards
  });

  it("shows more of the north when tipped towards us", () => {
    const flat = turn(toVector(80, 0), 0, 0);
    const tipped = turn(toVector(80, 0), 0, 35);
    expect(tipped[2]).toBeGreaterThan(flat[2]);
  });

  it("flies an arc from one place to the other, above the ground in the middle", () => {
    const from = { lat: 19, lon: 72.8 };
    const to = { lat: 51.5, lon: -0.1 };
    const points = arc(from, to, 30);
    expect(points).toHaveLength(31);
    const start = toVector(from.lat, from.lon);
    const end = toVector(to.lat, to.lon);
    points[0].forEach((v, i) => near(v, start[i], 4));
    points[30].forEach((v, i) => near(v, end[i], 4));
    expect(Math.hypot(...points[15])).toBeGreaterThan(1.05);
    expect(Math.hypot(...points[0])).toBeCloseTo(1, 4);
  });

  it("makes no arc between the same place", () => {
    expect(arc({ lat: 10, lon: 10 }, { lat: 10, lon: 10 })).toEqual([]);
  });

  it("frames two places by turning to the point between them", () => {
    const f = framing([
      { lat: 0, lon: 0 },
      { lat: 0, lon: 90 },
    ]);
    near(f.lon, 45, 4);
    expect(framing([])).toBeNull();
    // opposite sides of the Earth still give an answer rather than nothing
    expect(
      framing([
        { lat: 0, lon: 0 },
        { lat: 0, lon: 180 },
      ]),
    ).not.toBeNull();
  });

  it("turns the short way round when moving towards an angle", () => {
    near(approachAngle(350, 10, 1), 370, 6); // 20 degrees forward, not 340 back
    near(approachAngle(10, 350, 0.5), 0, 6);
    near(approachAngle(100, 100, 0.3), 100, 6);
  });
});
