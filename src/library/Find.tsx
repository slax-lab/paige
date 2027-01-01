import { type FormEvent, useEffect, useState } from "react";
import { call } from "../api";
import type { OnlineBook, Source } from "../commands";
import { apiName, isApi, providerOf } from "../learn/providers";
import { errorText as aiErrorText, texts as aiTexts } from "../learn/text";
import { ignoreComposition } from "../ui/Dialog";
import { LoadMore } from "../ui/LoadMore";
import { useText } from "../ui/text";
import type { OpenBook } from "../ui/types";
import { useData } from "../ui/useData";
import { OnlineCover } from "./Cover";
import { forgetDownloads, isSame, startDownload, useDownloads } from "./downloads";
import { type Page, type Request, forgetSearch, gutenberg, keyOf, loadPage, stopWebSearch, usePages, web } from "./pages";
import { errorText, texts } from "./text";

/** One step of the way: a search in all sources, or a folder of a catalog. No step is the start page. */
type Step = { query: string } | { title: string; request: Request };

/** The last search. It lives here, so it stays when the user reads a book and comes back. */
let last: { query: string; steps: Step[] } = { query: "", steps: [] };

const host = (address: string) => new URL(address).host;

export function Find({ onOpen }: { onOpen: OpenBook }) {
  const text = useText(texts);
  const sources = useData(() => call("sources.list"), ["source"]);
  const [query, setQuery] = useState(last.query);
  const [steps, setSteps] = useState(last.steps);
  const pages = usePages();
  const downloads = useDownloads();

  // A download can end during a visit to another page. The shelf shows a new book, and this page shows a failure.
  useEffect(() => {
    forgetDownloads(({ book }) => !!book);
    return () => forgetDownloads(({ received }) => !received);
  }, []);

  useEffect(() => {
    last = { query, steps };
  }, [query, steps]);

  const step = steps.at(-1);
  const catalogs = sources.data ?? [];
  const search = step && "query" in step ? step.query : undefined;
  const lists: { title: string; request: Request }[] = !step
    ? []
    : "request" in step
      ? [step]
      : [
          ...catalogs.map(({ id, name }) => ({ title: name, request: { sourceId: id, query: step.query } })),
          { title: text.gutenberg, request: { sourceId: gutenberg, query: step.query } },
        ];
  const requests = lists.map(({ request }) => request);
  if (search !== undefined) requests.push({ sourceId: web, query: search });
  const shown = requests.map((request) => pages.get(keyOf(request)));
  const items = shown.flatMap((page) => page?.items ?? []);
  const elsewhere = downloads.filter(({ item, book }) => !book && !items.some((other) => isSame(item, other)));
  const isEmpty = (page?: Page) => page && !page.loading && !page.error && !page.items.length && !page.stopped && page.found?.kind !== "store";

  const openFolder = (title: string, sourceId: string, url?: string) => setSteps([...steps, { title, request: { sourceId, url } }]);
  const goBack = () => {
    // A folder in the results leads back to the same search, so that search continues.
    if (search !== undefined) stopWebSearch();
    setSteps(steps.slice(0, -1));
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const words = query.trim();
    if (words !== search) stopWebSearch();
    forgetSearch(words);
    setSteps(words ? [{ query: words }] : []);
  };

  return (
    <>
      <form className="library-tools" role="search" onSubmit={submit} onKeyDown={ignoreComposition}>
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
      </form>
      <WebNote />
      {elsewhere.length > 0 && (
        <ul className="library-online" aria-label={text.downloads}>
          {elsewhere.map(({ item }) => (
            <OnlineItem key={`${item.sourceId} ${item.downloadUrl}`} item={item} onOpen={onOpen} />
          ))}
        </ul>
      )}
      {step && (
        <div className="library-step">
          <button type="button" onClick={goBack}>
            ← {text.backTo}
          </button>
        </div>
      )}
      {!step && catalogs.length > 0 && <Catalogs catalogs={catalogs} onOpen={openFolder} />}
      {search !== undefined && <WebResult key={search} query={search} onOpen={onOpen} />}
      {lists.map(({ title, request }, index) => (
        <List
          key={keyOf(request)}
          title={title}
          request={request}
          isLast={index === lists.length - 1}
          onOpen={onOpen}
          onFolder={(item) => openFolder(item.title, request.sourceId, item.catalogUrl)}
        />
      ))}
      {step && shown.every(isEmpty) && <p className="library-wait muted">{search === undefined ? text.catalogEmpty : text.findEmpty}</p>}
    </>
  );
}

