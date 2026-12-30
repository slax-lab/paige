import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Highlight, Question } from "../src/commands";
import { type Device, expect, test as base } from "./device";
import { eventually } from "./devices";

const LONG = Array.from({ length: 14 }, (_, i) => `第${i + 1}段：桥很窄，蜗牛走得很慢，银线留在身后。`).join("\n\n");

const test = base.extend<{ programs: string }>({
  programs: async ({}, use) => {
    const directory = await mkdtemp(path.join(tmpdir(), "paige-programs-"));
    const result = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: LONG });
    await writeFile(
      path.join(directory, "claude"),
      `#!/bin/sh
case "$*" in *--input-format*) exit 1 ;; esac
cat > '${directory}/prompt'
cat <<'END'
${result}
END
`,
      { mode: 0o755 },
    );
    await use(directory);
  },
});

async function ask(here: Device, args: object) {
  const { id } = await here.call<Question>("ai.ask", args);
  await eventually(async () => (await here.call<Question[]>("ai.questions")).find((q) => q.id === id)?.status).toBe("done");
  return id;
}

const save = (here: Device, bookId: string, start: number, quote: string, note = "") =>
  here.call<Highlight>("notes.saveHighlight", {
    bookId,
    place: { unit: "text/c1-1.xhtml", start, end: start + quote.length, quote },
    color: "yellow",
    note,
  });

