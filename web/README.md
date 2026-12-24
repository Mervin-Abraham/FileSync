# FileSync Web

Send a whole phone backup (or any folder, up to hundreds of GB) from one browser to another, anywhere in the
world. The files go **straight between the two browsers**, encrypted. No server stores or sees them, and the
site itself is just static files, so it can be hosted for free on GitHub Pages.

This is separate from the Python command-line tool in the rest of this repository.

## How it works for two people

1. The sender opens the site, chooses **Send files**, picks a folder or files, and optionally asks for a
   password. They get a short link.
2. The sender sends that link to the receiver in any way they like (chat, email, anything).
3. The receiver opens the link. Nothing else to paste or type, unless the sender set a password.
4. The receiver reviews what is coming, chooses where to save it, and the transfer starts. Both sides see
   progress, speed, what is being sent now and a log.

Both pages must stay open while it runs. If the connection drops, both pages reconnect by themselves through
the same link and carry on from where they stopped. Original file dates are kept in a small manifest.

Chrome and Edge can save straight into a folder you choose. Other browsers save finished files as downloads.

## What is private, and what is not

- **Files:** sent over a WebRTC connection between the two browsers (DTLS encryption). Every 4 MiB piece is
  checked with SHA-256 and sent again if it does not match, and each file gets a whole-file check at the end.
- **The link:** it carries only a random secret after the `#`. Browsers never send that part to any server.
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
npm test           # unit and transfer tests (vitest)
npm run build      # static site in web/out, with the CSP added and SHA256SUMS.txt written
```

To try a transfer on one computer, open the sender's link in a second tab or in another browser. Pasting it
into the sender's own tab is ignored on purpose, so a running transfer is never thrown away.

## Layout

| Folder | What is in it |
| --- | --- |
| `engine/` | The transfer itself: WebRTC link, relay mailbox (MQTT), invitation crypto, piece hashing, sender and receiver jobs, resume, saving to disk. No UI code. |
| `lib/` | The controller that connects the engine to the screens, plus small helpers. |
| `components/` | The screens (React, shadcn/ui, Tailwind). |
| `scripts/` | Post-build steps: add the CSP, write `SHA256SUMS.txt`. |
| `tests/` | Unit tests and in-memory transfer tests. |

The code is plain JavaScript (no TypeScript) on Next.js 16 and React 19, built as a static export.

## Publishing

`.github/workflows/web.yml` tests and builds on every pull request that touches `web/`, and publishes to
GitHub Pages when such a change lands on `main`. One-time setup: in the repository settings, under Pages,
set the source to **GitHub Actions**. The site is then served at `https://<owner>.github.io/FileSync/`.

The build reads `BASE_PATH` (the workflow sets it to `/FileSync`). Leave it unset for local use or for a
custom domain at the root. Any static host works: run `npm run build` and upload `web/out`. The host must serve
HTTPS, because browsers only allow the folder picker and secure random numbers there.

## Limits

- Keep both pages open. Closing the sender's page ends the invitation.
- Nothing is saved from a phone's apps, messages or contacts: this moves ordinary files only.
- It has been tested with two browser profiles on one machine, including drops and reconnects. Test it
  between two real networks before relying on it for something irreplaceable.
