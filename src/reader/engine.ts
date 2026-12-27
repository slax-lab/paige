import type { BookDetail, Place, PluginItem, TranslatedParagraph, UnitContent } from "../commands";
import { BookPages } from "./bookPages";
import { type PageLayout, pageLayout } from "./pageLayout";
import type { Anchor } from "./popups";
import { locate } from "./textMap";
import { type Letter, paragraphAt, sentenceEnd, type TouchText } from "./touchSelection";
import { isHanText } from "./typeset";
import { type Mark, UnitView } from "./view";

export interface Position {
  index: number;
  /** The first and the last visible character, as offsets in the unit. */
  start: number;
  end: number;
  /** The page in the unit, from 0. Two pages next to each other count as one, here and in the numbers below. */
  page: number;
  pages: number;
  /** The page in the whole book, from 0. The numbers are estimates. In scroll mode there are none. */
  bookPage?: number;
  bookPages?: number;
  /** From 0 to 1 for the whole book. */
  progress: number;
  /** The end of the unit is visible. */
  atEnd: boolean;
  /**
   * `turn`: the reader read on. `jump`: a link, the contents or a search. `layout`: the window or the text size changed.
   * `open`: the app shows the place where the book opens, and the user did not move.
   */
  reason: "turn" | "jump" | "layout" | "open";
}

interface Options {
  host: HTMLElement;
  detail: BookDetail;
  load: (unit: string) => Promise<UnitContent>;
  translation: (unit: string) => Promise<TranslatedParagraph[]>;
  onMove: (position: Position) => void;
  onError: (error: unknown) => void;
}

/**
 * A longer chapter gets no graphics layer of its own and no animation.
 * WebKit prepares the layer for all pages at once: about one second for 1,000 pages.
 */
const LAYER_PAGES = 100;

/** The usual distance between two lines, in text sizes. It is only for the first estimate of the pages. */
const LINE_HEIGHT = 1.8;

/** The longest time in milliseconds that a chapter waits for its fonts. */
const FONT_TIME = 500;
/**
 * The time in milliseconds before the chapters around the first page load their fonts. They can need 70 files, and a slow
 * device would show the rest of the app only after them.
 */
const NEXT_FONTS_TIME = 300;

/** Shows the chapters of a book, one at a time, with the chapters around it ready. It has no controls. */
export class Engine {
  /** Holds the chapters. It is as wide as the visible pages and hides the pages before and after them. */
  private readonly sheet = document.createElement("div");
  private readonly views = new Map<number, UnitView>();
  private readonly loading = new Map<number, Promise<UnitView>>();
  private readonly before: number[] = [];
  private readonly total: number;
  private readonly rtl: boolean;
  private readonly observer: ResizeObserver;
  /** One count for each layout. When a panel closes, the page number is the same as before. */
  private readonly layouts = new Map<string, BookPages>();
  private bookPages?: BookPages;
  private paged = true;
  private size = 0;
  private margin = 0;
  private onePage = false;
  /** All translations are visible. */
  private translated = false;
  /** Translations above the current page that arrived while the user read it, by chapter. */
  private readonly late = new Map<UnitView, TranslatedParagraph[]>();
  /** The texts of plugins below the paragraphs of the whole book. `belowLate`: some of them wait like `late`. */
  private below: PluginItem[] = [];
  private belowLate = false;
  private index = 0;
  private page = 0;
  /** The text that must stay visible when the layout changes. */
  private anchor = 0;
  private marks: Mark[] = [];
  /** Increases with each jump, so a slow chapter cannot replace a later wish. */
  private run = 0;
  private ready = false;
  private closed = false;
  private reported?: string;
  /** The frame that reports the last page turn. */
  private frame = 0;
  private idle = 0;
  private filling = false;
  /** Scroll mode: the position that the app set. A scroll away from it is reading. */
  private placed = Number.NaN;

