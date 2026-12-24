"use client";

import { Search } from "lucide-react";
import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { formatBytes } from "@/lib/format";
import { FILTERS, STATUS_LABEL, STATUS_TONE } from "@/lib/status";

const ROW = 38;
const VIEW = 400;
const OVERSCAN = 8;

/** Every file, searchable and filterable. Only the rows in view are drawn, so a million files stay fast. */
export function FileTable({ progress, version, role }) {
  const [filter, setFilter] = useState("all");
  const [query, setQuery] = useState("");
  const deferred = useDeferredValue(query);
  const [scroll, setScroll] = useState(0);
  const labels = STATUS_LABEL(role);

  // Rebuilt only when the filter, the search, or the counts of what is in each state change.
  const countsKey = progress.counts.join(",");
  const indices = useMemo(() => {
    const wanted = FILTERS.find((f) => f[0] === filter)[2];
    const needle = deferred.trim().toLowerCase();
    if (!wanted && !needle) return null;
    const out = [];
    const set = wanted ? new Set(wanted) : null;
    for (let i = 0; i < progress.fileCount; i++) {
      if (set && !set.has(progress.status[i])) continue;
      if (needle && !progress.paths[i].toLowerCase().includes(needle)) continue;
      out.push(i);
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [progress, filter, deferred, countsKey]);

  const total = indices ? indices.length : progress.fileCount;
  useEffect(() => {
    setScroll(0);
  }, [filter, deferred]);

  const first = Math.max(0, Math.floor(scroll / ROW) - OVERSCAN);
  const last = Math.min(total, Math.ceil((scroll + VIEW) / ROW) + OVERSCAN);
  const rows = [];
  for (let k = first; k < last; k++) {
    const i = indices ? indices[k] : k;
    const row = progress.row(i);
    const slash = row.path.lastIndexOf("/");
    rows.push(
      <div
        key={i}
        role="row"
        className="hover:bg-accent/50 absolute right-0 left-0 flex items-center gap-3 border-b px-3 text-sm"
        style={{ top: k * ROW, height: ROW }}
      >
        <div role="cell" className="min-w-0 flex-1 truncate" title={row.path}>
          <span className="text-muted-foreground">
            {slash >= 0 ? row.path.slice(0, slash + 1) : ""}
          </span>
          {row.path.slice(slash + 1)}
        </div>
        <div
          role="cell"
          className="text-muted-foreground w-20 shrink-0 text-right tabular-nums"
        >
          {formatBytes(row.size)}
        </div>
        <div
          role="cell"
          className={`w-28 shrink-0 font-medium ${STATUS_TONE[row.status]}`}
        >
          {labels[row.status]}
        </div>
        <div
          role="cell"
          className="text-muted-foreground hidden w-56 shrink-0 truncate text-xs lg:block"
          title={row.detail}
        >
          {row.detail}
        </div>
      </div>,
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <Tabs value={filter} onValueChange={setFilter}>
          <TabsList className="h-auto flex-wrap">
            {FILTERS.map(([key, label]) => (
              <TabsTrigger key={key} value={key} className="text-xs">
                {label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <div className="relative ml-auto w-full sm:w-64">
          <Search
            className="text-muted-foreground pointer-events-none absolute top-2.5 left-2.5"
            size={15}
          />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search file names"
            aria-label="Search file names"
            className="h-9 pl-8"
          />
        </div>
      </div>
      <div
        role="table"
        aria-label="Files"
        aria-rowcount={total}
        className="bg-card overflow-hidden rounded-md border"
      >
        <div
          role="row"
          className="text-muted-foreground flex gap-3 border-b px-3 py-2 text-xs font-medium"
        >
          <div role="columnheader" className="flex-1">
            Name
          </div>
          <div role="columnheader" className="w-20 text-right">
            Size
          </div>
          <div role="columnheader" className="w-28">
            Status
          </div>
          <div role="columnheader" className="hidden w-56 lg:block">
            Detail
          </div>
        </div>
        <div
          key={`${filter}|${deferred}`}
          tabIndex={0}
          aria-label="File list, scroll to see more"
          className="relative overflow-y-auto"
          style={{ height: Math.min(VIEW, Math.max(ROW * 2, total * ROW)) }}
          onScroll={(e) => setScroll(e.currentTarget.scrollTop)}
        >
          <div style={{ height: total * ROW }} />
          {rows}
          {total === 0 && (
            <p className="text-muted-foreground absolute inset-x-0 top-6 text-center text-sm">
              No files match.
            </p>
          )}
        </div>
      </div>
      <p className="text-muted-foreground text-xs" aria-live="polite">
        {total.toLocaleString("en")} {total === 1 ? "file" : "files"} shown
      </p>
    </div>
  );
}
