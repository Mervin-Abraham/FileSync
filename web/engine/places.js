// A rough position for this browser, taken from its time zone: no network, no permission prompt.
// It is the main city of the zone, so it can be far from where the person really is. That is the point:
// it is enough to draw two pins on a globe, and not enough to find anyone.

import { ZONES } from "./zones";

// The time zone database still carries some older spellings; show the names people use now.
const DISPLAY = {
  Calcutta: "Kolkata",
  Kiev: "Kyiv",
  Saigon: "Ho Chi Minh City",
  Rangoon: "Yangon",
  Katmandu: "Kathmandu",
  Istanbul: "Istanbul",
};

function placeFor(tz) {
  const spot = ZONES[tz];
  if (!spot) return null;
  const raw = tz.split("/").pop().replaceAll("_", " ");
  return { lat: spot[0], lon: spot[1], city: DISPLAY[raw] ?? raw, tz };
}

/** Where this browser says it is, or null when its time zone is unknown. */
export function localPlace() {
  try {
    return placeFor(Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch {
    return null;
  }
}
