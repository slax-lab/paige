import { resourceUrl } from "../api";
import type { Place, PluginItem, TranslatedParagraph, UnitContent } from "../commands";
import { adaptFont } from "./fonts";
import { locate, TextMap } from "./textMap";
import type { Letter } from "./touchSelection";
import { addBelow } from "./plugins";
import { addTranslation, PARAGRAPHS, removeTranslations } from "./translation";
import { isHanText, needsSpace, tune, typeset } from "./typeset";

export type MarkStyle = "line" | "question" | "found" | "chosen" | "plugin";

/** Something at a place in the text: a highlight, a question, a search result or the text of an open panel. */
export interface Mark {
  id: string;
  place: Place;
  style: MarkStyle;
  /** Shows a small sign after the text. */
  sign?: "note" | "question";
}

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

// Each different style sheet gets a number, so the chapters before and after do not change this one.
const sheets = new Map<string, { id: number; users: number; element: HTMLStyleElement }>();
let nextSheet = 1;

function adaptFonts(rules: CSSRuleList) {
  for (const rule of rules) {
    if (rule instanceof CSSStyleRule) {
      if (!/\b(pre|code|kbd|samp|tt)\b/i.test(rule.selectorText)) adaptFont(rule.style);
    } else if (rule instanceof CSSGroupingRule) adaptFonts(rule.cssRules);
  }
}

function useSheet(css: string, bookId: string): [number, () => void] {
  const key = `${bookId}\n${css}`;
  let sheet = sheets.get(key);
  if (!sheet) {
    const id = nextSheet++;
    const element = document.createElement("style");
    element.textContent = css
      .replaceAll(".book-text ", `.book-text[data-sheet="${id}"] `)
      .replace(/url\("paige:((?:[^"\\]|\\.)*)"\)/g, (_, path: string) => {
        const plain = path.replace(/\\([0-9a-f]{1,6}) ?|\\(.)/gi, (_all, hex?: string, other?: string) =>
          hex ? String.fromCodePoint(Number.parseInt(hex, 16)) : (other ?? ""),
        );
        return `url("${resourceUrl(bookId, plain).replace(/["\\]/g, "\\$&")}")`;
      });
    document.head.append(element);
    if (element.sheet) adaptFonts(element.sheet.cssRules);
    sheet = { id, users: 0, element };
    sheets.set(key, sheet);
  }
  const used = sheet;
  used.users++;
  return [
    used.id,
    () => {
      if (--used.users > 0) return;
      used.element.remove();
      sheets.delete(key);
    },
  ];
}

/** One chapter on the page. */
export class UnitView {
  readonly element = document.createElement("section");
  readonly content = document.createElement("div");
  readonly map: TextMap;
  pages = 1;
  private readonly layer = document.createElement("div");
  private readonly tables: HTMLElement[];
  private readonly releaseSheet: () => void;
  /** The marks of this chapter, with their positions in the text of this book file. */
  private marks: { mark: Mark; start: number; end: number }[] = [];
  private boxes = new Map<string, Box[]>();
  /** The text that the user selected with a finger. The selection of the system belongs to the mouse. */
  private selected?: { start: number; end: number };
  private readonly selection = document.createElement("div");
  /** The starts of the paragraphs that have their translation. */
  private readonly translated = new Set<number>();
  /** The texts of plugins below the paragraphs. */
  private readonly below = new Map<string, Element>();

  constructor(
    readonly index: number,
    readonly unit: string,
    host: HTMLElement,
    bookId: string,
    language: string,
    { html, css, language: own }: UnitContent,
    onImage: () => void,
  ) {
    const [sheet, release] = useSheet(css, bookId);
    this.releaseSheet = release;
    this.element.className = "reader-unit";
    this.content.className = "book-text";
    this.content.dataset.sheet = String(sheet);
    this.content.lang = own ?? language;
    this.layer.className = "reader-marks";
    this.selection.className = "reader-selection";
    this.element.append(this.content, this.layer, this.selection);
    host.append(this.element);
    const space = needsSpace(this.content);
    this.content.innerHTML = html;
    for (const item of this.content.querySelectorAll<HTMLElement>('[style*="font"]')) {
      if (!item.closest("pre, code, kbd, samp, tt, svg, math")) adaptFont(item.style);
    }
    // The language in the file is often wrong.
    this.content.dataset.script = isHanText(this.content.textContent ?? "") ? "han" : "latin";

    for (const image of this.content.querySelectorAll<HTMLElement | SVGImageElement>("[data-src]")) {
      const address = resourceUrl(bookId, image.dataset.src ?? "");
      if (image instanceof SVGElement) {
        image.setAttribute("href", address);
        continue;
      }
      // Without a known size, the page changes when the picture arrives.
      if (!image.hasAttribute("width")) image.addEventListener("load", onImage, { once: true });
      image.addEventListener("error", () => image.classList.add("reader-broken"), { once: true });
      (image as HTMLImageElement).decoding = "async";
      (image as HTMLImageElement).src = address;
    }
    // Links open the footnotes of the chapter, so the text does not show them again.
    if (this.content.querySelector(`a[data-note][data-unit="${CSS.escape(unit)}"]`)) {
      for (const note of this.content.querySelectorAll("[data-footnote]")) note.classList.add("reader-footnote");
    }
    if (!this.content.textContent?.trim() && this.content.querySelector("img, svg")) {
      this.content.classList.add("reader-picture");
    }
    for (const image of this.content.querySelectorAll("img")) {
      const block = image.closest("p, div, figure");
      if (block && !block.textContent?.trim()) block.classList.add("reader-figure");
    }
    this.tables = [...this.content.querySelectorAll("table")];
    typeset(this.content, space);
    this.map = new TextMap(this.content);
    this.tune();
  }

