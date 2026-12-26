import { existsSync } from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import type { Book } from "../src/commands";
import { EMAIL, deviceId, eventually, expect, pair, signIn, test } from "./accounts";
import type { Device } from "./device";
import { makeEpub } from "./library-epub";

async function addBook(device: Device, title: string): Promise<Book> {
  const response = await fetch(`${device.url}/core/import/book.epub`, {
    method: "POST",
    body: new Uint8Array(makeEpub({ title })),
  });
  expect(response.ok).toBe(true);
  return response.json();
}

const books = (page: Page) => page.locator(".library-book-title");
const openSettings = (page: Page) => page.getByRole("button", { name: "设置", exact: true }).click();
const prompt = (page: Page) => page.getByRole("alert", { name: "“Test phone”想加入你的账号" });
const row = (page: Page, name: string) => page.locator(".account-devices li", { hasText: name });

async function enterEmail(page: Page, email = EMAIL) {
  await page.getByLabel("邮箱").fill(email);
  await page.getByRole("button", { name: "发送验证码" }).click();
}

test("a new user signs in with a code from the mail", async ({ page, device, server }) => {
  const { url } = await device();
  await page.goto(url);
  await expect(page.getByRole("heading", { name: "用邮箱登录" })).toBeVisible();
  await enterEmail(page, "not an address");
  await expect(page.getByRole("alert")).toHaveText("邮箱地址不对，请检查。");

  // Enter sends the form too.
  await page.getByLabel("邮箱").fill(` ${EMAIL.toUpperCase()} `);
  await page.getByLabel("邮箱").press("Enter");
  await expect(page.getByLabel("6 位验证码")).toBeFocused();
  const code = await server.code(EMAIL);
  const wrong = code === "000000" ? "111111" : "000000";
  await page.getByLabel("6 位验证码").fill(wrong);
  await expect(page.getByRole("alert")).toHaveText("验证码不对，请检查后再输入。");

  // The user copies the whole line of the mail.
  await page.getByLabel("6 位验证码").fill(`你的验证码是 ${code}，10 分钟内有效。`);
  await expect(page.locator("nav")).toBeVisible();
  await page.reload();
  await openSettings(page);
  await expect(page.locator(".account-email")).toHaveText(EMAIL);
  await expect(page.getByText("现在只有这一台设备。")).toBeVisible();
  await expect(row(page, "Test computer")).toContainText("这台设备");
});

test("the user waits before the next code and can change the address", async ({ page, device, server }) => {
  const { url } = await device();
  await page.clock.install();
  await page.goto(url);
  await enterEmail(page);
  await expect(page.getByText(`验证码已发到 ${EMAIL}`)).toBeVisible();
  const first = await server.code(EMAIL);
  await expect(page.getByRole("button", { name: /秒后可以重新发送/ })).toBeDisabled();
  await page.clock.fastForward(61_000);
  await page.getByRole("button", { name: "重新发送" }).click();
  const second = await server.code(EMAIL);
  await expect(page.getByRole("button", { name: /秒后可以重新发送/ })).toBeDisabled();
  if (first !== second) {
    await page.getByLabel("6 位验证码").fill(first);
    await expect(page.getByRole("alert")).toBeVisible();
  }

  await page.getByRole("button", { name: "换一个邮箱" }).click();
  // The last code is used, and the pause is not over. The user must not look for it in the mail.
  await page.route("**/account.requestCode", (route) => route.fulfill({ status: 400, json: { code: "notYet", message: "" } }), { times: 1 });
  await enterEmail(page, "other@example.com");
  await expect(page.getByRole("alert")).toHaveText("现在还不能发送新的验证码。请等一分钟再试。");
  await enterEmail(page, "other@example.com");
  await page.getByLabel("6 位验证码").fill(await server.code("other@example.com"));
  await expect(page.locator("nav")).toBeVisible();
});

test("only a safe address can be a test server", async ({ page, device, server }) => {
  const { url } = await device({ server: "http://127.0.0.1:9" });
  await page.goto(url);
  await enterEmail(page);
  await expect(page.getByRole("alert")).toHaveText("连不上账号服务。请检查网络后再试。");
  await page.getByText("测试服务器地址").click();
  const address = page.getByLabel("地址", { exact: true });
  await expect(address).toHaveValue("http://127.0.0.1:9");
  await address.fill("http://example.com");
  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.locator(".account-server").getByRole("alert")).toContainText("地址不对。");
  await address.fill(server.url);
  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.getByRole("status")).toHaveText("已保存");
  await enterEmail(page);
  await expect(page.getByLabel("6 位验证码")).toBeVisible();
});

