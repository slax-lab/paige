import type { Page } from "@playwright/test";
import { type Device, expect, test } from "./device";
import { epub, importBook } from "./epub";
import { clickTool } from "./select";

/** A synthetic font. It has only "a", "b", "“" and "中", and each of them is two characters wide. */
const wide =
  "AAEAAAAKAIAAAwAgT1MvMkVCH5kAAAEoAAAAYGNtYXAgl079AAABkAAAAEhnbHlm383fzAAAAeAAAAA0aGVhZDGoBMoAAACsAAAANmhoZWEHCgtWAAAA5AAAACRobXR4CDQAZAAAAYgAAAAGbG9jYQAaAA0AAAHYAAAABm1heHAABAAGAAABCAAAACBuYW1lRz1wbgAAAhQAAABXcG9zdAADAAAAAAJsAAAAIAABAAAAAQAACcD9dF8PPPUAAwPoAAAAAOdU4JcAAAAA51TglwBkAAADhAK8AAAAAwACAAAAAAAAAAEAAAMg/zgAAAfQAGQETAOEAAEAAAAAAAAAAAAAAAAAAAABAAEAAAACAAQAAQAAAAAAAgAAAAAAAAAAAAAAAAAAAAAAAwfQAZAABQAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAAABCAAAAAAAAAAAAAAAPz8/PwAAAGFOLQMg/zgAAAMgAMgAAAAAAAAAAAAAAAAAAAAgAAAH0ABkAGQAAAAAAAIAAAADAAAAFAADAAEAAAAUAAQANAAAAAgACAACAAAAYiAcTi3//wAAAGEgHE4t//8AAN/lsdQAAQAIAAAAAAAAAAEAAQAAAA0AGgAAAAEAZAAAA4QCvAADAAAzESERZAMgArz9RAAAAQBkAAADhAK8AAMAADMRIRFkAyACvP1EAAAAAAQANgABAAAAAAABAAQAAAABAAAAAAACAAcABAADAAEECQABAAgACwADAAEECQACAA4AE1dpZGVSZWd1bGFyAFcAaQBkAGUAUgBlAGcAdQBsAGEAcgAAAwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";

/** The fonts of the computer do not matter here: only fonts with a name in `installed` exist, and all look like `wide`. */
async function install(page: Page, installed: string[]) {
  await page.addInitScript(
    ({ installed, wide }) => {
      const Real = window.FontFace;
      window.FontFace = class extends Real {
        constructor(family: string, source: string | BufferSource, descriptors?: FontFaceDescriptors) {
          const found = installed.some((name) => String(source).includes(`local("${name}")`));
          const bytes = Uint8Array.from(atob(wide), (letter) => letter.charCodeAt(0));
          if (found) super(family, bytes, descriptors);
          // The app's own files stay.
          else super(family, String(source).includes("local(") ? 'local("No such font")' : source, descriptors);
        }
      };
    },
    { installed, wide },
  );
}

const book = (title: string, body: string, language = "zh", css = "") =>
  epub({ title, language, css, chapters: { "a.xhtml": { title: "1", body: `<p>${body}</p>` } } });
const chinese = `中aba中“中${"从前有一只蜗牛，它走得很慢。".repeat(20)}`;
const english = `ab “ab ${"The snail walks slowly. ".repeat(20)}`;

async function open(page: Page, one: Device, title: string) {
  await page.goto(one.url);
  // Justified text has wider spaces, so the test could not measure the font.
  await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem("reader") ?? "{}");
    localStorage.setItem("reader", JSON.stringify({ ...saved, align: "start" }));
  });
  await page.reload();
  await page.locator(".library-book-open", { hasText: title }).click();
  await expect(page.locator(".reader-foot")).toContainText("%");
}

async function openLayout(page: Page, one: Device, title: string) {
  await open(page, one, title);
  await page.locator(".reader-stage").click();
  await clickTool(page, "排版");
}

/** Tells for the first of each sign in the text if `wide` draws it. The text must not be justified. */
const isWide = (page: Page, signs: string[]) =>
  page.evaluate((signs) => {
    const body = document.querySelector(".book-text .book-body") as HTMLElement;
    const size = Number.parseFloat(getComputedStyle(body).fontSize);
    return signs.map((sign) => {
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
        const index = node.data.indexOf(sign);
        if (index < 0) continue;
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + 1);
        return range.getBoundingClientRect().width / size > 1.7;
      }
      return undefined;
    });
  }, signs);

