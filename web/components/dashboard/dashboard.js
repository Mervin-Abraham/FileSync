"use client";

import {
  Activity,
  Clock,
  Download,
  Files,
  FolderTree,
  Gauge,
  HardDrive,
  LayoutDashboard,
  MoreHorizontal,
  Pause,
  Play,
  Square,
} from "lucide-react";
import { useMemo, useState } from "react";
import { DownloadsPanel } from "@/components/panels";
import { EventLog } from "@/components/dashboard/event-log";
import { FileTable } from "@/components/dashboard/file-table";
import { PieceMap } from "@/components/dashboard/piece-map";
import { SpeedGraph } from "@/components/dashboard/speed-graph";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  formatBytes,
  formatCount,
  formatDuration,
  formatSpeed,
  percent,
} from "@/lib/format";
import { useAppState, useController } from "@/lib/use-app";

function Stat({ icon: Icon, label, value, hint }) {
  return (
    <div className="surface space-y-1 p-4">
      <p className="text-muted-foreground flex items-center gap-2 text-sm">
        <Icon size={16} aria-hidden />
        {label}
      </p>
      <p className="text-2xl font-medium tabular-nums">{value}</p>
      <p className="text-muted-foreground truncate text-xs tabular-nums">
        {hint}
      </p>
    </div>
  );
}

function Counter({ tone, label, value }) {
  return (
    <div className="flex items-center justify-between gap-3 py-2">
      <dt className="flex items-center gap-2.5 text-sm">
        <i
          className={`inline-block h-2.5 w-2.5 rounded-full ${tone}`}
          aria-hidden
        />
        {label}
      </dt>
      <dd className="font-medium tabular-nums">{formatCount(value)}</dd>
    </div>
  );
}

