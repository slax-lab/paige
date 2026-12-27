import type { Page } from "@playwright/test";
import { expect, test } from "./device";
import { epub, importBook } from "./epub";

const closing = [..."！？：；。，、"];
const pairs = [
  ...closing.flatMap((sign) => [..."”’」』）》】“‘「『（《【"].map((next) => sign + next)),
  ...["”。", "’。", "”，", "」。", "」「", "）（", "』」", "》、", "“「", "‘『", "「『", "“《", "（《"],
];

// The fonts of the settings, and fonts that a book can ask for. Traditional fonts put 。 and ， in the middle of the square.
const looks = [
  { font: "book", css: "" },
  { font: "sans", css: "" },
  { font: "kai", css: "" },
  { font: "book", css: "font-weight: 700" },
  { font: "book", css: "font-style: italic" },
  { font: "book", css: "font-family: 'Songti TC'" },
  { font: "book", css: "font-family: 'PingFang TC'" },
  { font: "book", css: "font-family: 'Kaiti TC'" },
];

/** Draws only the first or only the second sign of each pair, and returns the left and right edge of its ink in pixels. */
async function ink(page: Page, which: 0 | 1): Promise<{ left: number; right: number }[]> {
  await page.evaluate((which) => {
    const ranges = [...document.querySelectorAll(".book-body p")].map((cell) => {
      const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      let left = 1 + which;
      for (let node = walker.nextNode() as Text; node; node = walker.nextNode() as Text) {
        if (left < node.length) return new StaticRange({ startContainer: node, startOffset: left, endContainer: node, endOffset: left + 1 });
        left -= node.length;
      }
      throw new Error("the pair is not complete");
    });
    CSS.highlights.set("seen", new Highlight(...ranges));
    // The screenshot must show the new colors.
    return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, which);
  const picture = (await page.screenshot()).toString("base64");
  return page.evaluate(async (picture) => {
    const bytes = Uint8Array.from(atob(picture), (letter) => letter.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const canvas = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height });
    const context = canvas.getContext("2d") as CanvasRenderingContext2D;
    context.drawImage(image, 0, 0);
    const scale = image.width / innerWidth;
    return [...document.querySelectorAll(".book-body p")].map((cell) => {
      const box = cell.getBoundingClientRect();
      const [width, height] = [Math.floor(box.width * scale), Math.floor(box.height * scale)];
      const { data } = context.getImageData(Math.round(box.left * scale), Math.round(box.top * scale), width, height);
      let [left, right] = [width, -1];
      for (let index = 0; index < width * height; index++) {
        // The first pixel is paper.
        if ((data[0] ?? 0) - (data[index * 4] ?? 0) < 90) continue;
        left = Math.min(left, index % width);
        right = Math.max(right, index % width);
      }
      return { left: left / scale, right: right / scale };
    });
  }, picture);
}

test("the ink of two signs never overlaps, in each font", async ({ page, device }) => {
  test.setTimeout(90_000);
  // All pairs fit into this window. A higher one only adds empty paper, and WebKit needs a long time to read a large picture.
  await page.setViewportSize({ width: 1280, height: 800 });
  const one = await device({ testLibrary: true });
  await page.goto(one.url);
  const body = pairs.map((pair) => `<p>中${pair}中</p>`).join("");
  for (const [index, { font, css }] of looks.entries()) {
    const title = `Signs ${index}`;
    // The space between the rows keeps the tail of a comma out of the cell below it.
    const style = `p { display: inline-block; width: 4.4em; margin: 4px 0; text-indent: 0; ${css} }`;
    await importBook(one, epub({ title, css: style, chapters: { "a.xhtml": { title: "a", body } } }));
    await page.evaluate((font) => localStorage.setItem("reader", JSON.stringify({ font, size: 32, lineHeight: 1.3, mode: "scroll" })), font);
    await page.goto(one.url);
    await page.getByText(title).first().click();
    await expect(page.locator(".reader-foot")).toContainText("%");
    await page.addStyleTag({ content: ".book-text { color: transparent !important } ::highlight(seen) { color: #000 }" });
    // WebKit draws no highlight in text that a finger selects without the system.
    await page.locator(".reader-host").evaluate((host) => host.removeAttribute("data-touch"));
    const last = await page.locator(".book-body p").last().boundingBox();
    expect((last?.y ?? 0) + (last?.height ?? 800)).toBeLessThan(800);
    const [first, second] = [await ink(page, 0), await ink(page, 1)];
    const wrong = pairs.flatMap((pair, at) => {
      const gap = (second[at]?.left ?? 0) - (first[at]?.right ?? 0);
      return first[at]?.right !== undefined && first[at].right > 0 && gap > 0 ? [] : [`${pair} ${(gap / 32).toFixed(2)}`];
    });
    expect.soft(wrong, `${font} ${css}`).toEqual([]);
  }
});

test("a poem has no wide gaps between its words", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  const words = "In my youth Father William replied to his son that he feared it might injure the brain ".repeat(3);
  const body = [
    `<p>${words}<br/>${words}</p>`,
    `<p>${words}</p>`,
    `<p>${words}<br/> </p>`,
    `<p>${words}<br/><em> </em><br/></p>`,
    `<p style="text-align: justify">${words}<br/>${words}</p>`,
    `<p class="middle">${words}<br/>${words}</p>`,
    `<div class="middle"><p>${words}<br/>${words}</p></div>`,
    `<blockquote>${words}<br/>${words}</blockquote>`,
  ].join("");
  const css = "p { text-align: left } .middle, .middle p { text-align: center }";
  await importBook(one, epub({ title: "Poem", language: "en", css, chapters: { "a.xhtml": { title: "a", body } } }));
  const alignments = async (align: "justify" | "start") => {
    await page.goto(one.url);
    await page.evaluate((align) => localStorage.setItem("reader", JSON.stringify({ align })), align);
    await page.reload();
    await page.getByText("Poem").first().click();
    await expect(page.locator(".reader-foot")).toContainText("%");
    return page.locator(".book-body :is(p, blockquote)").evaluateAll((items) => items.map((item) => getComputedStyle(item).textAlign));
  };
  expect(await alignments("justify")).toEqual(["start", "justify", "justify", "justify", "start", "center", "center", "start"]);
  expect(await alignments("start")).toEqual(["start", "start", "start", "start", "start", "center", "center", "start"]);
});

test("a paragraph keeps its own style in a book with its own fonts", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  const body = '<p style="text-align: center">中：“好。”中</p><p style="text-align: center">中</p>';
  await importBook(one, epub({ title: "Own style", css: "p { font-family: serif }", chapters: { "a.xhtml": { title: "a", body } } }));
  await page.goto(one.url);
  await page.getByText("Own style").first().click();
  await expect(page.locator(".reader-foot")).toContainText("%");
  await expect(page.locator(".book-body p").first()).toHaveCSS("text-align", "center");
});
