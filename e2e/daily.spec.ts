import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Question } from "../src/commands";
import { eventually, test as base, pair } from "./devices";
import { expect } from "./device";
import { openSettings } from "./settings";

const packs = "tests/fixtures/packs";
const MESSAGE = "你划过的那句“银线”，今天再看，像不像一条**退路**？";

/** Each test has its own stand-in for `claude`. It keeps the last request. */
const test = base.extend<{ programs: string }>({
  programs: async ({}, use) => {
    const directory = await mkdtemp(path.join(tmpdir(), "paige-programs-"));
    const result = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: MESSAGE });
    await writeFile(
      path.join(directory, "claude"),
      `#!/bin/sh
case "$*" in *--input-format*) exit 1 ;; esac
cat > '${directory}/prompt'
printf '%s\\n' '${result}'
`,
      { mode: 0o755 },
    );
    await use(directory);
  },
});

test("Paige writes a message each day, and the user answers it", async ({ page, device, programs }) => {
  const here = await device({ testLibrary: true, packs, programs, dailyWait: 0, queueWait: 0 });
  const { bookId } = await here.call<{ bookId: string }>("learn.start", { language: "zh" });
  const place = { unit: "text/c1-1.xhtml", start: 0, end: 2, quote: "银线" };
  await here.call("notes.saveHighlight", { bookId, place, color: "green", note: "像回家的路" });
  const listening = page.waitForResponse((response) => response.url().endsWith("/core/events"));
  await page.goto(here.url);
  await listening;
  const tab = page.getByRole("button", { name: "学习" });
  const count = tab.getByRole("img", { name: "1 条新消息" });
  await expect(count).toHaveCount(0);

  // The choice of an AI starts the first message. It has the notes of the user.
  await here.call("ai.select", { source: { type: "claude" } });
  await expect(count).toBeVisible();
  const prompt = () => readFile(path.join(programs, "prompt"), "utf8");
  for (const part of ["银线", "像回家的路", "蜗牛过桥"]) expect(await prompt()).toContain(part);
  await tab.click();
  const today = page.locator(".learn-feed .learn-question", { hasText: "像不像一条退路？" });
  await expect(today).toBeVisible();
  await expect(today).not.toContainText("根据你的书架");
  await expect(count).toHaveCount(0);

  await today.getByRole("button", { name: "聊聊" }).click();
  await page.getByRole("dialog").getByRole("textbox", { name: "想问什么" }).fill("更像来路。");
  await page.keyboard.press("Enter");
  const talk = page.locator(".learn-thread .learn-question", { hasText: "更像来路。" });
  await expect(talk).toContainText("像不像一条退路？");
  await expect(talk).not.toContainText("关于整本书");
  expect((await talk.boundingBox())!.y).toBeGreaterThan(
    (await page.locator(".learn-thread .learn-question").last().boundingBox())!.y,
  );
  expect((await page.locator(".learn-thread .learn-composer").boundingBox())!.y).toBeGreaterThan(
    (await talk.boundingBox())!.y,
  );
  expect(await prompt()).toMatch(/Paige: 你划过的那句[^]*Question of the reader:\n更像来路。/);

  await page.reload();
  await tab.click();
  await expect(page.locator(".learn-question")).toHaveCount(1);
  await expect(count).toHaveCount(0);
  await today.getByRole("button", { name: "接着聊" }).click();
  await expect(talk).toBeVisible();
});

test("the user turns the message off", async ({ page, device, programs }) => {
  const here = await device({ testLibrary: true, programs, dailyWait: 0, queueWait: 0 });
  await page.goto(here.url);
  await openSettings(page, "AI");
  const choice = page.getByRole("checkbox", { name: "小舒每天主动给我写几句话" });
  await expect(choice).toBeChecked();
  await choice.click();
  await expect(choice).not.toBeChecked();
  await here.call("ai.select", { source: { type: "claude" } });
  expect(await here.call("ai.startDaily", { date: "2026-01-31", language: "zh" })).toBe(false);
  expect(await here.call("ai.questions")).toEqual([]);
  await page.getByRole("button", { name: "学习" }).click();
  await expect(page.getByText("小舒每天会在这里给你写几句话。")).toHaveCount(0);
});

test("the message of the computer arrives on the phone", async ({ page, device, programs }) => {
  const { computer, phone } = await pair((options) => device({ ...options, programs, dailyWait: 0, queueWait: 0 }));
  await computer.call("ai.select", { source: { type: "claude" } });
  await computer.call("ai.startDaily", { date: "2026-01-31", language: "zh" });
  await eventually(async () => (await phone.call<Question[]>("ai.questions"))[0]?.status).toBe("done");
  await page.goto(phone.url);
  await page.getByRole("button", { name: "学习 1 条新消息" }).click();
  await expect(page.locator(".learn-question")).toContainText("1月31日");
  await expect(page.locator(".learn-question")).toContainText("像不像一条退路？");
  await eventually(async () => (await computer.call<{ unread: number }>("ai.daily")).unread).toBe(0);
});

