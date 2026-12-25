// After `next build`: add a Content-Security-Policy to every page. GitHub Pages cannot send headers,
// so the policy is a <meta> tag. Next.js emits a few small inline scripts; each is allowed by its
// SHA-256 hash, so nothing else can run. Nothing is allowed to load from any other site.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RELAY_BROKERS, RELAY_URL } from "../engine/config.js";

const OUT = fileURLToPath(new URL("../out", import.meta.url));

function* htmlFiles(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* htmlFiles(path);
    else if (name.endsWith(".html")) yield path;
  }
}

/** The policy for a page whose inline scripts have these hashes. */
function buildPolicy(hashes, extra = []) {
  return [
    "default-src 'none'",
    `script-src 'self' ${[...hashes].join(" ")}`.trim(),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    // The relay brokers (to leave and fetch encrypted connection details) and, if set, the Worker that gives out relay logins.
    `connect-src ${["'self'", ...RELAY_BROKERS.map((url) => new URL(url).origin), ...(RELAY_URL ? [new URL(RELAY_URL).origin] : [])].join(" ")}`,
    "manifest-src 'self'",
    // The service worker that streams received files to disk, and the hidden frames that start each download.
    "worker-src 'self'",
    "frame-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "object-src 'none'",
    ...extra,
  ].join("; ");
}

let pages = 0;
const allHashes = new Set();
for (const file of htmlFiles(OUT)) {
  let html = readFileSync(file, "utf8");
  const hashes = new Set();
  for (const match of html.matchAll(
    /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g,
  )) {
    const hash = `'sha256-${createHash("sha256").update(match[1]).digest("base64")}'`;
    hashes.add(hash);
    allHashes.add(hash);
  }
  const meta = `<meta http-equiv="Content-Security-Policy" content="${buildPolicy(hashes)}"/>`;
  html = html.replace(/<head>/, `<head>${meta}`);
  writeFileSync(file, html);
  pages++;
}
console.log(`Content-Security-Policy added to ${pages} page(s).`);

// Hosts that can send response headers (Cloudflare reads this file; GitHub Pages ignores it) get the same
// policy as a real header, which also allows frame-ancestors, plus long caching for the hashed files.
writeFileSync(
  join(OUT, "_headers"),
  `/*
  Content-Security-Policy: ${buildPolicy(allHashes, ["frame-ancestors 'none'"])}
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=(), browsing-topics=()
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Resource-Policy: same-origin
  Strict-Transport-Security: max-age=31536000
  X-Permitted-Cross-Domain-Policies: none
  X-Robots-Tag: noai, noimageai
/_next/static/*
  Cache-Control: public, max-age=31536000, immutable
/sw.js
  Cache-Control: no-cache
`,
);
console.log("Wrote _headers.");
