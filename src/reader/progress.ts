import { useEffect, useRef } from "react";
import { call } from "../api";
import type { Pack, Place } from "../commands";
import type { Position } from "./engine";

/** A longer time without a page turn is a break. */
const MAX_PAUSE = 180;

export const samePlace = (a: Place | undefined, b: Place) => a?.unit === b.unit && a.start === b.start;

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

interface Saver {
  time: ReadingTime;
  /** Runs after each page turn. While it runs, the next turn belongs to the same quick series. */
  timer?: number;
  next?: { place: Place; progress: number };
  /**
   * The places of this device that the core can still have: the last one that it confirmed, and all after it.
   * An answer of the core can be older than the last confirmation, so the place before it stays too.
   */
  sent: Place[];
}

/**
 * Saves the place at once after a page turn. In a quick series of turns, it saves the first and the last one.
 * A late save would be newer than the place of another device that the user read after this turn, and would replace it.
 */
export function useSavePlace(bookId: string) {
  const state = useRef<Saver>(null);
  state.current ??= { time: new ReadingTime(), sent: [] };
  const saver = state.current;

  const flush = () => {
    const { next } = saver;
    if (!next) return;
    saver.next = undefined;
    saver.sent.push(next.place);
    call("book.savePlace", { id: bookId, ...next, seconds: saver.time.take() }).then(
      () => saver.sent.splice(0, saver.sent.indexOf(next.place) - 1),
      // The next page turn saves again, so an error here needs no message.
      () => undefined,
    );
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
      clearTimeout(saver.timer);
      saver.timer = undefined;
      flush();
    };
  }, [bookId]);

  const save = (place: Place, progress: number) => {
    saver.time.tick();
    saver.next = { place, progress };
    if (saver.timer === undefined) flush();
    clearTimeout(saver.timer);
    saver.timer = window.setTimeout(() => {
      saver.timer = undefined;
      flush();
    }, 800);
  };
  const isOwn = (place: Place) => saver.sent.some((sent) => samePlace(sent, place));
  return { save, isOwn };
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
  /** The units that ended before the content pack was known. */
  private early: number[] = [];

  constructor(
    private readonly bookId: string,
    private readonly units: string[],
    /** `null`: the book has no pack. Not set: not known yet. */
    private pack?: Pack | null,
  ) {}

  setPack(pack: Pack | null) {
    this.pack = pack;
    for (const index of this.early.splice(0)) this.finish(index);
  }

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
    if (this.pack === undefined) {
      this.early.push(index);
      return;
    }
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
