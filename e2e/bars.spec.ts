import type { Page } from "@playwright/test";
import type { Question } from "../src/commands";
import { type Device, expect, test } from "./device";
import { makeEpub } from "./library-epub";

const nav = (page: Page) => page.locator(".frame > nav");
const box = (page: Page) => page.locator(".learn-feed > form");
const head = (page: Page) => page.locator(".learn-feed > .learn-head");
const round = (page: Page) => page.getByRole("button", { name: "新话题" });
const FEED = ".learn-feed > section";

/**
 * Moves in steps like a finger. One frame for each step lets the page handle each event. A frame of the shelf can take a
 * second on a machine without a graphics card, so the steps are few.
 */
const scroll = (page: Page, selector: string, by: number) =>
  page.locator(selector).evaluate(async (element, distance) => {
    for (let i = 0; i < 4; i++) {
      element.scrollTop += distance / 4;
      await new Promise((done) => requestAnimationFrame(done));
    }
  }, by);

const toEnd = (page: Page, selector: string) => page.locator(selector).evaluate((el) => void (el.scrollTop = el.scrollHeight));

/** The questions are stopped, so no answer is running. A running answer keeps the question box. */
async function fillFeed(here: Device, count = 10) {
  for (let i = 0; i < count; i++) {
    const { id } = await here.call<Question>("ai.ask", { question: `第${i}座桥` });
    await here.call("ai.stop", { id });
  }
}

test.beforeEach(({ page }) => page.setViewportSize({ width: 360, height: 640 }));

test("the shelf hides the bottom bar while the user reads on", async ({ page, device }) => {
  const here = await device({ testLibrary: true, phone: true });
  await Promise.all(
    Array.from({ length: 24 }, (_, i) =>
      fetch(`${here.url}/core/import/${i}.epub`, { method: "POST", body: new Uint8Array(makeEpub({ title: `书${i}` })) }),
    ),
  );
  await page.goto(here.url);
  await expect(page.locator(".library-grid > li")).toHaveCount(24);
  await expect(nav(page)).toBeInViewport({ ratio: 1 });

  await scroll(page, "main", 200);
  await expect(nav(page)).not.toBeInViewport();
  // The window itself does not get longer.
  expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBe(0);
  await scroll(page, "main", -60);
  await expect(nav(page)).toBeInViewport({ ratio: 1 });

  // The end shows the bar, and the bar covers no book.
  await scroll(page, "main", 100);
  await expect(nav(page)).not.toBeInViewport();
  await toEnd(page, "main");
  await expect(nav(page)).toBeInViewport({ ratio: 1 });
  const last = (await page.locator(".library-grid > li").last().boundingBox())!;
  await expect.poll(async () => (await nav(page).boundingBox())!.y).toBeGreaterThanOrEqual(last.y + last.height);

  // Another page starts with the bar, and the settings keep it.
  await scroll(page, "main", -200);
  await expect(nav(page)).toBeInViewport({ ratio: 1 });
  await nav(page).getByRole("button", { name: "设置" }).click();
  await scroll(page, "main", 200);
  await expect(nav(page)).toBeInViewport({ ratio: 1 });
});

test("another view of the shelf starts with the bar", async ({ page, device }) => {
  const here = await device({ testLibrary: true, phone: true });
  await Promise.all(
    Array.from({ length: 24 }, (_, i) =>
      fetch(`${here.url}/core/import/${i}.epub`, { method: "POST", body: new Uint8Array(makeEpub({ title: `书${i}` })) }),
    ),
  );
  await page.goto(here.url);
  const view = (name: string) => page.getByRole("button", { name, exact: true });
  await view("找书").click();
  // Long results stay in this view, so the page keeps its position later and sends no scroll event.
  await page.locator(".library > div:last-child").evaluate((el: HTMLElement) => void (el.style.minHeight = "3000px"));
  await view("我的书").click();
  await expect(page.locator(".library-grid > li")).toHaveCount(24);
  await scroll(page, "main", 40);
  await expect(nav(page)).not.toBeInViewport();
  // A click of the mouse can move the page first.
  await view("找书").evaluate((button: HTMLElement) => button.click());
  await expect(view("找书")).toHaveAttribute("aria-pressed", "true");
  await expect(nav(page)).toBeInViewport({ ratio: 1 });
});

