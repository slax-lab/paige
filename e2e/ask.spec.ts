import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AiRoute, Pack, Question } from "../src/commands";
import { type Device, expect, test } from "./device";
import { importBook } from "./epub";
import { makeEpub } from "./library-epub";
import { chooseIn } from "./select";
import { openSettings } from "./settings";

const packs = "tests/fixtures/packs";

/** Writes a stand-in for `claude`. `finish` is a file that ends the answer when it exists. */
async function standIn() {
  const directory = await mkdtemp(path.join(tmpdir(), "paige-programs-"));
  const finish = path.join(directory, "finish");
  const delta = (text: string) =>
    JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text } },
    });
  const result = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "线**弯**，但没有断。" });
  await writeFile(
    path.join(directory, "claude"),
    `#!/bin/sh
# The request for the models is not a question.
case "$*" in *--input-format*) exit 1 ;; esac
cat > '${directory}/prompt'
printf '%s\\n' '${delta("线**弯**，")}'
while [ ! -e '${finish}' ]; do sleep 0.05; done
printf '%s\\n' '${delta("但没有断。")}'
printf '%s\\n' '${result}'
`,
  );
  await chmod(path.join(directory, "claude"), 0o755);
  return { directory, finish: () => writeFile(finish, "") };
}

async function ask(device: Device, question: string) {
  const { bookId } = await device.call<{ bookId: string }>("learn.start", { language: "zh" });
  const pack = await device.call<Pack>("learn.pack", { bookId });
  const place = pack.chapters[1]?.ideas[1]?.place;
  return device.call<Question>("ai.ask", { bookId, place, question });
}

test("an answer arrives piece by piece", async ({ page, device }) => {
  const claude = await standIn();
  const here = await device({ testLibrary: true, packs, programs: claude.directory });
  await here.call("ai.select", { source: { type: "claude" } });
  await page.goto(here.url);
  await page.getByRole("button", { name: "学习" }).click();
  await expect(page.getByText("小舒每天会在这里给你写几句话。")).toBeVisible();

  await ask(here, "为什么弯？");
  const answer = page.locator(".learn-question");
  await expect(answer).toContainText("线弯，");
  await expect(page.locator(".learn-composer").getByRole("button", { name: "停止" })).toBeVisible();
  await claude.finish();
  await expect(answer).toContainText("线弯，但没有断。");
  await expect(answer.locator("strong")).toHaveText("弯");
  await expect(answer.getByText("Claude", { exact: true })).toBeVisible();

  await answer.getByRole("button", { name: "删除" }).click();
  await answer.getByRole("button", { name: "确定删除" }).click();
  await expect(answer).toHaveCount(0);
});

test("the user stops an answer and asks again", async ({ page, device }) => {
  const claude = await standIn();
  const here = await device({ testLibrary: true, packs, programs: claude.directory });
  await here.call("ai.select", { source: { type: "claude" } });
  await ask(here, "为什么弯？");
  await page.goto(here.url);
  await page.getByRole("button", { name: "学习" }).click();
  await page.getByRole("button", { name: "停止" }).click();
  await expect(page.getByText("已停止。")).toBeVisible();
  await claude.finish();
  await page.getByRole("button", { name: "再问一次" }).click();
  await expect(page.locator(".learn-question")).toContainText("线弯，但没有断。");
});

