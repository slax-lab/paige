/** The Chinese translation of an English book, made by a stand-in for `claude`. */
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import type { Highlight, TranslatedParagraph, TranslationState } from "../src/commands";
import { type Device, expect, test } from "./device";
import { epub, importBook } from "./epub";
import { clickTool, onePage, select } from "./select";

/** Translates each paragraph into "译文" with its number. It waits while the file `hold` exists and the request contains its text. */
async function translator() {
  const directory = await mkdtemp(path.join(tmpdir(), "paige-programs-"));
  const program = `#!${process.execPath}
const fs = require("node:fs");
const [directory, input] = [${JSON.stringify(directory)}, fs.readFileSync(0, "utf8")];
fs.writeFileSync(directory + "/prompt-" + Date.now(), process.argv.slice(2).join(" ") + "\\n" + process.env.MAX_THINKING_TOKENS + "\\n" + input);
const answer = () => {
  const hold = directory + "/hold";
  if (fs.existsSync(hold) && input.includes(fs.readFileSync(hold, "utf8"))) return setTimeout(answer, 20);
  const parts = input.split("@@SEG ").slice(1).map((part) => {
    const [number, text] = part.split("@@");
    const words = text.trim().split(/\\s+/).length;
    return "@@SEG " + number + "@@\\n译文" + (text.match(/n\\d+/)?.[0] ?? "") + "。" + "字".repeat(words);
  });
  const result = parts.length ? parts.join("\\n") : "{}";
  console.log(JSON.stringify({ type: "result", is_error: false, result }));
};
answer();
`;
  await writeFile(path.join(directory, "claude"), program);
  await chmod(path.join(directory, "claude"), 0o755);
  return {
    directory,
    hold: (text = "") => writeFile(path.join(directory, "hold"), text),
    prompts: async () => {
      const names = (await readdir(directory)).filter((name) => name.startsWith("prompt-")).sort();
      return Promise.all(names.map((name) => readFile(path.join(directory, name), "utf8")));
    },
  };
}

const paragraph = (number: number) => `<p>Paragraph n${number} ${"has some quiet words ".repeat(10)}here.</p>`;
const chapter = (first: number) => Array.from({ length: 20 }, (_, index) => paragraph(first + index)).join("");
const english = (title = "Quiet Words") =>
  epub({
    title,
    language: "en",
    chapters: {
      "a.xhtml": { title: "One", body: `<h1>One</h1>${chapter(100)}` },
      "b.xhtml": { title: "Two", body: `<h1>Two</h1>${chapter(200)}` },
      "c.xhtml": { title: "Three", body: `<h1>Three</h1>${chapter(300)}` },
    },
  });

const state = (device: Device, bookId: string) => device.call<TranslationState>("translation.state", { bookId });

async function open(page: Page, device: Device) {
  await onePage(page);
  await page.goto(device.url);
  await page.getByText("Quiet Words").first().click();
  await expect(page.locator(".reader-foot")).toContainText("%");
}

async function showBars(page: Page) {
  await expect(async () => {
    if (!(await page.locator(".reader-bottom").isVisible())) await page.keyboard.press("Escape");
    await expect(page.locator(".reader-bottom")).toBeVisible({ timeout: 300 });
  }).toPass();
}

async function openPanel(page: Page) {
  await showBars(page);
  await clickTool(page, "翻译");
}

/** Clicks the switch. A new book has no translation before the user turns it on. This starts the work. */
async function turnOn(page: Page) {
  await showBars(page);
  await clickTool(page, "插件");
  await page.getByRole("switch", { name: "翻译" }).click();
}

