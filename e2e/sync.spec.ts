import { randomBytes } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Book, BookDetail, Bookmark, Highlight, Question } from "../src/commands";
import { deviceId, eventually, expect, pair, signIn, test } from "./accounts";
import type { Device } from "./device";
import { epub, importBook, sampleBook } from "./epub";
import { select } from "./select";

// Two devices do the work here. The engine of the browser makes no difference, except in the first test.

async function addBook(device: Device, title: string, file?: Buffer): Promise<{ id: string }> {
  const body = `<h1>${title}</h1><p>${"从前有一只蜗牛，它走得很慢。".repeat(20)}</p>`;
  const files = file && { "extra.bin": file };
  return { id: await importBook(device, epub({ title, chapters: { "a.xhtml": { title: "一", body } }, files })) };
}

const list = (device: Device) => device.call<Book[]>("library.list");
const marks = async (device: Device, bookId: string) => {
  const { bookmarks } = await device.call<{ bookmarks: Bookmark[] }>("notes.list", { bookId });
  return bookmarks.map(({ title }) => title).sort();
};
const place = { unit: "a.xhtml", start: 0, end: 4, quote: "从前有一" };
const mark = (device: Device, bookId: string, title: string, start: number) =>
  device.call("notes.saveBookmark", { bookId, title, place: { ...place, start, end: start + 4 } });

test("books and notes go in both directions", async ({ page, device, server }) => {
  const { computer, phone } = await pair(device, server);
  await page.goto(phone.url);
  const { id } = await addBook(computer, "两台设备的书");
  // Nobody touches the phone. The book opens there.
  const card = page.locator(".library-book-open", { hasText: "两台设备的书" });
  await expect(card).toBeVisible();
  await eventually(async () => (await list(phone))[0].ready).toBe(true);
  await card.click();
  await expect(page.locator(".frame")).toHaveCount(0);

  await mark(phone, id, "手机上的书签", 0);
  await eventually(() => marks(computer, id)).toEqual(["手机上的书签"]);
  await mark(computer, id, "电脑上的书签", 8);
  await eventually(() => marks(phone, id)).toEqual(["手机上的书签", "电脑上的书签"].sort());

  await computer.call("library.delete", { ids: [id] });
  await eventually(() => list(phone)).toEqual([]);
});

test("three devices share highlights, notes and the reading place", async ({ page, context, device, server }) => {
  const { computer, phone } = await pair(device, server);
  const tablet = await device({ phone: true });
  await signIn(tablet, server);
  await computer.call("account.approve", { deviceId: await deviceId(tablet) });
  const id = await importBook(computer, sampleBook());
  for (const other of [phone, tablet]) await eventually(async () => (await list(other)).map(({ ready }) => ready)).toEqual([true]);

  // The computer and the phone show the same book.
  const phonePage = await context.newPage();
  for (const [view, { url }] of [[page, computer], [phonePage, phone]] as const) {
    await view.goto(url);
    await view.locator(".library-book-open").click();
    await expect(view.locator(".reader-foot")).toContainText("%");
    await view.keyboard.press("ArrowRight");
    await expect(view.locator(".reader-head")).toHaveText("狂人日记");
  }
  await select(phonePage, "很好的月光");
  await phonePage.getByRole("button", { name: "划线", exact: true }).click();
  await expect(page.locator('.reader-mark[data-style="line"]')).toHaveCount(1);
  await select(page, "精神分外爽快");
  await page.getByRole("button", { name: "写批注" }).click();
  await page.getByPlaceholder("写下你的想法").fill("为什么爽快？");
  await page.getByRole("button", { name: "保存" }).click();
  await expect(phonePage.locator('.reader-mark[data-sign="note"]')).toHaveCount(1);

  // The third device has both, and its change and its removal reach the others.
  const notes = async (device: Device) => {
    const { highlights } = await device.call<{ highlights: Highlight[] }>("notes.list", { bookId: id });
    return highlights.map(({ place, note }) => [place.quote, note]);
  };
  const both = [
    ["很好的月光", ""],
    ["精神分外爽快", "为什么爽快？"],
  ];
  await eventually(() => notes(tablet)).toEqual(both);
  const { highlights } = await tablet.call<{ highlights: Highlight[] }>("notes.list", { bookId: id });
  const [moon, mood] = highlights;
  await tablet.call("notes.saveHighlight", { id: mood.id, bookId: id, place: mood.place, color: mood.color, note: "因为月光。" });
  await tablet.call("notes.delete", { kind: "highlight", id: moon.id });
  for (const other of [computer, phone]) await eventually(() => notes(other)).toEqual([["精神分外爽快", "因为月光。"]]);
  await expect(page.locator('.reader-mark[data-style="line"]')).toHaveCount(1);

  // The place that the user reached on the tablet opens on the phone.
  await tablet.call("book.savePlace", { id, place: { unit: "text/two.xhtml", start: 0, end: 1, quote: "" }, progress: 0.5, seconds: 60 });
  await phonePage.goto(phone.url);
  await eventually(async () => (await list(phone))[0].progress).toBe(0.5);
  await phonePage.locator(".library-book-open").click();
  await expect(phonePage.locator(".reader-foot")).toContainText("%");
  const { unit } = (await phone.call<BookDetail>("book.open", { id })).place ?? { unit: "" };
  expect(unit).toBe("text/two.xhtml");

  // The phone leaves. The other two continue without it.
  await computer.call("account.removeDevice", { deviceId: await deviceId(phone) });
  await expect(phonePage.getByText("这台设备已退出登录。")).toBeVisible();
  await mark(tablet, id, "没有手机的书签", 0);
  await eventually(() => marks(computer, id)).toEqual(["没有手机的书签"]);
  await expect(phone.call("notes.list", {})).rejects.toThrow("signedOut");
});

