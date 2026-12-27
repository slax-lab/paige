import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Book, BookProgress } from "../commands";
import { setLanguage } from "../ui/text";
import { Shelf } from "./Shelf";

let send: (name: string, data: unknown) => void;
let first: BookProgress;
let books: Book[];

const book = (id: string): Book => ({ id, title: id, author: "", language: "zh", addedAt: 1, progress: 0, ready: false, coming: true });
const download = { bookId: "a", from: "Mac", done: 40, size: 100, speed: 5, active: true };

beforeEach(() => {
  setLanguage("zh");
  first = { missing: 2 };
  books = [book("a"), book("b")];
  vi.stubGlobal("fetch", async (url: string) => {
    const name = url.split("/").at(-1);
    return Response.json(name === "library.list" ? books : first);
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

const states = () => [...document.querySelectorAll(".library-book")].map((card) => card.querySelector(".library-book-foot")?.textContent);

test("each missing book shows what happens to it now", async () => {
  render(<Shelf onOpen={() => {}} onFind={() => {}} />);
  await screen.findAllByText("a");
  await act(async () => {});
  expect(states()).toEqual(["等待另一台设备", "等待另一台设备"]);

  act(() => send("sync.progress", { ...first, download }));
  expect(states()).toEqual(["正在下载 40%", "排队等待下载"]);

  // The other device went away. No book moves, so the next one is not in line either.
  act(() => send("sync.progress", { ...first, download: { ...download, active: false } }));
  expect(states()).toEqual(["暂停在 40%，会自动继续", "等待另一台设备"]);
});

test("a book that stays on the other device does not look like a wait", async () => {
  books = [{ ...book("a"), coming: false, progress: 0.4 }, book("b")];
  render(<Shelf onOpen={() => {}} onFind={() => {}} />);
  await screen.findAllByText("a");
  act(() => send("sync.progress", { missing: 1, download: { ...download, bookId: "b" } }));
  expect(states()).toEqual([undefined, "正在下载 40%"]);
});

test("a book shows only its cover and its title", async () => {
  books = [{ ...book("a"), author: "鲁迅", cover: "cover.png", coming: false, ready: true, progress: 0.4 }];
  render(<Shelf onOpen={() => {}} onFind={() => {}} />);
  await screen.findAllByText("a");
  expect(document.querySelector(".library-book-open")?.textContent).toBe("a");
  expect(states()).toEqual([undefined]);
});

test("a shelf that opens during a download shows it at once", async () => {
  first = { missing: 2, download };
  render(<Shelf onOpen={() => {}} onFind={() => {}} />);
  expect(await screen.findByText("正在下载 40%")).toBeTruthy();
});
