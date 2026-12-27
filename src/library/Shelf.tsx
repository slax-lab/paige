import { type ReactNode, useEffect, useRef, useState } from "react";
import { call, resourceUrl } from "../api";
import type { Book, BookProgress, Group } from "../commands";
import { Dialog } from "../ui/Dialog";
import { isPhone } from "../ui/device";
import { useText } from "../ui/text";
import type { OpenBook } from "../ui/types";
import { percentOf, useBookProgress } from "../ui/useBookProgress";
import { useData } from "../ui/useData";
import { BookDialog } from "./BookDialog";
import { Cover } from "./Cover";
import { ConfirmDialog, DeleteBooks, GroupDialog, MoveBooks } from "./dialogs";
import { addFiles, clearImports, useImports } from "./imports";
import { type Filter, type Sort, selectBooks, sorts } from "./select";
import { errorText, texts } from "./text";

type Open =
  | { type: "details"; id: string }
  | { type: "delete" | "move"; books: Book[] }
  | { type: "newGroup" }
  | { type: "renameGroup" | "deleteGroup"; group: Group }
  | { type: "notReady"; book: Book };

const loadShelf = async () => {
  const [books, groups] = await Promise.all([call("library.list"), call("library.groups")]);
  return { books, groups };
};

export function Shelf({ onOpen, onFind }: { onOpen: OpenBook; onFind: () => void }) {
  const text = useText(texts);
  const { data, error, reload } = useData(loadShelf, ["book", "group", "progress", "cover"]);
  const progress = useBookProgress();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [sort, setSort] = useState<Sort>(() => {
    const saved = localStorage.getItem("library.sort") as Sort;
    return sorts.includes(saved) ? saved : "recent";
  });
  const [selected, setSelected] = useState<Set<string>>();
  const [open, setOpen] = useState<Open>();
  const input = useRef<HTMLInputElement>(null);
  const chooseFiles = () => input.current?.click();
  // A phone gets files from a share. src/library/imports.ts opens them.
  const phone = isPhone();

  if (!data) {
    if (!error) return <p className="library-wait muted">{text.loading}</p>;
    return (
      <div className="library-empty">
        <p className="error">{text.loadFailed}</p>
        <button type="button" onClick={reload}>
          {text.retry}
        </button>
      </div>
    );
  }

  const { books, groups } = data;
  const group = groups.find(({ id }) => id === filter);
  // Another device can delete the group while it is open here.
  const visible = selectBooks(books, group || filter === "none" ? filter : "all", query, sort);
  const chosen = books.filter(({ id }) => selected?.has(id));
  const close = () => setOpen(undefined);

  const activate = (book: Book) => {
    if (selected) {
      const next = new Set(selected);
      if (!next.delete(book.id)) next.add(book.id);
      setSelected(next);
    } else if (book.ready) onOpen(book.id);
    else setOpen({ type: "notReady", book });
  };

  return (
    <DropTarget label={text.dropHere}>
      {!phone && (
        <input
          ref={input}
          type="file"
          multiple
          hidden
          accept=".epub,application/epub+zip"
          aria-label={text.importHint}
          onChange={(event) => {
            addFiles(event.target.files ?? []);
            event.target.value = "";
          }}
        />
      )}
      <ImportPanel />

      {books.length === 0 ? (
        <div className="library-empty">
          <h1>{text.emptyTitle}</h1>
          <p className="muted">{phone ? text.emptyTextPhone : text.emptyText}</p>
          <div className="library-actions">
            {!phone && (
              <button type="button" className="primary" onClick={chooseFiles}>
                {text.emptyImport}
              </button>
            )}
            <button type="button" className={phone ? "primary" : undefined} onClick={onFind}>
              {text.emptyFind}
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="library-tools">
            <input
              type="search"
              value={query}
              placeholder={text.search}
              aria-label={text.search}
              onChange={(event) => setQuery(event.target.value)}
            />
            <select
              value={sort}
              aria-label={text.sortLabel}
              onChange={(event) => {
                setSort(event.target.value as Sort);
                localStorage.setItem("library.sort", event.target.value);
              }}
            >
              {sorts.map((name) => (
                <option key={name} value={name}>
                  {text.sorts[name]}
                </option>
              ))}
            </select>
            <button type="button" onClick={() => setSelected(selected ? undefined : new Set())}>
              {selected ? text.cancel : text.select}
            </button>
            {!phone && (
              <button type="button" className="primary" title={text.importHint} onClick={chooseFiles}>
                {text.import}
              </button>
            )}
          </div>

          <div className="library-groups">
            {groups.length > 0 &&
              [{ id: "all", name: text.all }, ...groups, { id: "none", name: text.ungrouped }].map(({ id, name }) => (
                <button
                  type="button"
                  key={id}
                  aria-pressed={id === (group?.id ?? (filter === "none" ? "none" : "all"))}
                  onClick={() => setFilter(id)}
                >
                  {name}
                </button>
              ))}
            <button type="button" className="library-quiet" onClick={() => setOpen({ type: "newGroup" })}>
              + {text.newGroup}
            </button>
          </div>
          {group && (
            <div className="library-group-tools">
              <button type="button" className="library-quiet" onClick={() => setOpen({ type: "renameGroup", group })}>
                {text.renameGroup}
              </button>
              <button type="button" className="library-quiet" onClick={() => setOpen({ type: "deleteGroup", group })}>
                {text.deleteGroup}
              </button>
            </div>
          )}

          {visible.length === 0 && (
            <p className="library-wait muted">{query.trim() ? text.noMatch : text.emptyGroup}</p>
          )}
          <ul className="library-grid">
            {visible.map((book) => (
              <BookCard
                key={book.id}
                book={book}
                download={progress?.download}
                selected={selected?.has(book.id)}
                onActivate={() => activate(book)}
                onDetails={() => setOpen({ type: "details", id: book.id })}
              />
            ))}
          </ul>

          {selected && (
            <div className="library-selection" role="group" aria-label={text.select}>
              <span>{text.selected(chosen.length)}</span>
              <button type="button" onClick={() => setSelected(new Set(visible.map(({ id }) => id)))}>
                {text.selectAll}
              </button>
              <button type="button" disabled={!chosen.length} onClick={() => setOpen({ type: "move", books: chosen })}>
                {text.move}
              </button>
              <button
                type="button"
                className="danger"
                disabled={!chosen.length}
                onClick={() => setOpen({ type: "delete", books: chosen })}
              >
                {text.delete}
              </button>
            </div>
          )}
        </>
      )}

      {open?.type === "details" && (
        <BookDialog
          book={books.find(({ id }) => id === open.id)}
          groups={groups}
          onClose={close}
          onDelete={(book) => setOpen({ type: "delete", books: [book] })}
        />
      )}
      {open?.type === "delete" && (
        <DeleteBooks
          books={open.books}
          onClose={close}
          onDone={() => {
            close();
            setSelected(undefined);
          }}
        />
      )}
      {open?.type === "move" && (
        <MoveBooks
          books={open.books}
          groups={groups}
          onClose={close}
          onDone={() => {
            close();
            setSelected(undefined);
          }}
        />
      )}
      {open?.type === "newGroup" && <GroupDialog onClose={close} onDone={(saved) => setFilter(saved.id)} />}
      {open?.type === "renameGroup" && <GroupDialog group={open.group} onClose={close} />}
      {open?.type === "deleteGroup" && (
        <ConfirmDialog
          title={text.deleteGroupTitle(open.group.name)}
          action={text.deleteGroup}
          onClose={close}
          onConfirm={() => call("library.deleteGroup", { id: open.group.id })}
        >
          <p>{text.deleteGroupText}</p>
        </ConfirmDialog>
      )}
      {open?.type === "notReady" && (
        <Dialog title={open.book.title} onClose={close}>
          <p>{text.notReadyText}</p>
          <div className="library-actions">
            <button type="button" className="primary" onClick={close}>
              {text.gotIt}
            </button>
          </div>
        </Dialog>
      )}
    </DropTarget>
  );
}