test("edits without a connection meet later", async ({ device, server }) => {
  const { computer, phone } = await pair(device, server);
  const { id } = await addBook(computer, "旧书名");
  await eventually(async () => (await list(phone)).map(({ ready }) => ready)).toEqual([true]);

  // The account server is not necessary for the sync of known devices.
  await server.stop();
  await computer.quit();
  await mark(phone, id, "在飞机上", 0);
  await phone.call("library.update", { id, title: "手机的书名" });
  await phone.quit();
  await computer.restart();
  await mark(computer, id, "在家里", 8);
  await computer.call("library.update", { id, title: "电脑的书名" });
  await phone.restart();

  const both = ["在飞机上", "在家里"].sort();
  for (const device of [computer, phone]) {
    // The first command starts the work of the app.
    await eventually(() => marks(device, id)).toEqual(both);
    // The last change wins on both devices.
    await eventually(async () => (await list(device))[0].title).toBe("电脑的书名");
  }
});

test("a large book continues after the computer stopped", async ({ page, device, server }) => {
  test.setTimeout(100_000);
  const { computer, phone } = await pair(device, server);
  const { id } = await addBook(computer, "很大的书", randomBytes(30 * 1024 * 1024));
  const { accountId } = await phone.call<{ accountId: string }>("account.state");
  // The file exists before the first byte arrives, and without a byte there is nothing to pause.
  const parts = () => {
    try {
      const books = path.join(phone.data, "accounts", accountId, "books");
      const files = readdirSync(books).filter((name) => name.endsWith(".download"));
      return files.filter((name) => statSync(path.join(books, name)).size > 0).length;
    } catch {
      return 0;
    }
  };
  await expect.poll(parts, { intervals: [2], timeout: 15_000 }).toBe(1);
  await computer.quit();
  expect((await list(phone)).map(({ ready }) => ready)).toEqual([false]);
  await page.goto(phone.url);
  // The phone notices the end of the computer after 10 seconds of silence.
  await expect(page.locator(".library-book-foot")).toContainText(/暂停在 \d+%/, { timeout: 15_000 });
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await expect(page.locator(".account-books")).toContainText("还有 1 本书要下载");
  await expect(page.locator(".account-books")).toContainText("连接恢复后会自动继续");
  await page.getByRole("button", { name: "添加设备与换机" }).click();
  const guide = page.getByRole("region", { name: "添加设备与换机" });
  await expect(guide).toContainText("本机已有 0 / 1 本书的文件");
  await computer.restart();
  // This is slow on a busy computer.
  await expect.poll(async () => (await list(phone))[0].ready, { timeout: 60_000 }).toBe(true);
  await expect(guide).toContainText("本机已有 1 / 1 本书的文件");
  await expect(page.locator(".account-books")).toHaveCount(0);
  expect((await phone.call<{ book: Book }>("book.open", { id })).book.title).toBe("很大的书");
  expect(parts()).toBe(0);
});

