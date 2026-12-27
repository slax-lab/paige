import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { expect, test } from "./device";
import { epub, importBook } from "./epub";

const dialog = (page: Page) => page.getByRole("dialog", { name: "日志" });
const lines = (page: Page) => dialog(page).getByRole("list", { name: "日志内容" });

async function openLog(page: Page) {
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("button", { name: "查看日志" }).click();
  await expect(lines(page)).toBeVisible();
}

test("the user reads the log and shares the same text, without user content", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await importBook(one, epub({ title: "私人书名", chapters: { "a.xhtml": { title: "一", body: "<p>私人正文。</p>" } } }));
  await page.goto(one.url);
  await page.getByText("私人书名").first().click();
  await expect(page.locator(".reader-foot")).toContainText("%");
  await page.reload();
  await openLog(page);
  await expect(lines(page)).toContainText("book.open ok");
  await expect(lines(page)).toContainText("ui page reader");
  await expect(lines(page).getByRole("listitem").first()).toContainText(/ok|page settings/);

  const saving = page.waitForEvent("download");
  await dialog(page).getByRole("button", { name: "分享日志" }).click();
  const file = await saving;
  expect(file.suggestedFilename()).toMatch(/^\d{8}-\d{6}-paige-log\.txt$/);
  await expect(dialog(page).getByRole("status")).toContainText("下载");
  const text = await readFile(await file.path(), "utf8");
  expect(text).toMatch(/^Paige \d+\.\d+\.\d+ /);
  expect(text).toMatch(/Z INFO import \d+ bytes\n/);
  expect(text).not.toMatch(/私人|test@example\.com|a\.xhtml/);

  await dialog(page).getByRole("button", { name: "关闭" }).click();
  await expect(dialog(page)).toHaveCount(0);
});

test("a user who cannot connect a device finds the cause in the log", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await expect(one.call("devices.join", { code: "0420" })).rejects.toThrow("wrongCode");
  await page.goto(one.url);
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("button", { name: "查看日志" }).click();
  await dialog(page).getByLabel("只看错误").check();
  await expect(lines(page).getByRole("listitem")).toHaveCount(1);
  await expect(lines(page)).toContainText(/devices\.join \d+ ms failed wrongCode/);
  await expect(lines(page)).not.toContainText("0420");
});

test("a page that breaks shows a way back and the log", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await page.goto(one.url);
  await page.route("**/core/call/library.list", (route) => route.fulfill({ json: [null] }));
  await page.reload();
  await expect(page.getByRole("heading", { name: "这个页面出错了" })).toBeVisible();
  await page.getByRole("button", { name: "查看日志" }).click();
  await dialog(page).getByLabel("只看错误").check();
  await expect(lines(page)).toContainText(/ui TypeError: .*\.js:\d+:\d+/);
  await dialog(page).getByRole("button", { name: "关闭" }).click();
  await page.unroute("**/core/call/library.list");
  await page.getByRole("button", { name: "重新打开" }).click();
  await expect(page.getByRole("button", { name: "书架" })).toBeVisible();
});

test("an error outside of a page also enters the log, and a restart keeps it", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await page.goto(one.url);
  await page.evaluate(() => {
    setTimeout(() => {
      throw new RangeError('wrong value "私人文字 secret"');
    });
    void Promise.reject(new SyntaxError("late"));
  });
  const read = async () => (await one.call<{ lines: string }>("log.read", { agent: "" })).lines;
  await expect.poll(read).toContain("ERROR ui RangeError: wrong value …");
  await expect.poll(read).toContain("ERROR ui SyntaxError: late");
  expect(await read()).not.toContain("secret");
  await one.restart();
  expect(await read()).toContain("ERROR ui RangeError");
});

test("the dialog tells the user when the log does not load", async ({ page, device }) => {
  const one = await device({ testLibrary: true });
  await page.goto(one.url);
  await page.route("**/core/call/log.read", (route) => route.fulfill({ status: 400, json: { code: "storage", message: "" } }));
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("button", { name: "查看日志" }).click();
  await expect(dialog(page).getByRole("alert")).toBeVisible();
  await page.unroute("**/core/call/log.read");
  await dialog(page).getByRole("button", { name: "重试" }).click();
  await expect(lines(page)).toBeVisible();
});
