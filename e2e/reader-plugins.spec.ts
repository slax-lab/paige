/** Plugins in single books. A stand-in for `claude` finds each word such as `Name1`. */
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import type { BookPlugins, PluginItem, TranslationState } from "../src/commands";
import { type Device, expect, test } from "./device";
import { epub, importBook } from "./epub";
import { clickTool, onePage } from "./select";
import { openSettings } from "./settings";

async function finder() {
  const directory = await mkdtemp(path.join(tmpdir(), "paige-programs-"));
  const program = `#!${process.execPath}
const fs = require("node:fs");
const [directory, input] = [${JSON.stringify(directory)}, fs.readFileSync(0, "utf8")];
fs.writeFileSync(directory + "/prompt-" + Date.now(), process.argv.slice(2).join(" ") + "\\n" + input);
const read = (name) => { try { return fs.readFileSync(directory + "/" + name, "utf8"); } catch { return undefined; } };
const answer = () => {
  const held = read("hold");
  if (held !== undefined && input.includes(held)) return setTimeout(answer, 20);
  if (read("fail") !== undefined) process.exit(1);
  const items = input.split(/\\n(?=\\[\\d+\\]\\n)/).slice(1).flatMap((part, index) =>
    (part.match(/Name\\d+/g) ?? []).map((name) => ({ p: index + 1, quote: name, title: name, text: "About " + name + " <b>now</b>." })));
  console.log(JSON.stringify({ type: "result", is_error: false, result: JSON.stringify(items) }));
};
answer();
`;
  await writeFile(path.join(directory, "claude"), program);
  await chmod(path.join(directory, "claude"), 0o755);
  return {
    /** Only the requests with this text wait. */
    hold: (text = "") => writeFile(path.join(directory, "hold"), text),
    fail: () => writeFile(path.join(directory, "fail"), ""),
    work: () => rm(path.join(directory, "fail")),
    release: () => rm(path.join(directory, "hold")),
    prompts: async () => {
      const names = (await readdir(directory)).filter((name) => name.startsWith("prompt-")).sort();
      return Promise.all(names.map((name) => readFile(path.join(directory, name), "utf8")));
    },
    directory,
  };
}

/** Each chapter has its own person in the first paragraph, and more than one page. */
const story = (title: string) => {
  const text = "The river was quiet and the boat went slowly under the old trees. ".repeat(6);
  const body = (name: string) => `<h1>The day of ${name}</h1><p>Then ${name} came. ${text}</p>${`<p>${text}</p>`.repeat(8)}`;
  return epub({
    title,
    language: "en",
    chapters: {
      "a.xhtml": { title: "One", body: body("Name1") },
      "b.xhtml": { title: "Two", body: body("Name2") },
    },
  });
};

const words = (change: object = {}) =>
  Buffer.from(
    JSON.stringify({
      paigePlugin: 1,
      id: "me.words",
      version: 1,
      name: { zh: "生词", en: "Words" },
      author: "Ann",
      show: ["below"],
      prompt: "Explain the hard words.",
      ...change,
    }),
  );

async function start(device: (options: object) => Promise<Device>) {
  const claude = await finder();
  const here = await device({ testLibrary: true, programs: claude.directory, queueWait: 100 });
  await here.call("ai.select", { source: { type: "claude" } });
  return { claude, here };
}

async function open(page: Page, device: Device, title: string) {
  await onePage(page);
  await page.goto(device.url);
  await page.getByText(title).first().click();
  await expect(page.locator(".reader-foot")).toContainText("%");
}

async function showBars(page: Page) {
  await expect(async () => {
    if (!(await page.locator(".reader-bottom").isVisible())) await page.keyboard.press("Escape");
    await expect(page.locator(".reader-bottom")).toBeVisible({ timeout: 300 });
  }).toPass();
}

const tool = (page: Page, name: string) => page.locator(".reader-tools").getByRole("button", { name, exact: true });

