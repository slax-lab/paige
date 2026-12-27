/** The selection of text with a finger, and the place of its menu. */
import type { Page } from "@playwright/test";
import { type Device, expect, test } from "./device";
import { epub, importBook } from "./epub";
import { onePage } from "./select";

const menu = (page: Page) => page.locator(".reader-menu");
const line = "Paragraph with some plain words that nobody needs to know, and a few more of them for the page. ";
const paragraphs = Array.from({ length: 60 }, (_, index) => `<p>n${index} ${line.repeat(2)}</p>`).join("\n");

async function open(page: Page, device: Device, mode: "paged" | "scroll" = "paged") {
  await onePage(page);
  const id = await importBook(device, epub({ title: "Touch", language: "en", chapters: { "a.xhtml": { title: "a", body: paragraphs } } }));
  await page.goto(device.url);
  await page.evaluate((mode) => localStorage.setItem("reader", JSON.stringify({ mode })), mode);
  await page.reload();
  await page.getByText("Touch").first().click();
  await expect(page.locator(".reader-foot")).toContainText("%");
  await page.waitForTimeout(300);
  return id;
}

type Point = { x: number; y: number };

async function touch(page: Page, type: "touchstart" | "touchmove" | "touchend", { x, y }: Point, target = ".reader-host") {
  await page.evaluate(
    ({ type, x, y, target }) => {
      const point = { clientX: x, clientY: y };
      const event = new Event(type, { bubbles: true, cancelable: true });
      const touches = type === "touchend" ? [] : [point];
      document.querySelector(target)?.dispatchEvent(Object.assign(event, { touches, changedTouches: [point] }));
    },
    { type, x, y, target },
  );
}

/** The box of one character of the paragraph `n<number>`. */
const letter = (page: Page, paragraph: number, at: number) =>
  page.evaluate(
    ([paragraph, at]) => {
      const node = document.querySelectorAll(".book-text p")[paragraph]?.firstChild as Text;
      const range = document.createRange();
      // The typesetting can split the text.
      const walker = document.createTreeWalker(node.parentElement as Element, NodeFilter.SHOW_TEXT);
      let left = at;
      let text = walker.nextNode() as Text;
      while (left >= text.length) {
        left -= text.length;
        text = walker.nextNode() as Text;
      }
      range.setStart(text, left);
      range.setEnd(text, left + 1);
      const box = [...range.getClientRects()].at(-1) as DOMRect;
      return { left: box.left, right: box.right, x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2 };
    },
    [paragraph, at] as const,
  );

async function press(page: Page, point: Point) {
  await touch(page, "touchstart", point);
  await expect(page.locator(".reader-handle")).toHaveCount(2);
}

const handle = (end: "start" | "end") => `.reader-handle[data-end="${end}"]`;
const centerOf = (page: Page, end: "start" | "end") =>
  page.locator(handle(end)).evaluate((item) => {
    const { left, right, top, bottom } = item.getBoundingClientRect();
    return { x: (left + right) / 2, y: (top + bottom) / 2 };
  });

/** Saves the selection and returns its text. */
async function saved(page: Page, device: Device) {
  await menu(page).getByRole("button", { name: "划线", exact: true }).click();
  await expect(page.locator(".reader-handle")).toHaveCount(0);
  const list = () => device.call<{ highlights: { place: { quote: string } }[] }>("notes.list", {});
  await expect.poll(async () => (await list()).highlights.length).toBe(1);
  return (await list()).highlights[0]?.place.quote;
}

