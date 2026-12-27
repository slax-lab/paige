import type { Locator, Page } from "@playwright/test";
import type { BookLearning, Pack } from "../src/commands";
import { type Device, expect, test } from "./device";
import { onePage } from "./select";

const packs = "tests/fixtures/packs";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

async function start(device: Device) {
  const { bookId } = await device.call<{ bookId: string }>("learn.start", { language: "zh" });
  const pack = await device.call<Pack>("learn.pack", { bookId });
  return { bookId, pack };
}

test("exercises appear after a chapter, come back later, and grow the shell", async ({ page, device }) => {
  const here = await device({ testLibrary: true, packs });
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
  await page.getByRole("button", { name: "看结果" }).click();
  await expect(page.getByText("做完了 3 道，答对 2 道。")).toBeVisible();
  await expect(page.getByText("壳长了一圈。")).toBeVisible();
  await page.getByRole("button", { name: "做完了" }).click();

  await expect(page.getByRole("img", { name: "《蜗牛过桥》的壳，长了 1 圈" })).toBeVisible();
  await expect(page.getByText("读完 1 章，共 3 章")).toBeVisible();
  await expect(page.getByText("现在没有要做的题。")).toBeVisible();

  // The mistake is a weak point until the answer is correct.
  await page.getByRole("button", { name: "再做一次" }).click();
  await page.getByRole("button", { name: "桥那边的菜园" }).click();
  await page.getByRole("button", { name: "看结果" }).click();
  await expect(page.getByText("做完了 1 道，答对 1 道。")).toBeVisible();
  await expect(page.getByText("壳长了一圈。")).toHaveCount(0);
  await page.getByRole("button", { name: "做完了" }).click();
  await expect(page.getByText("没有。做错的题会留在这里，答对后离开。")).toBeVisible();

  await here.advance(2 * DAY);
  await page.reload();
  await page.getByRole("button", { name: "学习" }).click();
  await expect(page.getByText("有 3 道题可以做。")).toBeVisible();
});

test("a new user starts in the middle of a book, one time only", async ({ page, device }) => {
  const here = await device({ testLibrary: true, firstRun: true, packs });
  const opened: (string | undefined)[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/call/learn.start")) opened.push(request.postData() ?? undefined);
  });
  await page.goto(here.url);
  await expect(page.locator(".reader-head")).toHaveText("二 上桥");
  expect(opened).toEqual(['{"language":"zh"}']);
  await expect(page.locator(".learn-chapter section").first()).toContainText("雨后的清早，蜗牛离开墙根");

  // The shelf has the books of the packs, and the user can go back to it.
  const books = await here.call<{ progress: number }[]>("library.list");
  expect(books).toHaveLength(2);
  // The start is the place of the user, also when they close the book without a page turn.
  const places = async () => {
    const list = await here.call<{ id: string; progress: number }[]>("library.list");
    const open = await Promise.all(list.map(({ id }) => here.call<{ place?: object }>("book.open", { id })));
    return { places: open.filter(({ place }) => place).length, read: list.filter(({ progress }) => progress > 0).length };
  };
  await expect.poll(places).toEqual({ places: 1, read: 0 });
  await page.keyboard.press("ArrowRight");
  await expect.poll(places).toEqual({ places: 1, read: 1 });
});

