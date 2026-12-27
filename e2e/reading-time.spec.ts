import type { ReadingDay } from "../src/commands";
import { type Device, expect, test } from "./device";

const packs = "tests/fixtures/packs";
const MINUTE = 60_000;
/** A Thursday. */
const NOW = new Date(2026, 11, 24, 20, 0);

const seconds = async (device: Device) => (await device.call<ReadingDay[]>("reading.days")).reduce((sum, day) => sum + day.seconds, 0);

async function shelf(device: Device) {
  const { bookId } = await device.call<{ bookId: string }>("learn.start", { language: "zh" });
  const books = await device.call<{ id: string; title: string }[]>("library.list");
  return { bookId, title: books.find(({ id }) => id === bookId)?.title ?? "", other: books.find(({ id }) => id !== bookId) };
}

test("only the time before an action counts", async ({ page, device }) => {
  const here = await device({ testLibrary: true, packs });
  const { title } = await shelf(here);
  await page.clock.install({ time: NOW });
  await page.goto(here.url);
  const openBook = async () => {
    await page.getByText(title).first().click();
    await expect(page.getByTestId("percent")).toContainText("%");
  };
  const close = async () => {
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "返回" }).click();
    await expect(page.getByRole("button", { name: "学习" })).toBeVisible();
  };

  // Only open: no time.
  await openBook();
  await page.clock.fastForward(MINUTE);
  await close();
  expect(await seconds(here)).toBe(0);

  await openBook();
  await page.clock.fastForward(50_000);
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => seconds(here)).toBeGreaterThanOrEqual(50);
  const read = await seconds(here);
  expect(read).toBeLessThan(60);

  // One hour away. The short page counts with its usual time only.
  await page.clock.fastForward(60 * MINUTE);
  await page.keyboard.press("ArrowRight");
  await close();
  expect(await seconds(here)).toBeLessThan(read + 5 * 60);

  await page.getByRole("button", { name: "学习" }).click();
  await expect(page.getByRole("button", { name: "阅读时间" })).toContainText("今天");
});

test("a question counts without a page turn", async ({ page, device }) => {
  const here = await device({ testLibrary: true, packs });
  const { title } = await shelf(here);
  await page.clock.install({ time: NOW });
  await page.goto(here.url);
  await page.getByText(title).first().click();
  await expect(page.getByTestId("percent")).toContainText("%");
  await page.clock.fastForward(40_000);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "提问" }).click();
  await page.getByRole("textbox", { name: "想问什么" }).fill("为什么下雨");
  await expect.poll(() => seconds(here)).toBeGreaterThanOrEqual(40);
  expect(await seconds(here)).toBeLessThan(60);
});

test("the calendar shows a year, and a day shows its books", async ({ page, device }) => {
  const here = await device({ testLibrary: true, packs });
  const { bookId, title, other } = await shelf(here);
  const add = (date: string, book: string, minutes: number) =>
    here.call("reading.add", { date, bookId: book, seconds: minutes * 60 });
  await add("2026-12-24", bookId, 42);
  await add("2026-12-22", bookId, 40);
  await add("2026-12-22", other?.id ?? "", 50);
  await add("2026-12-20", bookId, 10);

  await page.clock.install({ time: NOW });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(here.url);
  await page.getByRole("button", { name: "学习" }).click();
  const line = page.getByRole("button", { name: "阅读时间" });
  await expect(line).toContainText("今天 42 分钟 · 本周 2 小时 12 分钟");
  await line.click();

  const dialog = page.getByRole("dialog", { name: "阅读时间" });
  await expect(dialog).toContainText("最近一年读了 2 小时 22 分钟");
  await expect(dialog).toContainText("12月24日");
  const day = (date: string) => dialog.locator(`[data-date="${date}"]`);
  await expect(day("2026-12-24")).toBeInViewport();
  await expect(day("2026-12-25")).toHaveCount(0);
  await expect(day("2026-12-24")).toHaveAttribute("data-level", "3");
  await expect(day("2026-12-20")).toHaveAttribute("data-level", "1");
  // A weekday stands next to its row, and the frame of the last day is not cut.
  const top = async (item: ReturnType<typeof day>) => Math.round((await item.boundingBox())?.y ?? 0);
  expect(await top(dialog.getByText("周三", { exact: true }))).toBe(await top(day("2026-12-23")));
  const space = await day("2026-12-24").evaluate((item) => {
    const list = item.closest(".learn-weeks");
    return list ? list.getBoundingClientRect().right - item.getBoundingClientRect().right : 0;
  });
  expect(space).toBeGreaterThanOrEqual(3);
  await day("2026-12-22").click();
  await expect(dialog.locator(".learn-day-head")).toContainText("1 小时 30 分钟");
  await expect(dialog.getByRole("listitem")).toHaveText([`${other?.title}50 分钟`, `${title}40 分钟`]);
  await dialog.getByRole("button", { name: "前一天" }).click();
  await expect(dialog.locator(".learn-day-head")).toContainText("0 分钟");
  await expect(dialog.getByRole("listitem")).toHaveCount(0);

  const fits = await page.evaluate(() => {
    const box = document.querySelector("dialog");
    return document.documentElement.scrollWidth <= innerWidth && !!box && box.scrollWidth <= box.clientWidth;
  });
  expect(fits).toBe(true);
  await dialog.getByRole("button", { name: "关闭" }).click();
  await expect(dialog).toHaveCount(0);
});
