import { useSyncExternalStore } from "react";
import { type CallError, call, on } from "../api";
import type { OnlineBook, WebBook } from "../commands";

export const gutenberg = "gutenberg";
export const web = "web";

/** One list of books: a search, a folder, or the start page of a source. The source `web` is the search of the AI. */
export interface Request {
  sourceId: string;
  query?: string;
  url?: string;
}

/** The answer to a request. It lives here and not in the page, so it stays when the user reads a book and comes back. */
export interface Page {
  items: OnlineBook[];
  next?: string;
  /** The last part had no books or leads to itself. The next part waits for the user, so the requests do not go on. */
  stuck?: boolean;
  loading: boolean;
  error?: CallError;
  /** Only for the source `web`. It is `null` if this device cannot search the web. */
  found?: WebBook | null;
  /** The user or a new search stopped the search of the AI. */
  stopped?: boolean;
}

let pages: ReadonlyMap<string, Page> = new Map();
let watching = false;
/** A stop must reach the core before the next search starts. */
let stopping: Promise<unknown> = Promise.resolve();
const listeners = new Set<() => void>();

export const keyOf = ({ sourceId, query, url }: Request) => JSON.stringify([sourceId, query, url]);

const sourceOf = (key: string): string => JSON.parse(key)[0];

function update(next: ReadonlyMap<string, Page>) {
  pages = next;
  for (const listener of listeners) listener();
}

const put = (key: string, page: Page) => update(new Map(pages).set(key, page));

function watch() {
  if (watching) return;
  watching = true;
  // A search without an AI, or with a failure, can work with the new choice. A good result stays, because a new search uses quota.
  on("ai.selected", () => update(new Map([...pages].filter(([key, page]) => sourceOf(key) !== web || page.loading || page.found))));
  // A catalog has a new address or password.
  on("records.changed", ({ kinds }) => {
    if (kinds.includes("source")) update(new Map([...pages].filter(([key]) => [gutenberg, web].includes(sourceOf(key)))));
  });
}

async function ask({ sourceId, query = "", url }: Request): Promise<Omit<Page, "loading">> {
  if (sourceId !== web) return call("sources.search", { sourceId, query, url });
  await stopping;
  const found = await call("sources.find", { query });
  return { found, items: found?.kind === "epub" ? [found.book] : [] };
}

/** Loads a list, or its next part. */
export async function loadPage(request: Request) {
  watch();
  const key = keyOf(request);
  const old = pages.get(key);
  if (old?.loading) return;
  const items = old?.items ?? [];
  const waiting: Page = { items, next: old?.next, loading: true };
  put(key, waiting);
  let page: Page;
  try {
    const answer = await ask(old?.next ? { sourceId: request.sourceId, url: old.next } : request);
    const stuck = !answer.items.length || answer.next === old?.next;
    page = { ...answer, items: [...items, ...answer.items], stuck, loading: false };
  } catch (reason) {
    const error = reason as CallError;
    page = error.code === "cancelled" ? { items, loading: false, stopped: true } : { ...waiting, loading: false, error };
  }
  // After a change of the catalog, the answer is too late.
  if (pages.get(key) === waiting) put(key, page);
}

/** Forgets the results for these words, so that a search asks all sources again. A list that still loads stays. */
export function forgetSearch(words: string) {
  const isOld = (key: string, page: Page) => JSON.parse(key)[1] === words && !page.loading;
  update(new Map([...pages].filter(([key, page]) => !isOld(key, page))));
}

/** Stops the search of the AI, if one runs. */
export function stopWebSearch() {
  const running = [...pages].filter(([key, page]) => sourceOf(key) === web && page.loading);
  if (!running.length) return;
  for (const [key] of running) put(key, { items: [], loading: false, stopped: true });
  // Without an answer of the core, the page has nothing more to do.
  stopping = call("sources.stopFind").catch(() => {});
}

export function usePages(): ReadonlyMap<string, Page> {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => pages,
  );
}
