import type { Pack } from "../src/commands";
import { type Device, expect, test } from "./device";

const packs = "tests/fixtures/packs";
const DAY = 24 * 60 * 60 * 1000;

async function start(device: Device) {
  const { bookId } = await device.call<{ bookId: string }>("learn.start", { language: "zh" });
  const pack = await device.call<Pack>("learn.pack", { bookId });
  return { bookId, pack };
}

test("exercises appear after a chapter, come back later, and grow the shell", async ({ page, device }) => {
  const here = await device({ signedIn: true, packs });
  const { bookId } = await start(here);
  await page.goto(here.url);
  await page.getByRole("button", { name: "学习" }).click();
  await expect(page.getByText("现在没有要做的题。")).toBeVisible();
  await expect(page.getByRole("img", { name: "《蜗牛过桥》的壳，长了 0 圈" })).toBeVisible();

  await here.call("learn.readChapter", { bookId, chapterId: "text/c1-1.xhtml" });
  await expect(page.getByText("有 3 道题可以做。")).toBeVisible();
  await page.getByRole("button", { name: "开始" }).click();

  // One mistake, one correct answer, and one open question that the user judges.
  await page.getByRole("button", { name: "井边" }).click();
  await expect(page.getByRole("status")).toContainText("不对。 第一段写明它要去看菜园。");
  await expect(page.getByRole("status")).toContainText("10 分钟后再练一次。");
  await expect(page.getByRole("button", { name: "桥那边的菜园" })).toContainText("正确答案");
  await page.getByRole("button", { name: "下一题" }).click();
  await page.getByRole("button", { name: "下过雨" }).click();
  await expect(page.getByRole("status")).toContainText("1 天后再看一次。");
  await page.getByRole("button", { name: "下一题" }).click();
  await expect(page.getByText("参考答案", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "看参考答案" }).click();
  await expect(page.getByText("走到的时候就到了。", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "答对了" }).click();
  await page.getByRole("button", { name: "下一题" }).click();
  await expect(page.getByText("做完了 3 道，答对 2 道。")).toBeVisible();
  await page.getByRole("button", { name: "做完了" }).click();

  await expect(page.getByRole("img", { name: "《蜗牛过桥》的壳，长了 1 圈" })).toBeVisible();
  await expect(page.getByText("读完 1 章，共 3 章")).toBeVisible();
  await expect(page.getByText("现在没有要做的题。")).toBeVisible();

  // The mistake is a weak point until the answer is correct.
  await page.getByRole("button", { name: "再做一次" }).click();
  await page.getByRole("button", { name: "桥那边的菜园" }).click();
  await page.getByRole("button", { name: "下一题" }).click();
  await page.getByRole("button", { name: "做完了" }).click();
  await expect(page.getByText("没有。做错的题会留在这里，答对后离开。")).toBeVisible();

  await here.advance(2 * DAY);
  await page.reload();
  await page.getByRole("button", { name: "学习" }).click();
  await expect(page.getByText("有 3 道题可以做。")).toBeVisible();
});

test("a new user starts in the middle of a book, one time only", async ({ page, device }) => {
  const here = await device({ signedIn: true, firstRun: true, packs });
  const opened: (string | undefined)[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/call/learn.start")) opened.push(request.postData() ?? undefined);
  });
  await page.goto(here.url);
  // The reader covers the whole window, so the three tabs are not there.
  await expect(page.locator("nav button")).toHaveCount(0);
  expect(opened).toEqual(['{"language":"zh"}']);
});

test("a shelf without packs has a quiet learning page", async ({ page, device }) => {
  const { url } = await device({ signedIn: true });
  await page.goto(url);
  await page.getByRole("button", { name: "学习" }).click();
  await expect(page.getByText("读完一章后，这里会出现这本书的壳。")).toBeVisible();
  await expect(page.getByText("问过的问题会留在这里。")).toBeVisible();
  const fits = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  expect(fits).toBe(true);
});
