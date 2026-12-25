// Every tunable value of FileSync Web lives here, with the trade-off it controls.
// Nothing here is secret. Nothing sensitive is ever stored in the browser.
export const APP_NAME = "FileSync Web";
export const APP_VERSION = "1.0.0";
export const PROTOCOL_VERSION = 2;
const KIB = 1024;
const MIB = 1024 * KIB;
const GIB = 1024 * MIB;
// Public STUN servers only help the two browsers find each other (they see IP addresses, never content).
export const STUN_URLS = [
  "stun:stun.l.google.com:19302",
  "stun:stun.cloudflare.com:3478",
];
// When two browsers cannot reach each other directly (a strict firewall, a carrier network), the data goes
// through a Cloudflare TURN relay instead. It only ever sees sealed bytes it cannot read. The address of the
// small Worker that hands out short-lived relay logins (see relay/) is given when the site is built, in
// NEXT_PUBLIC_RELAY_URL. Left empty (a local build, another host) the app carries on with STUN alone.
export const RELAY_URL = (process.env.NEXT_PUBLIC_RELAY_URL ?? "").trim();
export const TURN_FETCH_TIMEOUT_MS = 4000;
// A piece is the unit that is hashed, acknowledged and re-sent. Bigger pieces mean fewer
// acknowledgements; smaller pieces mean less to re-send after a corrupted piece.
export const PIECE_BYTES = 4 * MIB;
// One data-channel message carries at most this much file data (plus a 13 byte header).
export const CHUNK_BYTES = 64 * KIB;
// More channels use the connection better on long links; Chrome handles a handful well.
export const DATA_CHANNELS = 4;
// Flow control per data channel. Chrome closes a channel with more than about 16 MiB queued, so the
// high mark stays well under that. The sender waits above HIGH and continues below LOW.
export const HIGH_WATER_BYTES = 8 * MIB;
export const LOW_WATER_BYTES = 1 * MIB;
// How much may be in flight and not yet acknowledged. Small files need many pieces in flight to
// keep a long link busy; large files hit the byte limit first.
export const WINDOW_PIECES = 256;
export const WINDOW_BYTES = 64 * MIB;
// Pieces read and hashed ahead of the one being sent.
export const PREFETCH_PIECES = 3;
export const MAX_PIECE_ATTEMPTS = 3;
export const MAX_FILE_ATTEMPTS = 3;
export const ICE_GATHER_TIMEOUT_MS = 5000;
// Declare the connection lost if nothing at all arrives on the control channel for this long.
export const HEARTBEAT_INTERVAL_MS = 4000;
export const HEARTBEAT_TIMEOUT_MS = 20000;
// How long a "disconnected" connection may sit before an ICE restart is tried.
export const ICE_RESTART_AFTER_MS = 3000;
// How long the sender waits, after pasting the reply, before saying the two browsers cannot connect.
export const CONNECT_TIMEOUT_S = 45;
// The plan is sent in batches of at most this many bytes of JSON (a data channel message must
// stay well under the browser limit of about 256 KiB).
export const CONTROL_BATCH_BYTES = 100_000;
export const ACK_FLUSH_MS = 25;
// Progress reaches the screen this often. Never per chunk.
export const SNAPSHOT_INTERVAL_MS = 250;
export const SPEED_WINDOW_MS = 10_000;
export const SPEED_HISTORY_SECONDS = 600;
export const EVENT_LOG_MAX = 500;
export const PIECE_MAP_CELLS = 120;
export const RECORD_SAVE_INTERVAL_MS = 5000;
export const RECORD_NAME = ".filesync-transfer.json";
export const MANIFEST_NAME = ".filesync-manifest.json";
// Caps the receiver enforces before writing anything (the receiver also confirms the total).
export const MAX_FILES = 2_000_000;
export const MAX_TOTAL_BYTES = 4 * 1024 * GIB;
export const MAX_PATH_CHARS = 240;
export const MAX_PATH_DEPTH = 64;
export const MAX_NAME_BYTES = 255;
// Browsers that cannot save into a folder keep received data in memory until each file is
// downloaded, so they are limited to small transfers.
export const LITE_MAX_TOTAL_BYTES = 2 * GIB;
export const LITE_MAX_FILE_BYTES = 2 * GIB;
// 256 bits: long enough that even a quantum computer's best search (which halves the strength of a secret) leaves 128.
export const LINK_SECRET_BYTES = 32;
export const SETTINGS_KEY = "filesync-web/settings";

// The relay: public MQTT brokers (over secure WebSocket) used as a mailbox for the encrypted connection
// details. Several are used at once so one being down does not matter. Replace with your own to self-host.
export const RELAY_BROKERS = [
  "wss://broker.emqx.io:8084/mqtt",
  "wss://broker.hivemq.com:8884/mqtt",
  "wss://test.mosquitto.org:8081/",
];
// How many times a password is stretched before it is used. Higher is slower to guess, and slower to open a link.
export const PASSWORD_ROUNDS = 600_000;