test("the panel of a chapter shows the recap, the ideas and the exercises", async ({ page, device }) => {
  const here = await device({ testLibrary: true, firstRun: true, packs });
  await page.goto(here.url);
  await expect(page.locator(".reader-head")).toHaveText("二 上桥");
  // The first start opens this panel. The toolbar is visible below it.
  await page.locator(".reader-panel").getByRole("button", { name: "关闭" }).click();
  await page.getByRole("button", { name: "本章" }).click();
  const panel = page.locator(".learn-chapter");
  await expect(panel).toContainText("雨后的清早，蜗牛离开墙根");
  // The ideas tell what happens in the chapter, so the user must open them before the chapter is read.
  await expect(panel.getByText("弯而不断")).toBeHidden();
  await panel.getByText("先看要点").click();
  await expect(panel.getByText("弯而不断")).toBeVisible();
  await expect(panel).toContainText("读完这一章再做题，一共 3 道。");
  await panel.getByRole("button", { name: "现在就做" }).click();
  await panel.getByRole("button", { name: "缩进壳里等" }).click();
  await expect(panel.getByRole("status")).toContainText("对了。");
  await panel.getByRole("button", { name: "先到这里" }).click();
  await expect(panel.getByRole("button", { name: "做题，一共 3 道" })).toBeVisible();

  // An idea opens its place in the second part of the chapter.
  await panel.getByRole("button", { name: "线是弯的，可是没有断" }).click();
  await expect
    .poll(async () => {
      const [book] = await here.call<{ id: string; openedAt?: number }[]>("library.list").then((all) => all.filter((item) => item.openedAt));
      return book && (await here.call<{ place?: { unit: string } }>("book.open", { id: book.id })).place?.unit;
    })
    .toBe("text/c2-2.xhtml");
});

test("reading a chapter to its end brings its exercises", async ({ page, device }) => {
  const here = await device({ testLibrary: true, firstRun: true, packs });
  await page.goto(here.url);
  await expect(page.locator(".reader-head")).toHaveText("二 上桥");
  await expect
    .poll(async () => {
      await page.keyboard.press("ArrowRight");
      const due = await here.call<{ chapterId: string }[]>("learn.due");
      return due.filter((exercise) => exercise.chapterId === "c2").length;
    })
    .toBe(3);
});

test("a shelf without packs has a quiet learning page", async ({ page, device }) => {
  const { url } = await device({ testLibrary: true });
  await page.goto(url);
  await page.getByRole("button", { name: "学习" }).click();
  await expect(page.getByText("读完一章后，这里会出现这本书的壳。")).toBeVisible();
  await expect(page.getByText("问过的问题会留在这里。")).toBeVisible();
  const fits = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  expect(fits).toBe(true);
});

test("the recap waits before a chapter, the ideas and the exercises wait after it", async ({ page, device }) => {
  await onePage(page);
  const here = await device({ testLibrary: true, packs: "packs" });
  const { bookId, pack } = await start(here);
  const [chapter, after] = pack.chapters.slice(5, 7);
  if (!chapter || !after) throw new Error("the pack is too short");
  const place = { unit: chapter.units[0] ?? "", start: 0, end: 0, quote: "" };
  await here.call("book.savePlace", { id: bookId, place, progress: 0.1, seconds: 1 });
  await page.goto(here.url);
  await page.getByText("呐喊").first().click();
  await expect(page.locator(".reader-head")).toHaveText(chapter.title);

  // The reader shows a button, not the panel, and the button leaves when the user reads on.
  const recap = page.getByRole("button", { name: "前情提要" });
  const end = page.getByRole("button", { name: "要点和练习" });
  const panel = page.locator(".learn-chapter");
  await expect(recap).toBeVisible();
  await expect(panel).toHaveCount(0);
  await recap.click();
  await expect(panel.locator("section").first()).toContainText(chapter.recap);
  await expect(panel.getByText(chapter.ideas[0]?.title ?? "")).toBeHidden();
  await page.getByRole("button", { name: "关闭" }).click();
  await page.keyboard.press("ArrowRight");
  await expect(recap).toHaveCount(0);
  await expect(end).toHaveCount(0);

  // The last page of the chapter.
  const foot = page.locator(".reader-foot");
  for (let turns = 0; turns < 60 && !(await end.isVisible()); turns++) {
    const old = await foot.textContent();
    await page.keyboard.press("ArrowRight");
    await expect(foot).not.toHaveText(old ?? "");
  }
  await expect(page.locator(".reader-head")).toHaveText(chapter.title);
  await end.click();
  await expect(panel.locator("section").first()).toContainText(chapter.ideas[0]?.title ?? "none");
  await expect(panel.locator("section").first()).toBeVisible();

  // All exercises of the chapter, the first option each time.
  await panel.getByRole("button", { name: /^做题，一共 \d 道$/ }).click();
  for (;;) {
    const show = panel.getByRole("button", { name: "看参考答案" });
    if (await show.isVisible()) {
      await show.click();
      await panel.getByRole("button", { name: "答对了" }).click();
    } else await panel.locator(".learn-options button").first().click();
    await panel.getByRole("button", { name: /^(下一题|看结果)$/ }).click();
    if (await panel.getByText(/^做完了 \d+ 道/).isVisible()) break;
  }
  const overview = await here.call<BookLearning[]>("learn.overview");
  const rings = overview.find((book) => book.bookId === bookId)?.chapters.filter((item) => item.ringDone);
  expect(rings?.map((item) => item.id)).toEqual([chapter.id]);

  // The next chapter starts with its own recap.
  await panel.getByRole("button", { name: "做完了" }).click();
  await page.getByRole("button", { name: "关闭" }).click();
  await expect(async () => {
    await page.keyboard.press("ArrowRight");
    await expect(page.locator(".reader-head")).toHaveText(after.title, { timeout: 500 });
  }).toPass();
  await expect(recap).toBeVisible();
});

