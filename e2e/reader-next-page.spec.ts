/** A finger selection that continues on the next page. */
import type { Page } from "@playwright/test";
import { type Device, expect, test } from "./device";
import { epub, importBook } from "./epub";
import { onePage } from "./select";

const menu = (page: Page) => page.locator(".reader-menu");
const next = (page: Page) => menu(page).getByRole("button", { name: "续选下页" });
/** Each sentence has its number, so a quote shows where it starts and ends. */
const body = Array.from({ length: 30 }, (_, paragraph) => {
  const sentences = Array.from({ length: 6 }, (_, index) => `Sentence s${paragraph}x${index} has some plain words that nobody needs to know.`);
  return `<p>${sentences.join(" ")}</p>`;
}).join("\n");

async function open(page: Page, device: Device, settings: Record<string, string> = {}, text = body) {
  await onePage(page);
  await importBook(device, epub({ title: "Next", language: "en", chapters: { "a.xhtml": { title: "a", body: text } } }));
  await page.goto(device.url);
  await page.evaluate((settings) => localStorage.setItem("reader", JSON.stringify({ mode: "paged", ...settings })), settings);
  await page.reload();
  await page.getByText("Next").first().click();
  await expect(page.locator(".reader-foot")).toContainText("%");
  await page.waitForTimeout(300);
}

type Point = { x: number; y: number };

const touch = (page: Page, type: "touchstart" | "touchmove" | "touchend", { x, y }: Point) =>
  page.evaluate(
    ({ type, x, y }) => {
      const point = { clientX: x, clientY: y };
      const event = new Event(type, { bubbles: true, cancelable: true });
      const touches = type === "touchend" ? [] : [point];
      document.querySelector(".reader-host")?.dispatchEvent(Object.assign(event, { touches, changedTouches: [point] }));
    },
    { type, x, y },
  );

/** The visible letters of the page, in the order of the text. */
const letters = (page: Page) =>
  page.evaluate(() => {
    const found: { text: string; left: number; right: number; x: number; y: number }[] = [];
    const walker = document.createTreeWalker(document.querySelector(".book-text") as Element, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
      if (!node.data.trim()) continue;
      for (let at = 0; at < node.length; at++) {
        range.setStart(node, at);
        range.setEnd(node, at + 1);
        const box = [...range.getClientRects()].at(-1);
        if (!box || box.width < 0.5 || box.left < 0 || box.right > innerWidth || box.top < 0 || box.bottom > innerHeight) continue;
        found.push({ text: node.data[at] as string, left: box.left, right: box.right, x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2 });
      }
    }
    return found.filter(({ text }) => /\S/.test(text));
  });

type Letter = Awaited<ReturnType<typeof letters>>[number];

/** Selects from one visible letter to another. */
async function drag(page: Page, from: Letter, to: Letter) {
  await touch(page, "touchstart", from);
  await expect(page.locator(".reader-handle")).toHaveCount(2);
  await touch(page, "touchmove", { x: to.right, y: to.y });
  await touch(page, "touchend", { x: to.right, y: to.y });
  await expect(menu(page)).toBeVisible();
}

/** Selects from the third line from the end to the end of the page. */
async function toEnd(page: Page) {
  const all = await letters(page);
  const last = all.at(-1) as Letter;
  const lines = [...new Set(all.map(({ y }) => Math.round(y)))];
  const from = all.find(({ y }) => Math.round(y) === lines.at(-3)) as Letter;
  await drag(page, from, last);
  return all;
}

const quotes = async (device: Device) =>
  (await device.call<{ highlights: { place: { start: number; end: number; quote: string } }[] }>("notes.list", {})).highlights.map(({ place }) => place);
const highlight = (page: Page) => menu(page).getByRole("button", { name: "划线", exact: true }).click();
const pageNumber = async (page: Page) => Number(/第 (\d+)/.exec((await page.locator(".reader-foot").textContent()) ?? "")?.[1]);
const plain = (page: Page) => page.evaluate(() => document.querySelector(".book-text")?.textContent ?? "");
const endHandle = (page: Page) =>
  page.locator('.reader-handle[data-end="end"]').evaluate((item) => {
    const { left, right, top, bottom } = item.getBoundingClientRect();
    return { x: (left + right) / 2, y: (top + bottom) / 2, bottom, height: bottom - top };
  });