  /**
   * Adds the translations that are new, from an offset on. The map does not know their text, so all places stay the same.
   * An empty list means that the user deleted the translation. Returns `false` if nothing changed.
   */
  translate(paragraphs: TranslatedParagraph[], from = 0): boolean {
    const before = this.translated.size;
    if (!paragraphs.length) {
      this.translated.clear();
      removeTranslations(this.content);
      return before > 0;
    }
    for (const { place, text } of paragraphs) {
      const { start, end } = locate(this.map.text, place);
      if (end <= from || this.translated.has(start)) continue;
      this.translated.add(start);
      addTranslation(this.map.nodes[this.map.indexAt(start)], text);
    }
    return this.translated.size > before;
  }

  /**
   * Removes the texts of plugins that are not in the list, and adds the new ones from an offset on. As with a translation,
   * all places stay the same. Returns `false` if nothing changed.
   */
  showBelow(items: PluginItem[], from = 0): boolean {
    const keyOf = ({ pluginId, place, text }: PluginItem) => `${pluginId} ${place.start} ${text}`;
    const wanted = new Set(items.map(keyOf));
    let changed = false;
    for (const [key, element] of this.below) {
      if (wanted.has(key)) continue;
      element.remove();
      this.below.delete(key);
      changed = true;
    }
    for (const item of items) {
      const { start, end } = locate(this.map.text, item.place);
      if (end <= from || this.below.has(keyOf(item))) continue;
      const element = addBelow(this.map.nodes[this.map.indexAt(start)], item);
      if (!element) continue;
      this.below.set(keyOf(item), element);
      changed = true;
    }
    return changed;
  }

  /** Measures the fonts again. */
  tune() {
    tune(this.content);
  }

  remove() {
    this.element.remove();
    this.releaseSheet();
  }

  /** `pages` counts screens. A screen is as wide as the content box, and it can show two pages next to each other. */
  measure(paged: boolean) {
    // Only a table that is too wide scrolls, because a table that scrolls cannot continue on the next page.
    for (const table of this.tables) table.classList.remove("reader-wide");
    if (this.tables.length) {
      const { columnWidth, paddingLeft, paddingRight } = getComputedStyle(this.content);
      const line = paged
        ? Number.parseFloat(columnWidth)
        : this.width - Number.parseFloat(paddingLeft) - Number.parseFloat(paddingRight);
      // On pages, a long table has one box for each page.
      const wide = this.tables.filter((table) => (table.getClientRects()[0]?.width ?? 0) > line + 1);
      for (const table of wide) table.classList.add("reader-wide");
    }
    // A picture page can end a few pixels early or late, so one pixel does not make a new page.
    this.pages = paged ? Math.max(1, Math.ceil((this.content.scrollWidth - 1) / this.width)) : 1;
    this.paint();
  }

  get width(): number {
    return Math.max(1, this.content.offsetWidth);
  }

  private lastRect(node: Text): DOMRect | undefined {
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = range.getClientRects();
    return rects[rects.length - 1];
  }

