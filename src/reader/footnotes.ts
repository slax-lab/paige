import type { UnitContent } from "../commands";
import { resourceUrl } from "../api";
import { TextMap } from "./textMap";

const BLOCKS = "li, aside, dd, p, div, td, blockquote";
/** A longer text is a chapter of notes, not one note. */
const MAX_LENGTH = 3000;
const LABEL = /^[[(（【〔]?\s*(?:注?\s*\d{1,3}|[*†‡§]{1,3}|[①-⑳㉑-㊿]|注|[ivx]{1,4}|[a-z])\s*[\])）】〕]?$/i;

/** Decides whether a link opens a footnote. Many books do not mark them, so the form of the link counts too. */
export function isNoteLink(link: HTMLElement): boolean {
  if (link.dataset.note !== undefined) return true;
  const label = link.textContent?.trim() ?? "";
  if (!LABEL.test(label)) return false;
  const raised =
    link.closest("sup") !== null ||
    link.querySelector("sup") !== null ||
    getComputedStyle(link).verticalAlign === "super";
  if (!raised && !/[[(（【〔*†‡§①-⑳㉑-㊿注]/.test(label)) return false;
  // At the start of a paragraph it is the note itself, and the link goes back to the text.
  const block = link.closest(BLOCKS);
  return !block?.textContent?.trim().startsWith(label);
}

/** Returns the content of the note at an offset, or nothing when the target is not a short note. */
export function footnote(content: UnitContent, start: number, bookId: string): HTMLElement | undefined {
  const page = document.implementation.createHTMLDocument("");
  page.body.innerHTML = content.html;
  const map = new TextMap(page.body);
  const node = map.nodes[map.indexAt(start)];
  const parent = node?.parentElement;
  const block = parent?.closest<HTMLElement>("[data-footnote], li, aside, dd") ?? parent?.closest<HTMLElement>(BLOCKS);
  if (!block || block.classList.contains("book-body")) return undefined;
  const length = block.textContent?.trim().length ?? 0;
  if (length === 0 || length > MAX_LENGTH) return undefined;
  const result = document.importNode(block, true);
  for (const link of result.querySelectorAll<HTMLElement>("a[data-unit]")) {
    // The link back to the text has no use here.
    if (/^(?:\W*|.*[↩↑←].*)$/.test(link.textContent ?? "") || LABEL.test(link.textContent?.trim() ?? "")) link.remove();
  }
  for (const image of result.querySelectorAll<HTMLImageElement>("img[data-src]")) {
    image.src = resourceUrl(bookId, image.dataset.src ?? "");
  }
  return result;
}
