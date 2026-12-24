"use client";

import { useId, useMemo, useRef } from "react";
import { LAND } from "@/engine/land";
import {
  approachAngle,
  arc,
  faces,
  framing,
  screen,
  toVector,
  turn,
} from "@/lib/globe-math";
import { useClock, useMounted, useReducedMotion } from "@/lib/use-clock";

const SIZE = 600;
const C = SIZE / 2;
const R = 238;

// The land as unit vectors, made once.
const LAND_VECTORS = (() => {
  const out = new Float32Array((LAND.length / 2) * 3);
  for (let i = 0; i < LAND.length; i += 2) {
    const v = toVector(LAND[i] / 10, LAND[i + 1] / 10);
    out.set(v, (i / 2) * 3);
  }
  return out;
})();

/** The land dots that face us, in three bands from the middle of the disc to its edge, as three path strings. */
function landPaths(lon, tilt) {
  const bands = ["", "", ""];
  const c = Math.cos(-lon * (Math.PI / 180));
  const s = Math.sin(-lon * (Math.PI / 180));
  const ct = Math.cos(tilt * (Math.PI / 180));
  const st = Math.sin(tilt * (Math.PI / 180));
  for (let i = 0; i < LAND_VECTORS.length; i += 3) {
    const vx = LAND_VECTORS[i];
    const vy = LAND_VECTORS[i + 1];
    const vz = LAND_VECTORS[i + 2];
    const x = vx * c + vz * s;
    const z = -vx * s + vz * c;
    const zz = vy * st + z * ct;
    if (zz <= 0.02) continue;
    const y = vy * ct - z * st;
    const band = zz > 0.62 ? 0 : zz > 0.3 ? 1 : 2;
    bands[band] += `M${(C + R * x).toFixed(1)} ${(C - R * y).toFixed(1)}h0.1`;
  }
  return bands;
}

/** Break a flight into runs of points that face us, so the part behind the planet is not drawn. */
function flight(points, lon, tilt) {
  const runs = [];
  let run = [];
  for (const p of points) {
    const t = screen(turn(p, lon, tilt), R, C, C);
    if (faces([0, 0, t.z])) run.push(t);
    else if (run.length) {
      runs.push(run);
      run = [];
    }
  }
  if (run.length) runs.push(run);
  return runs;
}