test("the button continues a selection to the end of a sentence on the next page", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await open(page, one);
  const before = await pageNumber(page);
  const all = await letters(page);
  await drag(page, all[0] as Letter, all[60] as Letter);
  await expect(next(page)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);

  await toEnd(page);
  await next(page).click();
  await expect.poll(() => pageNumber(page)).toBe(before + 1);
  await expect(menu(page)).toBeVisible();
  await expect(next(page)).toHaveCount(0);
  // The text after the selection stays visible.
  const end = await endHandle(page);
  const box = await menu(page).boundingBox();
  expect((box?.y ?? 0) - end.bottom).toBeGreaterThan(end.height * 2);

  const visible = await letters(page);
  await highlight(page);
  await expect.poll(async () => (await quotes(one)).length).toBe(1);
  const [place] = await quotes(one);
  const text = await plain(page);
  const chosen = text.slice(place?.start, place?.end);
  expect(chosen.endsWith("needs to know.")).toBe(true);
  // The place ends at the first sentence end on this page.
  const seen = visible.map(({ text }) => text).join("");
  const first = seen.slice(0, seen.indexOf(".") + 1);
  expect(chosen.replace(/\s/g, "").endsWith(first)).toBe(true);
  expect(chosen.replace(/\s/g, "").length).toBeGreaterThan(first.length);
});

test("the end follows the finger on the next page, and the hidden start stays", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await open(page, one);
  await toEnd(page);
  const startY = await page.locator('.reader-handle[data-end="start"]').evaluate((item) => item.getBoundingClientRect().top - 9);
  await next(page).click();
  await expect(menu(page)).toBeVisible();

  const all = await letters(page);
  const goal = all[200] as Letter;
  const end = await endHandle(page);
  // The start is next to the edge of the window, but nobody sees it.
  await touch(page, "touchstart", { x: 2, y: startY });
  await expect(page.locator(".reader-magnifier")).toHaveCount(0);
  await touch(page, "touchend", { x: 2, y: startY });

  await touch(page, "touchstart", { x: end.x, y: end.y + 20 });
  await touch(page, "touchmove", { x: goal.right, y: goal.y + 20 });
  await touch(page, "touchend", { x: goal.right, y: goal.y + 20 });
  await expect(menu(page)).toBeVisible();
  await highlight(page);
  await expect.poll(async () => (await quotes(one)).length).toBe(1);
  const [place] = await quotes(one);
  const chosen = (await plain(page)).slice(place?.start, place?.end).replace(/\s/g, "");
  const onPage = all.slice(0, 201).map(({ text }) => text).join("");
  expect(chosen.endsWith(onPage)).toBe(true);
  expect(chosen.length).toBeGreaterThan(onPage.length);
});

test("another page turn closes a selection that continued", async ({ page, device }) => {
  await open(page, await device({ testLibrary: true }));
  await toEnd(page);
  await next(page).click();
  await expect(menu(page)).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(menu(page)).toHaveCount(0);
  await expect(page.locator(".reader-handle")).toHaveCount(0);
});

test("a chapter that ends on the page has no button", async ({ page, device }) => {
  await open(page, await device({ testLibrary: true }), {}, "<p>One short line.</p><p>And the last one.</p>");
  const all = await letters(page);
  await drag(page, all[0] as Letter, all.at(-1) as Letter);
  await expect(next(page)).toHaveCount(0);
});

test("scroll mode has no button", async ({ page, device }) => {
  await open(page, await device({ testLibrary: true }), { mode: "scroll" });
  await toEnd(page);
  await expect(next(page)).toHaveCount(0);
});

test("the button has its own row in a narrow window", async ({ page, device }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await open(page, await device({ testLibrary: true }));
  await toEnd(page);
  const button = await next(page).boundingBox();
  const copy = await menu(page).getByRole("button", { name: "复制" }).boundingBox();
  const box = await menu(page).boundingBox();
  expect(button?.y).toBeGreaterThanOrEqual((copy?.y ?? 0) + (copy?.height ?? 0) - 2);
  expect(box?.x).toBeGreaterThanOrEqual(8);
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(312);
});
