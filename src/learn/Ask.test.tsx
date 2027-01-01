import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Place, Question } from "../commands";
import { setLanguage } from "../ui/text";
import { AiSettings } from "./AiSettings";
import { Composer, previewText } from "./Ask";
import { AskPanel, Learn } from "./index";

const place: Place = { unit: "u", start: 0, end: 2, quote: "银线" };
const calls: [name: string, args: Record<string, unknown>][] = [];
let questions: Question[] = [];
let replies: Record<string, unknown> = {};
/** A command waits for its gate before the core does its work. */
let gates: Record<string, Promise<void>> = {};
let send: (name: string, data: unknown) => void;

beforeEach(() => {
  setLanguage("zh");
  calls.length = 0;
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  questions = [];
  gates = {};
  replies = { "ai.route": { via: "local", name: "Claude" }, "ai.sources": { computer: true, recent: [] } };
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    const name = url.split("/").at(-1) ?? "";
    const args = JSON.parse(init.body);
    calls.push([name, args]);
    await gates[name];
    // The core keeps the choice, and the interface reads it again.
    const state = { "ai.select": "ai.sources", "ai.computerFirst": "ai.sources", "ai.selectRemote": "ai.remote" }[name];
    if (state && !replies[name]) {
      const old = replies[state] as { recent: { type: string }[] };
      const { source } = args;
      const recent = source ? [...old.recent.filter(({ type }) => type !== source.type), source] : [...old.recent];
      if (name === "ai.computerFirst") replies[state] = { ...old, phoneFirst: false };
      else replies[state] = { ...old, selected: source ?? undefined, recent, ...(args.phoneFirst && { phoneFirst: true }) };
    }
    const saved = replies[name] ?? null;
    const reply = name === "ai.questions" ? questions : typeof saved === "function" ? await saved() : saved;
    const failed = !!reply && typeof reply === "object" && "code" in reply;
    return Response.json(reply, { status: failed ? 400 : 200 });
  });
  vi.stubGlobal(
    "EventSource",
    class {
      set onmessage(handler: (event: { data: string }) => void) {
        send = (name, data) => handler({ data: JSON.stringify({ name, data }) });
      }
    },
  );
  // jsdom has no layout.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(cleanup);

/** The text can be on the page before React runs the effect that listens to the events. */
const listening = () => act(async () => {});
const asked = () => calls.filter(([name]) => name === "ai.ask").map(([, args]) => args);
const field = () => screen.getByLabelText("想问什么") as HTMLTextAreaElement;

// The events go through one connection for the whole page, so one test must run first and keep it.
test("the answer grows while it arrives, and the record ends it", async () => {
  const base: Question = { id: "q1", bookId: "b", place, question: "为什么弯？", answer: "", status: "answering", createdAt: 1 };
  questions = [base];
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await screen.findByText("正在回答……");
  await listening();
  send("ai.answer", { id: "q1", text: "因为**路", status: "answering" });
  await screen.findByText("因为**路");
  fireEvent.click(screen.getByRole("button", { name: "停止" }));
  await waitFor(() => expect(calls).toContainEqual(["ai.stop", { id: "q1" }]));

  questions = [{ ...base, answer: "因为**路**有弯。", status: "done", answeredBy: "Claude" }];
  send("records.changed", { kinds: ["qa"], remote: false });
  expect((await screen.findByText("路")).tagName).toBe("STRONG");
  expect(screen.queryByRole("button", { name: "停止" })).toBeNull();
});

test("three dots move while the user waits for the first words", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  questions = [{ id: "dots", bookId: "b", question: "为什么？", answer: "", status: "answering", createdAt: 1 }];
  const { container } = render(<AskPanel bookId="b" onGoTo={() => {}} />);
  // A screen reader still gets the words.
  expect((await screen.findByText("正在回答……")).className).toBe("learn-hidden");
  expect(container.querySelectorAll(".learn-dots i")).toHaveLength(3);
  await listening();
  send("ai.answer", { id: "dots", text: "因为", status: "answering" });
  await screen.findByText("因为");
  expect(container.querySelector(".learn-dots")).toBeNull();
});

test.each(["electronic paper", "reduced motion"])("the words stay and no dots move with %s", async (reason) => {
  vi.stubGlobal("matchMedia", () => ({ matches: reason === "reduced motion" }));
  if (reason === "electronic paper") document.documentElement.dataset.theme = "eink";
  try {
    questions = [{ id: "still", bookId: "b", question: "为什么？", answer: "", status: "answering", createdAt: 1 }];
    const { container } = render(<AskPanel bookId="b" onGoTo={() => {}} />);
    expect((await screen.findByText("正在回答……")).className).toBe("muted");
    expect(container.querySelector(".learn-dots")).toBeNull();
  } finally {
    delete document.documentElement.dataset.theme;
  }
});

