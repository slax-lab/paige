const paths = {
  library: "M4 4v16M10 4v16M15 4l5 16",
  learn: "M12 3Q13.5 10.5 21 12 13.5 13.5 12 21 10.5 13.5 3 12 10.5 10.5 12 3Z",
  settings: "M3 7h8.5M18.5 7H21M3 17h2.5M12.5 17H21M15 4v6M9 14v6",
  down: "M7 10l5 5 5-5",
  check: "M5.5 12.5l4.3 4.3 8.7-9.6",
  close: "M6.5 6.5l11 11M17.5 6.5l-11 11",
  send: "M12 19V5.5M6 11.5l6-6 6 6",
  stop: "M9 7h6a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2",
};

/** A small sign in a control. The control has the label. */
export function Mark({ name, size = 14 }: { name: keyof typeof paths; size?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}
