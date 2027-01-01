import type { Page } from "@playwright/test";
import { type Device, expect, test } from "./device";
import { epub, importBook, png, sampleBook } from "./epub";
import { clickTool, onePage, select } from "./select";

/** Opens a book and waits for its text. */
async function openBook(page: Page, device: Device, title: string | RegExp = /呐喊/) {
  await page.goto(device.url);
  await page.getByText(title).first().click();
  await expect(page.locator(".reader-foot")).toContainText("%");
}

const foot = (page: Page) => page.locator(".reader-foot");
const percent = (page: Page) => page.getByTestId("percent");
const marks = (page: Page, style: string) => page.locator(`.reader-mark[data-style="${style}"]`);

/** Opens the chapter with the diary. */
async function openDiary(page: Page, device: Device) {
  await openBook(page, device);
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".reader-head")).toHaveText("狂人日记");
}

async function showBars(page: Page) {
  // On a wide window, the first press closes the panel.
  await expect(async () => {
    if (!(await page.locator(".reader-bottom").isVisible())) await page.keyboard.press("Escape");
    await expect(page.locator(".reader-bottom")).toBeVisible({ timeout: 300 });
  }).toPass();
}

/** Returns the text that is visible on the page, as the reader sees it. */
function visibleText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const frame = (document.querySelector(".reader-host") as HTMLElement).getBoundingClientRect();
    let text = "";
    for (const body of document.querySelectorAll(".book-body")) {
      const unit = body.closest(".reader-unit") as HTMLElement;
      if (unit.style.visibility === "hidden") continue;
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const range = document.createRange();
        for (let index = 0; index < (node as Text).length; index++) {
          range.setStart(node, index);
          range.setEnd(node, index + 1);
          const rect = range.getBoundingClientRect();
          const middle = (rect.left + rect.right) / 2;
          if (rect.width && middle > frame.left && middle < frame.right && rect.top < frame.bottom && rect.bottom > frame.top) {
            text += (node as Text).data[index];
          }
        }
      }
    }
    return text.trim();
  });
}

/** The end of a line can hide a space, and the font decides where a line ends. */
const plain = (text: string) => text.replace(/\s/g, "");

test("the pages show the whole text without gaps", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await importBook(one, sampleBook());
  await openDiary(page, one);
  const seen: string[] = [];
  while ((await page.locator(".reader-head").textContent()) === "狂人日记") {
    seen.push(await visibleText(page));
    const before = await foot(page).textContent();
    await page.keyboard.press("ArrowRight");
    await expect(foot(page)).not.toHaveText(before ?? "");
  }
  expect(seen.length).toBeGreaterThan(3);
  const all = plain(seen.join(""));
  expect(all.startsWith("狂人日记某君昆仲")).toBe(true);
  expect(all.endsWith("救救孩子……")).toBe(true);
  expect(all.match(/赵贵翁的眼色便怪/g)).toHaveLength(12);
  // One page back over the border shows the last page of the chapter.
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator(".reader-head")).toHaveText("狂人日记");
  expect(plain(await visibleText(page))).toBe(plain(seen[seen.length - 1] ?? ""));
});

test("all ways to turn a page work", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await importBook(one, sampleBook());
  await openDiary(page, one);
  // The cover is page 1 of the book, so the first page of the diary is page 2.
  const on = (number: number) => expect(foot(page)).toContainText(`第 ${number + 1} /`);
  const box = (await page.locator(".reader-host").boundingBox()) as { width: number; height: number };
  const click = (share: number) => page.mouse.click(box.width * share, box.height - 60);
  const volume = (detail: string) =>
    page.evaluate((value) => window.dispatchEvent(new CustomEvent("paige:volume", { detail: value })), detail);
  const swipe = (from: number, to: number) =>
    page.evaluate(
      ([from, to]) => {
        const host = document.querySelector(".reader-host") as HTMLElement;
        const send = (type: string, x: number) => {
          const point = { clientX: x, clientY: 300 };
          const event = new Event(type, { bubbles: true, cancelable: true });
          host.dispatchEvent(Object.assign(event, { touches: type === "touchend" ? [] : [point], changedTouches: [point] }));
        };
        send("touchstart", from);
        send("touchmove", (from + to) / 2);
        send("touchmove", to);
        send("touchend", to);
      },
      [from, to] as const,
    );

  await on(1);
  await page.keyboard.press("Space");
  await on(2);
  await page.keyboard.press("Shift+Space");
  await on(1);
  await page.keyboard.press("PageDown");
  await on(2);
  await click(0.95);
  await on(3);
  await click(0.05);
  await on(2);
  await volume("down");
  await on(3);
  await volume("up");
  await on(2);
  await swipe(250, 60);
  await on(3);
  await swipe(60, 250);
  await on(2);
  // A short movement returns to the same page.
  await swipe(200, 188);
  await on(2);
  await click(0.5);
  await expect(page.locator(".reader-bottom")).toBeVisible();
});

test("the place stays when the window, the text size and the mode change", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await importBook(one, sampleBook());
  await openDiary(page, one);
  for (let count = 0; count < 3; count++) {
    await page.keyboard.press("ArrowRight");
    await expect(foot(page)).toContainText(`第 ${count + 3} /`);
  }
  const first = (await visibleText(page)).slice(0, 12);
  const size = page.viewportSize() as { width: number; height: number };

  await page.setViewportSize({ width: 340, height: 520 });
  await expect.poll(() => visibleText(page)).toContain(first.slice(0, 8));
  await page.setViewportSize(size);
  await expect.poll(async () => (await visibleText(page)).startsWith(first)).toBe(true);

  await showBars(page);
  await clickTool(page, "排版");
  for (let count = 0; count < 5; count++) await page.getByRole("slider", { name: "字号" }).press("ArrowRight");
  await expect.poll(() => visibleText(page)).toContain(first.slice(0, 8));
  await page.getByRole("radio", { name: "上下滚动" }).click();
  await expect.poll(() => visibleText(page)).toContain(first.slice(0, 8));
  await page.getByRole("radio", { name: "左右翻页" }).click();
  for (let count = 0; count < 5; count++) await page.getByRole("slider", { name: "字号" }).press("ArrowLeft");
  await page.getByRole("button", { name: "关闭" }).click();
  await expect.poll(async () => (await visibleText(page)).startsWith(first)).toBe(true);
});