test("the user sees that the app looks in the books, and in which ones", async () => {
  const base: Question = { id: "q2", bookId: "b", question: "在哪里？", answer: "", status: "answering", createdAt: 1 };
  questions = [base];
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await screen.findByText("正在回答……");
  await listening();
  send("ai.answer", { id: "q2", text: "", status: "answering", lookingUp: true });
  await screen.findByText("正在翻书……");
  send("ai.answer", { id: "q2", text: "在", status: "answering" });
  await waitFor(() => expect(screen.queryByText("正在翻书……")).toBeNull());
  const lookedUp = [{ bookId: "b", title: "甲" }, { bookId: "c", title: "乙" }];
  questions = [{ ...base, answer: "在这里。", status: "done", lookedUp }];
  send("records.changed", { kinds: ["qa"], remote: false });
  await screen.findByText("查阅了《甲》《乙》");
});

test("the panel keeps a step of the answer that comes before the list of questions", async () => {
  questions = [{ id: "q3", bookId: "b", question: "在哪里？", answer: "", status: "answering", createdAt: 1 }];
  let open = () => {};
  gates["ai.questions"] = new Promise((resolve) => (open = resolve));
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await listening();
  // The core sends this event only once, and the model can then think for a long time.
  send("ai.answer", { id: "q3", text: "", status: "answering", lookingUp: true });
  open();
  await screen.findByText("正在翻书……");
});

test("a retry does not show the end of the last try", async () => {
  const base: Question = { id: "q4", bookId: "b", question: "在哪里？", answer: "", status: "answering", createdAt: 1 };
  questions = [base];
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await screen.findByText("正在回答……");
  await listening();
  send("ai.answer", { id: "q4", text: "旧的一半", status: "failed", errorCode: "answerFailed" });
  questions = [{ ...base, answer: "旧的一半", status: "failed", errorCode: "answerFailed" }];
  send("records.changed", { kinds: ["qa"], remote: false });
  await screen.findByRole("button", { name: "再问一次" });
  await listening();
  questions = [base];
  send("records.changed", { kinds: ["qa"], remote: false });
  await screen.findByText("正在回答……");
  expect(screen.queryByText("旧的一半")).toBeNull();
});

test("Enter sends the question, but not during the composition of a word", async () => {
  const here = { unit: "u", start: 7, progress: 0.3 };
  render(<AskPanel bookId="ime" place={place} here={here} onGoTo={() => {}} />);
  fireEvent.change(field(), { target: { value: "wei shen me" } });
  fireEvent.keyDown(field(), { key: "Enter", isComposing: true });
  fireEvent.keyDown(field(), { key: "Enter", keyCode: 229 });
  fireEvent.keyDown(field(), { key: "Enter", shiftKey: true });
  expect(asked()).toEqual([]);
  fireEvent.change(field(), { target: { value: " 为什么？ " } });
  fireEvent.keyDown(field(), { key: "Enter" });
  await waitFor(() => expect(asked()).toEqual([{ bookId: "ime", place, here, question: "为什么？" }]));
  await waitFor(() => expect(field().value).toBe(""));
});

test("a failed send keeps the question, also when the panel closes", async () => {
  replies["ai.ask"] = { code: "storage", message: "x" };
  const first = render(<AskPanel bookId="draft" onGoTo={() => {}} />);
  fireEvent.change(field(), { target: { value: "还在吗" } });
  fireEvent.click(screen.getByRole("button", { name: "提问" }));
  expect((await screen.findByRole("alert")).textContent).toContain("没有保存成功");
  first.unmount();
  render(<AskPanel bookId="draft" onGoTo={() => {}} />);
  expect(field().value).toBe("还在吗");
});

test("the panel tells where the question goes", async () => {
  for (const [route, computer, expected] of [
    [{ via: "computer", name: "书房" }, false, "问题由你的电脑“书房”回答"],
    [{ via: "none" }, false, "现在没有电脑在线。问题会先排队，电脑上线后回答。想马上得到回答，请到“设置”里连接电脑，或填写 API 密钥。"],
    [
      { via: "none", name: "书房" },
      false,
      "你的电脑“书房”在线，但还没有选择 AI。请在那台电脑的“设置”里选择，问题会先排队。",
    ],
    [{ via: "none" }, true, "这台电脑还没有选择 AI。可以在“设置”里选择，问题会先排队。"],
  ] as const) {
    replies["ai.route"] = route;
    replies["ai.sources"] = { computer, recent: [] };
    render(<AskPanel bookId="b" onGoTo={() => {}} />);
    await screen.findByText(expected);
    cleanup();
  }
});

test("no line repeats the AI that the menu shows", async () => {
  replies["ai.sources"] = { computer: true, claude: true, recent: [], selected: { type: "claude" } };
  for (const bookId of ["b", undefined]) {
    const { container } = render(<Composer bookId={bookId} onAsked={async () => {}} />);
    await screen.findByRole("button", { name: /Claude/ });
    expect(container.textContent).not.toContain("问题发给");
    expect(container.querySelector(".learn-form > p.small")).toBeNull();
    cleanup();
  }
});

test("a waiting question says why it waits, and follows the computer", async () => {
  questions = [{ id: "w", bookId: "b", question: "？", answer: "", status: "queued", createdAt: 1 }];
  replies["ai.sources"] = { computer: false, recent: [] };
  replies["ai.route"] = { via: "none" };
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await screen.findByText("在排队。现在没有电脑在线，电脑上线后会回答。答案会出现在这里。");
  await listening();
  for (const [route, expected] of [
    [{ via: "none", name: "书房" }, "在排队。你的电脑“书房”在线，但还没有选择 AI。选好以后会回答。"],
    [{ via: "computer", name: "书房" }, "在排队。你的电脑“书房”已经在线，很快会回答。"],
  ] as const) {
    replies["ai.route"] = route;
    act(() => send("sync.changed", { status: "idle" }));
    await screen.findByText(expected, {}, { timeout: 3000 });
  }
});