test("a wide window keeps its navigation and the question box", async ({ page, device }) => {
  const here = await device({ testLibrary: true, phone: true });
  await fillFeed(here);
  await page.setViewportSize({ width: 800, height: 500 });
  await page.goto(here.url);
  await page.getByRole("button", { name: "学习" }).click();
  await expect(page.locator(".learn-question")).toHaveCount(10);
  await scroll(page, FEED, 200);
  await expect(nav(page)).toBeInViewport({ ratio: 1 });
  await expect(box(page)).toBeInViewport({ ratio: 1 });
  await expect(head(page)).toBeInViewport({ ratio: 1 });
  await expect(round(page)).toBeHidden();
});

for (const theme of ["light", "eink"]) {
  test(`the feed fills the window while the user reads on (${theme})`, async ({ page, device }) => {
    const here = await device({ testLibrary: true, phone: true });
    await fillFeed(here);
    await page.goto(here.url);
    await page.evaluate((name) => (document.documentElement.dataset.theme = name), theme);
    await page.getByRole("button", { name: "学习" }).click();
    const posts = page.locator(".learn-question");
    await expect(posts).toHaveCount(10);
    // The title covers no post.
    const title = (await head(page).boundingBox())!;
    expect((await posts.first().boundingBox())!.y).toBeGreaterThanOrEqual(title.y + title.height);
    await expect(box(page)).toBeInViewport({ ratio: 1 });
    // No line of the text shows between the two.
    const { y, height } = (await box(page).boundingBox())!;
    expect(y + height).toBeGreaterThanOrEqual((await nav(page).boundingBox())!.y);

    await scroll(page, FEED, 200);
    await expect(nav(page)).not.toBeInViewport();
    await expect(box(page)).not.toBeInViewport();
    await expect(head(page)).not.toBeInViewport();
    await expect(round(page)).toBeInViewport({ ratio: 1 });
    await scroll(page, FEED, -60);
    await expect(nav(page)).toBeInViewport({ ratio: 1 });
    await expect(box(page)).toBeInViewport({ ratio: 1 });
    await expect(head(page)).toBeInViewport({ ratio: 1 });
    await expect(round(page)).toBeHidden();

    // The round button brings the box back, ready for the text. The feed keeps its place.
    await scroll(page, FEED, 100);
    const place = () => page.locator(FEED).evaluate((el) => el.scrollTop);
    const before = await place();
    await round(page).click();
    await expect(page.getByRole("textbox", { name: "想问什么" })).toBeFocused();
    for (const bar of [head(page), box(page), nav(page)]) await expect(bar).toBeInViewport({ ratio: 1 });
    await expect(round(page)).toBeHidden();
    expect(await place()).toBe(before);
    await page.getByRole("textbox", { name: "想问什么" }).blur();

    // At the end, both are there and the last post is above them.
    await toEnd(page, FEED);
    await expect(box(page)).toBeInViewport({ ratio: 1 });
    const last = (await posts.last().boundingBox())!;
    await expect.poll(async () => (await box(page).boundingBox())!.y).toBeGreaterThanOrEqual(last.y + last.height);

    // A draft keeps the box. It takes the place of the bar.
    await page.locator(FEED).evaluate((el) => void (el.scrollTop = 0));
    const field = page.getByRole("textbox", { name: "想问什么" });
    await field.fill("草稿");
    await field.blur();
    await scroll(page, FEED, 200);
    await expect(nav(page)).not.toBeInViewport();
    await expect(round(page)).toBeHidden();
    await expect.poll(async () => {
      const { y, height } = (await box(page).boundingBox())!;
      return Math.round(y + height);
    }).toBe(640);
    // Without the draft, only the focus keeps the box.
    await field.fill("");
    await expect(box(page)).toBeInViewport({ ratio: 1 });
    await field.blur();
    await scroll(page, FEED, 40);
    await expect(box(page)).not.toBeInViewport();

    // The other page starts with the bar.
    await scroll(page, FEED, -60);
    await nav(page).getByRole("button", { name: "书架" }).click();
    await expect(nav(page)).toBeInViewport({ ratio: 1 });
  });
}

