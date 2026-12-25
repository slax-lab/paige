import { randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { Book, Bookmark, Question } from "../src/commands";
import { eventually, expect, pair, test } from "./accounts";
import type { Device } from "./device";
import { epub, importBook } from "./epub";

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

test("a large book continues after the computer stopped", async ({ device, server }) => {
  test.setTimeout(60_000);
  const { computer, phone } = await pair(device, server);
  const { id } = await addBook(computer, "很大的书", randomBytes(30 * 1024 * 1024));
  const { accountId } = await phone.call<{ accountId: string }>("account.state");
  const parts = () => {
    try {
      const files = readdirSync(path.join(phone.data, "accounts", accountId, "books"));
      return files.filter((name) => name.endsWith(".download")).length;
    } catch {
      return 0;
    }
  };
  await expect.poll(parts, { intervals: [2], timeout: 15_000 }).toBe(1);
  await computer.quit();
  expect((await list(phone)).map(({ ready }) => ready)).toEqual([false]);
  await computer.restart();
  // The phone first notices that the old connection is dead. This takes 10 seconds.
  await expect.poll(async () => (await list(phone))[0].ready, { timeout: 25_000 }).toBe(true);
  expect((await phone.call<{ book: Book }>("book.open", { id })).book.title).toBe("很大的书");
  expect(parts()).toBe(0);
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
