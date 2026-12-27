import { expect, test } from "vitest";
import type { Highlight, Question } from "../commands";
import { byDay, isNoted } from "./dayLog";

const place = { unit: "a", start: 0, end: 1, quote: "雨" };
const highlight = (id: string, time: Date): Highlight => ({
  id, bookId: "b", place, color: "yellow", note: "", createdAt: time.getTime(),
});
const question = (id: string, time: Date): Question => ({
  id, bookId: "", question: "?", answer: "!", status: "done", createdAt: time.getTime(),
});

test("a note and a question before five in the morning belong to the day before", () => {
  const early = new Date(2026, 1, 1, 4, 59);
  const late = new Date(2026, 1, 1, 5, 0);
  const days = byDay([highlight("h1", early), highlight("h2", late)], [question("q2", late), question("q1", early)]);
  expect([...days.keys()].sort()).toEqual(["2026-01-31", "2026-02-01"]);
  expect(days.get("2026-01-31")?.highlights.map(({ id }) => id)).toEqual(["h1"]);
  expect(days.get("2026-01-31")?.questions.map(({ id }) => id)).toEqual(["q1"]);
  expect(days.get("2026-02-01")?.questions.map(({ id }) => id)).toEqual(["q2"]);
});

test("the message of a day belongs to the date in its ID", () => {
  const days = byDay([], [question("daily/2026-01-31", new Date(2026, 1, 1, 9, 0))]);
  expect([...days.keys()]).toEqual(["2026-01-31"]);
  // The user did nothing on this day.
  expect(isNoted(days.get("2026-01-31"))).toBe(false);
  expect(isNoted(byDay([], [question("q", new Date(2026, 0, 31, 9))]).get("2026-01-31"))).toBe(true);
});
