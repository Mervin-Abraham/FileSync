"use client";

import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Monitor,
  Moon,
  ShieldCheck,
  Sun,
  Waypoints,
} from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import { FlowSteps } from "@/components/flow-steps";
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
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
      title="How the data travels between the two browsers"
    >
      {direct ? (
        <ShieldCheck size={15} className="text-verified" />
      ) : (
        <Waypoints size={15} className="text-inflight" />
      )}
      {link.type === "direct"
        ? "Direct, encrypted"
        : link.type === "relayed"
          ? "Relayed, encrypted"
          : "Encrypted"}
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

const ThemeIcon = { system: Monitor, light: Sun, dark: Moon };

export function AppShell({ children }) {
  const app = useController();
  const { settings, ready, step, job, notice, leaving } = useAppState();
  const systemDark = useSystemDark();
  const dark =
    ready &&
    (settings.theme === "dark" || (settings.theme === "system" && systemDark));
  const [portal, setPortal] = useState(null);
  const Theme = ThemeIcon[settings.theme] ?? Sun;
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
          className={`bg-background text-foreground flex min-h-dvh flex-col ${dark ? "dark" : ""}`}
        >
          <header className="bg-background/85 sticky top-0 z-30 border-b backdrop-blur">
            <div className="mx-auto flex h-14 max-w-6xl items-center justify-between px-5">
              <div className="flex items-center gap-3">
                <button
                  onClick={goHome}
                  className="font-serif text-xl font-medium tracking-tight"
                  aria-label="FileSync Web, back to the start"
                >
                  FileSync
                  <span className="text-muted-foreground font-normal">
                    {" "}
                    Web
                  </span>
                </button>
                <RoleChip />
              </div>
              <div className="flex items-center gap-2">
                <ConnectionChip />
                {ready && (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Appearance"
                      >
                        <Theme />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-52">
                      <DropdownMenuLabel>Appearance</DropdownMenuLabel>
                      <DropdownMenuRadioGroup
                        value={settings.theme}
                        onValueChange={(theme) => app.updateSettings({ theme })}
                      >
                        <DropdownMenuRadioItem value="light">
                          Light
                        </DropdownMenuRadioItem>
                        <DropdownMenuRadioItem value="dark">
                          Dark
                        </DropdownMenuRadioItem>
                        <DropdownMenuRadioItem value="system">
                          Match my system
                        </DropdownMenuRadioItem>
                      </DropdownMenuRadioGroup>
                      <DropdownMenuSeparator />
                      <p className="text-muted-foreground px-2 py-1.5 text-xs">
                        Stored only in this browser.
                      </p>
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
              </div>
            </div>
          </header>

          <main className="mx-auto w-full max-w-6xl flex-1 px-5 py-8 sm:py-10">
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

          <footer className="text-muted-foreground border-t">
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