test("an answer that stopped in the middle keeps its text and waits without an error", async () => {
  questions = [{ id: "w", bookId: "b", question: "？", answer: "因为它", status: "queued", createdAt: 1 }];
  replies["ai.sources"] = { computer: false, recent: [] };
  replies["ai.route"] = { via: "none" };
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await screen.findByText("因为它");
  await screen.findByText("连接断开了。连上以后，回答会继续显示在这里。");
  expect(screen.queryByText(/在排队/)).toBeNull();
  expect(screen.queryByRole("button", { name: "再问一次" })).toBeNull();
  screen.getByRole("button", { name: "停止" });
  await listening();
  replies["ai.route"] = { via: "none", name: "书房" };
  act(() => send("sync.changed", { status: "idle" }));
  await screen.findByText("在排队。你的电脑“书房”在线，但还没有选择 AI。选好以后会回答。", {}, { timeout: 3000 });
});

test("many events make one request for the route at a time", async () => {
  const answers: (() => void)[] = [];
  replies["ai.route"] = () => new Promise((resolve) => answers.push(() => resolve({ via: "none" })));
  replies["ai.sources"] = { computer: false, recent: [] };
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await listening();
  for (let count = 0; count < 5; count++) act(() => send("sync.changed", { status: "offline" }));
  expect(answers).toHaveLength(1);
  // The first answer appears, although an event came in the meantime. One more request then gets the news.
  answers[0]?.();
  await screen.findByText("现在没有电脑在线。问题会先排队，电脑上线后回答。想马上得到回答，请到“设置”里连接电脑，或填写 API 密钥。");
  await waitFor(() => expect(answers).toHaveLength(2), { timeout: 3000 });
});

test("each state of a question has its own action", async () => {
  const base = { bookId: "b", place, question: "？", answer: "" };
  questions = [
    { ...base, id: "f", status: "failed", errorCode: "quota", createdAt: 3 },
    { ...base, id: "s", status: "stopped", createdAt: 2 },
    { ...base, id: "w", status: "queued", createdAt: 1 },
  ];
  const onGoTo = vi.fn();
  render(<AskPanel bookId="b" onGoTo={onGoTo} />);
  await screen.findByText("额度用完了。请等额度恢复，或换一个 AI。");
  screen.getByText("已停止。");
  await screen.findByText("在排队。很快会回答。");
  fireEvent.click(screen.getAllByRole("button", { name: "再问一次" })[0] as HTMLElement);
  await waitFor(() => expect(calls).toContainEqual(["ai.retry", { id: "f" }]));
  fireEvent.click(screen.getAllByRole("button", { name: "银线" })[0] as HTMLElement);
  expect(onGoTo).toHaveBeenCalledWith(place);

  fireEvent.click(screen.getAllByRole("button", { name: "删除" })[1] as HTMLElement);
  expect(calls.some(([name]) => name === "ai.deleteQuestion")).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "确定删除" }));
  await waitFor(() => expect(calls).toContainEqual(["ai.deleteQuestion", { id: "s" }]));
});

test("shows a piece of the first answer that arrives before the list of questions", async () => {
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await screen.findByText("问过的问题会留在这里。");
  await listening();
  const question = { id: "q", bookId: "b", question: "为什么？", answer: "", status: "answering", createdAt: 1 } as Question;
  act(() => send("ai.answer", { id: "q", text: "因为它", status: "answering" }));
  questions = [question];
  act(() => send("records.changed", { kinds: ["qa"] }));
  expect(await screen.findByText("因为它")).toBeTruthy();
});

const efforts = ["low", "medium", "high", "xhigh", "max"];
const models = {
  claude: [
    { id: "opus", name: "Opus 5.5", isDefault: true, efforts, effort: "medium" },
    { id: "older", name: "Opus 4.8", isDefault: false, efforts, effort: "high" },
    { id: "old", name: "Haiku 4.5", isDefault: false, efforts: [] },
  ],
  codex: [{ id: "gpt-a", name: "GPT-A", isDefault: true, efforts: ["low", "medium"], effort: "medium" }],
};
/** The choices that this device saved. `null` puts the computer first. */
const selections = () =>
  calls
    .filter(([name]) => name === "ai.select" || name === "ai.computerFirst")
    .map(([, args]) => args.source ?? null);
const menu = (name: string) => screen.findByRole("button", { name });
const pick = async (button: string, item: RegExp) => {
  fireEvent.click(await menu(button));
  fireEvent.click(screen.getByRole("menuitemradio", { name: item }));
};

const claude = { type: "claude" };
const computer = { computer: true, claude: true, codex: true, selected: claude, recent: [claude] };