async function choose(page: Page, buffer: Buffer) {
  await page.locator('input[type="file"][accept*="json"]').setInputFiles({ name: "words.json", mimeType: "application/json", buffer });
}

async function openPlugins(page: Page, device: Device) {
  await page.goto(device.url);
  await openSettings(page, "插件");
  await expect(page.getByRole("heading", { name: "插件" })).toBeVisible();
}

test("a plugin belongs to one book, starts with its switch and does not tell what comes later", async ({ page, device }, info) => {
  const { claude, here } = await start(device);
  const bookId = await importBook(here, story("River Book"));
  await importBook(here, story("Other Book"));
  await open(page, here, "River Book");
  await showBars(page);
  await expect(tool(page, "人物")).toHaveCount(0);
  await clickTool(page, "插件");
  const panel = page.locator(".reader-panel");
  // The panel says what the switch sends, and to whom, before the user turns it on.
  await expect(panel).toContainText("正文会分段发给 AI，会用掉较多额度。笔记和问答不会发送。由 Claude 处理。");
  await page.screenshot({ path: info.outputPath("before.png") });
  expect(await claude.prompts()).toHaveLength(0);
  await page.getByRole("switch", { name: "人物" }).click();
  await expect(panel).toContainText("全书已经处理完。");
  // Only this plugin works. The translation stays off.
  await expect(page.getByRole("switch", { name: "翻译" })).not.toBeChecked();
  expect((await here.call<TranslationState>("translation.state", { bookId })).status).toBe("off");
  await panel.getByRole("button", { name: "关闭" }).click();
  await showBars(page);
  await tool(page, "人物").click();
  expect((await here.call<PluginItem[]>("plugins.items", { bookId })).length).toBe(4);
  // The second chapter is ready, but the user did not read it.
  await expect(panel).toContainText("About Name1 <b>now</b>.");
  await expect(panel).not.toContainText("Name2");
  await page.screenshot({ path: info.outputPath("list.png") });
  await panel.getByRole("button", { name: "关闭" }).click();
  await page.keyboard.press("Escape");

  const mark = page.locator('.reader-mark[data-style="plugin"]:visible').last();
  // The page paints its marks again after the panel closed.
  const clickMark = async () => {
    const box = await mark.boundingBox({ timeout: 1000 });
    if (!box) throw new Error("no mark");
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(page.getByRole("dialog", { name: "人物" })).toBeVisible({ timeout: 500 });
  };
  await expect(clickMark).toPass();
  await expect(page.getByRole("dialog", { name: "人物" })).toContainText("About Name1");
  await page.screenshot({ path: info.outputPath("mark.png") });
  await page.keyboard.press("Escape");

  // The book is ready. Off and on again: nothing goes to the model.
  const asked = (await claude.prompts()).length;
  await showBars(page);
  await clickTool(page, "插件");
  const toggle = page.getByRole("switch", { name: "人物" });
  await toggle.click();
  await expect(page.locator('.reader-mark[data-style="plugin"]')).toHaveCount(0);
  await toggle.click();
  await expect(page.locator('.reader-mark[data-style="plugin"]').first()).toBeAttached();
  await page.locator(".reader-panel").getByRole("button", { name: "关闭" }).click();
  await showBars(page);
  await expect(tool(page, "人物")).toBeVisible();
  expect(await claude.prompts()).toHaveLength(asked);

  await open(page, here, "Other Book");
  await showBars(page);
  await expect(page.locator(".reader-tools").getByRole("button")).toHaveCount(4);
  // Without plugins, the buttons share the whole row.
  const [row, last] = await Promise.all([page.locator(".reader-tools").boundingBox(), tool(page, "提问").boundingBox()]);
  expect(Math.abs((row?.x ?? 0) + (row?.width ?? 0) - (last?.x ?? 0) - (last?.width ?? 0))).toBeLessThan(2);
  await expect(tool(page, "人物")).toHaveCount(0);
  await expect(page.locator('.reader-mark[data-style="plugin"]')).toHaveCount(0);
});

