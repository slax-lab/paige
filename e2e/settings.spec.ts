import { connect, expect, test } from "./devices";
import { chooseIn } from "./select";
import { openSettings, settingsRow } from "./settings";

const pages = ["设备与同步", "AI", "语音识别", "书库", "插件", "外观与语言", "关于"];

test("a narrow window shows the list or one page, and the focus follows", async ({ page, device }) => {
  const { url } = await device({ phone: true });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(url);
  const tab = page.getByRole("navigation").getByRole("button", { name: "设置" });
  await tab.click();
  await expect(page.locator(".settings-menu .row .row-text")).toHaveText(pages);
  await expect(page.locator(".settings-page")).toHaveCount(0);
  const main = page.locator("main");
  const fits = () => main.evaluate((el) => [el.scrollWidth <= el.clientWidth, el.scrollHeight <= el.clientHeight]);
  expect(await fits()).toEqual([true, true]);
  for (const name of pages) {
    await settingsRow(page, name).click();
    await expect(page.getByRole("heading", { level: 1, name, exact: true })).toBeFocused();
    await expect(page.locator(".settings-menu")).toHaveCount(0);
    expect((await fits())[0]).toBe(true);
    await page.getByRole("button", { name: "返回", exact: true }).click();
    await expect(settingsRow(page, name)).toBeFocused();
  }
  await settingsRow(page, "关于").click();
  await tab.click();
  await expect(page.locator(".settings-page")).toHaveCount(0);
  await expect(settingsRow(page, "关于")).toBeVisible();
});

test("a wide window shows the list beside the page", async ({ page, device }) => {
  const { url } = await device();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(url);
  await page.getByRole("navigation").getByRole("button", { name: "设置" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("设备与同步");
  await expect(page.getByRole("button", { name: "返回", exact: true })).toHaveCount(0);
  for (const name of pages) {
    await settingsRow(page, name).click();
    await expect(settingsRow(page, name)).toHaveAttribute("aria-current", "true");
    await expect(page.locator(".settings-menu [aria-current]")).toHaveCount(1);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(name);
  }
  // The open page stays when the window gets narrow.
  await page.setViewportSize({ width: 800, height: 800 });
  await expect(page.locator(".settings-menu")).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("关于");
});

test("the list says the current state", async ({ page, device }) => {
  const computer = await device();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(computer.url);
  await openSettings(page, "外观与语言");
  await expect(settingsRow(page, "设备与同步")).toContainText("没有连接");
  await expect(settingsRow(page, "AI")).toContainText("没有选择");
  await expect(settingsRow(page, "书库")).toContainText("无");
  // The translation and the plugin of the app.
  await expect(settingsRow(page, "插件")).toContainText("2 个");
  await page.getByRole("radio", { name: "深色" }).click();
  await expect(settingsRow(page, "外观与语言")).toContainText("深色");
  await computer.call("ai.select", { source: { type: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "m" }, key: "k" });
  await expect(settingsRow(page, "AI")).toContainText("127.0.0.1");
  await computer.call("sources.save", { name: "家里的书", url: "http://127.0.0.1:9/opds" });
  await expect(settingsRow(page, "书库")).toContainText("1 个");

  const phone = await device({ phone: true });
  await connect(phone, computer);
  await expect(settingsRow(page, "设备与同步")).toContainText("已同步", { timeout: 15_000 });
  await page.goto(phone.url);
  await openSettings(page, "AI");
  await expect(page.locator(".settings-page").getByText("Test computer")).toBeVisible();
});

test("a service that the user saves on a computer is ready on the phone", async ({ page, device }) => {
  const computer = await device({ testLibrary: true });
  const phone = await device({ testLibrary: true, phone: true });
  await connect(phone, computer);
  await page.goto(phone.url);
  await openSettings(page, "AI");
  const source = { type: "openai", baseUrl: "https://api.deepseek.com", model: "deepseek-flash" };
  await computer.call("ai.select", { source, key: "shared-key", share: true });
  const keys = page.getByRole("list", { name: "已保存的密钥" }).getByRole("listitem");
  await expect(keys).toHaveText([/api\.deepseek\.com/], { timeout: 15_000 });
  // The phone lists the service, but does not use it before the user saves it here.
  await expect(page.getByRole("button", { name: /^2\. API 密钥.*没有选择/ })).toBeVisible();
  expect((await phone.call<{ selected?: unknown }>("ai.sources")).selected).toBeUndefined();
  await page.getByRole("button", { name: /^2\. API 密钥/ }).click();
  await chooseIn(page, "服务商", "DeepSeek");
  await expect(page.getByLabel("模型", { exact: true })).toHaveValue("deepseek-flash");
  await expect(page.getByPlaceholder("已保存。要更换时再填写。")).toBeVisible();
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByText("已保存。", { exact: true })).toBeVisible();
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-shared-${test.info().project.name}.png`, fullPage: true });
});

test("the default page and its dialog stay when the window gets narrow", async ({ page, device }) => {
  const { url } = await device();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(url);
  await page.getByRole("navigation").getByRole("button", { name: "设置" }).click();
  await page.getByRole("button", { name: "连接设备" }).click();
  const code = page.locator(".devices-own-code output");
  await expect(code).toHaveText(/\d/);
  const before = await code.innerText();
  await page.setViewportSize({ width: 500, height: 800 });
  await expect(page.locator(".settings-menu")).toHaveCount(0);
  await expect(code).toHaveText(before);
});

test("the way back keeps the focus on a row that depends on the computer", async ({ page, device }) => {
  const { url } = await device();
  await page.setViewportSize({ width: 500, height: 800 });
  await page.route("**/shell.state", async (route) => {
    await new Promise((done) => setTimeout(done, 200));
    await route.fulfill({ json: { canKeepRunning: true, keepRunning: true, startAtLogin: false } });
  });
  await page.goto(url);
  await openSettings(page, "后台运行");
  await expect(page.getByRole("checkbox", { name: "关闭窗口后继续运行" })).toBeChecked();
  await page.getByRole("button", { name: "返回", exact: true }).click();
  await expect(settingsRow(page, "后台运行")).toBeFocused();
});

test("another page starts at its top, and the version is there", async ({ page, device }) => {
  const { url } = await device();
  await page.setViewportSize({ width: 1280, height: 400 });
  await page.goto(url);
  await openSettings(page, "关于");
  await expect(settingsRow(page, "关于")).toContainText(/\d+\.\d+\.\d+/);
  await expect(page.locator(".settings-page").getByText(/版本 \d+\.\d+\.\d+/)).toBeVisible();
  await page.getByText("使用的开源软件").click();
  await expect(page.locator(".settings-licences > li").first()).toBeAttached();
  const main = page.locator("main");
  await main.evaluate((el) => el.scrollTo(0, 2000));
  await settingsRow(page, "外观与语言").click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("外观与语言");
  await expect.poll(() => main.evaluate((el) => el.scrollTop)).toBe(0);
});

test("the settings say that the computer has no AI and that the devices did not load", async ({ page, device }) => {
  const { url } = await device({ phone: true });
  await page.route("**/ai.route", (route) => route.fulfill({ json: { via: "none", name: "书房电脑" } }));
  await page.route("**/devices.list", (route) => route.fulfill({ status: 400, json: { code: "storage", message: "" } }));
  await page.goto(url);
  await openSettings(page, "AI");
  const content = page.locator(".settings-page");
  await expect(content).toContainText("你的电脑“书房电脑”在线，但还没有选择 AI");
  await page.getByRole("navigation").getByRole("button", { name: "设置" }).click();
  await expect(settingsRow(page, "设备与同步")).toContainText("没有读取成功");
});
