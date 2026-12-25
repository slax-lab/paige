/** Faults that real books of other makers showed. Each test has a small book with the same structure. */
import type { Page } from "@playwright/test";
import { type Device, expect, test } from "./device";
import { epub, importBook } from "./epub";

async function openPage(page: Page, device: Device, book: { css: string; body: string; language?: string }) {
  const { css, body, language = "en" } = book;
  await importBook(device, epub({ title: "Real book", language, css, chapters: { "a.xhtml": { title: "a", body } } }));
  await page.goto(device.url);
  await page.getByText("Real book").first().click();
  await expect(page.locator(".reader-foot")).toContainText("%");
}

/** The number of the page on which an element starts. */
const pageOf = (page: Page, selector: string) =>
  page.locator(selector).first().evaluate((item) => {
    const text = item.closest(".book-text") as HTMLElement;
    const box = item.getClientRects()[0] as DOMRect;
    return Math.floor((box.left - text.getBoundingClientRect().left) / text.offsetWidth) + 1;
  });

test("a chapter title with a page break is on the first page", async ({ page, device }) => {
  await openPage(page, await device({ signedIn: true }), {
    css: "h2 { page-break-before: always } .cut { page-break-after: always }",
    body: '<div class="cut"><a id="x"></a></div><hr class="cut"/><section><h2>One</h2><p>Text</p><h2 class="next">Two</h2></section>',
  });
  expect(await pageOf(page, ".book-body h2")).toBe(1);
  // The other breaks of the book stay.
  expect(await pageOf(page, ".book-body .b-next")).toBe(2);
});

test("an empty box that goes around a picture does not make the text narrow", async ({ page, device }) => {
  await openPage(page, await device({ signedIn: true }), {
    css: ".right { float: right; clear: right; height: 15px } .note { float: right }",
    body: `<div><div class="right" style="width: 300px; height: 400px">\u00a0</div></div><p>${"Folk lore and legends. ".repeat(20)}</p><div class="note">Aside</div>`,
  });
  const [first, line] = await page.locator(".book-body p").evaluate((item) => {
    const range = document.createRange();
    range.selectNodeContents(item);
    return [range.getClientRects()[0]?.width ?? 0, item.clientWidth];
  });
  expect(first).toBeGreaterThan((line ?? 0) * 0.7);
  await expect(page.locator(".b-note")).toBeVisible();
});

test("a line feed between Chinese characters has no width", async ({ page, device }) => {
  await openPage(page, await device({ signedIn: true }), {
    language: "zh",
    css: ".lines { white-space: pre-line }",
    body: '<p>眾人\n倒捧</p><p>眾人倒捧</p><p class="lines">眾人\n倒捧</p>',
  });
  const [feed, plain, lines] = await page.locator(".book-body p").evaluateAll((items) =>
    items.map((item) => {
      const range = document.createRange();
      range.selectNodeContents(item);
      const { width, height } = range.getBoundingClientRect();
      return { width: Math.round(width), height: Math.round(height) };
    }),
  );
  expect(feed).toEqual(plain);
  // The book can ask for the lines of the file.
  expect(lines?.height).toBeGreaterThan((plain?.height ?? 0) * 1.5);
});
