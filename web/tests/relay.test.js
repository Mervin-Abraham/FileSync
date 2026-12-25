import { beforeEach, describe, expect, it } from "vitest";
import { forgetUsage } from "../relay/budget.js";
import {
  CREDENTIAL_TTL_SECONDS,
  forgetVisitors,
  handle,
  MAX_LOGINS_PER_HOUR,
  originAllowed,
  usableServers,
} from "../relay/index.js";
import {
  cleanIceServers,
  forgetIceServers,
  loadIceServers,
} from "../engine/ice";

const WORKER = "https://filesync-relay.someone.workers.dev/";
const SITE = "https://filesync-web.someone.workers.dev";
const env = {
  TURN_KEY_ID: "key-id",
  TURN_KEY_API_TOKEN: "key-secret",
  CLOUDFLARE_ACCOUNT_ID: "account-id",
  CLOUDFLARE_API_TOKEN: "account-token",
};

/** Cloudflare's usage report: 100 GB used this month, which is well inside the budget. */
const usageAnswer = (bytes = 100e9) =>
  new Response(
    JSON.stringify({
      data: {
        viewer: {
          accounts: [
            {
              callsTurnUsageAdaptiveGroups: [{ sum: { egressBytes: bytes } }],
            },
          ],
        },
      },
      errors: null,
    }),
  );

/** Usage questions get the usage report; everything else goes to `inner` (the TURN service). */
const routed =
  (inner) =>
  (url, ...rest) =>
    String(url).endsWith("/graphql") ? usageAnswer() : inner(url, ...rest);

const cloudflareAnswer = () =>
  new Response(
    JSON.stringify({
      iceServers: [
        {
          urls: [
            "stun:stun.cloudflare.com:3478",
            "stun:stun.cloudflare.com:53",
          ],
        },
        {
          urls: [
            "turn:turn.cloudflare.com:3478?transport=udp",
            "turn:turn.cloudflare.com:53?transport=udp",
            "turns:turn.cloudflare.com:5349?transport=tcp",
          ],
          username: "user",
          credential: "pass",
        },
      ],
    }),
    { status: 201 },
  );

const ask = (
  headers = { Origin: SITE },
  method = "POST",
  e = env,
  extra = {},
) =>
  handle(new Request(WORKER, { method, headers }), e, {
    ...extra,
    fetcher: routed(extra.fetcher ?? (async () => cloudflareAnswer())),
  });

beforeEach(() => {
  forgetVisitors();
  forgetUsage();
});

describe("who may ask the relay Worker for a login", () => {
  it("allows sites on the same workers.dev account and nobody else", () => {
    expect(originAllowed(SITE, WORKER)).toBe(true);
    expect(
      originAllowed("https://staging-filesync-web.someone.workers.dev", WORKER),
    ).toBe(true);
    expect(
      originAllowed("https://filesync-web.other.workers.dev", WORKER),
    ).toBe(false);
    expect(originAllowed("https://evil.example", WORKER)).toBe(false);
    expect(
      originAllowed("http://filesync-web.someone.workers.dev", WORKER),
    ).toBe(false);
    expect(originAllowed(null, WORKER)).toBe(false);
    expect(originAllowed("not a url", WORKER)).toBe(false);
  });

  it("allows a listed origin, which is how a custom domain is added", () => {
    const listed = {
      ALLOWED_ORIGINS: "https://files.example, https://b.example",
    };
    expect(originAllowed("https://files.example", WORKER, listed)).toBe(true);
    expect(
      originAllowed("https://files.example.evil.test", WORKER, listed),
    ).toBe(false);
  });
});