test("the book opens at the last place", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  const id = await importBook(one, sampleBook());
  await openDiary(page, one);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect(foot(page)).toContainText("第 4 /");
  const text = await visibleText(page);
  await showBars(page);
  await page.getByRole("button", { name: "返回书架" }).click();
  await page.getByText("呐喊").first().click();
  await expect(foot(page)).toContainText("第 4 /");
  expect(await visibleText(page)).toBe(text);
  const books = await one.call<{ id: string; progress: number; openedAt: number }[]>("library.list");
  const book = books.find((item) => item.id === id);
  expect(book?.progress).toBeGreaterThan(0);
  expect(book?.openedAt).toBeGreaterThan(0);
});

test("scroll mode continues over the chapters", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await importBook(one, sampleBook());
  await page.addInitScript(() => localStorage.setItem("reader", JSON.stringify({ mode: "scroll" })));
  await openBook(page, one);
  const titles = new Set<string>();
  const host = page.locator(".reader-host");
  await expect
    .poll(
      async () => {
        await host.evaluate((element) => element.scrollBy(0, element.clientHeight * 0.8));
        titles.add((await page.locator(".reader-head").textContent()) ?? "");
        return percent(page).textContent();
      },
      { timeout: 20_000, intervals: [40] },
    )
    .toBe("100%");
  expect([...titles]).toEqual(expect.arrayContaining(["狂人日记", "图片与表格", "Down the Rabbit-Hole"]));

  // The way back loads the earlier chapters above the text, and the text must not jump.
  await expect
    .poll(
      async () => {
        await host.evaluate((element) => element.scrollBy(0, -element.clientHeight * 0.8));
        return page.locator(".reader-head").textContent();
      },
      { timeout: 20_000, intervals: [60] },
    )
    .toBe("狂人日记");
});

test("highlights and notes are saved and visible in the text", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  const id = await importBook(one, sampleBook());
  await openDiary(page, one);

  await select(page, "很好的月光");
  await page.getByRole("button", { name: "划线", exact: true }).click();
  await expect(marks(page, "line")).toHaveCount(1);
  await expect(page.locator(".reader-popover")).toHaveCount(0);

  await select(page, "精神分外爽快");
  await page.getByRole("button", { name: "写批注" }).click();
  await page.getByPlaceholder("写下你的想法").fill("为什么爽快？");
  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.locator('.reader-mark[data-sign="note"]')).toHaveCount(1);

  const { highlights } = await one.call<{ highlights: { id: string; place: { quote: string }; note: string }[] }>("notes.list", { bookId: id });
  expect(highlights.map(({ place, note }) => [place.quote, note])).toEqual([
    ["很好的月光", ""],
    ["精神分外爽快", "为什么爽快？"],
  ]);

  // The mark covers exactly its words.
  const covered = await page.evaluate(() => {
    const mark = document.querySelector('.reader-mark[data-style="line"]')?.getBoundingClientRect() as DOMRect;
    const range = document.createRange();
    const walker = document.createTreeWalker(document.querySelectorAll(".book-body")[1] as Node, NodeFilter.SHOW_TEXT);
    let text = "";
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      for (let index = 0; index < (node as Text).length; index++) {
        range.setStart(node, index);
        range.setEnd(node, index + 1);
        const rect = range.getBoundingClientRect();
        const [x, y] = [(rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2];
        if (rect.width && x > mark.left && x < mark.right && y > mark.top && y < mark.bottom) text += (node as Text).data[index];
      }
    }
    return text;
  });
  expect(covered).toBe("很好的月光");

  const box = (await page.locator('.reader-mark[data-sign="note"]').boundingBox()) as { x: number; y: number; width: number; height: number };
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page.getByText("为什么爽快？")).toBeVisible();
  // The text already has a line, so the menu offers only its removal.
  await expect(page.getByRole("button", { name: "划线", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "删除划线" }).click();
  await expect(marks(page, "line")).toHaveCount(1);

  await page.reload();
  await page.getByText("呐喊").first().click();
  await expect(marks(page, "line")).toHaveCount(1);
});

