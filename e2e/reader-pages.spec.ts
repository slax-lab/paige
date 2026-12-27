import type { Page } from "@playwright/test";
import { type Device, expect, test } from "./device";
import { epub, importBook, png } from "./epub";
import { onePage } from "./select";

// Content that continues on the next page. Chromium never ends the layout of a table in a column without a height,
// so each of these tests also proves that the page still answers.

const range = (count: number) => Array.from({ length: count }, (_, index) => index);
const row = (index: number, cells: number) => `<tr>${range(cells).map((cell) => `<td>行${index}格${cell}。</td>`).join("")}</tr>`;
const table = (rows: number, cells = 2) => `<table border="1">${range(rows).map((index) => row(index, cells)).join("")}</table>`;

const contents: Record<string, { body: string; words: string[] }> = {
  "a long table": { body: table(90), words: range(90).map((index) => `行${index}格1。`) },
  "a table in a table": {
    body: `<table border="1"><tr><td>${table(60)}</td></tr></table>`,
    words: range(60).map((index) => `行${index}格1。`),
  },
  "a list": {
    body: `<ul>${range(90).map((index) => `<li>第${index}项。<ol><li>内${index}项。</li></ol></li>`).join("")}</ul>`,
    words: range(90).map((index) => `内${index}项。`),
  },
  "code and quotes": {
    body:
      `<pre>${range(60).map((index) => `let a${index} = 1;`).join("\n")}</pre>` +
      `<blockquote>${range(60).map((index) => `<p>引${index}句。</p>`).join("")}${table(20)}</blockquote>`,
    words: [...range(60).map((index) => `a${index} =`), ...range(60).map((index) => `引${index}句。`), "行19格1。"],
  },
  "pictures between tables": {
    body: range(6).map((index) => `<p><img src="p.png" alt=""/></p>${table(9)}<p>图${index}后。</p>`).join(""),
    words: range(6).map((index) => `图${index}后。`),
  },
};

async function open(page: Page, device: Device, body: string) {
  const chapters = { "a.xhtml": { title: "一", body: `<p>开头。</p>${body}<p>全文到此。</p>` } };
  await importBook(device, epub({ title: "分页", chapters, files: { "p.png": png(300, 200) } }));
  await page.goto(device.url);
  await page.getByText("分页").first().click();
  await expect(page.locator(".reader-foot")).toContainText("%");
  // A panel makes the browser measure the whole page again. The fault with the tables appeared only then.
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "目录" }).click();
  await page.locator(".reader-panel").getByRole("button", { name: "关闭" }).click();
  await expect(page.locator(".reader-panel")).toHaveCount(0);
  if (await page.locator(".reader-bottom").isVisible()) await page.keyboard.press("Escape");
  await expect(page.locator(".reader-bottom")).toHaveCount(0);
}

/** The text on the page. A line is on the page if its middle is there. */
const visible = (page: Page) =>
  page.evaluate(() => {
    const frame = (document.querySelector(".reader-host") as HTMLElement).getBoundingClientRect();
    let text = "";
    const walker = document.createTreeWalker(document.querySelector(".book-body") as Node, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const range = document.createRange();
      range.selectNodeContents(node);
      const seen = [...range.getClientRects()].some(({ left, right, top, bottom }) => {
        const [x, y] = [(left + right) / 2, (top + bottom) / 2];
        return right > left && x > frame.left && x < frame.right && y > frame.top && y < frame.bottom;
      });
      if (seen) text += (node as Text).data;
    }
    return text;
  });

for (const [name, { body, words }] of Object.entries(contents)) {
  test(`${name} continues on the next page`, async ({ page, device }) => {
    await page.setViewportSize({ width: page.viewportSize()?.width === 1280 ? 1200 : 390, height: 800 });
    await open(page, await device({ testLibrary: true }), body);
    let text = "";
    let pages = 0;
    for (; pages < 60 && !text.includes("全文到此。"); pages++) {
      const number = `第 ${pages + 1} /`;
      await expect(page.locator(".reader-foot")).toContainText(number);
      text += await visible(page);
      await page.keyboard.press("ArrowRight");
    }
    expect(pages).toBeGreaterThan(1);
    expect(words.filter((word) => !text.includes(word))).toEqual([]);
  });
}

