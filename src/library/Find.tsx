import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { type CallError, call, on } from "../api";
import type { OnlineBook, Source } from "../commands";
import { ignoreComposition } from "../ui/Dialog";
import { useText } from "../ui/text";
import type { OpenBook } from "../ui/types";
import { useData } from "../ui/useData";
import { CatalogDialog } from "./CatalogDialog";
import { OnlineCover } from "./Cover";
import { forgetDownloads, isSame, startDownload, useDownloads } from "./downloads";
import { errorText, texts } from "./text";

const gutenberg = "gutenberg";

/** One step of the way through a catalog: a search, a folder, or the start page. */
interface Step {
  title?: string;
  query?: string;
  url?: string;
}

interface Result {
  items: OnlineBook[];
  next?: string;
}

interface Visit {
  query: string;
  steps: Step[];
  result?: Result;
}

/** The last page of each catalog. It lives here, so it stays when the user reads a book and comes back. */
const visits = new Map<string, Visit>();
let lastSource = gutenberg;
let watching = false;

function watch() {
  if (watching) return;
  watching = true;
  // The next account must not see the searches of this one.
  on("account.changed", ({ status }) => {
    if (status !== "signedOut") return;
    visits.clear();
    lastSource = gutenberg;
  });
}

export function Find({ onOpen }: { onOpen: OpenBook }) {
  const text = useText(texts);
  const sources = useData(() => call("sources.list"), ["source"]);
  const [sourceId, setSourceId] = useState(lastSource);
  const [dialog, setDialog] = useState<{ source?: Source }>();
  // A new address or password starts the catalog again.
  const [saves, setSaves] = useState(0);

  // A download can end during a visit to another page. The shelf shows a new book, and this page shows a failure.
  useEffect(() => {
    watch();
    forgetDownloads(({ book }) => !!book);
    return () => forgetDownloads(({ received }) => !received);
  }, []);

  const list = sources.data ?? [];
  const source = list.find(({ id }) => id === sourceId);
  const active = source?.id ?? gutenberg;
  const place = `${active} ${source?.url} ${saves}`;

  useEffect(() => {
    lastSource = sourceId;
  }, [sourceId]);

  return (
    <>
      <div className="library-groups" role="group" aria-label={text.source}>
        {[{ id: gutenberg, name: text.gutenberg }, ...list].map(({ id, name }) => (
          <button type="button" key={id} aria-pressed={id === active} onClick={() => setSourceId(id)}>
            {name}
          </button>
        ))}
        <button type="button" className="library-quiet" onClick={() => setDialog({})}>
          + {text.addCatalog}
        </button>
      </div>
      <Catalog
        key={place}
        place={place}
        sourceId={active}
        onOpen={onOpen}
        onEdit={source && (() => setDialog({ source }))}
      />
      {dialog && (
        <CatalogDialog
          source={dialog.source}
          onClose={() => setDialog(undefined)}
          onSaved={({ id }) => {
            visits.clear();
            setSourceId(id);
            setSaves(saves + 1);
          }}
        />
      )}
    </>
  );
}

