"use client";

import { Moon, Sun } from "lucide-react";
import { useRef } from "react";
import { Button } from "@/components/ui/button";
import { plane } from "@/lib/plane";
import { rippleTheme } from "@/lib/theme-ripple";
import { useController } from "@/lib/use-app";

/** Switches between dark and light. The change ripples out from the paper plane in the background. */
export function ThemeToggle({ dark, onRipple }) {
  const app = useController();
  const button = useRef(null);
  const busy = useRef(false);

  async function toggle() {
    if (busy.current) return;
    busy.current = true;
    const box = button.current?.getBoundingClientRect();
    const origin = plane.known
      ? { x: plane.x, y: plane.y }
      : {
          x: (box?.left ?? 0) + (box?.width ?? 0) / 2,
          y: (box?.top ?? 0) + (box?.height ?? 0) / 2,
        };
    const theme = dark ? "light" : "dark";
    onRipple?.(origin);
    try {
      const rippled = await rippleTheme(
        () => app.updateSettings({ theme }),
        origin,
      );
      onRipple?.(rippled ? null : "fade");
    } finally {
      busy.current = false;
    }
  }

  return (
    <Button
      ref={button}
      variant="ghost"
      size="icon"
      onClick={() => void toggle()}
      aria-label={dark ? "Switch to light theme" : "Switch to dark theme"}
      title={dark ? "Light theme" : "Dark theme"}
    >
      {dark ? <Sun /> : <Moon />}
    </Button>
  );
}
