import { defaults } from "./settings";

/** The number of Chinese characters in a full line. Longer lines are hard to read. */
const LINE_LENGTH = 38;

/** Two pages need at least this many characters in a line with the usual margin. */
const SHORT_LINE = 30;

export interface LayoutInput {
  /** The size of the window of the book. */
  width: number;
  height: number;
  /** The text size. */
  size: number;
  margin: number;
  paged: boolean;
  /** The user never wants two pages next to each other. */
  onePage: boolean;
}

export interface PageLayout {
  /** The width of all pages that are visible together. */
  width: number;
  /** The number of pages next to each other. */
  columns: 1 | 2;
  /** The space on each side of the text of a page. */
  side: number;
}

export function pageLayout({ width, height, size, margin, paged, onePage }: LayoutInput): PageLayout {
  // The margin does not count here, so a larger margin never changes two pages into one.
  const fits = width > height && width >= 2 * (SHORT_LINE * size + 2 * defaults.margin);
  if (paged && !onePage && fits) {
    const page = Math.floor(Math.min(width / 2, LINE_LENGTH * size + 2 * defaults.margin));
    return { width: 2 * page, columns: 2, side: margin };
  }
  // In a wide window, the line is full with the usual margin. Other margins make it longer or shorter.
  const full = (width - LINE_LENGTH * size) / 2 + margin - defaults.margin;
  return { width, columns: 1, side: Math.floor(Math.max(Math.min(margin, width / 5), full)) };
}
