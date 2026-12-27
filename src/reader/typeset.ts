/**
 * Chinese typesetting that browsers or fonts do not do.
 * `typeset` only wraps characters in elements, so the plain text and all places stay the same.
 * `tune` measures the fonts and sets the space for these elements. It runs again when the font changes.
 */

const closing = "，。、；：！？」』）》】〉〕";
const opening = "「『（《【〈〔";
/** The quotation marks without another sign next to them. */
const marks = { "open-double": "“", "close-double": "”", "open-single": "‘", "close-single": "’" };
/** The signs of a pair never come closer than this, in characters. */
const GAP = 0.05;
/** A damaged book can ask for a new font in each paragraph. */
const MAX_FONTS = 40;

const isHan = (code: number) => (code >= 0x3400 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff);
const isLatin = (code: number) =>
  (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);

/** One Chinese character counts as one English word. */
export function isHanText(text: string): boolean {
  let han = 0;
  let latin = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (isHan(code)) han++;
    else if (isLatin(code)) latin++;
  }
  return han * 5 > latin;
}

const opens = (sign: string, quotes = true) => sign !== "" && (opening.includes(sign) || (quotes && "“‘".includes(sign)));
const closes = (sign: string, quotes = true) => sign !== "" && (closing.includes(sign) || (quotes && "”’".includes(sign)));

/** The name of the space between two signs. The first sign gives the space if it closes, otherwise the second. */
const pairName = (first: string, second: string) =>
  `squeeze-${first.charCodeAt(0).toString(16)}-${second.charCodeAt(0).toString(16)}`;

const pairs = new Map<string, readonly [string, string]>();
for (const first of `${closing}”’${opening}“‘`) {
  for (const second of `${closing}”’${opening}“‘`) {
    if (closes(first) || opens(second)) pairs.set(pairName(first, second), [first, second]);
  }
}
const rules = document.createElement("style");
rules.textContent = [...pairs]
  .map(([name, [first]]) => `.reader-${name}{margin-inline-${closes(first) ? "end" : "start"}:var(--${name})}`)
  .join("");
rules.textContent += ".reader-feed,.reader-indent{display:none}";
document.head.append(rules);

interface Font {
  family: string;
  style: string;
  weight: string;
  /** The names of the spaces that the text with this font needs. */
  names: Set<string>;
}

/** Measures the width of texts in characters. The reader cannot see the element. All texts need only one layout. */
function widths(parent: Element, groups: { font?: Font; texts: string[] }[]): number[][] {
  const probes = groups.map(({ font, texts }) => {
    const probe = document.createElement("div");
    probe.style.cssText = "position:absolute;visibility:hidden;white-space:nowrap;letter-spacing:0;font-size:100px";
    probe.style.fontStyle = font?.style ?? "normal";
    if (font) {
      probe.style.fontFamily = font.family;
      probe.style.fontWeight = font.weight;
    }
    // The rules of a book do not know this element.
    probe.innerHTML = texts.map((text) => `<x-text>${text}</x-text>`).join("<br>");
    return probe;
  });
  parent.append(...probes);
  try {
    return probes.map((probe) =>
      [...probe.querySelectorAll(":scope > x-text")].map((text) => text.getBoundingClientRect().width / 100),
    );
  } finally {
    for (const probe of probes) probe.remove();
  }
}

/** Older browsers put no space between Chinese and Latin characters. */
export function needsSpace(parent: Element): boolean {
  const [both = 0, han = 0, latin = 0] = widths(parent, [{ texts: ["中a", "中", "a"] }])[0] ?? [];
  return both - han - latin < 0.01;
}

/**
 * Returns the free space before and after the ink of each sign, in characters.
 * It reads pixels, because `measureText` of WebKit does not report free space.
 */
function freeSpace(canvas: CanvasRenderingContext2D, font: Font, signs: string[]) {
  // Each sign stands in the middle of a cell, because the ink of italic signs is wider than the sign.
  const [size, cell] = [64, 128];
  const width = cell * signs.length;
  // This also removes the old picture.
  Object.assign(canvas.canvas, { width, height: cell });
  canvas.font = `${font.style} ${font.weight} ${size}px ${font.family}`;
  for (const [index, sign] of signs.entries()) canvas.fillText(sign, index * cell + size / 2, size * 1.4);
  const { data } = canvas.getImageData(0, 0, width, cell);
  const hasInk = (x: number) => {
    for (let y = 0; y < cell; y++) if (data[(y * width + x) * 4 + 3]) return true;
    return false;
  };
  const free = new Map<string, { start: number; end: number }>();
  for (const [index, sign] of signs.entries()) {
    let [left, right] = [index * cell, (index + 1) * cell];
    const start = left + size / 2;
    const end = start + canvas.measureText(sign).width;
    while (left < right && !hasInk(left)) left++;
    while (left < right && !hasInk(right - 1)) right--;
    if (left < right) free.set(sign, { start: (left - start) / size, end: (end - right) / size });
  }
  return free;
}

