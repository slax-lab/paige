/** Finds the text under a finger. The system selects whole words and does not follow the finger exactly, so the reader does it. */
import type { TextMap } from "./textMap";
import { PARAGRAPHS } from "./translation";

/** One visible character, in pixels of the window. */
export interface Letter {
  start: number;
  end: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

const RTL = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;

/** The nearest letter. The line counts first, so a finger next to a short line stays on that line. */
export function nearest(letters: Letter[], x: number, y: number): Letter | undefined {
  let found: Letter | undefined;
  let best = Number.POSITIVE_INFINITY;
  for (const letter of letters) {
    const down = Math.max(letter.top - y, y - letter.bottom, 0);
    const across = Math.max(letter.left - x, x - letter.right, 0);
    const distance = down + across / 1000;
    if (distance < best) [found, best] = [letter, distance];
  }
  return found;
}

/** The offset between two characters that is nearest to a point. */
export function offsetAt(letters: Letter[], text: string, x: number, y: number): number | undefined {
  const letter = nearest(letters, x, y);
  if (!letter) return undefined;
  const leftHalf = x < (letter.left + letter.right) / 2;
  return leftHalf !== RTL.test(text.charAt(letter.start)) ? letter.start : letter.end;
}

/** The word around an offset, inside its paragraph. Chinese words come from the dictionary of the browser. */
export function wordAt(text: string, offset: number, paragraph = { start: 0, end: text.length }): { start: number; end: number } {
  // The segmenter needs only the text nearby. A chapter can have a million characters.
  const from = Math.max(paragraph.start, offset - 200);
  const part = text.slice(from, Math.min(paragraph.end, offset + 200));
  const word = new Intl.Segmenter(undefined, { granularity: "word" }).segment(part).containing(offset - from);
  return word ? { start: from + word.index, end: from + word.index + word.segment.length } : { start: offset, end: offset + 1 };
}

/** The text of the paragraph around an offset. The text of a book often has no space between two paragraphs. */
export function paragraphAt(map: TextMap, offset: number): { start: number; end: number } {
  const { nodes } = map;
  const blockOf = (index: number) => nodes[index]?.parentElement?.closest(PARAGRAPHS);
  let first = map.indexAt(offset);
  const block = blockOf(first);
  let next = first + 1;
  while (first > 0 && blockOf(first - 1) === block) first--;
  while (next < nodes.length && blockOf(next) === block) next++;
  return { start: map.startOf(first), end: map.startOf(next) };
}

/** The end of the first sentence after an offset. A title can have no full stop, so the end of the paragraph also ends it. */
export function sentenceEnd(map: TextMap, from: number, limit: number): number {
  while (from < limit && /\s/.test(map.text.charAt(from))) from++;
  const part = map.text.slice(from, Math.min(limit, paragraphAt(map, from).end));
  const [sentence] = new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(part);
  return from + (sentence?.segment.trimEnd().length ?? 0);
}

/** The letters that an end can move to. A finger drifts up and down, so the end leaves its line only with a clear movement. */
export function nearLine(letters: Letter[], line: Pick<Letter, "top" | "bottom">, y: number): Letter[] {
  const slack = (line.bottom - line.top) / 2;
  if (y < line.top - slack || y > line.bottom + slack) return letters;
  const middle = (line.top + line.bottom) / 2;
  const same = letters.filter(({ top, bottom }) => top <= middle && bottom >= middle);
  return same.length ? same : letters;
}

/** One moment of a drag. */
export interface Sample {
  time: number;
  x: number;
  y: number;
  start: number;
  end: number;
}

/** A finger rolls when it lifts. The selection is the one from before this small last movement. */
export function settled(samples: Sample[], time: number): Sample | undefined {
  const last = samples[samples.length - 1];
  const index = samples.findLastIndex((sample) => sample.time <= time - ROLL_TIME);
  const before = samples[index];
  if (!last || !before) return last;
  const still = samples.slice(index).every(({ x, y }) => Math.hypot(x - before.x, y - before.y) <= ROLL);
  return still ? before : last;
}

const ROLL_TIME = 80;
const ROLL = 8;
const LONG_PRESS = 400;
/** A finger that moves more than this many pixels scrolls or turns the page. */
const STILL = 10;
/** A finger this near to a handle takes it. A finger covers its target, so it often lands next to it. */
const REACH = 44;
/** The number of characters on each side of the end in the magnifier. */
const NEAR = 16;

/** The visible text of one chapter. */
export interface TouchText {
  text: string;
  /** The fonts of the text, for the magnifier. */
  font: string;
  /** The letters of the page at this position. Two pages can be next to each other. */
  lettersAt: (x: number) => Letter[];
  paragraphAt: (offset: number) => { start: number; end: number };
  select: (start: number, end: number) => void;
}

interface Options {
  host: HTMLElement;
  /** The visible text under a point. */
  textAt: (y: number) => TouchText | undefined;
  /** The visible text of the current selection. */
  selected: () => (TouchText & { start: number; end: number }) | undefined;
  /** The finger started to change the selection. */
  onStart: () => void;
  onEnd: () => void;
}

/** Shows the text around the moving end above the finger, because the finger covers it. */
class Magnifier {
  private readonly box = document.createElement("div");

