"use client";

import { memo } from "react";

/**
 * The consignment ribbon: every slat is a slice of the whole transfer. The lower part of a slat fills
 * blue as pieces are checked and saved; the part above it is yellow while pieces are on their way.
 * Drawn with plain elements, so it follows the theme through the same colour variables as the rest.
 */
function Slat({ done, flying }) {
  return (
    <div className="bg-pending relative h-full min-w-0 flex-1 overflow-hidden rounded-t-[3px]">
      {done > 0 && (
        <div
          className="bg-primary absolute inset-x-0 bottom-0"
          style={{ height: `${done * 100}%` }}
        />
      )}
      {flying > 0 && (
        <div
          className="bg-inflight absolute inset-x-0"
          style={{
            bottom: `${done * 100}%`,
            height: `${Math.min(flying, 1 - done) * 100}%`,
          }}
        />
      )}
    </div>
  );
}

const MemoSlat = memo(Slat);

export function PieceMap({ cells, summary }) {
  const slats = [];
  for (let i = 0; i < cells.length / 2; i++)
    slats.push(
      <MemoSlat key={i} done={cells[i * 2]} flying={cells[i * 2 + 1]} />,
    );
  return (
    <div>
      <div
        role="img"
        aria-label={summary}
        className="flex h-[104px] gap-px sm:gap-0.5"
      >
        {slats}
      </div>
      <div className="text-muted-foreground mt-3 flex flex-wrap items-center gap-x-5 gap-y-1 text-xs">
        <span className="flex items-center gap-1.5">
          <i className="bg-primary inline-block h-2.5 w-2.5 rounded-[2px]" />
          Checked and saved
        </span>
        <span className="flex items-center gap-1.5">
          <i className="bg-inflight inline-block h-2.5 w-2.5 rounded-[2px]" />
          On its way
        </span>
        <span className="flex items-center gap-1.5">
          <i className="bg-pending inline-block h-2.5 w-2.5 rounded-[2px]" />
          Not yet sent
        </span>
      </div>
    </div>
  );
}