test("a computer approves a new device without the settings", async ({ page, context, device, server }) => {
  const computer = await device();
  await signIn(computer, server);
  await addBook(computer, "同步来的书");
  await page.goto(computer.url);
  await expect(books(page)).toHaveText(["同步来的书"]);

  const phone = await device({ phone: true });
  const phonePage = await context.newPage();
  await phonePage.goto(phone.url);
  await enterEmail(phonePage);
  await phonePage.getByLabel("6 位验证码").fill(await server.code(EMAIL));
  await expect(phonePage.getByRole("heading", { name: "等待批准" })).toBeVisible();
  await expect(books(phonePage)).toHaveCount(0);

  await expect(prompt(page)).toContainText("只批准你自己的设备。");
  await prompt(page).getByRole("button", { name: "批准" }).click();
  await expect(prompt(page)).toHaveCount(0);
  await expect(phonePage.getByRole("heading", { name: "等待批准" })).toHaveCount(0);
  await expect(books(phonePage)).toHaveText(["同步来的书"]);
  await openSettings(phonePage);
  await expect(phonePage.getByText("已同步。")).toBeVisible();
  await expect(row(phonePage, "Test computer")).toContainText("电脑 · 在线");
});

test("a rejected device signs out and gets nothing", async ({ page, context, device, server }) => {
  const computer = await device();
  await signIn(computer, server);
  await addBook(computer, "不给别人的书");
  await page.goto(computer.url);
  const phone = await device({ phone: true });
  await signIn(phone, server);
  const phonePage = await context.newPage();
  await phonePage.goto(phone.url);
  await expect(phonePage.getByRole("heading", { name: "等待批准" })).toBeVisible();

  // The user can decide later in the settings.
  await prompt(page).getByRole("button", { name: "以后再说" }).click();
  await expect(prompt(page)).toHaveCount(0);
  await openSettings(page);
  await expect(row(page, "Test phone")).toContainText("等待批准");
  await page.getByRole("button", { name: "移除“Test phone”" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "拒绝" }).click();
  await expect(row(page, "Test phone")).toHaveCount(0);
  await expect(phonePage.getByText("这台设备已退出登录。")).toBeVisible();
  await expect(phone.call("library.list")).rejects.toThrow("signedOut");
});

test("a waiting device learns that no computer can approve it", async ({ page, device, server }) => {
  const computer = await device();
  await signIn(computer, server);
  const next = await device();
  await signIn(next, server);
  await page.goto(next.url);
  const notice = page.getByRole("complementary", { name: "等待批准" });
  await expect(notice).toContainText("在一台已经登录的电脑上打开小舒");
  await computer.call("account.signOut");
  await expect(notice).toContainText("账号里已经没有能批准它的电脑。");
  // It does not get in by itself.
  expect(await next.call("account.state")).toMatchObject({ approved: false });

  await openSettings(page);
  await page.getByRole("button", { name: "退出登录" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "退出登录" }).click();
  await enterEmail(page);
  await page.getByLabel("6 位验证码").fill(await server.code(EMAIL));
  await expect(page.locator("nav")).toBeVisible();
  await expect(notice).toHaveCount(0);
  expect(await next.call("account.state")).toMatchObject({ approved: true });
});

test("a removed device signs out and cannot sync again", async ({ page, context, device, server }) => {
  const { computer, phone } = await pair(device, server);
  await page.goto(computer.url);
  await openSettings(page);
  const phonePage = await context.newPage();
  await phonePage.goto(phone.url);
  await page.getByRole("button", { name: "移除“Test phone”" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "移除" }).click();
  await expect(phonePage.getByText("这台设备已退出登录。")).toBeVisible();
  await expect(row(page, "Test phone")).toHaveCount(0);
  await expect(page.getByText("现在只有这一台设备。")).toBeVisible();
  await addBook(computer, "移除以后的书");
  await expect(phone.call("library.list")).rejects.toThrow("signedOut");
});

