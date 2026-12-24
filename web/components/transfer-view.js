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
import { PeersPanel, StageGlobe } from "@/components/stage";
import { useAppState } from "@/lib/use-app";

function Detail() {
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
          title: sending ? "Getting ready" : "Waiting for the other person",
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
                title: "Waiting for them to accept",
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

/** The globe on top, then (for a sender) everyone who opened the link, then the details of whoever is selected. */
export function TransferView() {
  const { role, job } = useAppState();
  const sending = role === "send";
  const phase = job?.phase;
  // Once a receiver is busy saving, or a transfer is over, the globe shrinks to make room for the numbers.
  const compact =
    Boolean(job?.snapshot) && !["lost", "waiting", "review"].includes(phase);
  return (
    <div className="space-y-8">
      <div
        className={
          sending
            ? "grid items-center gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]"
            : ""
        }
      >
        {sending && <PeersPanel />}
        <StageGlobe
          className={`mx-auto w-full ${compact || sending ? "max-w-[460px]" : "max-w-[520px]"}`}
        />
      </div>
      <Detail />
    </div>
  );
}
