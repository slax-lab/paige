import type { Book, Bookmark, DeletedBook, Highlight } from "../commands";

const collator = new Intl.Collator(["zh-CN", "en"], { numeric: true });

function includes(query: string, ...texts: (string | undefined)[]): boolean {
  const all = texts.join("\n").toLocaleLowerCase();
  // Each word must be there, in any order.
  return query
    .toLocaleLowerCase()
    .split(/\s+/)
    .every((word) => all.includes(word));
}

/** A new book is as recent as a book that the user has just read. */
const lastUse = (book: Book) => Math.max(book.openedAt ?? 0, book.addedAt);

const isPinned = (book: Book) => Number(book.pinnedAt !== undefined);

export function selectBooks(books: Book[], query: string): Book[] {
  return books
    .filter((book) => includes(query, book.title, book.author))
    // Pinned books are first. The time of the pin does not change the order.
    .sort((a, b) => isPinned(b) - isPinned(a) || lastUse(b) - lastUse(a) || collator.compare(a.title, b.title));
}

export type Note = ({ kind: "highlight" } & Highlight) | ({ kind: "bookmark" } & Bookmark);

/** A book on the shelf, or a deleted book that left its notes. */
export type NotedBook = DeletedBook & { deleted?: boolean };

export interface BookNotes {
  book: NotedBook;
  notes: Note[];
}

/** Groups the notes by book. The book with the newest note is first. Notes of unknown books are not shown. */
export function selectNotes(
  books: NotedBook[],
  { highlights, bookmarks }: { highlights: Highlight[]; bookmarks: Bookmark[] },
  bookId: string,
  query: string,
): BookNotes[] {
  const notes: Note[] = [
    ...highlights.map((item) => ({ kind: "highlight" as const, ...item })),
    ...bookmarks.map((item) => ({ kind: "bookmark" as const, ...item })),
  ].sort((a, b) => b.createdAt - a.createdAt);
  const known = new Map(books.map((book) => [book.id, book]));
  const found = new Map<string, BookNotes>();
  for (const note of notes) {
    const book = known.get(note.bookId);
    if (!book || (bookId && note.bookId !== bookId)) continue;
    const text = note.kind === "highlight" ? note.note : note.title;
    if (!includes(query, note.place.quote, text, book.title, book.author)) continue;
    const entry = found.get(book.id) ?? { book, notes: [] };
    entry.notes.push(note);
    found.set(book.id, entry);
  }
  return [...found.values()];
}

/** The number of cover colors in library.css. */
const colors = 7;

/** The same book has the same color on all devices. */
export function coverColor(title: string): number {
  let hash = 7;
  for (const letter of title) hash = (hash * 31 + (letter.codePointAt(0) ?? 0)) % 100_003;
  return hash % colors;
}

/** A short Chinese title stands on a vertical label, as on a thread-bound book. */
export function hasVerticalTitle(title: string): boolean {
  return title.length <= 10 && /^\p{Script=Han}[\p{Script=Han}·A-Z0-9]*$/u.test(title);
}
