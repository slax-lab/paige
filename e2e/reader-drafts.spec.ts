/** Texts of notes that the app could not save. They must never replace a newer note unseen, and never get lost. */
import type { Page } from "@playwright/test";
import type { Highlight, HighlightColor } from "../src/commands";
import { type Device, expect, test } from "./device";
import { epub, importBook } from "./epub";

const body = `<p>${"从前有一只蜗牛，它走得很慢。".repeat(20)}</p>`;
const book = epub({ title: "蜗牛", chapters: { "a.xhtml": { title: "一", body } } });
const place = { unit: "a.xhtml", start: 0, end: 4, quote: "从前有一" };

/** The app ended before it could save the text `old` for a highlight with the note `saved`. The book is open again. */
async function start(page: Page, one: Device, saved: string, old = "旧的草稿") {
  const bookId = await importBook(one, book);
  const { id } = await one.call<Highlight>("notes.saveHighlight", { bookId, place, color: "green", note: saved });
  await one.call("notes.saveDraft", { bookId, id, place, color: "green", note: old, saved: { note: saved, color: "green" } });
  await page.goto(one.url);
  await page.locator(".library-book-open", { hasText: "蜗牛" }).click();
  const offer = page.getByRole("button", { name: "继续写批注" });
  await expect(offer).toBeVisible();
  return {
    offer,
    field: page.locator(".reader-note-editor textarea"),
    openMenu: async () => {
      const box = (await page.locator(".reader-mark").first().boundingBox()) as { x: number; y: number };
      await page.mouse.click(box.x + 10, box.y + 10);
    },
    save: (note: string, color: HighlightColor) => one.call("notes.saveHighlight", { id, bookId, place, color, note }),
    drafts: () => one.call<unknown[]>("notes.drafts", { bookId }),
    notes: async () =>
      (await one.call<{ highlights: Highlight[] }>("notes.list", {})).highlights.map(({ note, color }) => [note, color]),
  };
}

test("an old unsaved text does not replace a newer note", async ({ page, device }) => {
  const { offer, field, openMenu, notes, drafts } = await start(page, await device({ testLibrary: true }), "");
  await openMenu();
  await page.getByRole("button", { name: "写批注" }).click();
  await field.fill("新的批注");
  await page.getByRole("button", { name: "保存" }).click();
  await expect.poll(notes).toEqual([["新的批注", "green"]]);
  expect(await drafts()).toEqual([]);
  await page.waitForTimeout(300);
  await expect(offer).toHaveCount(0);
});

test("the menu of a note continues the unsaved text", async ({ page, device }) => {
  const { offer, field, openMenu, notes } = await start(page, await device({ testLibrary: true }), "已保存");
  await openMenu();
  await page.getByRole("button", { name: "写批注" }).click();
  await expect(field).toHaveValue("旧的草稿");
  await page.getByRole("button", { name: "取消" }).click();
  await expect(offer).toHaveCount(0);
  expect(await notes()).toEqual([["已保存", "green"]]);
});

test("the user sees both texts when the note changed after the unsaved text", async ({ page, device }) => {
  const { offer, field, save, notes } = await start(page, await device({ testLibrary: true }), "已保存");
  // This arrives while the button is visible, as from another device.
  await save("另一台设备写的", "pink");
  await expect(page.locator('.reader-mark[data-style="line"]').first()).toBeVisible();
  await offer.click();
  await expect(field).toHaveValue("另一台设备写的\n\n旧的草稿");
  await page.keyboard.press("Escape");
  await expect.poll(notes).toEqual([["另一台设备写的\n\n旧的草稿", "pink"]]);
});

test("the button goes away when the note has the same text", async ({ page, device }) => {
  const { offer, save } = await start(page, await device({ testLibrary: true }), "已保存");
  await save("旧的草稿", "green");
  await expect(offer).toHaveCount(0);
});

test("a deleted note does not offer its unsaved text, but the undo brings both back", async ({ page, device }) => {
  const { offer, openMenu, notes } = await start(page, await device({ testLibrary: true }), "已保存");
  await openMenu();
  await page.locator(".reader-popover").getByRole("button", { name: "删除" }).click();
  await expect(page.locator(".reader-mark")).toHaveCount(0);
  await expect(offer).toHaveCount(0);
  await page.getByRole("button", { name: "撤销" }).click();
  await expect.poll(notes).toEqual([["已保存", "green"]]);
  await expect(offer).toBeVisible();
});

test("a text that was not saved is offered again at once, until the user saves or discards it", async ({ page, device }) => {
  const { offer, field, notes } = await start(page, await device({ testLibrary: true }), "已保存");
  await page.route("**/core/call/notes.saveHighlight", (route) => route.abort());
  await offer.click();
  await field.fill("改过的草稿");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(field).toHaveValue("改过的草稿");
  await page.keyboard.press("Escape");
  await expect(field).toHaveCount(0);
  await page.unroute("**/core/call/notes.saveHighlight");
  await offer.click();
  await expect(field).toHaveValue("改过的草稿");
  await page.getByRole("button", { name: "保存" }).click();
  await expect.poll(notes).toEqual([["改过的草稿", "green"]]);
  await page.waitForTimeout(300);
  await expect(offer).toHaveCount(0);
});
