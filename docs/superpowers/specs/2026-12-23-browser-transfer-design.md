# Browser-to-browser transfer ("FileSync Web") — design

Status: draft for approval. Nothing is built yet.
Supersedes `2026-12-23-internet-transfer-design.md` (Python PC-to-PC with a relay), which stays as
the fallback if the validation phase below fails.

## Intent

Moving a whole-phone backup, or a single multi-GB file, to someone far away should not need a
cable, an install, an account, or a server that holds the data. FileSync Web is a static web app,
hosted on GitHub Pages, where one person **sends** and another **receives**, browser to browser,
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
- Strong privacy: no one on the path (network, Wi-Fi, ISP, STUN server, the hosting site) can read
  or alter the data, now or from a later recording.
- No setup: open a link. A short check of a few words read aloud proves who you are talking to.
- Full live visibility on **both** sides: what is being sent, what is done, speed, time left, errors.
- Survives hiccups: flow control, automatic recovery inside a live session, resume afterwards.
- Verified: every file is checked end to end after transfer.
- Original dates are not lost (see "Dates").

## Non-goals

- Continuous sync or comparing two folders. Everything selected is sent. (Files already present at
  the destination with the same size are treated as present, not verified, so a finished transfer can
  be continued.)
- Sending when the other person is offline (no store-and-forward).
- A server we run: no relay, no signalling service, no accounts, no analytics.
- Whole-phone backups taken *from a phone browser*. Phones can send files they pick by hand; a full
  backup still goes phone -> PC with the CLI first.
- Hiding that two IP addresses connected, when, and roughly how much.
- Checking free disk space on the receiver (browsers cannot read it): the receiver confirms.

## Anti-goals (a failure even if it "works")

- Any path where the site, a server, or a bystander sees file names or contents.
- A page whose code can silently change under users who rely on it for private backups.
- A verification step so weak or so easy to skip that an attacker can sit in the middle.
- Writing outside the folder the receiver chose, or overwriting their files without saying so.
- A UI that shows "done" when files are unverified or partial.

## Constraints

- Static hosting only: GitHub Pages, HTTPS, no backend. The app is built in GitHub Actions (Node) and
  published as plain static files.
- WebRTC for the connection (public STUN for discovery, no TURN by default, so some strict
  networks will not connect). Encryption of the connection is WebRTC's mandatory DTLS.
- Folder-level saving needs the File System Access API: current Chrome/Edge on desktop only
  (not Firefox, not Safari). Other browsers get a reduced mode (below).
- Nothing is loaded at run time from other sites (no CDN scripts, fonts or analytics). The app is
  built from this repo with React and Next.js (static export) plus a short list of dependencies,
  pinned by the lockfile and installed with `npm ci` in CI. Every added dependency is justified in
  its pull request, because this page handles private data.
- No secrets, keys or file data in `localStorage`, cookies or any server. Settings that are not
  sensitive may live in `localStorage`.
- Browser limits seen in practice: Chrome closes a data channel with more than ~16 MiB queued;
  reports exist of transfers failing above ~4 GB on Chromium. Both must be tested, not assumed.

## Threat model