for (const mode of ["paged", "scroll"]) {
  test(`a return after 12 hours offers the recap in one quiet line (${mode})`, async ({ page, device }) => {
    const here = await device({ testLibrary: true, packs: "packs" });
    const { bookId, pack } = await start(here);
    const chapter = pack.chapters[5];
    if (!chapter) throw new Error("the pack is too short");
    const place = { unit: chapter.units[0] ?? "", start: 500, end: 500, quote: "" };
    await here.call("book.savePlace", { id: bookId, place, progress: 0.1, seconds: 1 });
    const now = Date.now();
    await page.clock.install({ time: now + 11 * HOUR });
    await page.addInitScript((value) => localStorage.setItem("reader", value), JSON.stringify({ mode }));
    const line = page.locator(".learn-return");
    const panel = page.locator(".learn-chapter");
    const open = async () => {
      await page.goto(here.url);
      await page.getByText("呐喊").first().click();
      await expect(page.getByTestId("percent")).toContainText("%");
    };
    await open();
    await expect(page.locator(".reader-host")).toHaveAttribute("data-mode", mode);
    // The usual button is there, so the pack is there too.
    await expect(page.locator(".learn-hint")).toBeVisible();
    await expect(line).toHaveCount(0);

    await page.clock.setSystemTime(now + 13 * HOUR);
    await here.call("book.savePlace", { id: bookId, place, progress: 0.1, seconds: 0 });
    await open();
    await expect(line).toContainText(chapter.recap.slice(0, 8));
    await expect(page.locator(".learn-hint")).toHaveCount(0);
    await expect(panel).toHaveCount(0);
    // The line covers no text of the book.
    const covered = await page.evaluate(() => {
      const box = document.querySelector(".learn-return")?.getBoundingClientRect() as DOMRect;
      const host = document.querySelector(".reader-host")?.getBoundingClientRect() as DOMRect;
      if (host.top >= box.bottom) return false;
      const walker = document.createTreeWalker(document.querySelector(".reader-host") as Node, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const rect of range.getClientRects()) {
          const visible = rect.right > host.left && rect.left < host.right && rect.width > 0;
          if (visible && rect.top < box.bottom && rect.bottom > box.top) return true;
        }
      }
      return false;
    });
    expect(covered).toBe(false);

    await line.getByRole("button", { name: chapter.recap.slice(0, 8) }).click();
    await expect(panel.locator("section").first()).toContainText(chapter.recap);
    await expect(line).toHaveCount(0);
  });
}

