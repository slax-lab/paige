import "@fontsource-variable/noto-sans-sc/index.css";
import ubuntuExtBold from "@fontsource/ubuntu/files/ubuntu-latin-ext-700-normal.woff2?url";
import ubuntuExtBoldItalic from "@fontsource/ubuntu/files/ubuntu-latin-ext-700-italic.woff2?url";
import ubuntuExtItalic from "@fontsource/ubuntu/files/ubuntu-latin-ext-400-italic.woff2?url";
import ubuntuExtRegular from "@fontsource/ubuntu/files/ubuntu-latin-ext-400-normal.woff2?url";
import ubuntuBold from "@fontsource/ubuntu/files/ubuntu-latin-700-normal.woff2?url";
import ubuntuBoldItalic from "@fontsource/ubuntu/files/ubuntu-latin-700-italic.woff2?url";
import ubuntuItalic from "@fontsource/ubuntu/files/ubuntu-latin-400-italic.woff2?url";
import ubuntuRegular from "@fontsource/ubuntu/files/ubuntu-latin-400-normal.woff2?url";
import { useSyncExternalStore } from "react";
import type { Typesetting } from "./settings";

/**
 * The fonts for the text of a book. The app contains Noto Sans SC and Ubuntu. It uses the other fonts from the device,
 * because the licences of some fonts do not allow the app to contain them.
 */

/** The font lists of the system: for Chinese text, and for the Latin letters in Latin text. */
const lists = {
  serif: ["var(--serif)", 'Charter, "Iowan Old Style", Georgia, "Noto Serif"'],
  sans: ['"PingFang SC", "Microsoft YaHei UI", "Noto Sans CJK SC", "Noto Sans SC", var(--sans)', "system-ui, -apple-system"],
  kai: ['"Kaiti SC", STKaiti, KaiTi, "LXGW WenKai", var(--serif)', 'Charter, "Iowan Old Style", Georgia, "Noto Serif"'],
} as const;

/** Browsers find a font by its PostScript name or its full name. The first name on the device wins. */
interface Files {
  regular: string[];
  bold: string[];
  italic?: string[];
}

const tsanger = (name: string, weights: number[]) => weights.map((weight) => `${name}-W0${weight}`);

export const hanFonts = {
  /** In the app. */
  notoSans: { name: "Noto Sans SC", like: "sans", regular: [], bold: [] },
  xuansan: {
    name: "仓耳玄三",
    like: "sans",
    regular: tsanger("TsangerXuanSanM", [4, 3, 5]),
    bold: tsanger("TsangerXuanSanM", [5]),
  },
  yunhei: {
    name: "仓耳云黑",
    like: "sans",
    regular: tsanger("TsangerYunHei", [4, 3, 5]),
    bold: tsanger("TsangerYunHei", [7, 6]),
  },
  notoSerif: {
    name: "Noto Serif SC",
    like: "serif",
    regular: ["NotoSerifSC-Regular", "Noto Serif SC Regular", "Noto Serif SC", "NotoSerifCJKsc-Regular", "SourceHanSerifSC-Regular"],
    bold: ["NotoSerifSC-Bold", "Noto Serif SC Bold", "NotoSerifCJKsc-Bold", "SourceHanSerifSC-Bold"],
  },
  wenkai: {
    name: "霞鹜文楷",
    like: "kai",
    regular: ["LXGWWenKai-Regular", "LXGW WenKai Regular", "LXGW WenKai", "LXGWWenKai-Medium"],
    bold: ["LXGWWenKai-Bold", "LXGWWenKai-Medium"],
  },
} satisfies Record<string, Files & { name: string; like: keyof typeof lists }>;

const styles = (name: string, regular: string[] = []): Files => ({
  regular: [`${name.replaceAll(" ", "")}-Regular`, `${name} Regular`, name, ...regular],
  bold: [`${name.replaceAll(" ", "")}-Bold`, `${name} Bold`],
  italic: [`${name.replaceAll(" ", "")}-Italic`, `${name} Italic`],
});

export const latinFonts = {
  /** In the app. */
  ubuntu: { name: "Ubuntu", regular: [], bold: [] },
  brela: { name: "Brela", ...styles("Brela") },
  inter: { name: "Inter", ...styles("Inter") },
  sourceSerif: { name: "Source Serif 4", ...styles("Source Serif 4", ["SourceSerif4Roman-Regular"]) },
  literata: { name: "Literata", ...styles("Literata") },
} satisfies Record<string, Files & { name: string }>;

export type HanFont = keyof typeof hanFonts;
export type LatinFont = keyof typeof latinFonts;

const isHanFont = (font: string): font is HanFont => font in hanFonts;

