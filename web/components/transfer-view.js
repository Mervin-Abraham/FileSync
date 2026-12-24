"use client";

import { Dashboard } from "@/components/dashboard/dashboard";
import {
  EndPanel,
  FinishedPanel,
  IdleReviewBanner,
  LostPanel,
  ReviewPanel,
  WaitingPanel,
} from "@/components/panels";
import { useAppState } from "@/lib/use-app";

export function TransferView() {
  const { job, role } = useAppState();
  if (!job) return null;
  const phase = job.phase;
  const sending = role === "send";

  if (phase === "lost") return <LostPanel />;
  if (phase === "finished") return <FinishedPanel />;
  if (phase === "stopped" || phase === "failed" || phase === "refused")
    return <EndPanel kind={phase} />;
  if (phase === "handshake" || phase === "idle") {
    return (
      <WaitingPanel
        text={{
          title: "Waiting for the other person",
          intro: "You are connected. The transfer starts in a moment.",
          status: "Getting ready…",
        }}
      />
    );
  }
  if (phase === "waiting-plan" || phase === "waiting") {
    return (
      <WaitingPanel
        text={
          sending
            ? {
                title: "Waiting for the receiver",
                intro:
                  "They are looking over the list of files and choosing where to save them.",
                status: "Waiting for them to accept…",
              }
            : {
                title: "Waiting for the sender",
                intro: "The sender is preparing the list of files.",
                status: "Waiting for the list…",
              }
        }
      />
    );
  }
  if (phase === "review") return <ReviewPanel />;
  if (phase === "scanning") {
    return (
      <WaitingPanel
        text={{
          title: "Checking the folder",
          intro:
            "Looking at what is already in the folder you chose, so nothing is sent twice.",
          status: "Checking…",
        }}
      />
    );
  }
  if (!job.snapshot) return null;
  return (
    <div className="space-y-6">
      {phase === "idle-review" && <IdleReviewBanner />}
      <Dashboard />
    </div>
  );
}