test("the end of a selection follows the finger to each character", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await open(page, one);
  const start = await letter(page, 1, 5);
  await press(page, start);
  // The menu waits for the finger.
  await expect(menu(page)).toHaveCount(0);
  await touch(page, "touchend", start);
  await expect(menu(page)).toBeVisible();

  // The finger holds the ball below the line. The end keeps this distance and never jumps to the end of a word.
  const from = await centerOf(page, "end");
  const ball = { x: from.x + 4, y: from.y + 20 };
  await touch(page, "touchstart", ball, handle("end"));
  await expect(menu(page)).toHaveCount(0);
  for (const at of [16, 17, 19, 22, 25, 18]) {
    const goal = await letter(page, 1, at);
    await touch(page, "touchmove", { x: goal.right + 4, y: goal.y + 20 }, handle("end"));
    const now = await centerOf(page, "end");
    expect(Math.abs(now.x - goal.right), `character ${at}`).toBeLessThan(1.5);
    expect(Math.abs(now.y - goal.y), `character ${at}`).toBeLessThan(3);
  }
  await expect(menu(page)).toHaveCount(0);
  await touch(page, "touchend", ball, handle("end"));

  // The other end moves to the middle of a word too.
  const first = await centerOf(page, "start");
  const goal = await letter(page, 1, 6);
  await touch(page, "touchstart", first, handle("start"));
  await touch(page, "touchmove", { x: goal.left, y: goal.y }, handle("start"));
  await touch(page, "touchend", first, handle("start"));
  expect(await saved(page, one)).toBe(`n1 ${line}`.slice(6, 19).trim());
});

test("a finger next to a handle takes it, drifts on the line, and sees the text in the magnifier", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await open(page, one);
  const word = await letter(page, 1, 5);
  await press(page, word);
  await touch(page, "touchend", word);
  for (const [x, y] of [[0, 20], [-24, 24], [26, 22], [10, 42]] as const) {
    const from = await centerOf(page, "end");
    const goal = await letter(page, 1, from.x < word.x + 60 ? 22 : 12);
    const shift = { x: x, y: y };
    await touch(page, "touchstart", { x: from.x + shift.x, y: from.y + shift.y });
    // The finger drifts by more than half of the space between the lines.
    await touch(page, "touchmove", { x: goal.right + shift.x, y: goal.y + shift.y + 18 });
    const now = await centerOf(page, "end");
    expect([Math.abs(now.x - goal.right) < 1.5, Math.abs(now.y - goal.y) < 3], `${x}, ${y}`).toEqual([true, true]);
    const parts = page.locator(".reader-magnifier > span");
    const at = await page.locator(".reader-magnifier").evaluate((box) => box.getBoundingClientRect().bottom);
    expect(at).toBeLessThan(goal.y);
    const both = (await parts.allTextContents()).join("|");
    expect(`n1 ${line}`).toContain(both.replace("|", ""));
    await touch(page, "touchend", goal);
    await expect(page.locator(".reader-magnifier")).toHaveCount(0);
  }
});

test("one end can go past the other end", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await open(page, one);
  const word = await letter(page, 1, 15);
  await press(page, word);
  await touch(page, "touchend", word);
  const goal = await letter(page, 1, 5);
  await touch(page, "touchstart", await centerOf(page, "end"), handle("end"));
  await touch(page, "touchmove", { x: goal.left, y: goal.y }, handle("end"));
  await touch(page, "touchend", goal, handle("end"));
  expect(await saved(page, one)).toBe(`n1 ${line}`.slice(5, 13).trim());
});

test("a finger that moves or lifts early selects nothing, and a tap closes the menu", async ({ page, device }) => {
  await open(page, await device({ testLibrary: true }));
  const point = await letter(page, 1, 5);
  await touch(page, "touchstart", point);
  await touch(page, "touchend", point);
  await touch(page, "touchstart", point);
  await touch(page, "touchmove", { x: point.x, y: point.y + 30 });
  await page.waitForTimeout(600);
  await expect(page.locator(".reader-handle")).toHaveCount(0);
  await touch(page, "touchend", point);

  await press(page, point);
  await touch(page, "touchend", point);
  await expect(menu(page)).toBeVisible();
  const before = await page.locator(".reader-foot").textContent();
  const size = page.viewportSize() as { width: number; height: number };
  await page.mouse.click(size.width - 20, size.height - 60);
  await expect(menu(page)).toHaveCount(0);
  await expect(page.locator(".reader-handle")).toHaveCount(0);
  await expect(page.locator(".reader-foot")).toHaveText(before ?? "");
});