function waitText(text: (typeof texts)["zh"], book: Book, download: BookProgress["download"]) {
  if (download?.bookId !== book.id) return download?.active ? text.queued : text.notReady;
  return (download.active ? text.arriving : text.arrivalPaused)(percentOf(download));
}

function BookCard(props: {
  book: Book;
  download: BookProgress["download"];
  selected?: boolean;
  onActivate: () => void;
  onDetails: () => void;
}) {
  const text = useText(texts);
  const { book, selected } = props;
  // A book that is open for the first time shows 1 %, not 0 %.
  const percent = book.progress > 0 ? Math.max(1, Math.floor(book.progress * 100)) : 0;
  const state = !book.ready ? waitText(text, book, props.download) : percent > 0 ? text.progress(percent) : "";
  return (
    <li className="library-book" data-ready={book.ready}>
      <button type="button" className="library-book-open" aria-pressed={selected} onClick={props.onActivate}>
        <span className="library-book-cover">
          <Cover title={book.title} author={book.author} src={book.cover && resourceUrl(book.id, book.cover)} />
          {book.pinnedAt !== undefined && (
            <span className="library-pin" role="img" aria-label={text.pinned}>
              <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
                <path d="M7 3h10v2l-2 1v5l3 3v2h-5v5l-1 1-1-1v-5H6v-2l3-3V6L7 5z" />
              </svg>
            </span>
          )}
          {selected !== undefined && <span className="library-check" aria-hidden="true" />}
        </span>
        <span className="library-book-title">{book.title}</span>
        {book.author && <span className="library-book-author">{book.author}</span>}
      </button>
      {selected === undefined && (
        <button type="button" className="library-more" aria-label={text.details(book.title)} onClick={props.onDetails}>
          <span aria-hidden="true">···</span>
        </button>
      )}
      {state && (
        <div className="library-book-foot">
          {state}
          {book.ready && percent > 0 && (
            <span className="library-progress">
              <span style={{ width: `${percent}%` }} />
            </span>
          )}
        </div>
      )}
    </li>
  );
}