test("a book that stays open offers the recap after 12 hours, and the user can hide it", async ({ page, device }) => {
  const here = await device({ testLibrary: true, packs: "packs" });
  const { bookId, pack } = await start(here);
  const place = { unit: pack.chapters[5]?.units[0] ?? "", start: 500, end: 500, quote: "" };
  await here.call("book.savePlace", { id: bookId, place, progress: 0.1, seconds: 1 });
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.goto(here.url);
  await page.getByText("呐喊").first().click();
  await expect(page.locator(".learn-hint")).toBeVisible();
  const line = page.locator(".learn-return");
  await expect(line).toHaveCount(0);
  await page.clock.setSystemTime(now + 13 * HOUR);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(line).toBeVisible();
  await line.getByRole("button", { name: "不看前情提要" }).click();
  await expect(line).toHaveCount(0);
});

test("the exercises of a chapter with one page stay reachable on the next page", async ({ page, device }) => {
  const here = await device({ testLibrary: true, packs });
  const { bookId, pack } = await start(here);
  const [first, second] = pack.chapters;
  if (!first || !second) throw new Error("the pack is too short");
  const place = { unit: first.units[0] ?? "", start: 0, end: 0, quote: "" };
  await here.call("book.savePlace", { id: bookId, place, progress: 0, seconds: 1 });
  await page.goto(here.url);
  await page.getByText("蜗牛过桥").first().click();
  const foot = page.locator(".reader-foot");
  await expect(foot).toContainText("第 1 /");
  const passed = page.getByRole("button", { name: "上一章的练习" });
  await expect(passed).toHaveCount(0);

  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("button", { name: "前情提要" })).toHaveCount(0);
  await passed.click();
  const panel = page.locator(".learn-chapter");
  await expect(panel).toContainText(first.ideas[0]?.title ?? "none");
  await expect(panel.getByRole("button", { name: /^做题，一共 \d 道$/ })).toBeVisible();
  await expect(panel).not.toContainText(second.recap);
  await page.getByRole("button", { name: "关闭" }).click();

  // The toolbar still opens the chapter on the page.
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "本章" }).click();
  await expect(panel).toContainText(second.recap);
  await page.getByRole("button", { name: "关闭" }).click();
  await page.keyboard.press("ArrowLeft");
  await expect(passed).toHaveCount(0);
});

test("a new practice starts with its first exercise", async ({ page, device }) => {
  const here = await device({ testLibrary: true, packs });
  const { bookId } = await start(here);
  await here.call("learn.readChapter", { bookId, chapterId: "text/c1-1.xhtml" });
  await page.goto(here.url);
  await page.getByRole("button", { name: "学习" }).click();
  await page.getByRole("button", { name: "开始" }).click();
  // The first answer is wrong, so this exercise becomes a weak point below the practice.
  await page.getByRole("button", { name: "井边" }).click();
  await page.getByRole("button", { name: "下一题" }).click();
  await page.getByRole("button", { name: "再做一次" }).click();
  await expect(page.getByRole("button", { name: "桥那边的菜园" })).toBeVisible();
});

/** Is the whole element in the visible part of the panel? */
async function inPanel(page: Page, name: string) {
  const outer = await page.locator(".reader-panel-body").boundingBox();
  const inner = await page.locator(".reader-panel-body").locator(name).last().boundingBox();
  if (!outer || !inner) return false;
  return inner.y >= outer.y - 1 && inner.y + inner.height <= outer.y + outer.height + 1;
}

