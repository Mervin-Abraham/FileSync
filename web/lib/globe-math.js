// The geometry behind the globe: where a place on Earth lands on the screen, and the arc between two places.
// Everything here is plain arithmetic, so it is easy to test and free of any drawing code.

const RAD = Math.PI / 180;

/** A latitude and longitude (degrees) as a point on the unit sphere: x east, y north, z towards longitude 0. */
export function toVector(lat, lon) {
  const phi = lat * RAD;
  const lambda = lon * RAD;
  return [
    Math.cos(phi) * Math.sin(lambda),
    Math.sin(phi),
    Math.cos(phi) * Math.cos(lambda),
  ];
}

/** Turn the world so `centerLon` faces the viewer, then tip it by `tilt` degrees (positive shows more of the north). */
export function turn(vector, centerLon, tilt) {
  const c = Math.cos(-centerLon * RAD);
  const s = Math.sin(-centerLon * RAD);
  const x = vector[0] * c + vector[2] * s;
  const z = -vector[0] * s + vector[2] * c;
  const ct = Math.cos(tilt * RAD);
  const st = Math.sin(tilt * RAD);
  return [x, vector[1] * ct - z * st, vector[1] * st + z * ct];
}

/** Where a turned point lands on a globe of radius `radius` centred at (cx, cy). `z > 0` means it faces us. */
export function screen(turned, radius, cx, cy) {
  return {
    x: cx + radius * turned[0],
    y: cy - radius * turned[1],
    z: turned[2],
  };
}

/** Points along the shortest path between two places, lifted off the surface in the middle so it reads as a flight. */
export function arc(from, to, steps = 40, lift = 0.22) {
  const a = toVector(from.lat, from.lon);
  const b = toVector(to.lat, to.lon);
  const dot = Math.min(
    1,
    Math.max(-1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]),
  );
  const omega = Math.acos(dot);
  if (omega < 1e-4) return [];
  const sine = Math.sin(omega);
  const points = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const wa = Math.sin((1 - t) * omega) / sine;
    const wb = Math.sin(t * omega) / sine;
    // Longer trips fly higher, shorter ones stay low.
    const height = 1 + lift * (omega / Math.PI + 0.25) * Math.sin(Math.PI * t);
    points.push([
      (a[0] * wa + b[0] * wb) * height,
      (a[1] * wa + b[1] * wb) * height,
      (a[2] * wa + b[2] * wb) * height,
    ]);
  }
  return points;
}

/** The longitude and tilt that frame all of these places, so the globe can turn to show them. */
export function framing(places) {
  if (!places.length) return null;
  let x = 0;
  let y = 0;
  let z = 0;
  for (const place of places) {
    const v = toVector(place.lat, place.lon);
    x += v[0];
    y += v[1];
    z += v[2];
  }
  const length = Math.hypot(x, y, z);
  if (length < 1e-6) return { lon: places[0].lon, tilt: 20 };
  const lon = Math.atan2(x, z) / RAD;
  const lat = Math.asin(y / length) / RAD;
  return { lon, tilt: Math.min(40, Math.max(-20, lat * 0.6 + 12)) };
}

/** Move `from` towards `to` along the shorter way round a circle of 360 degrees; `k` is the share of the way (0 to 1). */
export function approachAngle(from, to, k) {
  const delta = ((((to - from) % 360) + 540) % 360) - 180;
  return from + delta * k;
}

/** A pin or packet is visible when it faces us. */
export const faces = (turned) => turned[2] > 0.02;
