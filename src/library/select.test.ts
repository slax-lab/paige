import { expect, test } from "vitest";
import type { Book, Bookmark, Highlight } from "../commands";
import { coverColor, hasVerticalTitle, selectBooks, selectNotes } from "./select";

const book = (id: string, more: Partial<Book> = {}): Book => ({
  id,
  title: id,
  author: "",
  language: "",
  addedAt: 1,
  progress: 0,
  ready: true,
  coming: false,
  ...more,
});
const ids = (books: Book[]) => books.map(({ id }) => id).join("");
const place = { unit: "a", start: 0, end: 1, quote: "慢慢走" };

test("the last read book is first, and a new book is above an old one", () => {
  const books = [book("a", { openedAt: 5 }), book("b", { addedAt: 9 }), book("c", { openedAt: 20 }), book("d")];
  expect(ids(selectBooks(books, ""))).toBe("cbad");
});

test("pinned books are first, the last read one at the front, also in a search", () => {
  const books = [
    book("a", { openedAt: 9 }),
    book("b", { pinnedAt: 2, openedAt: 8 }),
    book("c", { pinnedAt: 3, openedAt: 4 }),
    book("d", { pinnedAt: 1, addedAt: 6 }),
  ];
  // The time of the pin does not change the order.
  expect(ids(selectBooks(books, ""))).toBe("bdca");
  const found = [book("x1"), book("x2", { pinnedAt: 1 }), book("y")];
  expect(ids(selectBooks(found, "x"))).toBe("x2x1");
});

test("filters by all words of the query", () => {
  const books = [book("a", { title: "The Lost World", author: "Doyle" }), book("b")];
  expect(ids(selectBooks(books, " doyle world "))).toBe("a");
  expect(ids(selectBooks(books, "doyle moon"))).toBe("");
});

test("notes are grouped by book, newest first, without the notes of unknown books", () => {
  const highlight = (id: string, bookId: string, createdAt: number, note = ""): Highlight => ({
    id,
    bookId,
    createdAt,
    note,
    place,
    color: "yellow",
  });
  const bookmark: Bookmark = { id: "m", bookId: "b", createdAt: 9, title: "第三章", place };
  const data = {
    highlights: [highlight("1", "a", 1), highlight("2", "a", 5, "好句"), highlight("3", "gone", 7)],
    bookmarks: [bookmark],
  };
  const books = [book("a"), book("b")];
  const shape = (bookId: string, query: string) =>
    selectNotes(books, data, bookId, query).map((entry) => entry.book.id + entry.notes.map(({ id }) => id).join(""));
  expect(shape("", "")).toEqual(["bm", "a21"]);
  expect(shape("a", "")).toEqual(["a21"]);
  expect(shape("", "好句")).toEqual(["a2"]);
  expect(shape("", "第三章")).toEqual(["bm"]);
});

test("a cover keeps its color, and only short Chinese titles are vertical", () => {
  expect(coverColor("呐喊")).toBe(coverColor("呐喊"));
  expect(hasVerticalTitle("呐喊")).toBe(true);
  expect(hasVerticalTitle("阿Q正传")).toBe(true);
  expect(hasVerticalTitle("Alice")).toBe(false);
  expect(hasVerticalTitle("很长很长很长很长很长的书名")).toBe(false);
});