test("a reaction and a quote stay with their post", async ({ page, device, programs }) => {
  const here = await device({ testLibrary: true, programs });
  await here.call("ai.setDaily", { on: false });
  await here.call("ai.select", { source: { type: "claude" } });
  const ask = async (question: string) => {
    const root = await here.call<Question>("ai.ask", { question });
    await eventually(
      async () => (await here.call<Question[]>("ai.questions")).find((q) => q.id === root.id)?.status,
    ).toBe("done");
  };
  await ask("桥上的银线为什么会弯？");
  await ask("昨天的落叶去了哪里？");
  await page.goto(here.url);
  await page.getByRole("button", { name: "学习" }).click();
  const posts = page.locator(".learn-feed .learn-question");
  await expect(posts.first()).toContainText("落叶");
  const bridge = posts.last();
  const like = bridge.getByRole("button", { name: "点赞" });
  await like.click();
  await expect(like).toHaveAttribute("aria-pressed", "true");
  await expect(bridge.locator(".learn-preview")).toContainText("银线");
  await like.click();
  await expect(bridge.locator(".learn-preview")).toHaveCount(0);
  await bridge.getByRole("button", { name: "反对" }).click();
  await expect(bridge.locator(".learn-preview")).toContainText("银线");
  const prompt = () => readFile(path.join(programs, "prompt"), "utf8");
  expect(await prompt()).toContain("👎");
  expect(await prompt()).not.toContain("落叶");
  await page.getByRole("textbox", { name: "想问什么" }).fill("另一个话题");
  await bridge.getByText("桥上的银线为什么会弯？").click();
  await expect(page.getByRole("dialog").getByRole("textbox", { name: "想问什么" })).toHaveValue("");
  await expect(page.locator(".learn-thread")).not.toContainText("落叶");
  await page.getByRole("button", { name: "消息操作" }).first().click();
  await page.getByRole("button", { name: "引用回复" }).click();
  await expect(page.locator(".learn-composer-quote")).toContainText("银线");
  await page.getByRole("button", { name: "删除引用" }).click();
  await expect(page.locator(".learn-composer-quote")).toHaveCount(0);
  await page.getByRole("button", { name: "消息操作" }).first().click();
  await page.getByRole("button", { name: "引用回复" }).click();
  await page.getByRole("dialog").getByRole("textbox", { name: "想问什么" }).fill("我只是不喜欢这个比喻。");
  await page.keyboard.press("Enter");
  await expect(page.locator(".learn-thread .learn-question").first()).toHaveAttribute("data-status", "done");
  await expect(page.locator(".learn-question .learn-quote")).toContainText("银线");
  await expect.poll(prompt).toContain("Quoted answer:");
  await page.getByRole("button", { name: "消息操作" }).first().click();
  await page.getByRole("button", { name: "引用回复" }).click();
  await page.getByRole("dialog").getByRole("textbox").fill("👍");
  await page.keyboard.press("Enter");
  await expect(page.locator(".learn-thread .learn-question")).toHaveCount(4);
  await expect(page.locator(".learn-thread .learn-question").first()).toHaveAttribute("data-status", "done");
  await page.getByRole("button", { name: "返回学习页" }).click();
  await expect(like).toHaveAttribute("aria-pressed", "false");
  await expect(bridge.getByRole("button", { name: "反对" })).toHaveAttribute("aria-pressed", "true");
  await like.click();
  await expect(like).toHaveAttribute("aria-pressed", "true");
  const saved = await here.call<Question[]>("ai.questions");
  expect(saved.some((q) => q.quoteId && q.question === "👍")).toBe(true);
  await expect(page.getByRole("textbox", { name: "想问什么" })).toHaveValue("另一个话题");
  await expect(posts).toHaveCount(2);
  await expect(posts.first()).toContainText("落叶");
  await bridge.getByRole("button", { name: "删除" }).click();
  await bridge.getByRole("button", { name: "删除话题和全部回复" }).click();
  await expect(posts).toHaveCount(1);
  expect(await here.call("ai.questions")).toHaveLength(1);
});

