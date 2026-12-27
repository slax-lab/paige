import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import type { AccountState, AiRoute, Question } from "../src/commands";
import { test as base, eventually, expect, pair, signIn } from "./accounts";
import type { Device } from "./device";
import { epub, importBook } from "./epub";

/** A stand-in for a model service. It sends the first piece of an answer, and the rest after `finish`. */
interface Model {
  url: string;
  prompts: string[];
  /** The number of answers that the other side ended early. */
  cancelled: number;
  broken: boolean;
  finish(): void;
}

const test = base.extend<{ model: Model }>({
  model: async ({}, use) => {
    let finish = () => {};
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const model: Model = { url: "", prompts: [], cancelled: 0, broken: false, finish };
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const part of request) body += part;
      if (model.broken) return response.writeHead(500).end();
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

test("a stop on the phone ends the work of the computer", async ({ page, device, server, model }) => {
  const { computer, phone } = await pair(device, server);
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

test("the user chooses the model of the computer on the phone", async ({ page, device, server }) => {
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
  const { computer, phone } = await pair((options) => device({ ...options, programs }), server);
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
});

test("a question waits until the computer comes back", async ({ page, device, server, model }) => {
  test.setTimeout(90_000);
  const { computer, phone } = await pair(device, server);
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

test.describe("with a trial", () => {
  test.use({ trialModel: async ({ model }, use) => use(model.url) });

  test("a new user without a computer asks with the trial", async ({ page, device, server, model }) => {
    const phone = await device({ phone: true });
    await signIn(phone, server);
    await importBook(phone, book);
    const left = async () => {
      const state = await phone.call<AccountState>("account.state");
      return state.status === "signedIn" && state.trialLeft;
    };
    await page.goto(phone.url);
    await openBook(page);
    const panel = await openQuestions(page);
    await expect(panel).toContainText("问题发给小舒的试用服务，还可以问 20 次");

    await send(page, "它为什么慢？");
    const answer = panel.locator(".learn-question");
    await expect(answer).toContainText("因为它");
    model.finish();
    await expect(answer).toContainText("因为它很小心。");
    await expect(answer).toContainText("Test model");
    await expect(panel).toContainText("还可以问 19 次");
    expect(model.prompts[0]).toContain("它为什么慢？");

    // A problem of the model service costs no question.
    model.broken = true;
    await send(page, "第二个问题？");
    await expect(answer.first()).toHaveAttribute("data-status", "failed");
    await eventually(left).toBe(19);
    model.broken = false;
    await answer.first().getByRole("button", { name: "再问一次" }).click();
    await expect(answer.first()).toContainText("因为它很小心。");
    await eventually(left).toBe(18);
  });

  test("the computer of the user comes before the trial", async ({ device, server, model }) => {
    const { computer, phone } = await pair(device, server);
    expect(await route(phone)).toBe("trial");
    await useModel(computer, model);
    model.finish();
    const bookId = await importBook(phone, book);
    await eventually(() => route(phone)).toBe("computer");
    await phone.call("ai.ask", { bookId, question: "它为什么慢？" });
    const answers = () => phone.call<Question[]>("ai.questions", { bookId });
    await eventually(async () => (await answers())[0]?.answeredBy).toBe("Test computer · 127.0.0.1");
  });
});

test("the draft of a question stays when the user closes the panel", async ({ page, device }) => {
  const here = await device({ signedIn: true });
  await importBook(here, book);
  await page.goto(here.url);
  await openBook(page);
  await openQuestions(page);
  await page.getByLabel("想问什么").fill("它为什么");
  await page.locator(".reader-panel").getByRole("button", { name: "关闭" }).click();
  await openQuestions(page);
  await expect(page.getByLabel("想问什么")).toHaveValue("它为什么");
});
