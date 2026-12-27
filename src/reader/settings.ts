import { useSyncExternalStore } from "react";
import { type HanFont, hanFonts, type LatinFont, latinFonts } from "./fonts";

/** How the text looks. These settings stay on this device, because each screen is different. */
export interface Typesetting {
  font: "book" | "serif" | "sans" | "kai" | HanFont;
  /** The font for Latin letters. `auto` takes the letters that belong to `font`. */
  latin: "auto" | LatinFont;
  /** The fonts in the app have all these weights. Other fonts use the nearest one that they have. */
  weight: number;
  size: number;
  lineHeight: number;
  /** The space at the sides, in pixels. */
  margin: number;
  /** `auto`: Chinese text has straight edges on both sides. Other text would get wide gaps between its words. */
  align: "auto" | "justify" | "start";
  mode: "paged" | "scroll";
  /** `auto`: two pages next to each other in a wide window. */
  pages: "auto" | "one";
  /** Warm paper instead of the light theme. */
  sepia: boolean;
  /**
   * The books that show the translation below each paragraph. Without it, a sign after the paragraph opens one
   * translation. See `showsTranslation`.
   */
  translations: Record<string, boolean>;
  /** The choice for all books in an older version. It counts for a book without its own choice. */
  translation: boolean;
}

/** Bold words stay heavier than the text around them. */
export const boldOf = (weight: number) => (weight < 600 ? 700 : 900);

/** Each step is a node on the line of the slider. */
export const limits = {
  weight: { min: 300, max: 700, step: 100 },
  size: { min: 14, max: 40, step: 1 },
  lineHeight: { min: 1.3, max: 2.4, step: 0.1 },
  margin: { min: 12, max: 84, step: 6 },
};

export const defaults: Typesetting = {
  font: "book",
  latin: "auto",
  weight: 500,
  size: 19,
  lineHeight: 1.8,
  margin: 24,
  align: "auto",
  mode: "paged",
  pages: "auto",
  sepia: false,
  translations: {},
  translation: false,
};

export function readSettings(text: string | null): Typesetting {
  let saved: Partial<Record<keyof Typesetting | "justify", unknown>> = {};
  try {
    saved = Object(JSON.parse(text ?? "{}"));
  } catch {
    // A damaged value means the default settings.
  }
  const number = (key: keyof typeof limits) => {
    const value = saved[key];
    const { min, max } = limits[key];
    return typeof value === "number" && value >= min && value <= max ? value : defaults[key];
  };
  const one = <T extends string>(value: unknown, options: readonly T[], other: T) =>
    options.includes(value as T) ? (value as T) : other;
  return {
    // An older version had Noto Serif SC as a font of its own. Now the serif font is Noto Serif SC.
    font: one(saved.font === "notoSerif" ? "serif" : saved.font, ["book", "serif", "sans", "kai", ...(Object.keys(hanFonts) as HanFont[])], defaults.font),
    latin: one(saved.latin, ["auto", ...(Object.keys(latinFonts) as LatinFont[])], defaults.latin),
    weight: number("weight"),
    mode: one(saved.mode, ["paged", "scroll"], defaults.mode),
    size: number("size"),
    lineHeight: number("lineHeight"),
    margin: number("margin"),
    // An older version saved `justify` with each change of another setting. So only `false` was a choice of the user.
    align: one(saved.align, ["auto", "justify", "start"], saved.justify === false ? "start" : defaults.align),
    pages: one(saved.pages, ["auto", "one"], defaults.pages),
    sepia: saved.sepia === true,
    translations: Object.fromEntries(
      Object.entries(Object(saved.translations)).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"),
    ),
    translation: saved.translation === true,
  };
}

export const showsTranslation = (settings: Typesetting, bookId: string) => settings.translations[bookId] ?? settings.translation;

let current = readSettings(localStorage.getItem("reader"));
const listeners = new Set<() => void>();

export function changeSettings(change: Partial<Typesetting>) {
  current = { ...current, ...change };
  localStorage.setItem("reader", JSON.stringify(current));
  for (const listener of listeners) listener();
}

export function showTranslation(bookId: string, shown: boolean) {
  changeSettings({ translations: { ...current.translations, [bookId]: shown } });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSettings(): Typesetting {
  return useSyncExternalStore(subscribe, () => current);
}
