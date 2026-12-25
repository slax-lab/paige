import { call } from "../api";
import type { OpenBook } from "../ui/types";
import { useData } from "../ui/useData";

// A temporary list for the tests of the reader. The library module replaces this file.
export function Library({ onOpen }: { onOpen: OpenBook }) {
  const books = useData(() => call("library.list"), ["book"]);
  return books.data?.map((book) => (
    <button type="button" key={book.id} onClick={() => onOpen(book.id)}>
      {book.title}
    </button>
  ));
}