test("another account does not see the books, and they are there after the next sign-in", async ({ page, device, server }) => {
  const here = await device();
  await signIn(here, server);
  await addBook(here, "我的书");
  await page.goto(here.url);
  await expect(books(page)).toHaveText(["我的书"]);
  await openSettings(page);
  await page.getByRole("button", { name: "退出登录" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "退出登录" }).click();
  await expect(page.getByRole("heading", { name: "用邮箱登录" })).toBeVisible();
  // The user asked for the sign-out, so there is no explanation.
  await expect(page.getByText("这台设备已退出登录。")).toHaveCount(0);

  await signIn(here, server, "other@example.com");
  await expect(page.getByRole("heading", { name: "从第一本书开始" })).toBeVisible();
  await addBook(here, "别人的书");
  await expect(books(page)).toHaveText(["别人的书"]);
  await here.call("account.signOut");
  await signIn(here, server);
  await expect(books(page)).toHaveText(["我的书"]);
});

test("two accounts on one device do not mix", async ({ device, server }) => {
  const { computer, phone } = await pair(device, server);
  const titles = async (device: Device) => (await device.call<Book[]>("library.list")).map(({ title }) => title);
  const shared = await addBook(computer, "我的书");
  const place = { unit: "a.xhtml", start: 0, end: 1, quote: "一" };
  await computer.call("notes.saveHighlight", { bookId: shared.id, place, color: "yellow", note: "我的批注" });
  await eventually(async () => (await phone.call<{ highlights: unknown[] }>("notes.list", {})).highlights.length).toBe(1);

  await phone.call("account.signOut");
  await signIn(phone, server, "other@example.com");
  await computer.call("notes.saveBookmark", { bookId: shared.id, place, title: "我的书签" });
  expect(await titles(phone)).toEqual([]);
  expect(await phone.call("notes.list", {})).toEqual({ highlights: [], bookmarks: [] });
  await addBook(phone, "别人的书");
  // The sync of the other account has no device to talk to.
  await phone.call("sync.now");
  expect(await titles(phone)).toEqual(["别人的书"]);

  await phone.call("account.signOut");
  await signIn(phone, server);
  await computer.call("account.approve", { deviceId: await deviceId(phone) });
  await eventually(async () => (await phone.call<{ bookmarks: unknown[] }>("notes.list", {})).bookmarks.length).toBe(1);
  expect(await titles(phone)).toEqual(["我的书"]);
  await computer.call("sync.now");
  expect(await titles(computer)).toEqual(["我的书"]);
});

