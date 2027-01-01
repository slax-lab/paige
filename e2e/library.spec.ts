import path from "node:path";
import type { Page } from "@playwright/test";
import type { Book } from "../src/commands";
import { type Device, expect, test } from "./device";
import { epub, importBook, png } from "./epub";
import { makeEpub } from "./library-epub";
import { chooseIn } from "./select";
import { openDetails } from "./shelf";

const file = (title: string, author?: string) => ({
  name: `${title}.epub`,
  mimeType: "application/epub+zip",
  buffer: makeEpub({ title, author }),
});

async function add(device: Device, title: string, author?: string): Promise<Book> {
  const response = await fetch(`${device.url}/core/import/${encodeURIComponent(title)}.epub`, {
    method: "POST",
    body: new Uint8Array(makeEpub({ title, author })),
  });
  expect(response.ok).toBe(true);
  return response.json();
}

/** Gives files to the page, like a share, a drop or "open with". */
const receive = (page: Page, ...files: { name: string; buffer: Buffer }[]) =>
  page.evaluate(
    (list) => {
      const detail = list.map(({ name, bytes }) => new File([new Uint8Array(bytes)], name));
      window.dispatchEvent(new CustomEvent("paige:open-files", { detail }));
    },
    files.map(({ name, buffer }) => ({ name, bytes: [...buffer] })),
  );

const books = (page: Page) => page.locator(".library-book-title");
const card = (page: Page, title: string) => page.locator(".library-book-open", { hasText: title });

test("imports many files and gives the reason for a bad one", async ({ page, device }, { project }) => {
  test.skip(project.name === "phone", "A phone has no button for files.");
  const { url } = await device({ testLibrary: true });
  await page.goto(url);
  await expect(page.getByRole("heading", { name: "从第一本书开始" })).toBeVisible();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "选择文件" }).click();
  await (await chooser).setFiles([
    file("呐喊", "鲁迅"),
    { name: "照片.epub", mimeType: "", buffer: Buffer.from("not a book") },
    file("The Lost World", "Arthur Conan Doyle"),
  ]);
  await expect(books(page)).toHaveCount(2);
  const status = page.locator(".library-import");
  await expect(status).toContainText("1 个文件没有导入");
  await expect(status).toContainText("照片.epub 这不是 EPUB 文件，或者文件已损坏。");
  await status.getByRole("button", { name: "知道了" }).click();
  await expect(status).toHaveCount(0);
});

test("says that a book is already on the shelf", async ({ page, device }, { project }) => {
  test.skip(project.name === "phone", "A phone has no button for files.");
  const { url } = await device({ testLibrary: true });
  await page.goto(url);
  const choose = async (button: string, ...files: ReturnType<typeof file>[]) => {
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: button, exact: true }).click();
    await (await chooser).setFiles(files);
  };
  const status = page.locator(".library-import");
  await choose("选择文件", file("呐喊", "鲁迅"));
  await expect(status).toHaveText("已加入 1 本书");
  await choose("导入", file("呐喊", "鲁迅"), file("The Lost World", "Arthur Conan Doyle"));
  await expect(status).toHaveText("已加入 1 本书1 本书已经在书架里");
  await choose("导入", file("呐喊", "鲁迅"));
  await expect(status).toHaveText("1 本书已经在书架里");
  await expect(books(page)).toHaveCount(2);
});

test("a file that is already on the shelf moves its book behind the pinned books", async ({ page, device }) => {
  const computer = await device({ testLibrary: true });
  const pinned = await add(computer, "呐喊");
  await add(computer, "边城");
  await add(computer, "Alice");
  await computer.call("library.update", { id: pinned.id, pinned: true });
  await page.goto(computer.url);
  await expect(books(page)).toHaveText(["呐喊", "Alice", "边城"]);
  // The open shelf changes without a reload.
  await add(computer, "边城");
  await expect(books(page)).toHaveText(["呐喊", "边城", "Alice"]);
});

