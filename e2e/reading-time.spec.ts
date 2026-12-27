import type { Highlight, Place, Question, ReadingDay } from "../src/commands";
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
  await expect(page.getByRole("button", { name: "阅读记录" })).toContainText("今天");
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
  const line = page.getByRole("button", { name: "阅读记录" });
  await expect(line).toContainText("今天 42 分钟 · 本周 2 小时 12 分钟");
  await line.click();

  const dialog = page.getByRole("dialog", { name: "阅读记录" });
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

/** Two books, and one day with all kinds of records. */
async function pastDays(device: Device) {
  const { bookId, title, other } = await shelf(device);
  const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
  const place: Place = { unit: "text/c1-1.xhtml", start: 0, end: 4, quote: "雨后的清早" };
  // Only a restore can set the time.
  const highlight = async (book: string, note: string, createdAt: number) => {
    const item = await device.call<Highlight>("notes.saveHighlight", { bookId: book, place, color: "yellow", note });
    await device.call("notes.delete", { kind: "highlight", id: item.id });
    await device.call("notes.restore", { kind: "highlight", item: { ...item, createdAt } });
  };
  await device.call("reading.add", { date: "2026-12-22", bookId, seconds: 40 * 60 });
  await highlight(bookId, "蜗牛起得真早", at(22, 9, 5));
  await highlight(bookId, "", at(22, 21, 30));
  await highlight(other?.id ?? "", "另一本书的批注", at(18, 10));
  const question = (id: string, book: string, text: string, createdAt: number, quote?: Place): Question => ({
    id, bookId: book, place: quote, question: text, answer: `${text}的回答`, status: "done", createdAt,
  });
  // The core sorts the questions, the newest first.
  const questions = [
    question("q3", bookId, "蜗牛为什么过桥", at(22, 22), place),
    question("q2", "", "今天读什么", at(22, 8)),
    question("q1", "", "只聊了几句", at(20, 12)),
  ];
  return { bookId, title, other, questions };
}

test("a day shows its notes and its conversation", async ({ page, device }) => {
  const here = await device({ testLibrary: true, packs });
  const { title, other, questions } = await pastDays(here);
  await here.call("library.delete", { ids: [other?.id] });
  await page.clock.install({ time: NOW });
  await page.route("**/core/call/ai.questions", (route) => route.fulfill({ json: questions }));
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(here.url);
  await page.getByRole("button", { name: "学习" }).click();
  await page.getByRole("button", { name: "阅读记录" }).click();
  const dialog = page.getByRole("dialog", { name: "阅读记录" });
  const day = (date: string) => dialog.locator(`[data-date="${date}"]`);

  // Only the days without reading time have the mark.
  await expect(day("2026-12-20")).toHaveAttribute("data-noted");
  await expect(day("2026-12-18")).toHaveAttribute("data-noted");
  await expect(day("2026-12-22")).not.toHaveAttribute("data-noted");
  await expect(day("2026-12-21")).not.toHaveAttribute("data-noted");

  await day("2026-12-22").click();
  const notes = dialog.getByRole("region", { name: "划线和批注" });
  await expect(notes.getByRole("listitem")).toHaveCount(2);
  await expect(notes.getByRole("listitem").first()).toContainText(`09:05 · ${title}`);
  await expect(notes.getByRole("listitem").first()).toContainText("蜗牛起得真早");
  await expect(notes.getByRole("listitem").last()).toContainText("21:30");
  const talk = dialog.getByRole("region", { name: "对话" });
  await expect(talk.getByText("今天读什么的回答")).toBeVisible();
  await expect(talk.getByText(`22:00 · ${title}`)).toBeVisible();
  await expect(talk.getByText("只聊了几句")).toHaveCount(0);
  // The older question is above the newer one.
  const top = async (text: string) => (await talk.getByText(text, { exact: true }).boundingBox())?.y ?? 0;
  expect(await top("今天读什么")).toBeLessThan(await top("蜗牛为什么过桥"));

  // The day is long. The button to close stays in view, and nothing is wider than the dialog.
  await expect(dialog.getByRole("button", { name: "关闭" })).toBeInViewport({ ratio: 1 });
  // The bar with the button covers the text over the full width, also next to the button.
  const covered = await dialog.locator(".learn-calendar-foot").evaluate((bar) => {
    const { left, right, top, bottom } = bar.getBoundingClientRect();
    return [left + 2, right - 2].every((x) => bar.contains(document.elementFromPoint(x, (top + bottom) / 2)));
  });
  expect(covered).toBe(true);
  expect(await dialog.evaluate((box) => box.scrollHeight > box.clientHeight && box.scrollWidth <= box.clientWidth)).toBe(true);

  await day("2026-12-20").click();
  await expect(talk.getByText("只聊了几句", { exact: true })).toBeVisible();
  await expect(notes).toHaveCount(0);

  await day("2026-12-18").click();
  await expect(talk).toHaveCount(0);
  await expect(notes).toContainText(`${other?.title} · 已删除的书`);
  await expect(notes.getByRole("button")).toHaveCount(0);

  await day("2026-12-22").click();
  await notes.getByRole("button").first().click();
  await expect(page.getByTestId("percent")).toContainText("%");
});

test("the books and the conversation of a day stay when the notes do not load", async ({ page, device }) => {
  const here = await device({ testLibrary: true, packs });
  const { title, questions } = await pastDays(here);
  await page.clock.install({ time: NOW });
  await page.route("**/core/call/ai.questions", (route) => route.fulfill({ json: questions }));
  await page.route("**/core/call/notes.list", (route) => route.fulfill({ status: 400, json: { code: "storage" } }));
  await page.goto(here.url);
  await page.getByRole("button", { name: "学习" }).click();
  await page.getByRole("button", { name: "阅读记录" }).click();
  const dialog = page.getByRole("dialog", { name: "阅读记录" });
  await dialog.locator('[data-date="2026-12-22"]').click();
  await expect(dialog.getByText(`${title}40 分钟`)).toBeVisible();
  await expect(dialog.getByText("今天读什么", { exact: true })).toBeVisible();
  await page.unroute("**/core/call/notes.list");
  await dialog.getByRole("alert").getByRole("button").click();
  await expect(dialog.getByRole("region", { name: "划线和批注" }).getByRole("listitem")).toHaveCount(2);
});