test("a computer chooses the AI, the model and the level", async () => {
  replies["ai.models"] = models;
  replies["ai.sources"] = computer;
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await pick("思考强度 Medium", /^XHigh/);
  await menu("思考强度 XHigh");
  await pick("模型 Opus 5.5", /^ChatGPT/);
  await menu("模型 GPT-A");
  await menu("思考强度 Medium");
  // The model of each AI comes back.
  await pick("模型 GPT-A", /^Claude/);
  await menu("模型 Opus 5.5");
  // This model has no levels.
  await pick("模型 Opus 5.5", /^Haiku 4.5/);
  await menu("模型 Haiku 4.5");
  expect(screen.queryByRole("button", { name: /^思考强度/ })).toBeNull();
  expect(selections()).toEqual([
    { type: "claude", model: "opus", effort: "xhigh" },
    { type: "codex" },
    { type: "claude" },
    { type: "claude", model: "old" },
  ]);
});

test("the menu hides old versions, but the user can type any model", async () => {
  replies["ai.models"] = models;
  replies["ai.sources"] = computer;
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  fireEvent.click(await menu("模型 Opus 5.5"));
  expect(screen.queryByRole("menuitemradio", { name: /Opus 4.8/ })).toBeNull();
  fireEvent.click(screen.getByRole("menuitem", { name: "输入模型名称" }));
  fireEvent.change(screen.getByLabelText("模型"), { target: { value: " claude-opus-5-6 " } });
  fireEvent.click(screen.getByText("使用"));
  await menu("模型 claude-opus-5-6");
  expect(selections()).toEqual([{ type: "claude", model: "claude-opus-5-6" }]);
  expect(asked()).toEqual([]);
});

test("a full name that the user chose before is the same model after an update of claude", async () => {
  const chosen = { type: "claude", model: "claude-opus-5-6" };
  const opus = { id: "opus", fullName: "claude-opus-5-6", name: "Opus 5.6", isDefault: true, efforts, effort: "medium" };
  replies["ai.models"] = { claude: [opus], codex: [] };
  replies["ai.sources"] = { ...computer, selected: chosen, recent: [chosen] };
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await menu("模型 Opus 5.6");
  await menu("思考强度 Medium");
});

test("a typed full name keeps the level", async () => {
  const chosen = { type: "claude", model: "old", effort: "low" };
  const opus = { id: "opus", fullName: "claude-opus-5-6", name: "Opus 5.6", isDefault: true, efforts, effort: "medium" };
  replies["ai.models"] = { claude: [opus], codex: [] };
  replies["ai.sources"] = { ...computer, selected: chosen, recent: [chosen] };
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  fireEvent.click(await menu("模型 old"));
  fireEvent.click(screen.getByRole("menuitem", { name: "输入模型名称" }));
  fireEvent.change(screen.getByLabelText("模型"), { target: { value: "claude-opus-5-6" } });
  fireEvent.click(screen.getByText("使用"));
  await menu("思考强度 Low");
  expect(selections()).toEqual([{ type: "claude", model: "claude-opus-5-6", effort: "low" }]);
});

test("a choice that is not saved goes back and tells the problem", async () => {
  replies["ai.models"] = models;
  replies["ai.sources"] = computer;
  replies["ai.select"] = { code: "storage", message: "x" };
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await pick("模型 Opus 5.5", /^ChatGPT/);
  await screen.findByText("没有保存成功。请检查磁盘空间。");
  await menu("模型 Opus 5.5");
});

test("the menu names each AI without the way of payment", async () => {
  replies["ai.models"] = models;
  replies["ai.sources"] = computer;
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  fireEvent.click(await menu("模型 Opus 5.5"));
  screen.getByRole("menuitemradio", { name: "Claude" });
  screen.getByRole("menuitemradio", { name: "ChatGPT" });
});

test("the menu keeps an API that the user used before", async () => {
  const api = { type: "openai", baseUrl: "http://localhost:1234/v1", model: "small" };
  replies["ai.models"] = models;
  replies["ai.sources"] = { ...computer, recent: [api, claude] };
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await pick("模型 Opus 5.5", /^localhost ?small$/);
  await menu("模型 small");
  expect(selections()).toEqual([api]);
});

test("the user removes the quote and asks about the whole book", () => {
  const remove = vi.fn();
  render(<AskPanel bookId="b" place={place} chapter="二 上桥" onRemovePlace={remove} onGoTo={() => {}} />);
  screen.getByText("二 上桥");
  fireEvent.click(screen.getByRole("button", { name: "删除引用" }));
  expect(remove).toHaveBeenCalledOnce();
});

test("a phone shows and changes the model of the computer", async () => {
  replies["ai.route"] = { via: "computer", name: "书房" };
  replies["ai.sources"] = { computer: false, recent: [] };
  replies["ai.remote"] = { claude: true, codex: true, selected: claude, recent: [claude], models };
  render(<AskPanel bookId="b" place={place} onGoTo={() => {}} />);
  await menu("模型 Opus 5.5");
  await pick("思考强度 Medium", /^Low/);
  await menu("思考强度 Low");
  expect(calls).toContainEqual(["ai.selectRemote", { source: { type: "claude", model: "opus", effort: "low" } }]);
  expect(selections()).toEqual([null]);
  replies["ai.selectRemote"] = { code: "noComputer", message: "x" };
  await pick("模型 Opus 5.5", /^ChatGPT/);
  await screen.findByText("连不上你的电脑，没有换成。");
  await menu("模型 Opus 5.5");
});