/** The first word with a number on the page. */
const firstNumber = (page: Page) =>
  page.evaluate(() => {
    const host = document.querySelector(".reader-host")?.getBoundingClientRect() as DOMRect;
    const walker = document.createTreeWalker(document.querySelector(".reader-host") as Node, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const found = /Paragraph n\d+/.exec((node as Text).data);
      if (!found || getComputedStyle(node.parentElement as Element).visibility === "hidden") continue;
      const range = document.createRange();
      range.setStart(node, found.index);
      range.setEnd(node, found.index + found[0].length);
      const box = range.getBoundingClientRect();
      if (box.left >= host.left && box.right <= host.right && box.top >= host.top && box.bottom <= host.bottom) return found[0];
    }
    return undefined;
  });

/** The first letter of the book on the page, as the number of its paragraph and the offset in it. */
const topLetter = (page: Page) =>
  page.evaluate(() => {
    const host = document.querySelector(".reader-host")?.getBoundingClientRect() as DOMRect;
    for (const [number, item] of [...document.querySelectorAll(".book-text p")].entries()) {
      const text = item.firstChild as Text;
      for (let offset = 0; offset < text.length; offset++) {
        const range = document.createRange();
        range.setStart(text, offset);
        range.setEnd(text, offset + 1);
        const box = range.getBoundingClientRect();
        if (box.width && box.left >= host.left && box.right <= host.right && box.top >= host.top && box.bottom <= host.bottom)
          return { number, offset };
      }
    }
    throw new Error("no text on the page");
  });

const onPageNow = (page: Page, letter: { number: number; offset: number }) =>
  page.evaluate(({ number, offset }) => {
    const host = document.querySelector(".reader-host")?.getBoundingClientRect() as DOMRect;
    const text = document.querySelectorAll(".book-text p")[number]?.firstChild as Text;
    const range = document.createRange();
    range.setStart(text, offset);
    range.setEnd(text, offset + 1);
    const box = range.getBoundingClientRect();
    return box.left >= host.left && box.right <= host.right && box.top >= host.top && box.bottom <= host.bottom;
  }, letter);

async function translated(device: Device, bookId: string) {
  await device.call("translation.start", { bookId });
  await expect.poll(async () => (await state(device, bookId)).status).toBe("done");
}

