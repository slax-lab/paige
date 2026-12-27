import path from "node:path";
import type { Page } from "@playwright/test";
import { type Device, expect, test } from "./device";
import { epub, importBook, png } from "./epub";

const long = Array.from({ length: 240 }, (_, index) => `<p>第${index}段。${"这是一段普通的文字，用来填满很多页。".repeat(4)}</p>`).join("");

async function openBook(page: Page, device: Device, title: string) {
  await page.goto(device.url);
  await page.getByText(title).first().click();
  await expect(page.locator(".reader-foot")).toContainText("%");
}

/** Opens the menu of a highlight with a note. */
async function openMark(page: Page, device: Device) {
  const id = await importBook(device, epub({ title: "批注", chapters: { "a.xhtml": { title: "一", body: long } } }));
  const place = { unit: "a.xhtml", start: 0, end: 4, quote: "第0段。" };
  await device.call("notes.saveHighlight", { bookId: id, place, color: "yellow", note: "旧的批注" });
  await openBook(page, device, "批注");
  // The page can draw the mark again at any moment, for example when a font arrives.
  await expect(async () => {
    const mark = await page.locator(".reader-mark").first().boundingBox({ timeout: 1000 });
    if (!mark) throw new Error("the mark is not on the page");
    await page.mouse.click(mark.x + 10, mark.y + 10);
  }).toPass();
}

async function openNote(page: Page, device: Device) {
  await openMark(page, device);
  await page.getByRole("button", { name: "写批注" }).click();
}

const saved = async (device: Device) => {
  const { highlights } = await device.call<{ highlights: { note?: string; color: string }[] }>("notes.list", {});
  return highlights.map(({ note, color }) => [note ?? "", color]);
};

test("an empty note stays empty after a click on the page", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await openNote(page, one);
  await page.locator(".reader-note-editor textarea").fill("");
  await page.keyboard.press("Escape");
  await expect(page.locator(".reader-note-editor")).toHaveCount(0);
  await expect.poll(() => saved(one)).toEqual([["", "yellow"]]);
});

test("a new color of a note stays without a click on Save", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await openNote(page, one);
  await page.locator('.reader-note-editor [data-style="blue"]').click();
  await page.keyboard.press("Escape");
  await expect.poll(() => saved(one)).toEqual([["旧的批注", "blue"]]);
});

test("a note that the user deletes in the text comes back with the undo", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await openMark(page, one);
  await page.locator(".reader-popover").getByRole("button", { name: "删除" }).click();
  await expect.poll(() => saved(one)).toEqual([]);
  await expect(page.locator(".reader-mark")).toHaveCount(0);
  const undo = page.getByRole("button", { name: "撤销" });

  // An error keeps the offer, so the user can try again.
  await page.route("**/call/notes.restore", (route) => route.abort());
  await undo.click();
  const again = page.locator(".reader-undo");
  await expect(again).not.toContainText("已删除");
  await page.unroute("**/call/notes.restore");
  await again.click();
  await expect.poll(() => saved(one)).toEqual([["旧的批注", "yellow"]]);
  await expect(page.locator(".reader-mark").first()).toBeVisible();
  await expect(again).toHaveCount(0);
});

test("the undo in the text goes away after some seconds, and does not stop reading", async ({ page, device }) => {
  await openMark(page, await device({ testLibrary: true }));
  await page.locator(".reader-popover").getByRole("button", { name: "删除" }).click();
  const undo = page.locator(".reader-undo");
  await expect(undo).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".reader-foot")).toContainText("第 2 /");
  await expect(undo).toBeVisible();
  // The buttons of the toolbar stay free.
  await page.keyboard.press("Escape");
  const [bar, box] = await Promise.all([page.locator(".reader-bottom").boundingBox(), undo.boundingBox()]);
  expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(bar?.y ?? 0);
  await expect(undo).toHaveCount(0, { timeout: 10_000 });
});

test("the way back leads to the page from before the panel", async ({ page, device }) => {
  await page.setViewportSize({ width: page.viewportSize()?.width === 1280 ? 900 : 390, height: 700 });
  const one = await device({ testLibrary: true });
  await importBook(one, epub({ title: "往返", chapters: { "a.xhtml": { title: "一", body: long } } }));
  await openBook(page, one, "往返");
  const foot = page.locator(".reader-foot");
  for (let number = 2; number <= 6; number++) {
    await page.keyboard.press("ArrowRight");
    await expect(foot).toContainText(`第 ${number} /`);
  }
  const before = await foot.textContent();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "搜索" }).click();
  await page.getByRole("searchbox").fill("第200段");
  await page.keyboard.press("Enter");
  await page.locator(".reader-panel li button").first().click();
  await expect(foot).not.toContainText("第 6 /");
  await page.getByRole("button", { name: "回到原处" }).click();
  // On a phone, the jump closed the panel.
  if (await page.locator(".reader-panel").count()) await page.locator(".reader-panel").getByRole("button", { name: "关闭" }).click();
  await expect(page.locator(".reader-panel")).toHaveCount(0);
  // The number of the page is right for a moment, until the text gets the space of the panel.
  await page.waitForTimeout(400);
  await expect(foot).toHaveText(before ?? "");
});

test("a click in the middle of a cover shows the toolbar, and a second one opens the picture", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  const chapters = { "a.xhtml": { title: "", body: `<div><img src="p.png" alt="封面"/></div>` }, "b.xhtml": { title: "一", body: long } };
  await importBook(one, epub({ title: "封面书", chapters, files: { "p.png": png(600, 800) } }));
  await openBook(page, one, "封面书");
  const { width, height } = page.viewportSize() as { width: number; height: number };
  await page.mouse.click(width / 2, height / 2);
  await expect(page.locator(".reader-bottom")).toBeVisible();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await page.mouse.click(width / 2, height / 2);
  await expect(page.locator("dialog[open] img")).toBeVisible();
  await expect(page.locator(".reader-bottom")).toHaveCount(0);
});

test("a new user sees the way back to the shelf, until the first page turn", async ({ page, device }) => {
  const one = await device({ testLibrary: true, firstRun: true, packs: path.resolve("tests/fixtures/packs") });
  await page.goto(one.url);
  await expect(page.locator(".reader-foot")).toContainText("%");
  const back = page.locator(".reader-bar").getByRole("button", { name: "返回书架" });
  await expect(back).toBeVisible();
  await page.locator(".reader-panel").getByRole("button", { name: "关闭" }).click();
  await expect(back).toBeInViewport();
  // The page is the first one of a chapter. The progress bar must not show the chapter before it.
  await expect(page.locator(".reader-progress-title")).toContainText((await page.locator(".reader-head").textContent()) ?? "");
  await page.keyboard.press("ArrowRight");
  await expect(back).toHaveCount(0);
});
