import { useEffect, useRef } from "react";
import { call } from "../api";
import { dayOf } from "../learn";

/** Brysbaert 2019: adults read 238 English words in a minute. */
const WORDS = 238;
/** An estimate. The limit below is 3 times higher, so slow readers do not lose time. */
const HAN = 300;
/** The limits in seconds for the time between two actions. */
const SHORTEST_LIMIT = 60;
const LONGEST_LIMIT = 600;
/** The time in seconds that waits before a save. A stop of the app loses at most this. */
const SAVE_AFTER = 30;

/** The usual time to read a text, in seconds. */
export function readingSeconds(text: string): number {
  const han = text.match(/\p{Script=Han}/gu)?.length ?? 0;
  const words = text.replace(/\p{Script=Han}/gu, " ").match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}'’\u00ad-]*/gu)?.length ?? 0;
  return (han / HAN + words / WORDS) * 60;
}

/**
 * Counts time only after an action proves that the user was there. An open book without an action gets no time.
 * After a gap that is much longer than the text needs, the user was away, and only the usual time of the text counts.
 */
export class ReadingClock {
  /** The visible time since the last action, without the time since `since`. */
  private waiting = 0;
  /** Not set while the app is in the background. */
  private since: number | undefined = performance.now();
  /** The time of taps before the first sign of reading. It counts together with that sign. */
  private held = 0;
  private started = false;

  constructor(
    private readonly count: (seconds: number) => void,
    /** The usual time in seconds for the text on the screen. */
    private readonly usual: () => number,
  ) {}

  hide() {
    if (this.since !== undefined) this.waiting += performance.now() - this.since;
    this.since = undefined;
  }

  show() {
    this.since ??= performance.now();
  }

  /** The user did something. `reading`: a page turn, a selection, a question. Without it, only a tap or a key. */
  settle(reading: boolean) {
    const now = performance.now();
    const gap = (this.waiting + (this.since === undefined ? 0 : now - this.since)) / 1000;
    this.waiting = 0;
    if (this.since !== undefined) this.since = now;
    this.held += this.cut(gap);
    this.started ||= reading;
    if (!this.started) return;
    this.count(this.held);
    this.held = 0;
  }

  /** The way out of the book is an action, but no sign of reading. */
  close() {
    this.settle(false);
  }

  private cut(gap: number): number {
    // The text is not necessary for a short gap. This runs for each key.
    if (gap <= SHORTEST_LIMIT) return gap;
    const usual = Math.min(LONGEST_LIMIT, this.usual());
    return gap <= Math.min(LONGEST_LIMIT, Math.max(SHORTEST_LIMIT, 3 * usual)) ? gap : usual;
  }
}

/** The text of the open panel that is on the screen now. */
function panelText(): string {
  const body = document.querySelector(".reader-panel-body");
  if (!body) return "";
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  const range = document.createRange();
  // On a phone the body scrolls, and on a wide window a part of it. The panel is the frame of both.
  const frame = body.getBoundingClientRect();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    range.selectNodeContents(node);
    const box = range.getBoundingClientRect();
    if (box.height && box.bottom > frame.top && box.top < frame.bottom) parts.push((node as Text).data);
  }
  return parts.join(" ");
}

/** Counts the reading time of an open book and saves it by day. */
export function useReadingTime(bookId: string) {
  /** The usual time for the page on the screen. */
  const page = useRef(0);
  const clock = useRef<ReadingClock>(null);

  useEffect(() => {
    let date = dayOf(Date.now());
    let seconds = 0;
    const save = () => {
      const whole = Math.floor(seconds);
      if (!whole) return;
      seconds -= whole;
      // The log has the error. A deleted book gets no time.
      call("reading.add", { date, bookId, seconds: whole }).catch(() => undefined);
    };
    const counter = new ReadingClock(
      (more) => {
        const today = dayOf(Date.now());
        if (today !== date) {
          save();
          date = today;
        }
        seconds += more;
        if (seconds >= SAVE_AFTER) save();
      },
      () => page.current + readingSeconds(panelText()),
    );
    clock.current = counter;
    if (document.visibilityState === "hidden") counter.hide();

    const change = () => {
      if (document.visibilityState === "visible") return counter.show();
      counter.hide();
      save();
    };
    // The exercises and the questions are in a panel, so its use is a sign of reading.
    const press = (event: Event) =>
      counter.settle(event.target instanceof Element && event.target.closest(".reader-panel") !== null);
    const key = () => counter.settle(false);
    const type = () => counter.settle(true);
    const options = { capture: true, passive: true };
    document.addEventListener("visibilitychange", change);
    window.addEventListener("pagehide", save);
    window.addEventListener("pointerdown", press, options);
    window.addEventListener("wheel", press, options);
    window.addEventListener("keydown", key, options);
    window.addEventListener("input", type, options);
    return () => {
      document.removeEventListener("visibilitychange", change);
      window.removeEventListener("pagehide", save);
      window.removeEventListener("pointerdown", press, options);
      window.removeEventListener("wheel", press, options);
      window.removeEventListener("keydown", key, options);
      window.removeEventListener("input", type, options);
      counter.close();
      save();
      clock.current = null;
    };
  }, [bookId]);

  return {
    /** A sign of reading. Call it while the old page is still the current one. */
    read: () => clock.current?.settle(true),
    show: (text: string) => {
      page.current = readingSeconds(text);
    },
  };
}
