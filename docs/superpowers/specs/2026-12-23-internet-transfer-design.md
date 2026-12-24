# Internet transfer between two PCs (Send / Receive) — design

Status: SUPERSEDED, not built. FileSync Web (`2026-12-23-browser-transfer-design.md`, built in `web/`)
was built instead. This document is kept only as a record of the Python PC-to-PC alternative, which
remains the fallback if FileSync Web proves unreliable between real networks.

## Intent

FileSync copies a phone to a PC and a PC to a phone, keeping every file's original date. Moving a
whole-phone backup to someone far away today means carrying a drive or using a cloud service. The
goal is a **Send / Receive** mode: one PC sends a folder to another PC over the internet, directly,
privately and resumably, and the files keep their original dates.

The user's real flow is *old phone -> PC -> (internet) -> their PC -> new phone*. FileSync already
does the two phone hops. This project adds only the middle hop, PC to PC. Sending straight from a
phone is out of scope.

Typical size: whole-phone backups of **hundreds of GB**, or single files of several GB. Transfers
will take hours and the connection will drop; both PCs stay online for the duration.

## Goals

- One PC sends a chosen folder; another PC receives it. Both run FileSync (Python).
- **Private and secure against anyone on the path**: network sniffers, the relay or rendezvous
  operator, and anyone who later obtains the recording of the traffic.
- Simple to start: no accounts, no port forwarding, no installs beyond FileSync. A short pairing
  code shared out of band (call, message) starts a transfer.
- Survives drops: automatic reconnect, resume from verified pieces, pause and resume with `p`
  (as today), safe to stop and continue another day.
- Original dates, and the whole manifest, arrive intact so the receiver can feed the files into the
  existing PC -> phone hop with dates preserved.
- Detects any corruption or tampering. A finished transfer is verified end to end.

## Non-goals

- Continuous sync, folder comparison, "skip what is already there" over the internet. Everything
  picked is sent (resume of an interrupted transfer still applies).
- Sending directly from or to a phone. No phone app, no browser mode.
- Sender and receiver being offline at different times (no store-and-forward server).
- Hiding *that* two IP addresses talked, or when, or roughly how much. Traffic metadata is visible
  to the network and to the relay.

## Anti-goals (a failure even if it "works")

- Any design where a relay, the rendezvous server, or a passive observer can read file names or
  contents.
- A short code that can be brute-forced offline from a captured handshake.
- Homemade cryptography. Use well-reviewed primitives and a standard construction.
- A sender able to write outside the receiver's chosen folder (path tricks), overwrite other files,
  or exhaust the receiver's disk without the receiver's confirmation.

## Threat model

| Who | Can do | Defence |
|---|---|---|
| Passive sniffer on any network | Records all traffic, maybe for years | Everything after the pairing handshake is authenticated encryption with keys from an **ephemeral key exchange**. Past traffic stays undecryptable even if the code or a PC key leaks later (forward secrecy). File names and the manifest are sent inside the encrypted channel. |
| Active attacker (man in the middle) | Alters or replaces messages, tries to impersonate | The pairing code is used with a **password-authenticated key exchange (PAKE)**, so an attacker who does not know the code cannot complete it and learns nothing to brute-force offline. Each code allows one attempt; a failed attempt burns it. |
| Relay or rendezvous operator | Sees who connects, when, how much | Cannot read or alter content: it only forwards ciphertext. Treated as untrusted. |
| Someone who learns or guesses the code | Tries to join first | One-time, expires in minutes, single online guess. Optional **verification words** (both screens show the same words; read them aloud) detect a hijack even if the code leaked. |
| Tampering or truncation in transit | Flips bits, drops or reorders pieces | Every piece is authenticated and numbered; a final whole-transfer check against the manifest, which is itself authenticated by the session key. |
| Malicious sender | Crafts file paths like `..\..\x`, huge sizes, symlinks | Receiver normalises and rejects unsafe paths, ignores links, checks free space (existing 1% rule) and shows the total for confirmation before saving anything. |
| Malware on either PC | Reads the files | **Not defended.** End-to-end encryption cannot protect an endpoint that is already compromised. There are no long-term keys or device identities to steal: every session starts from a fresh code. |
| Code shared over an insecure channel | Reads the code and races the receiver | Same as "learns the code": one attempt wins, the other side sees a failure; verification words expose it. |

Longer-term "harvest now, decrypt later" worry: the key exchange should be able to add a
post-quantum component (hybrid with a classical exchange) when a maintained library is available.
Not required for the first version.

## Approaches considered

- **Real BitTorrent (libtorrent).** Proven for huge transfers, but its encryption is obfuscation
  and its discovery publishes who has what. Rejected as the default for private backups.
- **Own transfer over an encrypted direct link, with relay fallback (chosen).** Private by design,
  one simple flow, dates travel in the protocol. Most work; NAT traversal in Python is the main risk.
- **Private overlay (Tailscale, ZeroTier).** Least code, very secure, but both people need that
  service and an account. Kept as a free bonus: the protocol must run over any reachable address,
  so a user already on an overlay can just connect by address.
- **Browser share link (WebRTC).** No install, but browsers cannot set file dates, large transfers
  die with the tab, and there is no resume. Rejected for the stated use.
- **Reuse Syncthing.** Continuous sync, not a one-off backup; loses FileSync's guarantees.

Decision: own protocol, transport-agnostic, encrypted end to end.

## Design

### What the user sees

```
Sender                                   Receiver
Send over the internet                   Receive over the internet
Pick a folder                            Enter code: 7-crossover-clockwork
Code: 7-crossover-clockwork   ------>    Folder to save into: D:\Backups
Waiting for the other side...            1,482 files, 163 GB. Save here? [Y/n]
Connected (direct)  words: amber falcon  Connected (direct)  words: amber falcon
 progress, speed, paused with p, resumes automatically after a drop
```

