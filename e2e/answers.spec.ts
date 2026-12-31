import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import type { AiRoute } from "../src/commands";
import { test as base, eventually, expect, pair } from "./devices";
import type { Device } from "./device";
import { epub, importBook } from "./epub";
import { openSettings } from "./settings";

/** A stand-in for a model service. It sends the first piece of an answer, and the rest after `finish`. */
interface Model {
  url: string;
  prompts: string[];
  /** The number of answers that the other side ended early. */
  cancelled: number;
  finish(): void;
}

const test = base.extend<{ model: Model }>({
  model: async ({}, use) => {
    let finish = () => {};
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const model: Model = { url: "", prompts: [], cancelled: 0, finish };
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const part of request) body += part;
      model.prompts.push(body);
      const send = (content: string) => response.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
      let done = false;
      response.on("close", () => {
        if (!done) model.cancelled++;
      });
      response.writeHead(200, { "content-type": "text/event-stream" });
      send("因为它");
      await finished;
      send("很小心。");
      done = true;
      response.end("data: [DONE]\n\n");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    model.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await use(model);
    server.closeAllConnections();
    server.close();
  },
});

const TITLE = "慢慢走";
const body = `<h1>一</h1><p>${"从前有一只蜗牛，它走得很慢。".repeat(20)}</p>`;
const book = epub({ title: TITLE, chapters: { "a.xhtml": { title: "一", body } } });

async function openBook(page: Page) {
  await page.locator(".library-book-open", { hasText: TITLE }).click();
  await expect(page.getByTestId("percent")).toContainText("%");
}

/** Opens the panel for questions in an open book. */
async function openQuestions(page: Page) {
  await expect(async () => {
    if (!(await page.locator(".reader-bottom").isVisible())) await page.keyboard.press("Escape");
    await expect(page.locator(".reader-bottom")).toBeVisible({ timeout: 300 });
  }).toPass();
  await page.locator(".reader-bar").getByRole("button", { name: "提问" }).click();
  return page.locator(".learn-ask");
}

async function send(page: Page, question: string) {
  await page.getByLabel("想问什么").fill(question);
  await page.keyboard.press("Enter");
}

const useModel = (computer: Device, model: Model) =>
  computer.call("ai.select", { source: { type: "openai", baseUrl: model.url, model: "m" } });
const route = async (device: Device) => (await device.call<AiRoute>("ai.route")).via;

test("a stop on the phone ends the work of the computer", async ({ page, device, model }) => {
  const { computer, phone } = await pair(device);
  await useModel(computer, model);
  await importBook(phone, book);
  await eventually(() => route(phone)).toBe("computer");
  await page.goto(phone.url);
  await openBook(page);
  const panel = await openQuestions(page);
  await expect(panel).toContainText("问题由你的电脑“Test computer”回答");

  await send(page, "它为什么慢？");
  const answer = panel.locator(".learn-question");
  await expect(answer).toContainText("因为它");
  await panel.locator(".learn-composer").getByRole("button", { name: "停止" }).click();
  await expect(answer).toContainText("已停止。");
  await expect.poll(() => model.cancelled).toBe(1);
});