test("the user stops, starts again and turns a plugin off, all in the list of plugins", async ({ page, device }, info) => {
  const { claude, here } = await start(device);
  await importBook(here, story("River Book"));
  await claude.hold();
  await open(page, here, "River Book");
  await showBars(page);
  await clickTool(page, "插件");
  const panel = page.locator(".reader-panel");
  const button = (name: string) => panel.getByRole("button", { name, exact: true });
  const toggle = page.getByRole("switch", { name: "人物" });
  await toggle.click();
  await expect(panel).toContainText("正在处理");
  // The switch moves for a short time.
  await page.waitForTimeout(400);
  await page.screenshot({ path: info.outputPath("working.png") });
  await button("停止").click();
  await expect(button("开始")).toBeVisible();
  await button("开始").click();
  await expect(button("停止")).toBeVisible();

  // After a stop, the panel of the plugin also says what a start sends.
  await button("停止").click();
  await button("关闭").click();
  await showBars(page);
  await tool(page, "人物").click();
  await expect(panel).toContainText("由 Claude 处理。开始后，书的正文会分段发给你选的 AI。");
  await expect(panel).toContainText("一本书会用掉较多额度。");
  await button("关闭").click();
  await showBars(page);
  await clickTool(page, "插件");

  // The switch stops the work, and turning it on again starts it.
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(button("停止")).toHaveCount(0);
  await expect(button("开始")).toHaveCount(0);
  await toggle.click();
  await expect(button("停止")).toBeVisible();
  await claude.release();
  await expect(panel).toContainText("全书已经处理完。");
  await expect(button("开始")).toHaveCount(0);
  await expect(button("停止")).toHaveCount(0);
});

test("a switch that cannot start stays off and says why", async ({ page, device }) => {
  const { claude, here } = await start(device);
  const bookId = await importBook(here, story("River Book"));
  await open(page, here, "River Book");
  await showBars(page);
  await clickTool(page, "插件");
  const alert = page.locator(".reader-panel").getByRole("alert");
  const people = page.getByRole("switch", { name: "人物" });
  await page.route("**/core/call/plugins.start", (route) => route.fulfill({ status: 500, json: { code: "noText", message: "" } }));
  await people.click();
  await expect(alert).toContainText("这本书没有可以处理的文字。");
  await expect(people).not.toBeChecked();
  expect(await claude.prompts()).toHaveLength(0);
  await page.unroute("**/core/call/plugins.start");

  // The translation starts before its switch is on. When the switch fails, the work stops again.
  await claude.hold();
  await page.route("**/core/call/plugins.turn", (route) => route.fulfill({ status: 500, json: { code: "unknown", message: "" } }));
  const stopped = page.waitForResponse("**/core/call/translation.stop");
  await here.call("plugins.turn", { bookId, pluginId: "paige.translation", on: false });
  await page.getByRole("switch", { name: "翻译" }).click();
  await stopped;
  await expect(page.getByRole("switch", { name: "翻译" })).not.toBeChecked();
  expect((await here.call<TranslationState>("translation.state", { bookId })).status).toBe("off");
});

