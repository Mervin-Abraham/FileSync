import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const robots = readFileSync(
  new URL("../public/robots.txt", import.meta.url),
  "utf8",
);
const blocks = robots
  .split(/\n\s*\n/)
  .map((b) => b.trim())
  .filter(Boolean);
const disallowed = blocks
  .filter((b) => /^Disallow:\s*\/\s*$/m.test(b))
  .flatMap((b) =>
    [...b.matchAll(/^User-agent:\s*(.+)$/gim)].map((m) =>
      m[1].trim().toLowerCase(),
    ),
  );

describe("robots.txt", () => {
  it("turns away the well-known AI crawlers", () => {
    for (const bot of [
      "GPTBot",
      "ClaudeBot",
      "Google-Extended",
      "PerplexityBot",
      "CCBot",
      "Bytespider",
      "Applebot-Extended",
      "Amazonbot",
      "meta-externalagent",
    ])
      expect(disallowed, bot).toContain(bot.toLowerCase());
  });

  it("still lets ordinary search engines in, and says no to AI use", () => {
    const everyone = blocks.find((b) => /^User-agent:\s*\*$/m.test(b));
    expect(everyone).toMatch(/^Allow:\s*\/\s*$/m);
    expect(everyone).toMatch(/Content-Signal:.*ai-train=no/);
    expect(disallowed).not.toContain("*");
    expect(disallowed).not.toContain("googlebot");
  });
});