  constructor(private readonly options: Options) {
    const { detail, host } = options;
    this.rtl = detail.direction === "rtl";
    host.dir = detail.direction;
    this.sheet.className = "reader-sheet";
    host.append(this.sheet);
    let sum = 0;
    for (const unit of detail.units) {
      this.before.push(sum);
      sum += unit.length;
    }
    this.total = Math.max(1, sum);
    this.observer = new ResizeObserver(() => this.relayout());
    this.observer.observe(host);
    host.addEventListener("scroll", this.scrolled, { passive: true });
    document.fonts.addEventListener("loadingdone", this.fontsChanged);
  }

  destroy() {
    this.closed = true;
    this.run++;
    cancelAnimationFrame(this.frame);
    clearTimeout(this.idle);
    this.observer.disconnect();
    this.options.host.removeEventListener("scroll", this.scrolled);
    document.fonts.removeEventListener("loadingdone", this.fontsChanged);
    for (const view of this.views.values()) view.remove();
    this.views.clear();
    this.sheet.remove();
  }

  // ---- Chapters ----

  /** `early`: nobody waits for this chapter yet. */
  private view(index: number, early = false): Promise<UnitView> {
    const known = this.views.get(index);
    if (known) return Promise.resolve(known);
    const running = this.loading.get(index);
    if (running) return running;
    const { detail, load } = this.options;
    const unit = detail.units[index]?.unit ?? "";
    // The book opens without its translation if that cannot load.
    const translation = this.options.translation(unit).catch(() => []);
    const promise = Promise.all([load(unit), translation]).then(async ([content, paragraphs]) => {
      const text = content.html.replace(/<[^>]*>/g, "");
      if (this.missingFont(text)) {
        if (early) await new Promise((resolve) => setTimeout(resolve, NEXT_FONTS_TIME));
        const fonts = this.loadFonts(text);
        // A slow device shows the text first with a font of the system.
        const late = new Promise<boolean>((resolve) => setTimeout(() => resolve(true), FONT_TIME));
        if (await Promise.race([fonts.then(() => false), late])) void fonts.then(this.fontsArrived);
      }
      if (this.closed) throw new Error("the reader is closed");
      const view = new UnitView(index, unit, this.sheet, detail.book.id, detail.book.language, content, this.imageArrived);
      view.translate(paragraphs);
      view.showBelow(this.belowOf(view));
      this.views.set(index, view);
      this.measure(view);
      view.setMarks(this.marks);
      if (this.paged) this.arrange();
      return view;
    });
    this.loading.set(index, promise);
    promise.then(
      () => this.loading.delete(index),
      () => this.loading.delete(index),
    );
    return promise;
  }

  private imageArrived = () => {
    // Several pictures often arrive together.
    clearTimeout(this.idle);
    this.idle = window.setTimeout(this.relayout, 50);
  };

  /** Prepares the chapters around the current one and removes the others. */
  private async prepare(measured?: () => void) {
    const wanted = [this.index, this.index + 1, this.index - 1].filter((index) => this.options.detail.units[index]);
    for (const [index, view] of this.views) {
      if (Math.abs(index - this.index) <= 1) continue;
      if (this.touched?.view === view) this.select();
      view.remove();
      this.late.delete(view);
      this.views.delete(index);
    }
    for (const index of wanted) {
      // A chapter that cannot load reports its error when the reader opens it.
      await this.view(index, index !== this.index).catch(() => undefined);
    }
    if (!this.paged || !this.ready) return;
    measured?.();
    // The new chapters make the page count better. A page turn that waits for its report shows it too.
    if (!this.frame) this.report("layout");
  }

  // ---- Layout ----

  configure(layout: { paged: boolean; onePage: boolean; size: number; margin: number; translated: boolean }) {
    const { paged, onePage, size, margin, translated } = layout;
    if (translated !== this.translated) this.addLate();
    this.translated = translated;
    this.options.host.dataset.translated = String(translated);
    this.paged = paged;
    this.onePage = onePage;
    this.size = size;
    this.margin = margin;
    this.options.host.dataset.mode = paged ? "paged" : "scroll";
    this.fontsChanged();
    for (const { map } of this.views.values()) {
      if (this.missingFont(map.text)) void this.loadFonts(map.text).then(this.fontsArrived);
    }
  }