/** The system fonts that fit to the selected Chinese font. */
export const likeOf = (font: Typesetting["font"]) =>
  isHanFont(font) ? hanFonts[font].like : font === "book" ? "serif" : font;

/**
 * Letters, digits and accents, in the two parts of the Ubuntu files.
 * The marks “ ” ‘ ’ — … also belong to Chinese text, so the Chinese font draws them there.
 */
const letters = ["U+20-7E, U+A1-A6, U+A8-AF, U+B2-B6, U+B8-D6, U+D8-F6, U+F8-FF", "U+100-24F, U+1E00-1EFF"] as const;
const marks = "U+A0, U+A7, U+B0-B1, U+B7, U+D7, U+F7, U+2BC, U+2C6, U+2DA, U+2DC, U+2013-203A, U+2044, U+20AC, U+2122, U+2212, U+2215";

/**
 * The CSS font lists. A name without a font has no effect.
 * `han`: Chinese text. `latin`: Latin text; its Chinese characters still have the Chinese font.
 * `letters`: only the Latin letters, for text with a font of the book.
 */
export function families({ font, latin }: Typesetting): { han: string; latin: string; letters?: string } {
  const like = likeOf(font);
  const [han, system] = lists[like];
  const named = font === "notoSans" ? '"Noto Sans SC Variable"' : isHanFont(font) && `paige-${font}`;
  const list = (...names: (string | false)[]) => names.filter(Boolean).join(", ");
  const letters = latin === "auto" ? undefined : `paige-${latin}-letters`;
  return {
    han: list(letters ?? false, named, han),
    // The sans font of a Chinese system can also have Chinese characters.
    latin: list(latin !== "auto" && `paige-${latin}`, (latin === "auto" || like !== "sans") && system, named, han),
    letters,
  };
}

/** Lets the English font of the reader draw the letters where the book asks for its own font. Code keeps its font. */
export function addLetters(style: CSSStyleDeclaration) {
  const family = style.fontFamily;
  if (!family || /^(inherit|initial|unset|revert|revert-layer)$|monospace/i.test(family)) return;
  style.setProperty("font-family", `var(--book-letters, paige-none), ${family}`, style.getPropertyPriority("font-family"));
}

let installed: ReadonlySet<string> = new Set(["notoSans", "ubuntu"]);
const started = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();

/** The browser loads each file when the text needs it. */
async function addUbuntu() {
  const files = [
    [ubuntuRegular, ubuntuExtRegular, "400", "normal"],
    [ubuntuBold, ubuntuExtBold, "700", "normal"],
    [ubuntuItalic, ubuntuExtItalic, "400", "italic"],
    [ubuntuBoldItalic, ubuntuExtBoldItalic, "700", "italic"],
  ] as const;
  for (const [basic, extended, weight, style] of files) {
    const add = (family: string, file: string, unicodeRange: string) =>
      document.fonts.add(new FontFace(family, `url("${file}")`, { weight, style, unicodeRange }));
    add("paige-ubuntu", basic, `${letters[0]}, ${marks}`);
    add("paige-ubuntu", extended, letters[1]);
    add("paige-ubuntu-letters", basic, letters[0]);
    add("paige-ubuntu-letters", extended, letters[1]);
  }
}

async function find(id: HanFont | LatinFont) {
  const files: Files = isHanFont(id) ? hanFonts[id] : latinFonts[id];
  const load = async (names: string[] | undefined, look: FontFaceDescriptors) => {
    if (!names) return [];
    const source = names.map((name) => `local("${name}")`).join(", ");
    const faces = [new FontFace(`paige-${id}`, source, look)];
    if (!isHanFont(id)) faces.push(new FontFace(`paige-${id}-letters`, source, { ...look, unicodeRange: letters.join(", ") }));
    return Promise.all(faces.map((face) => face.load())).catch(() => []);
  };
  const [regular = [], ...others] = await Promise.all([
    load(files.regular, { weight: "400" }),
    load(files.bold, { weight: "700" }),
    load(files.italic, { style: "italic" }),
  ]);
  // The browser makes a missing bold or italic font from the regular one.
  if (!regular.length) {
    // The user can install it later.
    started.delete(id);
    return;
  }
  for (const face of [...regular, ...others.flat()]) document.fonts.add(face);
  installed = new Set([...installed, id]);
  for (const listener of listeners) listener();
}

/** Looks for the fonts on the device. */
export function findFonts(ids: readonly string[]) {
  for (const id of ids) {
    // The style sheet already has Noto Sans SC.
    if (!(isHanFont(id) || id in latinFonts) || id === "notoSans" || started.has(id)) continue;
    started.set(id, id === "ubuntu" ? addUbuntu() : find(id as HanFont | LatinFont));
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The named fonts that the user can select: in the app, or found on the device. */
export function useInstalledFonts(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => installed);
}