  constructor(private readonly host: HTMLElement) {
    this.box.className = "reader-magnifier";
    this.box.ariaHidden = "true";
  }

  show({ text, font }: TouchText, line: Letter[], at: { offset: number; x: number }, fixed: number, y: number) {
    const [first, last] = [line[0], line[line.length - 1]];
    if (!first || !last) return;
    const { offset } = at;
    const side = (from: number, to: number) => {
      const element = document.createElement("span");
      const add = (start: number, end: number, chosen: boolean) => {
        if (start >= end) return;
        const part = document.createElement(chosen ? "mark" : "span");
        part.textContent = text.slice(start, end).replace(/\s/g, " ");
        element.append(part);
      };
      // The text between the two ends is selected.
      const [low, high] = [Math.min(offset, fixed), Math.max(offset, fixed)];
      add(from, Math.min(to, low), false);
      add(Math.max(from, low), Math.min(to, high), true);
      add(Math.max(from, high), to, false);
      return element;
    };
    this.box.replaceChildren(
      side(Math.max(first.start, offset - NEAR), offset),
      document.createElement("i"),
      side(offset, Math.min(last.end, offset + NEAR)),
    );
    this.box.style.fontFamily = font;
    if (!this.box.isConnected) this.host.append(this.box);
    const { offsetWidth: width, offsetHeight: height } = this.box;
    const above = Math.min(first.top, y - 24) - height - 20;
    const top = above >= 8 ? above : Math.max(first.bottom, y + 24) + 28;
    this.box.style.left = `${Math.max(8, Math.min(at.x - width / 2, window.innerWidth - width - 8))}px`;
    this.box.style.top = `${top}px`;
  }

