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
import { Globe } from "@/components/globe";
import { Unfinished } from "@/components/unfinished";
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
    "Each person who opens it starts receiving by itself, straight from your browser to theirs.",
  ],
];

const FACTS = [
  [
    Lock,
    "Encrypted end to end",
    "Only the two browsers can read the files. Every connection is sealed with a quantum-resistant key exchange on top of the browser's own encryption. A password is optional.",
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
    "Lost the connection, closed the page or shut the laptop? Open the link again and only what is missing is sent.",
  ],
];

// A loop that shows what the page does: one sender in Mumbai, three people opening the same link.
const DEMO_ME = {
  place: { lat: 19.1, lon: 72.9, city: "Mumbai", tz: "" },
  label: "Sender · Mumbai",
};
const demo = (id, label, lat, lon, speed, shift) => ({
  id,
  label,
  place: { lat, lon, city: label, tz: "" },
  state: "open",
  speed,
  progress: (t) => (t * 0.045 + shift) % 1,
});
const DEMO_PEERS = [
  demo("a", "London", 51.5, -0.1, 0.8, 0.1),
  demo("b", "São Paulo", -23.5, -46.6, 0.45, 0.45),
  demo("c", "Sydney", -33.9, 151.2, 0.6, 0.75),
];

export function Home() {
  const app = useController();
  const { caps } = useAppState();
  return (
    <div className="space-y-24 pt-2 sm:pt-4">
      <section className="relative grid items-center gap-6 lg:grid-cols-[1fr_1.05fr]">
        <div className="relative z-10 space-y-6">
          <h1
            className="rise text-5xl leading-[1.02] font-semibold tracking-tight text-balance sm:text-7xl"
            style={{ "--i": 0 }}
          >
            File transfer on the web,{" "}
            <span className="text-gradient">around the world.</span>
          </h1>
          <p
            className="rise text-muted-foreground max-w-xl text-lg text-pretty"
            style={{ "--i": 1 }}
          >
            One link. Everyone you give it to downloads straight from your
            browser, encrypted. No server in the middle, nothing to install, no
            account.
          </p>
          <div className="rise flex flex-wrap gap-3 pt-1" style={{ "--i": 2 }}>
            <Button
              size="lg"
              className="h-12 rounded-full px-7 text-base"
              onClick={() => app.startSend()}
              disabled={!caps.supported}
            >
              <ArrowUpFromLine />
              Send files
            </Button>
            <Button
              size="lg"
              variant="outline"
              className="h-12 rounded-full px-7 text-base backdrop-blur"
              onClick={() => app.startReceive()}
              disabled={!caps.supported}
            >
              <ArrowDownToLine />
              Receive files
            </Button>
          </div>
          <p
            className="rise text-muted-foreground text-sm"
            style={{ "--i": 3 }}
          >
            Got a link? Just open it. This page will start receiving by itself.
          </p>
        </div>
        <Globe
          me={DEMO_ME}
          peers={DEMO_PEERS}
          pinging
          follow={false}
          label="A globe: one sender in Mumbai sending to people in London, São Paulo and Sydney"
          className="mx-auto w-full max-w-[640px] drop-shadow-[0_0_60px_rgb(192_38_211/0.25)]"
        />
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

      <Unfinished />

      <section aria-labelledby="how" className="space-y-6">
        <h2 id="how" className="text-3xl font-medium">
          How it works
        </h2>
        <ol className="grid gap-5 sm:grid-cols-3">
          {STEPS.map(([Icon, title, text], i) => (
            <li key={title} className="surface space-y-3 p-6">
              <div className="flex items-center justify-between">
                <span className="flex size-12 items-center justify-center rounded-2xl bg-linear-to-br from-[#ff4fa3] to-[#8b3cf0] text-white shadow-[0_10px_24px_-10px_rgb(224_53_154/0.7)]">
                  <Icon size={22} aria-hidden />
                </span>
                <span className="text-gradient font-serif text-5xl font-semibold">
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
            transfer takes hours.
          </p>
        </div>
      </section>
    </div>
  );
}