test("the user chooses the model of the computer on the phone", async ({ page, device, model: api }) => {
  // Two devices, three questions, and the time until the phone sees that the computer is gone.
  test.slow();
  const programs = await mkdtemp(path.join(tmpdir(), "paige-programs-"));
  const efforts = ["low", "medium", "high", "xhigh", "max"];
  const models = [
    { value: "default", resolvedModel: "o", displayName: "Default" },
    { value: "opus", resolvedModel: "o", displayName: "Opus 5.5", supportedEffortLevels: efforts },
    { value: "haiku", resolvedModel: "h", displayName: "Haiku 5.5", supportedEffortLevels: efforts },
  ];
  const list = JSON.stringify({ type: "control_response", response: { response: { models } } });
  const result = JSON.stringify({ type: "result", is_error: false, result: "因为它很小心。" });
  await writeFile(
    path.join(programs, "claude"),
    `#!/bin/sh
case "$*" in
*--input-format*) read -r line; printf '%s\\n' '${list}' ;;
*) cat > /dev/null; printf '%s ' "$@" > '${programs}/arguments'; printf '%s\\n' '${result}' ;;
esac
`,
    { mode: 0o755 },
  );
  const { computer, phone } = await pair((options) => device({ ...options, programs }));
  await computer.call("ai.select", { source: { type: "claude" } });
  await importBook(phone, book);
  await eventually(() => route(phone)).toBe("computer");
  await page.goto(phone.url);
  await openBook(page);
  const panel = await openQuestions(page);
  const model = panel.getByRole("button", { name: /^模型/ });
  await expect(model).toHaveText("Opus 5.5");
  await model.click();
  await page.getByRole("menuitemradio", { name: "Haiku 5.5" }).click();
  await expect(model).toHaveText("Haiku 5.5");
  await panel.getByRole("button", { name: /^思考强度/ }).click();
  await page.getByRole("menuitemradio", { name: "Low" }).click();
  await expect(panel.getByRole("button", { name: /^思考强度/ })).toHaveText("Low");
  await eventually(async () => (await computer.call<{ selected: object }>("ai.sources")).selected).toEqual({
    type: "claude",
    model: "haiku",
    effort: "low",
  });
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-${test.info().project.name}.png` });

  await send(page, "它为什么慢？");
  await expect(panel.locator(".learn-question")).toContainText("因为它很小心。");
  expect(await readFile(path.join(programs, "arguments"), "utf8")).toContain("--model haiku --effort low");

  // The phone has its own service. The computer still answers first, until the user chooses the service in the menu.
  const own = { type: "openai", baseUrl: api.url, model: "deepseek-flash" };
  api.finish();
  await phone.call("ai.select", { source: own });
  expect(await route(phone)).toBe("computer");
  await model.click();
  await page.getByRole("menuitemradio", { name: /^127/ }).click();
  await expect(model).toHaveText("deepseek-flash");
  await eventually(() => route(phone)).toBe("local");
  await send(page, "它饿吗？");
  await expect(panel.locator(".learn-question").filter({ hasText: "它饿吗？" })).toContainText("因为它很小心。");
  expect(api.prompts).toHaveLength(1);

  await model.click();
  await expect(page.getByRole("menuitemradio")).toHaveText(["127.0.0.1deepseek-flash", "Claude电脑"]);
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-switch-${test.info().project.name}.png` });
  await page.getByRole("menuitemradio", { name: /^Claude/ }).click();
  await expect(model).toHaveText("Haiku 5.5");
  await eventually(() => route(phone)).toBe("computer");
  await send(page, "它去哪里？");
  await expect(panel.locator(".learn-question").filter({ hasText: "它去哪里？" })).toContainText("因为它很小心。");
  expect(api.prompts).toHaveLength(1);
  // The service stays for the time without a computer.
  await computer.quit();
  await eventually(() => route(phone)).toBe("local");
});

for (const where of ["reader", "Learn"]) {
  test(`the controls stay at their place when another AI answers (${where})`, async ({ page, device, model: api }) => {
    const { computer, phone } = await pair(device);
    await useModel(computer, api);
    const own = { type: "openai", baseUrl: api.url, model: "own" };
    await phone.call("ai.select", { source: own });
    await importBook(phone, book);
    await eventually(() => route(phone)).toBe("computer");
    await page.goto(phone.url);
    if (where === "reader") {
      await openBook(page);
      await openQuestions(page);
    } else await page.getByRole("button", { name: "学习" }).click();

    const model = page.locator(".learn-composer").getByRole("button", { name: /^模型/ });
    const top = async () => (await model.boundingBox())?.y;
    const line = page.getByText("问题由你的电脑“Test computer”回答");
    await expect(line).toBeVisible();
    // The panel first slides to its place.
    await model.click({ trial: true });
    if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-line-${where}-${test.info().project.name}.png` });
    const before = await top();
    // The line goes away some time after a choice. A button that moves then loses the tap of the user.
    await phone.call("ai.select", { source: own, phoneFirst: true });
    await expect(line).toBeHidden();
    await expect(model).toHaveText("own");
    expect(await top()).toBe(before);
    await phone.call("ai.computerFirst");
    await expect(line).toBeVisible();
    expect(await top()).toBe(before);
  });
}

test("the computer answers first, and the API of the phone answers without it", async ({ page, device, model }) => {
  const { computer, phone } = await pair(device);
  await useModel(computer, model);
  model.finish();
  // Port 9 has no server, so only the computer can answer.
  await phone.call("ai.select", { source: { type: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "m" }, key: "k" });
  await eventually(() => route(phone)).toBe("computer");
  await phone.call("ai.ask", { question: "它为什么慢？" });
  await page.goto(phone.url);
  await page.getByRole("button", { name: "学习" }).click();
  await expect(page.locator(".learn-question").first()).toContainText("因为它很小心。");

  await openSettings(page, "AI");
  const content = page.locator(".settings-page");
  await expect(content.getByText("问题由你的电脑“Test computer”回答")).toBeVisible();
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-first-${test.info().project.name}.png`, fullPage: true });
  expect(await content.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

  await phone.call("ai.select", { source: { type: "openai", baseUrl: model.url, model: "m" }, key: "k" });
  await computer.quit();
  await expect(content.getByText("问题由 127.0.0.1 回答")).toBeVisible({ timeout: 20_000 });
  await phone.call("ai.ask", { question: "它累吗？" });
  await eventually(async () => {
    const [last] = await phone.call<{ question: string; status: string; answeredBy?: string }[]>("ai.questions");
    return [last?.question, last?.status, last?.answeredBy];
  }).toEqual(["它累吗？", "done", "127.0.0.1"]);
});