test("the Chinese font and the English font are separate, and stay after a restart", async ({ page, device }) => {
  await install(page, ["TsangerXuanSanM-W04", "Brela"]);
  const one = await device({ testLibrary: true });
  await importBook(one, book("蜗牛", chinese));
  await openLayout(page, one, "蜗牛");
  const han = page.getByRole("radiogroup", { name: "中文字体" });
  const latin = page.getByRole("radiogroup", { name: "英文字体" });

  await latin.getByRole("radio", { name: "Brela" }).click();
  await expect.poll(async () => (await isWide(page, ["b"]))[0]).toBe(true);
  // The Chinese font still draws the Chinese text and its quotation marks.
  expect(await isWide(page, ["中", "“"])).toEqual([false, false]);

  await latin.getByRole("radio", { name: "跟随中文字体" }).click();
  await expect.poll(async () => (await isWide(page, ["b"]))[0]).toBe(false);
  await han.getByRole("radio", { name: "仓耳玄三" }).click();
  await expect.poll(() => isWide(page, ["中", "b"])).toEqual([true, true]);

  await open(page, one, "蜗牛");
  await expect.poll(() => isWide(page, ["中", "b"])).toEqual([true, true]);
});

test("fonts that are not on the device are hidden", async ({ page, device }) => {
  await install(page, []);
  const one = await device({ testLibrary: true });
  await importBook(one, book("蜗牛", chinese));
  await importBook(one, book("Snail", english, "en"));
  await openLayout(page, one, "蜗牛");
  const fonts = (name: string) => page.getByRole("radiogroup", { name, exact: true }).getByRole("radio");
  // The app contains only Noto Sans SC and Ubuntu.
  await expect(fonts("中文字体")).toHaveText(["书中字体", "宋体", "黑体", "楷体", "Noto Sans SC"]);
  await expect(fonts("英文字体")).toHaveText(["跟随中文字体", "Ubuntu"]);
  for (const name of ["Brela", "Inter", "Source Serif 4", "Literata", "仓耳玄三", "仓耳云黑", "Noto Serif SC", "霞鹜文楷"]) {
    await expect(page.getByRole("radio", { name })).toHaveCount(0);
  }
  await expect(page.getByText("灰色的字体没有安装在这台设备上")).toHaveCount(0);

  await openLayout(page, one, "Snail");
  await expect(fonts("字体")).toHaveText(["书中字体", "衬线体", "无衬线体", "Ubuntu"]);
});

test("only installed device fonts appear alongside the built-in fonts", async ({ page, device }) => {
  await install(page, ["TsangerXuanSanM-W04"]);
  const one = await device({ testLibrary: true });
  await importBook(one, book("蜗牛", chinese));
  await openLayout(page, one, "蜗牛");
  const han = page.getByRole("radiogroup", { name: "中文字体" });
  const latin = page.getByRole("radiogroup", { name: "英文字体" });
  await expect(han.getByRole("radio", { name: "仓耳玄三" })).toBeVisible();
  await expect(han.getByRole("radio")).toHaveText(["书中字体", "宋体", "黑体", "楷体", "Noto Sans SC", "仓耳玄三"]);
  await expect(latin.getByRole("radio")).toHaveText(["跟随中文字体", "Ubuntu"]);
});

test("an English book uses the English font, also over the font of the book", async ({ page, device }) => {
  await install(page, ["Brela-Regular"]);
  const one = await device({ testLibrary: true });
  await importBook(one, book("Snail", english, "en", "p { font-family: monospace }"));
  await openLayout(page, one, "Snail");
  const fonts = page.getByRole("radiogroup", { name: "字体" });
  await fonts.getByRole("radio", { name: "Brela" }).click();
  // The quotation mark belongs to the English text here.
  await expect.poll(() => isWide(page, ["a", "“"])).toEqual([true, true]);
  await fonts.getByRole("radio", { name: "书中字体" }).click();
  await expect.poll(async () => (await isWide(page, ["b"]))[0]).toBe(false);
});

test("a selected font that is gone does not break the page", async ({ page, device }) => {
  await install(page, []);
  const one = await device({ testLibrary: true });
  await importBook(one, book("蜗牛", chinese));
  await page.goto(one.url);
  await page.evaluate(() => localStorage.setItem("reader", JSON.stringify({ font: "yunhei", latin: "brela" })));
  await open(page, one, "蜗牛");
  expect(await isWide(page, ["中"])).toEqual([false]);
});

