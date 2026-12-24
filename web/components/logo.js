"use client";

import { useId } from "react";

// A paper plane flying a lap round a small world. The orbit passes behind the globe on top and in front of it
// underneath, so it reads as going all the way round.
const PLANE = "M11 0L-11 -9L-6 0ZM11 0L-6 0L-11 9L-2 5Z";

/** The mark on its own (for the header) or on a rounded tile (for the page icon). */
export function LogoMark({ size = 32, tile = false, className = "" }) {
  const id = useId().replace(/:/g, "");
  const stroke = tile ? "#ffffff" : `url(#${id}-g)`;
  return (
    <svg
      viewBox="0 0 64 64"
      width={size}
      height={size}
      className={className}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={`${id}-g`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#ff4fa3" />
          <stop offset="1" stopColor="#8b3cf0" />
        </linearGradient>
      </defs>
      {tile && <rect width="64" height="64" rx="16" fill={`url(#${id}-g)`} />}
      <g transform="translate(32 34) rotate(-28)">
        <path
          d="M-27 0A27 9.5 0 0 1 27 0"
          fill="none"
          stroke={stroke}
          strokeWidth="2.4"
          strokeLinecap="round"
          opacity={tile ? 0.75 : 0.9}
        />
      </g>
      <circle
        cx="30"
        cy="36"
        r="13"
        fill={tile ? "#ffffff" : `url(#${id}-g)`}
      />
      <g
        fill="none"
        stroke={tile ? `url(#${id}-g)` : "#ffffff"}
        strokeWidth="1.5"
        opacity="0.85"
      >
        <ellipse cx="30" cy="36" rx="5.2" ry="13" />
        <path d="M17.4 32.4h25.2M17.4 39.6h25.2" />
      </g>
      <g transform="translate(32 34) rotate(-28)">
        <path
          d="M27 0A27 9.5 0 0 1 -27 0"
          fill="none"
          stroke={stroke}
          strokeWidth="2.4"
          strokeLinecap="round"
        />
      </g>
      <g transform="translate(43.9 19.4) rotate(-11.6)">
        <path
          d={PLANE}
          fill={tile ? "#ffffff" : `url(#${id}-g)`}
          fillRule="nonzero"
        />
        <path d="M11 0L-6 0L-11 9L-2 5Z" fill="#000" opacity="0.18" />
      </g>
    </svg>
  );
}

export function Wordmark() {
  return (
    <span className="flex items-center gap-2.5">
      <LogoMark size={30} />
      <span className="font-serif text-xl font-semibold tracking-tight">
        FileSync
        <span className="text-muted-foreground font-normal"> Web</span>
      </span>
    </span>
  );
}