test("a phone has no menus for a computer with an older app", async () => {
  replies["ai.route"] = { via: "computer", name: "书房" };
  replies["ai.sources"] = { computer: false, recent: [] };
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await screen.findByText("问题由你的电脑“书房”回答");
  expect(screen.queryByRole("button", { name: /^(AI|模型|思考强度) / })).toBeNull();
  expect(calls.some(([name]) => name === "ai.models")).toBe(false);
});

test("a phone with its own key shows the model of the computer that answers first", async () => {
  const deepseek = { type: "openai", baseUrl: "https://api.deepseek.com", model: "deepseek-flash" };
  replies["ai.route"] = { via: "computer", name: "书房" };
  replies["ai.sources"] = { computer: false, selected: deepseek, recent: [deepseek], keys: [] };
  replies["ai.remote"] = { claude: true, codex: true, selected: claude, recent: [claude], models };
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await menu("模型 Opus 5.5");
  screen.getByText("问题由你的电脑“书房”回答");
});

test("a phone with its own key has the menu of its services, and no line about a computer", async () => {
  const deepseek = { type: "openai", baseUrl: "https://api.deepseek.com", model: "deepseek-flash" };
  const kimi = { type: "openai", baseUrl: "https://api.moonshot.cn/v1", model: "kimi-k3" };
  replies["ai.route"] = { via: "local", name: "api.deepseek.com" };
  replies["ai.sources"] = { computer: false, selected: deepseek, recent: [kimi, deepseek], keys: [] };
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await menu("模型 deepseek-flash");
  expect(screen.queryByText(/电脑/)).toBeNull();
  // Both services have the same type.
  await pick("模型 deepseek-flash", /^Kimi/);
  expect(selections()).toEqual([kimi]);
});

const deepseek = { type: "openai", baseUrl: "https://api.deepseek.com", model: "deepseek-flash" };
const labels = () => screen.getAllByRole("menuitemradio").map((item) => item.textContent);

test("a phone with its own key changes to a subscription of the computer, and back", async () => {
  replies["ai.route"] = { via: "local", name: "api.deepseek.com" };
  replies["ai.sources"] = { computer: false, selected: deepseek, recent: [deepseek], keys: [] };
  replies["ai.remote"] = { claude: true, codex: true, selected: claude, recent: [claude], models };
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await waitFor(() => expect(calls.some(([name]) => name === "ai.remote")).toBe(true));
  fireEvent.click(await menu("模型 deepseek-flash"));
  await waitFor(() =>
    expect(labels()).toEqual(["DeepSeekdeepseek-flash", "Claude电脑", "ChatGPT电脑"]),
  );
  calls.length = 0;
  // The core changes the route with the choice.
  replies["ai.route"] = { via: "computer", name: "书房" };
  fireEvent.click(screen.getByRole("menuitemradio", { name: /^Claude/ }));
  await menu("模型 Opus 5.5");
  await screen.findByText("问题由你的电脑“书房”回答", {}, { timeout: 3000 });
  const changes = calls.filter(([name]) => name.startsWith("ai.select") || name === "ai.computerFirst");
  expect(changes).toEqual([
    ["ai.selectRemote", { source: claude }],
    ["ai.computerFirst", {}],
  ]);
  await menu("模型 Opus 5.5");

  replies["ai.route"] = { via: "local", name: "api.deepseek.com" };
  await pick("模型 Opus 5.5", /^DeepSeek/);
  await menu("模型 deepseek-flash");
  // The line must not name the computer while the menu already shows the API.
  expect(screen.queryByText(/问题由你的电脑/)).toBeNull();
  expect(selections()).toEqual([null, deepseek]);
});

test("a phone stays with its own key if the computer does not answer the choice", async () => {
  replies["ai.route"] = { via: "local", name: "api.deepseek.com" };
  replies["ai.sources"] = { computer: false, selected: deepseek, recent: [deepseek], keys: [] };
  replies["ai.remote"] = { claude: true, codex: true, selected: claude, recent: [claude], models };
  replies["ai.selectRemote"] = { code: "noComputer", message: "x" };
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  fireEvent.click(await menu("模型 deepseek-flash"));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Claude/ }));
  await screen.findByText("连不上你的电脑，没有换成。");
  await menu("模型 deepseek-flash");
  expect(selections()).toEqual([]);
});

test("the menu of a phone gets the AIs of a computer that comes online", async () => {
  replies["ai.route"] = { via: "local", name: "api.deepseek.com" };
  replies["ai.sources"] = { computer: false, selected: deepseek, recent: [deepseek], keys: [] };
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  fireEvent.click(await menu("模型 deepseek-flash"));
  await listening();
  expect(labels()).toHaveLength(1);
  replies["ai.remote"] = { claude: true, codex: false, selected: claude, recent: [claude], models };
  act(() => send("sync.changed", { status: "offline" }));
  act(() => send("sync.changed", { status: "idle" }));
  await screen.findByRole("menuitemradio", { name: /^Claude/ });
});