  /** The selected font for this text and the characters of the text, in the form that `document.fonts` needs. */
  private fontOf(text: string): [string, string] {
    const style = getComputedStyle(this.options.host);
    const family = style.getPropertyValue(isHanText(text) ? "--book-font" : "--book-font-latin");
    return [`${style.getPropertyValue("--book-weight")} 16px ${family}`, [...new Set(text)].join("")];
  }

  private missingFont(text: string): boolean {
    return !document.fonts.check(...this.fontOf(text));
  }

  /**
   * Loads the files of the selected font that this text needs. Without it, the first layout has another font, and WebKit
   * does not tell when the files arrive. After an error, the text keeps the font of the system.
   */
  private loadFonts(text: string): Promise<void> {
    return document.fonts.load(...this.fontOf(text)).then(
      () => undefined,
      () => undefined,
    );
  }

  private fontsArrived = () => {
    if (!this.closed) this.fontsChanged();
  };

  private fontsChanged = () => {
    this.reportTurn();
    for (const view of this.views.values()) view.tune();
    this.relayout();
  };

  /**
   * Shows translations that arrived after the chapter. The text before the current page waits until the user goes there.
   * Otherwise the page would move while the user reads it.
   */
  async refreshTranslation() {
    for (const [index, view] of [...this.views]) {
      const paragraphs = await this.options.translation(view.unit).catch(() => undefined);
      if (!paragraphs || this.closed || this.views.get(index) !== view) continue;
      this.reportTurn();
      this.late.set(view, paragraphs);
      if (view.translate(paragraphs, this.stillFrom(index))) this.relayout();
    }
  }

  /** New text in a chapter before this offset would move the page that the user reads. */
  private stillFrom(index: number): number {
    if (index < this.index && !this.paged) return Number.POSITIVE_INFINITY;
    return index === this.index ? Math.max(0, this.anchor) : 0;
  }

  private belowOf({ unit }: UnitView): PluginItem[] {
    return this.below.filter(({ place }) => place.unit === unit);
  }

  /** Shows these texts of plugins below their paragraphs. As with a translation, the text before the page waits. */
  setBelow(items: PluginItem[]) {
    if (!items.length && !this.below.length) return;
    this.reportTurn();
    this.below = items;
    this.belowLate = true;
    let changed = false;
    for (const [index, view] of this.views) {
      changed = view.showBelow(this.belowOf(view), this.stillFrom(index)) || changed;
    }
    if (changed) this.relayout();
  }

  /** Adds the translations and the texts of plugins that waited. The caller lays out the page again. */
  private addLate(): boolean {
    let changed = false;
    for (const [view, paragraphs] of this.late) changed = view.translate(paragraphs) || changed;
    this.late.clear();
    if (this.belowLate) {
      for (const view of this.views.values()) changed = view.showBelow(this.belowOf(view)) || changed;
      this.belowLate = false;
    }
    return changed;
  }

  relayout = () => {
    this.reportTurn();
    const { host } = this.options;
    const width = Math.floor(host.clientWidth);
    const height = host.clientHeight;
    if (this.closed || !this.size || !width || !height) return;
    const { size, margin, paged, onePage } = this;
    const layout = pageLayout({ width, height, size, margin, paged, onePage });
    host.style.setProperty("--page-width", `${layout.width}px`);
    host.style.setProperty("--page-columns", String(layout.columns));
    host.style.setProperty("--page-height", `${height}px`);
    host.style.setProperty("--page-margin", `${layout.side}px`);
    if (this.paged) host.scrollTop = 0;
    this.bookPages = this.paged ? this.countFor(layout, height) : undefined;
    for (const view of this.views.values()) this.measure(view);
    if (!this.ready) return;
    this.show(this.anchor);
    this.report("layout");
  };