test("the user starts a translation and opens one paragraph, then all", async ({ page, device }, info) => {
  const claude = await translator();
  const here = await device({ testLibrary: true, programs: claude.directory, queueWait: 100 });
  await here.call("ai.select", { source: { type: "claude" } });
  const bookId = await importBook(here, english());
  await open(page, here);
  // Without a translation, the bar at the top has no button for it.
  await showBars(page);
  await expect(page.locator(".reader-top").getByRole("button", { name: "显示译文" })).toHaveCount(0);
  // Nothing goes to the model before the user turns it on.
  await clickTool(page, "插件");
  await expect(page.locator(".reader-panel")).toContainText("打开后，小舒从这一页开始处理全书。正文会分段发给 AI");
  await expect(page.locator(".reader-panel")).toContainText("由 Claude 处理。");
  expect(await claude.prompts()).toHaveLength(0);
  await page.locator(".reader-panel").getByRole("button", { name: "关闭" }).click();
  // The switch starts the work. After a stop, the panel of the translation also says what a start sends.
  await claude.hold();
  await turnOn(page);
  await expect(page.locator(".reader-panel")).toContainText("正在翻译。");
  // The switch stops the work, and turning it on again starts it.
  const work = page.getByRole("switch", { name: "翻译" });
  await work.click();
  await expect(work).not.toBeChecked();
  expect((await state(here, bookId)).status).toBe("off");
  await work.click();
  await expect(page.locator(".reader-panel")).toContainText("正在翻译。");
  await page.getByRole("button", { name: "停止翻译" }).click();
  await page.locator(".reader-panel").getByRole("button", { name: "关闭" }).click();
  await openPanel(page);
  await expect(page.locator(".reader-panel")).toContainText("由 Claude 翻译。开始后，书的正文会分段发给你选的 AI。");
  await expect(page.locator(".reader-panel")).toContainText("一本书会用掉较多额度。");
  await rm(path.join(claude.directory, "hold"));

  await page.getByRole("button", { name: "翻译全书" }).click();
  await expect(page.locator(".reader-panel")).toContainText("全书已经译好。");
  await expect(page.locator(".reader-panel")).not.toContainText("100%");
  await expect(page.getByRole("button", { name: "翻译全书" })).toHaveCount(0);
  await page.locator(".reader-panel").getByRole("button", { name: "关闭" }).click();
  await openPanel(page);
  await expect(page.locator(".reader-panel")).toContainText("全书已经译好。");
  await page.screenshot({ path: info.outputPath("panel.png") });
  // A finished translation stays finished after the user turns it off and on.
  await page.locator(".reader-panel").getByRole("button", { name: "关闭" }).click();
  await turnOn(page);
  const turned = page.getByRole("switch", { name: "翻译" });
  await expect(turned).not.toBeChecked();
  await turned.click();
  await expect(turned).toBeChecked();
  expect((await state(here, bookId)).status).toBe("off");
  await page.locator(".reader-panel").getByRole("button", { name: "关闭" }).click();
  await openPanel(page);
  await expect(page.locator(".reader-panel")).toContainText("全书已经译好。");
  await expect(page.locator(".reader-panel")).not.toContainText("100%");
  await page.locator(".reader-panel").getByRole("button", { name: "关闭" }).click();
  expect((await here.call<TranslatedParagraph[]>("translation.unit", { bookId, unit: "c.xhtml" })).length).toBe(21);
  const [first] = await claude.prompts();
  expect(first).toContain("--model sonnet");
  expect(first?.split("\n")[1]).toBe("0");

  // The sign after a paragraph opens only its own translation. It does not turn the page.
  const one = page.locator("x-translation", { hasText: "译文n100" });
  await expect(one).toBeHidden();
  const sign = page.locator("p", { hasText: "Paragraph n100" }).locator(".reader-translate");
  await sign.click();
  await expect(one).toBeVisible();
  await expect(page.locator("x-translation:visible")).toHaveCount(1);
  await page.screenshot({ path: info.outputPath("one.png") });
  await sign.click();
  await expect(one).toBeHidden();

  await showBars(page);
  await page.locator(".reader-top").getByRole("button", { name: "显示译文" }).click();
  await expect(page.locator(".reader-host")).toHaveAttribute("data-translated", "true");
  await expect(one).toBeVisible();
  await expect(sign).toBeHidden();
  await page.keyboard.press("Escape");
  await page.screenshot({ path: info.outputPath("all.png") });
  await showBars(page);
  await page.locator(".reader-top").getByRole("button", { name: "显示译文" }).click();
  await expect(one).toBeHidden();
});

test("the button says when the page has no translation yet", async ({ page, device }, info) => {
  const claude = await translator();
  await claude.hold("Paragraph n3");
  const here = await device({ testLibrary: true, programs: claude.directory, queueWait: 100 });
  await here.call("ai.select", { source: { type: "claude" } });
  const bookId = await importBook(here, english());
  await here.call("translation.start", { bookId });
  await expect.poll(async () => (await here.call<TranslatedParagraph[]>("translation.unit", { bookId, unit: "b.xhtml" })).length).toBe(21);
  await open(page, here);
  await page.setViewportSize({ width: 320, height: 700 });
  const notice = page.getByText("这一页还没有译文。");

  // This page has its translation.
  await showBars(page);
  await page.locator(".reader-top").getByRole("button", { name: "显示译文" }).click();
  await expect(page.locator("x-translation:visible").first()).toBeVisible();
  await expect(notice).toHaveCount(0);
  await page.locator(".reader-top").getByRole("button", { name: "显示译文" }).click();
  await expect(page.locator(".reader-host")).toHaveAttribute("data-translated", "false");

  await page.locator(".reader-progress").click();
  await page.locator(".reader-panel").getByRole("button", { name: "Three" }).click();
  await expect.poll(() => firstNumber(page)).toBe("Paragraph n300");
  await showBars(page);
  await page.locator(".reader-top").getByRole("button", { name: "显示译文" }).click();
  await expect(page.locator(".reader-host")).toHaveAttribute("data-translated", "true");
  await expect(notice).toBeVisible();
  await page.screenshot({ path: info.outputPath("untranslated.png") });
  await page.locator(".reader-top").getByRole("button", { name: "显示译文" }).click();
  await expect(notice).toHaveCount(0);
  await page.locator(".reader-top").getByRole("button", { name: "显示译文" }).click();
  await expect(notice).toBeVisible();

  // The notice leaves when the translation arrives.
  await rm(path.join(claude.directory, "hold"));
  await expect(page.locator("x-translation", { hasText: "译文n300" })).toBeVisible();
  await expect(notice).toHaveCount(0);
});

