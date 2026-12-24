"use client";

import {
  ArrowDownToLine,
  ArrowUpFromLine,
  FolderOpen,
  HardDrive,
  Link2,
  Lock,
  RefreshCw,
  ServerOff,
  ShieldCheck,
} from "lucide-react";
import { HandoverArt } from "@/components/handover-art";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { TIER_TEXT } from "@/engine/capabilities";
import { useAppState, useController } from "@/lib/use-app";

const STEPS = [
  [
    FolderOpen,
    "Pick what to send",
    "A whole folder or a few files. The page only reads them; nothing is uploaded.",
  ],
  [
    Link2,
    "Send them a link",
    "Any chat or email will do. Add a password if you want one.",
  ],
  [
    ShieldCheck,
    "They open it",
    "The transfer starts by itself, straight from your browser to theirs.",
  ],
];

const FACTS = [
  [
    Lock,
    "Encrypted end to end",
    "Only the two browsers can read the files, and each connection uses fresh keys. A password is optional.",
  ],
  [
    ServerOff,
    "Your files never touch a server",
    "Nothing is uploaded or stored. Only a few hundred bytes of encrypted connection details pass through a public relay, which cannot read them.",
  ],
  [
    HardDrive,
    "Built for huge folders",
    "Hundreds of gigabytes and a million files, checked piece by piece as they arrive.",
  ],
  [
    RefreshCw,
    "Picks up where it stopped",
    "Lost the connection or closed the laptop? Only what is missing is sent next time.",
  ],
];

export function Home() {
  const app = useController();
  const { caps } = useAppState();
  return (
    <div className="space-y-20 pt-2 sm:pt-6">
      <section className="grid items-center gap-10 lg:grid-cols-[1.05fr_1fr]">
        <div className="space-y-6">
          <h1 className="text-4xl leading-[1.06] font-medium text-balance sm:text-6xl">
            Send a whole phone backup to someone far away.
          </h1>
          <p className="text-muted-foreground max-w-xl text-lg text-pretty">
            Straight from your browser to theirs, encrypted. There is no server
            in the middle, nothing to install and no account.
          </p>
          <div className="flex flex-wrap gap-3 pt-1">
            <Button
              size="lg"
              className="h-12 px-6 text-base"
              onClick={() => app.startSend()}
              disabled={!caps.supported}
            >
              <ArrowUpFromLine />
              Send files
            </Button>
            <Button
              size="lg"
              variant="outline"
              className="bg-card h-12 px-6 text-base"
              onClick={() => app.startReceive()}
              disabled={!caps.supported}
            >
              <ArrowDownToLine />
              Receive files
            </Button>
          </div>
          <p className="text-muted-foreground text-sm">
            Got a link? Just open it. This page will start receiving by itself.
          </p>
        </div>
        <HandoverArt className="mx-auto w-full max-w-xl" />
      </section>

      {!caps.supported && (
        <Alert variant="destructive">
          <AlertTitle>This browser cannot be used</AlertTitle>
          <AlertDescription>
            FileSync Web needs a current Chrome, Edge, Firefox or Safari, opened
            directly as a page (not inside another site).
          </AlertDescription>
        </Alert>
      )}

      <section aria-labelledby="how" className="space-y-6">
        <h2 id="how" className="text-3xl font-medium">
          How it works
        </h2>
        <ol className="grid gap-5 sm:grid-cols-3">
          {STEPS.map(([Icon, title, text], i) => (
            <li key={title} className="surface space-y-3 p-6">
              <div className="flex items-center justify-between">
                <span className="bg-primary/10 text-primary flex size-11 items-center justify-center rounded-full">
                  <Icon size={22} aria-hidden />
                </span>
                <span className="text-muted-foreground/60 font-serif text-4xl">
                  {i + 1}
                </span>
              </div>
              <h3 className="text-xl font-medium">{title}</h3>
              <p className="text-muted-foreground text-sm text-pretty">
                {text}
              </p>
            </li>
          ))}
        </ol>
      </section>

      <section aria-labelledby="why" className="space-y-6">
        <h2 id="why" className="text-3xl font-medium">
          Why you can trust it
        </h2>
        <ul className="grid gap-x-10 gap-y-7 sm:grid-cols-2">
          {FACTS.map(([Icon, title, text]) => (
            <li key={title} className="flex gap-4">
              <Icon
                className="text-primary mt-1 shrink-0"
                size={22}
                aria-hidden
              />
              <div>
                <h3 className="text-lg font-medium">{title}</h3>
                <p className="text-muted-foreground text-sm text-pretty">
                  {text}
                </p>
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section className="surface flex gap-4 p-6">
        <ShieldCheck className="text-verified mt-0.5 shrink-0" aria-hidden />
        <div className="text-muted-foreground max-w-3xl space-y-2 text-sm">
          <p className="text-foreground font-medium">Before you start</p>
          <p>{TIER_TEXT[caps.tier]}</p>
          <p>
            Keep both computers awake and this page open while it runs. A big
            backup takes hours.
          </p>
        </div>
      </section>
    </div>
  );
}
