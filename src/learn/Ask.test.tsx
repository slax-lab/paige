import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Place, Question } from "../commands";
import { setLanguage } from "../ui/text";
import { AskPanel } from "./index";

const place: Place = { unit: "u", start: 0, end: 2, quote: "银线" };
const calls: [name: string, args: Record<string, unknown>][] = [];
let questions: Question[] = [];
let replies: Record<string, unknown> = {};
let send: (name: string, data: unknown) => void;

beforeEach(() => {
  setLanguage("zh");
  calls.length = 0;
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  questions = [];
  replies = { "ai.route": { via: "local", name: "Claude" }, "ai.sources": { computer: true } };
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    const name = url.split("/").at(-1) ?? "";
    calls.push([name, JSON.parse(init.body)]);
    const reply = name === "ai.questions" ? questions : (replies[name] ?? null);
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

test("Enter sends the question, but not during the composition of a word", async () => {
  const here = { unit: "u", start: 7, progress: 0.3 };
  render(<AskPanel bookId="ime" place={place} here={here} onGoTo={() => {}} />);
  await screen.findByText("问题发给 Claude");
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
    [{ via: "trial", trialLeft: 3 }, false, "问题发给小舒的试用服务，还可以问 3 次"],
    [{ via: "none" }, false, "现在没有电脑在线。问题会先排队，电脑上线后回答。"],
    [{ via: "none" }, true, "这台电脑还没有选择 AI。可以在“设置”里选择，问题会先排队。"],
  ] as const) {
    replies["ai.route"] = route;
    replies["ai.sources"] = { computer };
    render(<AskPanel bookId="b" onGoTo={() => {}} />);
    await screen.findByText(expected);
    cleanup();
  }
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
  screen.getByText("在排队。电脑上线后会回答，答案会出现在这里。");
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