| Who | Can do | Defence |
|---|---|---|
| Passive sniffer anywhere on the path, recording for years | Reads traffic | WebRTC data channels are DTLS-encrypted with ephemeral keys (forward secrecy), so a later leak of anything does not decrypt old recordings. File names and the manifest travel only inside the channel. |
| Active attacker who can alter what the two people send each other (chat, email) | Swaps the link or the reply code to sit in the middle | **Short authentication string**: both screens show the same N words derived from both sides' DTLS fingerprints and the link secret; the people compare them out loud on another channel. The sender sends nothing until its user confirms. The string is at least 64 bits so an attacker cannot grind a matching fake in the minutes a person takes to compare. |
| STUN server operator | Sees both public IP addresses | Accepted; only IPs, never content. The list is configurable. |
| GitHub / the site | Serves the code | Cannot see the data (it never reaches the page's server), but it **could serve changed code**. Mitigations below under "Trust in the page". |
| Someone who gets the link | Tries to connect first | One connection only; the sender sees the words and refuses a stranger. The link is a one-use secret in the URL fragment (not sent to any server). |
| Malicious sender | Crafts paths (`..\x`, `C:\x`, `CON`), huge sizes, endless files | Receiver sanitises every path (see below), caps counts and sizes, and shows the total for confirmation before writing anything. |
| Tampering or corruption | Flips bits, truncates | Per-piece SHA-256 and a whole-file SHA-256, both verified by the receiver; a mismatch re-requests the piece or file. |
| Malware or a malicious browser extension on either computer | Reads the files | **Not defended.** |

## Approaches considered

- **Python FileSync PC to PC with a relay** (the previous design): robust for hundreds of GB, but
  needs both people to install FileSync and a relay to run. Kept as the fallback.
- **BitTorrent**: its encryption is only obfuscation and discovery announces who has what.
- **Tailscale or another private network**: needs an install and a sign-in on every device;
  built-in file sending only works between one person's own devices. Wrong for "different devices
  every time".
- **Browser to browser with a signalling and relay service**: simpler reconnects, but we would run
  and pay for a server and it would see who connects.
- **Browser to browser, serverless (chosen)**: nothing to run; the two people swap one link and one
  reply code. Cost: strict networks fail; a hard connection loss needs a new link; browser limits.

## Design

### Capability tiers (detected when the page opens, shown at the top)

| Tier | Browser | Can send | Can receive |
|---|---|---|---|
| 1 | Chrome or Edge, desktop | folders and files | straight into a chosen folder, any size |
| 2 | Other desktop browsers | folders and files (folder picker or drag and drop) | file by file as downloads, with a warning above ~2 GB per file and no folder structure guarantee |
| 3 | Phone and tablet browsers | files picked by hand | small transfers only, until tested |

Receiving a large folder on tier 2 or 3 is refused with a plain message telling the user to use
Chrome or Edge on a computer.

### Connection setup (no server)

1. The sender opens the app, picks files, and presses **Start**. The page creates the WebRTC
   connection, gathers its network addresses (waits for gathering to finish, with a timeout, so one
   blob is enough), and builds a **link**: `https://<site>/v1/#s=<compressed offer + random secret>`.
   Everything after `#` is never sent to any server.
2. The sender sends the link over any channel (chat, email). The page also shows a QR code when the
   blob fits one.
3. The receiver opens the link. The page reads the offer from the fragment, creates the answer and
   shows a **reply code** (copy button, QR when it fits).
4. The sender pastes or scans the reply code. The connection opens.
5. Both screens show the **verification words** (at least 64 bits, from the two DTLS fingerprints
   plus the link secret). The two people read them out on a phone call. Both press "They match";
   the sender does not send a byte before that. "They don't match" closes everything.

The reply code and the link carry only what WebRTC needs (fingerprint, ICE credentials, addresses,
roles), encoded compactly; the builder chooses the encoding.

### Channels

One pre-agreed reliable `control` channel (JSON messages) and N reliable `data` channels (default 4)
for pieces. Pieces are sent in order across the data channels; messages are ~64 KiB; senders stop when
the channel's queued bytes pass a threshold (well under 16 MiB) and continue on the low-water
event.

### Transfer protocol

- `hello`: protocol version, app version, tier, capabilities.
- `plan`: file list streamed in batches: relative path, size, last-modified time. The file count and
  total size are shown to the receiver, who confirms and picks the destination folder.
  A file already at the destination with the same size is marked **Present, not verified**: it is
  not re-sent, and never counted as verified. A button, "Verify existing files", makes both sides
  hash those files and exchange the results (slow for hundreds of GB, so it is opt-in); matches
  become Verified, mismatches are re-sent. The finish screen counts the two separately.
- Files go in natural order (folder by folder, `E2` before `E10`), one file at a time. A file is cut
  into 4 MiB pieces. Each piece carries its index and SHA-256; the receiver verifies it before
  writing and acknowledges it. The sender never has more than a small window of unacknowledged
  pieces in flight.
- After the last piece of a file the sender sends the whole-file SHA-256 (computed while reading);
  the receiver compares it with its own running hash. On mismatch the file is re-sent.
- `pause` / `resume` from either side. `done` with totals when everything is verified.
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
  replace the old ones (the new copy's dates are the ones to restore); entries for files that were
  skipped (present, same size) keep the existing entry; all other entries are kept. The file is
  rewritten whole, atomically where the browser allows. Sender times arrive as epoch milliseconds
  and are stored as whole seconds (floor); a sender manifest's `atime`, `birth` and `times_known`
  are preserved as given. The receiver never sends a manifest back.
- A small CLI command "restore dates from the manifest on this PC" is a separate, later change.

### Receiver: writing to disk

- Files are written under the chosen folder only. Relative paths are rebuilt from the sender's
  list after validation (below). Existing files: same size means present, not verified (see `plan`); a different size is
  kept and the incoming file is saved as `name (received 2).ext`, and the summary lists it. A
  setting allows overwrite.
- Progress record: `.filesync-transfer.json` in the destination root: which files are complete
  (with their whole-file hash) and which pieces of the current file are verified. It holds no keys.
  It is deleted when the transfer completes.
- **Crash safety limit.** Chrome's writable streams stage data in a temporary file and replace
  the target only when the stream is closed. So: a dropped connection with the tab still open loses
  nothing and continues piece by piece; a crash of the tab or browser loses the file that was in
  progress (completed files are safe). Large single files therefore restart from zero after a crash.
  The validation phase measures whether a better scheme (closing and re-opening, or part files) is
  possible without copying the whole file again.
- Final rename from the partial name: only if the browser supports moving a file handle; otherwise
  the file is written under its final name and the progress record marks it incomplete.

### Path safety on the receiver

Reject or rewrite, and report each case in the summary: absolute paths, `..`, backslash and drive
letters, control characters, empty names, names Windows reserves (`CON`, `NUL`, `COM1`, ...),
trailing dots or spaces, characters Windows forbids (when the receiver is Windows), paths over the
OS limit, names that collide only by case, and any entry that is not a regular file. Total size,
file count and path depth have configurable caps.

### Recovery

- **Inside a live session:** automatic. Flow control; if a data channel closes while the control
  channel lives, reopen it; an ICE restart is attempted over the live control channel.
- **Connection lost completely:** the page shows "Connection lost" and a **Reconnect** button. The
  sender page produces a new link at once; the receiver pastes it into the open tab and replies
  with a new code; the words are compared again. Both tabs keep their state, the sender continues
  from the receiver's progress record. This needs both people for a minute each time, which is the
  price of having no server. The spike measures how often home links really drop. If it is often,
  phase 3 adds an **optional, off-by-default, user-supplied** signalling or TURN address in
  `web/engine/config.ts` (someone who runs their own), so reconnects need no manual swap; it is never part
  of the default and never ours.
- **Later, or on another computer:** pick the same destination folder; the progress record tells
  what is complete; start a new transfer; completed files are recognised by size and skipped, the
  interrupted file restarts.
- The page requests a screen wake lock while a transfer runs and warns that sleeping, closing the
  tab, or a laptop lid will stop it. Behaviour of a minimised or background tab is measured in the
  validation phase.

### How it is built

- **Two layers in `web/`.** `web/engine/` is framework-free TypeScript: connection, verification
  words, protocol, hashing, file reading and writing, path safety, progress accounting. Heavy work
  (hashing, reading and writing files) runs in Web Workers. `web/app/` is the user interface in
  **React with Next.js**, configured as a static export (`output: 'export'`) with a `basePath`
  per released version. The UI only reads state from the engine and sends it commands (start,
  pause, confirm words, reconnect); it never touches files or the network itself.
- **No server features.** No API routes, middleware, server components that run at request time,
  or image optimisation. The link fragment is read in the browser.
- **Smooth under load.** The engine publishes progress snapshots a few times per second, not per
  chunk. The file table is virtualised so a million rows stay fast. Layout and animation never run
  inside the transfer path.
- **The look is custom, not a template.** Visual design (palette, type, layout, motion) is decided
  from mockups before phase 1 and recorded in this document. Requirements regardless of look:
  keyboard use, visible focus, light and dark, narrow windows, reduced motion, readable contrast,
  plain-language errors that say what to do.

### Live progress screens

Both sides show the same live state (the receiver streams acknowledgements; the sender streams
what it is doing), with the role-specific parts below. Everything works with the keyboard, in light
and dark, down to a narrow window, and respects reduced motion.

```
 FileSync Web — Sending to a friend's computer            Direct connection · Verified: amber falcon …
 ──────────────────────────────────────────────────────────────────────────────────────────────────
 Overall   ████████████░░░░░░░░  48%    71.2 of 148 GB     42 MB/s     About 5 h 12 m left
           ▁▂▃▅▆▆▇▆▆▇▇▆▅▆▇▇   speed, last 10 minutes                       [ Pause ]   [ Stop ]

 Now sending                                                          Channel 1-4
   DCIM/Camera/VID_20240611_143201.mp4        2.1 GB   ███████░░░  63%   38 MB/s    piece 322 / 512

 Files        Done 612    Sending 1    Waiting 869    Skipped 14    Failed 0           [ search … ]
 ┌───────────────────────────────────────────────┬──────────┬───────────┬────────────────────┐
 │ Name                                          │ Size     │ Status    │ Detail             │
 ├───────────────────────────────────────────────┼──────────┼───────────┼────────────────────┤
 │ DCIM/Camera/IMG_20240611_143155.jpg           │  4.8 MB  │ Done      │ verified           │
 │ DCIM/Camera/VID_20240611_143201.mp4           │  2.1 GB  │ Sending   │ 63%                │
 │ DCIM/Camera/VID_20240611_150012.mp4           │  1.4 GB  │ Waiting   │                    │
 │ Documents/old/CON.txt                         │  1.0 KB  │ Skipped   │ name not allowed   │
 └───────────────────────────────────────────────┴──────────┴───────────┴────────────────────┘
 Events   14:02 Connected (direct) · 14:02 Words confirmed · 15:40 Piece 118 re-sent (hash mismatch)
```

- **Both sides:** role, connection type (direct or relayed, from the browser's connection stats),
  verification status, overall bar with bytes, speed (smoothed), time left, and a speed history
  graph; the file now in flight with per-file progress, piece number and per-channel speed;
  counters (done, in progress, waiting, skipped, failed); a searchable, filterable table of every
  file with size, status and detail (virtualised, so 1M rows stay fast); an event log (connection,
  retries, mismatches, skipped names); pause, resume and stop (stop asks first); the page title shows
  the percentage.
- **Sender only:** the file picker summary before starting, the link and reply-code steps, the
  "words match" gate.
- **Receiver only:** the destination folder, the total and a free-space reminder before
  confirming, files saved under a different name, and a list of rewritten or rejected paths.
- **Finish screen:** counts, bytes, time, average speed, anything that failed or was renamed, and the
  next step ("run FileSync on this folder to copy it to the new phone; dates come from
  `.filesync-manifest.json`").

### Hosting

- The repository is already public, so GitHub Pages works on the free plan. Default address:
  `https://mervin-abraham.github.io/FileSync/`. A custom domain is optional later.
- Pages sends no custom response headers. The Content-Security-Policy is therefore a `<meta>` tag
  (it cannot set `frame-ancestors`); the app also refuses to run inside a frame, which the folder
  API requires anyway.
- All Pages sites of the account share one origin, so the app stores nothing sensitive in
  `localStorage` and namespaces what it does store.
- Pages deploys a single artifact per run, so the workflow republishes every released version
  directory (`/v1/`, `/v1.1/`, ...) each time, taken from tags, so old versions stay available.

### Trust in the page

- Open source in this repo; the app lives in `web/` and is deployed by a GitHub Actions workflow,
  not by hand.
- Releases are immutable versioned paths (`/v1/`, `/v1.1/`); the footer shows the version and commit.
  Each release publishes the SHA-256 of every file so anyone can check them.
- No third-party scripts, fonts or analytics at run time; a strict Content-Security-Policy (script
  hashes computed at build time for the few inline bootstrap scripts Next.js emits); no cookies; no
  telemetry; lockfile, `npm ci`, and automated dependency alerts.
- Anyone can run their own copy from the repo (`web/` served from `localhost`, which browsers treat
  as secure). People sharing something sensitive are told to use a pinned version or their own copy.
- The repository owner account needs two-factor sign-in, and releases are tagged.
- **Accepted limit:** if the GitHub account or Pages deployment were compromised, malicious code
  could be served to anyone using the hosted copy. Published hashes, pinned versions and running
  your own copy reduce this; signed or reproducible builds are out of scope.

### Settings

Browsers have no `config.py`. Constants (STUN servers, piece size, channels, buffer thresholds,
timeouts, caps, UI limits) are in `web/engine/config.ts` with comments. A few non-sensitive preferences
(theme, overwrite policy, channel count) may be stored in `localStorage`. Nothing sensitive is stored.

### Testing

- Engine logic with a small test runner (Node's built-in one, or Vitest if the app already uses it), run in CI: path sanitiser,
  piece planning and window, progress and ETA maths, resume merge, verification-words derivation,
  link and reply encoding, flow control.
- Two real headless Chromium instances (Playwright) connected over loopback: transfer a generated
  tree, kill the connection mid-file, corrupt a piece, send a hostile path list; assert on files
  and the UI.
- UI: component tests for the progress screens (every state: connecting, waiting for words,
  sending, paused, reconnecting, failed files, finished) and Playwright screenshots of both roles.
- Manual: two real computers over the internet (Windows and Linux, Chrome and Edge) with a 5 GB
  file and a 20 GB folder; one tier-2 and one phone browser smoke test.

## Phasing

0. **Validation spike** (throwaway, plain HTML and JavaScript on GitHub Pages, no React): one file, no folders, minimal UI, between two
   real computers on different networks (Chrome or Edge on both). Measure, then decide:
   - **Go** if a 5 GB file completes and verifies; a 20 GB file sustains at least 15 MB/s on average
     (or at least half of what a speed test shows for the slower side); a one-hour run needs no
     manual reconnect more than once; a minimised tab keeps at least 80% of its speed (if not, the
     app simply tells people to keep the window visible, which is acceptable).
   - **No-go** (use the Python design) if files above ~4 GB fail on current Chrome or Edge even
     after tuning chunk size and channel count; or the average is under 5 MB/s on a link that tests
     faster; or home links drop often enough that manual reconnects are needed more than about once
     an hour.
   - **Restart after a crash is accepted** for the file being written (completed files stay safe).
     It is a no-go only if the measured behaviour is worse than that, for example completed files
     being lost. Measure whether closing and re-opening the writer, or writing part files, gives
     piece-level resume without copying the whole file again; adopt it only if it does.
   - Also record: wake lock behaviour, rename support on file handles, whether the link and reply
     code fit in a QR. These shape phases 1 to 3 but are not gates.
   These thresholds are the author's proposal; change them before the spike if they feel wrong.
1. **Core**: connection, verification words, files and folders, hashing, and the React/Next.js app
   with both progress screens, once the visual design is agreed.
2. **Resilience**: progress record, recovery, reconnect flow, path safety, tiers, caps.
3. **Polish**: QR, sidecar manifest, finish screen, documentation, pinned releases, CI.
4. Separately: a CLI "restore dates" command; wireless adb inside the CLI (its own spec).

## Left to the builder

- Encoding and compression of the link and reply code; the word list and exact verification
  derivation (must meet the 64-bit and binding requirements above).
- Piece and message sizes, channel count, flow-control thresholds, smoothing of speed.
- How to hash large files fast (streaming SHA-256 in a worker, WebCrypto vs a small vendored
  implementation).
- QR library choice (a small, pinned, reviewed dependency); the state-sharing mechanism between
  engine and UI; the virtualised-table library; the exact Next.js version and export settings.
- Test harness details; the release and Pages workflow.

## Calls made without the user (to check)

- Serverless manual link and reply code; a hard connection loss needs a manual reconnect, with an
  optional user-supplied signalling or TURN address as a later escape hatch (off by default).
- Spike go/no-go thresholds as listed in phase 0.
- Manifest entries are merged at the receiver, not copied over or renamed.
- Hosted at the repository's GitHub Pages address, with the accepted limit stated under "Trust in the page".
- Public STUN servers by default; no TURN; strict networks simply fail with a clear message.
- Verification: at least 64 bits as words; the sender holds until its user confirms.
- Existing destination files: same size is "present, not verified" until the optional verify step; a different size is kept and the incoming
  copy is renamed.
- Browser tiers as above; large receiving needs Chrome or Edge on desktop.
- The receiver confirms the total; free space is the receiver's to check.
- No extra encryption layer on top of WebRTC's DTLS.
- Everything is selected for sending; no comparing folders.
- The interface is React with Next.js as a static export, as the user wanted; the engine stays
  framework-free. The visual design is still open and gets decided from mockups.