  /** Returns the first offset whose box passes the test. The test must stay true for all later text. */
  private firstOffset(test: (rect: DOMRect) => boolean): number {
    const { nodes } = this.map;
    let low = 0;
    let high = nodes.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      // Hidden text and line feeds have no box. Look at the next text that has one.
      let index = middle;
      let rect: DOMRect | undefined;
      while (index < high) {
        rect = this.lastRect(nodes[index] as Text);
        if (rect) break;
        index++;
      }
      if (!rect || test(rect)) high = middle;
      else low = index + 1;
    }
    while (low < nodes.length && !this.lastRect(nodes[low] as Text)) low++;
    const node = nodes[low];
    if (!node) return this.map.text.length;
    const range = document.createRange();
    let first = 0;
    let last = node.length - 1;
    while (first < last) {
      const middle = (first + last) >> 1;
      range.setStart(node, middle);
      range.setEnd(node, middle + 1);
      const rects = range.getClientRects();
      const rect = rects[rects.length - 1];
      if (rect && test(rect)) last = middle;
      else first = middle + 1;
    }
    return this.map.startOf(low) + first;
  }

  private pageOfRect(rect: { left: number; right: number }, rtl: boolean): number {
    const origin = this.content.getBoundingClientRect();
    const distance = rtl ? origin.right - rect.right : rect.left - origin.left;
    return Math.max(0, Math.min(this.pages - 1, Math.floor((distance + 1) / this.width)));
  }

  /** The offset of the first character on a page. */
  pageStart(page: number, rtl: boolean): number {
    if (page <= 0) return 0;
    if (page >= this.pages) return this.map.text.length;
    return this.firstOffset((rect) => this.pageOfRect(rect, rtl) >= page);
  }

  /** The offset of the first character below a line of the window. */
  offsetBelow(top: number): number {
    return this.firstOffset((rect) => rect.bottom > top);
  }

  rectAt(offset: number): DOMRect | undefined {
    const { text, nodes } = this.map;
    if (!nodes.length) return undefined;
    // A place at the end of a paragraph belongs to the text after it.
    for (let start = Math.min(offset, text.length - 1); start < Math.min(text.length, offset + 500); start++) {
      // WebKit gives the first character of a page another box, without a width, at the end of the page before.
      const rect = [...this.map.range(start, start + 1).getClientRects()].at(-1);
      if (rect && (rect.width > 0 || rect.height > 0)) return rect;
    }
    // The text after the place can be hidden, such as a list of pages. Then the nearest visible text counts.
    const at = this.map.indexAt(Math.min(offset, text.length - 1));
    for (let index = at + 1; index < nodes.length; index++) {
      const range = document.createRange();
      range.selectNodeContents(nodes[index] as Text);
      const rect = range.getClientRects()[0];
      if (rect) return rect;
    }
    for (let index = at; index >= 0; index--) {
      const rect = this.lastRect(nodes[index] as Text);
      if (rect) return rect;
    }
    return undefined;
  }

  pageOf(offset: number, rtl: boolean): number {
    if (offset <= 0) return 0;
    const rect = this.rectAt(offset);
    return rect ? this.pageOfRect(rect, rtl) : 0;
  }

  /** The boxes of a part of the text, one for each line, relative to the content. */
  boxesOf(start: number, end: number): Box[] {
    const origin = this.content.getBoundingClientRect();
    const boxes: Box[] = [];
    const { nodes } = this.map;
    for (let index = this.map.indexAt(start); index < nodes.length && this.map.startOf(index) < end; index++) {
      const node = nodes[index] as Text;
      if (!node.data.trim()) continue;
      const from = this.map.startOf(index);
      const range = document.createRange();
      range.setStart(node, Math.max(0, start - from));
      range.setEnd(node, Math.min(node.length, end - from));
      for (const rect of range.getClientRects()) {
        if (rect.width < 0.5) continue;
        const box = {
          left: rect.left - origin.left,
          right: rect.right - origin.left,
          top: rect.top - origin.top,
          bottom: rect.bottom - origin.top,
        };
        const last = boxes[boxes.length - 1];
        const sameLine = last && Math.min(last.bottom, box.bottom) - Math.max(last.top, box.top) > (box.bottom - box.top) / 2;
        // The space next to a quotation mark is not part of its box.
        const near = (box.bottom - box.top) * 0.6;
        if (last && sameLine && box.left < last.right + near && box.right > last.left - near) {
          last.left = Math.min(last.left, box.left);
          last.right = Math.max(last.right, box.right);
          last.top = Math.min(last.top, box.top);
          last.bottom = Math.max(last.bottom, box.bottom);
        } else boxes.push(box);
      }
    }
    return boxes;
  }

  setMarks(marks: Mark[]) {
    this.marks = marks
      .filter((mark) => mark.place.unit === this.unit)
      .map((mark) => ({ mark, ...locate(this.map.text, mark.place) }));
    this.paint();
  }

  private paint() {
    this.boxes.clear();
    const parts: HTMLElement[] = [];
    for (const { mark, start, end } of this.marks) {
      const boxes = this.boxesOf(start, Math.max(end, start + 1));
      this.boxes.set(mark.id, boxes);
      for (const [index, box] of boxes.entries()) {
        const part = document.createElement("div");
        part.className = "reader-mark";
        part.dataset.style = mark.style;
        part.style.cssText = `left:${box.left}px;top:${box.top}px;width:${box.right - box.left}px;height:${box.bottom - box.top}px`;
        if (mark.sign && index === boxes.length - 1) part.dataset.sign = mark.sign;
        parts.push(part);
      }
    }
    // Most layouts do not move the marks, for example when a font file arrives that this page does not need.
    const same = parts.length === this.layer.childElementCount && parts.every((part, at) => part.isEqualNode(this.layer.children[at] ?? null));
    if (!same) this.layer.replaceChildren(...parts);
    this.paintSelection();
  }

  /** Shows the selection of a finger with its two handles, or removes it. */
  select(selected?: { start: number; end: number }) {
    if (!selected && !this.selected) return;
    this.selected = selected;
    this.paintSelection();
  }

  private paintSelection() {
    const boxes = this.selected ? this.boxesOf(this.selected.start, this.selected.end) : [];
    const [first, last] = [boxes[0], boxes[boxes.length - 1]];
    if (!first || !last) return this.selection.replaceChildren();
    for (const old of this.selection.querySelectorAll(".reader-selected")) old.remove();
    const add = (className: string, left: number, { top, bottom }: Box) => {
      const part = document.createElement("div");
      part.className = className;
      part.style.cssText = `left:${left}px;top:${top}px;height:${bottom - top}px`;
      this.selection.append(part);
      return part;
    };
    for (const box of boxes) add("reader-selected", box.left, box).style.width = `${box.right - box.left}px`;
    for (const [end, box, left] of [["start", first, first.left], ["end", last, last.right]] as const) {
      // The handle under the finger must stay in the document, because it gets the events of the finger.
      const old = this.selection.querySelector<HTMLElement>(`[data-end="${end}"]`);
      if (old) old.style.cssText = `left:${left}px;top:${box.top}px;height:${box.bottom - box.top}px`;
      else add("reader-handle", left, box).dataset.end = end;
    }
  }

  /** The characters in a part of the text, with their boxes in the window. */
  letters(start: number, end: number): Letter[] {
    const letters: Letter[] = [];
    const { nodes } = this.map;
    const range = document.createRange();
    for (let index = this.map.indexAt(start); index < nodes.length && this.map.startOf(index) < end; index++) {
      const node = nodes[index] as Text;
      const from = this.map.startOf(index);
      let at = Math.max(0, start - from);
      for (const character of node.data.slice(at, end - from)) {
        range.setStart(node, at);
        range.setEnd(node, at + character.length);
        const next = at + character.length;
        // WebKit gives the first character of a line another box, without a width, at the end of the line before.
        const rect = [...range.getClientRects()].findLast((item) => item.width > 0.5);
        const last = letters[letters.length - 1];
        if (rect) {
          const { left, right, top, bottom } = rect;
          letters.push({ start: from + at, end: from + next, left, right, top, bottom });
        } else if (last?.end === from + at && /\p{M}|\u200d|\ufe0f/u.test(character)) last.end = from + next;
        at = next;
      }
    }
    return letters;
  }

  /** The text between two offsets, as a copy. Each paragraph has its own line. */
  textOf(start: number, end: number): string {
    let copy = "";
    let block: Element | null | undefined;
    for (let index = this.map.indexAt(start); index < this.map.nodes.length && this.map.startOf(index) < end; index++) {
      const node = this.map.nodes[index] as Text;
      const from = this.map.startOf(index);
      const range = document.createRange();
      range.selectNodeContents(node);
      if (!node.data.trim() || !range.getClientRects().length) {
        if (/\S$/.test(copy) && node.data) copy += " ";
        continue;
      }
      const own = node.parentElement?.closest(PARAGRAPHS);
      if (block !== undefined && own !== block) copy = `${copy.trimEnd()}\n`;
      block = own;
      const part = node.data.slice(Math.max(0, start - from), end - from);
      copy += node.parentElement?.closest("pre") ? part : part.replace(/[ \t\r\n]+/g, " ");
    }
    return copy.replaceAll("\u00ad", "").trim();
  }

  /** Returns the marks under a point of the window, the shortest first. */
  marksAt(x: number, y: number): Mark[] {
    const origin = this.content.getBoundingClientRect();
    const [left, top] = [x - origin.left, y - origin.top];
    return this.marks
      .filter(({ mark }) =>
        this.boxes.get(mark.id)?.some((box, index, all) => {
          // The sign after the text belongs to the mark too.
          const extra = mark.sign && index === all.length - 1 ? 18 : 2;
          return left >= box.left - 2 && left <= box.right + extra && top >= box.top - 4 && top <= box.bottom + 4;
        }),
      )
      .sort((a, b) => a.end - a.start - (b.end - b.start))
      .map(({ mark }) => mark);
  }
}
