import { expect, test } from "vitest";
import { level, moveDay, weekStart } from "./ReadingTime";
import { texts } from "./text";

test("a week starts on Monday, also at the end of a year", () => {
  expect(weekStart("2026-12-28")).toBe("2026-12-28");
  expect(weekStart("2027-01-03")).toBe("2026-12-28");
  expect(weekStart("2027-01-04")).toBe("2027-01-04");
  expect(moveDay("2028-02-28", 1)).toBe("2028-02-29");
  // The clock changes on this day in many countries.
  expect(moveDay("2026-03-29", 1)).toBe("2026-03-30");
});

test("the color has fixed steps", () => {
  expect([0, 1, 899, 900, 1800, 3599, 3600, 9999].map(level)).toEqual([0, 1, 1, 2, 3, 3, 4, 4]);
});

test("a duration is short", () => {
  const { zh, en } = { zh: texts.zh.duration, en: texts.en.duration };
  expect([0, 30, 60, 3599, 3600, 11_460].map(zh)).toEqual([
    "0 分钟", "不到 1 分钟", "1 分钟", "59 分钟", "1 小时", "3 小时 11 分钟",
  ]);
  expect([0, 30, 60, 3600, 11_460].map(en)).toEqual(["0 min", "under 1 min", "1 min", "1 h", "3 h 11 min"]);
});