test("a selection by mouse opens the menu, and a click elsewhere only closes it", async ({ page, device }, info) => {
  test.skip(info.project.name === "phone", "phones select text with a long press");
  const one = await device({ testLibrary: true });
  await importBook(one, sampleBook());
  await openDiary(page, one);
  const box = (await page.getByText("今天晚上，很好的月光。").first().boundingBox()) as { x: number; y: number; width: number; height: number };
  await page.mouse.move(box.x + 45, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 160, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect(page.getByRole("button", { name: "提问" })).toBeVisible();
  await page.mouse.click(1200, 600);
  await expect(page.locator(".reader-popover")).toHaveCount(0);
  await expect(foot(page)).toContainText("第 2 /");
});

test("a selection by mouse continues on the next page", async ({ page, device }, info) => {
  test.skip(info.project.name === "phone", "phones select text with a long press");
  const one = await device({ testLibrary: true });
  const id = await importBook(one, sampleBook());
  await openDiary(page, one);
  await page.mouse.move(500, 560);
  await page.mouse.down();
  await page.mouse.move(700, 600, { steps: 3 });
  await page.mouse.move(1265, 660, { steps: 3 });
  await expect(foot(page)).toContainText("第 3 /");
  await page.mouse.move(600, 200, { steps: 3 });
  await page.mouse.up();
  await page.getByRole("button", { name: "划线", exact: true }).click();
  const list = () => one.call<{ highlights: { place: { start: number; end: number; quote: string } }[] }>("notes.list", { bookId: id });
  await expect.poll(async () => (await list()).highlights.length).toBe(1);
  const place = (await list()).highlights[0]?.place;
  expect((place?.end ?? 0) - (place?.start ?? 0)).toBeGreaterThan(60);
  await expect(marks(page, "line").last()).toBeInViewport();
  await page.keyboard.press("ArrowLeft");
  await expect(foot(page)).toContainText("第 2 /");
  await expect(marks(page, "line").first()).toBeInViewport();
});

test("pictures outside the directory of the package arrive", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  const body = '<p>图</p><img src="../图 片/a b.png" alt="x"/>';
  await importBook(one, epub({ title: "Paths", chapters: { "a.xhtml": { title: "a", body } }, files: { "../图 片/a b.png": png(200, 100) } }));
  await openBook(page, one, "Paths");
  await expect.poll(() => page.locator(".book-text img").evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(200);
  await page.locator(".book-text img").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("button", { name: "放大" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("footnotes open next to the text, and links ask before they leave the app", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await importBook(one, sampleBook());
  await openDiary(page, one);
  await page.locator("a[data-note]").first().click();
  await expect(page.locator(".reader-footnote-text")).toHaveText("昆仲：对别人兄弟的敬称。");
  await expect(foot(page)).toContainText("第 2 /");
  await page.keyboard.press("Escape");

  await page.locator("a[data-href]").first().click();
  await expect(page.getByRole("dialog")).toContainText("https://example.com/a?b=1&c=2");
  await page.getByRole("button", { name: "取消" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await page.getByText("第三章").first().click();
  // The link points to the start of this paragraph. With some fonts, the page ends inside the paragraph.
  await expect.poll(async () => plain(await visibleText(page))).toContain("Ohdear!");
  await page.getByRole("button", { name: "回到原处" }).click();
  await expect(page.locator(".reader-head")).toHaveText("狂人日记");
  await expect(foot(page)).toContainText("第 2 /");
  await expect(page.getByRole("button", { name: "回到原处" })).toHaveCount(0);
});

test("contents, search and bookmarks lead to the text", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await importBook(one, sampleBook());
  await openBook(page, one);
  await showBars(page);
  await page.getByRole("button", { name: "目录" }).click();
  await page.getByRole("button", { name: "图片与表格" }).click();
  await expect(page.locator(".reader-head")).toHaveText("图片与表格");

  await page.keyboard.press("ControlOrMeta+f");
  await page.getByPlaceholder("在书里搜索").fill("white  RABBIT");
  await expect(page.getByRole("status")).toHaveText("8 条结果");
  await page.locator(".reader-hit button").first().click();
  await expect(page.locator(".reader-head")).toHaveText("Down the Rabbit-Hole");
  await expect(marks(page, "found").first()).toBeInViewport();
  await page.keyboard.press("ControlOrMeta+f");
  await page.getByPlaceholder("在书里搜索").fill("没有这句话");
  await expect(page.getByText("没有找到。")).toBeVisible();
  await page.getByRole("button", { name: "关闭" }).click();

  await showBars(page);
  await page.getByRole("button", { name: "加书签" }).click();
  await expect(page.getByRole("button", { name: "取消书签" })).toBeVisible();
  await page.getByRole("button", { name: "目录" }).click();
  await page.getByRole("button", { name: "狂人日记" }).click();
  await showBars(page);
  await expect(page.getByRole("button", { name: "加书签" })).toBeVisible();
  await page.getByRole("button", { name: "笔记" }).click();
  await page.locator(".reader-note button").first().click();
  await expect(page.locator(".reader-head")).toHaveText("Down the Rabbit-Hole");
});

test("the line with the chapter and the percentage opens the contents", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await importBook(one, sampleBook());
  await openBook(page, one);
  await showBars(page);
  await expect(page.getByRole("slider")).toHaveCount(0);
  const line = page.locator(".reader-progress");
  await expect(line).toContainText((await page.locator(".reader-head").textContent()) ?? "");
  await expect(line).toContainText((await percent(page).textContent()) ?? "");
  expect((await line.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await line.click();
  const panel = page.getByRole("complementary", { name: "目录" });
  await panel.getByRole("button", { name: "Down the Rabbit-Hole" }).click();
  await expect(page.locator(".reader-head")).toHaveText("Down the Rabbit-Hole");
  await showBars(page);
  await expect(line).toContainText("Down the Rabbit-Hole");
});

test("the tools that are used less are in a menu at the top right", async ({ page, device }, info) => {
  const one = await device({ testLibrary: true });
  await importBook(one, sampleBook());
  await openBook(page, one);
  await showBars(page);
  await expect(page.locator(".reader-top").getByRole("button")).toHaveCount(3);
  const more = page.getByRole("button", { name: "更多", exact: true });
  const menu = page.getByRole("dialog", { name: "更多" });
  await more.click();
  // Only an English book can have a translation, after the user turns it on.
  await expect(menu.getByRole("button")).toHaveText(["搜索", "插件", "排版"]);
  await page.screenshot({ path: info.outputPath("menu.png") });
  const [bar, box] = await Promise.all([page.locator(".reader-top").boundingBox(), menu.boundingBox()]);
  expect(box?.y).toBeGreaterThanOrEqual((bar?.y ?? 0) + (bar?.height ?? 0) - 10);

  // A click outside closes only the menu. It does not add a bookmark or turn the page.
  const mark = await page.getByRole("button", { name: "加书签" }).boundingBox();
  await page.mouse.click((mark?.x ?? 0) + 10, (mark?.y ?? 0) + 10);
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole("button", { name: "加书签" })).toBeVisible();
  await more.click();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(page.locator(".reader-bottom")).toBeVisible();
  await more.click();
  await page.evaluate(() => window.dispatchEvent(new Event("paige:back", { cancelable: true })));
  await expect(menu).toHaveCount(0);
  await expect(page.locator(".reader-bottom")).toBeVisible();

  // The button moves with the edge of the window, so the menu closes.
  await more.click();
  await expect(menu).toBeVisible();
  const { width, height } = page.viewportSize() as { width: number; height: number };
  await page.setViewportSize({ width: width + 60, height });
  await expect(menu).toHaveCount(0);

  await clickTool(page, "搜索");
  await expect(page.getByRole("searchbox")).toBeVisible();
});

test("after the cover, no page moves against the finger", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  // The short chapter is one page, so the chapter that loads during the movement is its visible neighbour.
  const chapters = {
    "cover.xhtml": { body: '<div><img src="cover.png" alt=""/></div>' },
    "short.xhtml": { title: "短章", body: "<p>只有一页。</p>" },
    "long.xhtml": { title: "长章", body: "<p>很长的一章。</p>".repeat(300) },
  };
  await importBook(one, epub({ title: "封面", chapters, files: { "cover.png": png(300, 420) } }));
  await page.goto(one.url);
  await page.evaluate(() => localStorage.setItem("reader", JSON.stringify({ mode: "paged" })));
  await openBook(page, one, "封面");
  for (let turn = 0; turn < 3; turn++) await page.keyboard.press("ArrowLeft");
  await expect(page.locator(".reader-picture")).toBeVisible();
  await expect(page.locator(".reader-unit")).toHaveCount(2);

  const moves = await page.evaluate(async () => {
    const host = document.querySelector(".reader-host") as HTMLElement;
    const moves: { text: string; from: number; to: number }[] = [];
    host.addEventListener("transitionrun", (event) => {
      const unit = event.target as HTMLElement;
      if (!unit.matches(".reader-unit")) return;
      for (const animation of unit.getAnimations()) {
        const [from, to] = (animation.effect as KeyframeEffect)
          .getKeyframes()
          .map((frame) => new DOMMatrix(String(frame.transform)).m41) as [number, number];
        moves.push({ text: unit.textContent?.slice(0, 6) ?? "", from, to });
      }
    });
    const send = (type: string, x: number) => {
      const point = { clientX: x, clientY: 300 };
      const event = new Event(type, { bubbles: true, cancelable: true });
      host.dispatchEvent(Object.assign(event, { touches: type === "touchend" ? [] : [point], changedTouches: [point] }));
    };
    send("touchstart", 300);
    send("touchmove", 200);
    send("touchmove", 60);
    await new Promise(requestAnimationFrame);
    send("touchend", 60);
    // The movement ends after the next chapter is there.
    while (host.querySelectorAll(".reader-unit").length < 3 || host.querySelector(".moving")) {
      await new Promise(requestAnimationFrame);
    }
    return moves;
  });
  await expect(page.locator(".reader-head")).toHaveText("短章");
  expect(moves.length).toBeGreaterThan(0);
  expect(moves.filter(({ from, to }) => to > from)).toEqual([]);
});

test("a right-to-left book turns in the other direction", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  // A synthetic text of common Hebrew words.
  const text = "<p>שלום עולם זה ספר קצר לבדיקה של כיוון הקריאה</p>".repeat(60);
  await importBook(one, epub({ title: "RTL", language: "he", rtl: true, css: "body{direction:rtl}", chapters: { "a.xhtml": { title: "א", body: text }, "b.xhtml": { title: "ב", body: text } } }));
  await openBook(page, one, "RTL");
  await expect(foot(page)).toContainText("第 1 /");
  const first = await visibleText(page);
  expect(first.startsWith("שלום")).toBe(true);
  await page.keyboard.press("ArrowLeft");
  await expect(foot(page)).toContainText("第 2 /");
  expect((await visibleText(page)).length).toBeGreaterThan(100);
  await page.keyboard.press("ArrowRight");
  await expect(foot(page)).toContainText("第 1 /");
  expect(await visibleText(page)).toBe(first);
});

test("a hostile book cannot run code, use the network or cover the app", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  const body = `<p>安全的文字</p><script>window.hacked=1</script><img src="x.png" onerror="window.hacked=1"/>
    <img src="https://evil.example/a.png"/><svg><script>window.hacked=1</script></svg><iframe src="https://evil.example"></iframe>
    <a href="javascript:window.hacked=1">点我</a><form action="https://evil.example"><input/></form>
    <div style="position:fixed;inset:0;z-index:99999;background:url(https://evil.example/b.png)">盖住</div>`;
  const css = `@import url(https://evil.example/a.css); @font-face{font-family:x;src:url(https://evil.example/x.woff)}
    body{background:url(https://evil.example/c.png);font-family:x} .reader-bar,nav,button{display:none!important} *{position:fixed;inset:0}`;
  await importBook(one, epub({ title: "Hostile", css, chapters: { "a.xhtml": { title: "a", body } } }));
  const outside: string[] = [];
  page.on("request", (request) => !request.url().startsWith(one.url) && outside.push(request.url()));
  await openBook(page, one, "Hostile");
  await page.getByText("点我").click();
  await showBars(page);
  await expect(page.getByRole("button", { name: "目录" })).toBeVisible();
  expect(await page.evaluate(() => "hacked" in window)).toBe(false);
  expect(outside).toEqual([]);
});

test("a book that cannot open explains why", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await importBook(one, sampleBook());
  await page.route("**/core/call/book.open", (route) => route.fulfill({ status: 400, json: { code: "drm", message: "" } }));
  await page.goto(one.url);
  await page.getByText("呐喊").first().click();
  await expect(page.getByRole("alert")).toHaveText("这本书有版权保护，无法打开。");
  await page.getByRole("button", { name: "返回书架" }).click();
  await expect(page.getByText("呐喊").first()).toBeVisible();
});

test("the end of a chapter goes to the learning module once", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await importBook(one, sampleBook());
  const chapters: string[] = [];
  await page.route("**/core/call/learn.readChapter", (route) => {
    chapters.push(route.request().postDataJSON().chapterId);
    return route.fulfill({ json: null });
  });
  await openDiary(page, one);
  await showBars(page);
  // A jump into the last page is not reading.
  await page.getByRole("button", { name: "目录" }).click();
  await page.getByRole("button", { name: "图片与表格" }).click();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".reader-head")).toHaveText("图片与表格");
  while ((await page.locator(".reader-head").textContent()) === "图片与表格") {
    const before = await foot(page).textContent();
    await page.keyboard.press("ArrowRight");
    await expect(foot(page)).not.toHaveText(before ?? "");
  }
  await expect.poll(() => chapters.filter((chapter) => chapter === "text/two.xhtml")).toHaveLength(1);
});