test("places and the page stay the same with a translation", async ({ page, device }) => {
  const claude = await translator();
  const here = await device({ testLibrary: true, programs: claude.directory, queueWait: 100 });
  await here.call("ai.select", { source: { type: "claude" } });
  const bookId = await importBook(here, english());
  await translated(here, bookId);
  await open(page, here);
  for (let turn = 0; turn < 2; turn++) await page.keyboard.press("ArrowRight");
  await expect.poll(() => firstNumber(page)).not.toBe("Paragraph n100");
  const top = await topLetter(page);
  expect(top.number).toBeGreaterThan(0);

  await showBars(page);
  await page.locator(".reader-top").getByRole("button", { name: "显示译文" }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator("x-translation").first()).toBeVisible();
  await expect.poll(() => onPageNow(page, top)).toBe(true);

  // A highlight has the same offsets with and without the translation.
  const before = (await firstNumber(page)) as string;
  await select(page, before);
  await page.getByRole("button", { name: "划线", exact: true }).click();
  await expect(page.locator('.reader-mark[data-style="line"]')).toHaveCount(1);
  const highlight = async () => (await here.call<{ highlights: Highlight[] }>("notes.list", { bookId })).highlights[0]?.place;
  const place = await highlight();
  expect(place?.quote).toBe(before);
  const items = await here.call<TranslatedParagraph[]>("translation.unit", { bookId, unit: "a.xhtml" });
  const own = items.find((item) => item.text.includes(before.slice(10)));
  expect(own?.place.start).toBe(place?.start);
  const covers = () =>
    page.evaluate((text) => {
      const mark = document.querySelector('.reader-mark[data-style="line"]')?.getBoundingClientRect() as DOMRect;
      const found = [...document.querySelectorAll(".book-text p")].find((item) => item.textContent?.includes(text));
      const range = document.createRange();
      range.setStart(found?.firstChild as Node, 0);
      range.setEnd(found?.firstChild as Node, text.length);
      const box = range.getBoundingClientRect();
      return Math.abs(mark.left - box.left) < 2 && Math.abs(mark.top - box.top) < 4;
    }, before);
  await expect.poll(covers).toBe(true);
  await showBars(page);
  await page.locator(".reader-top").getByRole("button", { name: "显示译文" }).click();
  await expect(page.locator("x-translation").first()).toBeHidden();
  await expect.poll(covers).toBe(true);
  // The page is the same one as before.
  await expect.poll(() => topLetter(page)).toEqual(top);
});

