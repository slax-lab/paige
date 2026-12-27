import type { Page } from "@playwright/test";
import type { Bookmark, Highlight } from "../src/commands";
import { eventually, expect, pair, test } from "./accounts";
import type { Device } from "./device";
import { epub, importBook } from "./epub";
import { clickTool } from "./select";

const text = "从前有一只蜗牛，它走得很慢。".repeat(20);
const place = { unit: "a.xhtml", start: 0, end: 4, quote: "从前有一" };

const book = (title: string, language: string, body: string) =>
  epub({ title, language, chapters: { "a.xhtml": { title: "1", body: `<p>${body}</p>` } } });
const notes = (device: Device) => device.call<{ highlights: Highlight[]; bookmarks: Bookmark[] }>("notes.list", {});

async function openPanel(page: Page, device: Device, title: string, panel: string) {
  await page.goto(device.url);
  await page.locator(".library-book-open", { hasText: title }).click();
  await expect(page.locator(".reader-foot")).toContainText("%");
  await page.locator(".reader-stage").click();
  if (panel === "排版") await clickTool(page, panel);
  else await page.getByRole("button", { name: panel, exact: true }).click();
}

test("a deleted note comes back with the undo, on all devices", async ({ page, device, server }) => {
  const { computer, phone } = await pair(device, server);
  const bookId = await importBook(computer, book("蜗牛", "zh", text));
  await computer.call("notes.saveHighlight", { bookId, place, color: "green", note: "很慢" });
  await computer.call("notes.saveBookmark", { bookId, place: { ...place, start: 20, end: 24 }, title: "书签一" });
  const before = await notes(computer);
  await eventually(() => notes(phone)).toEqual(before);

  await openPanel(page, computer, "蜗牛", "笔记");
  const rows = page.locator(".reader-note");
  await expect(rows).toHaveCount(2);
  for (const row of [rows.first(), rows.last()]) await row.getByRole("button", { name: "删除" }).click();
  await expect(rows).toHaveText(["已删除撤销", "已删除撤销"]);
  await eventually(() => notes(phone)).toEqual({ highlights: [], bookmarks: [] });

  await rows.first().getByRole("button", { name: "撤销" }).click();
  await expect(rows.first()).toContainText("很慢");
  await rows.last().getByRole("button", { name: "撤销" }).click();
  await eventually(() => notes(phone)).toEqual(before);
  expect(await notes(computer)).toEqual(before);
});

test("the undo goes away after some seconds", async ({ page, device, server }) => {
  const { computer } = await pair(device, server);
  const bookId = await importBook(computer, book("蜗牛", "zh", text));
  await computer.call("notes.saveHighlight", { bookId, place, color: "green", note: "" });
  await page.clock.install();
  await openPanel(page, computer, "蜗牛", "笔记");
  await page.locator(".reader-note").getByRole("button", { name: "删除" }).click();
  await expect(page.getByRole("button", { name: "撤销" })).toBeVisible();
  await page.clock.runFor(9000);
  await expect(page.locator(".reader-note")).toHaveCount(0);
  await expect(page.getByText("还没有笔记。")).toBeVisible();
});

test("only a Chinese book offers the Chinese fonts", async ({ page, device, server }) => {
  const { computer } = await pair(device, server);
  await importBook(computer, book("蜗牛", "en", text));
  await importBook(computer, book("Snail", "en", "The snail walks slowly. ".repeat(20)));
  const fonts = (name: string) => page.getByRole("radiogroup", { name, exact: true }).getByRole("radio");
  await openPanel(page, computer, "蜗牛", "排版");
  await expect(fonts("中文字体").first()).toBeVisible();
  expect(await fonts("中文字体").allTextContents()).toEqual(
    expect.arrayContaining(["书中字体", "宋体", "黑体", "楷体", "Noto Sans SC"]),
  );
  expect(await fonts("英文字体").allTextContents()).toEqual(expect.arrayContaining(["跟随中文字体", "Ubuntu"]));
  await page.getByRole("radio", { name: "楷体" }).click();
  await openPanel(page, computer, "Snail", "排版");
  await expect(page.getByRole("radiogroup", { name: "中文字体" })).toHaveCount(0);
  await expect(page.getByRole("radiogroup", { name: "英文字体" })).toHaveCount(0);
  await expect(fonts("字体").first()).toBeVisible();
  const latinNames = await fonts("字体").allTextContents();
  expect(latinNames).toEqual(expect.arrayContaining(["书中字体", "衬线体", "无衬线体", "Ubuntu"]));
  expect(latinNames).not.toContain("楷体");
  expect(latinNames).not.toContain("Noto Sans SC");
  await expect(page.getByRole("radio", { name: "衬线体", exact: true })).toHaveAttribute("aria-checked", "true");
});