test("nothing on a narrow page is wider than the page", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await importBook(one, sampleBook());
  await page.setViewportSize({ width: 320, height: 600 });
  await openBook(page, one);
  await showBars(page);
  await page.getByRole("button", { name: "目录" }).click();
  await page.getByRole("button", { name: "图片与表格" }).click();
  await expect(page.locator(".reader-head")).toHaveText("图片与表格");
  const wide = await page.evaluate(() => {
    const unit = [...document.querySelectorAll<HTMLElement>(".reader-unit")].find((item) => item.style.visibility !== "hidden" && item.querySelector("table"));
    return [...(unit?.querySelectorAll<HTMLElement>("table, img, pre, p") ?? [])].map((item) => item.getClientRects()[0]?.width ?? 0).filter((width) => width > 320 - 48 + 1);
  });
  expect(wide).toEqual([]);
});

test("a cover fills one page, also on a phone on its side", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await importBook(one, sampleBook());
  await page.setViewportSize({ width: 740, height: 340 });
  await openBook(page, one);
  await expect(page.locator(".reader-host img").first()).toBeVisible();
  await expect(foot(page)).toContainText("第 1 /");
  await page.keyboard.press("ArrowRight");
  await expect(foot(page)).toContainText("第 2 /");
  await expect(page.locator(".reader-head")).toHaveText("狂人日记");
});

