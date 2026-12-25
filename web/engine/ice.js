// Which servers help two browsers reach each other.
//
// STUN servers only tell a browser its own public address. A TURN server is a relay: when a direct path is
// impossible, both browsers send to it and it passes the bytes along. Everything the relay carries is already
// sealed end to end (see seal.js), so it learns that a transfer happens and how big it is, never what is in it.
//
// Relay credentials are short-lived and come from a small Worker of ours (relay/index.js), because the key
// that makes them must not be in the page. If it is not set up or too slow the connection simply goes ahead
// with STUN alone.

import { RELAY_URL, STUN_URLS, TURN_FETCH_TIMEOUT_MS } from "./config";

const STUN_ONLY = [{ urls: STUN_URLS }];
const RETRY_AFTER_FAILURE_MS = 60_000;
/** Ask for fresh credentials once less than this is left of their life. */
const REFRESH_MARGIN_MS = 30 * 60_000;

let cache = null; // { servers, expiresAt }
let failedAt = -Infinity;

/** Keep only what a browser can use, and never a relay without a user name and password. Port 53 is blocked by Chrome. */
export function cleanIceServers(list) {
  const out = [];
  for (const entry of Array.isArray(list) ? list : []) {
    const urls = (Array.isArray(entry?.urls) ? entry.urls : [entry?.urls])
      .filter((u) => typeof u === "string")
      .filter((u) => /^(stun|turns?):/i.test(u) && !/:53(\?|$)/.test(u));
    if (!urls.length) continue;
    const isRelay = urls.some((u) => /^turns?:/i.test(u));
    if (isRelay) {
      if (
        typeof entry.username !== "string" ||
        typeof entry.credential !== "string"
      )
        continue;
      out.push({
        urls,
        username: entry.username,
        credential: entry.credential,
      });
    } else out.push({ urls });
  }
  return out;
}

export function forgetIceServers() {
  cache = null;
  failedAt = -Infinity;
}

/** STUN plus, when the site can provide them, relay servers. Never rejects. */
export async function loadIceServers({
  fetcher = globalThis.fetch?.bind(globalThis),
  now = Date.now,
  endpoint = RELAY_URL,
} = {}) {
  if (cache && cache.expiresAt - now() > REFRESH_MARGIN_MS)
    return cache.servers;
  if (!endpoint || !fetcher || now() - failedAt < RETRY_AFTER_FAILURE_MS)
    return cache?.servers ?? STUN_ONLY;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TURN_FETCH_TIMEOUT_MS);
  try {
    const response = await fetcher(endpoint, {
      method: "POST",
      cache: "no-store",
      credentials: "omit",
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`status ${response.status}`);
    const body = await response.json();
    const relay = cleanIceServers(body.iceServers);
    if (!relay.some((s) => s.username)) throw new Error("no relay offered");
    const ttl = Number.isFinite(body.ttl) ? body.ttl : 3600;
    cache = {
      servers: [...STUN_ONLY, ...relay],
      expiresAt: now() + ttl * 1000,
    };
    failedAt = -Infinity;
    return cache.servers;
  } catch {
    failedAt = now();
    return cache?.servers ?? STUN_ONLY;
  } finally {
    clearTimeout(timer);
  }
}
