# FileSync Web

File transfer on the web: send files or a whole folder (up to hundreds of GB) from one browser to another, anywhere in the
world. The files go **straight between the two browsers**, encrypted. No server stores or sees them, and the
site itself is just static files, so it can be hosted for free (Cloudflare, GitHub Pages or any static host).

This is separate from the Python command-line tool in the rest of this repository. The design, including
what it defends against and what it does not, is in
[`docs/superpowers/specs/2026-12-23-browser-transfer-design.md`](../docs/superpowers/specs/2026-12-23-browser-transfer-design.md).

## How it works for two people

1. The sender opens the site, chooses **Send files**, picks a folder or files, and optionally asks for a
   password. They get a short link.
2. The sender sends that link to the receiver in any way they like (chat, email, anything).
3. The receiver opens the link. Nothing else to paste or type, unless the sender set a password.
4. The receiver reviews what is coming, chooses where to save it, and the transfer starts. Both sides see
   progress, speed, what is being sent now and a log.

If the connection drops, both pages reconnect by themselves through the same link and carry on from where they
stopped. If a page is closed, see **Closing the page and carrying on** below.

**How files are saved.** By default (Chrome, Edge, Firefox and other browsers that can keep files in the browser's
private storage and run a service worker):

1. Each 4 MiB piece is checked with SHA-256 and kept in the browser's private storage, one small file per piece
   (`engine/staging.js`). A piece appears whole or not at all, so closing the page never leaves half a piece.
2. When every piece of a file is there, the whole file is checked against the sender's. Only then is it handed to
   the browser as one ordinary download, straight from the safe copy, through a service worker (`public/sw.js`).
   A damaged file is never handed over: it is asked for again.
3. Once the browser has taken a file, the safe copy is deleted.

So there is no permission to edit files, folders become part of the file name (`DCIM - Camera - IMG_1.jpg`), and a
file exists twice for a while: keep free space of about twice the largest file. The browser may ask once to allow
several downloads (sending the folder as one zip avoids that).

Other ways to save, offered on the review screen: **Save without a safe copy** (files stream to the downloads as
they arrive: no extra space, no resume) and, in Chrome and Edge, **Save into a folder** (keeps the folder structure and
the original dates in a manifest, but asks permission to edit files). A browser with no service worker holds small
transfers (up to 2 GiB) in memory with a Save link per file.

**Closing the page and carrying on.** Progress is kept per transfer, identified by _what_ is being sent (folder
name, file names, sizes and dates), not by the link. If the receiver's page, the sender's page, or both are closed,
the sender picks the same files again and makes a new link; the receiver opens it in the same browser. The review
screen says how much is already safe, and only the missing pieces are sent. The home page lists unfinished
transfers kept on the device, with a **Discard** button (they use disk space until discarded). If the sender's files
changed in the meantime, the whole-file check catches it and the file is fetched again.

**Send as one zip.** On the sender's last screen, **Send as one zip file** turns the chosen files into a single
`.zip` (nothing is compressed: photos and videos do not shrink, and the size stays known) that is worked out on
demand (`engine/zip-source.js`), never stored. The receiver gets one file: one download, no "several downloads"
question, and resuming works the same. Each file is read once first to make its checksum. Archives of 4 GiB or more,
or 65,535 files or more, use the zip64 form.

## What is private, and what is not

- **Files:** sent over a WebRTC connection between the two browsers, sealed twice. WebRTC's own encryption (DTLS)
  is the outer layer. Inside it, every message is sealed again with AES-256-GCM under keys that come from a
  **post-quantum hybrid key exchange (X25519 + ML-KEM-768, "X-Wing")** run between the two browsers
  (`engine/seal.js`, `engine/secure-channel.js`, using the audited `@noble/post-quantum` library), mixed with the
  256-bit link secret and the password. Recorded traffic cannot be opened later even by a quantum computer, and a
  middleman on the relay cannot take part in the exchange without the link. A wrong link or password, an altered,
  repeated or reordered message, or an older page that cannot do the exchange ends the connection; there is no
  fallback to a weaker mode. Every 4 MiB piece is checked with SHA-256 and sent again if it does not match, and each
  file gets a whole-file check at the end.
- **The link:** it carries only a random secret after the `#`. Browsers never send that part to any server.
- **Who can receive:** whoever opens the link first. There is no spoken check and the sender cannot tell
  who answered, so treat the link like a key: send it only to the person you mean. For anything private,
  ask for a **password** when you create the link and send it by a different route from the link (say, the
  link in a chat and the password on a phone call). Without the password, a link that leaks is enough to
  take the transfer. A wrong password is refused.
