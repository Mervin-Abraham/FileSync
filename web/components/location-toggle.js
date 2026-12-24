"use client";

import { MapPin, MapPinOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAppState, useController } from "@/lib/use-app";

/** Header switch: show the main city of this browser's time zone to the people it connects with, or keep it hidden. */
export function LocationToggle() {
  const app = useController();
  const { settings } = useAppState();
  const on = settings.shareLocation;
  const Icon = on ? MapPin : MapPinOff;
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-pressed={on}
      aria-label={on ? "Location shown. Hide it" : "Location hidden. Show it"}
      title={
        on
          ? "People you connect with see the main city of your time zone. Click to hide it from the next connection."
          : "Your location is hidden. Click to show the main city of your time zone on the next connection."
      }
      onClick={() => app.updateSettings({ shareLocation: !on })}
    >
      <Icon />
    </Button>
  );
}