test("the user selects text in the book and asks about it", async ({ page, device }) => {
  const claude = await standIn();
  await claude.finish();
  const here = await device({ testLibrary: true, firstRun: true, packs, programs: claude.directory });
  await here.call("ai.select", { source: { type: "claude" } });
  await page.goto(here.url);
  await expect(page.locator(".reader-head")).toHaveText("二 上桥");
  // The first start shows the recap. On a phone it covers a part of the page.
  await page.locator(".reader-panel").getByRole("button", { name: "关闭" }).click();
  await page.evaluate(() => {
    const walker = document.createTreeWalker(document.querySelector(".reader-host") as Node, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const start = (node as Text).data.indexOf("蜗牛缩进壳里");
      if (start >= 0) document.getSelection()?.setBaseAndExtent(node, start, node, start + 6);
    }
  });
  await page.locator(".reader-popover").getByRole("button", { name: "提问" }).click();
  const panel = page.locator(".learn-ask");
  await expect(panel.locator("form")).toContainText("蜗牛缩进壳里");
  await expect(panel.locator("form")).not.toContainText("关于整本书");
  await expect(panel.getByRole("button", { name: "模型 Claude · 默认模型" })).toBeVisible();
  await expect(panel).not.toContainText("问题发给");
  await expect(panel.getByLabel("想问什么")).toBeFocused();
  await panel.getByLabel("想问什么").fill("它怕风吗？");
  await page.keyboard.press("Enter");
  await expect(panel.locator(".learn-question")).toContainText("线弯，但没有断。");

  // The model gets the passage, but nothing from the next chapter.
  const prompt = await readFile(path.join(claude.directory, "prompt"), "utf8");
  for (const text of ["它怕风吗？", "蜗牛缩进壳里", "蜗牛过桥", "二 上桥"]) expect(prompt).toContain(text);
  expect(prompt).not.toContain("菜园里的露水");
});

test("the user chooses a model and a level next to the question", async ({ page, device }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "paige-programs-"));
  const efforts = ["low", "medium", "high", "xhigh", "max"];
  const models = [
    { value: "default", resolvedModel: "o", displayName: "Default" },
    { value: "opus", resolvedModel: "o", displayName: "Opus 5.5", supportedEffortLevels: efforts },
    { value: "fable", resolvedModel: "f", displayName: "Fable 5.2", supportedEffortLevels: efforts },
  ];
  const list = JSON.stringify({ type: "control_response", response: { response: { models } } });
  const result = JSON.stringify({ type: "result", is_error: false, result: "不怕。" });
  await writeFile(
    path.join(directory, "claude"),
    `#!/bin/sh
case "$*" in
*--input-format*) read -r line; printf '%s\\n' '${list}' ;;
*) cat > /dev/null; printf '%s ' "$@" > '${directory}/arguments'; printf '%s\\n' '${result}' ;;
esac
`,
  );
  await chmod(path.join(directory, "claude"), 0o755);
  const here = await device({ testLibrary: true, firstRun: true, packs, programs: directory });
  await here.call("ai.select", { source: { type: "claude" } });
  const open = async () => {
    await page.locator(".reader-panel").getByRole("button", { name: "关闭" }).click();
    await expect(async () => {
      if (!(await page.locator(".reader-bottom").isVisible())) await page.keyboard.press("Escape");
      await expect(page.locator(".reader-bottom")).toBeVisible({ timeout: 300 });
    }).toPass();
    await page.locator(".reader-bar").getByRole("button", { name: "提问" }).click();
  };
  await page.goto(here.url);
  await open();

  // Escape and the arrow keys belong to the open menu, not to the reader.
  const model = page.getByRole("button", { name: /^模型/ });
  await expect(model).toHaveText(/Opus 5\.5/);
  await model.click();
  await expect(page.getByRole("menuitemradio", { name: /^Opus 5\.5/ })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(model).toBeFocused();
  await model.click();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(model).toHaveText(/Fable 5\.2/);

  // The box is at the bottom of a wide window, and its menus open upwards inside the panel.
  const level = page.getByRole("button", { name: /^思考强度/ });
  await level.click();
  const [menu, card] = await Promise.all(
    [page.getByRole("menu"), page.locator(".learn-composer")].map((part) => part.boundingBox()),
  );
  if (!menu || !card) throw new Error("the menu is not open");
  expect(menu.x >= card.x && menu.x + menu.width <= card.x + card.width).toBe(true);
  const size = page.viewportSize() ?? { width: 0, height: 0 };
  if (size.width >= 720) {
    expect(size.height - card.y - card.height).toBeLessThan(20);
    expect(menu.y).toBeGreaterThan(0);
    expect(menu.y + menu.height).toBeLessThan(card.y + card.height - 34);
  }
  await page.getByRole("menuitemradio", { name: "XHigh" }).click();
  await expect(level).toHaveText(/XHigh/);

  await page.getByLabel("想问什么").fill("它怕风吗？");
  await page.locator(".learn-composer").getByRole("button", { name: "提问" }).click();
  await expect(page.locator(".learn-question")).toContainText("不怕。");
  expect(await readFile(path.join(directory, "arguments"), "utf8")).toContain("--model fable --effort xhigh");
});

