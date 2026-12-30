import { useMemo, useState } from "react";
import { call } from "../api";
import { Menu } from "../ui/Menu";
import { useLanguage, useText } from "../ui/text";
import type { OpenBook } from "../ui/types";
import { useData } from "../ui/useData";
import { DeleteRecords } from "./dialogs";
import { type Note, type NotedBook, selectNotes } from "./select";
import { errorText, texts } from "./text";

const pageSize = 200;

const loadNotes = async () => {
  const [shelf, deleted, notes] = await Promise.all([
    call("library.list"),
    call("library.deleted"),
    call("notes.list", {}),
  ]);
  const books: NotedBook[] = [...shelf, ...deleted.map((book) => ({ ...book, deleted: true }))];
  return { books, notes };
};

export function Notes({ onOpen }: { onOpen: OpenBook }) {
  const text = useText(texts);
  const language = useLanguage();
  const { data, error, reload } = useData(loadNotes, ["book", "deletedBook", "highlight", "bookmark"]);
  const [bookId, setBookId] = useState("");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(pageSize);
  const [deleting, setDeleting] = useState<NotedBook>();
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

  // The filter can point to a book whose notes are gone.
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
        <div className="menu-field">
          <Menu
            label={text.bookFilter}
            value={all.find(({ book }) => book.id === known)?.book.title ?? text.allBooks}
            groups={[
              [{ id: "", title: text.allBooks }, ...all.map(({ book }) => book)].map(({ id, title }) => ({
                key: id,
                label: title,
                checked: id === known,
                onSelect: () => setBookId(id),
              })),
            ]}
          />
        </div>
      </div>
      {found.length === 0 && <p className="library-wait muted">{text.notesNoMatch}</p>}
      {shown.map(({ book, notes, count }) => (
        <section key={book.id} className="library-notes">
          <h2>
            {book.title} <span className="small muted">{text.noteCount(count)}</span>
          </h2>
          {book.deleted && (
            <div className="library-notes-deleted">
              <p className="small muted">{text.bookDeleted}</p>
              <button type="button" className="plain danger" onClick={() => setDeleting(book)}>
                {text.deleteRecords}
              </button>
            </div>
          )}
          <ul>
            {notes.map((note) => (
              <li key={note.kind + note.id}>
                {book.deleted ? (
                  <div className="library-note" data-kind={note.kind}>
                    <NoteText note={note} date={date} />
                  </div>
                ) : (
                  <button
                    type="button"
                    className="library-note"
                    data-kind={note.kind}
                    onClick={() => onOpen(book.id, note.place)}
                  >
                    <NoteText note={note} date={date} />
                  </button>
                )}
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
      {/* The book can come back from another device while the dialog is open. */}
      {deleting && data.books.some((book) => book.deleted && book.id === deleting.id) && (
        <DeleteRecords book={deleting} onClose={() => setDeleting(undefined)} />
      )}
    </>
  );
}

function NoteText({ note, date }: { note: Note; date: Intl.DateTimeFormat }) {
  const text = useText(texts);
  return (
    <>
      {note.kind === "bookmark" && (
        <span className="small muted">
          {text.bookmark}
          {note.title && ` · ${note.title}`}
        </span>
      )}
      <q>{note.place.quote}</q>
      {note.kind === "highlight" && note.note && <span className="library-note-text">{note.note}</span>}
      <span className="small muted">{date.format(note.createdAt)}</span>
    </>
  );
}