test("a deleted account leaves nothing on this device", async ({ page, context, device, server }) => {
  const { computer, phone } = await pair(device, server);
  await addBook(computer, "最后一本书");
  const { accountId } = await computer.call<{ accountId: string }>("account.state");
  const directory = path.join(computer.data, "accounts", accountId);
  expect(existsSync(directory)).toBe(true);
  const phonePage = await context.newPage();
  await phonePage.goto(phone.url);
  await page.goto(computer.url);
  await openSettings(page);
  await page.getByRole("button", { name: "注销账号" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("注销后不能恢复。");
  await dialog.getByRole("button", { name: "发送验证码" }).click();
  const code = await server.code(EMAIL);
  const confirm = dialog.getByRole("button", { name: "永久注销" });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel("6 位验证码").fill(code === "000000" ? "111111" : "000000");
  await confirm.click();
  await expect(dialog.getByRole("alert")).toHaveText("验证码不对，请检查后再输入。");
  await dialog.getByLabel("6 位验证码").fill(code);
  await confirm.click();
  await expect(page.getByRole("heading", { name: "用邮箱登录" })).toBeVisible();
  await expect.poll(() => existsSync(directory)).toBe(false);
  await expect(phonePage.getByText("这台设备已退出登录。")).toBeVisible();

  // The same address makes a new, empty account.
  await signIn(computer, server);
  expect(await computer.call("library.list")).toEqual([]);
  const next = await computer.call<{ accountId: string }>("account.state");
  expect(next.accountId).not.toBe(accountId);
});

test.describe("with the real time between two codes", () => {
  test.use({ codePause: "60000" });

  test("the dialog for the deletion says when the server sends no mail", async ({ page, device, server }) => {
    const here = await device();
    await signIn(here, server);
    await page.goto(here.url);
    await openSettings(page);
    await page.getByRole("button", { name: "注销账号" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "发送验证码" }).click();
    // The only code was for the sign-in, so there is nothing to enter.
    await expect(dialog.getByRole("alert")).toHaveText("现在还不能发送新的验证码。请等一分钟再试。");
    await expect(dialog.getByLabel("6 位验证码")).toHaveCount(0);
    await expect(dialog).not.toContainText("验证码已发到");
  });

  test("the dialog for the deletion points to the mail that still works", async ({ page, device, server }) => {
    const here = await device();
    await signIn(here, server);
    // The server keeps codes only in memory. After a restart, it can send the next one immediately.
    await server.stop();
    await server.start();
    await page.goto(here.url);
    await openSettings(page);
    const open = page.getByRole("button", { name: "注销账号" });
    await open.click();
    const dialog = page.getByRole("dialog");
    const send = dialog.getByRole("button", { name: "发送验证码" });
    await send.click();
    await expect(dialog).toContainText(`验证码已发到 ${EMAIL}`);
    const code = await server.code(EMAIL);
    // The user closes the dialog and starts again.
    await dialog.getByRole("button", { name: "取消" }).click();
    await open.click();
    await send.click();
    await expect(dialog).toContainText(`刚才已经给 ${EMAIL} 发过验证码。请使用那一封邮件里的 6 位数字。`);
    await expect(dialog).not.toContainText("验证码已发到");
    await dialog.getByLabel("6 位验证码").fill(code);
    await dialog.getByRole("button", { name: "永久注销" }).click();
    await expect(page.getByRole("heading", { name: "用邮箱登录" })).toBeVisible();
  });
});

test("the app opens without the account server", async ({ page, device, server }) => {
  const here = await device();
  await signIn(here, server);
  await addBook(here, "离线也能读");
  await server.stop();
  await here.restart();
  await page.goto(here.url);
  await expect(books(page)).toHaveText(["离线也能读"]);
  await openSettings(page);
  await expect(page.getByText("现在连不上账号服务。")).toBeVisible();
  await expect(row(page, "Test computer")).toContainText("这台设备");
  await server.start();
  await page.getByRole("button", { name: "书架" }).click();
  await here.call("sync.now");
  await openSettings(page);
  await expect(page.getByText("现在连不上账号服务。")).toHaveCount(0);
  expect(await deviceId(here)).toBeTruthy();
  await eventually(async () => (await here.call<{ offline: boolean }>("account.state")).offline).toBe(false);
});

test("the transfer guide uses the current account and counts local files", async ({ page, device, server }) => {
  const phone = await device({ phone: true });
  await signIn(phone, server);
  await page.goto(phone.url);
  await openSettings(page);
  const toggle = page.getByRole("button", { name: "添加设备与换机" });
  const guide = page.getByRole("region", { name: "添加设备与换机" });
  await toggle.click();
  await expect(guide).toContainText(EMAIL);
  await expect(guide).toContainText("无需批准");
  await expect(guide).toContainText("本机书架暂无书");
  await toggle.click();
  await expect(guide).toHaveCount(0);
  await expect(page.locator(".account-devices li")).toHaveCount(1);

  await page.route("**/library.list", (route) => route.fulfill({ status: 400, json: { code: "storage" } }), { times: 1 });
  await toggle.click();
  await expect(guide.getByRole("alert")).toBeVisible();
  await guide.getByRole("button", { name: "重试" }).click();
  await expect(guide).toContainText("本机书架暂无书");
  const other = await device({ phone: true });
  await signIn(other, server);
  await addBook(other, "新设备上的书");
  await expect(guide).toContainText("本机已有 1 / 1 本书的文件", { timeout: 15_000 });
  await expect(row(page, "Test phone")).toHaveCount(2);
});

test("the comparison code identifies the correct phone when names are the same", async ({ page, context, device, server }) => {
  const computer = await device();
  await signIn(computer, server);
  await page.goto(computer.url);
  await openSettings(page);
  await page.getByRole("button", { name: "添加设备与换机" }).click();
  await expect(page.getByRole("region", { name: "添加设备与换机" })).toContainText("Test computer");
  const first = await device({ phone: true });
  await signIn(first, server);
  await prompt(page).getByRole("button", { name: "以后再说" }).click();
  const second = await device({ phone: true });
  await signIn(second, server);
  const phonePage = await context.newPage();
  await phonePage.goto(second.url);
  const waiting = phonePage.getByRole("complementary", { name: "等待批准" });
  await expect(waiting).toContainText("Test computer");
  const code = await waiting.locator("code").innerText();
  expect(code).toMatch(/^[A-F0-9]{4} [A-F0-9]{4}$/);
  await expect(prompt(page).locator("code")).toHaveText(code);
  await prompt(page).getByRole("button", { name: "以后再说" }).click();
  await waiting.getByRole("button", { name: "知道了" }).click();
  await openSettings(phonePage);
  await expect(row(phonePage, "Test phone")).toContainText(code);
  await expect(phonePage.getByRole("button", { name: "添加设备与换机" })).toHaveCount(0);
  const phones = row(page, "Test phone");
  await expect(phones).toHaveCount(2);
  const target = phones.filter({ hasText: code });
  const approve = target.getByRole("button", { name: /批准/ });
  await expect(approve).toHaveAccessibleDescription(new RegExp(code));
  await page.route("**/account.approve", (route) => route.fulfill({ status: 400, json: { code: "network" } }), { times: 1 });
  await approve.click();
  await expect(page.getByRole("alert")).toContainText("连不上账号服务");
  await approve.click();
  await expect(phonePage.getByRole("button", { name: "添加设备与换机" })).toBeVisible();
  await expect(target).toHaveCount(0);
  expect(await first.call("account.state")).toMatchObject({ approved: false });
  expect(await second.call("account.state")).toMatchObject({ approved: true });
});

test("a held approval key cannot approve the next device", async ({ page, device, server }) => {
  const computer = await device();
  await signIn(computer, server);
  const first = await device({ phone: true });
  const second = await device({ phone: true });
  await signIn(first, server);
  await page.goto(computer.url);
  const code = prompt(page).locator("code");
  const firstCode = await code.innerText();
  await signIn(second, server);
  const approve = prompt(page).getByRole("button", { name: "批准" });
  await approve.focus();
  await page.keyboard.down("Space");
  await first.call("account.signOut");
  await expect(code).not.toHaveText(firstCode);
  await expect(approve).toBeVisible();
  await page.keyboard.up("Space");
  await expect(approve).not.toBeFocused();
  await expect(prompt(page)).toBeVisible();
  expect(await second.call("account.state")).toMatchObject({ approved: false });
  await approve.click();
  await expect(prompt(page)).toHaveCount(0);
});

for (const action of ["the prompt", "settings", "a retry"]) {
  test(`a second click cannot approve another phone in ${action}`, async ({ page, device, server }) => {
    const settings = action !== "the prompt";
    const retry = action === "a retry";
    const computer = await device();
    await signIn(computer, server);
    const first = await device({ phone: true });
    const second = await device({ phone: true });
    await signIn(first, server);
    await signIn(second, server);
    if (retry || test.info().project.name === "phone") await page.setViewportSize({ width: 320, height: 640 });
    if (retry) await page.addInitScript(() => localStorage.setItem("language", "en"));
    await page.goto(computer.url);
    if (settings) {
      const later = page.getByRole("alert").getByRole("button", { name: retry ? "Not now" : "以后再说" });
      await later.click();
      await later.click();
      await page.getByRole("button", { name: retry ? "Settings" : "设置", exact: true }).click();
    }
    const target = settings ? row(page, "Test phone") : prompt(page);
    const approve = target.getByRole("button", { name: /批准|Approve/ }).first();
    if (retry) {
      await page.route("**/account.approve", (route) => route.fulfill({ status: 400, json: { code: "network" } }), { times: 1 });
      await approve.click();
      await expect(page.getByRole("alert")).toContainText("network");
    }
    await approve.scrollIntoViewIfNeeded();
    const box = (await approve.boundingBox())!;
    const click = () => page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    const firstCode = await target.locator("code").first().innerText();
    const requests: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/account.approve")) requests.push(request.postDataJSON().deviceId);
    });
    await click();
    await eventually(async () => (await first.call<{ approved: boolean }>("account.state")).approved).toBe(true);
    await expect(page.getByText(firstCode, { exact: true })).toHaveCount(0);
    await click();
    expect(requests).toEqual([await deviceId(first)]);
    expect(await second.call("account.state")).toMatchObject({ approved: false });
    if (!settings) await page.getByRole("button", { name: "查看下一个请求" }).click();
    await approve.click();
    await eventually(async () => (await second.call<{ approved: boolean }>("account.state")).approved).toBe(true);
  });
}
