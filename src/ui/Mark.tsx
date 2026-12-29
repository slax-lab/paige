const paths = {
  library: "M2.5 4h3v16h-3zM9 3h3v17H9zM15 5l3-.8 4 15-3 .8z",
  learn: "M12 3Q13.5 10.5 21 12 13.5 13.5 12 21 10.5 13.5 3 12 10.5 10.5 12 3Z",
  settings: "M10 2h4l.7 2.6 2.4 1.4 2.6-.7 2 3.4-1.9 2v2.6l1.9 2-2 3.4-2.6-.7-2.4 1.4L14 22h-4l-.7-2.6L6.9 18l-2.6.7-2-3.4 1.9-2v-2.6l-1.9-2 2-3.4 2.6.7 2.4-1.4ZM15.5 12a3.5 3.5 0 1 0-7 0 3.5 3.5 0 1 0 7 0Z",
  next: "M9 6l6 6-6 6",
  more: "M5 12h.2m6.7 0h.2m6.7 0h.2",
  like: "M7 10H3v10h4zm0 0 3-4 1-4c3 0 3.3 3 2.5 6H19a2 2 0 0 1 2 2.4l-1.6 7.5a2.6 2.6 0 0 1-2.6 2.1H7",
  chat: "M7 4h10a4 4 0 0 1 4 4v6a4 4 0 0 1-4 4h-6l-5 3v-3.1A4 4 0 0 1 3 14V8a4 4 0 0 1 4-4Z",
  back: "M15 5l-7 7 7 7",
  reply: "M10 5 3 11l7 6v-4c5 0 8 1 11 6-1-8-4-10-11-10Z",
  trash: "M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7",
  controls: "M3 7h4m4 0h10M3 17h10m4 0h4M11 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M17 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  down: "M7 10l5 5 5-5",
  check: "M5.5 12.5l4.3 4.3 8.7-9.6",
  close: "M6.5 6.5l11 11M17.5 6.5l-11 11",
  wave: "M3 10v4m4.5-8v12M12 3v18m4.5-14v10M21 10v4",
  lock: "M7 10V7a5 5 0 0 1 10 0v3M6 10h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2ZM12 14.5v2",
  microphone: "M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 11v1a7 7 0 0 0 14 0v-1M12 19v3M9 22h6",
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
      strokeWidth={name === "more" ? 3 : 1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}
