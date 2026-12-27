import { useSyncExternalStore } from "react";
import { CallError, importBook, on } from "../api";
import { reportError } from "../log/report";
import { isPhone } from "../ui/device";
import type { OpenBook } from "../ui/types";

/** The core refuses larger files. A check here avoids reading them into memory. */
const maxSize = 200 * 1024 * 1024;

export interface ImportState {
  /** The files of this round. */
  total: number;
  finished: number;
  /** The name of the file that the core reads now. */
  current?: string;
  /** The number of files whose book was on the shelf before. */
  known: number;
  failed: { id: number; name: string; code: string }[];
}

const idle: ImportState = { total: 0, finished: 0, current: undefined, known: 0, failed: [] };
let state = idle;
let queue: File[] = [];
let started = false;
let running = false;
let watching = false;
let lastId = 0;
/** Increases with each sign-out, so an import that still runs then adds nothing to the next list. */
let account = 0;
let openBook: OpenBook | undefined;
const listeners = new Set<() => void>();

function update(next: Partial<ImportState>) {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

async function run() {
  if (running || !started) return;
  running = true;
  for (let file = queue.shift(); file; file = queue.shift()) {
    const owner = account;
    const start = Date.now();
    let code: string | undefined;
    let known = 0;
    let bookId: string | undefined;
    update({ current: file.name });
    try {
      if (file.size > maxSize) throw new CallError("tooLarge", "the file is too large");
      const book = await importBook(file);
      bookId = book.id;
      if (book.addedAt < start) known = 1;
    } catch (error) {
      code = (error as CallError).code;
      reportError(error);
    }
    if (owner !== account) continue;
    // On a phone, a share means "read this book". The shelf shows the result of more than one file.
    if (bookId && state.total === 1 && isPhone()) {
      update(idle);
      openBook?.(bookId);
      continue;
    }
    if (code) update({ failed: [...state.failed, { id: ++lastId, name: file.name, code }] });
    update({ finished: state.finished + 1, known: state.known + known });
  }
  running = false;
  update({ current: undefined });
}

export function addFiles(files: Iterable<File>) {
  const added = [...files];
  if (added.length === 0) return;
  // A new round starts without the results of the last one.
  if (!running && queue.length === 0) state = idle;
  queue.push(...added);
  update({ total: state.total + added.length });
  void run();
}

/**
 * The library calls this when an account is open. Files that arrive earlier wait.
 * `onOpen` stays after the library closes, because the first book of a new user can open during an import.
 */
export function startImports(onOpen: OpenBook) {
  started = true;
  openBook = onOpen;
  if (!watching) {
    watching = true;
    // The next account must not see the file names of this one.
    on("account.changed", ({ status }) => {
      if (status !== "signedOut") return;
      account++;
      queue = [];
      update(idle);
    });
  }
  void run();
  return () => {
    started = false;
  };
}

export function clearImports() {
  if (!running) update(idle);
}

export function useImports(): ImportState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
  );
}

const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes("Files");

// These listeners are always active. Without them, the window opens a dropped file instead of the app.
window.addEventListener("dragover", (event) => {
  if (hasFiles(event)) event.preventDefault();
});
window.addEventListener("drop", (event) => {
  if (!hasFiles(event) || !event.dataTransfer) return;
  event.preventDefault();
  window.dispatchEvent(new CustomEvent("paige:open-files", { detail: [...event.dataTransfer.files] }));
});
window.addEventListener("paige:open-files", (event) => addFiles((event as CustomEvent<File[]>).detail));