test("takes files from a drop and from the system, also on another page", async ({ page, device }, { project }) => {
  test.skip(project.name === "phone", "A phone opens the book. See the next tests.");
  const { url } = await device({ testLibrary: true });
  await page.goto(url);
  await page.getByRole("button", { name: "设置" }).click();
  await receive(page, file("分享来的书"));
  await expect(books(page)).toHaveText(["分享来的书"]);

  const transfer = await page.evaluateHandle((bytes) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)], "b.epub"));
    return data;
  }, [...makeEpub({ title: "拖来的书" })]);
  await page.dispatchEvent("main", "dragover", { dataTransfer: transfer });
  await expect(page.getByText("松开，加入这些书")).toBeVisible();
  await page.dispatchEvent("main", "drop", { dataTransfer: transfer });
  await expect(books(page)).toHaveCount(2);
  await expect(page.getByText("松开，加入这些书")).toHaveCount(0);
});

test("a phone has no button for files, and the empty shelf explains the share", async ({ page, device }, { project }) => {
  test.skip(project.name !== "phone");
  const phone = await device({ testLibrary: true, phone: true });
  await page.goto(phone.url);
  await expect(page.getByRole("heading", { name: "从第一本书开始" })).toBeVisible();
  await expect(page.locator(".library-empty")).toContainText("分享");
  await expect(page.getByRole("button", { name: "选择文件" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "找一本书" })).toBeVisible();
  await add(phone, "呐喊");
  await expect(books(page)).toHaveCount(1);
  await expect(page.getByRole("button", { name: "导入", exact: true })).toHaveCount(0);
  await expect(page.locator("input[type=file]")).toHaveCount(0);
});

test("a narrow window on a computer keeps the button for files", async ({ page, device }, { project }) => {
  test.skip(project.name === "phone");
  await page.setViewportSize({ width: 400, height: 700 });
  const computer = await device({ testLibrary: true });
  await add(computer, "呐喊");
  await page.goto(computer.url);
  await expect(page.getByRole("button", { name: "导入", exact: true })).toBeVisible();
});

test("a book that is shared to a phone opens and stays on the shelf", async ({ page, device }, { project }) => {
  test.skip(project.name !== "phone");
  const phone = await device({ testLibrary: true, phone: true });
  await page.goto(phone.url);
  const text = page.locator(".reader-host");
  const goBack = () => page.evaluate(() => window.dispatchEvent(new Event("paige:back", { cancelable: true })));
  await page.getByRole("button", { name: "设置" }).click();
  await receive(page, file("呐喊"));
  await expect(text).toContainText("呐喊");
  // Another book arrives while this one is open.
  await receive(page, file("边城"));
  await expect(text).toContainText("边城");
  await goBack();
  await expect(books(page)).toHaveCount(2);
  await expect(page.locator(".library-import")).toHaveCount(0);

  // The same file opens the book that is already there.
  await receive(page, file("呐喊"));
  await expect(text).toContainText("呐喊");
  await goBack();
  await expect(books(page)).toHaveCount(2);
});

test("a phone stays on the shelf for many files and for a bad one", async ({ page, device }, { project }) => {
  test.skip(project.name !== "phone");
  const phone = await device({ testLibrary: true, phone: true });
  await page.goto(phone.url);
  const status = page.locator(".library-import");
  await receive(page, { name: "照片.epub", buffer: Buffer.from("not a book") });
  await expect(status).toContainText("照片.epub 这不是 EPUB 文件，或者文件已损坏。");
  await receive(page, file("呐喊"), file("边城"));
  await expect(status).toHaveText("已加入 2 本书");
  await expect(books(page)).toHaveCount(2);
});