test("a question waits until the computer comes back", async ({ page, device, model }) => {
  test.setTimeout(90_000);
  const { computer, phone } = await pair(device);
  await useModel(computer, model);
  model.finish();
  await importBook(phone, book);
  await eventually(() => route(phone)).toBe("computer");
  await computer.quit();
  await eventually(() => route(phone)).toBe("none");

  await page.goto(phone.url);
  await openBook(page);
  const panel = await openQuestions(page);
  await expect(panel).toContainText("现在没有电脑在线。");
  await send(page, "它为什么慢？");
  const answer = panel.locator(".learn-question");
  await expect(answer).toContainText("在排队。现在没有电脑在线，");
  expect(model.prompts).toHaveLength(0);

  // Nobody touches the phone. The computer waits for the other computers for 5 seconds. The regular exchange after 30
  // seconds must not be necessary.
  await computer.restart();
  await expect(panel).toContainText("问题由你的电脑“Test computer”回答", { timeout: 15_000 });
  await eventually(async () => (await phone.call<{ status: string }>("sync.state")).status).toBe("idle");
  await expect(answer).toContainText("因为它很小心。", { timeout: 20_000 });
  await expect(answer).toContainText("Test computer · 127.0.0.1");
  expect(model.prompts).toHaveLength(1);
  // The user turned no page before the question.
  expect(model.prompts[0]).toContain("Read up to: 一 (");
});

test("an answer that stops in the middle waits for the computer without an error", async ({ page, device, model }, info) => {
  test.setTimeout(90_000);
  const { computer, phone } = await pair(device);
  await useModel(computer, model);
  await importBook(phone, book);
  await eventually(() => route(phone)).toBe("computer");
  await page.goto(phone.url);
  await openBook(page);
  const panel = await openQuestions(page);
  await send(page, "它为什么慢？");
  const answer = panel.locator(".learn-question");
  await expect(answer).toContainText("因为它");

  // The computer ends without a word, so the phone notices it only after a silence.
  await computer.quit();
  await expect(answer).toContainText("连接断开了。连上以后，回答会继续显示在这里。", { timeout: 40_000 });
  await expect(answer).toContainText("因为它");
  await expect(answer.locator(".error")).toHaveCount(0);
  await info.attach("waiting", { body: await page.screenshot({ path: info.outputPath("waiting.png") }), contentType: "image/png" });

  model.finish();
  await computer.restart();
  await expect(answer).toContainText("因为它很小心。", { timeout: 30_000 });
  await expect(answer).not.toContainText("连接断开了");
});

test("the draft of a question stays when the user closes the panel", async ({ page, device }) => {
  const here = await device({ testLibrary: true });
  await importBook(here, book);
  await page.goto(here.url);
  await openBook(page);
  await openQuestions(page);
  await page.getByLabel("想问什么").fill("它为什么");
  await page.locator(".reader-panel").getByRole("button", { name: "关闭" }).click();
  await openQuestions(page);
  await expect(page.getByLabel("想问什么")).toHaveValue("它为什么");
});
