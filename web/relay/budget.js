// The spend guard for the relay: it keeps relayed data inside Cloudflare's free allowance.
//
// Cloudflare bills TURN by the data it sends to the browsers: the first 1,000 GB a month is free, then $0.05 per GB.
// It has no setting that stops service at a limit, so this Worker does it itself, in two steps, reading the real
// usage from Cloudflare's TURN analytics (fresh to about 30 seconds):
//
//   1. Over the BUDGET (default 500 GB): stop handing out new logins. Relaying winds down on its own as the
//      logins already given out expire (a couple of hours), and the app carries on with direct connections only.
//   2. Over the HARD STOP (default 800 GB): delete the TURN key, which makes Cloudflare reject every login made
//      with it. This is the emergency brake for a flood of misuse; it needs a new key to turn relaying back on.
//
// If the usage cannot be read, nothing is handed out. The settings cannot be raised past the free allowance.

const GB = 1e9; // the smaller reading of "GB", so these limits trip a little early rather than late
const DEFAULT_BUDGET_GB = 500;
const DEFAULT_HARD_STOP_GB = 800;
const MAX_BUDGET_GB = 900;
const MAX_HARD_STOP_GB = 950;
const CACHE_MS = 60 * 1000;
const API = "https://api.cloudflare.com/client/v4";

const QUERY = `query turnUsage($accountId: String!, $from: Date!, $to: Date!) {
  viewer { accounts(filter: { accountTag: $accountId }) {
    callsTurnUsageAdaptiveGroups(limit: 1, filter: { date_geq: $from, date_leq: $to }) { sum { egressBytes } }
  } }
}`;

function clamp(value, fallback, min, max) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0
    ? Math.min(Math.max(n, min), max)
    : fallback;
}

/** The two limits, in bytes. The hard stop can never be below the budget, and neither can pass the free allowance. */
export function limits(env = {}) {
  const budget = clamp(
    env.MONTHLY_BUDGET_GB,
    DEFAULT_BUDGET_GB,
    1,
    MAX_BUDGET_GB,
  );
  const hardStop = clamp(
    env.HARD_STOP_GB,
    DEFAULT_HARD_STOP_GB,
    budget,
    MAX_HARD_STOP_GB,
  );
  return { budget: budget * GB, hardStop: hardStop * GB };
}

/** "closed": stop handing out logins. "stop": delete the key. "open": carry on. */
export function stateFor(usedBytes, env) {
  const { budget, hardStop } = limits(env);
  return usedBytes >= hardStop
    ? "stop"
    : usedBytes >= budget
      ? "closed"
      : "open";
}

function configured(env) {
  return Boolean(env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN);
}

const day = (date) => date.toISOString().slice(0, 10);

/** Bytes of TURN data sent so far this calendar month (UTC), across the whole account. Throws if unreadable. */
export async function usedThisMonth(
  env,
  { fetcher = fetch, now = Date.now() } = {},
) {
  const today = new Date(now);
  const from = new Date(
    Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1),
  );
  const answer = await fetcher(`${API}/graphql`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query: QUERY,
      variables: {
        accountId: env.CLOUDFLARE_ACCOUNT_ID,
        from: day(from),
        to: day(today),
      },
    }),
  });
  if (!answer.ok) throw new Error(`usage unavailable (${answer.status})`);
  const body = await answer.json();
  if (body?.errors?.length) throw new Error("usage unavailable");
  const accounts = body?.data?.viewer?.accounts;
  if (!Array.isArray(accounts) || accounts.length !== 1)
    throw new Error("usage unavailable");
  const bytes = Number(
    accounts[0]?.callsTurnUsageAdaptiveGroups?.[0]?.sum?.egressBytes ?? 0,
  );
  if (!Number.isFinite(bytes) || bytes < 0)
    throw new Error("usage unavailable");
  return bytes;
}

let cached = null; // { at, bytes } for this machine only

export function forgetUsage() {
  cached = null;
}

/** The state for handing out a login: re-reads at most once a minute, and says "closed" when it cannot read. */
export async function mintingState(
  env,
  { fetcher = fetch, now = Date.now() } = {},
) {
  if (!configured(env)) return "closed";
  if (!cached || now - cached.at >= CACHE_MS) {
    try {
      cached = { at: now, bytes: await usedThisMonth(env, { fetcher, now }) };
    } catch {
      return "closed";
    }
  }
  const state = stateFor(cached.bytes, env);
  return state === "stop" ? "closed" : state;
}

/** Cloudflare's emergency brake: delete the TURN key. Returns true when Cloudflare confirms it is gone (or already gone). */
async function stopRelay(env, { fetcher = fetch } = {}) {
  const answer = await fetcher(
    `${API}/accounts/${encodeURIComponent(env.CLOUDFLARE_ACCOUNT_ID)}/realtime/turn_keys/${encodeURIComponent(env.TURN_KEY_ID)}`,
    {
      method: "DELETE",
      headers: { Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` },
    },
  );
  return answer.ok || answer.status === 404;
}

/** Run every minute: read the real usage and pull the brake if it is past the hard stop. */
export async function patrol(env, { fetcher = fetch, now = Date.now() } = {}) {
  if (!configured(env) || !env.TURN_KEY_ID) return "off";
  let used;
  try {
    used = await usedThisMonth(env, { fetcher, now });
  } catch {
    return "unreadable";
  }
  cached = { at: now, bytes: used };
  if (stateFor(used, env) !== "stop") return "ok";
  return (await stopRelay(env, { fetcher })) ? "stopped" : "stop-failed";
}
