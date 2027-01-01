import type { Page } from "@playwright/test";
import type { Question } from "../src/commands";
import { type Device, expect, test } from "./device";
import { makeEpub } from "./library-epub";

const nav = (page: Page) => page.locator(".frame > nav");
const box = (page: Page) => page.locator(".learn-feed > form");
const head = (page: Page) => page.locator(".learn-feed > .learn-head");
const round = (page: Page) => page.getByRole("button", { name: "新话题" });
const FEED = ".learn-feed > section";

/** Moves in small steps like a finger. One frame for each step lets the page handle each event. */
const scroll = (page: Page, selector: string, by: number) =>
  page.locator(selector).evaluate(async (element, distance) => {
    for (let i = 0; i < 20; i++) {
      element.scrollTop += distance / 20;
      await new Promise((done) => requestAnimationFrame(done));
    }
  }, by);

const toEnd = (page: Page, selector: string) => page.locator(selector).evaluate((el) => void (el.scrollTop = el.scrollHeight));

/** The questions are stopped, so no answer is running. A running answer keeps the question box. */
async function fillFeed(here: Device) {
  for (let i = 0; i < 10; i++) {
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
  await nav(page).getByRole("button", { name: "设置" }).click();
  await scroll(page, "main", 200);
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
    await expect(box(page)).not.toBeInViewport();

    // The other page starts with the bar.
    await scroll(page, FEED, -60);
    await nav(page).getByRole("button", { name: "书架" }).click();
    await expect(nav(page)).toBeInViewport({ ratio: 1 });
  });
}
