// The picture on the home page: two browser windows, a folder leaving one and filling the other,
// and the tag with the words in between. Drawn with the theme colours.

export function HandoverArt({ className = "" }) {
  const words = ["open", "this", "link"];
  return (
    <svg
      viewBox="0 0 520 330"
      role="img"
      aria-label="A folder in one browser window moving to another, with a link between them"
      className={className}
    >
      {/* sender window */}
      <g>
        <rect
          x="8"
          y="40"
          width="184"
          height="236"
          rx="14"
          fill="var(--card)"
          stroke="var(--border)"
        />
        <path
          d="M8 54a14 14 0 0 1 14-14h156a14 14 0 0 1 14 14v18H8z"
          fill="var(--secondary)"
        />
        <circle cx="26" cy="56" r="4" fill="var(--input)" />
        <circle cx="40" cy="56" r="4" fill="var(--input)" />
        <circle cx="54" cy="56" r="4" fill="var(--input)" />
        <path
          d="M34 108h40l8 10h72a8 8 0 0 1 8 8v70a8 8 0 0 1-8 8H42a8 8 0 0 1-8-8v-80a8 8 0 0 1 8-8z"
          fill="var(--primary)"
          opacity="0.92"
        />
        <rect
          x="34"
          y="214"
          width="124"
          height="8"
          rx="4"
          fill="var(--pending)"
        />
        <rect
          x="34"
          y="214"
          width="92"
          height="8"
          rx="4"
          fill="var(--primary)"
        />
        <rect
          x="34"
          y="234"
          width="80"
          height="6"
          rx="3"
          fill="var(--pending)"
        />
      </g>
      {/* receiver window */}
      <g>
        <rect
          x="328"
          y="40"
          width="184"
          height="236"
          rx="14"
          fill="var(--card)"
          stroke="var(--border)"
        />
        <path
          d="M328 54a14 14 0 0 1 14-14h156a14 14 0 0 1 14 14v18H328z"
          fill="var(--secondary)"
        />
        <circle cx="346" cy="56" r="4" fill="var(--input)" />
        <circle cx="360" cy="56" r="4" fill="var(--input)" />
        <circle cx="374" cy="56" r="4" fill="var(--input)" />
        {Array.from({ length: 24 }, (_, i) => (
          <rect
            key={i}
            x={348 + (i % 8) * 18}
            y={96 + Math.floor(i / 8) * 44}
            width="12"
            height="34"
            rx="3"
            fill={
              i < 15
                ? "var(--primary)"
                : i < 17
                  ? "var(--inflight)"
                  : "var(--pending)"
            }
          />
        ))}
        <rect
          x="348"
          y="236"
          width="144"
          height="6"
          rx="3"
          fill="var(--pending)"
        />
        <rect
          x="348"
          y="236"
          width="88"
          height="6"
          rx="3"
          fill="var(--verified)"
        />
      </g>
      {/* the path between them */}
      <path
        d="M192 158C230 158 230 158 328 158"
        fill="none"
        stroke="var(--primary)"
        strokeWidth="2"
        strokeDasharray="3 7"
        strokeLinecap="round"
      />
      <path
        d="M318 150l10 8-10 8"
        fill="none"
        stroke="var(--primary)"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* the tag */}
      <g transform="translate(118 268)">
        <path
          d="M18 0h266a10 10 0 0 1 10 10v34a10 10 0 0 1-10 10H18L0 27z"
          fill="var(--tag)"
        />
        <circle cx="19" cy="27" r="5" fill="var(--background)" />
        {words.map((w, i) => (
          <text
            key={w}
            x={44 + i * 80}
            y="33"
            fontFamily="var(--font-serif)"
            fontSize="17"
            fontWeight="500"
            fill="var(--tag-foreground)"
          >
            {w}
          </text>
        ))}
      </g>
    </svg>
  );
}
