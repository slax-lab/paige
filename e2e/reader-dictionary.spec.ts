/** The meaning of one selected English word, below the menu. */
import type { Page } from "@playwright/test";
import { type Device, expect, test } from "./device";
import { epub, importBook } from "./epub";
import { select } from "./select";

const menu = (page: Page) => page.locator(".reader-popover");
const meaning = (page: Page) => page.locator(".reader-meaning");

async function openWords(page: Page, device: Device) {
  const body = `${"<p>Some other words are here.</p>".repeat(6)}<p>She said doubtfully that the pigeon went to 月光 and hjckrrh.</p>`;
  await importBook(device, epub({ title: "Words", language: "en", chapters: { "a.xhtml": { title: "a", body } } }));
  await page.goto(device.url);
  await page.getByText("Words").first().click();
  await expect(page.locator(".reader-foot")).toContainText("%");
}

test("one selected word shows its Chinese and English meaning", async ({ page, device }) => {
  await openWords(page, await device({ testLibrary: true }));
  await select(page, "doubtfully");
  await expect(meaning(page)).toContainText("怀疑地");
  await expect(meaning(page)).toContainText("in a doubtful manner");
  // The menu stays next to the word and does not cover it.
  const gap = () =>
    page.evaluate(() => {
      const box = document.querySelector(".reader-popover")?.getBoundingClientRect() as DOMRect;
      const word = (document.querySelector(".reader-selected") ?? document.getSelection()?.getRangeAt(0))?.getBoundingClientRect() as DOMRect;
      return Math.round(Math.max(word.top - box.bottom, box.top - word.bottom));
    });
  // The handles of a finger need more space.
  const touch = await page.locator(".reader-host[data-touch]").count();
  await expect.poll(gap).toBe(touch ? 24 : 10);
  await expect(page.getByRole("button", { name: "写批注" })).toBeVisible();

  // Another selection replaces the meaning, and a form shows its basic form.
  await select(page, "went");
  await expect(meaning(page).locator("strong")).toHaveText("go");
  await expect(meaning(page)).not.toContainText("怀疑地");
});

test("other selections show only the menu", async ({ page, device }) => {
  await openWords(page, await device({ testLibrary: true }));
  for (const [text, lookups] of [["hjckrrh", 1], ["said doubtfully", 0], ["月光", 0]] as const) {
    let calls = 0;
    const answered = lookups ? page.waitForResponse(/dictionary\.lookup/) : undefined;
    const count = (request: { url(): string }) => void (request.url().includes("dictionary.lookup") && calls++);
    page.on("request", count);
    await select(page, text);
    await answered;
    await expect(menu(page)).toBeVisible();
    await expect(meaning(page)).toHaveCount(0);
    page.off("request", count);
    expect(calls, text).toBe(lookups);
    await page.keyboard.press("Escape");
    await page.evaluate(() => document.getSelection()?.removeAllRanges());
    await expect(menu(page)).toHaveCount(0);
  }
});

test("the menu works when the dictionary fails", async ({ page, device }) => {
  await openWords(page, await device({ testLibrary: true }));
  await page.route(/dictionary\.lookup/, (route) => route.fulfill({ status: 500, json: { code: "unknown", message: "" } }));
  await select(page, "doubtfully");
  await page.getByRole("button", { name: "划线", exact: true }).click();
  await expect(page.locator('.reader-mark[data-style="line"]')).toHaveCount(1);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

// Android phones have less height for the page than the screen has, because of the system bars.
for (const height of [312, 340]) {
  test(`on a phone on its side, the menu with a meaning does not cover the word (${height})`, async ({ page, device }) => {
    await page.setViewportSize({ width: 740, height });
    const here = await device({ testLibrary: true });
    const words = ["house", "water", "river", "found", "bread"];
    const body = words.map((word) => `<p>Here is ${word} again.</p>`).join("");
    await importBook(here, epub({ title: "Words", language: "en", chapters: { "a.xhtml": { title: "a", body } } }));
    await page.goto(here.url);
    await page.getByText("Words").first().click();
    await expect(page.locator(".reader-foot")).toContainText("%");
    const gap = () =>
      page.evaluate(() => {
        const box = document.querySelector(".reader-popover")?.getBoundingClientRect() as DOMRect;
        const word = (document.querySelector(".reader-selected") ?? document.getSelection()?.getRangeAt(0))?.getBoundingClientRect() as DOMRect;
        return Math.round(Math.max(word.top - box.bottom, box.top - word.bottom));
      });
    for (const word of words.slice(1, 4)) {
      await select(page, word);
      await expect(meaning(page)).toBeVisible();
      await expect.poll(gap, word).toBeGreaterThanOrEqual(10);
      await page.keyboard.press("Escape");
      await page.evaluate(() => document.getSelection()?.removeAllRanges());
      await expect(menu(page)).toHaveCount(0);
    }
  });
}