test("quotation marks are wide in Chinese and narrow in English, in each font", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  const chinese = "<p>患“迫害狂”之类。“好。”他说：“是‘我’的”。</p>";
  await importBook(one, epub({ title: "Quotes", language: "en", chapters: { "a.xhtml": { title: "a", body: chinese } } }));
  await importBook(one, epub({ title: "English", chapters: { "a.xhtml": { title: "a", body: "<p>He said “yes” to it.</p>" } } }));
  /** The distance from the character before a mark to the character after it, in characters. */
  const gaps = (pairs: string[]) =>
    page.evaluate((pairs) => {
      const body = document.querySelector(".book-body") as HTMLElement;
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      const boxes: { sign: string; rect: DOMRect }[] = [];
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        for (let index = 0; index < (node as Text).length; index++) {
          const range = document.createRange();
          range.setStart(node, index);
          range.setEnd(node, index + 1);
          boxes.push({ sign: (node as Text).data.charAt(index), rect: range.getBoundingClientRect() });
        }
      }
      const text = boxes.map(({ sign }) => sign).join("");
      const size = Number.parseFloat(getComputedStyle(body).fontSize);
      return pairs.map((pair) => {
        const first = text.indexOf(pair);
        const [a, b] = [boxes[first]?.rect, boxes[first + pair.length - 1]?.rect];
        return Math.round((((b?.left ?? 0) - (a?.right ?? 0)) / size) * 100) / 100;
      });
    }, pairs);
  /** The empty part of the square after the ink of a sign, in characters. */
  const emptyAfter = (sign: string) =>
    page.evaluate((sign) => {
      const text = document.querySelector(".book-text") as HTMLElement;
      const canvas = Object.assign(document.createElement("canvas"), { width: 200, height: 200 });
      // WebKit finds some fonts only for a canvas in the document.
      text.append(canvas);
      const context = canvas.getContext("2d") as CanvasRenderingContext2D;
      context.font = `100px ${getComputedStyle(text).fontFamily}`;
      context.fillText(sign, 0, 120);
      const { data } = context.getImageData(0, 0, 100, 200);
      canvas.remove();
      let right = 0;
      for (let index = 0; index < 100 * 200; index++) if (data[index * 4 + 3]) right = Math.max(right, (index % 100) + 1);
      return 1 - right / 100;
    }, sign);
  await page.setViewportSize({ width: 1280, height: 800 });
  for (const font of ["book", "serif", "sans", "kai"]) {
    await page.goto(one.url);
    await page.evaluate((font) => localStorage.setItem("reader", JSON.stringify({ font, justify: false })), font);
    await openBook(page, one, "Quotes");
    // One mark has one character.
    for (const [index, gap] of (await gaps(["患“迫", "狂”之", "是‘我", "我’的"])).entries()) {
      expect(Math.abs(gap - 1), `${font}, mark ${index}: ${gap}`).toBeLessThan(0.06);
    }
    // Two signs next to each other have one and a half. The first sign gives this half from its own empty part, and keeps
    // a small space. In some fonts of Linux, “：” stands in the middle of its square, so it can give less.
    for (const [index, gap] of (await gaps(["类。“好", "好。”他", "说：“是"])).entries()) {
      const given = Math.min(0.5, (await emptyAfter(index < 2 ? "。" : "：")) - 0.05);
      expect(given, `${font}, pair ${index}`).toBeGreaterThan(0.2);
      expect(Math.abs(gap - (2 - given)), `${font}, pair ${index}: ${gap}, given ${given}`).toBeLessThan(0.06);
    }
    await openBook(page, one, "English");
    expect(await page.locator(".book-text").evaluate((item) => getComputedStyle(item).fontFamily)).not.toMatch(/^"?(Songti|PingFang|Kaiti)/);
    // The space between the words is part of the distance.
    for (const gap of await gaps(["d “y", "s” t"])) expect(gap).toBeLessThan(0.9);
  }
});

