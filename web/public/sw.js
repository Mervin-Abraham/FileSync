// FileSync Web service worker. Its only job: hand a file to the browser's download manager while it is still
// arriving, so a file of any size goes straight to disk and never has to fit in memory.
//
// The page opens a download by sending {type: "open", id, name, size} with a MessageChannel port. It then loads
// <scope>_filesync-download/<id> (in a hidden frame), and this worker answers that request with a stream built
// from the chunks the page sends over the port. Nothing leaves the browser; no request here reaches the network.

const PREFIX = new URL("_filesync-download/", self.registration.scope).pathname;
const opened = new Map(); // id -> { name, size, port }

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
  event.waitUntil(self.clients.claim()),
);

self.addEventListener("message", (event) => {
  const message = event.data;
  const port = event.ports[0];
  if (!message || message.type !== "open" || !port) return;
  if (typeof message.id !== "string" || !/^[0-9a-f]{32}$/.test(message.id))
    return;
  opened.set(message.id, {
    name: String(message.name ?? "file").slice(0, 255),
    size:
      Number.isSafeInteger(message.size) && message.size >= 0
        ? message.size
        : null,
    port,
  });
  port.postMessage({ type: "ready" });
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(PREFIX))
    return; // everything else is none of this worker's business
  const id = url.pathname.slice(PREFIX.length).split("/")[0];
  const entry = opened.get(id);
  opened.delete(id); // one download per id
  if (!entry) {
    event.respondWith(new Response("Not found", { status: 404 }));
    return;
  }
  event.respondWith(
    new Response(bodyOf(entry.port), { headers: headersOf(entry) }),
  );
});

function headersOf({ name, size }) {
  const plain = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
  const headers = new Headers({
    "Content-Type": "application/octet-stream",
    "Content-Disposition": `attachment; filename="${plain}"; filename*=UTF-8''${encoded}`,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  });
  if (size !== null) headers.set("Content-Length", String(size));
  return headers;
}

/** A stream fed by the page. The page sends one chunk at a time and waits for "ack", so nothing piles up here. */
function bodyOf(port) {
  let controller;
  let late = false; // a chunk is queued beyond the limit: confirm it once the browser has taken one
  return new ReadableStream(
    {
      start(c) {
        controller = c;
        port.onmessage = ({ data }) => {
          try {
            if (data.type === "chunk") {
              controller.enqueue(new Uint8Array(data.bytes));
              if (controller.desiredSize > 0) port.postMessage({ type: "ack" });
              else late = true;
            } else if (data.type === "end") {
              controller.close();
            } else if (data.type === "abort") {
              controller.error(new Error("The transfer of this file failed."));
            }
          } catch {
            // The browser already cancelled this download.
            port.postMessage({ type: "cancelled" });
          }
        };
        port.postMessage({ type: "started" });
      },
      pull() {
        if (late) {
          late = false;
          port.postMessage({ type: "ack" });
        }
      },
      cancel() {
        port.postMessage({ type: "cancelled" });
      },
    },
    new CountQueuingStrategy({ highWaterMark: 2 }),
  );
}
