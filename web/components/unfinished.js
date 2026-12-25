"use client";

import { Trash2 } from "lucide-react";
import { useStaged } from "@/components/staging-info";
import { Button } from "@/components/ui/button";
import { formatBytes, formatCount } from "@/lib/format";
import { useAppState } from "@/lib/use-app";

/** Transfers that were stopped part way and are still kept safe in this browser. Shown only when there are some. */
export function Unfinished() {
  const { caps } = useAppState();
  const { items, discard } = useStaged(caps.canStage);
  if (!items.length) return null;
  return (
    <section aria-labelledby="unfinished" className="surface space-y-4 p-6">
      <div>
        <h2 id="unfinished" className="text-xl font-medium">
          Unfinished downloads on this device
        </h2>
        <p className="text-muted-foreground max-w-prose text-sm">
          These were stopped part way. To continue one, ask the sender to send
          the same files again and open their new link in this browser: only the
          missing pieces are sent. They take up space until you discard them.
        </p>
      </div>
      <ul className="divide-y">
        {items.map((item) => (
          <li
            key={item.key}
            className="flex items-center justify-between gap-3 py-2"
          >
            <span className="min-w-0 text-sm">
              <span className="block truncate font-medium">
                {item.root || "A set of files"}
              </span>
              <span className="text-muted-foreground">
                {formatCount(item.fileCount)}{" "}
                {item.fileCount === 1 ? "file" : "files"} · about{" "}
                {formatBytes(item.savedBytes)} of {formatBytes(item.totalBytes)}{" "}
                kept
              </span>
            </span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void discard(item.key)}
            >
              <Trash2 />
              Discard
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