  /** The key uses the width of the text, because a panel often takes only the empty space next to it. */
  private countFor({ width: all, columns, side }: PageLayout, height: number): BookPages {
    const width = all - 2 * side * columns;
    const key = [columns, width, height, this.size, this.translated, this.below.length > 0].join();
    let count = this.layouts.get(key);
    if (!count) {
      const { detail } = this.options;
      // A Latin letter is about half as wide as a Chinese character.
      const letters = /^(zh|ja|ko)/i.test(detail.book.language) ? 1 : 2;
      const guess = ((width / this.size) * letters * height) / (this.size * LINE_HEIGHT);
      count = new BookPages(detail.units.map((unit) => unit.length), Math.max(1, guess));
      this.layouts.set(key, count);
    }
    return count;
  }

  private measure(view: UnitView) {
    view.measure(this.paged);
    this.bookPages?.measured(view.index, view.pages);
  }

  /** Puts all prepared chapters at their position for the current page. `drag` follows a finger. */
  private arrange(drag = 0) {
    const direction = this.rtl ? -1 : 1;
    for (const [index, view] of this.views) {
      const { style } = view.element;
      if (!this.paged) {
        style.transform = "";
        style.visibility = "";
        continue;
      }
      const side = Math.sign(index - this.index);
      const page = side === 0 ? this.page : side < 0 ? view.pages - 1 : 0;
      const last = (this.views.get(this.index)?.pages ?? 1) - 1;
      // The columns of the current chapter fill the space on both sides, except at its two ends.
      const visible =
        side === 0 || (Math.abs(index - this.index) === 1 && (side < 0 ? this.page === 0 : this.page === last));
      style.visibility = visible ? "" : "hidden";
      const x = direction * (side - page) * view.width + drag;
      style.transform = view.pages > LAYER_PAGES ? `translate(${x}px)` : `translate3d(${x}px, 0, 0)`;
    }
  }

  /** Makes a character of the current chapter visible. */
  private show(offset: number) {
    const view = this.views.get(this.index);
    if (!view) return;
    if (this.paged) {
      this.page = view.pageOf(offset, this.rtl);
      this.arrange();
      return;
    }
    this.arrange();
    this.order();
    const { host } = this.options;
    const top = offset <= 0 ? view.element.getBoundingClientRect().top : view.rectAt(offset)?.top;
    if (top === undefined) return;
    host.scrollTop += top - host.getBoundingClientRect().top - (offset <= 0 ? 0 : this.line());
    this.placed = host.scrollTop;
    void this.fill();
  }

  /** In scroll mode, the first line starts below the top bar of a phone. */
  private line(): number {
    return this.size * 2;
  }

  // ---- Movement ----

  indexOf(unit: string): number {
    return this.options.detail.units.findIndex((item) => item.unit === unit);
  }

  async goTo(place: Pick<Place, "unit" | "start"> & Partial<Place>, reason: Position["reason"] = "jump") {
    const index = Math.max(0, this.indexOf(place.unit));
    await this.open(index, (view) => locate(view.map.text, { end: place.start, quote: "", ...place }).start, reason);
  }

  private async open(index: number, offset: (view: UnitView) => number, reason: Position["reason"]) {
    const run = ++this.run;
    try {
      const view = await this.view(index);
      if (run !== this.run) return;
      this.reportTurn();
      this.index = index;
      this.ready = true;
      if (this.addLate()) for (const other of this.views.values()) this.measure(other);
      this.anchor = offset(view);
      this.show(this.anchor);
      this.report(reason);
      const { page } = this;
      await this.prepare(() => {
        if (run === this.run && page === this.page) this.bookPages?.restart();
      });
    } catch (error) {
      if (run === this.run && !this.closed) this.options.onError(error);
    }
  }

