import { beforeEach, describe, expect, it } from "vitest";
import {
  forgetUsage,
  limits,
  mintingState,
  patrol,
  stateFor,
  usedThisMonth,
} from "../relay/budget.js";
import { forgetVisitors, handle } from "../relay/index.js";

const env = {
  TURN_KEY_ID: "key-id",
  TURN_KEY_API_TOKEN: "key-secret",
  CLOUDFLARE_ACCOUNT_ID: "account-id",
  CLOUDFLARE_API_TOKEN: "account-token",
};
const GB = 1e9;
const NOW = Date.UTC(2026, 11, 25, 10, 30);

const usage = (bytes) =>
  new Response(
    JSON.stringify({
      data: {
        viewer: {
          accounts: [
            {
              callsTurnUsageAdaptiveGroups:
                bytes === null ? [] : [{ sum: { egressBytes: bytes } }],
            },
          ],
        },
      },
      errors: null,
    }),
  );

/** A fake Cloudflare that knows how much has been used and remembers what it was asked. */
function cloudflare({ used = 0, keyDeleted = false } = {}) {
  const state = { used, calls: [], keyDeleted };
  state.fetcher = async (url, init = {}) => {
    state.calls.push({ url: String(url), init });
    if (String(url).endsWith("/graphql")) return usage(state.used);
    if (init.method === "DELETE") {
      state.keyDeleted = true;
      return new Response("{}", { status: 200 });
    }
    return new Response(
      JSON.stringify({
        iceServers: [
          {
            urls: ["turn:turn.cloudflare.com:3478?transport=udp"],
            username: "u",
            credential: "p",
          },
        ],
      }),
      { status: 201 },
    );
  };
  return state;
}

beforeEach(() => {
  forgetUsage();
  forgetVisitors();
});

describe("the limits", () => {
  it("stay well inside the free allowance by default and can never be set past it", () => {
    expect(limits({})).toEqual({ budget: 500 * GB, hardStop: 800 * GB });
    expect(
      limits({ MONTHLY_BUDGET_GB: "99999", HARD_STOP_GB: "99999" }),
    ).toEqual({
      budget: 900 * GB,
      hardStop: 950 * GB,
    });
    // The brake cannot sit below the budget, and nonsense falls back to the defaults.
    expect(limits({ MONTHLY_BUDGET_GB: "300", HARD_STOP_GB: "100" })).toEqual({
      budget: 300 * GB,
      hardStop: 300 * GB,
    });
    expect(limits({ MONTHLY_BUDGET_GB: "abc", HARD_STOP_GB: "-5" })).toEqual(
      limits({}),
    );
  });

  it("say open, closed or stop from the bytes used", () => {
    expect(stateFor(0, {})).toBe("open");
    expect(stateFor(499 * GB, {})).toBe("open");
    expect(stateFor(500 * GB, {})).toBe("closed");
    expect(stateFor(799 * GB, {})).toBe("closed");
    expect(stateFor(800 * GB, {})).toBe("stop");
  });
});

describe("reading the usage", () => {
  it("asks for this month so far, for the whole account, with the token, and reads the bytes", async () => {
    const cf = cloudflare({ used: 123 * GB });
    expect(await usedThisMonth(env, { fetcher: cf.fetcher, now: NOW })).toBe(
      123 * GB,
    );
    const [call] = cf.calls;
    expect(call.url).toBe("https://api.cloudflare.com/client/v4/graphql");
    expect(call.init.headers.Authorization).toBe("Bearer account-token");
    expect(JSON.parse(call.init.body).variables).toEqual({
      accountId: "account-id",
      from: "2026-12-01",
      to: "2026-12-25",
    });
  });

  it("counts a month with no relayed data as zero, and refuses answers it cannot trust", async () => {
    expect(
      await usedThisMonth(env, { fetcher: async () => usage(null), now: NOW }),
    ).toBe(0);
    const bad = [
      async () => new Response("no", { status: 500 }),
      async () =>
        new Response(JSON.stringify({ errors: [{ message: "denied" }] })),
      async () =>
        new Response(JSON.stringify({ data: { viewer: { accounts: [] } } })),
      async () => usage(-5),
      async () => usage("lots"),
      async () => {
        throw new Error("network");
      },
    ];
    for (const fetcher of bad)
      await expect(usedThisMonth(env, { fetcher, now: NOW })).rejects.toThrow();
  });
});