function ImportPanel() {
  const text = useText(texts);
  const state = useImports();
  const { total, finished, current, known, failed } = state;
  const added = total - known - failed.length;
  const done = total > 0 && finished === total;

  useEffect(() => {
    if (!done || failed.length > 0) return;
    const timer = setTimeout(clearImports, 4000);
    return () => clearTimeout(timer);
  }, [done, failed.length, total]);

  if (total === 0) return null;
  return (
    <div className="library-import" role="status">
      {!done && (
        <>
          <p>{text.importing(Math.min(finished + 1, total), total, current ?? "")}</p>
          <progress max={total} value={finished} />
        </>
      )}
      {done && added > 0 && <p>{text.imported(added)}</p>}
      {done && known > 0 && <p>{text.alreadyThere(known)}</p>}
      {failed.length > 0 && (
        <>
          <p className="error">{text.importFailed(failed.length)}</p>
          <ul>
            {failed.map((file) => (
              <li key={file.id}>
                <strong>{file.name}</strong> {errorText(text, file)}
              </li>
            ))}
          </ul>
          {done && (
            <button type="button" onClick={clearImports}>
              {text.gotIt}
            </button>
          )}
        </>
      )}
    </div>
  );
}

/** Shows that the page takes files. `imports.ts` receives the drop. */
function DropTarget({ label, children }: { label: string; children: ReactNode }) {
  const [over, setOver] = useState(false);

  useEffect(() => {
    // `dragover` repeats while the files are above the window, so its absence means that they left.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const enter = (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      setOver(true);
      clearTimeout(timer);
      timer = setTimeout(() => setOver(false), 600);
    };
    const leave = () => {
      clearTimeout(timer);
      setOver(false);
    };
    window.addEventListener("dragover", enter);
    window.addEventListener("drop", leave);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("dragover", enter);
      window.removeEventListener("drop", leave);
    };
  }, []);

  return (
    <>
      {children}
      {over && <div className="library-drop">{label}</div>}
    </>
  );
}