test("the fonts in the app draw the text without other fonts on the device", async ({ page, device }) => {
  await install(page, []);
  const one = await device({ testLibrary: true });
  await importBook(one, book("蜗牛", chinese));
  await openLayout(page, one, "蜗牛");
  const loaded = () =>
    page.evaluate(() => {
      const names = [...document.fonts].filter((font) => font.status === "loaded").map((font) => font.family.replace(/["']/g, ""));
      return [...new Set(names)].sort();
    });
  // The shelf already uses some of the files of Noto Sans SC.
  const notoFiles = () =>
    page.evaluate(() => [...document.fonts].filter(({ family, status }) => family.includes("Noto Sans SC") && status === "loaded").length);
  expect(await loaded()).toEqual(["Noto Sans SC Variable"]);
  await page.getByRole("radio", { name: "Ubuntu" }).click();
  await expect.poll(loaded).toContain("paige-ubuntu-letters");
  const before = await notoFiles();
  await page.getByRole("radio", { name: "Noto Sans SC" }).click();
  await expect.poll(notoFiles).toBeGreaterThan(before);
});

test("Chinese words in an English book have the Chinese font", async ({ page, device }) => {
  await install(page, ["TsangerXuanSanM-W04", "Brela"]);
  const one = await device({ testLibrary: true });
  await importBook(one, book("Mixed", `中 ${english}`, "en"));
  await openLayout(page, one, "Mixed");
  await page.getByRole("radiogroup", { name: "中文字体" }).getByRole("radio", { name: "仓耳玄三" }).click();
  await page.getByRole("radiogroup", { name: "英文字体" }).getByRole("radio", { name: "Ubuntu" }).click();
  await expect.poll(() => isWide(page, ["中", "b"])).toEqual([true, false]);
  await page.getByRole("radiogroup", { name: "英文字体" }).getByRole("radio", { name: "Brela" }).click();
  await expect.poll(() => isWide(page, ["b"])).toEqual([true]);
  // A translation is Chinese text in an English book.
  const family = await page.locator(".book-text p").first().evaluate((item) => {
    const translation = document.createElement("x-translation");
    item.append(translation);
    return getComputedStyle(translation).fontFamily;
  });
  expect(family).toMatch(/^"?paige-brela-letters"?, "?paige-xuansan"?,/);
});

test("the English font also draws the letters where a Chinese book has its own font", async ({ page, device }) => {
  await install(page, ["Brela"]);
  const one = await device({ testLibrary: true });
  const css = "p { font-family: serif } @media all { b { font-family: Mine, serif } } code { font-family: Courier }";
  const body = `中aba“中</p><p><b>啊bab</b><i style="font-family: serif">吧bbb</i><code>obo</code>${"从前有一只蜗牛。".repeat(20)}`;
  await importBook(one, book("蜗牛", body, "zh", css));
  await openLayout(page, one, "蜗牛");
  await page.getByRole("radio", { name: "Brela" }).click();
  await expect.poll(() => isWide(page, ["b", "中", "“"])).toEqual([true, false, false]);
  const wideIn = (selector: string) =>
    page.locator(`.book-text ${selector}`).evaluate((item) => {
      const range = document.createRange();
      range.setStart(item.lastChild as Text, 1);
      range.setEnd(item.lastChild as Text, 2);
      return range.getBoundingClientRect().width / Number.parseFloat(getComputedStyle(item).fontSize) > 1.7;
    });
  expect([await wideIn("b"), await wideIn("i"), await wideIn("code")]).toEqual([true, true, false]);
  await page.getByRole("radio", { name: "跟随中文字体" }).click();
  await expect.poll(() => wideIn("b")).toBe(false);
});

test("an English paragraph in a Chinese book has English quotation marks", async ({ page, device }) => {
  await install(page, ["Brela"]);
  const one = await device({ testLibrary: true });
  await importBook(one, book("蜗牛", `“The snail walks slowly to the old garden wall.”</p><p>${"从前有一只蜗牛。".repeat(30)}`));
  await openLayout(page, one, "蜗牛");
  expect(await isWide(page, ["“"])).toEqual([false]);
  await page.getByRole("radio", { name: "Brela" }).click();
  await expect.poll(() => isWide(page, ["“"])).toEqual([true]);
});

test("a Chinese paragraph in an English book has Chinese quotation marks", async ({ page, device }) => {
  await install(page, ["Brela"]);
  const one = await device({ testLibrary: true });
  await importBook(one, book("Mixed", `“从前有一只蜗牛，它读了 Alice’s Adventures 这本书。”</p><p>${"The snail walks slowly. ".repeat(40)}`, "en"));
  await openLayout(page, one, "Mixed");
  await page.getByRole("radio", { name: "Brela" }).click();
  await expect.poll(() => isWide(page, ["a", "“"])).toEqual([true, false]);
  // The apostrophe belongs to the English word.
  const fontOf = (selector: string) => page.locator(selector).first().evaluate((item) => getComputedStyle(item).fontFamily);
  expect(await fontOf(".reader-latin-mark")).toMatch(/^"?paige-brela"?,/);
  expect(await fontOf(".reader-han")).toMatch(/^"?paige-brela-letters"?,/);
});