test("the list of plugins shows what stopped, failed or changed, with the button that goes on", async ({ page, device }, info) => {
  const { claude, here } = await start(device);
  const bookId = await importBook(here, story("River Book"));
  await here.call("plugins.install", { text: words().toString() });
  await claude.hold("Name2");
  await open(page, here, "River Book");
  await showBars(page);
  await clickTool(page, "插件");
  const panel = page.locator(".reader-panel");
  const button = (name: string) => panel.getByRole("button", { name, exact: true });
  const done = async () =>
    (await here.call<BookPlugins>("plugins.book", { bookId })).plugins.find(({ id }) => id === "me.words")?.done ?? 0;
  const toggle = page.getByRole("switch", { name: "生词" });
  await toggle.click();
  await expect.poll(done).toBeGreaterThan(0);
  await button("停止").click();
  await expect(button("继续")).toBeVisible();
  await expect(panel).not.toContainText("全书已处理 0%");
  await page.screenshot({ path: info.outputPath("stopped.png") });

  await claude.fail();
  await claude.release();
  await button("继续").click();
  await expect(button("再试一次")).toBeVisible();
  await expect(panel).toContainText("处理停下了");
  await expect(button("停止")).toBeVisible();
  await page.screenshot({ path: info.outputPath("failed.png") });
  await claude.work();
  await button("再试一次").click();
  await expect(panel).toContainText("全书已经处理完。");

  // Another task sends nothing before the user starts it.
  const asked = (await claude.prompts()).length;
  await here.call("plugins.install", { text: words({ version: 2, prompt: "Explain the easy words." }).toString() });
  await expect(button("重新开始")).toBeVisible();
  await expect(panel).toContainText("这个插件的任务改变了。");
  // The switch does not start it, because a start deletes the old results.
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(button("重新开始")).toBeVisible();
  expect((await here.call<PluginItem[]>("plugins.items", { bookId })).length).toBeGreaterThan(0);
  expect(await claude.prompts()).toHaveLength(asked);
  await button("重新开始").click();
  await expect(panel).toContainText("全书已经处理完。");
  expect((await claude.prompts()).length).toBeGreaterThan(asked);
});

test("the user installs a file, reads its text below a paragraph and removes it", async ({ page, device }, info) => {
  test.skip(info.project.name === "phone", "a phone cannot install a plugin");
  const { here } = await start(device);
  const bookId = await importBook(here, story("River Book"));
  await openPlugins(page, here);
  await choose(page, words({ show: ["window"] }));
  await expect(page.getByRole("alert")).toContainText("“show”有错误");
  await choose(page, Buffer.from("hello"));
  await expect(page.getByRole("alert")).toContainText("不是插件");

  const dialog = page.getByRole("dialog");
  await choose(page, words());
  await expect(dialog).toContainText("安装“生词”？");
  await expect(dialog).toContainText("Explain the hard words.");
  await expect(dialog).toContainText("你在一本书里打开它后，这本书的正文和下面的任务会发给你选的 AI。");
  await page.screenshot({ path: info.outputPath("install.png") });
  await dialog.getByRole("button", { name: "取消" }).click();
  expect(await here.call<unknown[]>("plugins.list")).toHaveLength(1);
  await choose(page, words());
  await dialog.getByRole("button", { name: "安装", exact: true }).click();
  await expect(page.getByRole("button", { name: "删除“生词”" })).toBeVisible();
  await page.screenshot({ path: info.outputPath("settings.png"), fullPage: true });

  await here.call("plugins.start", { bookId, pluginId: "me.words" });
  await open(page, here, "River Book");
  const below = page.locator("p x-plugin", { hasText: "About Name1" });
  await expect(below).toBeVisible();
  // The text of the model is never HTML, and the places of the book do not change.
  await expect(below.locator("b")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("below.png") });
  const hits = await here.call<unknown[]>("book.search", { id: bookId, query: "About Name1" });
  expect(hits).toHaveLength(0);

  await openPlugins(page, here);
  await page.getByRole("button", { name: "删除“生词”" }).click();
  await dialog.getByRole("button", { name: "删除", exact: true }).click();
  await expect(page.getByRole("button", { name: "删除“生词”" })).toHaveCount(0);
  await open(page, here, "River Book");
  await expect(page.locator("x-plugin")).toHaveCount(0);
});

