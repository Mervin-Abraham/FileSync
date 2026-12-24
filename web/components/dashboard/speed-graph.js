"use client";

import { formatSpeed } from "@/lib/format";

const W = 300;
const H = 72;

export function SpeedGraph({ values, speed }) {
  const recent = values.slice(-300);
  const max = Math.max(1, ...recent);
  const step = recent.length > 1 ? W / (recent.length - 1) : W;
  const points = recent.map(
    (v, i) =>
      `${(i * step).toFixed(1)} ${(H - 2 - (v / max) * (H - 8)).toFixed(1)}`,
  );
  const line = points.length ? `M${points.join(" L")}` : "";
  const area = points.length
    ? `${line} L${((recent.length - 1) * step).toFixed(1)} ${H} L0 ${H} Z`
    : "";
  return (
    <div>
      <div className="flex items-baseline justify-between text-xs">
        <span className="text-muted-foreground">
          Speed, last {Math.max(1, Math.round(recent.length / 60))} min
        </span>
        <span className="text-muted-foreground">top {formatSpeed(max)}</span>
      </div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`Current speed ${formatSpeed(speed)}`}
        className="mt-1 h-[72px] w-full"
      >
        <line
          x1="0"
          x2={W}
          y1={H - 0.5}
          y2={H - 0.5}
          stroke="var(--border)"
          strokeWidth="1"
          vectorEffect="non-scaling-stroke"
        />
        {area && <path d={area} fill="var(--primary)" fillOpacity="0.14" />}
        {line && (
          <path
            d={line}
            fill="none"
            stroke="var(--primary)"
            strokeWidth="1.5"
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>
    </div>
  );
}