test("the feed shows complete texts and the last replies", async ({ page, device, programs }) => {
  const here = await device({ testLibrary: true, packs: "tests/fixtures/packs", programs });
  await here.call("ai.setDaily", { on: false });
  await here.call("ai.select", { source: { type: "claude" } });
  const topicId = await ask(here, { question: "蜗牛为什么过桥？" });
  for (const question of ["第一次回复", "第二次回复", "第三次回复"]) await ask(here, { topicId, question });
  await page.goto(here.url);
  await page.getByRole("button", { name: "学习" }).click();
  const post = page.locator(".learn-feed .learn-question");
  const answer = post.locator(".learn-response");
  await expect(answer).toContainText("第14段");
  expect(await answer.evaluate((el) => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
  const last = await answer.getByText("第14段").boundingBox();
  const preview = post.locator(".learn-preview");
  expect(last!.y + last!.height).toBeLessThanOrEqual((await preview.boundingBox())!.y);
  await expect(preview).not.toContainText("第一次回复");
  await expect(preview).toContainText(/第二次回复[^]*第三次回复/);
  await preview.getByRole("button", { name: "查看全部 3 条回复" }).click();
  await expect(page.getByRole("dialog").locator(".learn-question")).toHaveCount(4);
});

test("a highlight in the feed becomes a conversation", async ({ page, device, programs }) => {
  const here = await device({ testLibrary: true, packs: "tests/fixtures/packs", programs });
  await here.call("ai.setDaily", { on: false });
  await here.call("ai.select", { source: { type: "claude" } });
  const { bookId } = await here.call<{ bookId: string }>("learn.start", { language: "zh" });
  await save(here, bookId, 0, "银线", "像回家的路");
  await page.goto(here.url);
  await page.getByRole("button", { name: "学习" }).click();
  const highlight = page.locator(".learn-feed .learn-highlight");
  await expect(highlight).toContainText(/蜗牛过桥[^]*银线[^]*像回家的路/);

  await highlight.getByRole("button", { name: "聊聊" }).click();
  const thread = page.getByRole("dialog");
  await expect(thread.locator(".learn-highlight")).toContainText("像回家的路");
  await thread.getByRole("textbox").fill("为什么是银色？");
  // Closing keeps the draft and sends nothing.
  await thread.getByRole("button", { name: "返回学习页" }).click();
  expect(await here.call("ai.questions")).toEqual([]);
  await highlight.getByRole("button", { name: "聊聊" }).click();
  await expect(thread.getByRole("textbox")).toHaveValue("为什么是银色？");
  await thread.getByRole("textbox").press("Enter");
  await expect(thread.locator(".learn-question")).toContainText("第14段");
  await expect(thread.locator(".learn-question")).toContainText("像回家的路");
  await expect(thread.getByRole("textbox")).toHaveValue("");
  const prompt = () => readFile(path.join(programs, "prompt"), "utf8");
  expect(await prompt()).toMatch(/Selected text: 银线[^]*Note of the reader: 像回家的路/);

  // The next message is a reply in the same conversation.
  await thread.getByRole("textbox").fill("那金色呢？");
  await thread.getByRole("textbox").press("Enter");
  await expect(thread.locator(".learn-question")).toHaveCount(2);
  await expect.poll(prompt).toMatch(/Note of the reader: 像回家的路[^]*那金色呢？/);
  await thread.getByRole("button", { name: "返回学习页" }).click();
  const post = page.locator(".learn-feed .learn-question");
  await expect(page.locator(".learn-feed .learn-list > li")).toHaveCount(1);
  await expect(post.locator(".learn-preview")).toContainText("那金色呢？");

  // The highlight stays when the user deletes the conversation.
  await post.getByRole("button", { name: "删除" }).click();
  await post.getByRole("button", { name: "删除话题和全部回复" }).click();
  await expect(highlight).toContainText("像回家的路");
  await expect(post).toHaveCount(0);
  await highlight.getByRole("button", { name: "银线" }).click();
  await expect(page.getByTestId("percent")).toContainText("%");
});

test("a highlight of a deleted book stays, but has no link and no conversation", async ({ page, device }) => {
  const here = await device({ testLibrary: true, packs: "tests/fixtures/packs" });
  const { bookId } = await here.call<{ bookId: string }>("learn.start", { language: "zh" });
  await save(here, bookId, 0, "银线");
  await here.call("library.delete", { ids: [bookId] });
  await page.goto(here.url);
  await page.getByRole("button", { name: "学习" }).click();
  const highlight = page.locator(".learn-highlight");
  await expect(highlight).toContainText("已删除的书");
  await expect(highlight.getByRole("button")).toHaveCount(0);
});

test("a new message of Paige is a card above newer highlights", async ({ page, device, programs }, info) => {
  const here = await device({ testLibrary: true, packs: "tests/fixtures/packs", programs, dailyWait: 0, queueWait: 0 });
  const { bookId } = await here.call<{ bookId: string }>("learn.start", { language: "zh" });
  await here.call("ai.select", { source: { type: "claude" } });
  // The date of today, so the page does not write a second message. A day starts at 5 o'clock.
  const date = new Date(Date.now() - 5 * 60 * 60 * 1000).toLocaleDateString("sv");
  await here.call("ai.startDaily", { date, language: "zh" });
  await eventually(async () => (await here.call<Question[]>("ai.questions"))[0]?.status).toBe("done");
  for (let i = 0; i < 12; i++) await save(here, bookId, i, `银线${i}`, i % 2 ? "像回家的路" : "");
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto(here.url);
  await page.getByRole("button", { name: /学习/ }).click();
  const items = page.locator(".learn-feed .learn-list > li");
  await expect(items).toHaveCount(10);
  await expect(items.first()).toHaveAttribute("data-daily", "true");
  await expect(items.first()).toContainText("小舒 · ");
  await eventually(async () => (await here.call<{ unread: number }>("ai.daily")).unread).toBe(0);
  await expect(items.first()).toHaveAttribute("data-daily", "true");
  const colors = () => items.evaluateAll((all) => all.slice(0, 2).map((el) => getComputedStyle(el).borderLeftWidth));
  for (const theme of ["light", "dark", "eink"]) {
    await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
    expect(await colors()).toEqual([theme === "eink" ? "2px" : "1px", "0px"]);
    expect(await page.locator(".learn-feed > section").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`${theme}.png`) });
  }
  // After the visit, the message has its normal place.
  await page.getByRole("button", { name: "书架" }).click();
  await page.getByRole("button", { name: /学习/ }).click();
  await expect(items.first()).toHaveClass("learn-highlight");
});

test("the conversations stay when the notes do not load", async ({ page, device }) => {
  const here = await device({ testLibrary: true, packs: "tests/fixtures/packs", phone: true });
  const { bookId } = await here.call<{ bookId: string }>("learn.start", { language: "zh" });
  await save(here, bookId, 0, "银线");
  await here.call("ai.ask", { question: "蜗牛为什么过桥？" });
  await page.route("**/call/notes.list", (route) =>
    route.fulfill({ status: 400, json: { code: "storage", message: "Cannot read the notes." } }),
  );
  await page.goto(here.url);
  await page.getByRole("button", { name: "学习" }).click();
  const feed = page.locator(".learn-feed");
  await expect(feed.getByRole("alert")).toContainText("没有读取成功");
  await expect(feed).toContainText("蜗牛为什么过桥？");
  await page.unroute("**/call/notes.list");
  await feed.getByRole("button", { name: "再试一次" }).click();
  await expect(feed.locator(".learn-highlight")).toContainText("银线");
  await expect(feed.getByRole("alert")).toHaveCount(0);
});