test("the bars stay hidden when the feed loads older posts", async ({ page, device }) => {
  const here = await device({ testLibrary: true, phone: true });
  await fillFeed(here, 14);
  await page.goto(here.url);
  await page.getByRole("button", { name: "学习" }).click();
  const posts = page.locator(".learn-question");
  await expect(posts).toHaveCount(10);
  for (let i = 0; i < 20 && (await posts.count()) === 10; i++) await scroll(page, FEED, 100);
  await expect(posts).toHaveCount(14);
  await scroll(page, FEED, 100);
  for (const bar of [head(page), box(page), nav(page)]) await expect(bar).not.toBeInViewport();
  await expect(round(page)).toBeInViewport({ ratio: 1 });
});

for (const theme of ["light", "eink"]) {
  test(`a press on a button of the empty box opens its menu (${theme})`, async ({ page, device }) => {
    const here = await device({ testLibrary: true, phone: true });
    await fillFeed(here);
    await here.call("ai.select", { source: { type: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "m" }, key: "k" });
    await page.goto(here.url);
    await page.evaluate((name) => (document.documentElement.dataset.theme = name), theme);
    await page.getByRole("button", { name: "学习" }).click();
    await expect(page.locator(".learn-question")).toHaveCount(10);
    await scroll(page, FEED, 200);
    await round(page).click();
    await scroll(page, FEED, 40);
    await expect(nav(page)).not.toBeInViewport();
    const menu = box(page).locator(".menu-button").first();
    await expect(menu).toBeInViewport({ ratio: 1 });
    await menu.click({ delay: 120 });
    await expect(menu).toHaveAttribute("aria-expanded", "true");
    await expect(menu).toBeInViewport({ ratio: 1 });
  });
}

test("the title does not cover the error of the first load", async ({ page, device }) => {
  const here = await device({ testLibrary: true, phone: true });
  await page.route("**/library.deleted", (route) => route.fulfill({ status: 400, json: { code: "io", message: "" } }));
  await page.goto(here.url);
  await page.getByRole("button", { name: "学习" }).click();
  const error = page.locator(".learn-feed > [role=alert]");
  const title = (await head(page).boundingBox())!;
  await expect.poll(async () => (await error.locator("button").boundingBox())!.y).toBeGreaterThanOrEqual(title.y + title.height);
  await page.unroute("**/library.deleted");
  await error.getByRole("button").click();
  await expect(box(page)).toBeVisible();
});

test("a new post above the text does not hide the bars", async ({ page, device }) => {
  const here = await device({ testLibrary: true, phone: true });
  await fillFeed(here);
  await page.goto(here.url);
  await page.getByRole("button", { name: "学习" }).click();
  const posts = page.locator(".learn-question");
  await expect(posts).toHaveCount(10);
  await scroll(page, FEED, 400);
  await scroll(page, FEED, -60);
  await expect(nav(page)).toBeInViewport({ ratio: 1 });
  const { id } = await here.call<Question>("ai.ask", { question: "新来的桥" });
  await here.call("ai.stop", { id });
  await expect(posts.first()).toContainText("新来的桥");
  await expect(posts.first()).toContainText("已停止");
  await page.evaluate(() => new Promise((done) => setTimeout(done, 300)));
  await expect(nav(page)).toBeInViewport({ ratio: 1 });
});
