# Browser Transfer Validation Spike Implementation Plan

> **Status: not carried out.** The validation spike below was skipped and FileSync Web was built
> directly (see `docs/superpowers/specs/2026-12-23-browser-transfer-design.md`, "Phasing"). The plan
> also predates the invitation-link design: it uses verification words and a manual reply code, which
> the app no longer has. Kept as a record only. The real-network measurements it describes are still open.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a throwaway browser-to-browser transfer (one file, no folders, minimal UI) that can be run between two real computers to decide go or no-go for FileSync Web.

**Architecture:** Plain ES modules and one HTML page, no framework, no build step. A framework-free engine (framing, flow control, pieces, verification words, link encoding) is unit-tested in Node with fake channels; a thin page wires it to `RTCPeerConnection` and the File System Access API. A synthetic source and a hash-only sink let big transfers be measured without disk.

**Tech Stack:** Browser JS (ES modules), WebRTC data channels, WebCrypto, CompressionStream, Node 18+ built-in test runner, Playwright (dev only, for the loopback test).

**Spec:** `docs/superpowers/specs/2026-12-23-browser-transfer-design.md` (phase 0). This plan implements phase 0 only. Phases 1 to 3 get their own plans after the go/no-go.

## Global Constraints

- Throwaway: everything lives in `web-spike/`, labelled throwaway. Keeping any of it is a new request through the design gate.
- Plain HTML and JavaScript on GitHub Pages, no React (spec phase 0).
- Nothing loaded from other sites at run time; no CDN scripts, fonts or analytics.
- Public STUN only, no TURN: `stun:stun.l.google.com:19302`.
- Pieces are 4 MiB, messages about 64 KiB, 4 data channels by default, sender stops when queued bytes pass a threshold well under 16 MiB.
- Every piece carries SHA-256 and is verified before writing; a mismatch re-requests the piece.
- Verification words are at least 64 bits; the sender sends nothing until its user confirms; a mismatch closes everything.
- The link carries the offer after `#` (never sent to a server); the receiver replies with a reply code.
- No secrets, keys or file data in `localStorage`, cookies or any server.
- **Git: do not stage, commit, push or create branches or workflows runs.** The user permits git actions only when they ask. Leave every change uncommitted; there are no commit steps in this plan.
- Use only the existing `venv/` for Python; this plan needs none. Node dev dependencies stay inside `web-spike/`.

## Review Focus

Inputs the spec implies but no happy-path test covers. Each has a test in the task that owns the code.

1. A reply code or link pasted with spaces, line breaks, or cut short: show a clear error, never hang (Task 2).
2. A link opened with no fragment or a garbled one: say so plainly (Task 2).
3. A file of 0 bytes, smaller than one piece, or an exact multiple of the piece size (Task 5).
4. The other side closing mid-transfer: sender stops queueing and reports failure; memory does not keep growing (Task 4).
5. A corrupted piece: re-sent and verified; after 3 failures the transfer fails and says which piece (Task 5).

## File Structure

```
web-spike/
  README.md            throwaway label, how to run
  package.json         dev scripts only: test, e2e; devDependency: playwright
  config.js            every constant, commented
  framing.js           binary frame encode/decode
  signal.js            offer/answer <-> compact text; link building and parsing
  sas.js               verification words
  flow.js              send with backpressure; RateMeter
  source.js            syntheticSource, fileSource
  sink.js              hashSink, fileSink
  transfer.js          planPieces, treeHash, Sender, Receiver (protocol over abstract channels)
  app.js               page glue: RTCPeerConnection, UI, metrics export
  index.html           minimal page
  test/helpers.js      fakeChannelPair()
  test/*.test.js       unit tests (node --test)
  e2e/loopback.spec.js Playwright two-page loopback test
docs/superpowers/spike/RUNBOOK.md   manual two-computer test and results sheet
.github/workflows/spike-pages.yml   Pages deploy of web-spike/ (created, NOT pushed or run)
```

---

### Task 1: Scaffold, config and framing

**Files:**
- Create: `web-spike/README.md`, `web-spike/package.json`, `web-spike/config.js`, `web-spike/framing.js`
- Test: `web-spike/test/framing.test.js`