  hide() {
    this.box.remove();
  }
}

/** A long press selects a word. The same finger or a handle then moves one end. Returns a function that stops all this. */
export function watchTouch({ host, textAt, selected, onStart, onEnd }: Options): () => void {
  let timer = 0;
  let from = { x: 0, y: 0 };
  let finger: number | undefined;
  /** Moves an end of the selection to a point of the window. */
  let move: ((x: number, y: number) => void) | undefined;
  let choose: ((start: number, end: number) => void) | undefined;
  let samples: Sample[] = [];
  const magnifier = new Magnifier(host);
  const phone = window.PaigeActivity;

  /** `fixed` is the part that stays selected: a word, or only the other end. The point of the finger moves by `shift`. */
  const start = (found: TouchText, fixed: { start: number; end: number }, now: { start: number; end: number }, line: Pick<Letter, "top" | "bottom">, shift = { x: 0, y: 0 }) => {
    let current = now;
    let row = line;
    choose = (start, end) => {
      if (start === current.start && end === current.end) return;
      current = { start, end };
      found.select(start, end);
      phone?.feel?.(false);
    };
    move = (fingerX, fingerY) => {
      const [x, y] = [fingerX + shift.x, fingerY + shift.y];
      const near = nearLine(found.lettersAt(x), row, y);
      const letter = nearest(near, x, y);
      const offset = offsetAt(near, found.text, x, y);
      if (!letter || offset === undefined) return;
      row = letter;
      const next = { start: Math.min(fixed.start, offset), end: Math.max(fixed.end, offset) };
      // One character always stays. An end can go past the other end.
      if (next.start < next.end) choose?.(next.start, next.end);
      const middle = (letter.top + letter.bottom) / 2;
      const letters = near.filter(({ top, bottom }) => top <= middle && bottom >= middle);
      const edge = offset === letter.start ? letter.left : letter.right;
      magnifier.show(found, letters, { offset, x: edge }, offset <= fixed.start ? fixed.end : fixed.start, fingerY);
    };
    onStart();
  };

  const press = () => {
    const { x, y } = from;
    const found = textAt(y);
    if (!found) return;
    // A press between two words selects one of them, and not the space or the sign.
    const inWord = found.lettersAt(x).filter(({ start, end }) => /[\p{L}\p{N}]/u.test(found.text.slice(start, end)));
    const letter = nearest(inWord, x, y);
    if (!letter) return;
    const height = letter.bottom - letter.top;
    // A press on empty paper selects nothing.
    if (Math.max(letter.top - y, y - letter.bottom, letter.left - x, x - letter.right) > height) return;
    const word = wordAt(found.text, letter.start, found.paragraphAt(letter.start));
    found.select(word.start, word.end);
    phone?.feel?.(true);
    start(found, word, word, letter);
    const follow = move;
    move = (x, y) => {
      // A finger is never completely still.
      if (Math.hypot(x - from.x, y - from.y) <= STILL) return;
      move = follow;
      follow?.(x, y);
    };
  };

  const hold = (handle: HTMLElement, x: number, y: number) => {
    const found = selected();
    if (!found) return;
    const other = handle.dataset.end === "start" ? found.end : found.start;
    const line = handle.getBoundingClientRect();
    // The finger is next to the text. The end keeps its distance to the finger, so it does not jump.
    const shift = { x: (line.left + line.right) / 2 - x, y: (line.top + line.bottom) / 2 - y };
    start(found, { start: other, end: other }, { start: found.start, end: found.end }, line, shift);
    move?.(x, y);
  };

  /** The handle that a finger at this point wants. */
  const handleAt = (x: number, y: number): HTMLElement | undefined => {
    let found: HTMLElement | undefined;
    let best = REACH;
    for (const handle of host.querySelectorAll<HTMLElement>(".reader-handle")) {
      const { left, right, top, bottom } = handle.getBoundingClientRect();
      // The start can be on the page before, just outside of the window.
      const frame = (handle.closest(".reader-sheet") ?? host).getBoundingClientRect();
      if (right < frame.left || left > frame.right) continue;
      // The ball is above the first line and below the last one. Only the balls count, so each side of a short word has its own end.
      const ball = handle.dataset.end === "start" ? top - 9 : bottom + 9;
      const distance = Math.hypot(x - (left + right) / 2, y - ball);
      if (distance < best) [found, best] = [handle, distance];
    }
    return found;
  };

  const stop = () => {
    clearTimeout(timer);
    if (!move) return false;
    move = undefined;
    choose = undefined;
    samples = [];
    magnifier.hide();
    onEnd();
    return true;
  };
  const down = (event: TouchEvent) => {
    // The hand can touch the screen while a finger moves an end.
    if (move && event.touches.length > 1) return;
    stop();
    const touch = event.touches[0];
    if (!touch || event.touches.length > 1) return;
    finger = touch.identifier;
    from = { x: touch.clientX, y: touch.clientY };
    const handle = handleAt(from.x, from.y);
    if (handle) {
      // The browser then also reports the first small movements, and makes no click.
      event.preventDefault();
      hold(handle, from.x, from.y);
    } else timer = window.setTimeout(press, LONG_PRESS);
  };
  const drag = (event: TouchEvent) => {
    const touch = [...event.touches].find(({ identifier }) => identifier === finger);
    if (!touch) return;
    const { clientX: x, clientY: y } = touch;
    if (!move) {
      if (Math.hypot(x - from.x, y - from.y) > STILL) clearTimeout(timer);
      return;
    }
    event.preventDefault();
    move(x, y);
    const now = selected();
    if (now) samples = [...samples.slice(-60), { time: event.timeStamp, x, y, start: now.start, end: now.end }];
  };
  const up = (event: TouchEvent) => {
    if ([...event.touches].some(({ identifier }) => identifier === finger)) return;
    const sample = settled(samples, event.timeStamp);
    if (sample) choose?.(sample.start, sample.end);
    // Without this, the end of a long press is also a click, which closes the menu.
    if (stop()) event.preventDefault();
  };
  // The system must not select text at the same time. A mouse or a trackpad still uses the selection of the system.
  const pointer = (event: PointerEvent) => host.toggleAttribute("data-touch", event.pointerType !== "mouse");
  host.toggleAttribute("data-touch", matchMedia("(pointer: coarse)").matches);

  host.addEventListener("pointerdown", pointer, { capture: true });
  host.addEventListener("touchstart", down, { passive: false });
  host.addEventListener("touchmove", drag, { passive: false });
  host.addEventListener("touchend", up);
  host.addEventListener("touchcancel", stop);
  return () => {
    clearTimeout(timer);
    host.removeEventListener("pointerdown", pointer, { capture: true });
    host.removeEventListener("touchstart", down);
    host.removeEventListener("touchmove", drag);
    host.removeEventListener("touchend", up);
    host.removeEventListener("touchcancel", stop);
  };
}
