import type { Page } from "@playwright/test";
import { type Device, expect, test } from "./device";
import { epub, importBook, png } from "./epub";

// Two pages next to each other in a wide window.

test.beforeEach(({}, info) => test.skip(info.project.name === "phone", "a phone has no wide window"));

const words = Array.from({ length: 160 }, (_, index) => `第${index}段。`);
const long = words.map((word) => `<p>${word}${"今天晚上，很好的月光。".repeat(4)}</p>`).join("");

async function open(page: Page, one: Device, book: Parameters<typeof epub>[0]) {
  await importBook(one, epub(book));
  await page.goto(one.url);
  await page.getByText(book.title).first().click();
  await expect(page.locator(".reader-foot")).toContainText("%");
}

/** The first words of the paragraphs that start on the left and on the right visible page. */
const seen = (page: Page) =>
  page.evaluate(() => {
    const sheet = (document.querySelector(".reader-sheet") as HTMLElement).getBoundingClientRect();
    const middle = (sheet.left + sheet.right) / 2;
    const halves = { left: [] as string[], right: [] as string[] };
    for (const item of document.querySelectorAll(".book-body p")) {
      if ((item.closest(".reader-unit") as HTMLElement).style.visibility === "hidden") continue;
      if (!item.textContent?.trim()) continue;
      const range = document.createRange();
      range.setStart(item.firstChild as Node, 0);
      range.setEnd(item.firstChild as Node, 1);
      const box = [...range.getClientRects()].at(-1);
      if (!box || box.left < sheet.left || box.right > sheet.right) continue;
      halves[box.left < middle ? "left" : "right"].push(/^第\d+段。/.exec(item.textContent ?? "")?.[0] ?? "");
    }
    return halves;
  });

/** The number of pages next to each other. */
const columns = (page: Page) => page.locator(".reader-host").evaluate((host) => host.style.getPropertyValue("--page-columns"));

const foot = (page: Page) => page.locator(".reader-foot");

for (const rtl of [false, true]) {
  test(`two pages show the whole text in order${rtl ? ", from right to left" : ""}`, async ({ page, device }) => {
    await page.setViewportSize({ width: 1728, height: 900 });
    await open(page, await device({ testLibrary: true }), { title: "双页", rtl, chapters: { "a.xhtml": { title: "一", body: long } } });
    const all: string[] = [];
    for (let number = 1; all.length < words.length && number < 40; number++) {
      await expect(foot(page)).toContainText(`第 ${number} /`);
      const { left, right } = await seen(page);
      if (number === 1) expect(Math.min(left.length, right.length)).toBeGreaterThan(2);
      all.push(...(rtl ? [...right, ...left] : [...left, ...right]));
      await page.keyboard.press("PageDown");
    }
    expect(all).toEqual(words);
  });
}

test("the place stays when the window changes between one page and two", async ({ page, device }) => {
  await page.setViewportSize({ width: 1728, height: 900 });
  await open(page, await device({ testLibrary: true }), { title: "双页", chapters: { "a.xhtml": { title: "一", body: long } } });
  await page.keyboard.press("PageDown");
  await page.keyboard.press("PageDown");
  await expect(foot(page)).toContainText("第 3 /");
  const [first] = (await seen(page)).left;
  const shown = async () => Object.values(await seen(page)).flat();
  for (const [width, count] of [[1000, "1"], [2560, "2"], [1728, "2"]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(() => columns(page)).toBe(count);
    expect(await shown()).toContain(first);
  }
  await expect(foot(page)).toContainText("第 3 /");
  // A panel takes the space of the second page.
  await page.setViewportSize({ width: 1400, height: 900 });
  await expect.poll(() => columns(page)).toBe("2");
  await page.keyboard.press("ControlOrMeta+f");
  await expect.poll(() => columns(page)).toBe("1");
  expect(await shown()).toContain(first);
});

test("in a very wide window, the pages stay together and the empty sides still turn the page", async ({ page, device }) => {
  await page.setViewportSize({ width: 3440, height: 1000 });
  await open(page, await device({ testLibrary: true }), { title: "双页", chapters: { "a.xhtml": { title: "一", body: long } } });
  const box = await page.locator(".reader-sheet").boundingBox();
  expect(box?.width).toBeLessThan(1600);
  expect((box?.x ?? 0) * 2 + (box?.width ?? 0)).toBeCloseTo(3440, 0);
  await page.mouse.click(3400, 500);
  await expect(foot(page)).toContainText("第 2 /");
  // The text of the pages before and after is next to the sheet, but it must not show there.
  const side = (x: number) => page.screenshot({ clip: { x, y: 60, width: 900, height: 860 } });
  const [left, right] = [await side(0), await side(2540)];
  await page.addStyleTag({ content: ".book-text { color: transparent !important }" });
  expect(left.equals(await side(0))).toBe(true);
  expect(right.equals(await side(2540))).toBe(true);
  await page.mouse.click(40, 500);
  await expect(foot(page)).toContainText("第 1 /");
});

test("a cover stands in the middle, and the reader can select one page", async ({ page, device }) => {
  await page.setViewportSize({ width: 1728, height: 900 });
  const chapters = { "c.xhtml": { body: '<p><img src="p.png" alt=""/></p>' }, "a.xhtml": { title: "一", body: long } };
  await open(page, await device({ testLibrary: true }), { title: "双页", chapters, files: { "p.png": png(300, 400) } });
  // The app opens the first chapter with text or the cover, so go to the cover.
  await page.keyboard.press("PageUp");
  await expect(foot(page)).toContainText("第 1 /");
  const box = await page.locator(".book-text img").boundingBox();
  expect((box?.x ?? 0) + (box?.width ?? 0) / 2).toBeCloseTo(864, -1);
  await page.keyboard.press("PageDown");
  await expect.poll(async () => (await seen(page)).right.length).toBeGreaterThan(0);

  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "排版" }).click();
  await page.getByRole("radio", { name: "始终单页" }).click();
  await page.locator(".reader-panel").getByRole("button", { name: "关闭" }).click();
  await expect.poll(() => columns(page)).toBe("1");
  await page.reload();
  await page.getByText("双页").first().click();
  await expect(foot(page)).toContainText("%");
  expect(await columns(page)).toBe("1");
});

test("English text starts at the left, Chinese text fills the line, and the reader can change it", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  const english = `<p>${"It was a bright cold day in the wood behind the house. ".repeat(20)}</p>`;
  const css = "p { text-align: justify }";
  await importBook(one, epub({ title: "English", language: "en", css, chapters: { "a.xhtml": { title: "a", body: english } } }));
  await importBook(one, epub({ title: "中文书", css, chapters: { "a.xhtml": { title: "a", body: long } } }));
  const align = async (title: string) => {
    await page.goto(one.url);
    await page.getByText(title).first().click();
    await expect(foot(page)).toContainText("%");
    return page.locator(".book-body p").first().evaluate((item) => getComputedStyle(item).textAlign);
  };
  expect(await align("中文书")).toBe("justify");
  expect(await align("English")).toBe("start");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "排版" }).click();
  const check = page.getByRole("checkbox", { name: "两端对齐" });
  await expect(check).not.toBeChecked();
  await check.check();
  await expect(page.locator(".book-body p").first()).toHaveCSS("text-align", "justify");
  expect(await align("中文书")).toBe("justify");
});