**Interfaces:**
- Produces `config.js` exports (all `const`): `STUN_URLS: string[]`, `PIECE_BYTES = 4 * 1024 * 1024`, `CHUNK_BYTES = 64 * 1024`, `DATA_CHANNELS = 4`, `HIGH_WATER_BYTES = 8 * 1024 * 1024`, `LOW_WATER_BYTES = 1024 * 1024`, `WINDOW_PIECES = 8`, `MAX_PIECE_ATTEMPTS = 3`, `ICE_GATHER_TIMEOUT_MS = 5000`, `SPEED_WINDOW_MS = 10000`.
- Produces `framing.js`: `KIND = { DATA: 1, END: 2 }`; `encodeFrame(kind: number, piece: number, offset: number, payload: Uint8Array) -> ArrayBuffer` (9-byte header: kind u8, piece u32, offset u32, big-endian); `decodeFrame(buf: ArrayBuffer) -> { kind, piece, offset, payload: Uint8Array }`, throwing `Error("frame too short")` for under 9 bytes.

- [ ] **Step 1: Write the failing tests** in `framing.test.js`: `round trips a data frame` (kind 1, piece 7, offset 65536, 100 payload bytes come back equal), `END frame carries a 32 byte hash payload`, `empty payload is allowed`, `decodeFrame throws "frame too short" for an 8 byte buffer`.
- [ ] **Step 2: Run** `cd web-spike && node --test test/framing.test.js`. Expected: FAIL, module not found.
- [ ] **Step 3: Create** `package.json` (`"type": "module"`, scripts `test: node --test test/`, `e2e: playwright test e2e/`), `config.js` with a comment above each constant saying what it trades off, `README.md` whose first line says THROWAWAY spike, and implement `framing.js` per the Interfaces block.
- [ ] **Step 4: Run** the same command. Expected: 4 passed.

### Task 2: Link and reply-code encoding

**Files:**
- Create: `web-spike/signal.js`
- Test: `web-spike/test/signal.test.js`

**Interfaces:**
- Produces: `encodeSignal(desc: {type: string, sdp: string}, secret?: Uint8Array) -> Promise<string>` (deflate-raw via `CompressionStream`, then base64url, no padding; a 16-byte secret is prepended before compression when given); `decodeSignal(text: string) -> Promise<{desc: {type, sdp}, secret: Uint8Array | null}>`; `buildLink(baseUrl: string, blob: string) -> string` (`<baseUrl>#s=<blob>`); `parseLink(url: string) -> string` returning the blob. All throw `SignalError` (exported class) with these messages: `"Link has no transfer code"` (no `#s=`), `"Code is damaged or cut short"` (decode or decompress failure).
- `decodeSignal` strips all whitespace, including line breaks, before decoding.

