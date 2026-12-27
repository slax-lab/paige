import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expect, test } from "./device";
import { importBook, sampleBook } from "./epub";
import { clickTool } from "./select";

// The Android app paints the areas of the clock and the home bar with the colour that shell.js reports.
// This runs the real shell.js. MainActivity.kt has the other side.

const bars = (page: Page) => page.evaluate(() => (window as unknown as { bars: string }).bars);
/** The colour that the user sees behind the text, in the form that Android can read. */
const paper = (page: Page) =>
  page.evaluate(() => {
    const color = getComputedStyle(document.querySelector(".reader") ?? document.body).backgroundColor;
    return `#${(color.match(/\d+/g) ?? []).map((part) => Number(part).toString(16).padStart(2, "0")).join("")}`;
  });

test("the bars of Android have the colour of the page", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await importBook(one, sampleBook());
  await page.addInitScript(`
    window.PaigeActivity = { update: (reading, paper) => (window.bars = paper), touch() {}, refreshScreen() {} };
    window.__TAURI_INTERNALS__ = { invoke: async () => [], convertFileSrc: String };
    ${readFileSync("src-tauri/src/shell.js", "utf8")}
    delete window.__TAURI_INTERNALS__;`);
  await page.setViewportSize({ width: 400, height: 800 });
  await page.goto(one.url);
  await page.getByText(/呐喊/).first().click();
  await expect(page.locator(".reader-foot")).toContainText("%");
  const back = () => page.evaluate(() => void window.dispatchEvent(new Event("paige:back", { cancelable: true })));

  await page.keyboard.press("Escape");
  await clickTool(page, "排版");
  for (const [name, color] of [
    ["米黄", "#f5ecd9"],
    ["深色", "#151a16"],
    ["墨水屏", "#ffffff"],
    ["浅色", "#f6f8f4"],
    ["米黄", "#f5ecd9"],
  ] as const) {
    await page.locator(".reader-panel").getByText(name, { exact: true }).click();
    await expect.poll(() => paper(page)).toBe(color);
    // The panel is still open here.
    await expect.poll(() => bars(page), name).toBe(color);
  }
  await back();
  await expect(page.locator(".reader-panel")).toHaveCount(0);
  await expect.poll(() => bars(page)).toBe("#f5ecd9");

  // The shelf is not sepia.
  await back();
  await expect(page.locator(".reader")).toHaveCount(0);
  await expect.poll(() => bars(page)).toBe("#f6f8f4");

  // The next book opens in sepia.
  await page.getByText(/呐喊/).first().click();
  await expect(page.locator(".reader-foot")).toContainText("%");
  await expect.poll(() => bars(page)).toBe("#f5ecd9");
});
