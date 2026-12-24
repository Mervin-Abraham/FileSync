import { flushSync } from "react-dom";

/**
 * Change the theme with a ripple: the new look spreads in a growing circle from (x, y) over everything on the page,
 * instead of the page blinking from one to the other. It uses the browser's view transitions, which only take a
 * picture of the page before and after; this code adds and removes no elements. Where that is not available, or the
 * person asked for less motion, `apply` just runs and the page fades its colours (see `fade` in the shell).
 * Resolves true when the ripple ran.
 */
export async function rippleTheme(apply, { x, y }) {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduced || typeof document.startViewTransition !== "function") {
    apply();
    return false;
  }
  const transition = document.startViewTransition(() => {
    flushSync(apply);
  });
  try {
    await transition.ready;
    const reach = Math.hypot(
      Math.max(x, innerWidth - x),
      Math.max(y, innerHeight - y),
    );
    document.documentElement.animate(
      {
        clipPath: [
          `circle(0px at ${x}px ${y}px)`,
          `circle(${reach}px at ${x}px ${y}px)`,
        ],
      },
      {
        duration: 1100,
        easing: "cubic-bezier(0.22, 0.7, 0.2, 1)",
        pseudoElement: "::view-transition-new(root)",
      },
    );
    await transition.finished;
    return true;
  } catch {
    return false;
  }
}
