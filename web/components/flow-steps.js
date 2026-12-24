"use client";

import { Check } from "lucide-react";
import { useAppState } from "@/lib/use-app";

const SEND = ["Choose", "Invite", "Send", "Done"];
const RECEIVE = ["Connect", "Review", "Receive", "Done"];
const WAITING = new Set([
  "handshake",
  "idle",
  "waiting-plan",
  "waiting",
  "review",
  "scanning",
]);
const ENDED = new Set(["stopped", "failed", "refused"]);

function currentIndex({ role, step, job }) {
  const phase = job?.phase;
  if (role === "send") {
    if (step === "pick" || step === "ready") return 0;
    if (["link", "connecting", "password", "noconnect"].includes(step))
      return 1;
    return phase === "finished" ? 3 : 2;
  }
  if (["join", "password", "connecting", "noconnect"].includes(step)) return 0;
  if (phase === "finished") return 3;
  if (!ENDED.has(phase) && WAITING.has(phase) && phase !== "scanning") return 1;
  return 2;
}

/** Where you are in the whole journey, on every screen. Done steps get a check, the current one a ring. */
export function FlowSteps() {
  const state = useAppState();
  if (!state.role || state.step === "home") return null;
  const labels = state.role === "send" ? SEND : RECEIVE;
  const current = currentIndex(state);
  return (
    <nav aria-label="Progress" className="mb-8">
      <ol className="flex items-center">
        {labels.map((label, i) => {
          const done =
            i < current ||
            (i === current &&
              label === "Done" &&
              state.job?.phase === "finished");
          const here = i === current && !done;
          return (
            <li
              key={label}
              className={`flex items-center ${i < labels.length - 1 ? "flex-1" : ""}`}
              aria-current={here ? "step" : undefined}
            >
              <span className="flex items-center gap-2.5">
                <span
                  className={`flex size-8 shrink-0 items-center justify-center rounded-full border text-sm font-medium transition-colors ${
                    done
                      ? "border-primary bg-primary text-primary-foreground"
                      : here
                        ? "border-primary bg-card text-primary ring-4 ring-primary/15"
                        : "border-input bg-card text-muted-foreground"
                  }`}
                >
                  {done ? (
                    <Check size={16} strokeWidth={3} aria-hidden />
                  ) : (
                    i + 1
                  )}
                </span>
                <span
                  className={`text-sm ${here ? "font-semibold" : done ? "text-foreground" : "text-muted-foreground"} ${here ? "" : "hidden sm:inline"}`}
                >
                  {label}
                  <span className="sr-only">
                    {done ? " (done)" : here ? " (current step)" : ""}
                  </span>
                </span>
              </span>
              {i < labels.length - 1 && (
                <span
                  aria-hidden
                  className={`mx-3 h-px flex-1 ${i < current ? "bg-primary" : "bg-border"}`}
                />
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
