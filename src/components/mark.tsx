import { cn } from "cn";
import { useId } from "react";

/** `assets/icon.svg`'s lines at the large tier. */
const LINES = "M18 77.75H118M18 110.25H78";

/** The eyes that are strokes. A cross at the lines' weight fills in at list size, so its stroke is thinner. */
const STROKED_EYES = {
  crossed: {
    d: "M33.5 25.5L50.5 42.5M50.5 25.5L33.5 42.5M85.5 25.5L102.5 42.5M102.5 25.5L85.5 42.5",
    strokeWidth: 11,
  },
  meh: { d: "M36 40H48M88 40H100", strokeWidth: 19.5 },
};

/** The icon's face in its sunset ink. No tile: inside the app the window is the tile. */
export function Mark({
  blinking = false,
  expression = "awake",
  size,
}: {
  /** The welcome mark blinks. A mark beside a list holds still. */
  blinking?: boolean;
  /** `meh` is for a list with nothing to show, `crossed` for a failure. */
  expression?: "awake" | "crossed" | "meh";
  size: number;
}) {
  const gradient = useId();
  const ink = `url("#${gradient}")`;

  return (
    <svg
      aria-hidden="true"
      height={size}
      viewBox="8.25 12.375 119.5 119.5"
      width={size}
    >
      <defs>
        <linearGradient
          gradientUnits="userSpaceOnUse"
          id={gradient}
          x1="0"
          x2="0"
          y1="24"
          y2="120"
        >
          <stop stopColor="var(--primary)" />
          <stop offset=".5" stopColor="var(--syntax-keyword-import)" />
          <stop offset="1" stopColor="var(--info)" />
        </linearGradient>
      </defs>
      {expression === "awake" ? (
        <g className={cn(blinking && "mark-blinking")} fill={ink}>
          <circle cx="42" cy="34" r="9.75" />
          <circle cx="94" cy="34" r="9.75" />
        </g>
      ) : (
        <path
          {...STROKED_EYES[expression]}
          fill="none"
          stroke={ink}
          strokeLinecap="round"
        />
      )}
      <path
        d={LINES}
        fill="none"
        stroke={ink}
        strokeLinecap="round"
        strokeWidth="19.5"
      />
    </svg>
  );
}