  /** Turns one page. `animate` is for a finger that already moved the page. */
  async turn(step: 1 | -1, animate = false): Promise<boolean> {
    if (!this.ready) return false;
    const { host } = this.options;
    if (!this.paged) {
      const from = host.scrollTop;
      host.scrollTop += step * (host.clientHeight - this.line() * 2);
      return host.scrollTop !== from;
    }
    this.reportTurn();
    if (step < 0 && this.addLate()) this.relayout();
    const current = this.views.get(this.index);
    if (!current) return false;
    const page = this.page + step;
    if (page >= 0 && page < current.pages) {
      this.page = page;
    } else {
      const index = this.index + step;
      if (!this.options.detail.units[index]) {
        if (animate) this.settle();
        return false;
      }
      const run = ++this.run;
      const next = this.views.get(index) ?? (await this.view(index).catch(this.options.onError));
      if (!next || run !== this.run) return false;
      this.index = index;
      this.page = step > 0 ? 0 : next.pages - 1;
      void this.prepare();
    }
    if (animate) this.settle();
    else this.arrange();
    // The new page is visible first. Then the app finds the text on it.
    this.anchor = -1;
    this.frame = requestAnimationFrame(this.reportTurn);
    return true;
  }

  /**
   * Reports the last page turn, if this did not happen yet. A busy device draws late, so the next turn or a new layout
   * can come first. Without this report, the end of a chapter is missed, or the page goes back to the start of the chapter.
   */
  private reportTurn = () => {
    if (!this.frame) return;
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.report("turn");
  };

  /** Moves the page with a finger. */
  drag(distance: number) {
    if (!this.paged) return;
    const view = this.views.get(this.index);
    const forward = this.rtl ? distance > 0 : distance < 0;
    const edge = forward
      ? this.index === this.options.detail.units.length - 1 && this.page === (view?.pages ?? 1) - 1
      : this.index === 0 && this.page === 0;
    this.arrange(edge ? distance / 4 : distance);
  }

  /**
   * Moves the current page from the finger to its position. A chapter that arrives during the movement does not move:
   * it starts on top of the current page, so its way to its own position would be visible.
   */
  settle() {
    const views = [...this.views.values()];
    const short = views.every((view) => view.pages <= LAYER_PAGES);
    for (const { element } of views) element.classList.toggle("moving", short);
    this.arrange();
    window.setTimeout(() => {
      for (const { element } of views) element.classList.remove("moving");
    }, 220);
  }

  // ---- Scroll mode ----

  private scrolled = () => {
    if (!this.paged && this.ready) requestAnimationFrame(this.afterScroll);
  };

  private afterScroll = () => {
    if (this.closed || this.paged) return;
    const { host } = this.options;
    if (this.atPlaced()) return;
    this.placed = Number.NaN;
    const top = host.getBoundingClientRect().top + this.line();
    for (const [index, view] of this.views) {
      const rect = view.element.getBoundingClientRect();
      if (rect.top <= top && rect.bottom > top) this.index = index;
    }
    this.anchor = -1;
    this.report("turn");
    // Changes above the text move it, so they wait until the page is still.
    clearTimeout(this.idle);
    this.idle = window.setTimeout(() => {
      this.showLate();
      void this.fill();
    }, 200);
    if (host.scrollHeight - host.scrollTop < host.clientHeight * 2.5) void this.fill(true);
  };

  /** In scroll mode, the text that waited comes in when the page is still. The line at the top keeps its position. */
  private showLate() {
    const view = this.views.get(this.index);
    if (this.closed || this.paged || !view) return;
    const { host } = this.options;
    const top = () => view.rectAt(Math.max(0, this.anchor))?.top ?? 0;
    const before = top();
    if (!this.addLate()) return;
    for (const other of this.views.values()) this.measure(other);
    host.scrollTop += top() - before;
    this.placed = host.scrollTop;
  }

  private atPlaced(): boolean {
    return Math.abs(this.options.host.scrollTop - this.placed) < 2;
  }