test("a shared book wins over the first book of a new user", async ({ page, device }, { project }) => {
  test.skip(project.name !== "phone");
  const phone = await device({ testLibrary: true, firstRun: true, phone: true, packs: path.resolve("tests/fixtures/packs") });
  // The import ends after the first book is open.
  await page.route("**/core/import/**", async (route) => {
    await expect(page.locator(".reader-host")).toBeVisible();
    await route.continue();
  });
  await page.addInitScript(
    (bytes) =>
      addEventListener("load", () => {
        const detail = [new File([new Uint8Array(bytes)], "a.epub")];
        window.dispatchEvent(new CustomEvent("paige:open-files", { detail }));
      }),
    [...makeEpub({ title: "分享来的书" })],
  );
  await page.goto(phone.url);
  await expect(page.locator(".reader-host")).toContainText("分享来的书");
});

test("files wait while the data does not open", async ({ page, device }) => {
  const { url } = await device();
  await page.route("**/devices.state", (route) => route.fulfill({ json: { status: "closed" } }));
  let imports = 0;
  await page.route("**/core/import/**", (route) => {
    imports++;
    return route.abort();
  });
  await page.goto(url);
  await expect(page.getByRole("alert")).toBeVisible();
  await page.evaluate(() =>
    window.dispatchEvent(new CustomEvent("paige:open-files", { detail: [new File(["PK"], "a.epub")] })),
  );
  await page.evaluate(() => new Promise(requestAnimationFrame));
  expect(imports).toBe(0);
});

test("searches and selects books, the last read one first", async ({ page, device }, { project }) => {
  const phone = await device({ testLibrary: true });
  for (const [title, author] of [["呐喊", "鲁迅"], ["Alice", "Lewis Carroll"], ["边城", "沈从文"]]) {
    await add(phone, title, author);
  }
  await page.goto(phone.url);
  await expect(books(page)).toHaveCount(3);
  await expect(books(page)).toHaveText(["边城", "Alice", "呐喊"]);
  await card(page, "Alice").click();
  await expect(page.locator(".reader")).toBeVisible();
  await page.goto(phone.url);
  await expect(books(page)).toHaveText(["Alice", "边城", "呐喊"]);
  await expect(page.getByLabel("排序")).toHaveCount(0);

  const search = page.getByRole("searchbox");
  if (project.name === "phone") {
    await expect(search).toHaveCount(0);
    const button = page.getByRole("button", { name: "搜索书名或作者" });
    const { x, y, width } = (await button.boundingBox())!;
    expect(x + width).toBeGreaterThan(page.viewportSize()!.width - 24);
    const line = (await page.getByRole("button", { name: "我的书" }).boundingBox())!;
    expect(Math.abs(y + 22 - (line.y + line.height / 2))).toBeLessThan(4);
    await button.click();
    await expect(search).toBeFocused();
  }
  await search.fill("carroll");
  await expect(books(page)).toHaveText(["Alice"]);
  await search.fill("没有这本");
  await expect(page.getByText("没有找到这样的书。")).toBeVisible();
  await search.fill("");
  if (project.name === "phone") {
    await search.fill("carroll");
    await page.getByRole("button", { name: "取消" }).click();
    await expect(search).toHaveCount(0);
    await expect(books(page)).toHaveCount(3);
  }

  await page.getByRole("button", { name: "选择", exact: true }).click();
  await card(page, "呐喊").click();
  await card(page, "边城").click();
  await expect(page.getByText("已选 2 本")).toBeVisible();
  const details = page.getByRole("button", { name: "书的信息" });
  await expect(details).toBeDisabled();
  await page.getByRole("button", { name: "置顶", exact: true }).click();
  // The selection ends, and the pinned books keep their order.
  await expect(page.getByText("已选 2 本")).toHaveCount(0);
  await expect(books(page)).toHaveText(["边城", "呐喊", "Alice"]);
  // A pinned book that the user reads moves to the front.
  await card(page, "呐喊").click();
  await expect(page.locator(".reader")).toBeVisible();
  await page.goto(phone.url);
  await expect(books(page)).toHaveText(["呐喊", "边城", "Alice"]);
  await page.getByRole("button", { name: "选择", exact: true }).click();
  await card(page, "边城").click();
  await page.getByRole("button", { name: "取消置顶" }).click();
  await expect(books(page)).toHaveText(["呐喊", "Alice", "边城"]);
  await expect(page.getByText("分组")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "全部" })).toHaveCount(0);
});

