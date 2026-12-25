import { useSyncExternalStore } from "react";
import { type CallError, call, on } from "../api";
import type { Book, OnlineBook } from "../commands";

/** A download of this account. It lives here and not in the page, so it stays when the user opens another page. */
export interface Download {
  item: OnlineBook;
  /** Not set when the download has ended. */
  received?: { received: number; total?: number };
  book?: Book;
  error?: CallError;
}

let downloads: Download[] = [];
let watching = false;
const listeners = new Set<() => void>();

function update(next: Download[]) {
  downloads = next;
  for (const listener of listeners) listener();
}

export const isSame = (a: OnlineBook, b: OnlineBook) => a.sourceId === b.sourceId && a.downloadUrl === b.downloadUrl;

/** Does nothing for a download that is not in the list, for example after a sign-out. */
function change(item: OnlineBook, next: Omit<Download, "item">) {
  update(downloads.map((old) => (old.item === item ? { item, ...next } : old)));
}

function watch() {
  if (watching) return;
  watching = true;
  on("sources.progress", (event) => {
    for (const { item, received } of downloads) if (received && item.downloadUrl === event.downloadUrl) change(item, { received: event });
  });
  // The next account must not see the downloads of this one.
  on("account.changed", (account) => account.status === "signedOut" && update([]));
}

export async function startDownload(item: OnlineBook) {
  watch();
  update([...downloads.filter((old) => !isSame(old.item, item)), { item, received: { received: 0 } }]);
  try {
    change(item, { book: await call("sources.download", { book: item }) });
  } catch (reason) {
    const error = reason as CallError;
    if (error.code === "cancelled") update(downloads.filter((old) => old.item !== item));
    else change(item, { error });
  }
}

/** Removes the downloads with a result that the user knows. */
export function forgetDownloads(isKnown: (download: Download) => boolean) {
  update(downloads.filter((download) => !isKnown(download)));
}

export function useDownloads(): Download[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => downloads,
  );
}
