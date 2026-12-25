// FileSync Web relay credentials: a very small Worker that hands out short-lived Cloudflare TURN logins.
//
// A TURN relay carries a transfer when two browsers cannot reach each other directly. The key that makes the
// logins must never be in the web page, so the page asks this Worker for a login instead. The relay only ever
// sees bytes that are already sealed end to end (see ../engine/seal.js); this Worker never sees any transfer.
//
// Secrets (set with `cf workers secrets update`, never committed):
//   TURN_KEY_ID           the id of the Cloudflare TURN key
//   TURN_KEY_API_TOKEN    that key's secret
//   CLOUDFLARE_ACCOUNT_ID the account the TURN key belongs to (for reading usage)
//   CLOUDFLARE_API_TOKEN  an API token that may read Account Analytics and edit Realtime (see budget.js)
// Optional settings:
//   ALLOWED_ORIGINS       comma-separated site addresses allowed to ask, if the sites are not on the same
//                         workers.dev account as this Worker
//   MONTHLY_BUDGET_GB, HARD_STOP_GB   the spend guard's limits (budget.js); they cannot pass the free allowance
//
// Without the last two secrets the Worker hands out nothing: relaying is never on without the spend guard.

import { mintingState, patrol } from "./budget";

// Short, so that when the spend guard closes the relay the logins already given out run dry within two hours.
// A transfer that outlasts one simply reconnects with a fresh login (and carries on from where it stopped).
export const CREDENTIAL_TTL_SECONDS = 2 * 60 * 60;
// Best effort only: a Worker's memory is per machine and short lived, so this slows a script that hammers the
// endpoint but is not a guarantee. What actually bounds the cost is the spend guard in budget.js.
export const MAX_LOGINS_PER_HOUR = 20;
const WINDOW_MS = 60 * 60 * 1000;
const MAX_TRACKED = 5000;
const recent = new Map(); // visitor -> { start, count }

export function originAllowed(origin, requestUrl, env = {}) {
  if (!origin) return false;
  let host;
  try {
    host = new URL(origin);
  } catch {
    return false;
  }
  const listed = String(env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (listed.includes(host.origin)) return true;
  // Same account on workers.dev: "x.<account>.workers.dev" may ask "relay.<account>.workers.dev".
  const mine = new URL(requestUrl).hostname.split(".");
  if (mine.slice(-2).join(".") !== "workers.dev" || mine.length < 4)
    return false;
  const account = mine.slice(-3).join(".");
  return host.protocol === "https:" && host.hostname.endsWith(`.${account}`);
}

function withinLimit(visitor, now = Date.now()) {
  const entry = recent.get(visitor);
  if (!entry || now - entry.start >= WINDOW_MS) {
    if (recent.size >= MAX_TRACKED) recent.clear();
    recent.set(visitor, { start: now, count: 1 });
    return true;
  }
  entry.count += 1;
  return entry.count <= MAX_LOGINS_PER_HOUR;
}

export function forgetVisitors() {
  recent.clear();
}

/** Only what a browser can use: STUN and TURN addresses, and never port 53 (Chrome blocks it). */
export function usableServers(servers) {
  const out = [];
  for (const server of Array.isArray(servers) ? servers : []) {
    const urls = (Array.isArray(server?.urls) ? server.urls : [server?.urls])
      .filter((u) => typeof u === "string")
      .filter((u) => /^(stun|turns?):/i.test(u) && !/:53(\?|$)/.test(u));
    if (!urls.length) continue;
    const relay = urls.some((u) => /^turns?:/i.test(u));
    if (!relay) out.push({ urls });
    else if (
      typeof server.username === "string" &&
      typeof server.credential === "string"
    )
      out.push({
        urls,
        username: server.username,
        credential: server.credential,
      });
  }
  return out;
}

function reply(body, status, origin) {
  const headers = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    Vary: "Origin",
  };
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Methods"] = "POST, OPTIONS";
  }
  return new Response(JSON.stringify(body), { status, headers });
}

export async function handle(request, env, { fetcher = fetch, now } = {}) {
  const origin = request.headers.get("Origin");
  const allowed = originAllowed(origin, request.url, env);
  if (request.method === "OPTIONS")
    return allowed
      ? new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Methods": "POST, OPTIONS",
            "Access-Control-Max-Age": "86400",
            Vary: "Origin",
          },
        })
      : reply({ error: "not allowed" }, 403, null);
  if (request.method !== "POST")
    return reply({ error: "use POST" }, 405, allowed ? origin : null);
  if (!allowed) return reply({ error: "not allowed" }, 403, null);
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN)
    return reply({ error: "relay not set up" }, 503, origin);
  // The spend guard comes before anything is handed out.
  if ((await mintingState(env, { fetcher, now: now?.() })) !== "open")
    return reply({ error: "relay paused" }, 503, origin);
  const visitor = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (!withinLimit(visitor, now?.()))
    return reply({ error: "too many requests" }, 429, origin);
  let answer;
  try {
    answer = await fetcher(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ttl: CREDENTIAL_TTL_SECONDS }),
      },
    );
  } catch {
    return reply({ error: "relay unavailable" }, 502, origin);
  }
  if (!answer.ok) return reply({ error: "relay unavailable" }, 502, origin);
  const servers = usableServers((await answer.json())?.iceServers);
  if (!servers.some((s) => s.username))
    return reply({ error: "relay unavailable" }, 502, origin);
  return reply(
    { iceServers: servers, ttl: CREDENTIAL_TTL_SECONDS },
    200,
    origin,
  );
}

export default {
  fetch: (request, env) => handle(request, env),
  // Every minute: read the real usage and pull the emergency brake if it is far past the budget.
  scheduled: (_controller, env, context) => context.waitUntil(patrol(env)),
};