function Catalog(props: { place: string; sourceId: string; onOpen: OpenBook; onEdit?: () => void }) {
  const { place, sourceId, onOpen, onEdit } = props;
  const text = useText(texts);
  const [last] = useState(() => visits.get(place));
  const [query, setQuery] = useState(last?.query ?? "");
  const [steps, setSteps] = useState<Step[]>(last?.steps ?? [{}]);
  const [result, setResult] = useState(last?.result);
  const [error, setError] = useState<CallError>();
  const [loading, setLoading] = useState(!last?.result);
  const run = useRef(0);
  const step = steps[steps.length - 1];

  const load = useCallback(
    async (args: { query?: string; url?: string }, before: OnlineBook[]) => {
      const current = ++run.current;
      setLoading(true);
      setError(undefined);
      try {
        const page = await call("sources.search", { sourceId, ...args });
        if (current === run.current) setResult({ items: [...before, ...page.items], next: page.next });
      } catch (reason) {
        if (current === run.current) setError(reason as CallError);
      } finally {
        if (current === run.current) setLoading(false);
      }
    },
    [sourceId],
  );

  useEffect(() => {
    visits.set(place, { query, steps, result });
  }, [place, query, steps, result]);

  useEffect(() => {
    if (last?.result && step === last.steps[last.steps.length - 1]) return setResult(last.result);
    setResult(undefined);
    void load({ query: step.query, url: step.url }, []);
    return () => {
      run.current++;
    };
  }, [load, step, last]);

  const search = (event: FormEvent) => {
    event.preventDefault();
    const words = query.trim();
    setSteps(words ? [{}, { query: words }] : [{}]);
  };

  const items = result?.items ?? [];
  const elsewhere = useDownloads().filter(({ item, book }) => !book && !items.some((other) => isSame(item, other)));
  const home = steps.length === 1;
  const title = step.title ?? (step.query ? text.results : sourceId === gutenberg ? text.popular : undefined);
  return (
    <>
      <form className="library-tools" role="search" onSubmit={search} onKeyDown={ignoreComposition}>
        <input
          type="search"
          value={query}
          placeholder={text.findSearch}
          aria-label={text.findSearch}
          onChange={(event) => setQuery(event.target.value)}
        />
        <button type="submit" className="primary">
          {text.findSubmit}
        </button>
        {onEdit && (
          <button type="button" onClick={onEdit}>
            {text.manageCatalog}
          </button>
        )}
      </form>
      {sourceId === gutenberg && <p className="small muted library-source-note">{text.gutenbergNote}</p>}
      {elsewhere.length > 0 && (
        <ul className="library-online" aria-label={text.downloads}>
          {elsewhere.map(({ item }) => (
            <OnlineItem key={`${item.sourceId} ${item.downloadUrl}`} item={item} onOpen={onOpen} />
          ))}
        </ul>
      )}
      {(title || !home) && (
        <div className="library-step">
          {!home && (
            <button type="button" onClick={() => setSteps(steps.slice(0, -1))}>
              ← {text.backTo}
            </button>
          )}
          {title && <h2>{title}</h2>}
        </div>
      )}
      <ul className="library-online">
        {items.map((item, index) => (
          // A catalog can list the same book two times.
          <OnlineItem
            key={index}
            item={item}
            onOpen={onOpen}
            onFolder={() => setSteps([...steps, { title: item.title, url: item.catalogUrl }])}
          />
        ))}
      </ul>
      {!loading && !error && items.length === 0 && (
        <p className="library-wait muted">{step.query ? text.findEmpty : text.catalogEmpty}</p>
      )}
      {loading && (
        <p className="library-wait muted" role="status">
          {text.loading}
        </p>
      )}
      {error && !loading && (
        <div className="library-failed">
          <p className="error" role="alert">
            {errorText(text, error)}
          </p>
          {error.code !== "noSearch" && (
            <button
              type="button"
              onClick={() => (result?.next ? load({ url: result.next }, items) : load({ query: step.query, url: step.url }, []))}
            >
              {text.retry}
            </button>
          )}
        </div>
      )}
      {!loading && !error && result?.next && (
        <button type="button" className="library-next" onClick={() => load({ url: result.next }, items)}>
          {text.nextPage}
        </button>
      )}
    </>
  );
}

function OnlineItem({ item, onOpen, onFolder }: { item: OnlineBook; onOpen: OpenBook; onFolder?: () => void }) {
  const text = useText(texts);
  const { received, error, book } = useDownloads().find((download) => isSame(download.item, item)) ?? {};
  const { sourceId, title, author, description, coverUrl, downloadUrl, catalogUrl } = item;

  if (catalogUrl && !downloadUrl && !author && !coverUrl) {
    return (
      <li>
        <button type="button" className="library-folder" onClick={onFolder}>
          <span>
            <strong>{title}</strong>
            {description && <span className="small muted library-clamp">{description}</span>}
          </span>
          <span aria-hidden="true">›</span>
        </button>
      </li>
    );
  }

  return (
    <li className="library-result">
      <OnlineCover sourceId={sourceId} title={title} author={author} url={coverUrl} />
      <div>
        <strong>{title}</strong>
        {author && <span className="muted">{author}</span>}
        {description && (
          <details>
            <summary className="small library-clamp">{description}</summary>
            <p className="small">{description}</p>
          </details>
        )}
        {error && (
          <p className="error small" role="alert">
            {errorText(text, error)}
          </p>
        )}
      </div>
      <div className="library-result-action">
        {received && downloadUrl ? (
          <>
            <span className="small" role="status">
              {text.downloading}
              <progress max={received.total || undefined} value={received.total ? received.received : undefined} />
            </span>
            <button type="button" aria-label={text.cancelDownload(title)} onClick={() => call("sources.cancel", { downloadUrl })}>
              {text.cancel}
            </button>
          </>
        ) : book ? (
          <button type="button" className="primary" onClick={() => onOpen(book.id)}>
            {text.read}
          </button>
        ) : downloadUrl ? (
          <button type="button" onClick={() => startDownload(item)}>
            {text.download}
          </button>
        ) : catalogUrl ? (
          <button type="button" onClick={onFolder}>
            {text.open}
          </button>
        ) : (
          <span className="small muted">{text.noEpub}</span>
        )}
      </div>
    </li>
  );
}
