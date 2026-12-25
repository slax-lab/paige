import { expect, test } from "vitest";
import { BookPages } from "./bookPages";

test("counts the pages of the whole book from the measured chapters", () => {
  const book = new BookPages([1000, 3000, 6000], 500);
  book.measured(1, 6);
  // 3000 characters on about 5.5 pages: the chapter before has 2 pages, the chapter after has 11.
  expect(book.at(1, 0)).toEqual({ bookPage: 2, bookPages: 19 });
  expect(book.at(1, 5)).toEqual({ bookPage: 7, bookPages: 19 });
});

test("each page turn changes the number by one, also when a new chapter corrects the estimate", () => {
  const real = [4, 1, 9, 2, 7];
  const book = new BookPages([1000, 10, 5000, 100, 2000], 500);
  book.measured(2, 9);
  let last = book.at(2, 0).bookPage;
  const step = (index: number, page: number, by: number) => {
    for (const near of [index - 1, index, index + 1]) if (real[near]) book.measured(near, real[near]);
    const { bookPage } = book.at(index, page);
    expect(bookPage).toBe(last + by);
    last = bookPage;
  };
  for (let page = 1; page < 9; page++) step(2, page, 1);
  for (let page = 0; page < 2; page++) step(3, page, 1);
  for (let page = 0; page < 7; page++) step(4, page, 1);
  expect(book.at(4, 6).bookPages).toBe(last + 1);
  for (let page = 5; page >= 0; page--) step(4, page, -1);
  for (let page = 1; page >= 0; page--) step(3, page, -1);
});

test("the first page of the book is always page one", () => {
  const book = new BookPages([10, 90000], 500);
  book.measured(1, 100);
  book.at(1, 0);
  book.measured(0, 3);
  expect(book.at(0, 0).bookPage).toBe(0);
});

test("a short cover does not make the book too long", () => {
  const book = new BookPages([5, 100000], 500);
  book.measured(0, 1);
  expect(book.at(0, 0)).toEqual({ bookPage: 0, bookPages: 201 });
});