test("a drawing in a book does not load an outside address", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  const asked: string[] = [];
  await page.route("https://outside.invalid/**", (route) => {
    asked.push(route.request().url());
    return route.abort();
  });
  const shape = (name: string, value: string) => `<rect x="0" y="0" width="90" height="90" ${name}="${value}"/>`;
  const drawing = [
    shape("mask", "\\75rl(https://outside.invalid/mask-escape.svg#a)"),
    shape("mask", "image-set('https://outside.invalid/mask-set.png' 1x)"),
    shape("fill", "\\75rl(https://outside.invalid/fill.svg#a)"),
    shape("clip-path", "\\75rl(https://outside.invalid/clip.svg#a)"),
    `<path d="M0 0L50 50" stroke="red" marker-end="\\75rl(https://outside.invalid/marker.svg#a)"/>`,
  ].join("");
  const body = `<p>第一段</p><svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 100 100">${drawing}</svg>`;
  await importBook(one, epub({ title: "外部地址", chapters: { "a.xhtml": { title: "一", body } } }));
  await openBook(page, one, "外部地址");
  await page.waitForTimeout(800);
  expect(asked).toEqual([]);
});

test("a book cannot hide the highlights of the user", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  const css = "+ * { display: none } ~ * { display: none }";
  await importBook(one, epub({ title: "样式", css, chapters: { "a.xhtml": { title: "一", body: "<p>今天晚上，很好的月光。</p>" } } }));
  await openBook(page, one, "样式");
  await select(page, "月光");
  await page.getByRole("button", { name: "划线", exact: true }).click();
  await expect(page.locator(".reader-mark").first()).toBeAttached();
  await expect(page.locator(".reader-marks").first()).not.toHaveCSS("display", "none");
});

test("a book font does not change the letters of the app", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  const names = ["PingFang SC", "Songti SC", "Noto Sans SC Variable"].map((name) => `@font-face{font-family:"${name}";src:url(f.ttf)}`);
  const chapters = { "a.xhtml": { title: "一", body: "<p>正文</p>" } };
  await importBook(one, epub({ title: "字体", css: names.join(""), chapters, files: { "f.ttf": "x" } }));
  // The app has fonts of its own among these names. A book must not add to them.
  const fonts = () =>
    page.evaluate(() => {
      const app = getComputedStyle(document.documentElement).fontFamily + getComputedStyle(document.body).fontFamily;
      return [...document.fonts].map((font) => font.family.replace(/["']/g, "")).filter((name) => app.includes(name));
    });
  await page.goto(one.url);
  await expect(page.locator(".library-book")).toHaveCount(1);
  const before = await fonts();
  await openBook(page, one, "字体");
  expect(await fonts()).toEqual(before);
});

test("a book can use its own font under its private name", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  const css = `@font-face{font-family:Mine;src:url(f.ttf)} @font-face{font-family:Other;src:url(g.ttf)} p{font-family:Mine,serif}`;
  const chapters = { "a.xhtml": { title: "一", body: "<p>正文</p>" } };
  await importBook(one, epub({ title: "字体", css, chapters, files: { "f.ttf": "x", "g.ttf": "y" } }));
  await openBook(page, one, "字体");
  // The file is not a font, so the browser reports an error. It asks only for a font that the text uses.
  const fonts = () =>
    page.evaluate(() => {
      const all = [...document.fonts].map((font) => `${font.family.replace(/["']/g, "")} ${font.status}`);
      // The others are the fonts of the app.
      return all.filter((font) => font.startsWith("b-")).sort();
    });
  await expect.poll(fonts).toEqual(["b-Mine error", "b-Other unloaded"]);
});

async function writeNote(page: Page, device: Device) {
  await importBook(device, sampleBook());
  await openBook(page, device, /呐喊/);
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".reader-head")).toHaveText("狂人日记");
  await select(page, "很好的月光");
  await page.getByRole("button", { name: "写批注" }).click();
  const field = page.locator(".reader-note-editor textarea");
  await field.fill("想了很久才写好的一段笔记");
  return field;
}

test("a click on the page does not lose the text of a note", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  const field = await writeNote(page, one);
  const box = (await page.locator(".reader-host").boundingBox()) as { width: number; height: number };
  await page.mouse.click(box.width / 2, box.height - 40);
  await page.waitForTimeout(500);
  const { highlights } = await one.call<{ highlights: { note?: string }[] }>("notes.list", {});
  const kept = highlights.some(({ note }) => note?.includes("想了很久")) || (await field.isVisible());
  expect(kept).toBe(true);
});

test("Escape that ends an input method does not close the note", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  const field = await writeNote(page, one);
  // An input method sends this key to the page while the user cancels the characters.
  await field.dispatchEvent("keydown", { key: "Escape", keyCode: 229, isComposing: true, bubbles: true });
  await page.waitForTimeout(200);
  await expect(field).toBeVisible();
});

const moon = (count: number) => "<p>今天晚上，很好的月光。</p>".repeat(count);

async function openScrolling(page: Page, device: Device, chapters: Record<string, { title: string; body: string }>) {
  const id = await importBook(device, epub({ title: "跳转", chapters }));
  await page.addInitScript(() => localStorage.setItem("reader", JSON.stringify({ mode: "scroll" })));
  await openBook(page, device, "跳转");
  return id;
}

test("the contents open a short chapter in scroll mode", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await openScrolling(page, one, {
    "a.xhtml": { title: "第一章", body: moon(200) },
    "b.xhtml": { title: "第二章", body: moon(2) },
    "c.xhtml": { title: "第三章", body: moon(200) },
  });
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "目录" }).click();
  await page.locator(".reader-panel").getByRole("button", { name: "第二章" }).click();
  await page.waitForTimeout(1000);
  await expect(page.locator(".reader-head")).toHaveText("第二章");
});

