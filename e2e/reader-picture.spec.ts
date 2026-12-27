import type { Page } from "@playwright/test";
import { type Device, expect, test } from "./device";
import { epub, importBook, png } from "./epub";

// After a large picture, the Android app asks an e-ink screen for a full refresh. MainActivity.kt has the other side.

const text = (name: string) => `<p>${name}开头。</p>${`<p>${"这是正文。".repeat(30)}</p>`.repeat(12)}`;
const chapters = {
  "a.xhtml": { title: "文字", body: text("甲") },
  "b.xhtml": { title: "大图", body: `<div><img src="large.png" alt=""/></div>` },
  "c.xhtml": { title: "小图", body: `<p><img src="small.png" alt=""/></p><p>小图说明。</p>` },
  "d.xhtml": { title: "结尾", body: text("丁") },
};

async function open(page: Page, device: Device) {
  await page.addInitScript(() => {
    const state = window as unknown as { refreshes: number; PaigeActivity: object };
    state.refreshes = 0;
    state.PaigeActivity = { refreshScreen: () => state.refreshes++ };
  });
  await page.setViewportSize({ width: 420, height: 560 });
  const files = { "large.png": png(600, 760), "small.png": png(80, 60) };
  await importBook(device, epub({ title: "图画", chapters, files }));
  await page.goto(device.url);
  await page.getByText("图画").first().click();
  await expect(page.locator(".reader-foot")).toContainText("%");
}

const refreshes = (page: Page) => page.evaluate(() => (window as unknown as { refreshes: number }).refreshes);

async function goTo(page: Page, title: string) {
  if (!(await page.getByRole("button", { name: "目录" }).isVisible())) await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "目录" }).click();
  await page.locator(".reader-panel").getByRole("button", { name: title }).click();
  await expect(page.locator(".reader-panel")).toHaveCount(0);
  await expect(page.locator(".reader-head")).toContainText(title);
}

async function turn(page: Page, key: "ArrowRight" | "ArrowLeft") {
  const foot = page.locator(".reader-foot");
  const before = await foot.textContent();
  await page.keyboard.press(key);
  await expect(foot).not.toHaveText(before ?? "");
}

test("the screen refreshes once after a large picture, and not after text", async ({ page, device }) => {
  await open(page, await device({ testLibrary: true }));
  await turn(page, "ArrowRight");
  await turn(page, "ArrowRight");
  await goTo(page, "大图");
  expect(await refreshes(page)).toBe(0);
  await turn(page, "ArrowRight");
  expect(await refreshes(page)).toBe(1);
  // The page with the small picture is no reason.
  await turn(page, "ArrowRight");
  await turn(page, "ArrowRight");
  expect(await refreshes(page)).toBe(1);
  // Back to the picture, and away from it with the contents.
  await goTo(page, "大图");
  expect(await refreshes(page)).toBe(1);
  await goTo(page, "结尾");
  expect(await refreshes(page)).toBe(2);
});

test("a new layout and the scroll mode do not refresh the screen", async ({ page, device }) => {
  await open(page, await device({ testLibrary: true }));
  await goTo(page, "大图");
  await page.setViewportSize({ width: 440, height: 600 });
  await page.waitForTimeout(300);
  expect(await refreshes(page)).toBe(0);
  await page.evaluate(() => {
    localStorage.setItem("reader", JSON.stringify({ ...JSON.parse(localStorage.getItem("reader") ?? "{}"), mode: "scroll" }));
  });
  await page.reload();
  await page.getByText("图画").first().click();
  await expect(page.locator('.reader-host[data-mode="scroll"]')).toBeVisible();
  for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(300);
  expect(await refreshes(page)).toBe(0);
});
