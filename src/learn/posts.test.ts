import { expect, test } from "vitest";
import type { Highlight, Question } from "../commands";
import { toPosts } from "./posts";

const place = { unit: "u", start: 0, end: 2, quote: "银线" };
const question = (id: string, createdAt: number, more: Partial<Question> = {}): Question => ({
  id, bookId: "b", question: id, answer: "", status: "done", createdAt, ...more,
});
const highlight = (id: string, createdAt: number, more: Partial<Highlight> = {}): Highlight => ({
  id, bookId: "b", place, color: "yellow", note: "", createdAt, ...more,
});

test("highlights and topics share one order, and a reply does not move its topic", () => {
  const posts = toPosts(
    [question("reply", 9, { topicId: "old" }), question("new", 5), question("old", 1)],
    [highlight("h", 3)],
  );
  expect(posts.map(({ id }) => id)).toEqual(["new", "h", "old"]);
  expect(posts[2]?.replies.map(({ id }) => id)).toEqual(["reply"]);
});

test("a highlight joins the first question about the same text only", () => {
  const posts = toPosts(
    [question("second", 5, { place }), question("first", 2, { place }), question("other book", 1, { bookId: "c", place })],
    [highlight("h", 3)],
  );
  expect(posts.map(({ id, highlight }) => [id, highlight?.id])).toEqual([
    ["second", undefined],
    ["first", "h"],
    ["other book", undefined],
  ]);
});

test("two highlights of the same text both stay", () => {
  const posts = toPosts([question("q", 1, { place })], [highlight("a", 3), highlight("b", 2)]);
  expect(posts.map(({ highlight }) => highlight?.id)).toEqual(["a", "b"]);
});
