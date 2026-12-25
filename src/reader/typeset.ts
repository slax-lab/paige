/**
 * Chinese typesetting that browsers or fonts do not do.
 * `typeset` only wraps characters in elements, so the plain text and all places stay the same.
 * `tune` measures the font and sets the space for these elements. It runs again when the font changes.
 */

const closing = "，。、；：！？」』）》】〉〕";
const opening = "「『（《【〈〔";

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

/** Makes an element that the reader cannot see, to measure characters with the font of `parent`. */
function probe<T>(parent: Element, run: (width: (html: string) => number) => T): T {
  const element = document.createElement("span");
  element.style.cssText =
    "position:absolute;visibility:hidden;white-space:nowrap;letter-spacing:0;font-size:100px;font-style:normal";
  parent.append(element);
  try {
    return run((html) => {
      element.innerHTML = html;
      return element.getBoundingClientRect().width;
    });
  } finally {
    element.remove();
  }
}

/** Older browsers put no space between Chinese and Latin characters. */
export function needsSpace(parent: Element): boolean {
  return probe(parent, (width) => width("中a") - width("中") - width("a") < 1);
}

/** Sets the space around punctuation for the font of `element`. */
export function tune(element: HTMLElement) {
  const space = probe(element, (width) => {
    const spaces: Record<string, number> = {};
    // The browser removes the space between some signs itself. A font with narrow signs has no space to remove.
    const squeeze = (pair: string) => {
      const [a, b] = pair as unknown as [string, string];
      const wide = width(opening.includes(b) && opening.includes(a) ? b : closing.includes(a) ? a : b) > 95;
      return wide && width(`<span>${a}</span><span>${b}</span>`) > width(a) + width(b) - 5 ? -0.5 : 0;
    };
    spaces.squeeze = squeeze("。「");
    spaces["squeeze-before-open"] = squeeze("。“");
    spaces["squeeze-before-close"] = squeeze("。”");
    spaces["squeeze-after-open"] = squeeze("“《");
    // Many Chinese fonts contain only the narrow English quotation marks.
    for (const [name, sign, pair] of [
      ["open-double", "“", "「“"],
      ["close-double", "”", "”。"],
      ["open-single", "‘", "「‘"],
      ["close-single", "’", "’。"],
    ] as const) {
      const natural = width(sign) / 100;
      const full = natural > 0.95;
      spaces[name] = full ? 0 : 1 - natural;
      if (!full) spaces[`${name}-half`] = Math.max(0, 0.5 - natural);
      else spaces[`${name}-half`] = width(`<span>${pair[0]}</span><span>${pair[1]}</span>`) > 195 ? -0.5 : 0;
    }
    return spaces;
  });
  for (const [name, value] of Object.entries(space)) {
    element.style.setProperty(`--${name}`, value ? `${value.toFixed(3)}em` : "0em");
  }
}

/** Returns the class for a character. `quotes`: the quotation marks belong to Chinese text. */
function rule(before: string, sign: string, after: string, quotes: boolean, space: boolean): string | undefined {
  const opens = (value: string) => value !== "" && (opening.includes(value) || (quotes && "“‘".includes(value)));
  const closes = (value: string) => value !== "" && (closing.includes(value) || (quotes && "”’".includes(value)));
  if (closing.includes(sign)) {
    if (quotes && after && "“‘".includes(after)) return "squeeze-before-open";
    if (quotes && after && "”’".includes(after)) return "squeeze-before-close";
    return closes(after) || opens(after) ? "squeeze-end" : undefined;
  }
  if (opening.includes(sign)) {
    if (quotes && before && "“‘".includes(before)) return "squeeze-after-open";
    return opens(before) ? "squeeze-start" : undefined;
  }
  if (quotes && "“”‘’".includes(sign)) {
    // An apostrophe.
    if (sign === "’" && isLatin(before.charCodeAt(0)) && isLatin(after.charCodeAt(0))) return undefined;
    const name = { "“": "open-double", "”": "close-double", "‘": "open-single", "’": "close-single" }[sign];
    const half = "“‘".includes(sign) ? opens(before) : closes(after) || opens(after);
    return half ? `${name}-half` : name;
  }
  if (space && after) {
    const [left, right] = [sign.charCodeAt(0), after.charCodeAt(0)];
    if ((isHan(left) && isLatin(right)) || (isLatin(left) && isHan(right))) return "space";
  }
  return undefined;
}

export function typeset(root: HTMLElement, space: boolean) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text);
  const blocks = new Map<Element, boolean>();
  for (const node of nodes) {
    const text = node.data;
    if (!text.trim() || node.parentElement?.closest("pre, code, svg, math, rt")) continue;
    let quotes = false;
    if (/[“”‘’]/.test(text)) {
      const block = node.parentElement?.closest("p, li, dd, dt, td, th, blockquote, h1, h2, h3, h4, h5, h6, div") ?? root;
      quotes = blocks.get(block) ?? isHanText(block.textContent ?? "");
      blocks.set(block, quotes);
    }
    const found: [number, string][] = [];
    for (let index = 0; index < text.length; index++) {
      const name = rule(text.charAt(index - 1), text.charAt(index), text.charAt(index + 1), quotes, space);
      if (name) found.push([index, name]);
    }
    // From the end, so the positions in the rest of the node stay correct.
    for (const [index, name] of found.reverse()) {
      const character = index ? node.splitText(index) : node;
      if (character.length > 1) character.splitText(1);
      const span = document.createElement("span");
      span.className = `reader-${name}`;
      character.replaceWith(span);
      span.append(character);
    }
  }
}