test("a jump to the end of a chapter in scroll mode is not reading", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  const id = await openScrolling(page, one, {
    "a.xhtml": { title: "第一章", body: `<p><a href="b.xhtml#end">到第二章的末尾</a></p>${moon(200)}` },
    "b.xhtml": { title: "第二章", body: `${moon(200)}<p id="end">第二章的末尾</p>` },
    "c.xhtml": { title: "第三章", body: moon(200) },
  });
  await page.getByText("到第二章的末尾").click();
  await expect(page.locator(".reader-head")).toHaveText("第二章");
  await page.waitForTimeout(1500);
  const books = await one.call<{ bookId: string; chapters: { id: string; read: boolean }[] }[]>("learn.overview");
  const chapters = books.find(({ bookId }) => bookId === id)?.chapters ?? [];
  expect(chapters.filter(({ read }) => read).map((chapter) => chapter.id)).toEqual([]);
});

test("the reader tells the Android app that a book is open, and the back button closes the book", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await importBook(one, sampleBook());
  await openBook(page, one, /呐喊/);
  // MainActivity.kt sends the volume keys only while this is set. See src-tauri/src/shell.js.
  const reading = await page.evaluate(() => document.documentElement.dataset.reading);
  // If nothing cancels this event, the app goes to the background.
  const goesOn = await page.evaluate(() => window.dispatchEvent(new Event("paige:back", { cancelable: true })));
  expect({ reading, goesOn }).toEqual({ reading: "true", goesOn: false });
});

test("the back button closes a panel first, then the book", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await importBook(one, sampleBook());
  await openBook(page, one);
  const back = () => page.evaluate(() => window.dispatchEvent(new Event("paige:back", { cancelable: true })));
  await showBars(page);
  await page.getByRole("button", { name: "目录" }).click();
  await expect(page.locator(".reader-panel")).toBeVisible();
  expect(await back()).toBe(false);
  await expect(page.locator(".reader-panel")).toHaveCount(0);
  await expect(foot(page)).toBeVisible();
  expect(await back()).toBe(false);
  await expect(foot(page)).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.dataset.reading)).toBeUndefined();
});

test("a note that was not saved comes back, and only Cancel discards it", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  const field = await writeNote(page, one);
  await page.route("**/core/call/notes.saveHighlight", (route) => route.abort(), { times: 1 });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(field).toHaveValue("想了很久才写好的一段笔记");
  await page.getByRole("button", { name: "取消" }).click();
  await expect(field).toHaveCount(0);
  const { highlights } = await one.call<{ highlights: unknown[] }>("notes.list", {});
  expect(highlights).toEqual([]);
});

const longChapter = Array.from({ length: 200 }, (_, index) => `<p>第${index}段。今天晚上，很好的月光。</p>`).join("");

for (const mode of ["paged", "scroll"]) {
  test(`a look at a book does not replace the newer place of another device (${mode})`, async ({ page, device }) => {
    const one = await device({ testLibrary: true });
    const id = await importBook(one, epub({ title: "位置", chapters: { "a.xhtml": { title: "一", body: longChapter } } }));
    await page.addInitScript((mode) => localStorage.setItem("reader", JSON.stringify({ mode })), mode);
    // The reader has the old place. Then the newer place of another device arrives, before the first page appears.
    const place = { unit: "a.xhtml", start: 700, end: 700, quote: "" };
    await page.route("**/core/call/book.unit", async (route) => {
      await one.call("book.savePlace", { id, place, progress: 0.8 });
      await route.continue();
    });
    const saved = async () => (await one.call<{ place?: { start: number } }>("book.open", { id })).place?.start;
    await openBook(page, one, "位置");
    // Nobody turns a page. A new size of the window is no movement of the user.
    await page.setViewportSize({ width: 500, height: 600 });
    await page.waitForTimeout(1500);
    expect(await saved()).toBe(700);
    await page.keyboard.press("PageDown");
    await expect.poll(saved).not.toBe(700);
  });
}

test("a look at a book moves it to the front of the shelf", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  const chapters = { "a.xhtml": { title: "一", body: "<p>正文</p>" } };
  await importBook(one, epub({ title: "先来的书", chapters }));
  await importBook(one, epub({ title: "后来的书", chapters }));
  await page.goto(one.url);
  const first = page.locator(".library-book-open").first();
  await expect(first).toContainText("后来的书");
  await openBook(page, one, "先来的书");
  await showBars(page);
  await page.getByRole("button", { name: "返回书架" }).click();
  await expect(first).toContainText("先来的书");
});

test("the way back stays for some pages in scroll mode", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await importBook(one, sampleBook());
  await page.addInitScript(() => localStorage.setItem("reader", JSON.stringify({ mode: "scroll" })));
  await openBook(page, one);
  await showBars(page);
  await page.getByRole("button", { name: "目录" }).click();
  await page.locator(".reader-panel").getByRole("button", { name: "狂人日记" }).click();
  await expect(page.locator(".reader-head")).toHaveText("狂人日记");
  const back = page.getByRole("button", { name: "回到原处" });
  await expect(back).toBeVisible();
  const scroll = async (times: number, pages: number) => {
    for (let count = 0; count < times; count++) {
      await page.locator(".reader-host").evaluate((host, pages) => host.scrollBy(0, host.clientHeight * pages), pages);
      await page.waitForTimeout(50);
    }
  };
  // One movement of a finger sends many scroll events. Together they are less than two pages.
  await scroll(12, 0.1);
  await expect(back).toBeVisible();
  await scroll(12, 0.5);
  await expect(back).toHaveCount(0);
});

