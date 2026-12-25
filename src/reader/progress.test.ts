import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { call } from "../api";
import { useSavePlace } from "./progress";

vi.mock("../api", () => ({ call: vi.fn(() => Promise.resolve(null)) }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(call).mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

test("a page turn saves its place at once, and a quick series of turns saves only the first and the last one", () => {
  const place = (start: number) => ({ unit: "a", start, end: start, quote: "" });
  const saved = () => vi.mocked(call).mock.calls.map(([, args]) => (args as { place: { start: number } }).place.start);
  const { result, unmount } = renderHook(() => useSavePlace("b1"));

  // Another device can read on during a delay. Then the late save of an old turn would replace the newer place.
  result.current.save(place(1), 0.1);
  expect(saved()).toEqual([1]);
  vi.advanceTimersByTime(5000);
  expect(saved()).toEqual([1]);

  for (const start of [2, 3, 4, 5]) {
    result.current.save(place(start), 0.2);
    vi.advanceTimersByTime(300);
  }
  expect(saved()).toEqual([1, 2]);
  vi.advanceTimersByTime(800);
  expect(saved()).toEqual([1, 2, 5]);

  // The book closes during a series.
  result.current.save(place(6), 0.3);
  result.current.save(place(7), 0.3);
  unmount();
  expect(saved()).toEqual([1, 2, 5, 6, 7]);
});

test("an old place of this device stays its own until the core has a newer one", async () => {
  const place = (start: number) => ({ unit: "a", start, end: start, quote: "" });
  const { result, unmount } = renderHook(() => useSavePlace("b1"));
  result.current.save(place(1), 0.1);
  await vi.advanceTimersByTimeAsync(1000);

  // The core is slow or fails, so it still has the first place.
  vi.mocked(call).mockImplementation(() => new Promise((_, reject) => setTimeout(reject, 100)));
  for (const start of [2, 3, 4]) {
    result.current.save(place(start), 0.2);
    await vi.advanceTimersByTimeAsync(1000);
  }
  expect(result.current.isOwn(place(1))).toBe(true);
  expect(result.current.isOwn(place(9))).toBe(false);

  // After that, another device can go back to the first place, and this is news.
  vi.mocked(call).mockImplementation(() => Promise.resolve(null));
  for (const start of [5, 6]) {
    result.current.save(place(start), 0.3);
    await vi.advanceTimersByTimeAsync(1000);
  }
  expect(result.current.isOwn(place(1))).toBe(false);
  expect(result.current.isOwn(place(6))).toBe(true);
  unmount();
});