/** Says who gets the words of the search. Only DeepSeek on a computer searches the web. */
function WebNote() {
  const text = useText(texts);
  const { data } = useData(() => call("ai.sources"), []);
  const selected = data?.selected;
  const name =
    data?.computer && selected && isApi(selected) && providerOf(selected) === "deepseek"
      ? apiName(selected)
      : undefined;
  return name ? <p className="small muted library-source-note">{text.webNote(name)}</p> : null;
}

function Catalogs({ catalogs, onOpen }: { catalogs: Source[]; onOpen: (title: string, sourceId: string) => void }) {
  const text = useText(texts);
  return (
    <section>
      <h2>{text.catalogs}</h2>
      <ul className="library-online">
        {catalogs.map(({ id, name }) => (
          <li key={id}>
            <button type="button" className="library-folder" onClick={() => onOpen(name, id)}>
              <strong>{name}</strong>
              <span aria-hidden="true">›</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function usePage(request: Request): Page | undefined {
  const page = usePages().get(keyOf(request));
  const missing = !page;
  useEffect(() => {
    if (missing) void loadPage(request);
  }, [missing]);
  return page;
}

/** The one book that the AI found on the web. */
function WebResult({ query, onOpen }: { query: string; onOpen: OpenBook }) {
  const text = useText(texts);
  const request = { sourceId: web, query };
  const aiText = useText(aiTexts);
  const { loading, error, found, stopped }: Partial<Page> = usePage(request) ?? { loading: true };
  if (loading) {
    return (
      <div className="library-failed">
        <p className="muted" role="status">
          {text.webSearching}
        </p>
        <button type="button" onClick={stopWebSearch}>
          {text.webStop}
        </button>
      </div>
    );
  }
  if (error || stopped) {
    return (
      <div className="library-failed">
        {error ? (
          <p className="error" role="alert">
            {text.webFailed} {aiErrorText(aiText, error.code)}
          </p>
        ) : (
          <p className="muted">{text.webStopped}</p>
        )}
        <button type="button" onClick={() => loadPage(request)}>
          {text.retry}
        </button>
      </div>
    );
  }
  if (!found || found.kind === "none") return null;
  const { kind, book, page } = found;
  return (
    <section>
      <h2>{text.webTitle}</h2>
      <ul className="library-online">
        {kind === "epub" ? (
          <OnlineItem item={book} page={page} onOpen={onOpen} />
        ) : (
          <li className="library-result">
            <OnlineCover sourceId={web} title={book.title} author={book.author} />
            <div>
              <strong>{book.title}</strong>
              {book.author && <span className="muted">{book.author}</span>}
              <a href={page} target="_blank" rel="noreferrer">
                {text.webStore(host(page))}
              </a>
            </div>
          </li>
        )}
      </ul>
    </section>
  );
}

function List(props: {
  title: string;
  request: Request;
  /** Only the last list loads its next part alone. Another list would push the lists below it away. */
  isLast: boolean;
  onOpen: OpenBook;
  onFolder: (item: OnlineBook) => void;
}) {
  const { title, request, isLast, onOpen, onFolder } = props;
  const text = useText(texts);
  const { items, next, stuck, loading, error }: Page = usePage(request) ?? { items: [], loading: true };
  if (!items.length && !loading && !error) return null;
  return (
    <section>
      <h2>{title}</h2>
      <ul className="library-online">
        {items.map((item, index) => (
          // A catalog can list the same book two times.
          <OnlineItem key={index} item={item} onOpen={onOpen} onFolder={() => onFolder(item)} />
        ))}
      </ul>
      {loading && (
        <p className="library-wait muted" role="status">
          {text.loading}
        </p>
      )}
      {error && (
        <div className="library-failed">
          <p className="error" role="alert">
            {errorText(text, error)}
          </p>
          {error.code !== "noSearch" && (
            <button type="button" onClick={() => loadPage(request)}>
              {text.retry}
            </button>
          )}
        </div>
      )}
      {!loading &&
        !error &&
        next &&
        (isLast && !stuck ? (
          <LoadMore onLoad={() => loadPage(request)} />
        ) : (
          <button type="button" className="library-next" onClick={() => loadPage(request)}>
            {text.nextPage}
          </button>
        ))}
    </section>
  );
}

function OnlineItem(props: { item: OnlineBook; page?: string; onOpen: OpenBook; onFolder?: () => void }) {
  const { item, page, onOpen, onFolder } = props;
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
        {page && (
          <a className="small" href={page} target="_blank" rel="noreferrer">
            {text.webSource(host(page))}
          </a>
        )}
        {description && (
          <details>
            <summary className="small library-clamp">{description}</summary>
            <p className="small">{description}</p>
          </details>
        )}
        {error && (
          <p className="error small" role="alert">
            {sourceId === web && error.code === "loginNeeded" ? text.webRefused : errorText(text, error)}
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
