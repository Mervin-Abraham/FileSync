"use client";

import { useEffect, useState, useSyncExternalStore } from "react";

const QUERY = "(prefers-reduced-motion: reduce)";

/** False while the page is being built on the server and while the browser hydrates it, true afterwards. Animated drawings wait for this so the two renderings cannot disagree in the last decimal place. */
export function useMounted() {
  return useSyncExternalStore(
    () => () => undefined,
    () => true,
    () => false,
  );
}

/** True when the person asked their system for less motion. */
export function useReducedMotion() {
  return useSyncExternalStore(
    (notify) => {
      const query = matchMedia(QUERY);
      query.addEventListener("change", notify);
      return () => query.removeEventListener("change", notify);
    },
    () => matchMedia(QUERY).matches,
    () => true,
  );
}

/**
 * Seconds since this mounted, ticking about `fps` times a second while the page is visible.
 * It stands still when `active` is false or when less motion was asked for, so nothing animates then.
 */
export function useClock(active = true, fps = 30) {
  const [seconds, setSeconds] = useState(0);
  const reduced = useReducedMotion();
  useEffect(() => {
    if (!active || reduced) return undefined;
    const start = performance.now();
    const gap = 1000 / fps - 2;
    let last = 0;
    let frame = 0;
    const loop = (now) => {
      frame = requestAnimationFrame(loop);
      if (now - last < gap) return;
      last = now;
      setSeconds(Math.max(0, (now - start) / 1000));
    };
    const onVisible = () => {
      cancelAnimationFrame(frame);
      if (document.visibilityState === "visible")
        frame = requestAnimationFrame(loop);
    };
    frame = requestAnimationFrame(loop);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [active, reduced, fps]);
  return seconds;
}