test("a translation that arrives does not move the page", async ({ page, device }, info) => {
  const claude = await translator();
  await claude.hold();
  const here = await device({ testLibrary: true, programs: claude.directory, queueWait: 100 });
  await here.call("ai.select", { source: { type: "claude" } });
  const bookId = await importBook(here, english());
  await open(page, here);
  await showBars(page);
  await page.keyboard.press("Escape");
  for (let turn = 0; turn < 3; turn++) await page.keyboard.press("ArrowRight");
  await expect.poll(() => firstNumber(page)).not.toBe("Paragraph n100");
  const before = (await firstNumber(page)) as string;
  const box = () => page.locator("p", { hasText: before }).evaluate((item) => {
    const { left, top } = item.getClientRects()[0] as DOMRect;
    return [Math.round(left), Math.round(top)];
  });
  const at = await box();
  await here.call("translation.start", { bookId });
  await rm(path.join(claude.directory, "hold"));
  await expect(page.locator("p", { hasText: before }).locator(".reader-translate")).toHaveCount(1);
  expect(await box()).toEqual(at);
  // The pages before get their translation when the user goes back.
  await expect(page.locator("p", { hasText: "Paragraph n100" }).locator(".reader-translate")).toHaveCount(0);
  await expect.poll(async () => (await state(here, bookId)).status).toBe("done");
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator("p", { hasText: "Paragraph n100" }).locator(".reader-translate")).toHaveCount(1);

  // The notice leaves the bar free, and the panel takes its place.
  const notice = page.getByRole("status", { name: "翻译" });
  await expect(notice).toContainText("已经译好。");
  await showBars(page);
  await page.screenshot({ path: info.outputPath("notice.png") });
  const [bar, above] = await Promise.all([page.locator(".reader-bottom").boundingBox(), notice.boundingBox()]);
  expect((above?.y ?? 0) + (above?.height ?? 0)).toBeLessThanOrEqual(bar?.y ?? 0);
  // The notice does not cover the undo of a highlight.
  await page.keyboard.press("Escape");
  await select(page, (await firstNumber(page)) as string);
  await page.getByRole("button", { name: "划线", exact: true }).click();
  const mark = (await page.locator('.reader-mark[data-style="line"]').first().boundingBox()) as DOMRect;
  await page.mouse.click(mark.x + mark.width / 2, mark.y + mark.height / 2);
  await page.locator(".reader-popover").getByRole("button", { name: "删除" }).click();
  await showBars(page);
  await page.locator(".reader-undo").click();
  await expect(page.locator('.reader-mark[data-style="line"]')).not.toHaveCount(0);
  await openPanel(page);
  await expect(notice).toHaveCount(0);
  await page.getByRole("button", { name: "删除译文" }).click();
  await page.getByRole("button", { name: "确定删除" }).click();
  await expect(page.locator(".reader-translate")).toHaveCount(0);
  expect((await state(here, bookId)).done).toBe(0);
});

test("a phone without a computer waits, and a Chinese book has no button", async ({ page, device }) => {
  const phone = await device({ testLibrary: true, phone: true });
  await importBook(phone, english());
  await open(page, phone);
  await turnOn(page);
  await expect(page.locator(".reader-panel")).toContainText("现在没有电脑在线。");
  await expect(page.locator(".reader-panel")).toContainText("在等电脑开始。");
  await page.getByRole("button", { name: "停止翻译" }).click();
  await expect(page.getByRole("button", { name: "翻译全书" })).toBeVisible();

  const body = "<p>今天晚上，很好的月光。</p>".repeat(20);
  await importBook(phone, epub({ title: "月光", chapters: { "a.xhtml": { title: "一", body } } }));
  await page.goto(phone.url);
  await page.getByText("月光").first().click();
  await expect(page.locator(".reader-foot")).toContainText("%");
  await showBars(page);
  await expect(page.locator(".reader-tools").getByRole("button", { name: "提问" })).toBeVisible();
  await clickTool(page, "插件");
  await expect(page.getByRole("switch", { name: "人物" })).toBeVisible();
  await expect(page.getByRole("switch", { name: "翻译" })).toHaveCount(0);
  await page.locator(".reader-panel").getByRole("button", { name: "关闭" }).click();
  await showBars(page);
  await page.getByRole("button", { name: "更多", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "更多" }).getByRole("button")).toHaveText(["搜索", "插件", "排版"]);
});

