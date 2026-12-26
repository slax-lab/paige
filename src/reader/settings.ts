import { useSyncExternalStore } from "react";
import { type HanFont, hanFonts, type LatinFont, latinFonts } from "./fonts";

/** How the text looks. These settings stay on this device, because each screen is different. */
export interface Typesetting {
  font: "book" | "serif" | "sans" | "kai" | HanFont;
  /** The font for Latin letters. `auto` takes the letters that belong to `font`. */
  latin: "auto" | LatinFont;
  size: number;
  lineHeight: number;
  /** The space at the sides, in pixels. */
  margin: number;
  justify: boolean;
  mode: "paged" | "scroll";
  /** Warm paper instead of the light theme. */
  sepia: boolean;
}

export const limits = {
  size: { min: 14, max: 40, step: 1 },
  lineHeight: { min: 1.3, max: 2.4, step: 0.1 },
  margin: { min: 12, max: 84, step: 12 },
};

const defaults: Typesetting = {
  font: "book",
  latin: "auto",
  size: 19,
  lineHeight: 1.8,
  margin: 24,
  justify: true,
  mode: "paged",
  sepia: false,
};

export function readSettings(text: string | null): Typesetting {
  let saved: Partial<Record<keyof Typesetting, unknown>> = {};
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
    font: one(saved.font, ["book", "serif", "sans", "kai", ...(Object.keys(hanFonts) as HanFont[])], defaults.font),
    latin: one(saved.latin, ["auto", ...(Object.keys(latinFonts) as LatinFont[])], defaults.latin),
    mode: one(saved.mode, ["paged", "scroll"], defaults.mode),
    size: number("size"),
    lineHeight: number("lineHeight"),
    margin: number("margin"),
    justify: typeof saved.justify === "boolean" ? saved.justify : defaults.justify,
    sepia: saved.sepia === true,
  };
}

let current = readSettings(localStorage.getItem("reader"));
const listeners = new Set<() => void>();

export function changeSettings(change: Partial<Typesetting>) {
  current = { ...current, ...change };
  localStorage.setItem("reader", JSON.stringify(current));
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSettings(): Typesetting {
  return useSyncExternalStore(subscribe, () => current);
}
