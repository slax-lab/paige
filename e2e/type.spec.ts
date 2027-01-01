import type { Highlight, Question } from "../src/commands";
import { expect, test } from "./device";

test("every page uses the same font, sizes and weights", async ({ page, device }, { project }) => {
  const here = await device({ testLibrary: true, packs: "tests/fixtures/packs" });
  const { bookId } = await here.call<{ bookId: string }>("learn.start", { language: "zh" });
  const place = { unit: "text/c1-1.xhtml", start: 0, end: 2, quote: "银线" };
  await here.call<Highlight>("notes.saveHighlight", { bookId, place, color: "yellow", note: "像回家的路" });
  await here.call<Question>("ai.ask", { question: "蜗牛为什么过桥？" });

  /** The text that does not fit the standard. The text of a book and the text in a field have their own sizes. */
  const check = async (root: string, sizes: number[], weights = [400, 500]) => {
    await expect(page.locator(root).first()).toBeVisible();
    const wrong = await page.locator(root).first().evaluate(
      (element, { sizes, weights }) => {
        const found = new Set<string>();
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const text = walker.currentNode.textContent?.trim();
          const parent = walker.currentNode.parentElement;
          if (!text || !parent?.checkVisibility() || parent.closest(".book-text, .reader-slider, .menu-field, .library-cover, .library-more")) continue;
          const { fontFamily, fontSize, fontWeight } = getComputedStyle(parent);
          const fits = fontFamily.replaceAll('"', "").startsWith("Paige Dot, Noto Sans SC Variable,") && sizes.includes(Number.parseFloat(fontSize)) && weights.includes(Number(fontWeight));
          if (!fits) found.add(`${text.slice(0, 20)}: ${fontFamily.slice(0, 40)} ${fontSize} ${fontWeight}`);
        }
        return [...found];
      },
      { sizes, weights },
    );
    expect(wrong, root).toEqual([]);
  };
  const tab = (name: RegExp) => page.locator(".frame > nav").getByRole("button", { name }).click();

  await page.goto(here.url);
  await check(".frame > nav", [11, 12, 14], [400]);
  await check(".library", [11, 12, 14], [400]);
  await tab(/学习/);
  await expect(page.locator(".learn-highlight")).toBeVisible();
  await check(".learn", [13, 15, 18]);
  await page.locator(".learn-time").click();
  await check("dialog", [13, 15, 18]);
  await page.keyboard.press("Escape");
  await page.locator(".learn-highlight .learn-chat").click();
  await check("dialog", [13, 15, 18]);
  await page.keyboard.press("Escape");

  await tab(/设置/);
  const rows = page.locator(".settings-menu button.row");
  await expect(rows.first()).toBeVisible();
  for (let i = 0; i < (await rows.count()); i++) {
    await rows.nth(i).click();
    await check(".settings-page", [13, 15, 22]);
    if (project.name === "phone") await page.locator(".settings-back").click();
  }

  await tab(/书架/);
  await page.locator(".library-book-open").first().click();
  await expect(page.locator(".reader-foot")).toContainText("%");
  const { width, height } = page.viewportSize() ?? { width: 0, height: 0 };
  await page.mouse.click(width / 2, height / 2);
  for (const name of ["目录", "笔记", "本章", "提问"]) {
    await page.locator(".reader-tool", { hasText: name }).click();
    await check(".reader-panel", [13, 15, 18]);
    await page.keyboard.press("Escape");
    if (!(await page.locator(".reader-tool").first().isVisible())) await page.mouse.click(width / 2, height / 2);
  }
});
