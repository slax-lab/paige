import { expect, test } from "vitest";
import { readLines, SHOWN } from "./lines";
import { places } from "./report";
import { fileName } from "./share";

const line = (index: number, level = "INFO") => `2026-12-26T08:30:00.000Z ${level} line ${index}`;

test("the newest line comes first, and the filter keeps only errors", () => {
  const log = `${line(1)}\n${line(2, "ERROR")}\nbroken\n${line(3)}\n`;
  expect(readLines(log, false).map(({ text }) => text)).toEqual(["line 3", "line 2", "line 1"]);
  expect(readLines(log, true).map(({ text }) => text)).toEqual(["line 2"]);
  expect(readLines("", false)).toEqual([]);
});

test("a long log shows only its end, and the filter still finds an old error", () => {
  const log = [line(0, "ERROR"), ...Array.from({ length: 2000 }, (_, index) => line(index + 1))].join("\n");
  expect(readLines(log, false)).toHaveLength(SHOWN);
  expect(readLines(log, true).map(({ text }) => text)).toEqual(["line 0"]);
});

test("only the places of a stack enter the log", () => {
  const stack = `TypeError: "私人文字"\n    at open (tauri://localhost/assets/index-a1.js:1:200)\nshow@http://127.0.0.1/src/App.tsx:3:4`;
  expect(places(stack)).toEqual(["index-a1.js:1:200", "App.tsx:3:4"]);
  expect(places()).toEqual([]);
});

test("the name of the file has the local time", () => {
  expect(fileName(new Date(2026, 0, 2, 3, 4, 5))).toBe("20260102-030405-paige-log.txt");
});