/** Returns the values of the spaces for each font. */
function measure(root: HTMLElement, fonts: Font[]): Map<string, string>[] {
  const groups = fonts.map((font) => {
    const used = [...font.names].flatMap((name) => pairs.get(name) ?? []);
    const signs = [...new Set([...used, ...Object.values(marks)])];
    const names = [...font.names].filter((name) => pairs.has(name));
    const both = names.map((name) => {
      const [first, second] = pairs.get(name) as readonly [string, string];
      return `中<x-text>${first}</x-text>${second}中`;
    });
    return { font, names, signs, texts: ["中中", ...signs.map((sign) => `中${sign}中`), ...both] };
  });
  const sizes = widths(root, groups);
  // In the chapter, the canvas has the language of the book. WebKit finds some fonts only for a canvas in the document.
  const element = document.createElement("canvas");
  element.style.cssText = "position:absolute;visibility:hidden";
  root.append(element);
  const canvas = element.getContext("2d", { willReadFrequently: true });
  const result = groups.map(({ font, names, signs }, index) => {
    const [han = 0, ...rest] = sizes[index] ?? [];
    const free = canvas ? freeSpace(canvas, font, signs) : new Map<string, { start: number; end: number }>();
    const width = new Map(signs.map((sign, at) => [sign, (rest[at] ?? 0) - han]));
    // Many Chinese fonts contain only the narrow English quotation marks.
    const missing = (sign: string, full: number) => Math.max(0, full - (width.get(sign) ?? full));
    const isNarrow = (sign: string) => "“”‘’".includes(sign) && missing(sign, 0.95) > 0;
    const spaces = Object.entries(marks).map(([name, sign]) => [name, isNarrow(sign) ? missing(sign, 1) : 0] as const);
    const shared = names.map((name, at) => {
      const [first, second] = pairs.get(name) as readonly [string, string];
      const gives = closes(first) ? first : second;
      if (isNarrow(gives)) return [name, missing(gives, 0.5)] as const;
      const [before, after] = [free.get(first)?.end ?? 0, free.get(second)?.start ?? 0];
      // The browser removes the space between some signs itself. For slanted signs, it can remove too much.
      const both = (rest[signs.length + at] ?? 0) - han;
      const removed = (width.get(first) ?? 0) + (width.get(second) ?? 0) - both;
      if (removed > 0.05) return [name, Math.max(0, removed + GAP - before - after)] as const;
      const space = Math.min(closes(first) ? before : after, before + after) - GAP;
      return [name, -Math.min(0.5, Math.max(0, space))] as const;
    });
    return new Map([...spaces, ...shared].map(([name, space]) => [name, space ? `${space.toFixed(3)}em` : "0em"]));
  });
  element.remove();
  return result;
}

/**
 * Sets the space around punctuation in a chapter. Most signs have the font of the chapter and use its variables.
 * Signs with another font, such as bold or italic text, get their own space.
 */
export function tune(root: HTMLElement) {
  const fonts = new Map<string, Font>();
  let main: Font;
  const fontOf = (element: Element): Font => {
    const { fontFamily: family, fontStyle: style, fontWeight: weight } = getComputedStyle(element);
    const key = `${style} ${weight} ${family}`;
    let font = fonts.get(key);
    if (!font) {
      if (fonts.size >= MAX_FONTS) return main;
      font = { family, style, weight, names: new Set() };
      fonts.set(key, font);
    }
    return font;
  };
  main = fontOf(root);
  const others: { sign: HTMLElement; name: string; font: Font }[] = [];
  let parent: Element | null = null;
  let font = main;
  for (const sign of root.querySelectorAll<HTMLElement>(
    '[class^="reader-squeeze"], [class^="reader-open"], [class^="reader-close"]',
  )) {
    if (sign.parentElement !== parent) {
      parent = sign.parentElement;
      font = parent ? fontOf(parent) : main;
    }
    const name = sign.className.slice("reader-".length);
    font.names.add(name);
    if (font !== main) others.push({ sign, name, font });
    else if (sign.style.length) sign.removeAttribute("style");
  }
  const list = [...fonts.values()];
  const spaces = new Map(measure(root, list).map((values, index) => [list[index], values]));
  for (const [name, space] of spaces.get(main) ?? []) root.style.setProperty(`--${name}`, space);
  for (const { sign, name, font } of others) sign.style.setProperty(`--${name}`, spaces.get(font)?.get(name) ?? "0em");
}

