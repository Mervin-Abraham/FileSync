import { describe, expect, it } from "vitest";
import { formatBytes, formatDuration, formatSpeed } from "../lib/format";

describe("formatting sizes and times", () => {
  it("shows sizes in the unit that reads best", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1)).toBe("1 B");
    expect(formatBytes(1536)).toBe("1.50 KB");
    expect(formatBytes(150 * 1024 ** 2)).toBe("150 MB");
    expect(formatBytes(NaN)).toBe("0 B");
  });

  it("never prints a unit that does not exist for a tiny speed", () => {
    // A speed under one byte a second once printed "428 undefined/s".
    expect(formatSpeed(0.418)).toBe("0 B/s");
    expect(formatSpeed(0.999)).toBe("0 B/s");
    expect(formatSpeed(428)).toBe("428 B/s");
  });

  it("gives times in words a person can use", () => {
    expect(formatDuration(null)).toBe("working it out");
    expect(formatDuration(42)).toBe("42 s");
    expect(formatDuration(125)).toBe("2 min 5 s");
    expect(formatDuration(3 * 3600 + 120)).toBe("3 h 2 min");
    expect(formatDuration(3 * 86400)).toBe("3 d 0 h");
    expect(formatDuration(4153 * 86400)).toBe("more than a week");
  });
});
