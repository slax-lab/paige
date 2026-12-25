import { useMemo, useState } from "react";
import { call } from "../api";
import { useLanguage, useText } from "../ui/text";
import type { OpenBook } from "../ui/types";
import { useData } from "../ui/useData";
import { selectNotes } from "./select";
import { errorText, texts } from "./text";

const pageSize = 200;

const loadNotes = async () => {
  const [books, notes] = await Promise.all([call("library.list"), call("notes.list", {})]);
  return { books, notes };
};

export function Notes({ onOpen }: { onOpen: OpenBook }) {
  const text = useText(texts);
  const language = useLanguage();
  const { data, error, reload } = useData(loadNotes, ["book", "highlight", "bookmark"]);
  const [bookId, setBookId] = useState("");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(pageSize);
  const date = useMemo(
    () => new Intl.DateTimeFormat(language === "zh" ? "zh-CN" : "en", { year: "numeric", month: "short", day: "numeric" }),
    [language],
  );

  if (!data) {
    if (!error) return <p className="library-wait muted">{text.loading}</p>;
    return (
      <div className="library-empty">
        <p className="error">{errorText(text, error)}</p>
        <button type="button" onClick={reload}>
          {text.retry}
        </button>
      </div>
    );
  }

  const all = selectNotes(data.books, data.notes, "", "");
  if (all.length === 0) {
    return (
      <div className="library-empty">
        <h1>{text.notesEmptyTitle}</h1>
        <p className="muted">{text.notesEmpty}</p>
      </div>
    );
  }

  // The filter can point to a book that another device deleted.
  const known = all.some(({ book }) => book.id === bookId) ? bookId : "";
  const found = selectNotes(data.books, data.notes, known, query);
  let left = limit;
  const shown = found
    .map(({ book, notes }) => {
      const part = notes.slice(0, Math.max(0, left));
      left -= notes.length;
      return { book, notes: part, count: notes.length };
    })
    .filter(({ notes }) => notes.length > 0);

  return (
    <>
      <div className="library-tools">
        <input
          type="search"
          value={query}
          placeholder={text.notesSearch}
          aria-label={text.notesSearch}
          onChange={(event) => setQuery(event.target.value)}
        />
        <select value={known} aria-label={text.bookFilter} onChange={(event) => setBookId(event.target.value)}>
          <option value="">{text.allBooks}</option>
          {all.map(({ book }) => (
            <option key={book.id} value={book.id}>
              {book.title}
            </option>
          ))}
        </select>
      </div>
      {found.length === 0 && <p className="library-wait muted">{text.notesNoMatch}</p>}
      {shown.map(({ book, notes, count }) => (
        <section key={book.id} className="library-notes">
          <h2>
            {book.title} <span className="small muted">{text.noteCount(count)}</span>
          </h2>
          <ul>
            {notes.map((note) => (
              <li key={note.kind + note.id}>
                <button
                  type="button"
                  className="library-note"
                  data-color={note.kind === "highlight" ? note.color : "bookmark"}
                  onClick={() => onOpen(book.id, note.place)}
                >
                  {note.kind === "bookmark" && (
                    <span className="small muted">
                      {text.bookmark}
                      {note.title && ` · ${note.title}`}
                    </span>
                  )}
                  <q>{note.place.quote}</q>
                  {note.kind === "highlight" && note.note && <span className="library-note-text">{note.note}</span>}
                  <span className="small muted">{date.format(note.createdAt)}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
      {left < 0 && (
        <button type="button" onClick={() => setLimit(limit + pageSize)}>
          {text.more}
        </button>
      )}
    </>
  );
}
