const paths = {
  back: "M15 5l-7 7 7 7",
  close: "M6 6l12 12M18 6L6 18",
  contents: "M4 6h16M4 12h16M4 18h10",
  notes: "M5 4h14v16l-4-3H5zM9 9h6M9 13h4",
  chapter: "M12 6c-2-1.5-5-2-8-2v14c3 0 6 .5 8 2 2-1.5 5-2 8-2V4c-3 0-6 .5-8 2zM12 6v14",
  ask: "M5 5h14v11h-7l-4 4v-4H5zM10 9.2a2 2 0 1 1 2.6 1.9c-.4.2-.6.5-.6.9M12 13.9v.1",
  search: "M11 5a6 6 0 1 0 0 12 6 6 0 0 0 0-12zM15.5 15.5L20 20",
  layout: "M3 18l5-12 5 12M4.7 14h6.6M14.5 18l3-7 3 7M15.6 15.7h3.8",
  bookmark: "M7 4h10v16l-5-4-5 4z",
  returning: "M9 7L4 12l5 5M4 12h11a5 5 0 0 1 0 10h-2",
  translation: "M4 6h9M8.5 4v2M11 6c-.8 3.5-3.2 6.2-6.5 7.8M6 8.5c1 2.2 3 4 5.5 5M12.5 20l4-10 4 10M14 16.5h5",
  plugins: "M5 8h4a2.2 2.2 0 1 1 4 0h5v5a2.2 2.2 0 1 0 0 4v3H5z",
  plugin: "M5 5h14v14H5zM9 12h6M12 9v6",
  people: "M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2.5 20c0-4 2.7-6 6.5-6s6.5 2 6.5 6M16 4.5a3.3 3.3 0 0 1 0 6.2M18 14.5c2.3.8 3.5 2.7 3.5 5.5",
  place: "M12 21c-4-4.5-6-7.6-6-11a6 6 0 0 1 12 0c0 3.4-2 6.5-6 11zM12 12.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4z",
  idea: "M9 17c0-2-3-3.5-3-7.5a6 6 0 0 1 12 0c0 4-3 5.5-3 7.5zM10 20.5h4",
  time: "M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16zM12 8v4.5l3 2",
  tools: "M5 11.3a.7.7 0 1 0 0 1.4.7.7 0 0 0 0-1.4zM12 11.3a.7.7 0 1 0 0 1.4.7.7 0 0 0 0-1.4zM19 11.3a.7.7 0 1 0 0 1.4.7.7 0 0 0 0-1.4z",
  copy: "M8 8V4h12v12h-4M4 8h12v12H4z",
  highlight: "M7 15l5-11 5 11M8.8 11h6.4M4 20c1.3-1.6 2.7-1.6 4 0s2.7 1.6 4 0 2.7-1.6 4 0 2.7 1.6 4 0",
  remove: "M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13M10.5 11v5M13.5 11v5",
  write: "M5 19l1-4L16 5l3 3L9 18zM14 7l3 3M13 20h7",
  nextPage: "M4 12h11M11 8l4 4-4 4M20 5v14",
  minus: "M6 12h12",
  plus: "M6 12h12M12 6v12",
};

export type IconName = keyof typeof paths;

export function Icon({ name, filled }: { name: IconName; filled?: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="22"
      height="22"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}