test("the volume keys turn no page while something is open over the text", async ({ page, device }) => {
  await onePage(page);
  const one = await device({ testLibrary: true });
  const field = await writeNote(page, one);
  const volume = () => page.evaluate(() => window.dispatchEvent(new CustomEvent("paige:volume", { detail: "down" })));
  // Without this value, Android gives the keys back to the system, and they change the volume.
  const reading = () => page.evaluate(() => document.documentElement.dataset.reading);
  const stays = async () => {
    expect(await reading()).toBeUndefined();
    const before = await foot(page).textContent();
    await volume();
    await page.waitForTimeout(200);
    expect(await foot(page).textContent()).toBe(before);
  };
  await stays();
  await expect(field).toBeVisible();
  await page.getByRole("button", { name: "取消" }).click();
  await showBars(page);
  await page.getByRole("button", { name: "目录" }).click();
  await expect(page.locator(".reader-panel")).toBeVisible();
  await stays();
  await page.locator(".reader-panel").getByRole("button", { name: "关闭" }).click();
  await expect.poll(reading).toBe("true");
  const before = await foot(page).textContent();
  await volume();
  await expect(foot(page)).not.toHaveText(before ?? "");
});

test("a note comes back in the next opening when the book closed without a save", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  const field = await writeNote(page, one);
  const back = () => page.evaluate(() => window.dispatchEvent(new Event("paige:back", { cancelable: true })));
  const notes = async () => (await one.call<{ highlights: { note: string }[] }>("notes.list", {})).highlights.map(({ note }) => note);
  const offer = page.getByRole("button", { name: "继续写批注" });
  await expect(field).toBeVisible();
  await page.route("**/core/call/notes.saveHighlight", (route) => route.abort());
  await back();
  // The save fails, so the editor comes back with the text. The next try to leave works.
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(field).toHaveValue("想了很久才写好的一段笔记");
  await back();
  await expect(field).toHaveCount(0);
  await back();
  await expect(foot(page)).toHaveCount(0);
  await page.unroute("**/core/call/notes.saveHighlight");
  expect(await notes()).toEqual([]);

  // The reader is on another page now. The note goes to its own text.
  await openBook(page, one);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await offer.click();
  await expect(field).toHaveValue("想了很久才写好的一段笔记");
  await expect(page.locator(".reader-head")).toHaveText("狂人日记");
  await expect(marks(page, "chosen").first()).toBeVisible();
  await page.getByRole("button", { name: "保存" }).click();
  await expect.poll(notes).toEqual(["想了很久才写好的一段笔记"]);
  await openBook(page, one);
  await page.waitForTimeout(300);
  await expect(offer).toHaveCount(0);
});

test("a note survives the end of the app, and Cancel discards it for good", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  const field = await writeNote(page, one);
  const offer = page.getByRole("button", { name: "继续写批注" });
  await expect.poll(async () => (await one.call<unknown[]>("notes.drafts", { bookId: await bookId(one) })).length).toBe(1);
  // Nothing in the page runs any more.
  await page.route("**/core/call/notes.saveHighlight", (route) => route.abort());
  await page.goto("about:blank");
  await openBook(page, one);
  await offer.click();
  await expect(field).toHaveValue("想了很久才写好的一段笔记");
  await page.getByRole("button", { name: "取消" }).click();
  await expect(field).toHaveCount(0);
  await expect(offer).toHaveCount(0);
  await expect.poll(() => bookId(one).then((id) => one.call("notes.drafts", { bookId: id }))).toEqual([]);
});

const bookId = async (device: Device) => (await device.call<{ id: string }[]>("library.list"))[0]?.id;

test("the back button works while a book does not open", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await importBook(one, sampleBook());
  await page.route("**/core/call/book.open", (route) => route.fulfill({ status: 400, json: { code: "badBook", message: "" } }));
  await page.goto(one.url);
  await page.getByText(/呐喊/).first().click();
  await expect(page.getByRole("alert")).toBeVisible();
  expect(await page.evaluate(() => window.dispatchEvent(new Event("paige:back", { cancelable: true })))).toBe(false);
  await expect(page.locator(".library")).toBeVisible();
});

test("each turned page counts, also when the browser draws late", async ({ page, device }) => {
  // On a busy computer, the next frame can come seconds later.
  await page.addInitScript(() => {
    const held: FrameRequestCallback[] = [];
    const draw = window.requestAnimationFrame.bind(window);
    let hold = false;
    window.requestAnimationFrame = (callback) => (hold ? -held.push(callback) : draw(callback));
    window.addEventListener("test:hold", () => (hold = true));
    window.addEventListener("test:draw", () => {
      hold = false;
      for (const callback of held.splice(0)) draw(callback);
    });
  });
  const one = await device({ testLibrary: true });
  const long = Array.from({ length: 60 }, (_, index) => `<p>第${index}段。${"春眠不觉晓，处处闻啼鸟。".repeat(6)}</p>`).join("");
  const chapters = { "a.xhtml": { title: "一", body: "<p>短。</p>" }, "b.xhtml": { title: "二", body: "<p>短。</p>" }, "c.xhtml": { title: "三", body: long } };
  await importBook(one, epub({ title: "慢", chapters }));
  const read: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/call/learn.readChapter")) read.push(request.postDataJSON().chapterId);
  });
  await openBook(page, one, "慢");
  const send = (name: string) => page.evaluate((name) => window.dispatchEvent(new Event(name)), name);
  const shown = () => visibleText(page).then((text) => /第\d+段/.exec(text)?.[0]);
  await expect(page.locator(".book-text")).toHaveCount(2);

  await send("test:hold");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".book-text")).toHaveCount(3);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  const before = await shown();
  expect(before).not.toBe("第0段");
  // A font of the book arrives before the browser draws. The page must stay.
  await page.evaluate(() => document.fonts.dispatchEvent(new Event("loadingdone")));
  expect(await shown()).toBe(before);
  await send("test:draw");
  await expect(foot(page)).toContainText("第 5 /");
  await expect.poll(() => read).toEqual(["a.xhtml", "b.xhtml"]);
});
