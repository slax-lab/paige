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
  /** The unit whose end the reader reached without its text: after a jump, or from the next unit. */
  private skipped?: number;

  constructor(
    private readonly bookId: string,
    private readonly units: string[],
    private readonly pack: Pack | null,
  ) {}

  move(position: Position) {
    const before = this.last;
    this.last = position;
    const { index, reason, atEnd, start } = position;
    if (reason === "layout") return;
    const jumped = reason === "jump" || reason === "open";
    const skipped = this.skipped;
    const backwards = before !== undefined && (index < before.index || (index === before.index && start < before.start));
    if (jumped || index !== before?.index || backwards) {
      this.skipped = atEnd && start > 0 && (jumped || backwards) ? index : undefined;
    }
    if (jumped) return;
    // A chapter with one page ends when the reader turns to the next one.
    if (before?.atEnd && index === before.index + 1 && before.index !== skipped) this.finish(before.index);
    if (atEnd && index === before?.index && index !== this.skipped) this.finish(index);
    if (atEnd && index === this.units.length - 1 && index !== this.skipped) this.finish(index);
  }

  private finish(index: number) {
    const unit = this.units[index] ?? "";
    const chapter = this.pack?.chapters.find((item) => item.units[item.units.length - 1] === unit);
    // The cover and the contents page of a book with a pack are not chapters.
    if (this.pack && !chapter) return;
    const chapterId = chapter?.id ?? unit;
    if (this.done.has(chapterId)) return;
    this.done.add(chapterId);
    call("learn.readChapter", { bookId: this.bookId, chapterId }).catch(() => this.done.delete(chapterId));
  }
}
