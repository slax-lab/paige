import type { Page } from "@playwright/test";
import type { Book } from "../src/commands";
import type { Device } from "./device";
import { connect, eventually, expect, pair, test } from "./devices";
import { makeEpub } from "./library-epub";
import { openSettings } from "./settings";

async function addBook(device: Device, title: string): Promise<Book> {
  const response = await fetch(`${device.url}/core/import/book.epub`, {
    method: "POST",
    body: new Uint8Array(makeEpub({ title })),
  });
  expect(response.ok).toBe(true);
  return response.json();
}

const books = (page: Page) => page.locator(".library-book-title");
const openDevices = (page: Page) => openSettings(page, "设备与同步");
const openConnect = (page: Page) => page.getByRole("button", { name: "连接设备" }).click();
const row = (page: Page, name: string) => page.locator(".devices-list li", { hasText: name });
const ownCode = (page: Page) => page.locator(".devices-own-code output");
const otherCode = (page: Page) => page.getByLabel("输入另一台设备的配对码");

test("a code connects two devices, and both pages show it", async ({ page, context, device }) => {
  const computer = await device();
  await addBook(computer, "同步来的书");
  await page.goto(computer.url);
  // Nobody has to sign in.
  await expect(books(page)).toHaveText(["同步来的书"]);
  await openDevices(page);
  await expect(page.getByText("不用注册")).toBeVisible();
  await expect(page.getByRole("button", { name: "现在同步" })).toHaveCount(0);
  await openConnect(page);
  await expect(ownCode(page)).toHaveText(/^\d{4} \d{4}$/);

  const phone = await device({ phone: true });
  const phonePage = await context.newPage();
  await phonePage.goto(phone.url);
  await openDevices(phonePage);
  await openConnect(phonePage);
  await expect(ownCode(phonePage)).toHaveText(/^\d{4} \d{4}$/);
  // The last digit is enough. The user does not need a button.
  await otherCode(phonePage).pressSequentially((await ownCode(page).innerText()).replace(" ", ""));
  await expect(phonePage.getByRole("dialog")).toContainText("已和“Test computer”连接");
  await expect(page.getByRole("dialog")).toContainText("已和“Test phone”连接");
  for (const view of [page, phonePage]) await view.getByRole("button", { name: "完成" }).click();
  await expect(row(page, "Test phone")).toContainText("手机或平板 · 在线");
  await expect(row(phonePage, "Test computer")).toContainText("电脑 · 在线");
  await expect(phonePage.getByRole("status")).toHaveText("已同步");
  await phonePage.getByRole("button", { name: "书架" }).click();
  await expect(books(phonePage)).toHaveText(["同步来的书"]);
});

test("a wrong code says what to do, and a pasted text works", async ({ page, device }) => {
  const [computer, phone] = [await device(), await device({ phone: true })];
  await page.goto(phone.url);
  await openDevices(page);
  await openConnect(page);
  await expect(ownCode(page)).toHaveText(/\d/);
  const dialog = page.getByRole("dialog");
  await otherCode(page).fill(await ownCode(page).innerText());
  await expect(dialog.getByRole("alert")).toContainText("这是这台设备自己的配对码");
  const { code } = await computer.call<{ code: string }>("devices.showCode");
  await otherCode(page).fill(code === "00000000" ? "11111111" : "00000000");
  await expect(dialog.getByText("正在连接…")).toBeVisible();
  await expect(dialog.getByRole("alert")).toContainText("没有找到显示这个配对码的设备", { timeout: 25_000 });
  await otherCode(page).fill(`配对码是 ${code.slice(0, 4)} ${code.slice(4)}。`);
  await expect(dialog).toContainText("已和“Test computer”连接");
});

test("a code ends when the user closes the dialog", async ({ page, device }) => {
  const [computer, phone] = [await device(), await device({ phone: true })];
  await page.goto(computer.url);
  await openDevices(page);
  await openConnect(page);
  await expect(ownCode(page)).toHaveText(/\d/);
  const code = await ownCode(page).innerText();
  await page.getByRole("dialog").getByRole("button", { name: "取消" }).click();
  await expect(phone.call("devices.join", { code })).rejects.toThrow("noDevice");
});

