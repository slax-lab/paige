import type { Book, Bookmark, DeletedBook, Highlight } from "../commands";

export type Sort = "recent" | "added" | "title" | "author";
export const sorts: Sort[] = ["recent", "added", "title", "author"];

/** A group ID, all books, or the books without a group. */
export type Filter = "all" | "none" | (string & {});

const collator = new Intl.Collator(["zh-CN", "en"], { numeric: true });

function includes(query: string, ...texts: (string | undefined)[]): boolean {
  const all = texts.join("\n").toLocaleLowerCase();
  // Each word must be there, in any order.
  return query
    .toLocaleLowerCase()
    .split(/\s+/)
    .every((word) => all.includes(word));
}

const compare: Record<Sort, (a: Book, b: Book) => number> = {
  // A new book is as recent as a book that the user has just read.
  recent: (a, b) => Math.max(b.openedAt ?? 0, b.addedAt) - Math.max(a.openedAt ?? 0, a.addedAt),
  added: (a, b) => b.addedAt - a.addedAt,
  title: (a, b) => collator.compare(a.title, b.title),
  // Books without an author are last.
  author: (a, b) => Number(!a.author) - Number(!b.author) || collator.compare(a.author, b.author),
};

export function selectBooks(books: Book[], filter: Filter, query: string, sort: Sort): Book[] {
  return books
    .filter((book) => filter === "all" || (filter === "none" ? !book.groupId : book.groupId === filter))
    .filter((book) => includes(query, book.title, book.author))
    // Pinned books are first in each order, the newest pin at the front.
    .sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0) || compare[sort](a, b) || collator.compare(a.title, b.title));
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
