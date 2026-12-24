"use client";

import { useEffect, useState } from "react";
import { plane, planeAt } from "@/lib/plane";
import { useClock, useMounted } from "@/lib/use-clock";

const TRAIL = 26;

function useViewport() {
  const [size, setSize] = useState({ width: 1280, height: 800 });
  useEffect(() => {
    const read = () => setSize({ width: innerWidth, height: innerHeight });
    read();
    addEventListener("resize", read);
    return () => removeEventListener("resize", read);
  }, []);
  return size;
}

/**
 * Behind everything: a soft glow, a few orbit lines, and a small paper plane that flies a slow lap round the page.
 * The plane is also where the theme ripple starts.
 */
export function Backdrop() {
  const { width, height } = useViewport();
  const mounted = useMounted();
  const t = useClock(true, 24);
  const now = planeAt(t, width, height);
  plane.x = now.x;
  plane.y = now.y;
  plane.known = true;
  const deg = (now.heading * 180) / Math.PI;
  const trail = Array.from({ length: TRAIL }, (_, i) =>
    planeAt(t - (i + 1) * 0.16, width, height),
  );
  const orbit = (k) => ({
    cx: width / 2,
    cy: height / 2,
    rx: now.rx * k,
    ry: now.ry * k,
    transform: `rotate(${(now.tilt * 180) / Math.PI} ${width / 2} ${height / 2})`,
  });
  return (
    <div
      aria-hidden="true"
      className="backdrop pointer-events-none fixed inset-0 z-0 overflow-hidden"
    >
      <div className="backdrop-glow absolute inset-0" />
      {mounted && (
        <svg width={width} height={height} className="absolute inset-0">
          {[0.62, 0.82, 1].map((k) => (
            <ellipse
              key={k}
              {...orbit(k)}
              fill="none"
              strokeWidth={1}
              style={{ stroke: "var(--orbit)" }}
              opacity={k === 1 ? 1 : 0.55}
            />
          ))}
          {trail.map((p, i) => (
            <circle
              key={i}
              cx={p.x}
              cy={p.y}
              r={Math.max(0.6, 3 - i * 0.1)}
              style={{ fill: "var(--sender)" }}
              opacity={0.5 * (1 - i / TRAIL)}
            />
          ))}
          <g
            transform={`translate(${now.x} ${now.y}) rotate(${deg}) scale(1.25)`}
          >
            <path d="M11 0L-11 -9L-6 0Z" style={{ fill: "var(--plane)" }} />
            <path
              d="M11 0L-6 0L-11 9L-2 5Z"
              style={{ fill: "var(--plane)" }}
              opacity={0.6}
            />
          </g>
        </svg>
      )}
    </div>
  );
}