for (const size of [undefined, { width: 320, height: 568 }, { width: 640, height: 360 }, { width: 852, height: 393 }]) {
  const name = size ? `${size.width} × ${size.height}` : "the usual size";
  test(`on a phone, the recap leaves the book visible, and an exercise has the space it needs (${name})`, async ({
    page,
    device,
  }, info) => {
    test.skip(info.project.name !== "phone", "only a phone shows the panel over the book");
    if (size) await page.setViewportSize(size);
    const here = await device({ testLibrary: true, firstRun: true, packs: "packs" });
    await page.goto(here.url);
    const panel = page.locator(".reader-panel");
    await expect(panel.locator(".learn-chapter section").first()).toBeVisible();
    const window = page.viewportSize() ?? { width: 0, height: 0 };
    /** The part of the window that the panel covers. */
    const covered = async () => {
      const box = await panel.boundingBox();
      return box ? (box.width * box.height) / (window.width * window.height) : 1;
    };
    // In a very low window, half of the height is too little for the recap.
    const most = window.height < 380 ? 0.8 : 0.55;
    await expect.poll(covered).toBeLessThan(most);
    await panel.getByRole("button", { name: "现在就做" }).click();

    // Four choices and one open question.
    for (let number = 1; number <= 4; number++) {
      await expect(panel.getByText(`第 ${number} 题，共 5 题 · 4 选 1`)).toBeVisible();
      await expect.poll(() => inPanel(page, ".learn-exercise-question")).toBe(true);
      await expect.poll(() => inPanel(page, ".learn-options button")).toBe(true);
      await panel.locator(".learn-options button").first().click();
      await expect.poll(() => inPanel(page, ".learn-result .primary")).toBe(true);
      await panel.getByRole("button", { name: "下一题" }).click();
    }
    await panel.getByRole("button", { name: "看参考答案" }).click();
    await expect.poll(() => inPanel(page, ".learn-reference")).toBe(true);
    await expect.poll(() => inPanel(page, ".learn-reference + .learn-row")).toBe(true);
    await panel.getByRole("button", { name: "答对了" }).click();
    await panel.getByRole("button", { name: "看结果" }).click();
    await panel.getByRole("button", { name: "做完了" }).click();
    await expect.poll(covered).toBeLessThan(most);
  });
}

/** Does no panel lie over the start of the element? */
function uncovered(element: Locator) {
  return element.evaluate((node) => {
    const box = node.getBoundingClientRect();
    return !document.elementFromPoint(box.left + 2, box.top + box.height / 2)?.closest(".reader-panel");
  });
}

for (const low of [false, true]) {
  const name = low ? " (a phone on its side)" : "";
  test(`the quotation of an idea and of an exercise has a mark on the page${name}`, async ({ page, device }, info) => {
    test.skip(low && info.project.name !== "phone", "only a phone has such a low window");
    if (low) await page.setViewportSize({ width: 852, height: 393 });
    const here = await device({ testLibrary: true, firstRun: true, packs });
    await page.goto(here.url);
    const panel = page.locator(".reader-panel");
    const mark = page.locator('.reader-mark[data-style="found"]').first();
    await panel.getByText("先看要点").click();
    await panel.locator(".learn-list .learn-quote").first().click();
    await expect(mark).toBeInViewport();
    await expect.poll(() => uncovered(mark)).toBe(true);

    // The next page turn removes the mark. On a phone, the panel closed with the jump.
    await page.keyboard.press("ArrowRight");
    await expect(mark).toHaveCount(0);
    await expect(async () => {
      if (!(await panel.isVisible())) {
        if (!(await page.locator(".reader-bottom").isVisible())) await page.keyboard.press("Escape");
        await page.getByRole("button", { name: "本章" }).click({ timeout: 300 });
      }
      await expect(panel).toBeVisible({ timeout: 300 });
    }).toPass();
    await panel.getByRole("button", { name: /^(现在就做|做题，一共 \d 道)$/ }).click();
    await panel.locator(".learn-options button").first().click();
    await panel.locator(".learn-result").getByRole("button", { name: "看原文" }).click();
    await expect(mark).toBeInViewport();
    await expect.poll(() => uncovered(mark)).toBe(true);
  });
}