- **Meeting up:** to let two browsers find each other, the sender leaves its connection details on public
  message relays (MQTT over WebSocket), encrypted with a key made from the link secret and the optional
  password. The relays can see both IP addresses and the encrypted blobs, but not the files or the details.
  The sender deletes the blobs as soon as the browsers connect, and the link only works while the sender's page
  is open.
- **STUN and the relay:** public Google and Cloudflare STUN servers help the browsers learn their public address. If
  two browsers cannot reach each other directly (strict firewalls, many mobile carriers, some VPNs), the data goes
  through a **Cloudflare TURN relay** instead (see **Relay** below). The relay carries only bytes sealed as above: it
  learns that a transfer happens, between which two addresses and how big, never what is in it. The header chip says
  whether the connection is direct or relayed.
- **The site:** a strict Content Security Policy limits the page to itself and the relays, and each release ships
  `SHA256SUMS.txt` so you can check the files you were served.

What this does not hide: the two IP addresses and the size of the transfer are visible to the public relays used for
the handshake and, when it is used, to the TURN relay. Anyone who has the whole link (and password) is a receiver.
Links made before the post-quantum update are refused with a message asking for a new one.

## Run it locally

Needs Node.js 20.9 or newer.

```bash
cd web
npm install
npm run dev        # http://localhost:3000
npm test           # unit, transfer and controller tests (vitest)
npm run build      # static site in web/out, with the CSP added and SHA256SUMS.txt written
```

To try a transfer on one computer, open the sender's link in a second tab or in another browser. Pasting it
into the sender's own tab is ignored on purpose, so a running transfer is never thrown away.

## Layout

| Folder        | What is in it                                                                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `engine/`     | The transfer itself: WebRTC link, relay mailbox (MQTT), invitation crypto, piece hashing, sender and receiver jobs, resume, saving to disk. No UI code. |
| `lib/`        | The controller that connects the engine to the screens, plus small helpers.                                                                             |
| `components/` | The screens (React, shadcn/ui, Tailwind).                                                                                                               |
| `scripts/`    | Post-build steps: add the CSP, write `SHA256SUMS.txt`.                                                                                                  |
| `relay/`      | The small separate Worker that hands out short-lived Cloudflare TURN logins (see **Relay**). Not part of the site's files.                              |
| `public/`     | `sw.js` (streams files to downloads) and `robots.txt`.                                                                                                  |
| `tests/`      | Unit tests, in-memory transfer tests (sender against receiver), and controller tests (browser history, reconnect helpers).                              |

The code is plain JavaScript (no TypeScript) on Next.js 16 and React 19, built as a static export.

## Publishing

The site is plain static files, so any host works. It is set up for **Cloudflare**, where serving static files is
free and unlimited (per Cloudflare's documentation; the site is about 30 files, far under the 20,000-file and
25 MiB-per-file limits) and the host can send real response headers.

**Publish by hand** (first time, or whenever you like):

```bash
cd web
npx --yes cf@1 auth login     # opens a browser to approve access; once per machine
npm run deploy                # builds, then uploads web/out
```

`cf` prints the address, a free `*.workers.dev` one by default. `cloudflare.config.ts` holds the site's name and
its 404 behaviour. To use your own domain, add it in the Cloudflare dashboard.

**Publish automatically:** `.github/workflows/web.yml` tests and builds every pull request and dry-runs the
deploy. To make a change that lands on `main` go live by itself, add the repository secrets
`CLOUDFLARE_API_TOKEN` (a token that may edit Workers) and `CLOUDFLARE_ACCOUNT_ID`, then set the repository
variable `CLOUDFLARE_DEPLOY` to `true`. Until then the workflow only tests and builds.

**What the host adds:** the build writes `out/_headers`, which Cloudflare turns into real headers: the same
Content-Security-Policy as the page's meta tag plus `frame-ancestors 'none'` (so the page cannot be framed),
`nosniff`, no referrer, no camera or microphone, and one-year caching for the hashed files. Hosts that ignore
`_headers` still get the meta-tag policy.

**Traffic rules, and what they can and cannot do:**

- `public/robots.txt` turns away the known AI crawlers (GPTBot, ClaudeBot, Google-Extended, PerplexityBot, CCBot,
  Bytespider, Applebot-Extended, Amazonbot, Meta and others) and carries Cloudflare's `Content-Signal` line
  (`ai-train=no, ai-input=no`) while still welcoming ordinary search engines. Every page also gets
  `X-Robots-Tag: noai, noimageai`. Both are requests that well-behaved crawlers honour; they cannot force a rude one.
