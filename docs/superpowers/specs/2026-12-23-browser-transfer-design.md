# Browser-to-browser transfer ("FileSync Web") — design

Status: built (`web/`). This document was first written as a plan and has been updated to describe
the system as it exists. Where the build differs from the original plan, the section says so.
Supersedes `2026-12-23-internet-transfer-design.md` (Python PC-to-PC with a relay), which was not
built and is kept only as a record of that alternative.

## Intent

Moving a whole-phone backup, or a single multi-GB file, to someone far away should not need a
cable, an install, an account, or a server that holds the data. FileSync Web is a static web app,
hosted for free as plain static files, where one person **sends** and another **receives**, browser to browser,
end to end encrypted, with a live progress view on both sides. The two devices are different every
time.

It sits next to the existing FileSync CLI: the CLI copies phone <-> PC and keeps each file's original
date; FileSync Web carries the PC copy to another PC. Typical use:

old phone -> (FileSync CLI) -> PC folder -> (FileSync Web, internet) -> their PC folder ->
(FileSync CLI) -> new phone

## Who and when

- Two people who can talk to each other by chat or phone call. Either may be on any computer;
  neither has used the tool before. No account, no installed software, nothing remembered afterwards.
- Typical payload: a folder of hundreds of GB (up to ~1M files), or one file of several GB.
- Both people keep their computer awake and the page open for the duration (hours).

## Goals

- Send a chosen folder or files to another browser directly, with nothing stored on any server.
- Strong privacy: no one on the path (network, Wi-Fi, ISP, STUN server, relay, the hosting site) can
  read or alter the data, now or from a later recording.
- No setup for the receiver: open one link. Nothing is pasted back to the sender. The sender can
  add a password.
- Full live visibility on **both** sides: what is being sent, what is done, speed, time left, errors.
- Survives hiccups: flow control, automatic recovery inside a live session, and automatic reconnect
  through the same link after a full drop.
- Verified: every piece and every file is checked end to end after transfer.
- Original dates are not lost (see "Dates").

## Non-goals

- Continuous sync or comparing two folders. Everything selected is sent. (Files already present at
  the destination with the same size are treated as present, not verified, so a finished transfer can
  be continued.)
- Sending when the other person is offline (no store-and-forward).
- A server we run: no relay we operate, no signalling service we operate, no accounts, no analytics.
- Whole-phone backups taken *from a phone browser*. Phones can send files they pick by hand; a full
  backup still goes phone -> PC with the CLI first.
- Hiding that two IP addresses connected, when, and roughly how much.
- Checking free disk space on the receiver (browsers cannot read it): the receiver confirms.

## Anti-goals (a failure even if it "works")

- Any path where the site, a server, or a bystander sees file names or contents.
- A page whose code can silently change under users who rely on it for private backups.
- A way for someone who is not the intended receiver to quietly take the transfer. (The link is a
  secret; a password makes it two secrets. See the threat model for what this does and does not stop.)
- Writing outside the folder the receiver chose, or overwriting their files without saying so.
- A UI that shows "done" when files are unverified or partial.

## Constraints

- Static hosting only (Cloudflare, or any static host), HTTPS, no backend. The app is built in GitHub Actions (Node) and
  published as plain static files (`.github/workflows/web.yml`, `web/cloudflare.config.ts`).
- WebRTC for the connection (public STUN for discovery, no TURN, so some strict networks will not
  connect and the page says so). Encryption of the connection is WebRTC's mandatory DTLS.
- Folder-level saving needs the File System Access API: current Chrome/Edge on desktop only
  (not Firefox, not Safari). Other browsers get a reduced mode (below).
