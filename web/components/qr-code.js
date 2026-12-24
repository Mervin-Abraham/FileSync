"use client";

import qrcode from "qrcode-generator";
import { useMemo } from "react";

/** A QR code drawn as one SVG path. Returns null when the text is too long for one. */
export function QrCode({ text, label }) {
  const modules = useMemo(() => {
    try {
      const qr = qrcode(0, "L");
      qr.addData(text);
      qr.make();
      const size = qr.getModuleCount();
      let d = "";
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++)
          if (qr.isDark(r, c)) d += `M${c + 4} ${r + 4}h1v1h-1z`;
      }
      return { size: size + 8, d };
    } catch {
      return null;
    }
  }, [text]);
  if (!modules) return null;
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${modules.size} ${modules.size}`}
      className="h-56 w-56 rounded-md bg-white"
      shapeRendering="crispEdges"
    >
      <path d={modules.d} fill="#1d2b33" />
    </svg>
  );
}