/** Returns the class for a character. `quotes`: the quotation marks belong to Chinese text. */
function rule(before: string, sign: string, after: string, quotes: boolean, space: boolean): string | undefined {
  const isMark = quotes && "“”‘’".includes(sign);
  // An apostrophe.
  if (isMark && sign === "’" && isLatin(before.charCodeAt(0)) && isLatin(after.charCodeAt(0))) return "latin-mark";
  if (closes(sign, quotes) && (closes(after, quotes) || opens(after, quotes))) return pairName(sign, after);
  if (opens(sign, quotes) && opens(before, quotes)) return pairName(before, sign);
  if (isMark) return Object.entries(marks).find(([, mark]) => mark === sign)?.[0];
  if (space && after) {
    const [left, right] = [sign.charCodeAt(0), after.charCodeAt(0)];
    if ((isHan(left) && isLatin(right)) || (isLatin(left) && isHan(right))) return "space";
  }
  return undefined;
}

/** Lines of a poem must not become as wide as the page, because the words of a wrapped line would move apart. */
function markPoems(root: HTMLElement) {
  const blocks = new Set([...root.querySelectorAll("br")].map((line) => line.closest("p, blockquote, li, dd, td, th, div")));
  const poems = [...blocks].filter((block): block is Element => {
    if (!block?.matches("p, blockquote, div")) return false;
    // Some books have one box for a chapter, with a line break after each paragraph. The lines of a poem are short.
    if (block.matches("div")) {
      if (block.querySelector("p, div")) return false;
      const text = block.textContent?.trim() ?? "";
      if (text.length / (block.querySelectorAll("br").length + 1) > (isHanText(text) ? 20 : 60)) return false;
    }
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    let [text, ended] = [false, false];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.nodeName === "BR") ended = text;
      else if (node instanceof Text && node.data.trim()) {
        if (ended) return true;
        text = true;
      }
    }
    return false;
  });
  // A poem in the middle or at the end of the line stays there.
  const plain = poems.filter((poem) => /^(justify|start|)$/.test(getComputedStyle(poem).textAlign));
  for (const poem of plain) poem.classList.add("reader-poem");
}

/** A chapter starts on a new page. If its title asks for one more, the first page is empty. */
function joinStart(root: HTMLElement) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node instanceof Text ? node.data.trim() : /^(img|svg|table)$/i.test(node.nodeName)) return;
    if (!(node instanceof HTMLElement)) continue;
    node.style.breakBefore = "auto";
    if (!node.textContent?.trim() && !node.querySelector("img, svg, table")) node.style.breakAfter = "auto";
  }
}

/**
 * Hides empty boxes at the side. Books put them there to guide the text around a picture behind it.
 * Pictures have no free position here, so the boxes only make the text narrow.
 */
function hideGuides(root: HTMLElement) {
  const guides = [...root.querySelectorAll("div")].filter(
    (box) => !box.firstElementChild && !box.textContent?.trim() && getComputedStyle(box).float !== "none",
  );
  for (const box of guides) box.style.display = "none";
}

/** The width in characters of the spaces that books type as an indent. Browsers do not remove them. */
const indentSpaces: Record<string, number> = { "\u3000": 1, "\u2003": 1, "\u2002": 0.5, "\u00a0": 0.25 };
/** More space than this is not an indent. It moves a line, such as a signature, to the side. */
const MAX_INDENT = 2.5;
const BLOCKS = "p, div, section, article, aside, blockquote, li, dd, dt, td, th, figcaption, h1, h2, h3, h4, h5, h6";

interface Line {
  /** The node of the line break before this line. */
  after?: Element;
  /** The text nodes with the spaces at the start, and the number of these spaces. */
  spaces: [Text, number][];
  width: number;
  text: string;
}

/** Returns the lines of a paragraph that have text. Only line breaks of the book count. */
function linesOf(block: Element): Line[] {
  const lines: Line[] = [{ spaces: [], width: 0, text: "" }];
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const line = lines[lines.length - 1] as Line;
    if (node.nodeName === "BR") lines.push({ after: node as Element, spaces: [], width: 0, text: "" });
    else if (node instanceof Text) {
      if (!line.text) {
        const count = node.data.length - node.data.trimStart().length;
        if (count) line.spaces.push([node, count]);
        for (const space of node.data.slice(0, count)) line.width += indentSpaces[space] ?? 0;
      }
      line.text += line.text ? node.data : node.data.trimStart();
    }
  }
  return lines.filter(({ text }) => text);
}

/**
 * Removes the indent of the first line of all paragraphs. A small space between the paragraphs shows where each one starts.
 * Poems keep the spaces of their lines, and a hanging indent stays. Returns the typed spaces to hide.
 */