  /** Keeps enough text above and below the window. */
  private async fill(onlyBelow = false) {
    if (this.filling || this.closed || this.paged) return;
    this.filling = true;
    const { host, detail } = this.options;
    const run = this.run;
    const active = () => run === this.run && !this.closed && !this.paged;
    try {
      let last = this.index;
      while (active() && detail.units[last + 1]) {
        const bottom = this.views.get(last)?.element.getBoundingClientRect().bottom ?? 0;
        if (last > this.index && bottom > host.clientHeight * 3) break;
        last++;
        await this.view(last);
        this.order();
      }
      if (onlyBelow) return;
      let first = this.index;
      while (active() && first > 0) {
        const top = this.views.get(first)?.element.getBoundingClientRect().top ?? 0;
        if (top < -host.clientHeight) break;
        first--;
        const known = this.views.has(first);
        await this.view(first);
        if (!known) this.order();
      }
      if (!active()) return;
      this.keepPosition(() => {
        for (const [index, view] of this.views) {
          if (index >= Math.min(first, this.index - 1) && index <= last) continue;
          view.remove();
          this.late.delete(view);
          this.views.delete(index);
        }
      });
    } catch {
      // The next scroll tries again.
    } finally {
      this.filling = false;
    }
  }

  /** Sorts the chapters on the page in reading order. */
  private order() {
    const { sheet } = this;
    const sorted = [...this.views.values()].sort((a, b) => a.index - b.index);
    if (sorted.every((view, index) => sheet.children[index] === view.element)) return;
    this.keepPosition(() => sheet.append(...sorted.map((view) => view.element)));
  }

  private keepPosition(change: () => void) {
    const { host } = this.options;
    const view = this.views.get(this.index);
    const scroll = host.scrollTop;
    const placed = this.atPlaced();
    const top = view ? view.element.getBoundingClientRect().top : 0;
    change();
    if (!view) return;
    const moved = view.element.getBoundingClientRect().top - top;
    if (Math.abs(moved) > 0.5) host.scrollTop = host.scrollTop + moved;
    else if (host.scrollTop !== scroll) host.scrollTop = scroll;
    if (placed) this.placed = host.scrollTop;
  }

  // ---- What the reader sees ----

  private report(reason: Position["reason"]) {
    const view = this.views.get(this.index);
    if (!view || this.closed) return;
    const { host, detail } = this.options;
    const frame = host.getBoundingClientRect();
    const length = view.map.text.length;
    let start: number;
    let end: number;
    let atEnd: boolean;
    let { page } = this;
    let { pages } = view;
    if (this.paged) {
      start = view.pageStart(page, this.rtl);
      end = view.pageStart(page + 1, this.rtl);
      atEnd = page === pages - 1;
    } else {
      const rect = view.element.getBoundingClientRect();
      start = rect.top >= frame.top ? 0 : view.offsetBelow(frame.top + this.line() / 2);
      end = rect.bottom <= frame.bottom + 1 ? length : view.offsetBelow(frame.bottom);
      atEnd = rect.bottom <= frame.bottom + this.line() * 2;
      pages = Math.max(1, Math.ceil(rect.height / frame.height));
      page = Math.min(pages - 1, Math.max(0, Math.floor((frame.top - rect.top) / frame.height)));
    }
    if (reason !== "layout" && this.anchor < 0) this.anchor = start;
    const isLast = this.index === detail.units.length - 1;
    const progress = isLast && atEnd ? 1 : ((this.before[this.index] ?? 0) + start) / this.total;
    const inBook = this.bookPages?.at(this.index, page);
    const position = { index: this.index, start, end: Math.max(start, end), page, pages, ...inBook, progress, atEnd, reason };
    const key = JSON.stringify(position);
    if (key === this.reported) return;
    this.reported = key;
    this.options.onMove(position);
  }

  /**
   * The place that stays visible when the layout changes. It is not known for a moment after the user turned the page.
   * An open panel changes the first character of the page, but not this place.
   */
  held(): Place | undefined {
    return this.anchor < 0 ? undefined : this.place(this.anchor);
  }

