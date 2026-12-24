"use client";

import { Check, MapPinOff, Pause, Play, UserMinus, X } from "lucide-react";
import { CopyField } from "@/components/copy-field";
import { Globe } from "@/components/globe";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { formatBytes, formatSpeed } from "@/lib/format";
import { peerName, peerStatus, stageModel } from "@/lib/stage-model";
import { useAppState, useController } from "@/lib/use-app";

/** The globe for whoever is looking: this browser's pin, and the people at the other end. */
export function StageGlobe({ className = "", pinging = false }) {
  const state = useAppState();
  const { me, peers } = stageModel(state);
  const label =
    state.role === "send"
      ? "A globe showing you and the people receiving your files"
      : "A globe showing you and the sender";
  return (
    <Globe
      me={me}
      peers={peers}
      pinging={pinging}
      label={label}
      className={className}
    />
  );
}

const TONE = {
  wait: "text-inflight",
  run: "text-primary",
  good: "text-verified",
  bad: "text-attention",
};

function PeerRow({ peer, selected, onSelect }) {
  const app = useController();
  const status = peerStatus(peer);
  const pct =
    peer.bytesToMove > 0 ? (peer.bytesDone / peer.bytesToMove) * 100 : 0;
  const running =
    peer.state === "open" && peer.phase === "sending" && !peer.paused;
  const canPause =
    peer.state === "open" && ["sending", "idle-sent"].includes(peer.phase);
  return (
    <li
      className={`space-y-3 p-4 transition-colors ${selected ? "bg-accent/60" : ""}`}
    >
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={onSelect}
          className="flex min-w-0 flex-1 items-center gap-3 text-left"
          aria-pressed={selected}
        >
          <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-linear-to-br from-[#3dd6f5] to-[#8b3cf0] font-serif text-base font-semibold text-white">
            {peer.order}
          </span>
          <span className="min-w-0">
            <span className="flex items-center gap-1.5 font-medium">
              <span className="truncate">{peerName(peer)}</span>
              {!peer.place && (
                <span title="This person chose not to show where they are">
                  <MapPinOff
                    size={14}
                    className="text-muted-foreground"
                    aria-label="Location hidden"
                  />
                </span>
              )}
            </span>
            <span className={`block truncate text-sm ${TONE[status.tone]}`}>
              {status.text}
            </span>
          </span>
        </button>
        <div className="flex items-center gap-1.5">
          {peer.state === "waiting" && (
            <>
              <Button size="sm" onClick={() => app.approvePeer(peer.id)}>
                <Check />
                Let in
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => app.declinePeer(peer.id)}
              >
                <X />
                Decline
              </Button>
            </>
          )}
          {canPause && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => app.pausePeer(peer.id, !peer.paused)}
            >
              {peer.paused ? <Play /> : <Pause />}
              {peer.paused ? "Resume" : "Pause"}
            </Button>
          )}
          {!["waiting", "removed", "declined"].includes(peer.state) && (
            <Button
              size="icon-sm"
              variant="ghost"
              onClick={() => app.removePeer(peer.id)}
              aria-label={`Remove ${peerName(peer)}`}
              title="Remove this receiver"
            >
              <UserMinus />
            </Button>
          )}
        </div>
      </div>
      {peer.state === "open" && peer.bytesToMove > 0 && (
        <div className="space-y-1">
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.floor(pct)}
            aria-label={`${peerName(peer)} progress`}
            className="bg-pending relative h-2.5 overflow-hidden rounded-full"
          >
            <div
              className="h-full rounded-full bg-linear-to-r from-[#ff4fa3] to-[#3dd6f5] transition-[width] duration-300"
              style={{ width: `${pct}%` }}
            >
              {running && <div className="sheen h-full w-full rounded-full" />}
            </div>
          </div>
          <p className="text-muted-foreground flex justify-between text-xs tabular-nums">
            <span>
              {formatBytes(peer.bytesDone)} of {formatBytes(peer.bytesToMove)}
            </span>
            <span>
              {running ? formatSpeed(peer.speed) : `${Math.floor(pct)}%`}
            </span>
          </p>
        </div>
      )}
    </li>
  );
}

/** The sender's list of everyone who opened the link: let in, pause, remove, and invite more. */
export function PeersPanel({ invite = true }) {
  const app = useController();
  const { peers, selectedPeer, settings, link } = useAppState();
  const shown = peers.filter((p) => !["removed", "declined"].includes(p.state));
  return (
    <section aria-label="Receivers" className="surface overflow-hidden">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
        <h2 className="text-lg font-medium">
          Receivers{" "}
          <span className="text-muted-foreground font-normal tabular-nums">
            ({shown.length})
          </span>
        </h2>
        <label className="flex items-center gap-2 text-sm">
          <Switch
            checked={settings.requireApproval}
            onCheckedChange={(v) => app.setRequireApproval(v)}
          />
          Let each person in by hand
        </label>
      </header>
      {shown.length === 0 ? (
        <p className="text-muted-foreground p-4 text-sm">
          Nobody has opened the link yet. Anyone who does shows up here and on
          the globe.
        </p>
      ) : (
        <ul className="divide-y">
          {shown.map((peer) => (
            <PeerRow
              key={peer.id}
              peer={peer}
              selected={peer.id === selectedPeer}
              onSelect={() => app.selectPeer(peer.id)}
            />
          ))}
        </ul>
      )}
      {invite && link.url && (
        <div className="space-y-2 border-t p-4">
          <p className="text-sm font-medium">Invite more people</p>
          <CopyField
            label="Link"
            value={link.url}
            qrLabel="QR code for the link"
            share={{
              subject: "Files for you",
              intro: "Open this link in Chrome or Edge to receive my files:",
            }}
          />
        </div>
      )}
    </section>
  );
}