test("a question without selected text says that it is about the whole book", async ({ page, device }) => {
  const claude = await standIn();
  await claude.finish();
  const here = await device({ testLibrary: true, firstRun: true, packs, programs: claude.directory });
  await here.call("ai.select", { source: { type: "claude" } });
  await page.goto(here.url);
  // The question contains the chapter only after the first page shows. The bars cover the percentage.
  await expect(page.locator(".reader-foot")).toContainText("%");
  await page.locator(".reader-panel").getByRole("button", { name: "关闭" }).click();
  await expect(async () => {
    if (!(await page.locator(".reader-bottom").isVisible())) await page.keyboard.press("Escape");
    await expect(page.locator(".reader-bottom")).toBeVisible({ timeout: 300 });
  }).toPass();
  await page.locator(".reader-bar").getByRole("button", { name: "提问" }).click();
  const field = page.getByLabel("想问什么");
  await expect(page.locator(".learn-ask form")).toContainText("关于整本书");
  await expect(field).toHaveAccessibleDescription(/需要时，小舒会查这本书和书架上的其他书/);

  // The model gets no text of the book before it asks for it.
  await field.fill("这本书讲什么？");
  await page.keyboard.press("Enter");
  await expect(page.locator(".learn-question")).toContainText("线弯，但没有断。");
  const prompt = await readFile(path.join(claude.directory, "prompt"), "utf8");
  for (const text of ["这本书讲什么？", "蜗牛过桥", "Chapter: 二 上桥", "Read up to: 二 上桥 ("]) expect(prompt).toContain(text);
  expect(prompt).not.toContain("蜗牛缩进壳里");
});