  /** The pictures on the current page cover at least a third of the window. */
  hasLargePicture(): boolean {
    const view = this.views.get(this.index);
    if (!view || !this.paged) return false;
    const frame = this.sheet.getBoundingClientRect();
    let area = 0;
    for (const picture of view.content.querySelectorAll("img, svg")) {
      const { left, right, top, bottom } = picture.getBoundingClientRect();
      const width = Math.min(right, frame.right) - Math.max(left, frame.left);
      const height = Math.min(bottom, frame.bottom) - Math.max(top, frame.top);
      area += Math.max(0, width) * Math.max(0, height);
    }
    return area * 3 >= frame.width * frame.height;
  }

  /** The place of the first visible character. */
  place(start: number, end = start): Place | undefined {
    const view = this.views.get(this.index);
    return view?.map.place(view.unit, start, end);
  }

  /** The text of the page on the screen. */
  pageText({ start, end }: Pick<Position, "start" | "end">): string {
    return this.views.get(this.index)?.map.text.slice(start, end) ?? "";
  }

  /** The box of the first character of a place, if it is on the page. */
  boxOf(place: Place): DOMRect | undefined {
    const view = this.views.get(this.indexOf(place.unit));
    const box = view?.rectAt(locate(view.map.text, place).start);
    const frame = this.frameBox();
    const visible =
      box && box.right > frame.left && box.left < frame.right && box.bottom > frame.top && box.top < frame.bottom;
    return visible ? box : undefined;
  }

  /** A paragraph on the page has its translation, visible or not. */
  hasTranslation(): boolean {
    const frame = (this.paged ? this.sheet : this.options.host).getBoundingClientRect();
    return this.visibleViews().some((view) =>
      [...view.content.querySelectorAll(".reader-translate")].some((sign) =>
        // A paragraph has one box for each page that it is on.
        [...(sign.parentElement?.getClientRects() ?? [])].some(
          (box) => box.right > frame.left && box.left < frame.right && box.bottom > frame.top && box.top < frame.bottom,
        ),
      ),
    );
  }

  setMarks(marks: Mark[]) {
    this.marks = marks;
    for (const view of this.views.values()) view.setMarks(marks);
  }

  marksAt(x: number, y: number): Mark[] {
    return this.visibleViews().flatMap((view) => view.marksAt(x, y));
  }

  private visibleViews(): UnitView[] {
    return [...this.views.values()].filter((view) => (this.paged ? view.index === this.index : true));
  }

  /** Where a menu for a part of the text goes: above its first visible line or below its last one. */
  anchorOf(place: Place): Anchor | undefined {
    const view = this.views.get(this.indexOf(place.unit));
    if (!view) return undefined;
    const { start, end } = locate(view.map.text, place);
    const origin = view.content.getBoundingClientRect();
    const frame = this.frameBox();
    const boxes = view
      .boxesOf(start, Math.max(end, start + 1))
      .map(({ left, right, top, bottom }) => ({
        left: left + origin.left,
        right: right + origin.left,
        top: top + origin.top,
        bottom: bottom + origin.top,
      }))
      // The selection can start on the page before. That page is next to the window.
      .filter((box) => box.right > frame.left + 1 && box.left < frame.right - 1 && box.bottom > frame.top && box.top < frame.bottom);
    const [first, last] = [boxes[0], boxes[boxes.length - 1]];
    return first && last && { top: first.top, bottom: last.bottom, above: (first.left + first.right) / 2, below: (last.left + last.right) / 2 };
  }

  private frameBox(): DOMRect {
    return (this.paged ? this.sheet : this.options.host).getBoundingClientRect();
  }

  // ---- The selection of a finger ----

  private touched?: { view: UnitView; start: number; end: number };

  /** The user selected text with a finger. */
  get selecting(): boolean {
    return this.touched !== undefined;
  }

  select(view?: UnitView, start = 0, end = 0) {
    if (this.touched && this.touched.view !== view) this.touched.view.select();
    this.touched = view && { view, start, end };
    view?.select(this.touched);
  }

