import { type MouseEvent, type PointerEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { call, smallCoverUrl } from "../api";
import type { Book, BookProgress } from "../commands";
import { Dialog } from "../ui/Dialog";
import { isPhone } from "../ui/device";
import { useText } from "../ui/text";
import type { OpenBook } from "../ui/types";
import { percentOf, useBookProgress } from "../ui/useBookProgress";
import { useData } from "../ui/useData";
import { BookDialog } from "./BookDialog";
import { Cover } from "./Cover";
import { DeleteBooks } from "./dialogs";
import { addFiles, clearImports, useImports } from "./imports";
import { selectBooks } from "./select";
import { errorText, texts } from "./text";

type Open =
  | { type: "details"; id: string }
  | { type: "delete"; books: Book[] }
  | { type: "problem"; message: string };

const MAX_PINS = 5;
/** A finger that stays on a cover for this time selects the book. */
const HOLD_TIME = 500;

const icons = {
  pin: "M5 4h14M12 20V8M7 13l5-5 5 5",
  unpin: "M5 20h14M12 4v12M7 11l5 5 5-5",
  details: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18M12 11v5M12 8v.01",
  delete: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13",
};

export function Shelf({ onOpen, onFind }: { onOpen: OpenBook; onFind: () => void }) {
  const text = useText(texts);
  const { data: books, error, reload } = useData(() => call("library.list"), ["book", "progress", "cover"]);
  const progress = useBookProgress();
  const [query, setQuery] = useState("");
  /** A phone shows the field only during a search. */
  const [searching, setSearching] = useState(false);
  const [selected, setSelected] = useState<Set<string>>();
  const [open, setOpen] = useState<Open>();
  const input = useRef<HTMLInputElement>(null);
  const chooseFiles = () => input.current?.click();
  // A phone gets files from a share. src/library/imports.ts opens them.
  const phone = isPhone();

  const endSearch = () => {
    setSearching(false);
    setQuery("");
  };
  const selecting = selected !== undefined;
  // The back button of Android. src/App.tsx closes an open dialog, and it can get the event before or after this.
  useLayoutEffect(() => {
    if (!searching && !selecting) return;
    const back = (event: Event) => {
      if (event.defaultPrevented || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      if (selecting) setSelected(undefined);
      else endSearch();
    };
    window.addEventListener("paige:back", back);
    return () => window.removeEventListener("paige:back", back);
  }, [searching, selecting]);

  if (!books) {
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

  const visible = selectBooks(books, query);
  const chosen = books.filter(({ id }) => selected?.has(id));
  const close = () => setOpen(undefined);

  const activate = (book: Book) => {
    if (selected) {
      const next = new Set(selected);
      if (!next.delete(book.id)) next.add(book.id);
      setSelected(next);
    } else onOpen(book.id);
  };

  const canUnpin = chosen.length > 0 && chosen.every(({ pinnedAt }) => pinnedAt !== undefined);
  const changePins = async () => {
    const changed = chosen.filter(({ pinnedAt }) => canUnpin || pinnedAt === undefined);
    const count = books.filter(({ pinnedAt }) => pinnedAt !== undefined).length;
    if (!canUnpin && count + changed.length > MAX_PINS) return setOpen({ type: "problem", message: text.pinLimit });
    setSelected(undefined);
    try {
      // The newest pin is the first book, so the order on the shelf stays.
      const ids = visible.filter((book) => changed.includes(book)).map(({ id }) => id);
      for (const id of ids.reverse()) await call("library.update", { id, pinned: !canUnpin });
    } catch (reason) {
      setOpen({ type: "problem", message: errorText(text, reason) });
    }
  };
  const actions = [
    { name: canUnpin ? "unpin" : "pin", label: canUnpin ? text.unpin : text.pinBook, isOff: !chosen.length, run: changePins },
    {
      name: "details",
      label: text.detailsTitle,
      isOff: chosen.length !== 1,
      run: () => {
        setOpen({ type: "details", id: chosen[0].id });
        setSelected(undefined);
      },
    },
    { name: "delete", label: text.delete, isOff: !chosen.length, run: () => setOpen({ type: "delete", books: chosen }) },
  ] as const;

  const search = (
    <input
      type="search"
      value={query}
      placeholder={text.search}
      aria-label={text.search}
      // The user just asked for the field.
      autoFocus={phone}
      onChange={(event) => setQuery(event.target.value)}
    />
  );
  const selectAll = (
    <button type="button" onClick={() => setSelected(new Set(visible.map(({ id }) => id)))}>
      {text.selectAll}
    </button>
  );
  const select = (
    <button type="button" onClick={() => setSelected(selected ? undefined : new Set())}>
      {selected ? text.cancel : text.select}
    </button>
  );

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
          {!phone ? (
            <div className="library-tools">
              {search}
              {select}
              <button type="button" className="primary" title={text.importHint} onClick={chooseFiles}>
                {text.import}
              </button>
            </div>
          ) : searching ? (
            <div className="library-search" inert={selecting}>
              {search}
              <button type="button" onClick={endSearch}>
                {text.cancel}
              </button>
            </div>
          ) : selecting ? null : (
            <div className="library-phone-tools">
              {select}
              <button type="button" aria-label={text.search} onClick={() => setSearching(true)}>
              <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                <circle cx="11" cy="11" r="6.5" />
                <path d="m16 16 4.5 4.5" />
              </svg>
              </button>
            </div>
          )}
          {phone && selected && (
            <div className="library-selecting">
              {selectAll}
              <strong role="status">{text.selected(chosen.length)}</strong>
              {select}
            </div>
          )}

          {visible.length === 0 && (
            <p className="library-wait muted">{text.noMatch}</p>
          )}
          <ul className="library-grid">
            {visible.map((book) => (
              <BookCard
                key={book.id}
                book={book}
                download={progress?.download}
                // A computer has all books, so a mark on each of them says nothing.
                showReady={phone}
                onHold={phone && !selected ? () => setSelected(new Set([book.id])) : undefined}
                selected={selected?.has(book.id)}
                onActivate={() => activate(book)}
                onDetails={phone ? undefined : () => setOpen({ type: "details", id: book.id })}
              />
            ))}
          </ul>

          {selected && (
            <div className={phone ? "library-phone-actions" : "library-selection"} role="group" aria-label={text.select}>
              {!phone && (
                <>
                  <span>{text.selected(chosen.length)}</span>
                  {selectAll}
                </>
              )}
              {actions.map(({ name, label, isOff, run }) => (
                <button type="button" key={name} className={name === "delete" ? "danger" : undefined} disabled={isOff} onClick={run}>
                  {phone && (
                    <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d={icons[name]} />
                    </svg>
                  )}
                  {label}
                </button>
              ))}
            </div>
          )}
        </>
      )}

      {open?.type === "details" && (
        <BookDialog
          book={books.find(({ id }) => id === open.id)}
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
      {open?.type === "problem" && (
        <Dialog title={text.pinBook} onClose={close}>
          <p role="alert">{open.message}</p>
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

/** Calls `onHold` when a finger stays on the element, and `onClick` after a short touch. */
function useHold(onHold?: () => void) {
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const start = useRef({ x: 0, y: 0 });
  /** The touch already did its work, so the click at its end does nothing. */
  const held = useRef(false);
  useEffect(() => () => clearTimeout(timer.current), []);
  const stop = () => clearTimeout(timer.current);
  const fire = () => {
    stop();
    if (held.current) return;
    held.current = true;
    onHold?.();
  };
  const end = () => {
    stop();
    setTimeout(() => (held.current = false), 50);
  };
  return (onClick: () => void) => ({
    onClick: () => !held.current && onClick(),
    onPointerDown: ({ clientX, clientY }: PointerEvent) => {
      stop();
      held.current = false;
      start.current = { x: clientX, y: clientY };
      if (onHold) timer.current = setTimeout(fire, HOLD_TIME);
    },
    onPointerMove: ({ clientX, clientY }: PointerEvent) => {
      if (Math.hypot(clientX - start.current.x, clientY - start.current.y) > 10) stop();
    },
    onPointerUp: end,
    onPointerCancel: end,
    // Android sends this for a held finger, sometimes before the timer.
    onContextMenu: (event: MouseEvent) => {
      if (!onHold && !held.current) return;
      event.preventDefault();
      fire();
    },
  });
}

function BookCard(props: {
  book: Book;
  download: BookProgress["download"];
  showReady: boolean;
  selected?: boolean;
  onActivate: () => void;
  onHold?: () => void;
  /** Not set on a phone. The user holds the cover there. */
  onDetails?: () => void;
}) {
  const text = useText(texts);
  const { book, selected } = props;
  const hold = useHold(props.onHold);
  // A book that is open for the first time shows 1 %, not 0 %.
  const percent = book.progress > 0 ? Math.max(1, Math.floor(book.progress * 100)) : 0;
  const state = book.coming ? waitText(text, book, props.download) : percent > 0 ? text.progress(percent) : "";
  return (
    <li className="library-book" data-coming={book.coming}>
      <button type="button" className="library-book-open" aria-pressed={selected} {...hold(props.onActivate)}>
        <span className="library-book-cover">
          <Cover title={book.title} author={book.author} src={book.cover && smallCoverUrl(book.id, book.cover)} />
          {book.pinnedAt !== undefined && (
            <span className="library-pin" role="img" aria-label={text.pinned}>
              <svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                <path d="M2 1.5h8M6 11V4M3 6.8l3-3 3 3" />
              </svg>
            </span>
          )}
          {selected !== undefined && <span className="library-check" aria-hidden="true" />}
        </span>
        <span className="library-book-title">
          {props.showReady && book.ready && (
            <svg className="library-here" viewBox="0 0 12 12" width="12" height="12" role="img" aria-label={text.downloaded}>
              <circle cx="6" cy="6" r="6" />
              <path d="M3.4 6.2 5.3 8l3.4-3.8" />
            </svg>
          )}
          {book.title}
        </span>
        {book.author && <span className="library-book-author">{book.author}</span>}
      </button>
      {selected === undefined && props.onDetails && (
        <button type="button" className="library-more" aria-label={text.details(book.title)} onClick={props.onDetails}>
          <span aria-hidden="true">···</span>
        </button>
      )}
      {state && (
        <div className="library-book-foot">
          {state}
          {!book.coming && percent > 0 && (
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
