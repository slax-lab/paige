import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { call } from "../api";
import type { DictionaryEntry, Highlight, HighlightColor } from "../commands";
import { useText } from "../ui/text";
import { Icon } from "./icons";
import { texts } from "./text";

export const colors: HighlightColor[] = ["yellow", "green", "blue", "pink"];

export interface Anchor {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** A small window next to a part of the text. */
export function Popover({ anchor, label, children }: { anchor: Anchor; label: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: 0, top: 0 });

  useLayoutEffect(() => {
    const element = box.current;
    const frame = element?.parentElement?.getBoundingClientRect();
    if (!element || !frame) return;
    const place = () => {
      const { offsetWidth: width, offsetHeight: height } = element;
      const gap = 10;
      const limit = (value: number, low: number, high: number) => Math.max(low, Math.min(value, high));
      const above = anchor.top - frame.top - height - gap;
      const below = anchor.bottom - frame.top + gap;
      // iPhones show their own menu above the selection, so this one goes below it.
      const touch = matchMedia("(pointer: coarse)").matches;
      const fitsBelow = below + height < frame.height - gap;
      const useAbove = above > gap && !(touch && fitsBelow);
      setPosition({
        left: limit((anchor.left + anchor.right - width) / 2 - frame.left, 8, frame.width - width - 8),
        top: limit(useAbove ? above : below, 8, frame.height - height - 8),
      });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(element);
    return () => observer.disconnect();
  }, [anchor]);

  return (
    <div ref={box} className="reader-popover" role="dialog" aria-label={label} style={position}>
      {children}
    </div>
  );
}

export function Colors({ value, onSelect }: { value?: HighlightColor; onSelect: (color: HighlightColor) => void }) {
  const text = useText(texts);
  return (
    <div className="reader-colors">
      {colors.map((color) => (
        <button
          type="button"
          key={color}
          data-style={color}
          aria-label={`${text.highlight} · ${text.colors[color]}`}
          aria-pressed={value === color}
          title={text.colors[color]}
          // The press must not remove the selection.
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => onSelect(color)}
        />
      ))}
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
  highlight?: Highlight;
  onColor: (color: HighlightColor) => void;
  onNote: () => void;
  onCopy: () => void;
  onAsk: () => void;
  onRemove?: () => void;
}) {
  const text = useText(texts);
  const { anchor, word, highlight, onColor, onNote, onCopy, onAsk, onRemove } = props;
  const items: [string, () => void][] = [
    [text.writeNote, onNote],
    [text.copy, onCopy],
    [text.ask, onAsk],
  ];
  if (onRemove) items.push([text.remove, onRemove]);
  return (
    <Popover anchor={anchor} label={text.highlight}>
      {highlight?.note && <p className="reader-note-preview">{highlight.note}</p>}
      <Colors value={highlight?.color} onSelect={onColor} />
      <div className="reader-actions">
        {items.map(([label, run]) => (
          <button
            type="button"
            className="plain"
            key={label}
            onPointerDown={(event) => event.preventDefault()}
            onClick={run}
          >
            {label}
          </button>
        ))}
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
  color: HighlightColor;
  /** The color of the highlight, if the note is not new. */
  savedColor?: HighlightColor;
  /** The text changed. An empty text means that there is nothing to keep. */
  onDraft: (note: string, color: HighlightColor) => void;
  onSave: (note: string, color: HighlightColor) => void;
  onClose: () => void;
}) {
  const text = useText(texts);
  const [note, setNote] = useState(props.draft ?? props.note);
  const [color, setColor] = useState(props.color);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => field.current?.focus(), []);
  const finished = useRef(false);
  const leave = useRef(() => {});
  leave.current = () => {
    if (finished.current || (props.failed && note === props.draft && color === props.color)) return;
    // A new note without text is nothing. In a saved one, the user can remove the text or change only the color.
    const changed = props.savedColor ? note !== props.note || color !== props.savedColor : note.trim() !== "";
    if (changed) props.onSave(note, color);
  };
  const change = (nextNote: string, nextColor: HighlightColor) => {
    setNote(nextNote);
    setColor(nextColor);
    props.onDraft(nextNote.trim() && nextNote !== props.note ? nextNote : "", nextColor);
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
          props.onSave(note, color);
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
          onChange={(event) => change(event.target.value, color)}
        />
        <Colors value={color} onSelect={(next) => change(note, next)} />
        <div className="reader-actions">
          <button
            type="button"
            className="plain"
            onClick={() => {
              finished.current = true;
              props.onDraft("", color);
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
