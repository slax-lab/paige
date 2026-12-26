import { expect, test } from "vitest";
import { type LayoutInput, pageLayout } from "./pageLayout";

const layout = (input: Partial<LayoutInput>) =>
  pageLayout({ width: 1728, height: 1080, size: 19, margin: 24, paged: true, onePage: false, ...input });
/** The width of the text of one page. */
const text = (input: Partial<LayoutInput>) => {
  const { width, columns, side } = layout(input);
  return width / columns - 2 * side;
};

test("a wide window shows two pages, and other windows show one", () => {
  expect(layout({}).columns).toBe(2);
  expect(layout({ width: 1236 }).columns).toBe(2);
  expect(layout({ width: 1235 }).columns).toBe(1);
  expect(layout({ width: 390, height: 844 }).columns).toBe(1);
  // Larger text needs a wider window.
  expect(layout({ size: 32 }).columns).toBe(1);
  // A high window has space for many lines on one page.
  expect(layout({ width: 1440, height: 2560 }).columns).toBe(1);
  expect(layout({ paged: false }).columns).toBe(1);
  expect(layout({ onePage: true }).columns).toBe(1);
});

test("a very wide window does not make the lines longer or move the two pages apart", () => {
  expect(layout({ width: 3440, height: 1440 })).toEqual(layout({ width: 2560, height: 1440 }));
  expect(text({ width: 3440, height: 1440 })).toBe(38 * 19);
  expect(text({ width: 3440, height: 1440, onePage: true })).toBeCloseTo(38 * 19, -1);
});

test("the margin changes the width of the text in each window", () => {
  for (const input of [{}, { width: 1280 }, { onePage: true }, { paged: false }, { width: 390, height: 844 }]) {
    const widths = [12, 24, 36, 48, 60, 72].map((margin) => text({ ...input, margin }));
    for (const [index, width] of widths.slice(1).entries()) expect(width).toBe((widths[index] ?? 0) - 24);
    // The margin never changes the number of pages.
    expect(layout({ ...input, margin: 84 }).columns).toBe(layout(input).columns);
  }
});