const pathOf = (runs) =>
  runs
    .map(
      (run) =>
        "M" + run.map((p) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join("L"),
    )
    .join("");

/** A peer's progress, or a function of time for the looping demo on the home page. */
const progressOf = (peer, t) =>
  typeof peer.progress === "function" ? peer.progress(t) : (peer.progress ?? 0);

const STATE_COLOR = {
  open: "var(--receiver)",
  connecting: "var(--inflight)",
  waiting: "var(--inflight)",
  lost: "var(--inflight)",
  done: "var(--verified)",
  failed: "var(--attention)",
  stopped: "var(--attention)",
};

const chipWidth = (text) => 32 + text.length * 7.3;

/** Where a chip sits: the box it covers, so two labels that would overlap can be told apart. */
function chipBox(x, y, text, flip) {
  const width = chipWidth(text);
  const left = flip ? x - 14 - width : x + 14;
  return { left, top: y - 36, right: left + width, bottom: y - 10 };
}

const overlaps = (a, b) =>
  a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

function Chip({ x, y, text, color, flip }) {
  const width = chipWidth(text);
  const left = flip ? x - 14 - width : x + 14;
  return (
    <g pointerEvents="none">
      <rect
        x={left}
        y={y - 36}
        width={width}
        height={26}
        rx={13}
        style={{ fill: "var(--chip-bg)", stroke: "var(--chip-border)" }}
      />
      <circle cx={left + 13} cy={y - 23} r={4} style={{ fill: color }} />
      <text
        x={left + 24}
        y={y - 18.5}
        fontSize={12.5}
        style={{ fill: "var(--foreground)" }}
      >
        {text}
      </text>
    </g>
  );
}

/**
 * The Earth at night, drawn as dots, with pins where people are and a flight between them.
 * `me` is this browser, `peers` are the people at the other end. A place of null is a person who chose to
 * stay hidden: they are counted but not shown on the map.
 */
export function Globe({
  me = null,
  peers = [],
  pinging = false,
  spin = true,
  follow = true,
  className = "",
  label = "A globe showing where the files are travelling",
}) {
  const id = useId().replace(/:/g, "");
  const mounted = useMounted();
  const reduced = useReducedMotion();
  const t = useClock(true, 30);
  const view = useRef({ lon: 20, tilt: 18, last: 0 });

  const shown = useMemo(() => peers.filter((p) => p.place), [peers]);
  const focus = useMemo(() => {
    if (!follow) return null;
    const places = [me?.place, ...shown.map((p) => p.place)].filter(Boolean);
    return framing(places);
  }, [me, shown, follow]);

  // Turn towards what matters, or drift slowly when there is nothing to show.
  const v = view.current;
  const dt = Math.min(0.2, Math.max(0, t - v.last));
  v.last = t;
  if (reduced) {
    if (focus) {
      v.lon = focus.lon;
      v.tilt = focus.tilt;
    }
  } else if (focus) {
    const k = 1 - Math.exp(-dt * 1.8);
    v.lon = approachAngle(v.lon, focus.lon, k);
    v.tilt += (focus.tilt - v.tilt) * k;
  } else if (spin) {
    v.lon += dt * 7;
    v.tilt += (18 - v.tilt) * (1 - Math.exp(-dt * 1.5));
  }
  const [near, mid, far] = landPaths(v.lon, v.tilt);

  const pin = (place) => {
    const p = screen(
      turn(toVector(place.lat, place.lon), v.lon, v.tilt),
      R,
      C,
      C,
    );
    return { ...p, visible: p.z > 0.02 };
  };
  const mePin = me?.place ? pin(me.place) : null;
  const mineColor = me?.color ?? "var(--sender)";
  const hidden = peers.length - shown.length;

  // Labels are placed in order (this browser first); one that would sit on top of an earlier one is left off,
  // and its pin still shows.
  const placed = [];
  const wanted = new Set();
  const consider = (key, p, text) => {
    if (!p?.visible) return;
    const box = chipBox(p.x, p.y, text, p.x > C + 40);
    if (placed.some((other) => overlaps(box, other))) return;
    placed.push(box);
    wanted.add(key);
  };
  consider("me", mePin, me?.label ?? "");
  for (const peer of shown) consider(peer.id, pin(peer.place), peer.label);

  return (
    <svg
      viewBox={`0 0 ${SIZE} ${SIZE}`}
      role="img"
      aria-label={label}
      className={className}
    >
      <defs>
        <radialGradient id={`${id}-glow`} cx="50%" cy="50%" r="50%">
          <stop
            offset="68%"
            style={{ stopColor: "var(--globe-glow)", stopOpacity: 0.55 }}
          />
          <stop
            offset="82%"
            style={{ stopColor: "var(--globe-glow)", stopOpacity: 0.16 }}
          />
          <stop
            offset="100%"
            style={{ stopColor: "var(--globe-glow)", stopOpacity: 0 }}
          />
        </radialGradient>
        <radialGradient id={`${id}-body`} cx="38%" cy="32%" r="78%">
          <stop offset="0%" style={{ stopColor: "var(--globe-body-a)" }} />
          <stop offset="100%" style={{ stopColor: "var(--globe-body-b)" }} />
        </radialGradient>
        <radialGradient id={`${id}-rim`} cx="50%" cy="50%" r="50%">
          <stop
            offset="88%"
            style={{ stopColor: "var(--globe-glow)", stopOpacity: 0 }}
          />
          <stop
            offset="100%"
            style={{ stopColor: "var(--globe-glow)", stopOpacity: 0.5 }}
          />
        </radialGradient>
      </defs>

      <circle cx={C} cy={C} r={R * 1.24} fill={`url(#${id}-glow)`} />
      <circle cx={C} cy={C} r={R} fill={`url(#${id}-body)`} />
      {!mounted ? null : (
        <>
          <g strokeLinecap="round" style={{ stroke: "var(--globe-dot)" }}>
            <path d={far} strokeWidth={1.5} opacity={0.35} />
            <path d={mid} strokeWidth={2.2} opacity={0.65} />
            <path d={near} strokeWidth={2.8} opacity={1} />
          </g>
          <circle cx={C} cy={C} r={R} fill={`url(#${id}-rim)`} />

          {shown.map((peer) => {
            if (!me?.place) return null;
            const runs = flight(arc(me.place, peer.place), v.lon, v.tilt);
            const d = pathOf(runs);
            const color =
              peer.color ?? STATE_COLOR[peer.state] ?? "var(--receiver)";
            const live =
              peer.state === "open" && !peer.paused && peer.speed > 0;
            const dashed = ["lost", "connecting", "waiting", "failed"].includes(
              peer.state,
            );
            const flat = runs.flat();
            const points = peer.incoming ? flat.toReversed() : flat;
            const count = live
              ? Math.min(14, 3 + Math.round(peer.speed * 11))
              : 0;
            const flicker =
              peer.state === "lost"
                ? 0.35 + 0.35 * Math.abs(Math.sin(t * 5))
                : 1;
            return (
              <g key={peer.id} opacity={flicker}>
                <path
                  d={d}
                  fill="none"
                  strokeWidth={5}
                  opacity={0.12}
                  style={{ stroke: color }}
                />
                <path
                  d={d}
                  fill="none"
                  strokeWidth={2}
                  strokeLinecap="round"
                  strokeDasharray={
                    dashed ? "3 7" : peer.state === "done" ? undefined : "2 9"
                  }
                  strokeDashoffset={reduced ? 0 : -t * (dashed ? 18 : 34)}
                  style={{ stroke: color }}
                />
                {points.length > 2 &&
                  Array.from({ length: count }, (_, i) => {
                    const phase =
                      (t * (0.22 + peer.speed * 0.5) + i / count) % 1;
                    const p =
                      points[
                        Math.min(
                          points.length - 1,
                          Math.floor(phase * points.length),
                        )
                      ];
                    const size = 2.2 + 2.2 * Math.sin(Math.PI * phase);
                    return (
                      <circle
                        key={i}
                        cx={p.x}
                        cy={p.y}
                        r={size}
                        style={{ fill: "var(--packet)" }}
                        opacity={0.35 + 0.65 * Math.sin(Math.PI * phase)}
                      />
                    );
                  })}
              </g>
            );
          })}

          {shown.map((peer) => {
            const p = pin(peer.place);
            if (!p.visible) return null;
            const color =
              peer.color ?? STATE_COLOR[peer.state] ?? "var(--receiver)";
            const circumference = 2 * Math.PI * 11;
            const ring =
              (((t * 0.7 + (peer.id.charCodeAt(0) % 7) / 7) % 1) + 1) % 1;
            return (
              <g key={`pin-${peer.id}`}>
                {peer.state === "open" && !reduced && (
                  <circle
                    cx={p.x}
                    cy={p.y}
                    r={8 + ring * 22}
                    fill="none"
                    strokeWidth={1.5}
                    opacity={(1 - ring) * 0.5}
                    style={{ stroke: color }}
                  />
                )}
                <circle
                  cx={p.x}
                  cy={p.y}
                  r={11}
                  fill="none"
                  strokeWidth={3}
                  opacity={0.2}
                  style={{ stroke: color }}
                />
                <circle
                  cx={p.x}
                  cy={p.y}
                  r={11}
                  fill="none"
                  strokeWidth={3}
                  strokeLinecap="round"
                  strokeDasharray={circumference}
                  strokeDashoffset={circumference * (1 - progressOf(peer, t))}
                  transform={`rotate(-90 ${p.x} ${p.y})`}
                  style={{ stroke: color }}
                />
                <circle cx={p.x} cy={p.y} r={4.5} style={{ fill: color }} />
                {wanted.has(peer.id) && (
                  <Chip
                    x={p.x}
                    y={p.y}
                    flip={p.x > C + 40}
                    color={color}
                    text={peer.label}
                  />
                )}
              </g>
            );
          })}

          {mePin?.visible && (
            <g>
              {!reduced &&
                [0, 0.5].map((offset) => {
                  const ring = (t * (pinging ? 0.9 : 0.45) + offset) % 1;
                  return (
                    <circle
                      key={offset}
                      cx={mePin.x}
                      cy={mePin.y}
                      r={6 + ring * (pinging ? 46 : 26)}
                      fill="none"
                      strokeWidth={2}
                      opacity={(1 - ring) * 0.65}
                      style={{ stroke: mineColor }}
                    />
                  );
                })}
              <circle
                cx={mePin.x}
                cy={mePin.y}
                r={6}
                style={{ fill: mineColor }}
              />
              <circle
                cx={mePin.x}
                cy={mePin.y}
                r={2.2}
                style={{ fill: "var(--background)" }}
              />
              {wanted.has("me") && (
                <Chip
                  x={mePin.x}
                  y={mePin.y}
                  flip={mePin.x > C + 40}
                  color={mineColor}
                  text={me.label}
                />
              )}
            </g>
          )}

          {hidden > 0 && (
            <g pointerEvents="none">
              <text
                x={C}
                y={SIZE - 10}
                textAnchor="middle"
                fontSize={13}
                style={{ fill: "var(--muted-foreground)" }}
              >
                {hidden === 1
                  ? "1 more, location hidden"
                  : `${hidden} more, locations hidden`}
              </text>
            </g>
          )}
        </>
      )}
    </svg>
  );
}