test("a very low window does not stop a page with a table", async ({ page, device }) => {
  await open(page, await device({ testLibrary: true }), table(30));
  // On a phone in landscape, the keyboard leaves almost no space.
  for (const height of [120, 90, 88, 60, 20, 700]) {
    await page.setViewportSize({ width: 700, height });
    await page.waitForTimeout(100);
    expect(await page.evaluate(() => document.querySelectorAll("tr").length)).toBe(30);
  }
  await expect(page.locator(".reader-foot")).toContainText(/第 1 \/ [23] 页/);
});

test("a footnote opens next to a chapter with a table", async ({ page, device }) => {
  await page.setViewportSize({ width: page.viewportSize()?.width === 1280 ? 1200 : 390, height: 800 });
  const note = `<p>他说<a epub:type="noteref" href="#n">[1]</a>话。</p><aside epub:type="footnote" id="n">注释的文字。</aside>`;
  await open(page, await device({ testLibrary: true }), note + table(30, 9));
  await page.locator("a[data-note]").first().click();
  await expect(page.locator(".reader-footnote-text")).toHaveText("注释的文字。");
});

test("the wheel scrolls a table that is wider and longer than the page", async ({ page, device }, info) => {
  await onePage(page);
  test.skip(info.project.name === "phone", "phones have no wheel");
  await open(page, await device({ testLibrary: true }), table(60, 24));
  // The table is as high as a page, so it starts on the next one.
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".reader-foot")).toContainText("第 2 /");
  const box = page.locator(".reader-wide");
  await box.hover();
  const foot = await page.locator(".reader-foot").textContent();
  const position = () => box.evaluate((element) => [element.scrollLeft, element.scrollTop]);
  await page.mouse.wheel(0, 200);
  await expect.poll(async () => (await position())[1]).toBeGreaterThan(0);
  await page.mouse.wheel(100, 0);
  await expect.poll(async () => (await position())[0]).toBeGreaterThan(0);
  expect(await page.locator(".reader-foot").textContent()).toBe(foot);
  // At its end, the table gives the wheel back to the pages.
  await box.evaluate((element) => element.scrollTo(0, element.scrollHeight));
  await page.waitForTimeout(300);
  await page.mouse.wheel(0, 200);
  await expect(page.locator(".reader-foot")).not.toHaveText(foot ?? "");
});

test("the page number counts the whole book, not one chapter", async ({ page, device }) => {
  const text = (name: string) => range(80).map((index) => `<p>${name}${index}。${"今天晚上，很好的月光。".repeat(8)}</p>`).join("");
  const chapters = Object.fromEntries(["甲", "乙", "丙"].map((name, index) => [`c${index}.xhtml`, { title: name, body: text(name) }]));
  const reader = await device({ testLibrary: true });
  await importBook(reader, epub({ title: "全书页码", chapters }));
  await page.goto(reader.url);
  await page.getByText("全书页码").first().click();
  const numbers = async () => {
    const found = /第 (\d+) \/ (\d+) 页/.exec((await page.locator(".reader-foot").textContent()) ?? "");
    return { now: Number(found?.[1]), all: Number(found?.[2]) };
  };
  await expect.poll(async () => (await numbers()).now).toBe(1);
  let steps = 1;
  // Reads past the end of the first chapter. The number goes on and does not start again.
  while (!(await page.locator(".reader-head").textContent())?.includes("乙")) {
    await page.keyboard.press("ArrowRight");
    steps++;
    await expect.poll(async () => (await numbers()).now).toBe(steps);
    expect(steps).toBeLessThan(100);
  }
  // Three chapters of the same length, and this is the start of the second one.
  const { now, all } = await numbers();
  expect(all / now).toBeGreaterThan(2);
  expect(all / now).toBeLessThan(3.5);
});