test("a finger that stays on a cover selects the book", async ({ page, device }, { project }) => {
  test.skip(project.name !== "phone", "A computer has buttons for this.");
  const phone = await device({ testLibrary: true });
  await add(phone, "呐喊");
  await add(phone, "边城");
  await page.goto(phone.url);
  await expect(page.locator(".library-more")).toHaveCount(0);
  const { x, y, width } = (await card(page, "呐喊").boundingBox())!;
  await page.mouse.move(x + width / 2, y + 40);
  await page.mouse.down();
  await expect(page.getByText("已选 1 本")).toBeVisible();
  await page.mouse.up();
  // The end of the touch does not remove the selection and does not open the book.
  await page.waitForTimeout(100);
  await expect(page.getByText("已选 1 本")).toBeVisible();
  await card(page, "边城").click();
  await expect(page.getByText("已选 2 本")).toBeVisible();
  // Only the book actions are available during selection.
  const tabs = page.locator(".frame > nav");
  const actions = page.locator(".library-phone-actions");
  await expect(tabs).toBeHidden();
  await expect(actions).toBeVisible();
  await expect(actions).toBeInViewport({ ratio: 1 });
  // The back button of Android ends the selection.
  await page.evaluate(() => window.dispatchEvent(new Event("paige:back", { cancelable: true })));
  await expect(page.getByText("已选")).toHaveCount(0);
  await expect(actions).toBeHidden();
  await expect(tabs).toBeVisible();
  await expect(page.getByRole("button", { name: "设置" })).toBeVisible();
});