test("an ended code offers a new one", async ({ page, device }) => {
  const computer = await device();
  await page.goto(computer.url);
  await openDevices(page);
  await openConnect(page);
  await expect(ownCode(page)).toHaveText(/\d/);
  // This is also what the page gets after 5 minutes.
  await computer.call("devices.hideCode");
  await expect(page.getByRole("alert")).toHaveText("这个配对码已经失效。");
  await page.getByRole("button", { name: "换一个配对码" }).click();
  await expect(ownCode(page)).toHaveText(/^\d{4} \d{4}$/);
});

test("a removed device keeps its books and stops the sync", async ({ page, context, device }) => {
  const { computer, phone } = await pair(device);
  await addBook(computer, "以前的书");
  const titles = async () => (await phone.call<Book[]>("library.list")).map(({ title }) => title);
  await eventually(titles).toEqual(["以前的书"]);
  await page.goto(computer.url);
  await openDevices(page);
  const phonePage = await context.newPage();
  await phonePage.goto(phone.url);
  await openDevices(phonePage);
  await row(page, "Test phone").getByRole("button").click();
  await page.getByRole("dialog", { name: "Test phone", exact: true }).getByRole("button", { name: "移除" }).click();
  await expect(page.getByRole("dialog")).toContainText("移除“Test phone”？");
  await page.getByRole("dialog").getByRole("button", { name: "移除" }).click();
  await expect(phonePage.getByText("这台设备已被你的另一台设备移除。")).toBeVisible();
  await expect(page.locator(".devices-list")).toHaveCount(0);
  await expect(page.getByText("这台设备已被你的另一台设备移除。")).toHaveCount(0);
  await addBook(computer, "移除以后的书");
  await phone.call("sync.now");
  expect(await titles()).toEqual(["以前的书"]);

  await connect(phone, computer);
  await eventually(async () => (await titles()).sort()).toEqual(["以前的书", "移除以后的书"].sort());
  await expect(phonePage.getByText("这台设备已被你的另一台设备移除。")).toHaveCount(0);
});

test("the user disconnects this device", async ({ page, device }) => {
  const { computer, phone } = await pair(device);
  await addBook(computer, "留下的书");
  await eventually(async () => (await phone.call<Book[]>("library.list")).length).toBe(1);
  await page.goto(phone.url);
  await openDevices(page);
  await page.getByRole("button", { name: "断开这台设备" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "断开", exact: true }).click();
  await expect(page.getByText("不用注册")).toBeVisible();
  // The user asked for this, so there is no explanation.
  await expect(page.getByText("这台设备已被你的另一台设备移除。")).toHaveCount(0);
  await eventually(async () => (await computer.call<unknown[]>("devices.list")).length).toBe(1);
  expect(await phone.call<Book[]>("library.list")).toHaveLength(1);
});

test("a computer takes a backup relay, and a phone does not show the setting", async ({ page, context, device }) => {
  const { computer, phone } = await pair(device);
  await page.goto(computer.url);
  await openDevices(page);
  const setting = page.getByRole("button", { name: /^备用中转/ });
  await expect(setting).toContainText("关闭");
  await setting.click();
  const dialog = page.getByRole("dialog");
  const address = page.getByLabel("中转地址");
  await address.fill("https://relay.example");
  await dialog.getByRole("button", { name: "保存" }).click();
  await expect(dialog.getByRole("alert")).toContainText("以 relay:// 开头");
  // Nothing listens at this port.
  const relay = "relay://127.0.0.1:1/?id=JX2PRJM-RT4BORE-4AC7WH7-RLS7EGA-PEBLCYB-OKX465T-DJYBMZL-XRNLKQ6";
  await address.fill(relay);
  await dialog.getByRole("button", { name: "保存" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(setting).toContainText("连接不上");
  // The usual connection still works.
  await expect(row(page, "Test phone")).toContainText("在线");

  const phonePage = await context.newPage();
  await phonePage.goto(phone.url);
  await openDevices(phonePage);
  await expect(row(phonePage, "Test computer")).toBeVisible();
  await expect(phonePage.getByRole("button", { name: "备用中转" })).toHaveCount(0);

  await setting.click();
  await expect(address).toHaveValue(relay);
  await dialog.getByRole("button", { name: "关闭备用中转" }).click();
  await expect(setting).toContainText("关闭");
});
