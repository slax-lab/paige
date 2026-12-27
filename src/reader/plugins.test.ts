import { expect, test } from "vitest";
import type { PluginItem } from "../commands";
import { entries, known } from "./plugins";

const item = (unit: string, start: number, title = "", text = `${unit}${start}`): PluginItem => ({
  pluginId: "me.words",
  place: { unit, start, end: start + 1, quote: "a" },
  title,
  text,
});
const texts = (items: PluginItem[]) => items.map(({ text }) => text);

test("a list ends at the end of the page", () => {
  const items = [item("c", 0), item("b", 90), item("b", 50), item("a", 7), item("gone", 0)];
  const units = ["a", "b", "c"];
  expect(texts(known(items, units, { index: 1, end: 90 }))).toEqual(["a7", "b50"]);
  expect(texts(known(items, units, { index: 1, end: 91 }))).toEqual(["a7", "b50", "b90"]);
  expect(texts(known(items, units, { index: 0, end: 7 }))).toEqual([]);
});

test("a title has one entry, and the latest one comes first", () => {
  const groups = entries([item("a", 1, "Alice"), item("a", 2, "Bob"), item("a", 3), item("a", 4, "Alice"), item("a", 5)]);
  expect(groups.map(texts)).toEqual([["a5"], ["a1", "a4"], ["a3"], ["a2"]]);
});