test("the user cannot pin more than five books at once", async ({ page, device }) => {
  const here = await device({ testLibrary: true });
  for (const title of ["1", "2", "3", "4", "5", "6"]) await add(here, `书${title}`);
  await page.goto(here.url);
  await page.getByRole("button", { name: "选择", exact: true }).click();
  await page.getByRole("button", { name: "全选" }).click();
  await page.getByRole("button", { name: "置顶", exact: true }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toHaveText("最多置顶 5 本书。请先取消一些书的置顶。");
  await page.getByRole("button", { name: "知道了" }).click();
  await expect(page.getByRole("img", { name: "已置顶" })).toHaveCount(0);
  await card(page, "书1").click();
  await page.getByRole("button", { name: "置顶", exact: true }).click();
  await expect(books(page)).toHaveText(["书6", "书5", "书4", "书3", "书2", "书1"]);
  await expect(page.getByRole("img", { name: "已置顶" })).toHaveCount(5);
});

test("deletes books only after a confirmation, and the records stay", async ({ page, device }) => {
  const phone = await device({ testLibrary: true });
  await add(phone, "呐喊");
  await add(phone, "边城");
  await page.goto(phone.url);
  await openDetails(page, "呐喊");
  await page.getByRole("dialog").getByRole("button", { name: "删除" }).click();
  const dialog = page.getByRole("dialog", { name: "删除《呐喊》？" });
  for (const part of ["你的其他设备也会删除", "会留下", "阅读进度", "划线、批注和书签", "问过的问题和答案"]) {
    await expect(dialog).toContainText(part);
  }
  await expect(dialog.getByRole("checkbox")).not.toBeChecked();
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(books(page)).toHaveCount(2);

  await page.getByRole("button", { name: "选择", exact: true }).click();
  await page.getByRole("button", { name: "全选" }).click();
  await page.getByRole("button", { name: "删除", exact: true }).click();
  const both = page.getByRole("dialog", { name: "删除 2 本书？" });
  await expect(both).toContainText("呐喊");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(books(page)).toHaveCount(2);
  await page.getByRole("button", { name: "删除", exact: true }).click();
  await both.getByRole("button", { name: "删除", exact: true }).click();
  await expect(page.getByRole("heading", { name: "从第一本书开始" })).toBeVisible();
  expect(await phone.call("library.list")).toEqual([]);
  expect(await phone.call("library.deleted")).toHaveLength(2);
});

test("the notes of a deleted book stay, and the same file brings the book back", async ({ page, device }) => {
  const phone = await device({ testLibrary: true });
  const { id } = await add(phone, "呐喊", "鲁迅");
  const place = { unit: "a.xhtml", start: 2, end: 9, quote: "从前有一只蜗牛" };
  await phone.call("notes.saveHighlight", { bookId: id, place, color: "green", note: "想到了自己" });
  await phone.call("ai.ask", { bookId: id, place, question: "蜗牛是谁？" });
  await phone.call("library.delete", { ids: [id] });
  await page.goto(phone.url);
  await page.getByRole("button", { name: "笔记", exact: true }).click();
  const notes = page.locator(".library-notes");
  await expect(notes).toContainText("呐喊");
  await expect(notes).toContainText("书已删除。重新导入同一个文件");
  await expect(notes).toContainText("想到了自己");
  await expect(page.locator("button.library-note")).toHaveCount(0);
  await page.getByRole("button", { name: "学习", exact: true }).click();
  const question = page.locator(".learn-question");
  await expect(question).toContainText("呐喊 · 已删除的书");
  await expect(question).toContainText("蜗牛是谁？");
  await expect(page.locator("button.learn-quote")).toHaveCount(0);
  await page.getByRole("button", { name: "书架", exact: true }).click();
  await page.getByRole("button", { name: "笔记", exact: true }).click();

  await add(phone, "呐喊", "鲁迅");
  await expect(page.locator("button.library-note")).toHaveCount(1);
  await expect(notes).not.toContainText("书已删除");
});

test("the notes page loads more notes near its end", async ({ page, device }) => {
  const phone = await device({ testLibrary: true });
  const { id } = await add(phone, "呐喊", "鲁迅");
  for (let start = 0; start < 205; start++) {
    const place = { unit: "a.xhtml", start, end: start + 1, quote: `句${start}` };
    await phone.call("notes.saveHighlight", { bookId: id, place, color: "green", note: "" });
  }
  await page.goto(phone.url);
  await page.getByRole("button", { name: "笔记", exact: true }).click();
  const notes = page.locator(".library-note");
  await expect(notes).toHaveCount(200);
  await notes.last().scrollIntoViewIfNeeded();
  await expect(notes).toHaveCount(205);
  await expect(page.getByRole("button", { name: "显示更多" })).toHaveCount(0);
});

test("the user can delete the records with the book, or later", async ({ page, device }) => {
  const phone = await device({ testLibrary: true });
  const place = { unit: "a.xhtml", start: 2, end: 9, quote: "从前有一只蜗牛" };
  const [first, second] = [await add(phone, "呐喊"), await add(phone, "边城")];
  for (const { id } of [first, second]) await phone.call("notes.saveBookmark", { bookId: id, place, title: "" });
  const bookmarks = async () => {
    const list = (await phone.call("notes.list", {})) as { bookmarks: { bookId: string }[] };
    return list.bookmarks.map(({ bookId }) => bookId);
  };
  await page.goto(phone.url);
  await openDetails(page, "呐喊");
  await page.getByRole("dialog").getByRole("button", { name: "删除" }).click();
  await page.getByRole("dialog").getByRole("checkbox", { name: "同时删除这些记录" }).check();
  await expect(page.getByRole("dialog")).not.toContainText("会留下");
  await expect(page.getByRole("dialog")).toContainText("你的所有设备都会删除这些记录");
  await page.getByRole("button", { name: "删除，不再恢复" }).click();
  await expect(books(page)).toHaveText(["边城"]);
  expect(await bookmarks()).toEqual([second.id]);
  expect(await phone.call("library.deleted")).toEqual([]);

  await phone.call("library.delete", { ids: [second.id] });
  await page.getByRole("button", { name: "笔记", exact: true }).click();
  await page.getByRole("button", { name: "删除记录" }).click();
  const dialog = page.getByRole("dialog", { name: "删除《边城》留下的记录？" });
  await dialog.getByRole("button", { name: "取消" }).click();
  expect(await bookmarks()).toEqual([second.id]);
  await page.getByRole("button", { name: "删除记录" }).click();
  await dialog.getByRole("button", { name: "删除，不再恢复" }).click();
  await expect(page.getByRole("heading", { name: "还没有笔记" })).toBeVisible();
  expect(await bookmarks()).toEqual([]);
});

test("changes the information of a book", async ({ page, device }) => {
  const phone = await device({ testLibrary: true });
  await add(phone, "a_scan_01");
  await page.goto(phone.url);
  await openDetails(page, "a_scan_01");
  await page.getByLabel("书名", { exact: true }).fill("朝花夕拾");
  await page.getByLabel("作者", { exact: true }).fill("鲁迅");
  await page.getByRole("button", { name: "保存" }).click();
  await expect(books(page)).toHaveText(["朝花夕拾"]);
  await openDetails(page, "朝花夕拾");
  await expect(page.getByLabel("作者", { exact: true })).toHaveValue("鲁迅");
});

test("pins at most five books to the front of the shelf", async ({ page, device }) => {
  // WebKit draws shadows without a GPU on the CI machine. Each of the many clicks then takes about one second.
  test.setTimeout(90_000);
  const phone = await device({ testLibrary: true });
  for (const title of ["1", "2", "3", "4", "5", "6"]) await add(phone, `书${title}`);
  await page.goto(phone.url);
  await expect(books(page)).toHaveText(["书6", "书5", "书4", "书3", "书2", "书1"]);
  const dialog = page.getByRole("dialog");
  const change = async (title: string, button: string) => {
    await openDetails(page, title);
    await dialog.getByLabel("置顶").click();
    await dialog.getByRole("button", { name: button }).click();
  };
  const marks = page.getByRole("img", { name: "已置顶" });

  await change("书6", "取消");
  await expect(dialog).toHaveCount(0);
  await expect(marks).toHaveCount(0);
  for (const [index, title] of ["书6", "书5", "书4", "书3", "书2"].entries()) {
    await change(title, "保存");
    await expect(dialog).toHaveCount(0);
    await expect(marks).toHaveCount(index + 1);
    // The newest pin is not first, because the other pinned books are more recent.
    await expect(books(page).first()).toHaveText("书6");
  }

  await change("书1", "保存");
  await expect(dialog.getByRole("alert")).toHaveText("已经置顶 5 本书。请先取消一本的置顶。");
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(books(page)).toHaveText(["书6", "书5", "书4", "书3", "书2", "书1"]);

  await change("书2", "保存");
  await expect(marks).toHaveCount(4);
  await expect(books(page)).toHaveText(["书6", "书5", "书4", "书3", "书2", "书1"]);
  await change("书1", "保存");
  await expect(books(page)).toHaveText(["书6", "书5", "书4", "书3", "书1", "书2"]);
  await expect(marks).toHaveCount(5);
});

test("the button for the details is on the first line of the title", async ({ page, device }, { project }) => {
  test.skip(project.name === "phone", "A phone has no such button.");
  const here = await device({ testLibrary: true });
  await add(here, "短", "鲁迅");
  await add(here, "城南旧事：一本关于童年的很长很长的回忆录，书名有很多行", "林海音");
  await page.goto(here.url);
  await expect(books(page)).toHaveCount(2);
  for (const width of [1280, 400]) {
    await page.setViewportSize({ width, height: 720 });
    for (const item of await page.locator(".library-book").all()) {
      const title = (await item.locator(".library-book-title").boundingBox())!;
      const line = await item.locator(".library-book-title").evaluate((text) => Number.parseFloat(getComputedStyle(text).lineHeight));
      const more = (await item.locator(".library-more").boundingBox())!;
      expect(Math.abs(more.y + more.height / 2 - (title.y + line / 2))).toBeLessThan(2);
      expect(more.x).toBeGreaterThanOrEqual(title.x + title.width - 1);
      expect(more.height).toBeGreaterThanOrEqual(width < 720 ? 44 : 28);
      expect(more.width).toBeGreaterThanOrEqual(width < 720 ? 44 : 28);
    }
  }
});

test("a phone shows at least three books in a row", async ({ page, device }) => {
  const phone = await device({ testLibrary: true });
  for (const title of ["呐喊", "边城", "The Adventures of Sherlock Holmes", "城南旧事：一本关于童年的很长的回忆录"]) {
    await add(phone, title, "Arthur Conan Doyle");
  }
  for (const [width, columns] of [
    [320, 3],
    [360, 3],
    [393, 3],
    [430, 3],
    [700, 5],
  ]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(phone.url);
    await expect(books(page)).toHaveCount(4);
    const grid = await page.locator(".library-grid").evaluate((list) => getComputedStyle(list).gridTemplateColumns.split(" ").length);
    expect(grid, `${width} px`).toBe(columns);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), `${width} px`).toBe(width);
  }
});