describe("handing out logins", () => {
  it("is open below the budget, and reads the usage only once a minute", async () => {
    const cf = cloudflare({ used: 10 * GB });
    expect(await mintingState(env, { fetcher: cf.fetcher, now: NOW })).toBe(
      "open",
    );
    expect(
      await mintingState(env, { fetcher: cf.fetcher, now: NOW + 59_000 }),
    ).toBe("open");
    expect(cf.calls).toHaveLength(1);
    cf.used = 600 * GB;
    expect(
      await mintingState(env, { fetcher: cf.fetcher, now: NOW + 61_000 }),
    ).toBe("closed");
    expect(cf.calls).toHaveLength(2);
  });

  it("closes for the rest of the month once the budget is reached, and no login is made", async () => {
    const cf = cloudflare({ used: 500 * GB });
    const response = await handle(
      new Request("https://filesync-relay.someone.workers.dev/", {
        method: "POST",
        headers: { Origin: "https://filesync-web.someone.workers.dev" },
      }),
      env,
      { fetcher: cf.fetcher },
    );
    expect(response.status).toBe(503);
    expect((await response.json()).error).toBe("relay paused");
    expect(cf.calls.some((c) => c.url.includes("credentials"))).toBe(false);
  });

  it("makes no login when the usage cannot be read, or the guard is not set up", async () => {
    expect(
      await mintingState(env, {
        fetcher: async () => new Response("", { status: 500 }),
        now: NOW,
      }),
    ).toBe("closed");
    forgetUsage();
    const cf = cloudflare();
    const { CLOUDFLARE_API_TOKEN, ...noToken } = env;
    expect(await mintingState(noToken, { fetcher: cf.fetcher, now: NOW })).toBe(
      "closed",
    );
    expect(await mintingState({}, { fetcher: cf.fetcher, now: NOW })).toBe(
      "closed",
    );
    expect(cf.calls).toHaveLength(0);
  });

  it("reopens by itself when a new month starts", async () => {
    const cf = cloudflare({ used: 600 * GB });
    expect(await mintingState(env, { fetcher: cf.fetcher, now: NOW })).toBe(
      "closed",
    );
    cf.used = 0; // the first of the next month: Cloudflare's count starts again
    expect(
      await mintingState(env, {
        fetcher: cf.fetcher,
        now: NOW + 7 * 24 * 3600_000,
      }),
    ).toBe("open");
  });
});

describe("the emergency brake", () => {
  it("does nothing while usage is under the hard stop", async () => {
    const cf = cloudflare({ used: 700 * GB });
    expect(await patrol(env, { fetcher: cf.fetcher, now: NOW })).toBe("ok");
    expect(cf.keyDeleted).toBe(false);
  });

  it("deletes the TURN key, and only that key, once usage reaches the hard stop", async () => {
    const cf = cloudflare({ used: 800 * GB });
    expect(await patrol(env, { fetcher: cf.fetcher, now: NOW })).toBe(
      "stopped",
    );
    const del = cf.calls.find((c) => c.init.method === "DELETE");
    expect(del.url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/account-id/realtime/turn_keys/key-id",
    );
    expect(del.init.headers.Authorization).toBe("Bearer account-token");
    // And the Worker hands out nothing from then on, even before its next reading.
    expect(
      await mintingState(env, { fetcher: cf.fetcher, now: NOW + 1000 }),
    ).toBe("closed");
  });

  it("treats an already deleted key as stopped, and reports when the brake would not pull", async () => {
    const gone = async (url, init = {}) =>
      String(url).endsWith("/graphql")
        ? usage(900 * GB)
        : new Response("", { status: 404 });
    expect(await patrol(env, { fetcher: gone, now: NOW })).toBe("stopped");
    const refused = async (url, init = {}) =>
      String(url).endsWith("/graphql")
        ? usage(900 * GB)
        : new Response("", { status: 403 });
    expect(await patrol(env, { fetcher: refused, now: NOW })).toBe(
      "stop-failed",
    );
  });

  it("does not guess when the usage is unreadable, and stays off without its settings", async () => {
    const cf = cloudflare({ used: 900 * GB });
    expect(
      await patrol(env, {
        fetcher: async () => new Response("", { status: 500 }),
        now: NOW,
      }),
    ).toBe("unreadable");
    expect(await patrol({}, { fetcher: cf.fetcher, now: NOW })).toBe("off");
    expect(
      await patrol(
        { ...env, TURN_KEY_ID: "" },
        { fetcher: cf.fetcher, now: NOW },
      ),
    ).toBe("off");
    expect(cf.calls).toHaveLength(0);
  });
});
