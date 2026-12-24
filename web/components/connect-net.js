"use client";

import { useAppState } from "@/lib/use-app";

const ICE_WORDS = {
  new: "starting",
  checking: "trying paths between the two browsers",
  connected: "connected",
  completed: "connected",
  disconnected: "connection dropped",
  failed: "failed",
  closed: "closed",
};

/** What this browser found while the two browsers look for a path to each other, in plain words. */
export function describeNet(net) {
  if (!net) return "";
  const { host, srflx, relay } = net.found;
  const parts = [`${host} on your own network`, `${srflx} public`];
  if (relay) parts.push(`${relay} relayed`);
  return `Addresses found: ${parts.join(", ")}. Status: ${ICE_WORDS[net.ice] ?? net.ice}.`;
}

/** True when the browser has finished looking and found nothing to offer the other side. */
export function noAddresses(net) {
  const { host, srflx, relay } = net.found;
  return net.gathering === "complete" && host + srflx + relay === 0;
}

export function ConnectNet({ patient = false }) {
  const { link } = useAppState();
  if (!link.net) return null;
  const slow = !patient && link.waitedSeconds >= 15;
  return (
    <div className="text-muted-foreground space-y-1 text-sm" role="status">
      <p>{describeNet(link.net)}</p>
      {noAddresses(link.net) && (
        <p>
          This browser found no network addresses to offer, so it cannot
          connect. A browser setting or an extension that hides WebRTC, or a
          strict privacy mode, is the usual cause.
        </p>
      )}
      {slow && (
        <p>
          Still trying after {link.waitedSeconds} seconds. If it does not
          connect within about 45 seconds, this page will tell you why.
        </p>
      )}
    </div>
  );
}