- [ ] **Step 1: Write the failing tests**: `round trips offer with secret`, `round trips answer without secret (secret is null)`, `decode ignores spaces and line breaks inserted every 60 chars`, `truncated code throws SignalError "Code is damaged or cut short"`, `empty string throws the same`, `parseLink on a URL without a fragment throws "Link has no transfer code"`, `parseLink on "#s=" with nothing after throws the same`, and `a typical 3 candidate SDP encodes to under 1800 characters` (use a fixed SDP fixture in `test/fixtures/sample-offer.sdp`; record the actual length in the test name's comment, since QR fit is a spike measurement).
- [ ] **Step 2: Run** `node --test test/signal.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** `signal.js` per Interfaces. Use `crypto.getRandomValues` only in the page, not here: the secret is an argument.
- [ ] **Step 4: Run** the same command. Expected: all pass.

### Task 3: Verification words

**Files:**
- Create: `web-spike/sas.js`, `web-spike/words.js`
- Test: `web-spike/test/sas.test.js`

**Interfaces:**
- `words.js` exports `WORDS: string[]` with exactly 256 distinct lowercase words of 3 to 7 letters, no word a prefix of another.
- `sas.js` exports `fingerprintOf(sdp: string) -> string` (the value of the first `a=fingerprint:` line, lowercased, throwing `Error("no fingerprint")` if absent) and `verificationWords(offerSdp: string, answerSdp: string, secret: Uint8Array) -> Promise<string[]>`: SHA-256 of the UTF-8 text `offerFp + "|" + answerFp + "|" + hex(secret)`, then the first 8 bytes each index `WORDS` (64 bits, 8 words).

- [ ] **Step 1: Write the failing tests**: `WORDS has 256 distinct entries and no prefix collisions`, `same inputs give the same 8 words on both sides`, `changing one character of either fingerprint changes the words`, `changing the secret changes the words`, `swapping offer and answer changes the words`, `fingerprintOf throws "no fingerprint" without the line`.
- [ ] **Step 2: Run** `node --test test/sas.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.** The word list is real content: choose 256 short, common, easy-to-say-aloud English words.
- [ ] **Step 4: Run.** Expected: all pass.

### Task 4: Flow control and speed meter

**Files:**
- Create: `web-spike/flow.js`, `web-spike/test/helpers.js`
- Test: `web-spike/test/flow.test.js`

**Interfaces:**
- Channel shape used everywhere (matches `RTCDataChannel`): `{ send(data), readyState: "open"|"closed"|..., bufferedAmount: number, bufferedAmountLowThreshold: number, addEventListener(type, fn), removeEventListener(type, fn), onmessage }`.
- `test/helpers.js` exports `fakeChannelPair({ drainBytesPerTick = Infinity }) -> [a, b]`: connected fake channels; `send` on one delivers an `onmessage({data})` on the other on a later microtask, `bufferedAmount` rises on send and falls as it drains (firing `bufferedamountlow` when it crosses the threshold), and `a.close()` sets both `readyState = "closed"` and fires `close`.
- `flow.js` exports `sendWithBackpressure(channel, frame: ArrayBuffer, { high = HIGH_WATER_BYTES, low = LOW_WATER_BYTES }) -> Promise<void>`: sets `bufferedAmountLowThreshold = low`; if `bufferedAmount > high` waits for `bufferedamountlow` before sending; rejects with `Error("channel closed")` if the channel is or becomes closed while waiting.
- `flow.js` exports `class RateMeter { constructor(windowMs = SPEED_WINDOW_MS); add(bytes: number, nowMs: number): void; bytesPerSecond(nowMs: number): number; etaSeconds(remainingBytes: number, nowMs: number): number | null }`; `etaSeconds` returns `null` when speed is 0.

- [ ] **Step 1: Write the failing tests**: `does not wait when below the high mark`, `waits while above high and sends once below low` (assert nothing sent while buffered, sent after drain), `queued bytes never exceed high + one frame during a 200 frame run` (slow drain; assert max observed `bufferedAmount`), `rejects "channel closed" when the channel closes while waiting` (Review Focus 4), `RateMeter averages only inside the window`, `RateMeter etaSeconds is null at zero speed`.
- [ ] **Step 2: Run** `node --test test/flow.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** helpers and `flow.js`.
- [ ] **Step 4: Run.** Expected: all pass.

### Task 5: Pieces, sources, sinks and the transfer protocol

**Files:**
- Create: `web-spike/source.js`, `web-spike/sink.js`, `web-spike/transfer.js`
- Test: `web-spike/test/transfer.test.js`

**Interfaces:**
- `source.js`: `syntheticSource(name: string, size: number) -> Source` and `fileSource(file: File) -> Source`, where `Source = { name, size, read(start: number, end: number) -> Promise<Uint8Array> }`. Synthetic bytes are deterministic from the offset (so the receiver's content can be checked) and cheap to produce.
- `sink.js`: `hashSink() -> Sink` and `fileSink(writable: FileSystemWritableFileStream) -> Sink`, where `Sink = { write(position: number, bytes: Uint8Array) -> Promise<void>, close() -> Promise<void> }`; `hashSink` also exposes `bytesWritten: number` and keeps nothing else.
- `transfer.js` exports:
  - `planPieces(size: number, pieceBytes: number) -> { count: number, lengthOf(i: number): number }` (size 0 gives count 0).
  - `treeHash(pieceHashes: Uint8Array[]) -> Promise<string>`: hex SHA-256 of the concatenated piece hashes. (Spike choice: WebCrypto cannot hash incrementally, so the whole-file hash is a hash of piece hashes. Phase 1 chooses the real scheme.)
  - `class Sender { constructor({ source, control, data: Channel[], config, onProgress }); run() -> Promise<{ treeHash: string }> }` and `class Receiver { constructor({ control, data: Channel[], sink, config, onProgress }); run() -> Promise<{ treeHash: string, bytes: number }> }`. `onProgress({ bytesDone, totalBytes, pieceDone, pieceCount })`.
  - Control messages (JSON strings on `control`): `{t:"meta", name, size, pieceBytes}`, `{t:"confirm"}` (each side sends after its user confirms), `{t:"ack", i}`, `{t:"nack", i}`, `{t:"done", treeHash}`, `{t:"abort", reason}`.
  - Behaviour: the sender sends `meta`, then sends no data until it has both sent and received `confirm`. Piece `i` goes on `data[i % data.length]` as `DATA` frames of at most `CHUNK_BYTES` then one `END` frame whose payload is the piece's SHA-256, each through `sendWithBackpressure`. At most `WINDOW_PIECES` pieces are unacknowledged. The receiver reassembles, verifies the hash, writes at `i * pieceBytes`, then `ack`s; a mismatch sends `nack`. The sender re-sends a nacked piece up to `MAX_PIECE_ATTEMPTS` times in total, then rejects with `Error("piece <i> failed verification 3 times")` and sends `abort`. On `abort` or a closed channel both sides reject and stop queueing. When every piece is acked the sender sends `done` with its tree hash; the receiver compares with its own and rejects `Error("tree hash mismatch")` if different.

- [ ] **Step 1: Write the failing tests** using `fakeChannelPair` for control and 4 data channels: `transfers a 20 MiB synthetic file and both tree hashes match`, `size 0 completes with 0 bytes`, `size smaller than one piece completes`, `size exactly 2 pieces completes` (Review Focus 3), `nothing is sent on data channels before both confirms` (assert zero data frames until both `confirm`s), `a corrupted piece is nacked, re-sent and the transfer still completes` (flip a byte in the first frame of piece 1 once), `a piece corrupted every time fails with "piece 1 failed verification 3 times"` (Review Focus 5), `unacked pieces never exceed WINDOW_PIECES`, `closing a data channel mid-transfer rejects both sides and sends no further frames` (Review Focus 4), `abort from either side rejects the other`.
- [ ] **Step 2: Run** `node --test test/transfer.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** the three files per Interfaces. Hash with `crypto.subtle.digest`.
- [ ] **Step 4: Run** `node --test test/`. Expected: every test from Tasks 1 to 5 passes.

### Task 6: The page

**Files:**
- Create: `web-spike/index.html`, `web-spike/app.js`
- No unit tests (browser glue); verified in Task 7.

**Interfaces:**
- Consumes: everything above.
- Page behaviour, each item stable enough for Task 7 to drive by `id`:
  - Mode picker: `#mode-send`, `#mode-receive`. If the URL has `#s=...` the page starts in receive mode with `#offer-in` already filled.
  - Sender: `#file-input` (real file) or `#synthetic-gb` number input (synthetic file of that many GiB, fractions allowed); `#start` creates the `RTCPeerConnection` (config: `STUN_URLS`), the `control` channel and `DATA_CHANNELS` data channels (ordered, reliable, `binaryType = "arraybuffer"`), waits for ICE gathering to complete or `ICE_GATHER_TIMEOUT_MS`, then fills `#link-out` with `buildLink(location.origin + location.pathname, blob)` using a fresh 16-byte secret; `#reply-in` textarea and `#connect` apply the answer.
  - Receiver: after the offer is decoded, creates the answer, gathers, and shows `#reply-out`. Receiver sink choice: `#sink-hash` (default, discard) or `#sink-file` (calls `showSaveFilePicker`; hidden when unsupported).
  - Both: `#words` shows the 8 words once the connection opens; `#match` and `#nomatch` buttons; `#nomatch` closes the connection and shows "Words did not match. Connection closed." and nothing is sent. `#match` sends `{t:"confirm"}`.
  - Progress: `#bytes`, `#speed` (MB/s, from `RateMeter`), `#eta`, `#status` (connecting, waiting for words, sending, verifying, done, failed with the error message), `#conn-type` (direct or relayed, read from `getStats()` selected candidate pair), `#tab-visibility` logging document visibility changes.
  - Errors from `decodeSignal` or `parseLink` appear in `#error` (Review Focus 1 and 2); the page never throws uncaught.
  - Measurements: a one-second sampler records `{ t, bytes, buffered, channelStates, visibility }`; `#export` downloads the samples and an event list (channel open or close, ICE state, wake-lock result) as JSON. The page requests `navigator.wakeLock.request("screen")` while transferring and logs whether it worked.
  - After a successful `showSaveFilePicker` transfer, also log whether `FileSystemFileHandle.move` exists (`typeof handle.move`).

- [ ] **Step 1: Implement** `index.html` (plain, unstyled except for readability; a visible THROWAWAY SPIKE banner; strict `<meta>` CSP allowing only same-origin scripts) and `app.js` per the behaviour list.
- [ ] **Step 2: Serve locally** `cd web-spike && python3 -m http.server 8080` (use the project venv's python if preferred) and open `http://localhost:8080/` in Chrome. Expected: page loads with no console errors; `#mode-send` shows the sender controls.
- [ ] **Step 3: Stop the server** you started (by its process id).

### Task 7: Loopback end-to-end test

**Files:**
- Create: `web-spike/e2e/loopback.spec.js`, `web-spike/playwright.config.js`
- Modify: `web-spike/package.json` (devDependency `playwright`, run `npm install` inside `web-spike/` only)

**Interfaces:**
- Consumes: the page ids from Task 6. The Playwright config starts the static server itself (`python3 -m http.server 8080` in `web-spike/`, `reuseExistingServer: true`).

- [ ] **Step 1: Write the test** `two pages transfer 256 MiB and agree`: open a sender page and a receiver page (two contexts, Chromium, `--use-fake-ui-for-media-stream` not needed); sender sets `#synthetic-gb` to 0.25 and clicks `#start`; read `#link-out`, navigate the receiver to that link; read `#reply-out`, paste into the sender's `#reply-in`, click `#connect`; assert `#words` text is equal on both pages and has 8 words; click `#match` on both; wait for `#status` to read "done" on both (timeout 120 s); assert `#bytes` shows 268435456 on the receiver.
- [ ] **Step 2: Write the test** `mismatch closes and sends nothing`: same setup, click `#nomatch` on the receiver; assert the sender's `#status` shows failure or closed within 10 s and the receiver's byte count is 0.
- [ ] **Step 3: Write the test** `garbled link shows an error and stays usable`: open the page with `#s=abc`; assert `#error` has text "Code is damaged or cut short" and `#mode-send` is still clickable.
- [ ] **Step 4: Install and run** `cd web-spike && npm install && npx playwright install chromium && npm run e2e`. Expected: 3 passed. If the sandbox blocks loopback WebRTC, fix with Chromium flag `--allow-loopback-in-peer-connection`, not by weakening the assertions.
- [ ] **Step 5: Report** the measured loopback speed for the 256 MiB run (it is not a gate, only a sanity check that the pipeline is not the bottleneck).

### Task 8: Runbook, results sheet and Pages workflow file

**Files:**
- Create: `docs/superpowers/spike/RUNBOOK.md`, `.github/workflows/spike-pages.yml`

**Interfaces:**
- `RUNBOOK.md` contains, copied verbatim from the spec's phase 0: the Go and No-go thresholds; then the manual procedure (two computers on different networks, Chrome or Edge on both, open the hosted page, run each test below) and an empty results table with columns Test, Result, Numbers, Notes.
- Tests in the runbook: 5 GB synthetic file with hash sink (must complete and verify); 20 GB synthetic with hash sink (average MB/s against a speed test run at the same time on the slower side); a one-hour run (count manual reconnects); minimised-tab run (speed with the window hidden against visible); a real 2 GB file saved with `#sink-file` then killed mid-file by closing the tab on the receiver (record what is left on disk); rename support (`typeof handle.move`); wake lock result; reply-code length and whether a QR fits; one Firefox or Safari receiver smoke test confirming the page says the folder saving is unavailable.
- `spike-pages.yml`: on `workflow_dispatch` only, uploads `web-spike/` with `actions/upload-pages-artifact` and deploys with `actions/deploy-pages` (permissions `pages: write`, `id-token: write`). It is only created, never pushed or run by this plan.

- [ ] **Step 1: Write both files** as described.
- [ ] **Step 2: Validate** the workflow syntax: `uvx --from check-jsonschema check-jsonschema --builtin-schema vendor.github-workflows .github/workflows/spike-pages.yml`. Expected: `ok -- validation done`.
- [ ] **Step 3: Final check**: `cd web-spike && npm test && npm run e2e`. Expected: all unit and e2e tests pass.
- [ ] **Step 4: Handoff note** in the final report: to run the real test the user must ask for the push and for GitHub Pages to be enabled for the repo (a git action not taken here); until then the page can be served from one computer with `python3 -m http.server` and reached from another over a tunnel or the LAN for a first, non-internet check.

---

## Self-review (done)

- **Spec coverage (phase 0):** one file, no folders, minimal UI (6); two real computers, link and reply code (2, 6); verification words and confirm gate (3, 5, 6); flow control under 16 MiB (4); 4 MiB pieces with hash, nack and resend (5); synthetic source and hash sink for 5 GB and 20 GB runs (5, 6); wake lock, visibility, rename support, QR fit measurements (6, 8); thresholds (8). Phases 1 to 3, the real hashing scheme, the destination folder logic and the visual design are deliberately out of scope.
- **Types:** `Channel`, `Source`, `Sink`, `encodeFrame`, `sendWithBackpressure` and the control message names are used identically in every task that mentions them.
- **Proportion:** the plan is about 1.5 times the spec's phase 0 section; code appears only as signatures.
