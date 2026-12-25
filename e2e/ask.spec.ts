import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AiRoute, Pack, Question } from "../src/commands";
import { type Device, expect, test } from "./device";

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
  const here = await device({ signedIn: true, packs, programs: claude.directory });
  await here.call("ai.select", { source: { type: "claude" } });
  await page.goto(here.url);
  await page.getByRole("button", { name: "学习" }).click();
  await expect(page.getByText("问过的问题会留在这里。")).toBeVisible();

  await ask(here, "为什么弯？");
  const answer = page.locator(".learn-question");
  await expect(answer).toContainText("线弯，");
  await expect(answer.getByRole("button", { name: "停止" })).toBeVisible();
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
  const here = await device({ signedIn: true, packs, programs: claude.directory });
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
  const here = await device({ signedIn: true, firstRun: true, packs, programs: claude.directory });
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
  await expect(panel).toContainText("问题发给 Claude");
  await expect(panel.getByLabel("想问什么")).toBeFocused();
  await panel.getByLabel("想问什么").fill("它怕风吗？");
  await page.keyboard.press("Enter");
  await expect(panel.locator(".learn-question")).toContainText("线弯，但没有断。");

  // The model gets the passage, but nothing from the next chapter.
  const prompt = await readFile(path.join(claude.directory, "prompt"), "utf8");
  for (const text of ["它怕风吗？", "蜗牛缩进壳里", "蜗牛过桥", "二 上桥"]) expect(prompt).toContain(text);
  expect(prompt).not.toContain("菜园里的露水");
});

test("a question without selected text says that it is about the whole book", async ({ page, device }) => {
  const claude = await standIn();
  await claude.finish();
  const here = await device({ signedIn: true, firstRun: true, packs, programs: claude.directory });
  await here.call("ai.select", { source: { type: "claude" } });
  await page.goto(here.url);
  await page.locator(".reader-panel").getByRole("button", { name: "关闭" }).click();
  await expect(async () => {
    if (!(await page.locator(".reader-bottom").isVisible())) await page.keyboard.press("Escape");
    await expect(page.locator(".reader-bottom")).toBeVisible({ timeout: 300 });
  }).toPass();
  await page.locator(".reader-bar").getByRole("button", { name: "提问" }).click();
  const field = page.getByLabel("想问什么");
  await expect(page.locator(".learn-ask form")).toContainText("关于整本书");
  await expect(field).toHaveAccessibleDescription(/没有选中文字，所以不会发送正文。/);

  // The note is true: the model gets no text of the book.
  await field.fill("这本书讲什么？");
  await page.keyboard.press("Enter");
  await expect(page.locator(".learn-question")).toContainText("线弯，但没有断。");
  const prompt = await readFile(path.join(claude.directory, "prompt"), "utf8");
  for (const text of ["这本书讲什么？", "蜗牛过桥", "Chapter: 二 上桥", "Read up to: 二 上桥 ("]) expect(prompt).toContain(text);
  expect(prompt).not.toContain("蜗牛缩进壳里");
});

test("a question on a phone without a computer waits", async ({ page, device }) => {
  const phone = await device({ signedIn: true, phone: true, packs });
  expect((await phone.call<AiRoute>("ai.route")).via).toBe("none");
  await ask(phone, "为什么弯？");
  await page.goto(phone.url);
  await page.getByRole("button", { name: "学习" }).click();
  await expect(page.getByText("在排队。现在没有电脑在线，电脑上线后会回答。答案会出现在这里。")).toBeVisible();
});

test("a computer without the programs says what to install", async ({ page, device }) => {
  const { url } = await device({ signedIn: true });
  await page.goto(url);
  await page.getByRole("button", { name: "设置" }).click();
  await expect(page.getByText("没有找到 claude 程序。")).toBeVisible();
  await expect(page.getByRole("radio", { name: /Claude 订阅/ })).toBeDisabled();
  await expect(page.getByRole("radio", { name: /不使用/ })).toBeChecked();
});

test("the user connects an API and tries it", async ({ page, device }) => {
  const { url } = await device({ signedIn: true });
  await page.goto(url);
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("radio", { name: /其他 API/ }).click();
  await page.getByLabel("地址").fill("http://api.example/v1");
  await page.getByRole("textbox", { name: "API 密钥" }).fill("test-key");
  await page.getByLabel("模型").fill("test-model");
  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.getByText("地址不对。请用 https 开头的地址。")).toBeVisible();

  // Port 9 has no server, so the test ends quickly.
  await page.getByLabel("地址").fill("http://127.0.0.1:9/v1");
  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.getByText("已保存。", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "试一下" }).click();
  await expect(page.getByText("连不上服务。请检查网络。")).toBeVisible();

  await page.reload();
  await page.getByRole("button", { name: "设置" }).click();
  await expect(page.getByLabel("地址")).toHaveValue("http://127.0.0.1:9/v1");
  await expect(page.getByRole("textbox", { name: "API 密钥" })).toHaveValue("");
  await expect(page.getByPlaceholder("已保存。要更换时再填写。")).toBeVisible();
});

test("the user deletes a saved key, also after the choice of no AI", async ({ page, device }) => {
  const here = await device({ signedIn: true });
  const local = { type: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "m" };
  await here.call("ai.select", { source: local, key: "first-key" });
  await here.call("ai.select", { source: { type: "anthropic", model: "m" }, key: "second-key" });
  await page.goto(here.url);
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("radio", { name: /不使用/ }).click();
  const keys = page.getByRole("list", { name: "已保存的密钥" }).getByRole("listitem");
  await expect(keys).toHaveCount(2);
  for (const [name, left] of [["127.0.0.1", 1], ["Claude API", 0]] as const) {
    const key = keys.filter({ hasText: name });
    await key.getByRole("button", { name: "删除" }).click();
    await key.getByRole("button", { name: "确定删除" }).click();
    await expect(keys).toHaveCount(left);
  }
  await page.getByRole("radio", { name: /其他 API/ }).click();
  await expect(page.getByPlaceholder("已保存。要更换时再填写。")).toHaveCount(0);
});

test("a phone sends the user to the computer", async ({ page, device }) => {
  const { url } = await device({ signedIn: true, phone: true });
  await page.goto(url);
  await page.getByRole("button", { name: "设置" }).click();
  await expect(page.getByText("手机的问题由你的电脑回答。")).toBeVisible();
  const section = page.locator("section", { hasText: "手机的问题由你的电脑回答。" });
  await expect(section.getByRole("radio")).toHaveCount(0);
});