test("the model looks up text in the book and on the shelf, and the answer names the books", async ({ page, device }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "paige-programs-"));
  const line = (text: string) => JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text });
  const request = line('LOOKUP {"search": ["蜗牛"], "shelf": true}');
  await writeFile(
    path.join(directory, "claude"),
    `#!/bin/sh
case "$*" in *--input-format*) exit 1 ;; esac
cat > '${directory}/next'
if [ -e '${directory}/first' ]; then
  mv '${directory}/next' '${directory}/second'
  while [ ! -e '${directory}/finish' ]; do sleep 0.05; done
  printf '%s\\n' '${line("在第一章。")}'
else
  mv '${directory}/next' '${directory}/first'
  printf '%s\\n' '${request}'
fi
`,
  );
  await chmod(path.join(directory, "claude"), 0o755);
  const here = await device({ testLibrary: true, firstRun: true, packs, programs: directory });
  await here.call("ai.select", { source: { type: "claude" } });
  await importBook(here, makeEpub({ title: "另一本书" }));
  await page.goto(here.url);
  await expect(page.locator(".reader-foot")).toContainText("%");
  await page.locator(".reader-panel").getByRole("button", { name: "关闭" }).click();
  await expect(async () => {
    if (!(await page.locator(".reader-bottom").isVisible())) await page.keyboard.press("Escape");
    await expect(page.locator(".reader-bottom")).toBeVisible({ timeout: 300 });
  }).toPass();
  await page.locator(".reader-bar").getByRole("button", { name: "提问" }).click();
  await page.getByLabel("想问什么").fill("蜗牛第一次出现在哪里？");
  await page.keyboard.press("Enter");
  const answer = page.locator(".learn-question");
  await expect(answer).toContainText("正在翻书……");
  await expect(answer).not.toContainText("LOOKUP");
  await writeFile(path.join(directory, "finish"), "");
  await expect(answer).toContainText("在第一章。");
  await expect(answer).toContainText(/查阅了《蜗牛过桥》.*《另一本书》/);
  expect(await readFile(path.join(directory, "first"), "utf8")).not.toContain("另一本书");
  // The reader is in the second chapter.
  const second = await readFile(path.join(directory, "second"), "utf8");
  expect(second).toContain("从前有一只蜗牛");
  expect(second).not.toContain("菜园里的露水\n");
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-lookup-${test.info().project.name}.png` });
});

test("a question on a phone without a computer waits", async ({ page, device }) => {
  const phone = await device({ testLibrary: true, phone: true, packs });
  expect((await phone.call<AiRoute>("ai.route")).via).toBe("none");
  await ask(phone, "为什么弯？");
  await page.goto(phone.url);
  await page.getByRole("button", { name: "学习" }).click();
  await expect(page.getByText("在排队。现在没有电脑在线，电脑上线后会回答。答案会出现在这里。")).toBeVisible();
});

test("a computer without the programs says what to install", async ({ page, device }) => {
  const { url } = await device({ testLibrary: true });
  await page.goto(url);
  await openSettings(page, "AI");
  await expect(page.getByText("没有找到 claude 程序。")).toBeVisible();
  await expect(page.getByRole("radio", { name: /Claude 订阅/ })).toBeDisabled();
  await expect(page.getByRole("radio", { name: /不使用/ })).toBeChecked();
});

test("the user connects an API and tries it", async ({ page, device }) => {
  const { url } = await device({ testLibrary: true });
  await page.goto(url);
  await openSettings(page, "AI");
  await page.getByRole("radio", { name: /API 密钥/ }).click();
  await chooseIn(page, "服务商", "其他（兼容 OpenAI 接口）");
  await page.getByLabel("地址").fill("http://api.example/v1");
  await page.getByRole("textbox", { name: "API 密钥" }).fill("test-key");
  await page.getByLabel("模型", { exact: true }).fill("test-model");
  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.getByText("地址不对。请用 https 开头的地址。")).toBeVisible();

  // Port 9 has no server, so the test ends quickly.
  await page.getByLabel("地址").fill("http://127.0.0.1:9/v1");
  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.getByText("已保存。", { exact: true })).toBeVisible();
  // The same choice again changes nothing.
  await chooseIn(page, "服务商", "其他（兼容 OpenAI 接口）");
  await expect(page.getByText("已保存。", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "试一下" }).click();
  await expect(page.getByText("连不上服务。请检查网络。")).toBeVisible();

  await page.reload();
  await openSettings(page, "AI");
  await expect(page.getByLabel("地址")).toHaveValue("http://127.0.0.1:9/v1");
  await expect(page.getByRole("textbox", { name: "API 密钥" })).toHaveValue("");
  await expect(page.getByPlaceholder("已保存。要更换时再填写。")).toBeVisible();
});

test("the menu of the services looks like the app and stays on the page", async ({ page, device }) => {
  const here = await device({ testLibrary: true, phone: true });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(here.url);
  await openSettings(page, "AI");
  await page.getByRole("button", { name: /API 密钥/ }).click();
  await expect(page.locator("select")).toHaveCount(0);
  await chooseIn(page, "服务商", "DeepSeek");
  const button = page.getByRole("button", { name: "服务商 DeepSeek" });
  const menu = page.getByRole("menu", { name: "服务商" });
  const last = menu.getByRole("menuitemradio", { name: "其他（兼容 OpenAI 接口）" });

  await button.click();
  await expect(menu.getByRole("menuitemradio", { name: "DeepSeek" })).toBeFocused();
  // The card around the fields must not cut off the list.
  await page.keyboard.press("End");
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport({ ratio: 1 });
  const [field, list] = [await button.boundingBox(), await menu.boundingBox()];
  expect(Math.abs((field?.width ?? 0) - (list?.width ?? 1))).toBeLessThan(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-end-${test.info().project.name}.png` });

  // The current choice also shows the focus of the keyboard.
  await page.keyboard.press("Home");
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowDown");
  const current = menu.getByRole("menuitemradio", { name: "DeepSeek" });
  await expect(current).toBeFocused();
  await expect(current).toHaveCSS("outline-style", "solid");

  // The back button of Android closes the menu and not the page.
  await page.evaluate(() => window.dispatchEvent(new Event("paige:back", { cancelable: true })));
  await expect(menu).toHaveCount(0);
  await expect(button).toBeVisible();
});

