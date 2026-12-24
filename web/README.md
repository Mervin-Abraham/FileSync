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

Both pages must stay open while it runs. If the connection drops, both pages reconnect by themselves through
the same link and carry on from where they stopped. Original file dates are kept in a small manifest.

**How files are saved.** By default each file goes to the browser's downloads while it is still arriving, through a small
service worker (`public/sw.js`): any size, nothing held in memory, no permission to edit files, and folders become part of
the file name (`DCIM - Camera - IMG_1.jpg`). The browser may ask once to allow several downloads. Chrome and Edge also offer
**Save into a folder**, which keeps the folder structure and lets an interrupted transfer carry on later, but asks
permission to edit files. A browser with no service worker support holds small transfers (up to 2 GiB) in memory with a
Save link per file.

## What is private, and what is not

- **Files:** sent over a WebRTC connection between the two browsers (DTLS encryption). Every 4 MiB piece is
  checked with SHA-256 and sent again if it does not match, and each file gets a whole-file check at the end.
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
- **STUN:** public Google and Cloudflare STUN servers help the browsers learn their public address.
- **The site:** a strict Content Security Policy limits the page to itself and the relays, and each release ships
  `SHA256SUMS.txt` so you can check the files you were served.

Some networks (strict firewalls, some mobile carriers, some VPNs) block direct connections. There is no TURN
relay, so in that case the page says it could not connect and explains what to try.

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

## Limits

- Keep both pages open. Closing the sender's page ends the invitation.
- Nothing is saved from a phone's apps, messages or contacts: this moves ordinary files only.
- It has been tested with two browser profiles on one machine through the real public relays, including
  forced drops and reconnects, but not yet between two real networks. Test it that way before relying on it
  for something irreplaceable.
