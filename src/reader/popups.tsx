import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { call } from "../api";
import type { DictionaryEntry } from "../commands";
import { useText } from "../ui/text";
import { Icon, type IconName } from "./icons";
import { texts } from "./text";

/** The place of a window next to a part of the text, in pixels of the browser window. */
export interface Anchor {
  top: number;
  bottom: number;
  /** The middle of the first line, for a window above the text. */
  above: number;
  /** The middle of the last line, for a window below the text. */
  below: number;
}

/** The anchor of something in one line. */
export const anchorAt = ({ left, right, top, bottom }: Pick<DOMRect, "left" | "right" | "top" | "bottom">): Anchor => ({
  top,
  bottom,
  above: (left + right) / 2,
  below: (left + right) / 2,
});

/** A small window next to a part of the text. */
export function Popover(props: { anchor: Anchor; label: string; className?: string; gap?: number; room?: number; children: ReactNode }) {
  // `room` keeps the text below the anchor visible, if the window has enough space.
  const { anchor, label, className = "", gap = 10, room = 0, children } = props;
  const box = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number; side?: "above" | "below"; arrow: number }>();

  useLayoutEffect(() => {
    const element = box.current;
    const parent = element?.parentElement;
    if (!element || !parent) return;
    const place = () => {
      const frame = parent.getBoundingClientRect();
      const { offsetWidth: width, offsetHeight: height } = element;
      const limit = (value: number, low: number, high: number) => Math.max(low, Math.min(value, high));
      const above = anchor.top - frame.top - height - gap;
      const below = anchor.bottom - frame.top + gap;
      const side = above >= 8 ? "above" : below + height <= frame.height - 8 ? "below" : undefined;
      const middle = (side === "below" ? anchor.below : anchor.above) - frame.left;
      const left = limit(middle - width / 2, 8, frame.width - width - 8);
      // Long text leaves no space above and below it. In the middle, the window does not cover the ends of the text.
      const top = side === "above" ? above : side === "below" ? below : limit((frame.height - height) / 2, 8, frame.height);
      if (room && side === "below" && below + room + height <= frame.height - 8) {
        // An arrow would point to other text.
        return setPosition({ left, top: below + room, arrow: 0 });
      }
      setPosition({ left, top, side, arrow: limit(middle - left, 18, width - 18) });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(element);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [anchor, gap, room]);

  return (
    <div
      ref={box}
      className={`reader-popover ${className}`}
      role="dialog"
      aria-label={label}
      data-side={position?.side}
      style={{ left: position?.left ?? 0, top: position?.top ?? 0, ["--arrow" as string]: `${position?.arrow ?? 0}px` }}
    >
      {children}
    </div>
  );
}

/** The English word in a selection of exactly one word. A selection by hand often has a sign next to the word. */
export function singleWord(text: string): string | undefined {
  // Books use invisible hyphens (U+00AD) and a hyphen that does not break (U+2011).
  const clean = text.replaceAll("\u00ad", "").replaceAll("\u2011", "-");
  return /^[^\p{L}\p{N}]*([A-Za-z]+(?:['’-][A-Za-z]+)*)[^\p{L}\p{N}]*$/u.exec(clean)?.[1];
}

/** The meaning of a word. Without an entry there is nothing to see, because the menu is useful without it. */
function Meaning({ word }: { word: string }) {
  const [entry, setEntry] = useState<DictionaryEntry | null>(null);
  useEffect(() => {
    let current = true;
    setEntry(null);
    call("dictionary.lookup", { word }).then(
      (found) => current && setEntry(found),
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [word]);
  if (!entry) return null;
  return (
    <div className="reader-meaning">
      {entry.word !== word.toLowerCase() && <strong lang="en">{entry.word}</strong>}
      {entry.chinese.map((line) => (
        <p key={line} lang="zh">
          {line}
        </p>
      ))}
      {entry.english.map((line) => (
        <p key={line} lang="en">
          {line}
        </p>
      ))}
    </div>
  );
}

export function SelectionMenu(props: {
  anchor: Anchor;
  /** The selected word, if the selection is one English word. */
  word?: string;
  /** The text has handles, which need more space. */
  handles?: boolean;
  /** The space for the text after the selection. */
  room?: number;
  /** The note of a saved highlight. */
  note?: string;
  onCopy: () => void;
  /** Without it, the text already has a line. Then `onRemove` is there. */
  onHighlight?: () => void;
  onRemove?: () => void;
  onNote: () => void;
  onAsk: () => void;
  /** The selection can continue on the next page. */
  onNextPage?: () => void;
}) {
  const text = useText(texts);
  const { anchor, word, handles, room, note, onCopy, onHighlight, onRemove, onNote, onAsk, onNextPage } = props;
  const items: [IconName, string, (() => void) | undefined][] = [
    ["copy", text.copy, onCopy],
    ["highlight", text.highlight, onHighlight],
    ["remove", text.removeHighlight, onRemove],
    ["write", text.writeNote, onNote],
    ["ask", text.ask, onAsk],
    ["nextPage", text.nextPage, onNextPage],
  ];
  return (
    <Popover anchor={anchor} label={text.highlight} className={word ? "reader-menu reader-word-menu" : "reader-menu"} gap={handles ? 24 : 10} room={room}>
      {note && <p className="reader-note-preview">{note}</p>}
      <div className="reader-menu-items">
        {items.map(
          ([icon, label, run]) =>
            run && (
              // The press must not remove the selection.
              <button type="button" className="plain" data-item={icon} key={icon} onPointerDown={(event) => event.preventDefault()} onClick={run}>
                <Icon name={icon} />
                <span>{label}</span>
              </button>
            ),
        )}
      </div>
      {word && <Meaning word={word} />}
    </Popover>
  );
}

export function NoteEditor(props: {
  anchor: Anchor;
  /** The saved text. */
  note: string;
  /** The text of the last try, which was not saved. */
  draft?: string;
  /** The last try failed just now. The app keeps the draft, so the user can leave without another try. */
  failed?: boolean;
  /** The note belongs to a saved highlight. */
  saved: boolean;
  /** The text changed. An empty text means that there is nothing to keep. */
  onDraft: (note: string) => void;
  onSave: (note: string) => void;
  onClose: () => void;
}) {
  const text = useText(texts);
  const [note, setNote] = useState(props.draft ?? props.note);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => field.current?.focus(), []);
  const finished = useRef(false);
  const leave = useRef(() => {});
  leave.current = () => {
    if (finished.current || (props.failed && note === props.draft)) return;
    // A new note without text is nothing. In a saved one, the user can remove the text.
    const changed = props.saved ? note !== props.note : note.trim() !== "";
    if (changed) props.onSave(note);
  };
  const change = (next: string) => {
    setNote(next);
    props.onDraft(next.trim() && next !== props.note ? next : "");
  };
  // A click next to the editor, a key or the end of the book can close it. Only "Cancel" discards the text.
  useEffect(() => () => leave.current(), []);
  return (
    <Popover anchor={props.anchor} label={text.writeNote}>
      <form
        className="reader-note-editor"
        onSubmit={(event) => {
          event.preventDefault();
          finished.current = true;
          props.onSave(note);
          props.onClose();
        }}
      >
        <textarea
          ref={field}
          rows={4}
          maxLength={20000}
          value={note}
          placeholder={text.notePlaceholder}
          aria-label={text.writeNote}
          onChange={(event) => change(event.target.value)}
        />
        <div className="reader-actions">
          <button
            type="button"
            className="plain"
            onClick={() => {
              finished.current = true;
              props.onDraft("");
              props.onClose();
            }}
          >
            {text.cancel}
          </button>
          <button type="submit" className="primary">
            {text.save}
          </button>
        </div>
      </form>
    </Popover>
  );
}

export function Footnote(props: { anchor: Anchor; content: HTMLElement | string; onGoTo?: () => void }) {
  const text = useText(texts);
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    box.current?.replaceChildren(props.content);
  }, [props.content]);
  return (
    <Popover anchor={props.anchor} label={text.footnote}>
      <div ref={box} className="reader-footnote-text" />
      {props.onGoTo && (
        <div className="reader-actions">
          <button type="button" className="plain" onClick={props.onGoTo}>
            {text.goToNote}
          </button>
        </div>
      )}
    </Popover>
  );
}

/** A window in the middle that must be closed first. */
function Modal({ label, className, onClose, children }: { label: string; className: string; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current?.showModal(), []);
  return (
    <dialog
      ref={dialog}
      className={className}
      aria-label={label}
      onClose={onClose}
      onClick={(event) => event.target === dialog.current && onClose()}
    >
      {children}
    </dialog>
  );
}

export function ExternalLink({ href, onOpen, onClose }: { href: string; onOpen: () => void; onClose: () => void }) {
  const text = useText(texts);
  return (
    <Modal label={text.openLink} className="reader-dialog" onClose={onClose}>
      <h2>{text.openLink}</h2>
      <p className="reader-address">{href}</p>
      <div className="reader-actions">
        <button type="button" className="plain" onClick={onClose}>
          {text.cancel}
        </button>
        <button type="button" className="primary" onClick={onOpen}>
          {text.open}
        </button>
      </div>
    </Modal>
  );
}

export function ImageZoom({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  const text = useText(texts);
  const [zoom, setZoom] = useState(1);
  const change = (step: number) => setZoom((old) => Math.max(1, Math.min(6, old * step)));
  return (
    <Modal label={text.image} className="reader-zoom" onClose={onClose}>
      <div className="reader-zoom-area">
        <img
          src={src}
          alt={alt}
          style={{ width: `${zoom * 100}%`, height: `${zoom * 100}%` }}
          onClick={() => setZoom((old) => (old > 1 ? 1 : 2.5))}
        />
      </div>
      <div className="reader-zoom-tools">
        <button type="button" aria-label={text.zoomOut} disabled={zoom <= 1} onClick={() => change(1 / 1.5)}>
          <Icon name="minus" />
        </button>
        <button type="button" aria-label={text.zoomIn} disabled={zoom >= 6} onClick={() => change(1.5)}>
          <Icon name="plus" />
        </button>
        <button type="button" aria-label={text.close} onClick={onClose}>
          <Icon name="close" />
        </button>
      </div>
    </Modal>
  );
}
