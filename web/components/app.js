"use client";

import { Home } from "@/components/home";
import { ConnectFailedPanel } from "@/components/panels";
import { JoinStep, PasswordStep } from "@/components/receive-flow";
import {
  ConnectingStep,
  LinkStep,
  PickStep,
  ReadyStep,
} from "@/components/send-flow";
import { AppShell } from "@/components/shell";
import { TransferView } from "@/components/transfer-view";
import { useAppState } from "@/lib/use-app";

function Screen() {
  const state = useAppState();
  if (!state.ready)
    return <p className="text-muted-foreground pt-12">Loading…</p>;
  switch (state.step) {
    case "pick":
      return <PickStep />;
    case "ready":
      return <ReadyStep />;
    case "link":
      return <LinkStep />;
    case "connecting":
      return <ConnectingStep />;
    case "join":
      return <JoinStep />;
    case "password":
      return <PasswordStep />;
    case "transfer":
      return <TransferView />;
    case "noconnect":
      return <ConnectFailedPanel />;
    default:
      return <Home />;
  }
}

export function App() {
  return (
    <AppShell>
      <Screen />
    </AppShell>
  );
}
