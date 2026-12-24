// Where the paper plane in the background is right now, in screen pixels, so the theme switch can ripple out from it.
// The backdrop writes this a few times a second; nothing else changes it.
export const plane = { x: 0, y: 0, known: false };

/** The plane's place on its lap round the page: an ellipse tilted a little, one lap a minute. */
export function planeAt(seconds, width, height) {
  const angle = (seconds / 62) * Math.PI * 2 - 0.9;
  const rx = width * 0.47;
  const ry = Math.min(height * 0.4, rx * 0.62);
  const tilt = -0.2;
  const ex = rx * Math.cos(angle);
  const ey = ry * Math.sin(angle);
  const x = width / 2 + ex * Math.cos(tilt) - ey * Math.sin(tilt);
  const y = height / 2 + ex * Math.sin(tilt) + ey * Math.cos(tilt);
  const dx = -rx * Math.sin(angle);
  const dy = ry * Math.cos(angle);
  const heading = Math.atan2(
    dx * Math.sin(tilt) + dy * Math.cos(tilt),
    dx * Math.cos(tilt) - dy * Math.sin(tilt),
  );
  return { x, y, heading, rx, ry, tilt };
}
