"use client";

import { AlertTriangle, CircleAlert, Info } from "lucide-react";
import { formatClock } from "@/lib/format";

const ICON = { info: Info, warn: AlertTriangle, error: CircleAlert };
const TONE = {
  info: "text-muted-foreground",
  warn: "text-inflight",
  error: "text-attention",
};

export function EventLog({ events }) {
  if (!events.length)
    return (
      <p className="text-muted-foreground text-sm">Nothing has happened yet.</p>
    );
  return (
    <ol
      className="max-h-56 space-y-1.5 overflow-y-auto pr-1 text-sm"
      aria-label="Events"
    >
      {[...events].reverse().map((event, i) => {
        const Icon = ICON[event.level] ?? Info;
        return (
          <li key={`${event.at}-${i}`} className="flex gap-2.5">
            <Icon
              size={15}
              className={`mt-0.5 shrink-0 ${TONE[event.level]}`}
              aria-hidden
            />
            <span className="text-muted-foreground w-[4.5rem] shrink-0 tabular-nums">
              {formatClock(event.at)}
            </span>
            <span className="min-w-0 break-words">{event.message}</span>
          </li>
        );
      })}
    </ol>
  );
}
