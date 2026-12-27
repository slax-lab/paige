/** Faults that real books of other makers showed. Each test has a small book with the same structure. */
import type { Page } from "@playwright/test";
import { type Device, expect, test } from "./device";
import { epub, importBook } from "./epub";
import { onePage } from "./select";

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
  await onePage(page);
  await openPage(page, await device({ testLibrary: true }), {
    css: "h2 { page-break-before: always } .cut { page-break-after: always }",
    body: '<div class="cut"><a id="x"></a></div><hr class="cut"/><section><h2>One</h2><p>Text</p><h2 class="next">Two</h2></section>',
  });
  expect(await pageOf(page, ".book-body h2")).toBe(1);
  // The other breaks of the book stay.
  expect(await pageOf(page, ".book-body .b-next")).toBe(2);
});

test("an empty box that goes around a picture does not make the text narrow", async ({ page, device }) => {
  await openPage(page, await device({ testLibrary: true }), {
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
  await openPage(page, await device({ testLibrary: true }), {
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

test("the page color of a book does not make a box behind the text", async ({ page, device }) => {
  await openPage(page, await device({ testLibrary: true }), {
    css: "body { background: #fff; color: #000 }",
    body: "<p>Text</p>",
  });
  const colors = () =>
    page.locator(".book-body").evaluate((body) => {
      const { backgroundColor, color } = getComputedStyle(body);
      return { background: backgroundColor, same: color === getComputedStyle(document.querySelector(".reader") as Element).color };
    });
  const themes = [{}, { paper: "sepia" }, { theme: "dark" }, { theme: "eink" }];
  for (const { theme, paper } of themes as { theme?: string; paper?: string }[]) {
    await page.evaluate(
      ([theme, paper]) => {
        const root = document.documentElement;
        if (theme) root.dataset.theme = theme;
        else delete root.dataset.theme;
        if (paper) root.dataset.paper = paper;
        else delete root.dataset.paper;
      },
      [theme, paper],
    );
    expect({ theme, paper, ...(await colors()) }).toEqual({ theme, paper, background: "rgba(0, 0, 0, 0)", same: true });
  }
});

test("a short word in a table cell does not break, and a wide table does not make the page wider", async ({ page, device }) => {
  const rows = ["xxv", "xxvii", "1"].map((number) => `<tr><td>${"The history of a very long chapter title. ".repeat(4)}</td><td class="page">${number}</td></tr>`);
  await openPage(page, await device({ testLibrary: true }), {
    css: "",
    body:
      `<table class="toc"><tr><th>CHAPTER</th><th class="page">PAGE</th></tr>${rows.join("")}</table>` +
      `<table class="wide"><tr><td>${"Verylongword".repeat(20)}</td><td>${"b".repeat(60)}</td></tr></table><p>After</p>`,
  });
  const lines = await page.locator(".b-toc .b-page").evaluateAll((cells) =>
    cells.map((cell) => {
      const range = document.createRange();
      range.selectNodeContents(cell);
      return new Set([...range.getClientRects()].map(({ top }) => Math.round(top))).size;
    }),
  );
  expect(lines).toEqual([1, 1, 1, 1]);
  const [toc, wide, line] = await page.locator(".book-body").evaluate((body) =>
    [body.querySelector(".b-toc"), body.querySelector(".b-wide"), body].map((item) => item?.getClientRects()[0]?.width ?? 0),
  );
  expect(toc).toBeLessThanOrEqual((line ?? 0) + 1);
  expect(wide).toBeLessThanOrEqual((line ?? 0) + 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("a place before hidden text opens the page before it, and not the first page", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  const lines = Array.from({ length: 200 }, (_, index) => `<p>Line ${index}. ${"Some words. ".repeat(12)}</p>`).join("");
  const hidden = `<div class="hidden">${"<p>Page list.</p>".repeat(100)}</div>`;
  const chapters = { "a.xhtml": { title: "a", body: lines + hidden } };
  const id = await importBook(one, epub({ title: "Real book", language: "en", css: ".hidden { display: none }", chapters }));
  const { length } = (await one.call<{ units: { length: number }[] }>("book.open", { id })).units[0] as { length: number };
  await one.call("book.savePlace", { id, place: { unit: "a.xhtml", start: length - 5, end: length - 5, quote: "" }, progress: 0.99, seconds: 0 });
  await page.goto(one.url);
  await page.getByText("Real book").first().click();
  await expect(page.locator(".reader-foot")).toContainText(/第 (\d+) \/ \1 页/);
  await expect(page.locator(".reader-foot")).not.toContainText("第 1 /");
});

test("no paragraph has an indent, and a space separates the paragraphs", async ({ page, device }) => {
  const text = "天色已经很晚了，他慢慢走回家去。".repeat(5);
  const typed = `\u3000\u3000${text}`;
  await openPage(page, await device({ testLibrary: true }), {
    language: "zh",
    css:
      "p { margin: 0 } .own { text-indent: 2em !important } .far { text-indent: 2em; margin-top: 3em } .box { text-indent: 10% }" +
      " .hang { text-indent: -2em; padding-left: 2em } .verse { text-indent: 0 }",
    body:
      `<p class="plain">${text}</p><p class="plain">${text}</p><p class="own">${text}</p><p class="own" style="text-indent: 32px">${text}</p>` +
      `<p class="typed">${typed}</p><div class="box"><p class="boxed" style="text-indent: inherit">${text}</p></div><p class="far">${text}</p>` +
      `<p class="hang">${text}</p><p class="verse">床前明月光</p><p class="verse">疑是地上霜</p><div class="lines">${typed}<br/>${typed}</div>`,
  });
  const items = await page.locator(".book-body :is(p, .b-lines)").evaluateAll((all) =>
    all.map((item) => {
      const range = document.createRange();
      range.selectNodeContents(item);
      const lines = [...range.getClientRects()].filter(({ width }) => width > 1);
      const box = item.getClientRects()[0] as DOMRect;
      const { fontSize, marginTop } = getComputedStyle(item);
      const size = Number.parseFloat(fontSize);
      return { name: item.className.split(" ")[0], start: ((lines[0]?.left ?? 0) - box.left) / size, space: Number.parseFloat(marginTop) / size };
    }),
  );
  expect(items.map(({ name, start }) => [name, Math.round(start * 10) / 10 + 0])).toEqual([
    ["b-plain", 0], ["b-plain", 0], ["b-own", 0], ["b-own", 0], ["b-typed", 0], ["b-boxed", 0], ["b-far", 0],
    ["b-hang", 0], ["b-verse", 0], ["b-verse", 0], ["b-lines", 0],
  ]);
  // The lines of a poem stay together, and a larger space of the book stays.
  expect(items.map(({ space }) => Math.round(space * 10) / 10)).toEqual([0, 0.6, 0.6, 0.6, 0.6, 0.6, 3, 0.6, 0, 0, 0.6]);
  await expect(page.locator(".reader-line-gap")).toHaveCount(1);
});
