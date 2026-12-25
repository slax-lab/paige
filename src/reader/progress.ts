import { useEffect, useRef } from "react";
import { call } from "../api";
import type { Pack, Place } from "../commands";
import type { Position } from "./engine";

/** A longer time without a page turn is a break. */
const MAX_PAUSE = 180;

/** Counts the seconds between page turns while the window is visible. */
export class ReadingTime {
  private last = performance.now();
  private seconds = 0;

  tick(reading = true) {
    const now = performance.now();
    if (reading) this.seconds += Math.min(MAX_PAUSE, (now - this.last) / 1000);
    this.last = now;
  }

  take(): number {
    const whole = Math.floor(this.seconds);
    this.seconds -= whole;
    return whole;
  }
}

/** Saves the place shortly after the last page turn, and immediately when the app goes to the background. */
export function useSavePlace(bookId: string) {
  const state = useRef<{ time: ReadingTime; timer?: number; next?: { place: Place; progress: number } }>(null);
  state.current ??= { time: new ReadingTime() };
  const saver = state.current;

  const flush = () => {
    clearTimeout(saver.timer);
    const { next } = saver;
    if (!next) return;
    saver.next = undefined;
    // The next page turn saves again, so an error here needs no message.
    call("book.savePlace", { id: bookId, ...next, seconds: saver.time.take() }).catch(() => undefined);
  };

  useEffect(() => {
    const change = () => {
      saver.time.tick(document.visibilityState === "hidden");
      if (document.visibilityState === "hidden") flush();
    };
    document.addEventListener("visibilitychange", change);
    window.addEventListener("pagehide", flush);
    return () => {
      document.removeEventListener("visibilitychange", change);
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [bookId]);

  return (place: Place, progress: number) => {
    saver.time.tick();
    saver.next = { place, progress };
    clearTimeout(saver.timer);
    saver.timer = window.setTimeout(flush, 800);
  };
}

/**
 * Tells the learning module when the reader finishes a chapter.
 * The chapter comes from the content pack. In a book without a pack, each unit is a chapter.
 */
export class ChapterEnds {
  private readonly done = new Set<string>();
  private last?: Position;

  constructor(
    private readonly bookId: string,
    private readonly units: string[],
    private readonly pack: Pack | null,
    /** Only for a chapter of a content pack. */
    private readonly onFinish: (unit: string) => void = () => {},
  ) {}

  move(position: Position) {
    const before = this.last;
    this.last = position;
    // A jump to the last page is not reading.
    if (position.reason !== "turn") return;
    if (position.atEnd && position.index === before?.index) this.finish(position.index);
    // A chapter with one page ends when the reader turns to the next one.
    else if (before?.atEnd && position.index === before.index + 1) this.finish(before.index);
    if (position.atEnd && position.index === this.units.length - 1) this.finish(position.index);
  }

  private finish(index: number) {
    const unit = this.units[index] ?? "";
    const chapter = this.pack?.chapters.find((item) => item.units[item.units.length - 1] === unit);
    // The cover and the contents page of a book with a pack are not chapters.
    if (this.pack && !chapter) return;
    const chapterId = chapter?.id ?? unit;
    if (this.done.has(chapterId)) return;
    this.done.add(chapterId);
    if (chapter) this.onFinish(unit);
    call("learn.readChapter", { bookId: this.bookId, chapterId }).catch(() => this.done.delete(chapterId));
  }
}