test("the user deletes a saved key, also after the choice of no AI", async ({ page, device }) => {
  const here = await device({ testLibrary: true });
  const local = { type: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "m" };
  await here.call("ai.select", { source: local, key: "first-key" });
  await here.call("ai.select", { source: { type: "anthropic", model: "m" }, key: "second-key" });
  await page.goto(here.url);
  await openSettings(page, "AI");
  await page.getByRole("radio", { name: /不使用/ }).click();
  const keys = page.getByRole("list", { name: "已保存的密钥" }).getByRole("listitem");
  await expect(keys).toHaveCount(2);
  for (const [name, left] of [["127.0.0.1", 1], ["Claude API", 0]] as const) {
    const key = keys.filter({ hasText: name });
    await key.getByRole("button", { name: "删除" }).click();
    await key.getByRole("button", { name: "确定删除" }).click();
    await expect(keys).toHaveCount(left);
  }
  await page.getByRole("radio", { name: /API 密钥/ }).click();
  await expect(page.getByPlaceholder("已保存。要更换时再填写。")).toHaveCount(0);
});

/** A stand-in for a service with a list of models. It answers each question with the same text. */
async function service() {
  const seen: { path?: string; key?: string; model?: string }[] = [];
  const server = createServer(async (request, reply) => {
    let body = "";
    for await (const part of request) body += part;
    seen.push({ path: request.url, key: request.headers.authorization, model: body && JSON.parse(body).model });
    if (request.url === "/v1/models") return void reply.end(JSON.stringify({ data: [{ id: "small" }, { id: "large" }] }));
    const answer = { choices: [{ delta: { content: "因为路有弯。" }, finish_reason: "stop" }] };
    reply.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${JSON.stringify(answer)}\n\n`);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen, close: () => server.close() };
}

test("a phone answers with its own key, without a computer", async ({ page, device }) => {
  const { url, seen, close } = await service();
  const phone = await device({ testLibrary: true, phone: true, packs });
  await page.goto(phone.url);
  await openSettings(page, "AI");
  const content = page.locator(".settings-page");
  await expect(content.getByText("现在没有电脑在线。填写 API 密钥后，这台设备可以自己回答。")).toBeVisible();
  await expect(content.getByRole("radio")).toHaveCount(0);
  await expect(content.locator(".learn-order > li")).toHaveText([/我的电脑/, /API 密钥.*没有填写/]);

  await content.getByRole("button", { name: /API 密钥/ }).click();
  await expect(content.getByRole("link", { name: "去 Claude API 创建密钥" })).toBeVisible();
  await chooseIn(page, "服务商", "DeepSeek");
  await expect(content.getByLabel("地址")).toHaveCount(0);
  await content.getByLabel("模型", { exact: true }).fill("test-model");
  await content.getByRole("button", { name: "保存" }).click();
  await expect(content.getByText("请填写 API 密钥。")).toBeVisible();
  await chooseIn(page, "服务商", "其他（兼容 OpenAI 接口）");
  await content.getByLabel("地址").fill(url);
  await content.getByRole("textbox", { name: "API 密钥" }).fill("phone-key");
  await content.getByRole("button", { name: "读取模型列表" }).click();
  // The menu replaces the text field.
  const typed = content.getByLabel("模型", { exact: true });
  await expect(typed).toHaveCount(0);
  await content.getByRole("button", { name: "模型 请选择" }).click();
  const menu = content.getByRole("menu", { name: "模型" });
  await expect(menu.getByRole("menuitemradio")).toHaveText(["small", "large"]);
  await menu.getByRole("menuitem", { name: "输入其他名称……" }).click();
  await expect(typed).toBeFocused();
  await typed.fill("private");
  await content.getByRole("button", { name: "读取模型列表" }).click();
  await content.getByRole("button", { name: "模型 private" }).click();
  await expect(menu.getByRole("menuitemradio")).toHaveText(["private", "small", "large"]);
  await page.keyboard.press("Escape");
  await chooseIn(page, "模型", "large");
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-key-${test.info().project.name}.png`, fullPage: true });
  expect(await content.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await content.getByRole("button", { name: "保存" }).click();
  await expect(content.getByText("已保存。", { exact: true })).toBeVisible();
  await expect(content.getByText("问题由 127.0.0.1 回答")).toBeVisible();
  await expect(content.getByRole("textbox", { name: "API 密钥" })).toHaveValue("");

  await ask(phone, "为什么弯？");
  await page.getByRole("button", { name: "学习" }).click();
  await expect(page.getByText("因为路有弯。")).toBeVisible();
  expect(seen).toContainEqual({ path: "/v1/chat/completions", key: "Bearer phone-key", model: "large" });

  // Without the API, only a computer answers.
  await openSettings(page, "AI");
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-order-${test.info().project.name}.png`, fullPage: true });
  // Another service in the fields does not hide the way to stop.
  await content.getByRole("button", { name: /^2\. API 密钥/ }).click();
  await chooseIn(page, "服务商", "DeepSeek");
  await expect(content.getByRole("button", { name: "试一下 API" })).toHaveCount(0);
  await content.getByRole("button", { name: "不再使用 API" }).click();
  await expect(content.getByText("现在没有电脑在线。")).toBeVisible();
  await expect(content.getByRole("list", { name: "已保存的密钥" }).getByRole("listitem")).toHaveCount(1);
  expect((await phone.call<AiRoute>("ai.route")).via).toBe("none");
  close();
});

test("a question that waits gets its answer when the phone gets a key", async ({ page, device }) => {
  const { url, close } = await service();
  const phone = await device({ testLibrary: true, phone: true, packs, queueWait: 10 });
  await ask(phone, "为什么弯？");
  await page.goto(phone.url);
  await page.getByRole("button", { name: "学习" }).click();
  await expect(page.getByText("在排队。现在没有电脑在线")).toBeVisible();
  await phone.call("ai.select", { source: { type: "openai", baseUrl: url, model: "small" } });
  await expect(page.getByText("因为路有弯。")).toBeVisible();
  close();
});

test("the menu has a new model that an old claude does not know", async ({ page, device }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "paige-programs-"));
  const models = [
    { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default" },
    { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5", supportedEffortLevels: ["low", "medium"] },
  ];
  const list = JSON.stringify({ type: "control_response", response: { response: { models } } });
  await writeFile(path.join(directory, "claude"), `#!/bin/sh\nread -r line; printf '%s\\n' '${list}'\n`);
  await chmod(path.join(directory, "claude"), 0o755);
  const server = createServer((_, reply) => reply.end(JSON.stringify({ data: [{ id: "anthropic/claude-opus-5.6" }] })));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const publicModels = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const here = await device({ testLibrary: true, firstRun: true, packs, programs: directory, publicModels });
  await here.call("ai.select", { source: { type: "claude" } });
  await page.goto(here.url);
  await page.locator(".reader-panel").getByRole("button", { name: "关闭" }).click();
  await expect(async () => {
    if (!(await page.locator(".reader-bottom").isVisible())) await page.keyboard.press("Escape");
    await expect(page.locator(".reader-bottom")).toBeVisible({ timeout: 300 });
  }).toPass();
  await page.locator(".reader-bar").getByRole("button", { name: "提问" }).click();

  const model = page.getByRole("button", { name: /^模型/ });
  await expect(model).toHaveText(/Opus 5\.5/);
  await model.click();
  await page.getByRole("menuitemradio", { name: /^Opus 5\.6/ }).click();
  await expect(model).toHaveText(/Opus 5\.6/);
  await expect(page.getByRole("button", { name: /^思考强度/ })).toHaveText(/Medium/);
  server.close();
});