test("a choice of the API stays when a computer comes back", async () => {
  // The API answers only because no computer is online.
  replies["ai.route"] = { via: "local", name: "api.deepseek.com" };
  replies["ai.sources"] = { computer: false, selected: deepseek, phoneFirst: false, recent: [deepseek], keys: [] };
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await pick("模型 deepseek-flash", /^DeepSeek/);
  await waitFor(() => expect(calls).toContainEqual(["ai.select", { source: deepseek, phoneFirst: true }]));
  await waitFor(() => expect(calls.filter(([name]) => name === "ai.sources")).toHaveLength(2), { timeout: 3000 });
  await listening();
  // Now the same choice changes nothing.
  await pick("模型 deepseek-flash", /^DeepSeek/);
  await listening();
  expect(selections()).toEqual([deepseek]);
});

/** A core with a computer that is online, and a service on the phone. The phone answers if `first` is set. */
function phoneAndComputer(first: object | undefined) {
  const keys = [{ id: "ai.openai.https://api.deepseek.com", name: "api.deepseek.com" }];
  replies["ai.sources"] = { computer: false, selected: deepseek, phoneFirst: !!first, recent: [deepseek], keys };
  replies["ai.remote"] = { claude: true, codex: true, selected: claude, recent: [claude], models };
  replies["ai.route"] = () => (answersOnPhone() ? { via: "local", name: "x" } : { via: "computer", name: "书房" });
}
/** The service of the phone, if it answers before the computer. */
function answersOnPhone() {
  const { selected, phoneFirst } = replies["ai.sources"] as { selected?: object; phoneFirst: boolean };
  return phoneFirst ? selected : undefined;
}
function gate(name: string) {
  let open = () => {};
  gates[name] = new Promise((resolve) => {
    open = resolve;
  });
  return () => {
    delete gates[name];
    open();
  };
}

test("a fast change to the phone and back ends with the computer", async () => {
  phoneAndComputer(undefined);
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await menu("模型 Opus 5.5");
  // The interface does not know the new state of the phone yet.
  const open = gate("ai.sources");
  await pick("模型 Opus 5.5", /^DeepSeek/);
  await pick("模型 deepseek-flash", /^Claude/);
  await menu("模型 Opus 5.5");
  await waitFor(() => expect(selections()).toEqual([deepseek, null]));
  open();
  expect(answersOnPhone()).toBeUndefined();
});

test("a slow choice of the computer does not undo a newer choice of the phone", async () => {
  phoneAndComputer(deepseek);
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  const open = gate("ai.selectRemote");
  fireEvent.click(await menu("模型 deepseek-flash"));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /^ChatGPT/ }));
  fireEvent.click(await menu("模型 GPT-A"));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /^DeepSeek/ }));
  await waitFor(() => expect(selections()).toEqual([deepseek]));
  open();
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(selections()).toEqual([deepseek]);
  await menu("模型 deepseek-flash");
});

test("a question waits for the change of the AI", async () => {
  phoneAndComputer(deepseek);
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  const open = gate("ai.selectRemote");
  fireEvent.click(await menu("模型 deepseek-flash"));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Claude/ }));
  fireEvent.change(field(), { target: { value: "为什么？" } });
  fireEvent.keyDown(field(), { key: "Enter" });
  await listening();
  expect(asked()).toEqual([]);
  open();
  await waitFor(() => expect(asked()).toHaveLength(1));
  const names = calls.map(([name]) => name);
  expect(names.indexOf("ai.ask")).toBeGreaterThan(names.indexOf("ai.select"));
});

test("a question stays in the field if the change of the AI fails", async () => {
  phoneAndComputer(deepseek);
  replies["ai.selectRemote"] = { code: "noComputer", message: "x" };
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  const open = gate("ai.selectRemote");
  fireEvent.click(await menu("模型 deepseek-flash"));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Claude/ }));
  fireEvent.change(field(), { target: { value: "为什么？" } });
  fireEvent.keyDown(field(), { key: "Enter" });
  open();
  await screen.findByText("连不上你的电脑，没有换成。");
  await listening();
  expect(asked()).toEqual([]);
  expect(field().value).toBe("为什么？");
  // The menu shows the old AI again, so a new try goes there.
  fireEvent.keyDown(field(), { key: "Enter" });
  await waitFor(() => expect(asked()).toHaveLength(1));
});

test("the menu follows a computer while another device stays connected", async () => {
  phoneAndComputer(deepseek);
  const offer = replies["ai.remote"];
  replies["ai.remote"] = null;
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  fireEvent.click(await menu("模型 deepseek-flash"));
  act(() => send("sync.changed", { status: "idle" }));
  await listening();
  expect(labels()).toHaveLength(1);
  replies["ai.remote"] = offer;
  act(() => send("sync.changed", { status: "idle" }));
  await waitFor(() => expect(labels()).toHaveLength(3), { timeout: 3000 });
  replies["ai.remote"] = null;
  act(() => send("sync.changed", { status: "offline" }));
  await waitFor(() => expect(labels()).toHaveLength(1), { timeout: 3000 });
});

test("a sync event does not take back a choice that is not saved yet", async () => {
  phoneAndComputer(undefined);
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await menu("模型 Opus 5.5");
  const open = gate("ai.selectRemote");
  await pick("模型 Opus 5.5", /^ChatGPT/);
  const before = calls.length;
  act(() => send("sync.changed", { status: "idle" }));
  await waitFor(() => expect(calls.slice(before).some(([name]) => name === "ai.sources")).toBe(true), { timeout: 3000 });
  await listening();
  expect(screen.queryByRole("button", { name: "模型 Opus 5.5" })).toBeNull();
  open();
});