/** The difference between the expected distance and the distance of the menu to the visible part of the text. */
const gapError = (page: Page, selector: string, expected: number) =>
  page.evaluate(([selector, expected]) => {
    const box = document.querySelector(".reader-menu")?.getBoundingClientRect();
    const lines = [...document.querySelectorAll(selector)]
      .map((item) => item.getBoundingClientRect())
      .filter(({ left, right, top, bottom }) => right > 1 && left < innerWidth - 1 && bottom > 0 && top < innerHeight);
    if (!box || !lines.length) return 1000;
    const above = Math.min(...lines.map(({ top }) => top)) - box.bottom;
    const below = box.top - Math.max(...lines.map(({ bottom }) => bottom));
    return Math.abs(Math.max(above, below) - expected);
  }, [selector, expected] as const);

test("the menu stays next to the visible part of a text that starts on the page before", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  const id = await open(page, one);
  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(300);
  // Finds a paragraph that continues on this page, and marks it with its last line.
  const place = await page.evaluate(() => {
    const all = [...document.querySelectorAll(".book-text p")];
    const text = document.querySelector(".book-text")?.textContent ?? "";
    const paragraph = all.find((item) => item.getBoundingClientRect().right > 0 && item.getClientRects().length) as Element;
    const at = text.indexOf(paragraph.textContent ?? "");
    const before = all[all.indexOf(paragraph) - 1]?.textContent ?? "";
    const start = text.indexOf(before);
    const end = at + (paragraph.textContent?.length ?? 0);
    return { unit: "a.xhtml", start, end, quote: text.slice(start, end) };
  });
  await one.call("notes.saveHighlight", { bookId: id, place, color: "blue", note: "" });
  await page.keyboard.press("Escape");
  await expect(page.locator(".reader-mark").first()).toBeAttached();
  const target = await page.evaluate(() => {
    const box = [...document.querySelectorAll(".reader-mark")]
      .map((item) => item.getBoundingClientRect())
      .find(({ left, right }) => left > 0 && right < innerWidth) as DOMRect;
    return { x: box.left + 30, y: box.top + box.height / 2 };
  });
  await page.mouse.click(target.x, target.y);
  await expect(menu(page)).toBeVisible();
  await expect.poll(() => gapError(page, ".reader-mark", 10)).toBeLessThan(2);
});

test("the menu follows the text in scroll mode", async ({ page, device }) => {
  await open(page, await device({ testLibrary: true }), "scroll");
  const point = await letter(page, 1, 5);
  await press(page, point);
  await touch(page, "touchend", point);
  await expect.poll(() => gapError(page, ".reader-selected", 24)).toBeLessThan(2);
  await page.locator(".reader-host").evaluate((host) => host.scrollBy(0, 40));
  await expect.poll(() => gapError(page, ".reader-selected", 24)).toBeLessThan(2);
  // Without visible text there is no menu. It comes back with the text.
  await page.locator(".reader-host").evaluate((host) => host.scrollBy(0, 1500));
  await expect(menu(page)).toHaveCount(0);
  await page.locator(".reader-host").evaluate((host) => host.scrollBy(0, -1500));
  await expect.poll(() => gapError(page, ".reader-selected", 24)).toBeLessThan(2);
});

test("a copy has all paragraphs of a long selection", async ({ page, device }) => {
  await open(page, await device({ testLibrary: true }));
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text: string) => Object.assign(window, { copied: text }) } });
  });
  const start = await letter(page, 0, 0);
  await press(page, start);
  const end = await letter(page, 2, 1);
  await touch(page, "touchmove", { x: end.right, y: end.y });
  await touch(page, "touchend", end);
  await menu(page).getByRole("button", { name: "复制" }).click();
  const text = `${line.repeat(2)}`.trim();
  await expect.poll(() => page.evaluate(() => (window as unknown as { copied?: string }).copied)).toBe(`n0 ${text}\nn1 ${text}\nn2`);
});