test("the feed restores an older page and keeps the draft on Android back", async ({ page, device }) => {
  const here = await device({ testLibrary: true, phone: true });
  for (let i = 0; i < 12; i++) await here.call("ai.ask", { question: "第" + i + "座桥" });
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto(here.url);
  await page.getByRole("button", { name: "学习" }).click();
  await expect(page.locator(".learn-question")).toHaveCount(10);
  // The older posts load without a button, and the list does not jump.
  const feed = page.locator(".learn-feed > section");
  await feed.evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(page.locator(".learn-question")).toHaveCount(12);
  await expect(feed.getByRole("button", { name: "更早" })).toHaveCount(0);
  const oldest = page.locator(".learn-question").last();
  await expect(oldest).toContainText("第0座桥");
  await oldest.scrollIntoViewIfNeeded();
  const position = () => page.locator(".learn-feed > section").evaluate((el) => el.scrollTop);
  const y = await position();
  expect(y).toBeGreaterThan(0);
  await oldest.getByRole("button", { name: "聊聊" }).click();
  await page.getByRole("dialog").getByRole("textbox", { name: "想问什么" }).fill("草稿");
  await page.evaluate(() => window.dispatchEvent(new Event("paige:back", { cancelable: true })));
  await expect(page.locator(".learn-question")).toHaveCount(12);
  await expect.poll(position).toBe(y);
  await oldest.getByRole("button", { name: "聊聊" }).click();
  await expect(page.getByRole("dialog").getByRole("textbox", { name: "想问什么" })).toHaveValue("草稿");
  for (const theme of ["dark", "eink"]) {
    await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
    expect(await page.locator(".learn-thread > section").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
});

test("a phone keeps a queued reaction in its topic after sync", async ({ page, device, programs }) => {
  test.setTimeout(60_000);
  const { computer, phone } = await pair((options) => device({ ...options, programs, dailyWait: 0, queueWait: 0 }));
  await computer.call("ai.select", { source: { type: "claude" } });
  await computer.call("ai.startDaily", { date: "2026-01-31", language: "zh" });
  const questions = () => phone.call<Question[]>("ai.questions");
  await eventually(async () => (await questions())[0]?.status).toBe("done");
  await computer.quit();
  await page.goto(phone.url);
  await page.getByRole("button", { name: /学习/ }).click();
  const post = page.locator(".learn-feed .learn-question");
  await post.getByRole("button", { name: "点赞" }).click();
  await eventually(async () => (await questions())[0]?.status).toBe("queued");
  await expect(post.locator(".learn-preview")).toContainText("排队");
  await post.getByRole("button", { name: "接着聊" }).click();
  const topic = page.getByRole("dialog");
  await topic.getByRole("button", { name: "停止" }).click();
  await expect(topic).toContainText("已停止");
  await topic.getByRole("button", { name: "再问一次" }).click();
  await eventually(async () => (await questions())[0]?.status).toBe("queued");
  await computer.restart();
  await eventually(async () => (await questions())[0]?.status).toBe("done");
  await expect(topic.locator(".learn-question")).toHaveCount(2);
  await topic.getByRole("button", { name: "返回学习页" }).click();
  await expect(post).toHaveCount(1);
  await expect(post.locator(".learn-preview")).toContainText("银线");
  const synced = await computer.call<Question[]>("ai.questions");
  expect(synced[0]?.topicId).toBe("daily/2026-01-31");
  await post.getByRole("button", { name: "删除" }).click();
  await post.getByRole("button", { name: "删除话题和全部回复" }).blur();
  await expect(post.getByRole("button", { name: "删除", exact: true })).toBeVisible();
  expect(await questions()).toHaveLength(2);
  await post.getByRole("button", { name: "删除", exact: true }).click();
  await post.getByRole("button", { name: "删除话题和全部回复" }).click();
  await eventually(() => computer.call("ai.questions")).toEqual([]);
});

test("a failed reaction leaves the feed usable and a swipe only prepares a quote", async ({
  page,
  device,
  programs,
}) => {
  const here = await device({ testLibrary: true, programs, dailyWait: 0, queueWait: 0 });
  await here.call("ai.select", { source: { type: "claude" } });
  await page.addInitScript(() => localStorage.setItem("language", "en"));
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto(here.url);
  await page.getByRole("button", { name: /^Learn/ }).click();
  const like = page.getByRole("button", { name: "Like", exact: true });
  await expect(like).toBeVisible();
  await page.route(
    "**/call/ai.ask",
    (route) =>
      route.fulfill({
        status: 400,
        json: { code: "storage", message: "Cannot save the question." },
      }),
    { times: 1 },
  );
  await like.click();
  await expect(page.getByRole("alert")).toContainText("Check the disk space");
  await expect(like).toHaveAttribute("aria-pressed", "false");
  await page.getByRole("button", { name: "Chat", exact: true }).click();
  const thread = page.getByRole("dialog");
  const answer = thread.locator(".learn-response");
  const swipe = async (x: number, y: number) => {
    await answer.evaluate(
      (element, [clientX, clientY]) => {
        for (const type of ["touchstart", "touchend"]) {
          const event = new Event(type, { bubbles: true });
          Object.assign(event, { touches: [{ clientX: 30, clientY: 30 }], changedTouches: [{ clientX, clientY }] });
          element.dispatchEvent(event);
        }
      },
      [x, y],
    );
  };
  await swipe(60, 160);
  await expect(thread.locator(".learn-composer-quote")).toHaveCount(0);
  await swipe(160, 36);
  await expect(thread.locator(".learn-composer-quote")).toContainText("银线");
  await expect(thread.getByRole("textbox")).toBeFocused();
  await expect(thread.getByRole("button", { name: "Back to Learn" })).toBeVisible();
  expect(await here.call("ai.questions")).toHaveLength(1);
});
