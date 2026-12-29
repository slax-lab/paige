import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Locator } from "@playwright/test";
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
  const today = page.locator(".learn-question", { hasText: "根据你的书架" });
  await expect(today).toContainText("像不像一条退路？");
  await expect(today).toContainText("根据你的书架、笔记和问答写成");
  await expect(count).toHaveCount(0);

  await page.getByLabel("想问什么").fill("更像来路。");
  await page.keyboard.press("Enter");
  const talk = page.locator(".learn-question", { hasText: "更像来路。" });
  await expect(talk).toContainText("更像来路。");
  await expect(talk).toContainText("像不像一条退路？");
  await expect(talk).not.toContainText("关于整本书");
  // The newest part is below the older one, and the box is below both.
  const top = async (part: Locator) => (await part.boundingBox())?.y ?? 0;
  expect(await top(talk)).toBeGreaterThan(await top(today));
  expect(await top(page.locator(".learn-composer"))).toBeGreaterThan(await top(talk));
  const box = await page.locator(".learn-composer").boundingBox();
  expect(box?.height).toBeGreaterThanOrEqual(86);
  // The model knows its own message.
  expect(await prompt()).toMatch(/Paige: 你划过的那句[^]*Question of the reader:\n更像来路。/);

  // The day has one message, also after a new start of the page.
  await page.reload();
  await tab.click();
  await expect(page.locator(".learn-question")).toHaveCount(2);
  await expect(count).toHaveCount(0);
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
