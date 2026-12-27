import { type ReactNode, useState } from "react";
import { call } from "../api";
import type { Book, DeletedBook } from "../commands";
import { Dialog } from "../ui/Dialog";
import { useText } from "../ui/text";
import { errorText, texts } from "./text";

/** Runs one action at a time and keeps its error. */
export function useAction() {
  const text = useText(texts);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const run = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await action();
    } catch (reason) {
      setError(errorText(text, reason));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

export function ConfirmDialog(props: {
  title: string;
  action: string;
  children: ReactNode;
  onConfirm: () => Promise<unknown>;
  onClose: () => void;
}) {
  const text = useText(texts);
  const { busy, error, run } = useAction();
  return (
    <Dialog title={props.title} onClose={props.onClose}>
      {props.children}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="library-actions">
        <button type="button" onClick={props.onClose}>
          {text.cancel}
        </button>
        <button
          type="button"
          className="danger"
          disabled={busy}
          onClick={() =>
            run(async () => {
              await props.onConfirm();
              props.onClose();
            })
          }
        >
          {props.action}
        </button>
      </div>
    </Dialog>
  );
}

export function DeleteBooks({ books, onClose, onDone }: { books: Book[]; onClose: () => void; onDone: () => void }) {
  const text = useText(texts);
  const [everything, setEverything] = useState(false);
  return (
    <ConfirmDialog
      title={text.deleteTitle(books.length, books[0].title)}
      action={everything ? text.deleteConfirm : text.delete}
      onClose={onClose}
      onConfirm={async () => {
        await call("library.delete", { ids: books.map(({ id }) => id), everything });
        onDone();
      }}
    >
      {books.length > 1 && <p className="library-delete-names">{books.map(({ title }) => title).join(" · ")}</p>}
      <p>{text.deleteText}</p>
      <p>{everything ? text.deleteGone : text.deleteKept}</p>
      <RecordList />
      <p className="muted">{everything ? text.deleteForever : text.deleteReturn}</p>
      <label className="library-checkbox">
        <input type="checkbox" checked={everything} onChange={(event) => setEverything(event.target.checked)} />
        {text.deleteEverything}
      </label>
    </ConfirmDialog>
  );
}

/** Deletes what a deleted book left. */
export function DeleteRecords({ book, onClose }: { book: DeletedBook; onClose: () => void }) {
  const text = useText(texts);
  return (
    <ConfirmDialog
      title={text.deleteRecordsTitle(book.title)}
      action={text.deleteConfirm}
      onClose={onClose}
      onConfirm={() => call("library.delete", { ids: [book.id], everything: true })}
    >
      <p>{text.deleteRecordsText}</p>
      <RecordList />
    </ConfirmDialog>
  );
}

function RecordList() {
  const text = useText(texts);
  return (
    <ul className="library-delete-items">
      {text.recordItems.map((item) => (
        <li key={item}>{item}</li>
      ))}
    </ul>
  );
}
