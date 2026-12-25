"use client";

import {
  ArrowRight,
  Download,
  CheckCircle2,
  CircleAlert,
  FolderDown,
  HardDrive,
  Loader2,
  PlugZap,
  RotateCcw,
  TriangleAlert,
} from "lucide-react";
import { useState } from "react";
import { describeNet, noAddresses } from "@/components/connect-net";
import { ErrorNote, StepFrame } from "@/components/step-frame";
import { useStaged, useStorageRoom } from "@/components/staging-info";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { STATUS } from "@/engine/progress";
import { formatBytes, formatCount, formatDuration } from "@/lib/format";
import { useAppState, useController } from "@/lib/use-app";

export function WaitingPanel({ text }) {
  return (
    <StepFrame title={text.title} intro={text.intro}>
      <p
        className="text-muted-foreground flex items-center gap-2 text-sm"
        role="status"
      >
        <Loader2 className="animate-spin" size={16} />
        {text.status}
      </p>
    </StepFrame>
  );
}

export function ReviewPanel() {
  const app = useController();
  const { job, caps, settings, error } = useAppState();
  const review = job.review;
  const [showIssues, setShowIssues] = useState(false);
  const { items: staged } = useStaged(caps.canStage);
  const earlier = staged.find((item) => item.key === review.key);
  const free = useStorageRoom(caps.canStage);
  const tooLittle = free !== null && free < review.largestBytes * 2;
  return (
    <StepFrame
      wide
      title="Review before saving"
      intro="Nothing has been written yet. Check this is what you expect, then start."
    >
      <div className="grid gap-6 lg:grid-cols-[1.05fr_1fr]">
        <section className="surface space-y-4 p-6">
          <div className="flex items-center gap-3">
            <span className="bg-primary/10 text-primary flex size-11 items-center justify-center rounded-full">
              <FolderDown size={22} aria-hidden />
            </span>
            <div className="min-w-0">
              <p className="truncate font-serif text-2xl font-medium">
                {review.root ||
                  (review.fileCount === 1
                    ? review.sample[0]
                    : "A set of files")}
              </p>
              <p className="text-muted-foreground text-sm">
                {formatCount(review.fileCount)}{" "}
                {review.fileCount === 1 ? "file" : "files"} ·{" "}
                {formatBytes(review.totalBytes)}
              </p>
            </div>
          </div>
          <ul className="bg-background/60 space-y-1 rounded-md border p-3 text-xs">
            {review.sample.map((name) => (
              <li key={name} className="truncate font-mono">
                {name}
              </li>
            ))}
            {review.fileCount > review.sample.length && (
              <li className="text-muted-foreground pt-1">
                and {formatCount(review.fileCount - review.sample.length)} more
              </li>
            )}
          </ul>
          {review.issues.length > 0 && (
            <div className="space-y-2 text-sm">
              <p className="flex items-start gap-2">
                <TriangleAlert
                  className="text-inflight mt-0.5 shrink-0"
                  size={16}
                  aria-hidden
                />
                <span>
                  <strong>{formatCount(review.issues.length)}</strong>{" "}
                  {review.issues.length === 1 ? "name" : "names"} will be
                  changed or skipped to keep them safe
                  {review.rejected
                    ? ` (${formatCount(review.rejected)} skipped)`
                    : ""}
                  .{" "}
                  <button
                    className="text-primary underline underline-offset-4"
                    onClick={() => setShowIssues((v) => !v)}
                  >
                    {showIssues ? "Hide" : "Show"}
                  </button>
                </span>
              </p>
              {showIssues && (
                <ul className="bg-background/60 max-h-56 space-y-1.5 overflow-y-auto rounded-md border p-3 text-xs">
                  {review.issues.slice(0, 200).map((issue) => (
                    <li key={issue.index} className="break-all">
                      <span className="font-mono">{issue.original}</span>{" "}
                      <span className="text-muted-foreground">
                        {issue.final
                          ? `becomes ${issue.final.split("/").pop()}`
                          : "skipped"}
                        : {issue.reason}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </section>

        <section className="surface space-y-5 p-6">
          <h2 className="text-xl font-medium">
            {caps.canStream ? "How it is saved" : "Where it goes"}
          </h2>
          {caps.canStage && earlier && (
            <p
              className="bg-primary/10 flex items-start gap-2.5 rounded-md p-3 text-sm"
              role="status"
            >
              <RotateCcw
                className="text-primary mt-0.5 shrink-0"
                size={16}
                aria-hidden
              />
              <span>
                About <strong>{formatBytes(earlier.savedBytes)}</strong> of this
                transfer is already safe in this browser from an earlier visit.
                Start carries on from there; only the rest is sent.
              </span>
            </p>
          )}
          <p className="flex items-start gap-2.5 text-sm">
            <HardDrive
              className="text-muted-foreground mt-0.5 shrink-0"
              size={16}
              aria-hidden
            />
            <span>
              {caps.canStage ? (
                <>
                  While a file arrives it exists twice, here and as the
                  download. Keep about{" "}
                  <strong>
                    {formatBytes(
                      Math.min(review.largestBytes * 2, review.totalBytes * 2),
                    )}
                  </strong>{" "}
                  free for the largest file
                  {free !== null && (
                    <> (this browser reports {formatBytes(free)} free)</>
                  )}
                  .
                </>
              ) : (
                <>
                  Your browser cannot see how much space is free. Make sure your
                  device has at least{" "}
                  <strong>{formatBytes(review.totalBytes)}</strong> free.
                </>
              )}
            </span>
          </p>
          {caps.canStage && tooLittle && (
            <p
              className="text-destructive flex items-start gap-2.5 text-sm"
              role="alert"
            >
              <TriangleAlert
                className="mt-0.5 shrink-0"
                size={16}
                aria-hidden
              />
              <span>
                That is less than the largest file needs. Free some space, or
                choose Save without a safe copy.
              </span>
            </p>
          )}
          {caps.canStage ? (
            <p className="text-muted-foreground max-w-prose text-sm">
              Each piece is checked and kept safe as it arrives. A file goes to
              your downloads only once it is complete and verified, so you never
              get a damaged one. Close the page whenever you like: open the
              sender's link again later and it carries on from the last safe
              piece. Your browser may ask once to allow several downloads:
              choose Allow.
            </p>
          ) : (
            caps.canStream && (
              <p className="text-muted-foreground max-w-prose text-sm">
                Each file goes straight to your downloads as it arrives, with
                folders turned into the file name. Nothing is held in memory and
                the page needs no access to your files. Your browser may ask
                once to allow several downloads: choose Allow.
              </p>
            )
          )}
          {caps.canPickFolder && (
            <label className="flex items-start gap-3 text-sm">
              <Switch
                checked={settings.overwrite === "overwrite"}
                onCheckedChange={(on) =>
                  app.updateSettings({ overwrite: on ? "overwrite" : "rename" })
                }
                className="mt-0.5"
              />
              <span>
                When saving into a folder, replace files that have the same name
                but a different size.
                <span className="text-muted-foreground block">
                  Off by default: those files are kept and the new copy is saved
                  next to them.
                </span>
              </span>
            </label>
          )}
          <ErrorNote message={error} />
          <div className="flex flex-wrap gap-3">
            <Button size="lg" onClick={() => void app.acceptTransfer()}>
              {caps.canStream
                ? "Start"
                : caps.canPickFolder
                  ? "Choose a folder and start"
                  : "Start, saving as downloads"}
            </Button>
            {caps.canStage && (
              <Button
                size="lg"
                variant="outline"
                onClick={() => void app.acceptTransfer({ mode: "stream" })}
              >
                Save without a safe copy
              </Button>
            )}
            {caps.canStream && caps.canPickFolder && (
              <Button
                size="lg"
                variant="outline"
                onClick={() => void app.acceptTransfer({ mode: "folder" })}
              >
                Save into a folder instead
              </Button>
            )}
            <Button
              size="lg"
              variant="ghost"
              onClick={() => app.stopTransfer()}
            >
              Decline
            </Button>
          </div>
          {caps.canStage && (
            <p className="text-muted-foreground max-w-prose text-sm">
              Without a safe copy, files go to your downloads as they arrive: no
              extra space is needed, but a closed page cannot carry on. A folder
              keeps your folder structure; Chrome and Edge then ask permission
              to edit files in it and refuse a few places themselves (Downloads,
              Desktop, Documents and system folders).
            </p>
          )}
          {!caps.canStage && caps.canStream && caps.canPickFolder && (
            <p className="text-muted-foreground max-w-prose text-sm">
              A folder keeps your folder structure and lets an interrupted
              transfer carry on later. Chrome and Edge then ask permission to
              edit files in it, and refuse a few places themselves (Downloads,
              Desktop, Documents and system folders).
            </p>
          )}
          {!caps.canStream && !caps.canPickFolder && (
            <p className="text-muted-foreground text-sm">
              This browser can only hold small transfers in memory, so each
              finished file is listed on the next screen for you to save one by
              one. Folder structure cannot be kept; use Chrome, Edge or Firefox
              on a computer to receive a large transfer.
            </p>
          )}
        </section>
      </div>
    </StepFrame>
  );
}

export function DownloadsPanel() {
  const { job, caps } = useAppState();
  const items = job.downloads ?? [];
  if (!items.length) return null;
  const staged = items.some((item) => item.save);
  return (
    <section aria-label="Files to save" className="surface space-y-3 p-6">
      <h2 className="text-xl font-medium">
        {staged ? "Waiting to be saved" : "Save your files"}
      </h2>
      <p className="text-muted-foreground max-w-prose text-sm">
        {staged
          ? "These files arrived complete and checked, and are kept safe in this browser until your browser has taken them. Press Save for any that did not reach your downloads. Closing this page does not lose them."
          : caps.canStream
            ? "Each finished file waits here. Click Save on each one."
            : "This browser cannot save into a folder, so each finished file waits here. Click Save on each one. Leave this page open until you have saved them all."}
      </p>
      <ul className="max-h-72 divide-y overflow-y-auto">
        {items.map((item) => (
          <li
            key={item.key ?? item.url}
            className="flex items-center justify-between gap-3 py-2"
          >
            <span className="min-w-0 text-sm" title={item.name}>
              <span className="block truncate">
                {item.name}
                <span className="text-muted-foreground">
                  {" "}
                  · {formatBytes(item.size)}
                </span>
              </span>
              {item.problem && (
                <span className="text-destructive block text-xs">
                  {item.problem}
                </span>
              )}
            </span>
            {item.save ? (
              <Button
                size="sm"
                variant="outline"
                disabled={item.busy}
                onClick={() => void item.save()}
              >
                {item.busy ? (
                  <Loader2 className="animate-spin" />
                ) : (
                  <Download />
                )}
                {item.busy ? "Saving" : "Save"}
              </Button>
            ) : (
              <Button asChild size="sm" variant="outline">
                <a href={item.url} download={item.name}>
                  <Download />
                  Save
                </a>
              </Button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function IdleReviewBanner() {
  const app = useController();
  const { job } = useAppState();
  return (
    <div
      role="status"
      className="bg-card flex flex-wrap items-center justify-between gap-4 rounded-md border border-l-4 border-l-primary p-4"
    >
      <p className="max-w-xl text-sm">
        Everything new has arrived.{" "}
        <strong>{formatCount(job.presentCount)}</strong>{" "}
        {job.presentCount === 1 ? "file was" : "files were"} already in the
        folder with the same size and have not been checked. Checking compares
        them with the sender's copy and can take a while.
      </p>
      <div className="flex gap-2">
        <Button onClick={() => void app.verifyPresent()}>Check them</Button>
        <Button variant="outline" onClick={() => app.finishNow()}>
          Finish without checking
        </Button>
      </div>
    </div>
  );
}

export function FinishedPanel() {
  const app = useController();
  const { job, role, source } = useAppState();
  const snap = job.snapshot;
  const p = job.progress;
  const end = snap.events.at(-1)?.at ?? Date.now();
  const seconds = snap.startedAt
    ? Math.max(1, (end - snap.startedAt) / 1000)
    : 0;
  const failed = [];
  for (let i = 0; i < p.fileCount && failed.length < 25; i++)
    if (p.status[i] === STATUS.FAILED) failed.push(p.row(i));
  const ok = snap.counts.failed === 0;
  const tiles = [
    ["Verified", formatCount(snap.counts.verified)],
    ["Done in an earlier session", formatCount(snap.counts.earlier)],
    ["Already there, not checked", formatCount(snap.counts.present)],
    ["Skipped", formatCount(snap.counts.skipped)],
    ["Failed", formatCount(snap.counts.failed)],
    ["Moved", formatBytes(snap.bytesDone)],
    ["Time", seconds ? formatDuration(seconds) : "none"],
    [
      "Average speed",
      seconds ? `${formatBytes(snap.bytesDone / seconds)}/s` : "none",
    ],
  ];
  return (
    <section className="mx-auto max-w-4xl space-y-7">
      <div className="surface flex flex-wrap items-center gap-5 p-6 sm:p-8">
        <span
          className={`flex size-16 shrink-0 items-center justify-center rounded-full ${ok ? "bg-verified/15 text-verified" : "bg-attention/15 text-attention"}`}
        >
          {ok ? (
            <CheckCircle2 size={36} aria-hidden />
          ) : (
            <CircleAlert size={36} aria-hidden />
          )}
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <h1 className="text-3xl font-medium sm:text-4xl">
            {ok ? "Transfer complete" : "Transfer finished with problems"}
          </h1>
          <p className="text-muted-foreground max-w-prose">
            {ok
              ? role === "send"
                ? "Every file you sent was checked by the other computer."
                : "Every file was checked after it arrived."
              : "Some files could not be completed. They are listed below, and a new transfer will only send those."}
          </p>
        </div>
      </div>

      <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        {tiles.map(([label, value]) => (
          <div key={label} className="surface p-4">
            <dt className="text-muted-foreground text-sm">{label}</dt>
            <dd className="text-2xl font-medium tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>

      {failed.length > 0 && (
        <ul className="surface space-y-1.5 p-4 text-sm">
          {failed.map((row) => (
            <li key={row.path} className="break-all">
              <span className="font-mono text-xs">{row.path}</span>{" "}
              <span className="text-attention">{row.detail}</span>
            </li>
          ))}
        </ul>
      )}

      {role === "receive" && job.review?.issues?.length > 0 && (
        <p className="text-muted-foreground max-w-prose text-sm">
          {formatCount(job.review.issues.length)} names were changed or skipped
          to keep them safe. You saw the list before you started.
        </p>
      )}

      {role === "receive" && <DownloadsPanel />}
      {role === "receive" && (
        <div className="surface flex gap-4 p-5 text-sm">
          <ArrowRight
            className="text-primary mt-0.5 shrink-0"
            size={18}
            aria-hidden
          />
          <p className="max-w-prose">
            <strong>Next:</strong> to put this onto a phone with its original
            dates, run FileSync on the received folder. The dates are in{" "}
            <span className="font-mono text-xs">.filesync-manifest.json</span>{" "}
            inside it.
          </p>
        </div>
      )}
      <div className="flex items-center gap-4">
        <Button size="lg" onClick={() => app.home()}>
          Start another
        </Button>
        {source && role === "send" && (
          <p className="text-muted-foreground text-sm">
            You can close this page now.
          </p>
        )}
      </div>
    </section>
  );
}

export function EndPanel({ kind }) {
  const app = useController();
  const { job } = useAppState();
  const text = {
    stopped: [
      "Transfer stopped",
      "It was stopped before it finished. Files that were complete are kept; start again later and only what is missing will be sent.",
    ],
    failed: ["The transfer stopped", job.error || "Something went wrong."],
    refused: [
      "Not accepted",
      job.error || "This transfer cannot be received here.",
    ],
  }[kind];
  return (
    <StepFrame title={text[0]} intro={text[1]}>
      <div className="flex gap-3">
        <Button onClick={() => app.home()}>Back to the start</Button>
      </div>
    </StepFrame>
  );
}

export function LostPanel() {
  const app = useController();
  const { job, link, role, selectedPeer } = useAppState();
  const snap = job.snapshot;
  const sending = role === "send";
  return (
    <StepFrame
      title={
        sending
          ? "This connection dropped. Waiting for them to come back."
          : "Connection lost. Reconnecting…"
      }
      intro={
        snap
          ? `Nothing is lost: ${formatCount(snap.counts.done)} files are done and ${formatBytes(snap.bytesDone)} are saved. ${sending ? "Their page reconnects by itself through the same link, and only what is missing is sent." : "This page is reconnecting by itself through the same link, so nobody needs to send a new one."}`
          : "Nothing was lost. This page is reconnecting by itself through the same link, so nobody needs to send a new one."
      }
    >
      <p className="flex items-center gap-2 font-medium" role="status">
        <Loader2 className="animate-spin" size={18} />
        {sending
          ? "Waiting for them to open the link again."
          : link.stage || "Reconnecting…"}
      </p>
      <div className="flex items-center gap-3">
        {sending ? (
          <Button
            size="lg"
            variant="ghost"
            onClick={() => selectedPeer && app.removePeer(selectedPeer)}
          >
            Stop waiting for them
          </Button>
        ) : (
          <>
            <Button size="lg" variant="outline" onClick={() => app.retryNow()}>
              <PlugZap />
              Try again now
            </Button>
            <Button
              size="lg"
              variant="ghost"
              onClick={() => app.stopTransfer()}
            >
              Give up
            </Button>
          </>
        )}
      </div>
      <p className="text-muted-foreground max-w-prose text-sm">
        Keep this page open: closing it forgets where the transfer was. If the
        page is closed, open the link again (or start a new transfer into the
        same folder) and finished files will be skipped.
      </p>
    </StepFrame>
  );
}

export function ConnectFailedPanel() {
  const app = useController();
  const { link } = useAppState();
  const net = link.net;
  const none = net && noAddresses(net);
  const noPublic =
    net && !none && net.found.srflx === 0 && net.found.relay === 0;
  return (
    <StepFrame
      title="The two browsers could not connect"
      intro="Nothing was sent. This is about the network between the two browsers, not about your files."
    >
      <ul className="max-w-prose list-disc space-y-3 pl-5 text-sm">
        {none && (
          <li>
            This browser found no network addresses to offer the other side at
            all. A browser setting or extension that hides WebRTC, or a strict
            privacy mode, is the usual cause. Try a normal window in Chrome or
            Edge with extensions off.
          </li>
        )}
        {noPublic && (
          <li>
            This browser could not reach the public address finder (a Google or
            Cloudflare STUN server), so it only knows addresses on your own
            network. A VPN, a firewall or a network that blocks it is the usual
            cause. Turn the VPN off, or try another network.
          </li>
        )}
        <li>
          Trying it on one computer? Two tabs of the same browser normally
          connect by themselves. If that failed, try two different browsers, for
          example Chrome in one and Edge in the other, and turn off any VPN
          while you try.
        </li>
        <li>
          Between two networks, some office or mobile networks block direct
          connections. A phone hotspot on one side usually fixes that.
        </li>
      </ul>
      {net && (
        <p className="text-muted-foreground text-sm">{describeNet(net)}</p>
      )}
      <Button size="lg" onClick={() => app.home()}>
        Start over
      </Button>
    </StepFrame>
  );
}
