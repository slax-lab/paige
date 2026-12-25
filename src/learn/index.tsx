import type { Place } from "../commands";
import type { OpenBook } from "../ui/types";

export function Learn(_props: { onOpen: OpenBook }) {
  return null;
}

/** The panel for questions in the reader. `place` is the selected text. */
export function AskPanel(_props: { bookId: string; place?: Place; onGoTo: (place: Place) => void }) {
  return null;
}

/** The recap, the key ideas and the exercises of the chapter that contains `unit`. */
export function ChapterPanel(_props: { bookId: string; unit: string; onGoTo: (place: Place) => void }) {
  return null;
}

/** A section of the settings page: the AI source of this computer. */
export function AiSettings() {
  return null;
}
