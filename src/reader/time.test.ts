import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ReadingClock, readingSeconds } from "./time";

const MINUTE = 60_000;
/** One page takes 40 seconds, so its limit is 2 minutes. */
const PAGE = 40;

let counted = 0;
let clock: ReadingClock;
const wait = (ms: number) => vi.advanceTimersByTime(ms);

beforeEach(() => {
  vi.useFakeTimers();
  counted = 0;
  clock = new ReadingClock(
    (seconds) => (counted += seconds),
    () => PAGE,
  );
});
afterEach(() => vi.useRealTimers());

test("the time before a page turn counts", () => {
  wait(70_000);
  expect(counted).toBe(0);
  clock.settle(true);
  expect(counted).toBeCloseTo(70);
});

test("a book that is only open gets no time, also after some taps", () => {
  wait(MINUTE);
  clock.settle(false);
  wait(MINUTE);
  clock.settle(false);
  clock.close();
  expect(counted).toBe(0);
});

test("the taps before the first page turn count together with it", () => {
  wait(30_000);
  clock.settle(false);
  wait(30_000);
  clock.settle(true);
  expect(counted).toBeCloseTo(60);
});

test("after a long break only the usual time of the page counts", () => {
  wait(60 * MINUTE);
  clock.settle(true);
  expect(counted).toBeCloseTo(PAGE);
  // The limit itself is still reading.
  wait(3 * PAGE * 1000);
  clock.settle(true);
  expect(counted).toBeCloseTo(4 * PAGE);
});

test("the time in the background does not count, and the time before and after it does", () => {
  wait(20_000);
  clock.hide();
  clock.hide();
  wait(60 * MINUTE);
  clock.show();
  clock.show();
  wait(10_000);
  clock.settle(true);
  expect(counted).toBeCloseTo(30);
});

test("the last page counts when the reader closes the book", () => {
  wait(10_000);
  clock.settle(true);
  wait(20_000);
  clock.close();
  expect(counted).toBeCloseTo(30);
});

test("the limit is at least 1 minute and at most 10 minutes", () => {
  let usual = 0;
  const other = new ReadingClock(
    (seconds) => (counted += seconds),
    () => usual,
  );
  // A picture has no text. One minute with it is not a break, but nobody knows about more.
  wait(MINUTE);
  other.settle(true);
  expect(counted).toBeCloseTo(60);
  wait(MINUTE + 1000);
  other.settle(true);
  expect(counted).toBeCloseTo(60);
  usual = 3600;
  wait(60 * MINUTE);
  other.settle(true);
  expect(counted).toBeCloseTo(660);
});

test("the usual time depends on the text", () => {
  expect(readingSeconds("word ".repeat(238))).toBeCloseTo(60);
  expect(readingSeconds("don’t stop")).toBeCloseTo((2 / 238) * 60);
  expect(readingSeconds("读".repeat(300))).toBeCloseTo(60);
  expect(readingSeconds(`${"读".repeat(150)}，${"word ".repeat(119)}`)).toBeCloseTo(60);
  expect(readingSeconds(" 。…\n")).toBe(0);
});