test("the AIs stay visible in the menu of the models, also with many models", async ({ page, device }) => {
  const list = (names: string[]) =>
    names.map((name, index) => ({ id: name, name, isDefault: !index, efforts: ["low", "high"], effort: "high" }));
  const codex = list(["Red 1", "Green 1", "Blue 1", "Gold 1"]);
  const agy = list(["Neon", "Carbon", "Helium", "Hydrogen", "Argon", "Krypton", "Xenon", "Radon"]);
  let selected = "codex";
  await page.route("**/core/call/ai.models", (route) => route.fulfill({ json: { claude: [], codex, agy } }));
  await page.route("**/core/call/ai.sources", (route) =>
    route.fulfill({ json: { computer: true, claude: true, codex: true, agy: true, selected: { type: selected }, recent: [] } }),
  );
  const here = await device({ testLibrary: true, packs });
  await page.setViewportSize({ width: 360, height: 784 });

  const places: number[] = [];
  for (selected of ["codex", "agy"]) {
    await page.goto(here.url);
    await page.getByRole("button", { name: "学习" }).click();
    await page.getByRole("button", { name: /^模型/ }).click();
    const menu = page.getByRole("menu", { name: "模型" });
    for (const name of ["Claude", "ChatGPT", "Antigravity"]) {
      await expect(menu.getByRole("menuitemradio", { name, exact: true })).toBeInViewport({ ratio: 1 });
    }
    places.push((await menu.getByRole("menuitemradio", { name: "Claude", exact: true }).boundingBox())!.y);
  }
  // Another AI has another number of models, but the AIs keep their place.
  expect(Math.abs(places[0]! - places[1]!)).toBeLessThan(1);

  const last = page.getByRole("menuitemradio", { name: "Radon" });
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport({ ratio: 1 });

  // A low window has no space for two parts, so the whole list scrolls.
  await page.setViewportSize({ width: 640, height: 360 });
  for (const name of ["Radon", "Antigravity"]) {
    const item = page.getByRole("menuitemradio", { name, exact: true });
    await item.scrollIntoViewIfNeeded();
    await expect(item).toBeInViewport({ ratio: 1 });
  }
});