describe("the relay Worker", () => {
  it("returns a login that works in a browser and tells the browser how long it lasts", async () => {
    const response = await ask();
    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(SITE);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json();
    expect(body.ttl).toBe(CREDENTIAL_TTL_SECONDS);
    const urls = body.iceServers.flatMap((s) => s.urls);
    expect(urls).toContain("turn:turn.cloudflare.com:3478?transport=udp");
    expect(urls.some((u) => /:53(\?|$)/.test(u))).toBe(false); // Chrome blocks port 53
    expect(body.iceServers.find((s) => s.username)).toMatchObject({
      username: "user",
      credential: "pass",
    });
  });

  it("sends the key to Cloudflare and nowhere else, and asks for a short life", async () => {
    let seen;
    await ask(undefined, undefined, undefined, {
      fetcher: async (url, init) => {
        seen = { url, init };
        return cloudflareAnswer();
      },
    });
    expect(seen.url).toBe(
      "https://rtc.live.cloudflare.com/v1/turn/keys/key-id/credentials/generate-ice-servers",
    );
    expect(seen.init.headers.Authorization).toBe("Bearer key-secret");
    expect(JSON.parse(seen.init.body)).toEqual({ ttl: CREDENTIAL_TTL_SECONDS });
  });

  it("refuses other sites, other methods and a missing Origin, without calling Cloudflare", async () => {
    let called = false;
    const spy = { fetcher: async () => ((called = true), cloudflareAnswer()) };
    expect(
      (await ask({ Origin: "https://evil.example" }, "POST", env, spy)).status,
    ).toBe(403);
    expect((await ask({}, "POST", env, spy)).status).toBe(403);
    expect((await ask({ Origin: SITE }, "GET", env, spy)).status).toBe(405);
    expect(called).toBe(false);
    const evil = await ask({ Origin: "https://evil.example" });
    expect(evil.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("answers the browser's permission check for an allowed site only", async () => {
    const ok = await ask({ Origin: SITE }, "OPTIONS");
    expect(ok.status).toBe(204);
    expect(ok.headers.get("Access-Control-Allow-Origin")).toBe(SITE);
    expect(
      (await ask({ Origin: "https://evil.example" }, "OPTIONS")).status,
    ).toBe(403);
  });

  it("says so, and does not crash, when the relay is not set up or Cloudflare fails", async () => {
    expect((await ask(undefined, "POST", {})).status).toBe(503);
    const down = await ask(undefined, "POST", env, {
      fetcher: async () => new Response("no", { status: 500 }),
    });
    expect(down.status).toBe(502);
    const broken = await ask(undefined, "POST", env, {
      fetcher: async () => {
        throw new Error("network");
      },
    });
    expect(broken.status).toBe(502);
    const empty = await ask(undefined, "POST", env, {
      fetcher: async () => new Response(JSON.stringify({ iceServers: [] })),
    });
    expect(empty.status).toBe(502);
  });

  it("slows a visitor that asks too often, and counts visitors separately", async () => {
    const from = (ip) => ({ Origin: SITE, "CF-Connecting-IP": ip });
    for (let i = 0; i < MAX_LOGINS_PER_HOUR; i++)
      expect((await ask(from("1.1.1.1"))).status).toBe(200);
    expect((await ask(from("1.1.1.1"))).status).toBe(429);
    expect((await ask(from("2.2.2.2"))).status).toBe(200);
  });

  it("starts counting again after an hour", async () => {
    const at = (t) => ({ now: () => t });
    const headers = { Origin: SITE, "CF-Connecting-IP": "3.3.3.3" };
    for (let i = 0; i <= MAX_LOGINS_PER_HOUR; i++)
      await ask(headers, "POST", env, at(0));
    expect((await ask(headers, "POST", env, at(1000))).status).toBe(429);
    expect((await ask(headers, "POST", env, at(61 * 60 * 1000))).status).toBe(
      200,
    );
  });

  it("drops anything that is not a stun or turn address, and a relay without a password", () => {
    expect(
      usableServers([
        { urls: "https://evil.example" },
        { urls: ["turn:a:3478"], username: "u" },
        { urls: "stun:a:3478" },
        { urls: ["turns:a:5349"], username: "u", credential: "c" },
      ]),
    ).toEqual([
      { urls: ["stun:a:3478"] },
      { urls: ["turns:a:5349"], username: "u", credential: "c" },
    ]);
  });
});

describe("the page asking for relay servers", () => {
  const ENDPOINT = "https://relay.example/";
  const good = () =>
    new Response(
      JSON.stringify({
        ttl: 3600,
        iceServers: [
          { urls: ["turn:turn.example:3478"], username: "u", credential: "c" },
        ],
      }),
    );
  beforeEach(() => forgetIceServers());

  it("uses STUN alone when no relay address was set at build time", async () => {
    let asked = false;
    const servers = await loadIceServers({
      endpoint: "",
      fetcher: async () => ((asked = true), good()),
    });
    expect(asked).toBe(false);
    expect(servers).toHaveLength(1);
    expect(servers[0].urls.every((u) => u.startsWith("stun:"))).toBe(true);
  });

  it("adds the relay to STUN, and keeps it for next time", async () => {
    let calls = 0;
    const fetcher = async () => (calls++, good());
    const first = await loadIceServers({ endpoint: ENDPOINT, fetcher });
    expect(first.some((s) => s.username === "u")).toBe(true);
    expect(first.some((s) => s.urls.some((u) => u.startsWith("stun:")))).toBe(
      true,
    );
    await loadIceServers({ endpoint: ENDPOINT, fetcher });
    expect(calls).toBe(1);
  });

  it("asks again when the login is close to running out", async () => {
    let calls = 0;
    let t = 0;
    const fetcher = async () => (calls++, good());
    const options = { endpoint: ENDPOINT, fetcher, now: () => t };
    await loadIceServers(options);
    t = 20 * 60_000; // 40 minutes of a 60 minute login left: still fine
    await loadIceServers(options);
    expect(calls).toBe(1);
    t = 40 * 60_000; // 20 minutes left: less than the margin
    await loadIceServers(options);
    expect(calls).toBe(2);
  });

  it("falls back to STUN when the Worker fails, answers badly, or is slow, and waits before retrying", async () => {
    let calls = 0;
    let t = 1_000_000;
    const bad = [
      async () => new Response("no", { status: 503 }),
      async () => new Response("not json"),
      async () =>
        new Response(JSON.stringify({ iceServers: [{ urls: "stun:x" }] })),
      async () => {
        throw new Error("offline");
      },
    ];
    for (const fetcher of bad) {
      forgetIceServers();
      const servers = await loadIceServers({
        endpoint: ENDPOINT,
        fetcher: async (...a) => (calls++, fetcher(...a)),
        now: () => t,
      });
      expect(servers.some((s) => s.username)).toBe(false);
    }
    forgetIceServers();
    const fetcher = async () => (calls++, good());
    await loadIceServers({
      endpoint: ENDPOINT,
      fetcher: async () => new Response("", { status: 500 }),
      now: () => t,
    });
    const before = calls;
    await loadIceServers({ endpoint: ENDPOINT, fetcher, now: () => t + 1000 });
    expect(calls).toBe(before); // still inside the minute of waiting after a failure
    const later = await loadIceServers({
      endpoint: ENDPOINT,
      fetcher,
      now: () => t + 61_000,
    });
    expect(later.some((s) => s.username)).toBe(true);
  });

  it("never lets a relay without a password or a port 53 address through", () => {
    expect(
      cleanIceServers([
        { urls: "turn:a:53?transport=udp", username: "u", credential: "c" },
        { urls: "turn:a:3478" },
        { urls: ["turn:a:3478", "turn:a:53"], username: "u", credential: "c" },
      ]),
    ).toEqual([{ urls: ["turn:a:3478"], username: "u", credential: "c" }]);
  });
});