test("text below a paragraph that arrives late does not move the page", async ({ page, device }) => {
  const { claude, here } = await start(device);
  const bookId = await importBook(here, story("River Book"));
  await here.call("plugins.install", { text: words().toString() });
  await claude.hold();
  await open(page, here, "River Book");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("h1").first()).not.toBeInViewport();
  const paragraph = page.locator(".book-text p").nth(5);
  const box = () => paragraph.evaluate((item) => [...item.getClientRects()].map(({ left, top }) => [Math.round(left), Math.round(top)]));
  const before = await box();
  await here.call("plugins.start", { bookId, pluginId: "me.words" });
  await claude.release();
  await expect
    .poll(async () => (await here.call<BookPlugins>("plugins.book", { bookId })).plugins.find(({ id }) => id === "me.words")?.status)
    .toBe("done");
  expect(await box()).toEqual(before);
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator("x-plugin", { hasText: "About Name1" }).first()).toBeVisible();
});

test("in scroll mode, the text above appears when the reader goes back", async ({ page, device }) => {
  const { here } = await start(device);
  const bookId = await importBook(here, story("River Book"));
  await here.call("plugins.install", { text: words().toString() });
  await page.addInitScript(() => localStorage.setItem("reader", JSON.stringify({ mode: "scroll" })));
  await open(page, here, "River Book");
  const host = page.locator(".reader-host");
  await expect(async () => {
    await host.evaluate((item) => (item.scrollTop = 900));
    await expect(page.locator("h1").first()).not.toBeInViewport({ timeout: 300 });
  }).toPass();
  await page.waitForTimeout(400);
  await here.call("plugins.start", { bookId, pluginId: "me.words" });
  await expect
    .poll(async () => (await here.call<BookPlugins>("plugins.book", { bookId })).plugins.find(({ id }) => id === "me.words")?.status)
    .toBe("done");
  const below = page.locator("p x-plugin", { hasText: "About Name1" });
  await expect(below).toHaveCount(0);

  // The text comes in above the page, and the line that the user reads stays.
  const top = () => page.locator(".book-text p").nth(4).evaluate((item) => item.getBoundingClientRect().top);
  await host.evaluate((item) => (item.scrollTop -= 100));
  const before = await top();
  await expect(below).toHaveCount(1);
  expect(Math.abs((await top()) - before)).toBeLessThan(2);
});

test("the buttons fit on a small phone, and a phone cannot install", async ({ browser, device }, info) => {
  const phone = await device({ testLibrary: true, phone: true });
  const bookId = await importBook(phone, story("River Book"));
  // Another device installed the second one.
  await phone.call("plugins.install", { text: words().toString() });
  for (const pluginId of ["paige.people", "me.words"]) await phone.call("plugins.turn", { bookId, pluginId, on: true });
  const context = await browser.newContext({ viewport: { width: 320, height: 640 }, locale: "zh-CN", userAgent: "Android" });
  const page = await context.newPage();
  await open(page, phone, "River Book");
  await showBars(page);
  // Half of a button at the edge shows that the row goes on.
  const next = await tool(page, "生词").boundingBox();
  expect(next && next.x < 310 && next.x + next.width > 320).toBe(true);
  await page.waitForTimeout(400);
  await page.screenshot({ path: info.outputPath("phone.png") });
  await tool(page, "人物").click();
  await page.locator(".reader-panel").getByRole("button", { name: "开始", exact: true }).click();
  await expect(page.locator(".reader-panel")).toContainText("在等电脑开始。");
  await page.screenshot({ path: info.outputPath("phone-panel.png") });
  await openPlugins(page, phone);
  await expect(page.getByText("请在电脑上安装插件。")).toBeVisible();
  // The translation is not a plugin file, but the user must find it here too.
  await expect(page.locator(".settings-list li", { hasText: "小舒自带" }).locator("strong")).toHaveText(["翻译", "人物"]);
  await page.getByRole("heading", { name: "插件" }).evaluate((item) => item.scrollIntoView());
  await page.screenshot({ path: info.outputPath("phone-settings.png") });
  await expect(page.getByRole("button", { name: "安装插件" })).toHaveCount(0);
  await context.close();
});
