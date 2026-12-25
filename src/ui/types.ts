import type { Place } from "../commands";

/** Opens a book, at a place if there is one. */
export type OpenBook = (bookId: string, place?: Place) => void;
