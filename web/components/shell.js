"use client";

import {
  ArrowDownToLine,
  ArrowUpFromLine,
  ShieldCheck,
  Waypoints,
} from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Backdrop } from "@/components/backdrop";
import { DownloadFrames } from "@/components/download-frames";
import { FlowSteps } from "@/components/flow-steps";
import { LocationToggle } from "@/components/location-toggle";
import { Wordmark } from "@/components/logo";
import { ThemeToggle } from "@/components/theme-toggle";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { APP_VERSION } from "@/engine/config";
import { PortalContainer } from "@/lib/portal";
import { useAppState, useController } from "@/lib/use-app";

function ConnectionChip() {
  const { link, step } = useAppState();
  if (link.state !== "open" || step === "home") return null;
  const direct = link.type !== "relayed";
  return (
    <span
      className="bg-card hidden items-center gap-1.5 rounded-full border px-3 py-1 text-sm sm:flex"
      title={
        link.type === "relayed"
          ? "The two browsers could not reach each other directly, so the data passes through a Cloudflare relay. It cannot read it: everything is sealed end to end with AES-256 under keys from an X25519 + ML-KEM-768 exchange (quantum-resistant)."
          : "The data goes straight between the two browsers, sealed end to end with AES-256 under keys from an X25519 + ML-KEM-768 exchange (quantum-resistant)."
      }
    >
      {direct ? (
        <ShieldCheck size={15} className="text-verified" />
      ) : (
        <Waypoints size={15} className="text-inflight" />
      )}
      {link.type === "direct"
        ? "Direct, quantum-resistant"
        : link.type === "relayed"
          ? "Relayed, quantum-resistant"
          : "Quantum-resistant"}
    </span>
  );
}

function RoleChip() {
  const { role, step } = useAppState();
  if (!role || step === "home") return null;
  const Icon = role === "send" ? ArrowUpFromLine : ArrowDownToLine;
  return (
    <span className="text-muted-foreground flex items-center gap-1.5 text-sm">
      <span className="bg-border hidden h-5 w-px sm:block" aria-hidden />
      <Icon size={15} aria-hidden />
      {role === "send" ? "Sending" : "Receiving"}
    </span>
  );
}

const DARK_QUERY = "(prefers-color-scheme: dark)";

function useSystemDark() {
  return useSyncExternalStore(
    (notify) => {
      const query = matchMedia(DARK_QUERY);
      query.addEventListener("change", notify);
      return () => query.removeEventListener("change", notify);
    },
    () => matchMedia(DARK_QUERY).matches,
    () => false,
  );
}

export function AppShell({ children }) {
  const app = useController();
  const { settings, ready, step, job, notice, leaving } = useAppState();
  const systemDark = useSystemDark();
  const dark =
    ready &&
    (settings.theme === "dark" || (settings.theme === "system" && systemDark));
  const [portal, setPortal] = useState(null);
  // While the theme changes: where the ripple's glowing edge starts, or "fade" where ripples are not available.
  const [change, setChange] = useState(null);
  useEffect(() => {
    if (change !== "fade") return undefined;
    const timer = setTimeout(() => setChange(null), 800);
    return () => clearTimeout(timer);
  }, [change]);
  const transferring =
    step === "transfer" &&
    job &&
    !["finished", "stopped", "failed", "refused", "lost"].includes(job.phase);

  function goHome() {
    if (app.isBusy()) app.askLeave();
    else app.home();
  }

  return (
    <PortalContainer.Provider value={portal}>
      <TooltipProvider delayDuration={200}>
        <div
          ref={setPortal}
          className={`bg-background text-foreground relative isolate flex min-h-dvh flex-col ${dark ? "dark" : ""} ${change === "fade" ? "theme-fade" : ""}`}
        >
          <Backdrop />
          <DownloadFrames />
          {change && change !== "fade" && (
            <span
              aria-hidden
              className="ring-out"
              style={{
                left: change.x,
                top: change.y,
                width:
                  2 *
                  Math.hypot(
                    Math.max(change.x, innerWidth - change.x),
                    Math.max(change.y, innerHeight - change.y),
                  ),
                height:
                  2 *
                  Math.hypot(
                    Math.max(change.x, innerWidth - change.x),
                    Math.max(change.y, innerHeight - change.y),
                  ),
              }}
            />
          )}
          <header className="bg-background/60 sticky top-0 z-30 border-b backdrop-blur-xl">
            <div className="mx-auto flex h-16 max-w-6xl items-center justify-between px-5">
              <div className="flex items-center gap-3">
                <button
                  onClick={goHome}
                  aria-label="FileSync Web, back to the start"
                >
                  <Wordmark />
                </button>
                <RoleChip />
              </div>
              <div className="flex items-center gap-2">
                <ConnectionChip />
                {ready && <LocationToggle />}
                {ready && <ThemeToggle dark={dark} onRipple={setChange} />}
              </div>
            </div>
          </header>

          <main className="relative z-10 mx-auto w-full max-w-6xl flex-1 px-5 py-8 sm:py-10">
            {notice && (
              <Alert className="mb-6">
                <AlertTitle>Link not opened</AlertTitle>
                <AlertDescription>
                  <p>{notice}</p>
                  <Button
                    variant="outline"
                    size="sm"
                    className="mt-2"
                    onClick={() => app.dismissNotice()}
                  >
                    Got it
                  </Button>
                </AlertDescription>
              </Alert>
            )}
            <FlowSteps />
            {children}
          </main>

          <footer className="text-muted-foreground relative z-10 border-t">
            <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-2 px-5 py-4 text-xs">
              <p>
                Files go straight between the two browsers, encrypted. Nothing
                is uploaded to a server.
              </p>
              <p>Version {APP_VERSION}</p>
            </div>
          </footer>

          <Dialog
            open={leaving}
            onOpenChange={(open) => !open && app.cancelLeave()}
          >
            <DialogContent>
              <DialogHeader>
                <DialogTitle>
                  {transferring
                    ? "Leave and stop the transfer?"
                    : "Leave this screen?"}
                </DialogTitle>
                <DialogDescription>
                  {transferring
                    ? "The connection closes and the file being written is discarded. Files that are already complete are kept, and you can continue later."
                    : "The connection you were setting up will be closed, and you will need to start again."}
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <DialogClose asChild>
                  <Button variant="ghost">Stay</Button>
                </DialogClose>
                <Button
                  variant="destructive"
                  onClick={() => {
                    if (transferring) app.stopTransfer();
                    app.home();
                  }}
                >
                  Leave
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </div>
      </TooltipProvider>
    </PortalContainer.Provider>
  );
}