- Nothing is loaded at run time from other sites (no CDN scripts, fonts or analytics). The only
  outside connections are the WebRTC connection itself and the relay brokers (see "Connection
  setup"). The app is plain JavaScript (no TypeScript) on React 19 and Next.js 16 (static export),
  with Tailwind and shadcn/ui, pinned by the lockfile and installed with `npm ci` in CI.
- No secrets, keys or file data in `localStorage`, cookies or any server. Only the theme and the
  overwrite choice are stored.
- Browser limits seen in practice: Chrome closes a data channel with more than ~16 MiB queued (the
  sender stays well under that). Behaviour above ~4 GB per file on Chromium has not yet been tested
  between two real networks.

## Threat model

| Who | Can do | Defence |
|---|---|---|
| Passive sniffer anywhere on the path, recording for years | Reads traffic | WebRTC data channels are DTLS-encrypted with ephemeral keys (forward secrecy), so a later leak of anything does not decrypt old recordings. File names and the manifest travel only inside the channel. |
| Relay broker operator (the public MQTT brokers) | Sees both IP addresses, when they connected, and the encrypted connection details | The details are sealed with AES-GCM under a key made from the link secret (and the password, if set), with the message kind bound in. The broker cannot read, change or forge them, so the DTLS fingerprints inside are authentic. It never sees files. The sender deletes its messages as soon as the browsers connect. |
| Someone who sees the chat or email where the link was sent | Opens the link first | **Not stopped without a password.** The link is the only credential, so whoever opens it first becomes the receiver, and the sender cannot tell them apart. With a password (sent a different way from the link) they also need that. The screens say this. There is no spoken check: it was dropped to keep the receiver's side to "open the link". |
| Active attacker who does not have the link | Tries to impersonate either side | Cannot read the sealed offer or answer and cannot produce a valid one, so cannot get a connection. A wrong password is refused. |
| STUN server operator | Sees both public IP addresses | Accepted; only IPs, never content. The list is in `engine/config.js`. |
| GitHub / the site | Serves the code | Cannot see the data (it never reaches the page's server), but it **could serve changed code**. Mitigations below under "Trust in the page". |
| Malicious sender | Crafts paths (`..\x`, `C:\x`, `CON`), huge sizes, endless files | Receiver sanitises every path (see below), caps counts and sizes, and shows the total for confirmation before writing anything. |
| Tampering or corruption | Flips bits, truncates | Per-piece SHA-256 and a whole-file tree hash, both verified by the receiver; a mismatch re-requests the piece or file. |
| Malware or a malicious browser extension on either computer | Reads the files | **Not defended.** |

## Approaches considered

- **Python FileSync PC to PC with a relay** (the earlier design): robust for hundreds of GB, but
  needs both people to install FileSync and a relay to run. Not built.
- **BitTorrent**: its encryption is only obfuscation and discovery announces who has what.
- **Tailscale or another private network**: needs an install and a sign-in on every device;
  built-in file sending only works between one person's own devices. Wrong for "different devices
  every time".
- **Browser to browser, manual copy and paste of two codes plus a spoken words check** (the first
  version of this design, and built first): serverless, but the receiver had to paste a reply
  back to the sender, and a lost connection needed a new link and a new reply. Tested and found too
  much work for the people involved. Replaced.
- **Browser to browser with a mailbox on public relays (chosen)**: the link carries only a secret.
  The sender leaves its sealed connection details on public MQTT brokers (several at once, over
  secure WebSocket, retained messages); the receiver opens the link, fetches and unseals them,
  and answers the same way. The files still never touch a server. Cost: the brokers see IP
  addresses and encrypted blobs, and the link's secrecy is what protects the transfer.

## Design

### Capability tiers (detected when the page opens, shown at the top)

| Tier | Browser | Can send | Can receive |
|---|---|---|---|
| full | Chrome or Edge, desktop | folders and files | straight into a chosen folder, any size |
| basic | Other desktop browsers | folders and files (folder picker or drag and drop) | file by file as downloads, limited to small transfers |
| phone | Phone and tablet browsers | files picked by hand | small transfers only |

Receiving a large folder on the basic or phone tier is refused with a plain message telling the user
to use Chrome or Edge on a computer. The page refuses to run inside a frame.

### Connection setup (no server of ours)

1. The sender opens the app, picks files, optionally asks for a password, and presses **Create
   link**. The page creates the WebRTC offer, waits for address gathering, derives a key from a
   random 16-byte secret (HKDF; a password is stretched with PBKDF2, 600,000 rounds, and mixed in),
   seals the offer with AES-GCM, and posts it to a mailbox topic on each relay broker. The topic
   names come from a hash of the secret.
2. The page shows a short link: `https://<site>/FileSync/#r=<secret>` (plus `&p=1` when a password
   is set). Everything after `#` is never sent to any server. The sender sends it by any channel.
   A QR code is available next to the link.
3. The receiver opens the link. The page fetches and unseals the offer (asking for the password
   first if the link says so), creates the answer, seals it and posts it to the answer topic.
4. The sender's page picks up the first valid answer. The browsers connect directly. The sender
   then deletes both mailbox messages and closes the relay connections.
5. Both pages mark themselves ready and the transfer starts after the receiver has reviewed the
   plan and chosen where to save.

The offer or answer kind is bound into the encryption, so one cannot be replayed as the other. A
link that is damaged, expired, or opened after the sender closed the page gives a plain message. If
the browsers cannot connect (no usable network addresses, a firewall, a blocked UDP path) the page
gives up 45 seconds after the answer arrives and explains the likely cause.

### Channels

One pre-agreed reliable `control` channel (JSON messages) and 4 reliable `data` channels for
pieces. Messages are 64 KiB; senders stop when a channel's queued bytes pass 8 MiB and continue
at 1 MiB. Messages the other side sends on the control channel before this side has set up its
handlers are kept and replayed, so a fast peer cannot lose its first messages.

### Transfer protocol

- `hello`: protocol version and app version. `confirm`: each side says it is ready (sent
  automatically once the connection is open).
- `plan`: file list streamed in batches: relative path, size, last-modified time. The file count and
  total size are shown to the receiver, who confirms and picks the destination folder.
  A file already at the destination with the same size is marked **Present, not verified**: it is
  not re-sent, and never counted as verified. The finish screen counts the two separately. A
  **Check them** button on the review screen makes both sides hash those files and compare (slow for
  hundreds of GB, so it is opt-in); matches become Verified, mismatches are re-sent.
- Files go in natural order, one file at a time. A file is cut into 4 MiB pieces. Each piece
  carries its index and SHA-256; the receiver verifies it before writing and acknowledges it. The
  sender keeps at most 256 pieces or 64 MiB unacknowledged. A piece is retried up to 3 times.
- After the last piece of a file the sender sends the whole-file tree hash; the receiver compares
  it with its own. On mismatch the file is re-sent (up to 3 times).
- `pause` / `resume` from either side. `stop`. `done` with totals when everything is verified.
- A `.filesync-manifest.json` in the selected folder is not sent as an ordinary file: the sender
  sends its entries in the `plan`, and the receiver **merges** them (below).

### Dates

- Browsers cannot set a saved file's modification date; received files carry the save time.
- The original dates live in `.filesync-manifest.json`. For a folder made by the FileSync CLI that
  file already exists, travels with the data, and the CLI's PC -> phone step stamps the dates from it,
  as it does today.
- For any other folder, the sender reads each file's last-modified time and the receiver writes a
  `.filesync-manifest.json` (same format: `version`, `source`, `files` of `size`, `mtime`, `atime`,
  `birth`, `times_known`; `mtime` filled in, `atime` set equal, `birth` 0, `times_known` true).
- **Merging with a manifest already at the destination** (a second batch, or a CLI folder): entries
  are keyed by path relative to the destination root. Entries for files saved by this transfer
  replace the old ones; entries for files that were skipped (present, same size) keep the existing
  entry; all other entries are kept. Sender times arrive as epoch milliseconds and are stored as
  whole seconds (floor); a sender manifest's `atime`, `birth` and `times_known` are preserved as
  given. The receiver never sends a manifest back.
- A small CLI command "restore dates from the manifest on this PC" is a separate, later change.

### Receiver: writing to disk

- Files are written under the chosen folder only. Relative paths are rebuilt from the sender's
  list after validation (below). Existing files: same size means present, not verified; a different
  size is kept and the incoming file is saved as `name (received 2).ext`, and the summary lists it.
  A switch on the review screen chooses overwrite instead.
- On browsers that cannot save into a folder, each finished file is kept as a download link on the
  finish screen (`DownloadDestination`).
- Progress record: `.filesync-transfer.json` in the destination root: which files are complete
  and which pieces of the current file are verified. It holds no keys. It is deleted when the
  transfer completes.
- **Crash safety limit.** Chrome's writable streams stage data in a temporary file and replace
  the target only when the stream is closed. So: a dropped connection with the tab still open loses
  nothing and continues piece by piece; a crash of the tab or browser loses the file that was in
  progress (completed files are safe). Large single files therefore restart from zero after a crash.

### Path safety on the receiver

Reject or rewrite, and report each case in the summary: absolute paths, `..`, backslash and drive
letters, control characters, empty names, names Windows reserves (`CON`, `NUL`, `COM1`, ...),
trailing dots or spaces, characters Windows forbids (when the receiver is Windows), paths over 240
characters or 64 levels deep, names over 255 bytes, names that collide only by case, and any entry
that is not a regular file. Caps: 2,000,000 files and 4 TiB in total.

### Recovery

- **Inside a live session:** automatic. Flow control; if a data channel closes while the control
  channel lives, it is reopened; an ICE restart is attempted after 3 seconds of "disconnected". A
  heartbeat declares the connection lost after 20 seconds of silence.
- **Connection lost completely:** both pages show "Connection lost. Reconnecting…" and rebuild the
  connection **by themselves through the same link**: the sender leaves a fresh offer in the same
  mailbox (and again every 2 minutes if nobody answers), the receiver picks it up and answers. Nobody
  sends a new link or pastes anything, and a password is kept. Each attempt that does not connect
  within 45 seconds is retried until it works or the person presses Give up. The sender continues
  from the receiver's progress. This needs both pages to stay open.
- **Page closed:** the invitation ends with the sender's page. Pick the same destination folder,
  start a new transfer; the progress record tells what is complete; completed files are recognised
  by size and skipped, the interrupted file restarts.
- The page requests a screen wake lock while a transfer runs and warns that sleeping, closing the
  tab, or a laptop lid will stop it.

### How it is built

- **Two layers in `web/`.** `web/engine/` is framework-free JavaScript: connection, relay mailbox
  (a small MQTT client), invitation crypto, protocol, hashing, file reading and writing, path
  safety, progress accounting. `web/lib/controller.js` connects the engine to the screens and owns
  the browser history. `web/components/` is the interface (React, shadcn/ui, Tailwind). The UI only
  reads state from the controller and sends it commands; it never touches files or the network.
- **No server features.** Next.js is configured as a static export (`output: 'export'`), with the
  base path set by the deploy workflow. No API routes, middleware or request-time code.
- **No DOM manipulation outside React.** No `dangerouslySetInnerHTML` and no direct DOM edits. The
  theme is React state on a wrapper element. Event listeners and the History API are the only
  browser APIs used for navigation.
- **Smooth under load.** The engine publishes progress snapshots 4 times a second, not per chunk.
  The file table is virtualised so a million rows stay fast.
- **Browser history.** Each screen depth has a history entry, so the Back button and swipe-back
  walk up the same steps as the page's Back button. Back during a running transfer asks before
  leaving.
- **Look.** Light by default with an optional graphite dark theme and a "match my system" option.
  Keyboard use, visible focus, narrow windows, reduced motion and plain-language errors are
  requirements.

### Live progress screens

Both sides show the same live state, with the role-specific parts below.

- **Both sides:** a large percentage with a progress bar; tiles for speed, time left, data moved and
  files done; tabs for Overview, Files and Activity. Overview has a speed history graph and a piece
  ribbon (byte-weighted, so large files look large). Files is a searchable, filterable, virtualised
  table of every file with size, status and detail. Activity is the event log. Pause, resume and
  stop (stop asks first). A downloadable diagnostics file helps explain a failed connection.
- **Sender only:** the file picker, the password switch, the link with copy, share, email, WhatsApp
  and QR buttons, and "Waiting for them to open it".
- **Receiver only:** the review of what is coming (count and total), the destination folder, the
  overwrite switch, files saved under a different name, and a list of rewritten or rejected paths.
  On browsers without folder saving, the finish screen lists a save link for each file.
- **Finish screen:** counts, bytes, time, average speed, anything that failed or was renamed, and the
  next step ("run FileSync on this folder to copy it to the new phone; dates come from
  `.filesync-manifest.json`").

### Hosting

- Any static host works. It is set up for **Cloudflare** (assets-only Worker, deployed with the `cf` CLI;
  `web/cloudflare.config.ts`), where serving static files is free and unlimited per Cloudflare's
  documentation and there is a free `*.workers.dev` address. A custom domain is optional.
- Cloudflare reads `out/_headers`, which the build writes, so the page gets **real response headers**: the
  same Content-Security-Policy as the meta tag plus `frame-ancestors 'none'`, `nosniff`, no referrer, a
  restrictive Permissions-Policy, `Cross-Origin-Opener-Policy: same-origin`, and immutable caching for the
  hashed files. The meta-tag policy stays in every page for hosts that cannot send headers (GitHub Pages),
  and the app itself refuses to run inside a frame.
- `.github/workflows/web.yml` tests and builds every pull request that touches `web/` and dry-runs the
  deploy. A push to `main` publishes automatically once the Cloudflare secrets and the `CLOUDFLARE_DEPLOY`
  variable are set; until then publishing is `npm run deploy` by hand.
- The site is served at the root, so no base path is needed. For a host that serves it from a sub-path
  (GitHub Pages), the build reads `BASE_PATH`.
- All pages of one origin share storage, so the app stores nothing sensitive in `localStorage` and
  namespaces what it does store.
- The original plan was a separate immutable folder per release (`/v1/`, `/v1.1/`). That has not been
  built: the site is one deployment that each publish replaces.

### Trust in the page

- Open source in this repo; the app lives in `web/`. The preferred way to publish is the GitHub Actions
  workflow, so what is live is built from the repository; `npm run deploy` publishes from a computer
  with the same build.
- Each build writes `SHA256SUMS.txt` listing the SHA-256 of every file, and the footer shows the
  version, so anyone can check what they were served.
- No third-party scripts, fonts or analytics at run time. A strict Content-Security-Policy: scripts
  only from the site itself plus the hashes of Next.js's few inline scripts, computed at build
  time; connections only to the site and the relay brokers; no cookies; no telemetry; lockfile
  and `npm ci`.
- Anyone can run their own copy from the repo (`web/` served from `localhost`, which browsers treat
  as secure). People sharing something sensitive are told to use their own copy.
- The repository owner account should have two-factor sign-in (a setting on GitHub, not something the repository enforces).
- **Accepted limit:** if the GitHub account or Pages deployment were compromised, malicious code
  could be served to anyone using the hosted copy. The published hashes and running your own copy
  reduce this; signed or reproducible builds are out of scope.

### Settings

Browsers have no `config.py`. Every tunable value (STUN servers, relay brokers, piece size,
channels, flow-control marks, timeouts, caps) is in `web/engine/config.js` with a comment on the
trade-off. Only the theme and the overwrite choice are stored in `localStorage`.

### Testing

- Unit tests (`web/tests/unit.test.js`): path sanitiser, framing, piece planning, progress maths,
  manifest merge, invitation crypto, the MQTT codec and the mailbox against a fake broker, link
  encoding, flow control, the control channel.
- Transfer tests (`web/tests/transfer.test.js`): the sender and receiver jobs against each other
  over in-memory channels: whole transfers, corrupted pieces, dropped connections and resume,
  pause and stop, hostile path lists.
- Controller tests (`web/tests/controller.test.js`): the browser history, a link opened in a busy
  tab, and the helpers the automatic reconnect uses, against a fake browser.
- Run in CI by `.github/workflows/web.yml` on every pull request.
- Checked by hand in two headless Chromium profiles over loopback and the real public brokers:
  plain and password links, wrong password, expired links, a forced network block, forced drops
  and automatic reconnect, and a 200 MB transfer with two forced drops. These checks are not
  automated in the repository.
- **Not yet done:** two real computers on different networks (Windows and Linux, Chrome and Edge)
  with a multi-GB file and a large folder, and a phone browser smoke test.

## Phasing

The planned validation spike (a throwaway one-file transfer between two real computers, with
go/no-go thresholds) was **not run**. The app was built directly on the architecture, and the
real-network measurements the spike was meant to provide are still open (see "Not yet done"). If
they show that large files fail or home links drop too often, the Python design remains the
fallback.

Built, in order: core connection and protocol; resilience (progress record, recovery, path safety,
tiers, caps); the interface and dashboard; the relay mailbox that replaced manual code swapping;
automatic reconnect and browser history; the deploy workflow.

Separately and not built: a CLI "restore dates" command; wireless adb inside the CLI (its own spec);
a TURN option for strict networks.

## Left to the builder (decided during the build)

- Link encoding: a 16-byte secret in base64url after `#r=`; the connection details are sealed and
  carried by the relay, not in the link.
- Piece, message and window sizes, channel count and flow-control thresholds: see `config.js`.
- Hashing: streaming SHA-256 with a per-file tree hash.
- QR: `qrcode-generator`, a small pinned dependency.
- The state-sharing mechanism between controller and UI: a small external store read with
  `useSyncExternalStore`.

## Calls made without the user (to check)

- Public MQTT brokers as the mailbox, three at once so one being down does not matter. They see IP
  addresses and encrypted blobs, never files or plain connection details. Replace them in
  `config.js` to self-host. The public ntfy relay was tried and refused browser requests.
- The link alone is enough to receive; a password is optional. The spoken-words check was dropped
  at the user's request so the receiver has nothing to paste or compare.
- Public STUN servers by default; no TURN; strict networks fail with a clear message.
- A hard connection loss reconnects automatically through the same link as long as both pages stay
  open.
- Manifest entries are merged at the receiver, not copied over or renamed.
- Existing destination files: same size is "present, not verified"; a different size is kept and
  the incoming copy is renamed, unless the receiver chooses overwrite.
- Browser tiers as above; large receiving needs Chrome or Edge on desktop.
- The receiver confirms the total; free space is the receiver's to check.
- No extra encryption layer on top of WebRTC's DTLS for the files themselves.
- Everything is selected for sending; no comparing folders.
- Hosted on Cloudflare's free static hosting (chosen over GitHub Pages because it can send real security
  headers), with the accepted limit stated under "Trust in the page".
