import { cn } from "cn";
import { useId } from "react";

/** `assets/icon.svg`'s lines at the large tier. */
const LINES = "M18 68H118M18 92H98M18 116H70";

/** The eyes that are strokes. A cross at the lines' weight fills in at list size, so its stroke is thinner. */
const STROKED_EYES = {
  crossed: {
    d: "M35 25L49 39M49 25L35 39M87 25L101 39M101 25L87 39",
    strokeWidth: 9,
  },
  meh: { d: "M36 38H48M88 38H100", strokeWidth: 13 },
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
      viewBox="11.5 17 113 113"
      width={size}
    >
      <defs>
        <linearGradient
          gradientUnits="userSpaceOnUse"
          id={gradient}
          x1="0"
          x2="0"
          y1="24"
          y2="116"
        >
          <stop stopColor="var(--primary)" />
          <stop offset=".5" stopColor="var(--syntax-keyword-import)" />
          <stop offset="1" stopColor="var(--info)" />
        </linearGradient>
      </defs>
      {expression === "awake" ? (
        <g className={cn(blinking && "mark-blinking")} fill={ink}>
          <circle cx="42" cy="32" r="8" />
          <circle cx="94" cy="32" r="8" />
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
        strokeWidth="13"
      />
    </svg>
  );
}
