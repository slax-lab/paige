import { type FormEvent, useEffect, useState } from "react";
import { call, resourceUrl } from "../api";
import type { Book, BookInfo, Group } from "../commands";
import { Dialog, ignoreComposition } from "../ui/Dialog";
import { useText } from "../ui/text";
import { Cover, OnlineCover } from "./Cover";
import { useAction } from "./dialogs";
import { texts } from "./text";

interface Props {
  /** Not set if another device deleted the book. */
  book?: Book;
  groups: Group[];
  onClose: () => void;
  onDelete: (book: Book) => void;
}

export function BookDialog({ book, onClose, ...rest }: Props) {
  useEffect(() => {
    if (!book) onClose();
  }, [book, onClose]);
  return book ? <Details key={book.id} book={book} onClose={onClose} {...rest} /> : null;
}

function Details({ book, groups, onClose, onDelete }: Props & { book: Book }) {
  const text = useText(texts);
  const [title, setTitle] = useState(book.title);
  const [author, setAuthor] = useState(book.author);
  const [description, setDescription] = useState(book.description ?? "");
  const [groupId, setGroupId] = useState(book.groupId ?? "");
  const [pinned, setPinned] = useState(book.pinnedAt !== undefined);
  const [found, setFound] = useState<BookInfo[]>();
  const [info, setInfo] = useState<BookInfo>();
  const { busy, error, run } = useAction();

  const save = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      await call("library.update", {
        id: book.id,
        title,
        author,
        description,
        groupId: groupId || null,
        // Only a change counts, because another device can change the pins while this is open.
        pinned: pinned === (book.pinnedAt !== undefined) ? undefined : pinned,
      });
      onClose();
    });
  };

  const message = error && (
    <p className="error" role="alert">
      {error}
    </p>
  );

  if (info) {
    return (
      <Dialog title={text.replaceTitle} onClose={onClose}>
        <ApplyInfo
          book={book}
          info={info}
          onBack={() => setInfo(undefined)}
          onDone={(next) => {
            setTitle(next.title);
            setAuthor(next.author);
            setDescription(next.description ?? "");
            setInfo(undefined);
            setFound(undefined);
          }}
        />
      </Dialog>
    );
  }

  if (found) {
    return (
      <Dialog title={text.lookupTitle} onClose={onClose}>
        {found.length === 0 && <p>{text.lookupEmpty}</p>}
        <ul className="library-found">
          {found.map((item, index) => (
            // The service can return two equal entries.
            <li key={index}>
              <button type="button" onClick={() => setInfo(item)}>
                <OnlineCover sourceId="openLibrary" title={item.title} author={item.author} url={item.coverUrl} />
                <span>
                  <strong>{item.title}</strong>
                  <span className="muted">
                    {[item.author, item.year !== undefined && text.year(item.year)].filter(Boolean).join(" · ")}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
        <div className="library-actions">
          <button type="button" onClick={() => setFound(undefined)}>
            {text.lookupBack}
          </button>
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog title={text.detailsTitle} onClose={onClose}>
      <form onSubmit={save} onKeyDown={ignoreComposition}>
        <div className="library-details">
          <Cover title={book.title} author={book.author} src={book.cover && resourceUrl(book.id, book.cover)} />
          <div>
            <label>
              {text.title}
              <input value={title} onChange={(event) => setTitle(event.target.value)} />
            </label>
            <label>
              {text.author}
              <input value={author} onChange={(event) => setAuthor(event.target.value)} />
            </label>
            {groups.length > 0 && (
              <label>
                {text.group}
                <select value={groupId} onChange={(event) => setGroupId(event.target.value)}>
                  <option value="">{text.ungrouped}</option>
                  {groups.map((group) => (
                    <option key={group.id} value={group.id}>
                      {group.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="library-checkbox">
              <input type="checkbox" checked={pinned} onChange={(event) => setPinned(event.target.checked)} />
              {text.pin}
            </label>
          </div>
        </div>
        <label>
          {text.description}
          <textarea rows={5} value={description} onChange={(event) => setDescription(event.target.value)} />
        </label>
        <div className="library-lookup">
          <button
            type="button"
            disabled={busy || !title.trim()}
            onClick={() => run(async () => setFound(await call("sources.lookup", { title, author })))}
          >
            {text.lookup}
          </button>
          <span className="small muted">{text.lookupHint}</span>
        </div>
        {message}
        <div className="library-actions">
          <button type="button" className="plain danger library-left" onClick={() => onDelete(book)}>
            {text.delete}
          </button>
          <button type="button" onClick={onClose}>
            {text.cancel}
          </button>
          <button type="submit" className="primary" disabled={busy || !title.trim()}>
            {text.save}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

const parts = ["names", "cover", "description"] as const;

function ApplyInfo(props: { book: Book; info: BookInfo; onBack: () => void; onDone: (book: Book) => void }) {
  const text = useText(texts);
  const { book, info, onBack, onDone } = props;
  const { busy, error, run } = useAction();
  const known = { names: true, cover: !!info.coverUrl, description: !!info.description };
  // The user can have corrected the names, so only the missing parts are on at the start.
  const [use, setUse] = useState({ names: false, cover: known.cover, description: known.description && !book.description });
  const nothing = !parts.some((part) => use[part]);

  const apply = () =>
    run(async () => {
      const names = use.names ? info : book;
      const next = await call("sources.applyInfo", {
        bookId: book.id,
        info: {
          title: names.title,
          author: names.author,
          description: use.description ? info.description : undefined,
          coverUrl: use.cover ? info.coverUrl : undefined,
        },
      });
      onDone(next);
    });

  return (
    <>
      <div className="library-details">
        <OnlineCover sourceId="openLibrary" title={info.title} author={info.author} url={info.coverUrl} />
        <div className="library-replace">
          {parts
            .filter((part) => known[part])
            .map((part) => (
              <label key={part}>
                <input
                  type="checkbox"
                  checked={use[part]}
                  onChange={(event) => setUse({ ...use, [part]: event.target.checked })}
                />
                <span>
                  {text.replace[part]}
                  {part === "names" && (
                    <span className="small muted">{[info.title, info.author].filter(Boolean).join(" · ")}</span>
                  )}
                  {part === "description" && <span className="small muted library-clamp">{info.description}</span>}
                </span>
              </label>
            ))}
        </div>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="library-actions">
        <button type="button" onClick={onBack}>
          {text.lookupBack}
        </button>
        <button type="button" className="primary" disabled={busy || nothing} onClick={apply}>
          {text.apply}
        </button>
      </div>
    </>
  );
}