- The headers also set `Cross-Origin-Resource-Policy: same-origin`, a one-year `Strict-Transport-Security`,
  and switch off ad-topic APIs. Cloudflare's network absorbs floods of traffic (DDoS protection) on every plan,
  with nothing to set up.
- Blocking a crawler by force, and limiting requests per visitor, are **zone** features of Cloudflare, so they
  need your own domain added to Cloudflare, not a `*.workers.dev` address. With a domain: turn on
  Security > Bots > Block AI bots (or AI Crawl Control), and add a rate limiting rule for requests to `/` (for
  example 60 per minute per IP, action Block for a minute). The files are the only thing the site serves, so there
  is nothing else to protect behind them.
- Not covered by any of this: the public MQTT relays used for the handshake (their traffic is a few small encrypted
  messages) and the direct WebRTC connection between the two browsers, which never touches this site or Cloudflare.

**Another host:** run `npm run build` and upload `web/out`. It must be served over HTTPS, because browsers only
allow the folder picker and secure random numbers there. If it is served from a sub-path (GitHub Pages at
`/FileSync/`), set `BASE_PATH=/FileSync` for the build.

## Relay (TURN fallback)

A relay needs a login that must not be in the page, so a tiny Worker (`relay/index.js`) mints one on request, valid for
2 hours, using a Cloudflare TURN key. It is deployed separately from the site and only the site's own addresses may
ask. Without it the app works as before, with STUN only.

**Cost cap.** Cloudflare bills relayed data per GB sent to the browsers (1,000 GB a month free, then $0.05 per GB) and
has no setting that stops service at a limit, so the Worker enforces one itself (`relay/budget.js`). It reads the real
month-to-date usage from Cloudflare's TURN analytics (about 30 seconds behind) and:

1. **Over 500 GB:** hands out no new logins until the month rolls over. Relaying winds down as the 2-hour logins run
   out, and the app carries on with direct connections only.
2. **Over 800 GB:** an every-minute check **deletes the TURN key**, so Cloudflare rejects every login made with it.
   This is the emergency brake for a flood of misuse. Relaying then stays off until you create a new key and set its two
   secrets again.
3. **If the usage cannot be read, or the Worker is missing its settings, it hands out nothing.** Relaying is never on
   without the guard.

Both limits can be changed with the `MONTHLY_BUDGET_GB` and `HARD_STOP_GB` settings but never raised past the free
allowance (900 and 950 GB at most). Honest limits of this: it is a guard built on Cloudflare's reporting, not a
billing feature. Between two readings, data already flowing keeps flowing (one connection is limited to roughly 50 to
100 Mbps, about 0.4 to 0.75 GB a minute), and the numbers are a little behind. With the defaults that leaves 200 GB of
room under the free allowance, which a minute of misuse cannot reach. Also set a Cloudflare billing alert as a second line.

Set up once:

```bash
# 1. Create a TURN key (note its id and secret) and an API token that may read Account Analytics
#    and edit Realtime (dashboard: My Profile > API Tokens, or `cf accounts tokens create`).
cd web/relay
npm install
npm run deploy                                   # publishes the Worker (filesync-relay) and its every-minute check
for name in TURN_KEY_ID TURN_KEY_API_TOKEN CLOUDFLARE_ACCOUNT_ID CLOUDFLARE_API_TOKEN; do
  npx --yes cf@1 workers secrets update "$name" --script-name filesync-relay
done
# 2. Tell the site where the Worker is, when it is built (not stored in the repository):
NEXT_PUBLIC_RELAY_URL=https://filesync-relay.<your-subdomain>.workers.dev npm run build
```

For automatic builds, set `NEXT_PUBLIC_RELAY_URL` as a build variable in Cloudflare. Sites on a custom domain are
added with the Worker's `ALLOWED_ORIGINS` setting (comma-separated origins). Per-visitor limits in the Worker
(20 logins an hour) are best-effort friction only; the cost cap above is what bounds spending.

## Limits

- The sender's page must be open for the link to work. If it is closed, the sender picks the same files again and makes
  a new link; what the receiver already holds is not sent again.
- Nothing is saved from a phone's apps, messages or contacts: this moves ordinary files only.
- It has been tested with two browser profiles on one machine through the real public relays, including
  forced drops and reconnects, but not yet between two real networks. Test it that way before relying on it
  for something irreplaceable.