### Pieces of the system

1. **Rendezvous / relay service** (tiny, stateless, stores nothing). The code maps to a short-lived
   mailbox where the two sides exchange handshake messages and their network addresses. If no direct
   path can be made, it also forwards the encrypted stream. It is untrusted. Default: a public one,
   address configurable (`config.py` default, override in `localsettings.py`). Self-hostable.
2. **Pairing.** Code = a number plus a few words (enough entropy to be safe against the one online
   guess and to make the mailbox unguessable). A PAKE turns the code into a shared secret, then an
   ephemeral key exchange adds forward secrecy. Keys come out of a standard key schedule; separate
   keys per direction.
3. **Connection.** Try a direct connection (hole punching) first; fall back to the relay. Same
   encrypted stream either way. The protocol can also connect to an explicit address.
4. **Transfer protocol** (inside the encrypted channel):
   - The sender sends the manifest: relative paths, sizes, original dates (modified, accessed,
     birth where known) and a hash per piece. This is the existing `.filesync-manifest.json` data.
   - Files are cut into fixed-size pieces, each hashed, each sent as an authenticated, numbered
     frame. The receiver writes pieces into `*.filesync.partial` files (existing scheme), verifies
     each, and records which are done.
   - On reconnect both sides compare what is verified and continue. Pause (`p`) stops sending and
     reconnects later, as today.
   - At the end the receiver checks every file against the manifest, then renames the partials and
     applies the original dates (reusing the existing date-writing code).
5. **Safety on the receiver:** normalised relative paths only, no absolute paths, no `..`, no
   links, nothing outside the chosen folder, size and file-count limits, free-space check, and an
   explicit confirmation of the total before writing.
6. **Settings:** relay address, piece size, code lifetime, connection timeouts, retry/backoff in
   `config.py`; machine-specific addresses only in `localsettings.py`. No codes or keys are ever
   logged or written to disk.

### Pausing, dropped connections and continuing another day

- **A drop inside one live session:** both sides still hold the session keys in memory and simply
  reconnect and continue. No new pairing, no new code.
- **After either program was closed, or on another day:** a **fresh pairing with a new code**. No
  key, ticket or device identity is ever written to disk. What is written is not secret: next to the
  partial files, the receiver keeps the manifest's hash and a map of which pieces are verified.
- On a new session the sender sends its manifest; the receiver compares piece hashes with what it
  already has. Matching pieces are kept, so a changed or replaced file only re-sends the pieces that
  differ, and a sender whose folder no longer matches is told what changed before anything is
  sent. The receiver shows the remaining size and asks for confirmation again.

### Who confirms what

- The **sender holds until its user confirms the other side**: both screens show the verification
  words, and the sender presses Y only if they match what the receiver reads out. Nothing is sent
  before that. This is what actually defends against a leaked code. (A setting can skip the
  comparison for people who accept the risk; the words are still shown.)
- The **receiver confirms the total** before anything is written, as above.

### Platforms and packaging

- Either side may be Windows, Linux (including WSL) or macOS, in any combination, on Python 3.10+.
  The receiver validates paths for **its own** OS: it rejects absolute paths and `..`, and on Windows
  also reserved names (`CON`, `NUL`, ...), trailing dots or spaces, illegal characters, and
  over-long paths; names that would collide only because Windows ignores case are reported, not
  overwritten.
- Dates are restored with what each OS allows (birth time only where it can be set, as today).
- Dependencies come through `requirements.txt` like today (`rich`, `pywin32`). Well-maintained
  third-party packages with prebuilt wheels are acceptable (for example `cryptography`, a PAKE
  package). No frozen executable, no system packages to install.

### Reuse

Resume offsets and partial files, the dashboard and `p` pause key, the date manifest and date
writing, the free-space check, the retry-on-failure summary menu, settings loading.

## Open decision (the user's)

**How much traffic does the default relay carry?** See "Relay" below; this document assumes the
recommended answer until the user decides.

### Relay

Recommended and assumed: the public relay only **introduces** the two PCs and helps them connect
directly (including over IPv6). It does **not** carry full backups. If no direct path can be made
(some strict networks), FileSync says so plainly and offers the alternatives: connect by address
over a private network such as Tailscale, or run your own relay (a setting) and carry the traffic
yourself. This keeps the public relay cheap and the first version smaller. Hole punching works
through most home routers but not all, so some users will need an alternative.

## Phasing

0. Wireless adb inside FileSync (own small spec). Removes the cable, not the adb setup.
1. This project: Send / Receive, PC to PC.
2. Later, if wanted: a phone-side helper for adb-free local Wi-Fi, and phone-direct over internet.

## Left to the builder

- Choice of libraries: PAKE (e.g. SPAKE2 or CPace), the AEAD and key exchange (standard,
  well-reviewed library), and the NAT-traversal and relay mechanism.
- Relay wire protocol, framing, piece size, code word list and length, timeouts and backoff.
- How to run and deploy the default relay.
- Test strategy for the network paths (loopback, simulated drops, a deliberately hostile peer).

## Calls made without the user (to check)

- Public relay by default, address configurable (the relay is untrusted, so this is safe).
- Code expires in 10 minutes and allows one attempt.
- Resuming after a restart or another day always means a fresh code; nothing secret is stored.
- The sender waits for the user to confirm the verification words before sending anything.
- Either side may be Windows, Linux (incl. WSL) or macOS; third-party wheels via `requirements.txt` are fine.
- Post-quantum hybrid is deferred, not required for v1.
- Receiver confirms the total before any file is written.