export function Dashboard() {
  const app = useController();
  const state = useAppState();
  const [tab, setTab] = useState("overview");
  const [menuOpen, setMenuOpen] = useState(false);
  // The diagnostics file is prepared once, when the menu opens, as a link the browser can download.
  const diagnosticsHref = useMemo(
    () =>
      menuOpen
        ? `data:application/json;charset=utf-8,${encodeURIComponent(app.diagnostics())}`
        : undefined,
    [menuOpen, app],
  );
  const { job, role, source, link } = state;
  const snap = job.snapshot;
  const sending = role === "send";
  const pct = percent(snap.bytesDone, snap.bytesToMove);
  const title = sending
    ? source?.root || "Your files"
    : job.review?.root || "Incoming files";
  const finishing = job.phase === "idle-sent" || job.phase === "idle-review";
  const status = job.paused
    ? job.localPaused
      ? "Paused by you"
      : "Paused by the other person"
    : finishing
      ? "Finishing up"
      : job.verifying
        ? "Checking files"
        : sending
          ? "Sending"
          : "Receiving";
  const totalFiles =
    snap.counts.done +
    snap.counts.active +
    snap.counts.waiting +
    snap.counts.present +
    snap.counts.skipped +
    snap.counts.failed;
  const problems =
    snap.counts.failed + snap.events.filter((e) => e.level === "error").length;

  return (
    <div className="space-y-6">
      <section className="surface space-y-6 p-6 sm:p-7">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 space-y-1.5">
            <p className="text-muted-foreground text-sm">
              {sending ? "Sending" : "Receiving"}
            </p>
            <h1 className="truncate text-3xl font-medium sm:text-4xl">
              {title}
            </h1>
            <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
              <span
                className={`inline-flex items-center gap-1.5 font-medium ${job.paused ? "text-inflight" : "text-primary"}`}
              >
                <span
                  className={`inline-block size-2 rounded-full ${job.paused ? "bg-inflight" : "bg-primary"}`}
                  aria-hidden
                />
                {status}
              </span>
              <span className="text-muted-foreground">
                {link.type === "direct"
                  ? "Direct connection"
                  : link.type === "relayed"
                    ? "Relayed connection"
                    : "Connected"}
              </span>
              {job.destName && (
                <span className="text-muted-foreground">
                  Saving to {job.destName}
                </span>
              )}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              className="bg-card"
              onClick={() => app.setPaused(!job.localPaused)}
            >
              {job.localPaused ? <Play /> : <Pause />}
              {job.localPaused ? "Resume" : "Pause"}
            </Button>
            <Dialog>
              <DialogTrigger asChild>
                <Button variant="outline" className="bg-card">
                  <Square />
                  Stop
                </Button>
              </DialogTrigger>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Stop this transfer?</DialogTitle>
                  <DialogDescription>
                    Files that are already complete are kept. The file being
                    written is discarded. You can start again later and only
                    what is missing will be sent.
                  </DialogDescription>
                </DialogHeader>
                <DialogFooter>
                  <DialogClose asChild>
                    <Button variant="ghost">Keep going</Button>
                  </DialogClose>
                  <DialogClose asChild>
                    <Button
                      variant="destructive"
                      onClick={() => app.stopTransfer()}
                    >
                      Stop transfer
                    </Button>
                  </DialogClose>
                </DialogFooter>
              </DialogContent>
            </Dialog>
            <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" aria-label="More">
                  <MoreHorizontal />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem asChild>
                  <a
                    href={diagnosticsHref}
                    download="filesync-web-diagnostics.json"
                  >
                    <Download />
                    Save diagnostics
                  </a>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        <div className="space-y-3">
          <div className="flex items-end gap-5">
            <p
              className="font-serif text-5xl leading-none font-medium tabular-nums sm:text-6xl"
              aria-hidden
            >
              {Math.floor(pct)}
              <span className="text-muted-foreground text-3xl">%</span>
            </p>
            <div
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.floor(pct)}
              aria-label="Overall progress"
              className="bg-pending mb-1.5 h-4 flex-1 overflow-hidden rounded-full"
            >
              <div
                className="h-full overflow-hidden rounded-full bg-linear-to-r from-[#ff4fa3] via-[#c13dd9] to-[#3dd6f5] transition-[width] duration-300"
                style={{ width: `${pct}%` }}
              >
                {pct < 100 && <div className="sheen h-full w-full" />}
              </div>
            </div>
          </div>
          <PieceMap
            cells={snap.cells}
            summary={`${pct.toFixed(0)} percent of the pieces are checked and saved`}
          />
        </div>
      </section>

      <section
        aria-label="Key numbers"
        className="grid grid-cols-2 gap-4 lg:grid-cols-4"
      >
        <Stat
          icon={HardDrive}
          label="Moved"
          value={formatBytes(snap.bytesDone)}
          hint={`of ${formatBytes(snap.bytesToMove)}`}
        />
        <Stat
          icon={Gauge}
          label="Speed"
          value={formatSpeed(job.paused ? 0 : snap.speed)}
          hint="over the last 10 seconds"
        />
        <Stat
          icon={Clock}
          label="Time left"
          value={
            job.paused
              ? "Paused"
              : snap.etaSeconds === null
                ? "..."
                : formatDuration(snap.etaSeconds)
          }
          hint={
            snap.etaSeconds === null && !job.paused
              ? "working it out"
              : "at the current speed"
          }
        />
        <Stat
          icon={Files}
          label="Files done"
          value={formatCount(snap.counts.done)}
          hint={`of ${formatCount(totalFiles)}`}
        />
      </section>

      <Tabs value={tab} onValueChange={setTab} className="space-y-5">
        <TabsList className="h-11 w-full justify-start gap-1 sm:w-auto">
          <TabsTrigger value="overview" className="gap-2 px-4">
            <LayoutDashboard size={16} aria-hidden />
            Overview
          </TabsTrigger>
          <TabsTrigger value="files" className="gap-2 px-4">
            <FolderTree size={16} aria-hidden />
            Files
            <span className="text-muted-foreground text-xs tabular-nums">
              {formatCount(totalFiles)}
            </span>
          </TabsTrigger>
          <TabsTrigger value="activity" className="gap-2 px-4">
            <Activity size={16} aria-hidden />
            Activity
            {problems > 0 && (
              <span
                className="bg-attention size-2 rounded-full"
                aria-label={`${problems} problems`}
              />
            )}
          </TabsTrigger>
        </TabsList>

        {tab === "overview" && (
          <div className="grid gap-5 lg:grid-cols-2">
            {role === "receive" && (
              <div className="lg:col-span-2">
                <DownloadsPanel />
              </div>
            )}
            <section aria-label="Now" className="surface space-y-4 p-6">
              <h2 className="text-xl font-medium">
                {sending ? "Sending now" : "Receiving now"}
              </h2>
              {snap.current.length === 0 ? (
                <p className="text-muted-foreground text-sm">
                  Nothing right now.
                </p>
              ) : (
                <ul className="space-y-4">
                  {snap.current.map((file) => (
                    <li key={file.index} className="space-y-1.5">
                      <p
                        className="truncate text-sm font-medium"
                        title={file.path}
                      >
                        {file.path}
                      </p>
                      <div className="bg-pending h-2 overflow-hidden rounded-full">
                        <div
                          className="bg-primary h-full rounded-full"
                          style={{
                            width: `${file.pieces ? (file.piecesDone / file.pieces) * 100 : 100}%`,
                          }}
                        />
                      </div>
                      <p className="text-muted-foreground text-xs tabular-nums">
                        {formatBytes(file.size)}
                        {file.pieces > 1
                          ? ` · piece ${Math.min(file.pieces, file.piecesDone + 1)} of ${file.pieces}`
                          : ""}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section aria-label="Speed" className="surface p-6">
              <h2 className="mb-3 text-xl font-medium">Speed</h2>
              <SpeedGraph values={snap.history} speed={snap.speed} />
            </section>

            <section aria-label="Counts" className="surface p-6 lg:col-span-2">
              <h2 className="mb-1 text-xl font-medium">Files by state</h2>
              <dl className="grid gap-x-10 divide-y sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-3">
                <Counter
                  tone="bg-verified"
                  label="Done"
                  value={snap.counts.done}
                />
                <Counter
                  tone="bg-primary"
                  label="In progress"
                  value={snap.counts.active}
                />
                <Counter
                  tone="bg-pending"
                  label="Waiting"
                  value={snap.counts.waiting}
                />
                <Counter
                  tone="bg-inflight"
                  label="Already there"
                  value={snap.counts.present}
                />
                <Counter
                  tone="bg-muted-foreground"
                  label="Skipped"
                  value={snap.counts.skipped}
                />
                <Counter
                  tone="bg-attention"
                  label="Failed"
                  value={snap.counts.failed}
                />
              </dl>
            </section>
          </div>
        )}

        {tab === "files" && (
          <FileTable
            progress={job.progress}
            version={job.version}
            role={role}
          />
        )}

        {tab === "activity" && (
          <div className="grid gap-5 lg:grid-cols-[1fr_20rem]">
            <section aria-label="Events" className="surface space-y-3 p-6">
              <h2 className="text-xl font-medium">What has happened</h2>
              <EventLog events={snap.events} />
            </section>
            <section
              aria-label="Keep it running"
              className="surface text-muted-foreground space-y-3 self-start p-6 text-sm"
            >
              <h2 className="text-foreground text-xl font-medium">
                Keep it running
              </h2>
              <p>
                Keep this page open and the computer awake. A sleeping computer
                stops the transfer.
              </p>
              <p>
                Screen wake lock:{" "}
                <span className="text-foreground">
                  {state.wake === "held"
                    ? "on"
                    : state.wake === "unsupported"
                      ? "not available here"
                      : state.wake === "refused"
                        ? "refused by the browser"
                        : "off"}
                </span>
              </p>
              <p>
                If this tab is hidden the browser may slow it down. Keep it in
                its own window if the speed drops.
              </p>
            </section>
          </div>
        )}
      </Tabs>
    </div>
  );
}
