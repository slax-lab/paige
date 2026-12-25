import type { Place } from "../commands";

/** Connects the plain text of a unit with the text nodes on the page. See docs/spec.md section 3. */
export class TextMap {
  readonly nodes: Text[] = [];
  readonly text: string;
  private readonly starts: number[] = [];

  constructor(readonly root: Node) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const parts: string[] = [];
    let length = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node as Text;
      if (!text.length) continue;
      this.nodes.push(text);
      this.starts.push(length);
      parts.push(text.data);
      length += text.length;
    }
    this.text = parts.join("");
  }

  startOf(index: number): number {
    return this.starts[index] ?? this.text.length;
  }

  /** Returns the index of the text node that contains the offset. */
  indexAt(offset: number): number {
    let low = 0;
    let high = this.nodes.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (this.startOf(middle) <= offset) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  range(start: number, end: number): Range {
    const range = document.createRange();
    if (!this.nodes.length) {
      range.selectNodeContents(this.root);
      return range;
    }
    const first = this.indexAt(start);
    // The end of a range belongs to the node before it, so a highlight does not touch the next paragraph.
    const last = this.indexAt(Math.max(start, end - 1));
    const inside = (index: number, offset: number) =>
      Math.max(0, Math.min(this.nodes[index]?.length ?? 0, offset - this.startOf(index)));
    range.setStart(this.nodes[first] as Text, inside(first, start));
    range.setEnd(this.nodes[last] as Text, inside(last, end));
    return range;
  }

  /** Returns the offset of a point on the page. The point can be in an element or in a text node. */
  offsetOf(node: Node, offset: number): number {
    if (node.nodeType === Node.TEXT_NODE) {
      const index = this.nodes.indexOf(node as Text);
      if (index >= 0) return this.startOf(index) + offset;
    }
    const point = document.createRange();
    point.setStart(node, offset);
    let low = 0;
    let high = this.nodes.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (point.comparePoint(this.nodes[middle] as Text, 0) < 0) low = middle + 1;
      else high = middle;
    }
    return this.startOf(low);
  }

  place(unit: string, start: number, end = start): Place {
    // Half of an emoji is not valid text.
    if (isLowSurrogate(this.text.charCodeAt(start)) && start > 0) start--;
    if (isLowSurrogate(this.text.charCodeAt(end)) && end > start) end++;
    end = Math.max(start, end);
    const quote = end > start ? this.text.slice(start, end) : this.text.slice(start, start + 41);
    return {
      unit,
      start,
      end,
      quote: Array.from(quote)
        .slice(0, end > start ? 1000 : 40)
        .filter((character) => character.length > 1 || !isSurrogate(character.charCodeAt(0)))
        .join(""),
    };
  }
}

const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;
const isSurrogate = (code: number) => code >= 0xd800 && code <= 0xdfff;

/** Finds a place again when the text has changed. The same rule as `Place::locate` in Rust. */
export function locate(text: string, { start, end, quote }: Place): { start: number; end: number } {
  const length = Math.max(0, end - start);
  const inside = (value: number) => Math.max(0, Math.min(text.length, value));
  if (!quote || text.startsWith(quote, start)) return { start: inside(start), end: inside(end) };
  const before = text.lastIndexOf(quote, start);
  const after = text.indexOf(quote, start);
  if (before < 0 && after < 0) return { start: inside(start), end: inside(end) };
  const found = after < 0 || (before >= 0 && start - before <= after - start) ? before : after;
  return { start: found, end: inside(found + length) };
}
