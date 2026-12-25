import { useId } from "react";

/** A shell grows a thicker ridge after a longer pause, like the shell of a real snail. */
const PAUSE = 7 * 24 * 60 * 60 * 1000;

/** Each full turn is this much larger than the turn inside it. */
const GROWTH = 1.6;
/** Each snail starts with a small shell of one turn. */
const FIRST_TURN = 1.1;
/** A long book shares these turns between its chapters, so the lines never become too dense. */
const MOST_TURNS = 4.2;
/** The opening of the shell looks to the front, a little down. In turns, clockwise from the right. */
const OPENING = 0.09;
/** A shell without rings is small, with one short curl. The full spiral comes with the first ring. */
const NEW_SHELL = 16;
const NEW_CURL = 1.5;
const SMALLEST = 21;
const LARGEST = 42;
/** The shell sinks a little into the back of the snail. */
const BOTTOM = 79;
/** The spiral line starts here. A smaller start becomes a blot. */
const INNER_RADIUS = 2.4;

type Point = [x: number, y: number];

function path(points: Point[]): string {
  return points.map(([x, y]) => `${x.toFixed(2)} ${y.toFixed(2)}`).join("L");
}

/** Returns the shapes of a shell with `done` of `total` rings. */
export function shellShapes(done: number, total: number) {
  const step = Math.min(1, MOST_TURNS / Math.max(total, 1));
  const end = FIRST_TURN + done * step;
  const size = done ? SMALLEST + ((LARGEST - SMALLEST) * done) / Math.max(total, done) : NEW_SHELL;
  const center = { x: 64, y: BOTTOM - size * GROWTH ** (0.25 - OPENING - 1) };
  const at = (turn: number, scale = 1): Point => {
    const radius = size * GROWTH ** (turn - end) * scale;
    const angle = (OPENING + turn - end) * 2 * Math.PI;
    return [center.x + radius * Math.cos(angle), center.y + radius * Math.sin(angle)];
  };
  const spiral = (from: number, to: number): Point[] => {
    const count = Math.max(2, Math.ceil((to - from) * 60));
    return Array.from({ length: count + 1 }, (_, index) => at(from + ((to - from) * index) / count));
  };
  /** A line across the tube, bent in the direction of the growth. */
  const across = (turn: number) => {
    const [outer, inner] = [at(turn), at(turn - 1)];
    const middle = at(turn + 0.045, (1 + 1 / GROWTH) / 2);
    return `M${path([outer])}Q${path([middle])} ${path([inner])}`;
  };
  const start = done ? end + Math.log(INNER_RADIUS / size) / Math.log(GROWTH) : end - NEW_CURL;
  return {
    outline: `M${path(spiral(end - 1, end))}${across(end).replace("M", "L")}`,
    spiral: `M${path(spiral(start, end))}`,
    opening: across(end),
    /** The end of each ring is a ridge. The last one is the opening. */
    ridges: Array.from({ length: done }, (_, index) => across(FIRST_TURN + index * step)),
  };
}

/**
 * A snail with one ring for each finished chapter.
 * `rings` are the times when the rings were complete. `total` is the number of chapters.
 */
export function Shell(props: { rings: number[]; total: number; label: string; className?: string }) {
  const id = useId();
  const rings = [...props.rings].sort((a, b) => a - b);
  const shapes = shellShapes(rings.length, props.total);
  return (
    <svg
      className={props.className}
      viewBox="0 0 132 100"
      role="img"
      aria-labelledby={id}
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <title id={id}>{props.label}</title>
      <g stroke="var(--ink)" strokeWidth="1.6" fill="var(--panel)">
        <path d="M112 62 L117 47 M118 63 L126 51" />
        <path d="M6 92 C22 90 26 74 44 72 L84 72 C96 72 96 58 108 58 C120 58 124 66 121 74 C117 86 104 92 92 92 Z" />
        <circle cx="117.4" cy="46" r="1.7" fill="var(--ink)" />
        <circle cx="126.6" cy="50" r="1.7" fill="var(--ink)" />
      </g>
      <g stroke={rings.length ? "var(--shell)" : "var(--ink)"}>
        <path d={shapes.outline} fill={rings.length ? "var(--shell-soft)" : "var(--panel)"} stroke="none" />
        {shapes.ridges.map((ridge, index) => {
          const pause = index > 0 && (rings[index] ?? 0) - (rings[index - 1] ?? 0) >= PAUSE;
          return <path key={index} d={ridge} strokeWidth={pause ? 2.4 : 0.8} data-pause={pause || undefined} />;
        })}
        <path d={shapes.spiral} strokeWidth="1.8" />
        <path d={shapes.opening} strokeWidth="1.8" />
      </g>
    </svg>
  );
}