test("a phone gets the newest books, and an older one when the user opens it", async ({ page, device, server }) => {
  const computer = await device();
  await signIn(computer, server);
  for (let number = 1; number <= 12; number++) await addBook(computer, `第${number}本`);
  const phone = await device({ phone: true });
  await signIn(phone, server);
  await computer.call("account.approve", { deviceId: await deviceId(phone) });
  const here = async () => (await list(phone)).filter(({ ready }) => ready).length;
  await expect.poll(here, { timeout: 20_000 }).toBe(10);
  await page.goto(phone.url);
  await expect(page.locator(".library-book")).toHaveCount(12);
  await page.locator(".library-book-open", { hasText: "第1本" }).last().click();
  await expect(page.locator(".reader")).toBeVisible({ timeout: 15_000 });
  await page.goto(phone.url);
  await expect(page.locator(".library-book-title").first()).toHaveText("第1本");
  expect(await here()).toBe(11);
});

test("the computer answers a question from the phone", async ({ device, server }) => {
  const model = createServer((request, response) => {
    request.resume().on("end", () => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "因为它" } }] })}\n\n`);
      response.end(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "很小心。" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      );
    });
  });
  await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
  try {
    const { computer, phone } = await pair(device, server);
    const { id } = await addBook(computer, "蜗牛");
    const baseUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}`;
    await computer.call("ai.select", { source: { type: "openai", baseUrl, model: "m" } });
    await eventually(async () => (await list(phone)).map(({ ready }) => ready)).toEqual([true]);
    await eventually(() => phone.call("ai.route")).toEqual({ via: "computer", name: "Test computer" });
    await phone.call("ai.ask", { bookId: id, question: "它为什么走得慢？" });
    const questions = (device: Device) => device.call<Question[]>("ai.questions", { bookId: id });
    await eventually(async () => (await questions(phone))[0].status).toBe("done");
    const [answer] = await questions(phone);
    expect(answer.answer).toBe("因为它很小心。");
    expect(answer.answeredBy).toBe("Test computer · 127.0.0.1");
    // The question is in the notes of the computer too.
    await eventually(async () => (await questions(computer))[0]?.answer).toBe("因为它很小心。");
  } finally {
    model.close();
  }
});

// This check uses the public servers of iroh, so only a person starts it. It sends test data only:
// PAIGE_PUBLIC_NETWORK=1 npx playwright test e2e/sync.spec.ts -g "public network" --project desktop
test("two devices meet over the public network", async ({ device, server }) => {
  test.skip(process.env.PAIGE_PUBLIC_NETWORK !== "1", "uses the public network");
  test.setTimeout(90_000);
  const { computer, phone } = await pair(device, server, { publicNetwork: true });
  const { id } = await addBook(computer, "公共网络上的测试书");
  await expect.poll(async () => (await list(phone)).map(({ ready }) => ready), { timeout: 60_000 }).toEqual([true]);
  await mark(phone, id, "手机上的书签", 0);
  await expect.poll(() => marks(computer, id), { timeout: 20_000 }).toEqual(["手机上的书签"]);
});

/** Writes all records again with a clock that is one hour ahead, as a computer with a wrong clock does. */
function moveClocks(device: Device) {
  const [account = ""] = readdirSync(path.join(device.data, "accounts"));
  const db = new DatabaseSync(path.join(device.data, "accounts", account, "paige.db"));
  const rows = db.prepare("SELECT kind, id, clock FROM records").all() as { kind: string; id: string; clock: string }[];
  for (const { kind, id, clock } of rows) {
    const ahead = String(Number(clock.slice(0, 13)) + 3_600_000).padStart(13, "0") + clock.slice(13);
    db.prepare("UPDATE records SET clock = ?, seq = seq + 1000 WHERE kind = ? AND id = ?").run(ahead, kind, id);
  }
  db.close();
}

test("the panel for questions does not ask without end when the clock of the computer is wrong", async ({ page, device, server }) => {
  const { computer, phone } = await pair(device, server);
  await addBook(phone, "蜗牛");
  await addBook(computer, "别的书");
  moveClocks(computer);
  await phone.call("sync.now");
  await eventually(async () => (await phone.call<{ errorCode?: string }>("sync.state")).errorCode).toBe("clockAhead");
  await page.goto(phone.url);
  await page.locator(".library-book-open", { hasText: "蜗牛" }).click();
  await expect(page.locator(".reader-foot")).toContainText("%");
  let count = 0;
  page.on("request", (request) => request.url().endsWith("/ai.route") && count++);
  await page.locator(".reader-stage").click();
  await page.getByRole("button", { name: "提问", exact: true }).click();
  // A loop makes hundreds of requests in this time.
  await page.waitForTimeout(3000);
  expect(count).toBeGreaterThan(0);
  expect(count).toBeLessThan(6);

  await page.goto(phone.url);
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await expect(page.getByText("有一台设备的时间不对。请在系统设置里打开自动设置时间。")).toBeVisible();
});
