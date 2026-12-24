// After `next build`: add a Content-Security-Policy to every page. GitHub Pages cannot send headers,
// so the policy is a <meta> tag. Next.js emits a few small inline scripts; each is allowed by its
// SHA-256 hash, so nothing else can run. Nothing is allowed to load from any other site.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RELAY_BROKERS } from "../engine/config.js";

const OUT = new URL("../out", import.meta.url).pathname;

function* htmlFiles(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* htmlFiles(path);
    else if (name.endsWith(".html")) yield path;
  }
}

let pages = 0;
for (const file of htmlFiles(OUT)) {
  let html = readFileSync(file, "utf8");
  const hashes = new Set();
  for (const match of html.matchAll(
    /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g,
  )) {
    hashes.add(
      `'sha256-${createHash("sha256").update(match[1]).digest("base64")}'`,
    );
  }
  const policy = [
    "default-src 'none'",
    `script-src 'self' ${[...hashes].join(" ")}`.trim(),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    // The relay brokers: the only other place the page talks to, and only to leave and fetch encrypted connection details.
    `connect-src 'self' ${RELAY_BROKERS.map((url) => new URL(url).origin).join(" ")}`,
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "object-src 'none'",
  ].join("; ");
  const meta = `<meta http-equiv="Content-Security-Policy" content="${policy}"/>`;
  html = html.replace(/<head>/, `<head>${meta}`);
  writeFileSync(file, html);
  pages++;
}
console.log(`Content-Security-Policy added to ${pages} page(s).`);