test("the models keep their space on a phone with many services", async ({ page, device }) => {
  const names = ["Red", "Green", "Blue", "Gold", "Gray", "Pink"];
  const agy = names.map((name, index) => ({ id: name, name, isDefault: !index, efforts: ["low"], effort: "low" }));
  const recent = names.map((name) => ({ type: "openai", baseUrl: `https://${name.toLowerCase()}.example/v1`, model: name }));
  const offer = { claude: true, codex: true, agy: true, selected: { type: "agy" }, recent: [], models: { claude: [], codex: [], agy } };
  const replies = {
    "ai.route": { via: "computer", name: "Desk" },
    "ai.sources": { computer: false, claude: false, codex: false, agy: false, recent },
    "ai.remote": offer,
  };
  for (const [name, json] of Object.entries(replies)) {
    await page.route(`**/core/call/${name}`, (route) => route.fulfill({ json }));
  }
  const here = await device({ phone: true, testLibrary: true, packs });
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto(here.url);
  await page.getByRole("button", { name: "学习" }).click();
  await page.getByRole("button", { name: /^模型/ }).click();
  const items = page.getByRole("menu", { name: "模型" }).getByRole("menuitemradio");
  await expect(items).toHaveCount(15);
  await expect(items.nth(0)).toBeInViewport({ ratio: 1 });
  await expect(items.nth(1)).toBeInViewport({ ratio: 1 });
  for (const item of [items.last(), items.nth(5)]) {
    await item.scrollIntoViewIfNeeded();
    await expect(item).toBeInViewport({ ratio: 1 });
  }
});