test("a panel that opens again during a slow change keeps the last choice", async () => {
  phoneAndComputer(deepseek);
  const first = render(<AskPanel bookId="b" onGoTo={() => {}} />);
  const open = gate("ai.selectRemote");
  fireEvent.click(await menu("模型 deepseek-flash"));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /^ChatGPT/ }));
  first.unmount();
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  // The change still runs, so the new panel shows it.
  await pick("模型 GPT-A", /^DeepSeek/);
  await waitFor(() => expect(selections()).toEqual([deepseek]));
  open();
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(selections()).toEqual([deepseek]);
  await menu("模型 deepseek-flash");
});

test("a panel that opens again during a slow change does not send the question twice", async () => {
  phoneAndComputer(deepseek);
  const first = render(<AskPanel bookId="b" onGoTo={() => {}} />);
  const open = gate("ai.selectRemote");
  fireEvent.click(await menu("模型 deepseek-flash"));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Claude/ }));
  fireEvent.change(field(), { target: { value: "为什么？" } });
  fireEvent.keyDown(field(), { key: "Enter" });
  first.unmount();
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  fireEvent.keyDown(field(), { key: "Enter" });
  await listening();
  expect(asked()).toEqual([]);
  open();
  await waitFor(() => expect(field().value).toBe(""));
  expect(asked()).toHaveLength(1);
});

test("data from before a change does not bring the old AI back", async () => {
  phoneAndComputer(undefined);
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await menu("模型 Opus 5.5");
  const old = replies["ai.route"];
  let answer = () => {};
  const before = calls.length;
  replies["ai.route"] = () =>
    new Promise((resolve) => {
      answer = () => resolve({ via: "computer", name: "书房" });
    });
  act(() => send("sync.changed", { status: "idle" }));
  // This load reads the old sources, and waits for the route.
  await waitFor(() => expect(calls.slice(before).some(([name]) => name === "ai.sources")).toBe(true), { timeout: 3000 });
  await pick("模型 Opus 5.5", /^DeepSeek/);
  await waitFor(() => expect(answersOnPhone()).toEqual(deepseek));
  replies["ai.route"] = old;
  await act(async () => answer());
  await listening();
  expect(screen.getByRole("button", { name: "模型 deepseek-flash" })).toBeTruthy();
});

test("a question goes out at once after a newer choice replaces a slow one", async () => {
  phoneAndComputer(deepseek);
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  const open = gate("ai.selectRemote");
  fireEvent.click(await menu("模型 deepseek-flash"));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /^ChatGPT/ }));
  fireEvent.change(field(), { target: { value: "为什么？" } });
  fireEvent.keyDown(field(), { key: "Enter" });
  await pick("模型 GPT-A", /^DeepSeek/);
  await waitFor(() => expect(asked()).toHaveLength(1));
  open();
});

test("the settings save a service during a slow choice of the menu, and the choice stays", async () => {
  phoneAndComputer(deepseek);
  const panel = render(<AskPanel bookId="b" onGoTo={() => {}} />);
  const open = gate("ai.selectRemote");
  fireEvent.click(await menu("模型 deepseek-flash"));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /^ChatGPT/ }));
  panel.unmount();
  const settings = render(<AiSettings />);
  fireEvent.click(await screen.findByRole("button", { name: /^2\. API 密钥/ }));
  fireEvent.change(screen.getByLabelText("模型"), { target: { value: "deepseek-pro" } });
  fireEvent.click(await screen.findByRole("button", { name: "保存" }));
  await screen.findByText("已保存。");
  open();
  await waitFor(() => expect(answersOnPhone()).toBeUndefined());
  expect(replies["ai.sources"]).toMatchObject({ selected: { ...deepseek, model: "deepseek-pro" } });
  settings.unmount();
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await menu("模型 GPT-A");
});

test("the settings say that the API answers first, and change it back", async () => {
  phoneAndComputer(deepseek);
  render(<AiSettings />);
  await screen.findByText("你在提问框里选了 API，所以现在不用电脑。");
  fireEvent.click(screen.getByRole("button", { name: "改回电脑优先" }));
  await screen.findByText("电脑在线时，先由它回答。");
  expect(answersOnPhone()).toBeUndefined();
  expect(screen.queryByRole("button", { name: "改回电脑优先" })).toBeNull();
  await screen.findByText("问题由你的电脑“书房”回答", {}, { timeout: 3000 });
});

test("an old choice of the computer does not hide the service of the phone", async () => {
  phoneAndComputer(undefined);
  const panel = render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await pick("模型 Opus 5.5", /^ChatGPT/);
  await waitFor(() => expect(selections()).toEqual([null]));
  panel.unmount();
  // Another part of the app changed the choice, and the computer is slow.
  phoneAndComputer(deepseek);
  const open = gate("ai.remote");
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await menu("模型 deepseek-flash");
  open();
});