function removeIndents(root: HTMLElement): Map<Text, number> {
  const hidden = new Map<Text, number>();
  const flat = new Set<Element>();
  /** The paragraphs without enough space before them. */
  const low = new Set<Element>();
  const breaks: Element[] = [];
  // All styles are read before the first change, because each change makes the next style slow to read.
  // WebKit lays out the whole chapter to give a margin, but not for hidden text.
  root.style.display = "none";
  for (const block of [root, ...root.querySelectorAll(BLOCKS)]) {
    if (block.closest("pre")) continue;
    const { textIndent, marginTop, fontSize } = getComputedStyle(block);
    if (textIndent && !/^(-|0(px|%)?$)/.test(textIndent)) flat.add(block);
    if (block.querySelector(`${BLOCKS}, pre, table, ul, ol`)) continue;
    const lines = linesOf(block);
    if (lines.length && block.matches("p, div") && Number.parseFloat(marginTop) < Number.parseFloat(fontSize) * 0.6) low.add(block);
    const text = lines.map((line) => line.text).join("");
    if (lines.length > 1 && text.length / lines.length <= (isHanText(text) ? 20 : 60)) continue;
    for (const { after, spaces, width } of lines) {
      if (!width || width > MAX_INDENT) continue;
      for (const [node, count] of spaces) hidden.set(node, count);
      if (!after) flat.add(block);
      // An empty line already separates the paragraphs.
      else if (after.previousSibling?.nodeName !== "BR" && after.previousSibling?.textContent?.trim()) breaks.push(after);
    }
  }
  root.style.display = "";
  for (const block of low) {
    // Some books put each paragraph in its own box.
    let outer = block;
    while (!outer.previousElementSibling && outer.parentElement && outer.parentElement !== root) outer = outer.parentElement;
    const before = outer.previousElementSibling;
    // An empty paragraph is a space of the book.
    if (!before || !(before.textContent?.trim() || before.querySelector("img, svg"))) continue;
    if (flat.has(block) || flat.has(before)) block.classList.add("reader-gap");
  }
  for (const block of flat) block.classList.add("reader-flat");
  for (const line of breaks) {
    const gap = document.createElement("span");
    gap.className = "reader-line-gap";
    line.after(gap);
  }
  return hidden;
}

const wide = "[\\u2e80-\\u2fff\\u3001-\\u312f\\u3400-\\u9fff\\uf900-\\ufaff\\uff00-\\uffef]";
const wideOrMark = `(?:${wide}|[“”‘’—…])`;
/** A line feed of the file between two Chinese characters. Browsers show it as a space. */
const feeds = new RegExp(
  `(?<=${wide})[ \\t]*\\n[ \\t\\n]*(?=${wideOrMark})|(?<=${wideOrMark})[ \\t]*\\n[ \\t\\n]*(?=${wide})`,
  "g",
);

export function typeset(root: HTMLElement, space: boolean) {
  joinStart(root);
  hideGuides(root);
  const indents = removeIndents(root);
  markPoems(root);
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text);
  const blocks = new Map<Element, boolean>();
  // Before the first change of the page, because each change makes the next style slow to read.
  const feedsOf = new Map<Text, [number, number, string][]>();
  for (const node of nodes) {
    const parent = node.parentElement;
    if (!parent || !node.data.includes("\n")) continue;
    const found = [...node.data.matchAll(feeds)];
    if (!found.length || getComputedStyle(parent).whiteSpace.startsWith("pre")) continue;
    feedsOf.set(node, found.map((feed) => [feed.index, feed[0].length, "feed"]));
  }
  for (const node of nodes) {
    const text = node.data;
    const indent = indents.get(node);
    if ((!text.trim() && !indent) || node.parentElement?.closest("pre, code, svg, math, rt")) continue;
    let quotes = false;
    let latin = false;
    if (/[“”‘’—…]/.test(text)) {
      const block = node.parentElement?.closest("p, li, dd, dt, td, th, blockquote, h1, h2, h3, h4, h5, h6, div") ?? root;
      const known = blocks.get(block);
      quotes = known ?? isHanText(block.textContent ?? "");
      blocks.set(block, quotes);
      // These marks look different in Chinese and in English, so they need the font of their paragraph.
      if (known === undefined && quotes && root.dataset.script === "latin") block.classList.add("reader-han");
      latin = !quotes && root.dataset.script === "han";
    }
    const found = feedsOf.get(node) ?? [];
    if (indent) found.push([0, indent, "indent"]);
    for (let index = 0; index < text.length; index++) {
      const sign = text.charAt(index);
      const name =
        latin && "“”‘’—…".includes(sign) ? "latin-mark" : rule(text.charAt(index - 1), sign, text.charAt(index + 1), quotes, space);
      if (name) found.push([index, 1, name]);
    }
    // From the end, so the positions in the rest of the node stay correct.
    for (const [index, length, name] of found.sort((a, b) => b[0] - a[0])) {
      const character = index ? node.splitText(index) : node;
      if (character.length > length) character.splitText(length);
      const span = document.createElement("span");
      span.className = `reader-${name}`;
      character.replaceWith(span);
      span.append(character);
    }
  }
}