test("a phone marks the books that are on it, and a tap on another book gets it", async ({ page, device }, { project }) => {
  const phone = await device({ testLibrary: true });
  const book = await add(phone, "呐喊");
  await page.goto(phone.url);
  await expect(page.getByRole("img", { name: "已下载" })).toHaveCount(project.name === "phone" ? 1 : 0);

  const away = { ...book, ready: false, coming: false };
  await page.route("**/core/call/library.list", (route) => route.fulfill({ json: [away] }));
  let there = false;
  await page.route("**/core/call/book.open", (route) =>
    there ? route.continue() : route.fulfill({ status: 400, json: { code: "notReady", message: "" } }),
  );
  await page.reload();
  await expect(card(page, "呐喊")).toBeVisible();
  await expect(page.getByRole("img", { name: "已下载" })).toHaveCount(0);
  await expect(page.locator(".library-book-foot")).toHaveCount(0);
  await card(page, "呐喊").click();
  await expect(page.getByRole("status")).toContainText("书会自动下载并打开");
  there = true;
  // The same event comes with the file.
  await phone.call("library.update", { id: book.id, author: "鲁迅" });
  await expect(page.locator(".reader")).toBeVisible();
});

test("the notes of all books are in one place and open the book", async ({ page, device }) => {
  const phone = await device({ testLibrary: true });
  const [first, second] = [await add(phone, "呐喊"), await add(phone, "边城")];
  const place = { unit: "a.xhtml", start: 2, end: 9, quote: "从前有一只蜗牛" };
  const highlight = (bookId: string, note: string) =>
    phone.call("notes.saveHighlight", { bookId, place, color: "green", note });
  await highlight(first.id, "想到了自己");
  await highlight(second.id, "");
  await phone.call("notes.saveBookmark", { bookId: first.id, place, title: "第一章" });
  await page.goto(phone.url);
  await page.getByRole("button", { name: "笔记", exact: true }).click();
  const notes = page.locator(".library-note");
  await expect(notes).toHaveCount(3);
  await expect(notes.filter({ hasText: "书签 · 第一章" })).toHaveCount(1);
  await page.getByRole("searchbox").fill("想到");
  await expect(notes).toHaveCount(1);
  await page.getByRole("searchbox").fill("");
  await chooseIn(page, "按书筛选", "边城");
  await expect(notes).toHaveCount(1);
  // The back button of Android closes the menu and not the page.
  await page.getByRole("button", { name: "按书筛选 边城" }).click();
  await expect(page.getByRole("menu", { name: "按书筛选" })).toBeInViewport({ ratio: 1 });
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-notes-${test.info().project.name}.png` });
  await page.evaluate(() => window.dispatchEvent(new Event("paige:back", { cancelable: true })));
  await expect(page.getByRole("menu")).toHaveCount(0);
  await notes.click();
  await expect(page.locator(".frame")).toHaveCount(0);
});

test("a failed load offers another try", async ({ page, device }) => {
  const { url } = await device({ testLibrary: true });
  await page.route("**/core/call/library.list", (route) => route.fulfill({ status: 400, json: { code: "storage" } }));
  await page.goto(url);
  await expect(page.getByText("没有加载成功。")).toBeVisible();
  await page.unroute("**/core/call/library.list");
  await page.getByRole("button", { name: "重试" }).click();
  await expect(page.getByRole("heading", { name: "从第一本书开始" })).toBeVisible();
});

test("nothing is wider than a small phone", async ({ page, device }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const phone = await device({ testLibrary: true });
  await add(phone, "一个非常非常非常非常非常非常非常非常长的书名AndAVeryLongWordWithoutAnySpaceInTheMiddle", "作者");
  await add(phone, "呐喊");
  await page.goto(phone.url);
  await expect(books(page)).toHaveCount(2);
  const overflow = () =>
    page.evaluate(() => {
      const main = document.querySelector("main") as HTMLElement;
      const dialog = document.querySelector("dialog");
      return Math.max(main.scrollWidth - main.clientWidth, dialog ? dialog.scrollWidth - dialog.clientWidth : 0);
    });
  expect(await overflow()).toBe(0);
  await openDetails(page, "呐喊");
  await expect(page.getByRole("dialog")).toBeVisible();
  expect(await overflow()).toBe(0);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "选择", exact: true }).click();
  expect(await overflow()).toBe(0);
  await page.getByRole("button", { name: "取消" }).click();
  await page.getByRole("button", { name: "设置" }).click();
  expect(await overflow()).toBe(0);
});

test("the shelf has one font for Chinese and English", async ({ page, device }, { project }) => {
  const one = await device({ testLibrary: true, phone: project.name === "phone" });
  await add(one, "枕草子 The Pillow Book", "清少纳言");
  await page.goto(one.url);
  await expect(books(page)).toHaveCount(1);
  // The first font has only the dot "·".
  const fonts = await page.locator(".library-views button, .library-book-title, .library-cover-title, .library-cover-author, nav button").evaluateAll(
    (items) => [...new Set(items.map((item) => getComputedStyle(item).fontFamily.split(",")[1].replaceAll('"', "").trim()))],
  );
  expect(fonts).toEqual(["Noto Sans SC Variable"]);
  const bold = await page.locator(".frame *").evaluateAll((items) => items.filter((item) => Number(getComputedStyle(item).fontWeight) > 400).length);
  expect(bold).toBe(0);
  // The files of the font are in the app and load.
  await expect
    .poll(() => page.evaluate(() => [...document.fonts].filter(({ family, status }) => family.includes("Noto Sans SC") && status === "loaded").length))
    .toBeGreaterThan(1);
  if (project.name === "phone") return;
  // The dots stay inside their button.
  const more = page.locator(".library-more");
  const [button, dots] = [await more.boundingBox(), await more.locator("span").boundingBox()];
  expect(dots?.width).toBeLessThanOrEqual(button?.width ?? 0);
});

test("the shelf shows a small cover, and the information shows the full one", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  const chapters = { "text/one.xhtml": { title: "一", body: '<p>正文</p><img src="../images/cover.png"/>' } };
  await importBook(one, epub({ title: "大封面", chapters, cover: "images/cover.png", files: { "images/cover.png": png(1000, 1500) } }));
  await page.goto(one.url);
  await expect(page.locator(".library-book img.library-cover")).toHaveJSProperty("naturalWidth", 400);
  await openDetails(page, "大封面");
  await expect(page.locator("dialog img.library-cover")).toHaveJSProperty("naturalWidth", 1000);
});
