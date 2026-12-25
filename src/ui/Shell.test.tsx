import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { Shell, shellShapes } from "./Shell";

afterEach(cleanup);

const DAY = 24 * 60 * 60 * 1000;

test("a shell has one ridge for each ring", () => {
  for (const [done, total] of [
    [0, 1],
    [1, 1],
    [1, 60],
    [60, 60],
  ] as const) {
    const shapes = shellShapes(done, total);
    expect(shapes.ridges).toHaveLength(done);
    expect(JSON.stringify(shapes)).not.toMatch(/NaN|Infinity/);
  }
});

test("all shells fit into the picture", () => {
  for (let total = 1; total <= 60; total++) {
    for (let done = 0; done <= total; done++) {
      const numbers = shellShapes(done, total).outline.match(/-?[\d.]+ -?[\d.]+/g) ?? [];
      for (const point of numbers) {
        const [x = -1, y = -1] = point.split(" ").map(Number);
        expect(x > 1 && x < 131 && y > 1 && y < 99, `${done} of ${total}: ${point}`).toBe(true);
      }
    }
  }
});

test("a ring after a pause of a week has a thicker ridge", () => {
  const rings = [10 * DAY, 0, 11 * DAY];
  const { container } = render(<Shell rings={rings} total={5} label="壳" />);
  expect(container.querySelectorAll("[data-pause]")).toHaveLength(1);
});

test("the first ring brings the spiral and the color", () => {
  const picture = (rings: number[]) => render(<Shell rings={rings} total={60} label="壳" />).container.innerHTML;
  expect(picture([])).not.toContain("--shell");
  expect(picture([DAY])).toContain("var(--shell)");
  expect(shellShapes(1, 60).spiral.length).toBeGreaterThan(2 * shellShapes(0, 60).spiral.length);
});
