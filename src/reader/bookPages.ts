/**
 * The page number in the whole book. The app lays out only the chapters around the page, so the other chapters
 * count by the length of their text. All chapters must have the same page size and text size.
 */
export class BookPages {
  private readonly counts = new Map<number, number>();
  private index = -1;
  /** The pages before the current chapter. */
  private before = 0;

  /** `lengths` are the characters of each chapter. `guess` is the characters on a page, until a chapter is measured. */
  constructor(
    private readonly lengths: number[],
    private readonly guess: number,
  ) {}

  measured(index: number, pages: number) {
    this.counts.set(index, pages);
  }

  /** The next answer uses the newest estimate and does not continue from the last one. */
  restart() {
    this.index = -1;
  }

  /** `page` and `bookPage` start at 0. */
  at(index: number, page: number): { bookPage: number; bookPages: number } {
    const size = this.pageSize();
    const count = (chapter: number) =>
      this.counts.get(chapter) ?? Math.max(1, Math.round((this.lengths[chapter] ?? 0) / size));
    const sum = (from: number, to: number) => {
      let pages = 0;
      for (let chapter = from; chapter < to; chapter++) pages += count(chapter);
      return pages;
    };
    // From one chapter to the next, the number continues. A better estimate must not make it jump.
    if (this.index >= 0 && index === this.index + 1) this.before += count(this.index);
    else if (this.index >= 0 && index === this.index - 1) this.before -= count(index);
    else if (index !== this.index) this.before = sum(0, index);
    // Each chapter before this one has at least one page. Without space for them, the estimate was too low.
    if (this.before < index) this.before = sum(0, index);
    // The book starts at its first page.
    if (index === 0) this.before = 0;
    this.index = index;
    return { bookPage: this.before + page, bookPages: this.before + sum(index, this.lengths.length) };
  }

  /** The characters on a page. */
  private pageSize(): number {
    let characters = 0;
    let pages = 0;
    for (const [index, count] of this.counts) {
      // One page can be almost empty, such as a cover, so it does not show how much text a page has.
      if (count < 2) continue;
      characters += this.lengths[index] ?? 0;
      // The last page is half full on average.
      pages += count - 0.5;
    }
    // The short lines of a contents page say little about the book, so the guess fills up the first ten pages.
    const missing = Math.max(0, 10 * this.guess - characters);
    return (characters + missing) / (pages + missing / this.guess);
  }
}
