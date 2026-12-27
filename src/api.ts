import { convertFileSrc, invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Book, Commands, Events } from "./commands";

export class CallError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function toCallError(error: unknown): CallError {
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  return new CallError(code ?? "unknown", message ?? String(error));
}

async function request(path: string, body: BodyInit, type: string): Promise<unknown> {
  const response = await fetch(`/core/${path}`, { method: "POST", body, headers: { "content-type": type } });
  const reply = await response.json();
  if (!response.ok) throw reply;
  return reply;
}

export async function call<Name extends keyof Commands>(
  name: Name,
  ...[args]: Commands[Name]["args"] extends Record<string, never> ? [] : [Commands[Name]["args"]]
): Promise<Commands[Name]["result"]> {
  try {
    const reply = isTauri()
      ? await invoke("call", { name, args: args ?? {} })
      : await request(`call/${name}`, JSON.stringify(args ?? {}), "application/json");
    return reply as Commands[Name]["result"];
  } catch (error) {
    throw toCallError(error);
  }
}

/** Tauri cannot send binary data on Android. Text needs much less memory than its list of numbers. */
async function toBody(file: File): Promise<ArrayBuffer | { base64: string }> {
  if (!navigator.userAgent.includes("Android")) return file.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ base64: String(reader.result).split(",")[1] ?? "" });
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/** Imports an EPUB file from a file input, a drop or a share. */
export async function importBook(file: File): Promise<Book> {
  try {
    const name = encodeURIComponent(file.name);
    const reply = isTauri()
      ? await invoke("import", await toBody(file), { headers: { "x-file-name": name } })
      : await request(`import/${name}`, file, "application/octet-stream");
    return reply as Book;
  } catch (error) {
    throw toCallError(error);
  }
}

/** The address of an image or a font of a book. */
export function resourceUrl(bookId: string, path: string): string {
  if (isTauri()) return convertFileSrc(`${bookId}/${path}`, "paige");
  return `/core/book/${bookId}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

/** The address of a small version of a cover, for a list of books. SMALL_COVER in crates/core has the same start. */
export const smallCoverUrl = (bookId: string, cover: string) => resourceUrl(bookId, `paige-small/${cover}`);

type Handler = (data: never) => void;
const handlers = new Map<string, Set<Handler>>();
let connected = false;

function connect() {
  if (connected) return;
  connected = true;
  const receive = ({ name, data }: { name: string; data: unknown }) => {
    for (const handler of handlers.get(name) ?? []) handler(data as never);
  };
  if (isTauri()) void listen<{ name: string; data: unknown }>("core", (event) => receive(event.payload));
  else new EventSource("/core/events").onmessage = (event) => receive(JSON.parse(event.data));
}

/** Listens to an event of the core. Returns a function that stops listening. */
export function on<Name extends keyof Events>(name: Name, handler: (data: Events[Name]) => void): () => void {
  connect();
  const set = handlers.get(name) ?? new Set();
  handlers.set(name, set.add(handler));
  return () => set.delete(handler);
}