test("the open settings follow a slow choice of the menu", async () => {
  phoneAndComputer(deepseek);
  const panel = render(<AskPanel bookId="b" onGoTo={() => {}} />);
  const open = gate("ai.selectRemote");
  fireEvent.click(await menu("模型 deepseek-flash"));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Claude/ }));
  panel.unmount();
  render(<AiSettings />);
  await screen.findByRole("button", { name: "改回电脑优先" });
  open();
  await waitFor(() => expect(answersOnPhone()).toBeUndefined());
  send("ai.selected", null);
  await screen.findByText("电脑在线时，先由它回答。");
  expect(screen.queryByRole("button", { name: "改回电脑优先" })).toBeNull();
});

test("a panel that opens again shows why the question did not go out", async () => {
  replies["ai.ask"] = { code: "storage", message: "x" };
  const open = gate("ai.ask");
  const first = render(<AskPanel bookId="b" onGoTo={() => {}} />);
  fireEvent.change(field(), { target: { value: "为什么？" } });
  fireEvent.keyDown(field(), { key: "Enter" });
  await waitFor(() => expect(asked()).toHaveLength(1));
  first.unmount();
  const second = render(<AskPanel bookId="b" onGoTo={() => {}} />);
  open();
  await screen.findByRole("alert");
  expect(field().value).toBe("为什么？");
  second.unmount();
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await listening();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("words that the user adds while a question goes out stay in the field", async () => {
  const open = gate("ai.ask");
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  fireEvent.change(field(), { target: { value: "为什么？" } });
  fireEvent.keyDown(field(), { key: "Enter" });
  await waitFor(() => expect(asked()).toHaveLength(1));
  // A field that is read-only can close the keyboard of a phone.
  expect(field().readOnly).toBe(false);
  fireEvent.change(field(), { target: { value: "为什么？还有" } });
  open();
  await waitFor(() => expect(calls.filter(([name]) => name === "ai.questions").length).toBeGreaterThan(1));
  expect(field().value).toBe("为什么？还有");
  fireEvent.change(field(), { target: { value: "" } });
});

test("a phone uses a service of another device after the user chooses it in the menu", async () => {
  phoneAndComputer(undefined);
  replies["ai.sources"] = { ...(replies["ai.sources"] as object), selected: undefined };
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await pick("模型 Opus 5.5", /^DeepSeek/);
  await menu("模型 deepseek-flash");
  expect(calls).toContainEqual(["ai.select", { source: deepseek, phoneFirst: true }]);
});

test("a phone reloads remote menus after a missed offer when sync changes or the app returns", async () => {
  replies["ai.route"] = { via: "computer", name: "书房" };
  replies["ai.sources"] = { computer: false, recent: [], keys: [] };
  replies["ai.remote"] = null;
  render(<AskPanel bookId="b" onGoTo={() => {}} />);
  await screen.findByText("问题由你的电脑“书房”回答");
  await waitFor(() => expect(calls.some(([name]) => name === "ai.remote")).toBe(true));
  expect(screen.queryByRole("button", { name: /^模型/ })).toBeNull();

  // The computer finishes loading its models and sync notifies the page.
  replies["ai.remote"] = { claude: true, codex: true, selected: claude, recent: [claude], models };
  act(() => send("sync.changed", { status: "idle" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "模型 Opus 5.5" })).toBeTruthy(), { timeout: 3000 });
  await menu("思考强度 Medium");

  // Returning to the foreground refreshes a choice that changed on the computer.
  replies["ai.remote"] = {
    claude: true,
    codex: true,
    selected: { type: "codex", model: "gpt-a", effort: "low" },
    recent: [claude, { type: "codex", model: "gpt-a", effort: "low" }],
    models,
  };
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  await waitFor(() => expect(screen.getByRole("button", { name: "模型 GPT-A" })).toBeTruthy(), { timeout: 3000 });
  await menu("思考强度 Low");
});

test("the Learn page on a phone shows and changes the computer model after devices connect", async () => {
  replies["library.list"] = [];
  replies["library.deleted"] = [];
  replies["notes.list"] = { highlights: [], bookmarks: [] };
  replies["ai.daily"] = { on: true, unread: 0 };
  replies["reading.days"] = [];
  replies["ai.sources"] = { computer: false, recent: [], keys: [] };
  replies["ai.route"] = { via: "none" };
  render(<Learn onOpen={() => {}} />);
  await screen.findByText("现在没有电脑在线。问题会先排队，电脑上线后回答。想马上得到回答，请到“设置”里连接电脑，或填写 API 密钥。");

  // Startup device resume completes and reports the computer.
  replies["ai.route"] = { via: "computer", name: "书房" };
  replies["ai.remote"] = { claude: true, codex: true, selected: claude, recent: [claude], models };
  act(() => send("devices.changed", null));
  await waitFor(() => expect(screen.getByRole("button", { name: "模型 Opus 5.5" })).toBeTruthy(), { timeout: 3000 });
  await pick("思考强度 Medium", /^Low/);
  await menu("思考强度 Low");
  expect(calls).toContainEqual(["ai.selectRemote", { source: { type: "claude", model: "opus", effort: "low" } }]);
});

test("a preview has no signs of Markdown", () => {
  expect(previewText("先**停**再走。\n\n## 细节\n\n- 银线\n- 月光\n\n> 天亮以后")).toBe("先停再走。 细节 银线 月光 天亮以后");
  expect(previewText("3 - 2 = 1，#1 还在")).toBe("3 - 2 = 1，#1 还在");
});