  /** The visible text of a chapter. */
  private visibleText(view: UnitView): TouchText {
    const frame = this.frameBox();
    const [start, end] = this.paged
      ? [view.pageStart(this.page, this.rtl), view.pageStart(this.page + 1, this.rtl)]
      : [view.offsetBelow(frame.top), view.offsetBelow(frame.bottom)];
    const columns = Number(this.options.host.style.getPropertyValue("--page-columns")) || 1;
    const column = (x: number) => Math.max(0, Math.min(columns - 1, Math.floor(((x - frame.left) / frame.width) * columns)));
    const all = view.letters(start, end);
    const pages = Array.from({ length: columns }, (_, index) => all.filter(({ left, right }) => column((left + right) / 2) === index));
    return {
      text: view.map.text,
      font: getComputedStyle(view.content).fontFamily,
      // An empty page, for example after the end of a chapter, belongs to the other page.
      lettersAt: (x) => (pages[column(x)]?.length ? (pages[column(x)] as Letter[]) : all),
      paragraphAt: (offset) => paragraphAt(view.map, offset),
      select: (from, to) => this.select(view, from, to),
    };
  }

  textAt(y: number): TouchText | undefined {
    const view = this.visibleViews().find((item) => {
      const { top, bottom } = item.element.getBoundingClientRect();
      return top <= y && bottom > y;
    });
    return view && this.visibleText(view);
  }

  selectedText(): (TouchText & { start: number; end: number }) | undefined {
    if (!this.touched) return undefined;
    const { view, start, end } = this.touched;
    return { ...this.visibleText(view), start, end };
  }

  /** The next page, if the selection of a finger can continue there: it has the last word of this page. */
  private nextPart(): { view: UnitView; start: number; from: number; to: number } | undefined {
    if (!this.paged || !this.touched) return undefined;
    const { view, start, end } = this.touched;
    // A place belongs to one chapter.
    if (view.index !== this.index || this.page + 1 >= view.pages) return undefined;
    const [from, to] = [view.pageStart(this.page + 1, this.rtl), view.pageStart(this.page + 2, this.rtl)];
    const hasWord = (low: number, high: number) => /[\p{L}\p{N}]/u.test(view.map.text.slice(low, high));
    // A page with only a picture has no text for the end of the selection.
    return hasWord(end, from) || !hasWord(from, to) ? undefined : { view, start, from, to };
  }

  /** The selection of a finger can continue on the next page. */
  get continues(): boolean {
    return this.nextPart() !== undefined;
  }

  /** Turns the page and moves the end of the selection to the end of the first sentence there. */
  continueSelection(): boolean {
    const next = this.nextPart();
    if (!next) return false;
    // Inside a chapter, the page turns before `turn` returns. The report closes the menu, so it must come before the new selection.
    void this.turn(1);
    this.reportTurn();
    this.select(next.view, next.start, sentenceEnd(next.view.map, next.from, next.to));
    return true;
  }

  /** Reads the text that a finger or the mouse selected. Returns nothing when the selection is not in the book. */
  selection(): { place: Place; copy: string } | undefined {
    if (this.touched) {
      const { view, start, end } = this.touched;
      const place = this.trimmed(view, start, end);
      return place && { place, copy: view.textOf(place.start, place.end) };
    }
    const selection = document.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return undefined;
    const range = selection.getRangeAt(0);
    const view = this.visibleViews().find((item) => item.content.contains(range.startContainer));
    if (!view) return undefined;
    // A selection can end in another chapter in scroll mode. A place belongs to one chapter.
    const end = view.content.contains(range.endContainer)
      ? view.map.offsetOf(range.endContainer, range.endOffset)
      : view.map.text.length;
    const place = this.trimmed(view, view.map.offsetOf(range.startContainer, range.startOffset), end);
    return place && { place, copy: selection.toString() };
  }

  /** A place without the space at its two ends. */
  private trimmed(view: UnitView, start: number, end: number): Place | undefined {
    const { text } = view.map;
    while (start < end && /\s/.test(text.charAt(start))) start++;
    while (end > start && /\s/.test(text.charAt(end - 1))) end--;
    return start < end ? view.map.place(view.unit, start, end) : undefined;
  }
}