test("each book remembers if it shows its translation, and turning it off hides everything", async ({ page, device }) => {
  const claude = await translator();
  const here = await device({ testLibrary: true, programs: claude.directory, queueWait: 100 });
  await here.call("ai.select", { source: { type: "claude" } });
  const bookId = await importBook(here, english());
  const other = await importBook(here, english("Loud Words"));
  await translated(here, bookId);
  await translated(here, other);
  await open(page, here);
  await showBars(page);
  await page.locator(".reader-top").getByRole("button", { name: "显示译文" }).click();
  await expect(page.locator("x-translation").first()).toBeVisible();
  await page.goto(here.url);
  await page.getByText("Loud Words").first().click();
  await expect(page.locator(".reader-translate").first()).toBeVisible();
  await expect(page.locator("x-translation").first()).toBeHidden();

  const asked = (await claude.prompts()).length;
  await showBars(page);
  await clickTool(page, "插件");
  const toggle = page.getByRole("switch", { name: "翻译" });
  await toggle.click();
  await expect(page.locator(".reader-translate")).toHaveCount(0);
  await expect(page.locator(".reader-top").getByRole("button", { name: "显示译文" })).toHaveCount(0);
  await toggle.click();
  await expect(page.locator(".reader-translate").first()).toBeVisible();
  // The whole book is still ready, so there is nothing to start.
  await expect(page.locator(".reader-panel")).toContainText("全书已经译好。");
  await expect(page.getByRole("button", { name: "继续" })).toHaveCount(0);
  expect((await claude.prompts()).length).toBe(asked);
  // The notice about the first book waits until the panel closes, also next to a panel at the side.
  const notice = page.getByRole("status", { name: "翻译" });
  const old = page.viewportSize();
  for (const size of [{ width: 390, height: 700 }, { width: 852, height: 393 }, { width: 1200, height: 720 }]) {
    await page.setViewportSize(size);
    await expect(page.locator(".reader-ready")).toBeAttached();
    await expect(notice).toBeHidden();
  }
  if (old) await page.setViewportSize(old);
  await page.locator(".reader-panel").getByRole("button", { name: "关闭" }).click();
  await expect(notice).toContainText("《Quiet Words》已经译好。");
});

test("the user leaves during the work and hears once that the book is ready", async ({ page, device }, info) => {
  const claude = await translator();
  await claude.hold();
  const here = await device({ testLibrary: true, programs: claude.directory, queueWait: 100 });
  await here.call("ai.select", { source: { type: "claude" } });
  const bookId = await importBook(here, english());
  await open(page, here);
  await turnOn(page);
  await expect(page.locator(".reader-panel")).toContainText("正在翻译。");
  await expect(page.locator(".reader-panel")).toContainText("你可以离开这里");
  await page.setViewportSize({ width: 320, height: 700 });
  await page.screenshot({ path: info.outputPath("leave.png") });
  // The first request has only the page of the user.
  await expect.poll(async () => (await claude.prompts()).length).toBe(1);
  const [first] = await claude.prompts();
  expect(first).toContain("Paragraph n100");
  expect(first).not.toContain("Paragraph n110");

  await page.goto(here.url);
  const notice = page.getByRole("status", { name: "翻译" });
  await expect(page.getByText("Quiet Words").first()).toBeVisible();
  await expect(notice).toHaveCount(0);
  await rm(path.join(claude.directory, "hold"));
  await expect.poll(async () => (await state(here, bookId)).status).toBe("done");
  await expect(notice).toContainText("《Quiet Words》已经译好。");
  await page.screenshot({ path: info.outputPath("ready.png") });
  await notice.getByRole("button", { name: "打开" }).click();
  await expect(page.locator(".reader-foot")).toContainText("%");
  await expect(notice).toHaveCount(0);
  await page.goto(here.url);
  await expect(page.getByText("Quiet Words").first()).toBeVisible();
  expect(await here.call("translation.finished", {})).toEqual([]);
  await expect(notice).toHaveCount(0);
});
