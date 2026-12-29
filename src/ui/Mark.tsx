const paths = {
  library: "M2.5 4h3v16h-3zM9 3h3v17H9zM15 5l3-.8 4 15-3 .8z",
  learn: "M12 3Q13.5 10.5 21 12 13.5 13.5 12 21 10.5 13.5 3 12 10.5 10.5 12 3Z",
  settings: "M10 2h4l.7 2.6 2.4 1.4 2.6-.7 2 3.4-1.9 2v2.6l1.9 2-2 3.4-2.6-.7-2.4 1.4L14 22h-4l-.7-2.6L6.9 18l-2.6.7-2-3.4 1.9-2v-2.6l-1.9-2 2-3.4 2.6.7 2.4-1.4ZM15.5 12a3.5 3.5 0 1 0-7 0 3.5 3.5 0 1 0 7 0Z",
  next: "M9 6l6 6-6 6",
  back: "M15 6l-6 6 6 6",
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
