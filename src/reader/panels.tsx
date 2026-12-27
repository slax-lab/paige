import { useEffect, useMemo, useRef, useState } from "react";
import { call } from "../api";
import type { BookDetail, Bookmark, Commands, Highlight, Place, SearchHit, TocItem } from "../commands";
import { useText } from "../ui/text";
import { setTheme, useTheme } from "../ui/theme";
import { findFonts, type HanFont, hanFonts, type LatinFont, latinFonts, likeOf, useInstalledFonts } from "./fonts";
import { Icon } from "./icons";
import { changeSettings, limits, type Typesetting, useSettings } from "./settings";
import { texts } from "./text";

export type GoTo = (place: Pick<Place, "unit" | "start"> & Partial<Place>) => void;

/** Returns the contents as one list in reading order. */
export function flatten(items: TocItem[], depth = 0): (TocItem & { depth: number })[] {
  return items.flatMap((item) => [{ ...item, depth }, ...flatten(item.children, depth + 1)]);
}

/** Finds the entry of the contents for a position. Entries of other books can have a wrong order, so it looks at all. */
export function currentEntry(entries: TocItem[], detail: BookDetail, index: number, offset: number): number {
  let best = -1;
  let bestKey = -1;
  const order = new Map(detail.units.map((unit, position) => [unit.unit, position]));
  for (const [position, entry] of entries.entries()) {
    const unit = order.get(entry.unit) ?? -1;
    if (unit < 0 || unit > index || (unit === index && entry.start > offset)) continue;
    const key = unit * 1e9 + entry.start;
    if (key >= bestKey) {
      best = position;
      bestKey = key;
    }
  }
  return best;
}

export function ContentsPanel(props: { entries: (TocItem & { depth: number })[]; current: number; onGoTo: GoTo }) {
  const text = useText(texts);
  const active = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // New browsers return a promise here, and an effect must not return one.
    void active.current?.scrollIntoView({ block: "center" });
  }, []);
  if (!props.entries.length) return <p className="muted">{text.noContents}</p>;
  return (
    <ol className="reader-list">
      {props.entries.map((entry, index) => (
        <li key={index}>
          <button
            type="button"
            className="plain"
            ref={index === props.current ? active : undefined}
            aria-current={index === props.current ? "true" : undefined}
            style={{ paddingInlineStart: 12 + Math.min(entry.depth, 4) * 18 }}
            onClick={() => props.onGoTo(entry)}
          >
            {entry.title}
          </button>
        </li>
      ))}
    </ol>
  );
}

type Note = (Highlight & { kind: "highlight" }) | (Bookmark & { kind: "bookmark" });

/** How long a deleted note shows the way back. */
export const UNDO_TIME = 8000;

export function NotesPanel(props: {
  detail: BookDetail;
  highlights: Highlight[];
  bookmarks: Bookmark[];
  titleOf: (place: Place) => string;
  onGoTo: GoTo;
  onRemove: (kind: "highlight" | "bookmark", id: string) => void;
}) {
  const text = useText(texts);
  const { detail, highlights, bookmarks } = props;
  const [removed, setRemoved] = useState<Note[]>([]);
  const [failed, setFailed] = useState<Note>();
  const items = useMemo(() => {
    const order = new Map(detail.units.map((unit, index) => [unit.unit, index]));
    const all: (Note & { gone?: Note })[] = [
      ...highlights.map((item) => ({ ...item, kind: "highlight" as const })),
      ...bookmarks.map((item) => ({ ...item, kind: "bookmark" as const })),
    ];
    const present = new Set(all.map(({ id }) => id));
    all.push(...removed.filter(({ id }) => !present.has(id)).map((item) => ({ ...item, gone: item })));
    const position = (place: Place) => (order.get(place.unit) ?? 0) * 1e9 + place.start;
    return all.sort((a, b) => position(a.place) - position(b.place));
  }, [detail, highlights, bookmarks, removed]);

  const remove = (item: Note) => {
    setRemoved((old) => [...old.filter(({ id }) => id !== item.id), item]);
    setTimeout(() => setRemoved((old) => old.filter((other) => other !== item)), UNDO_TIME);
    props.onRemove(item.kind, item.id);
  };
  const restore = (note: Note) => {
    const { kind, ...item } = note;
    call("notes.restore", { kind, item } as Commands["notes.restore"]["args"]).catch(() => setFailed(note));
  };

  if (!items.length) return <p className="muted">{text.noNotes}</p>;
  return (
    <ul className="reader-list">
      {items.map(({ gone, ...item }) => (
        <li key={item.id} className="reader-note">
          {gone ? (
            <button type="button" className="plain" onClick={() => restore(gone)}>
              <span className="muted small" role="status">
                {failed === gone ? text.failed : text.removed}
              </span>
              <strong>{text.undo}</strong>
            </button>
          ) : (
            <>
          <button type="button" className="plain" onClick={() => props.onGoTo(item.place)}>
            <span className="muted small">{props.titleOf(item.place)}</span>
            {item.kind === "highlight" ? (
              <>
                <span className="reader-quote">
                  {item.place.quote}
                </span>
                {item.note && <span className="reader-note-body">{item.note}</span>}
              </>
            ) : (
              <span className="reader-bookmark">
                <Icon name="bookmark" filled />
                <span>{item.place.quote || item.title}</span>
              </span>
            )}
          </button>
          <button
            type="button"
            className="plain reader-icon"
            aria-label={text.remove}
            title={text.remove}
            onClick={() => remove(item)}
          >
            <Icon name="close" />
          </button>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

export function SearchPanel(props: {
  bookId: string;
  /** The panel keeps its results while it is closed. */
  state: SearchState;
  onChange: (state: SearchState) => void;
  titleOf: (place: Place) => string;
  onGoTo: (place: Place) => void;
}) {
  const text = useText(texts);
  const { bookId, state, onChange } = props;
  const [query, setQuery] = useState(state.query);
  const [failed, setFailed] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const latest = useRef(state.query);
  useEffect(() => field.current?.focus(), []);

  const search = async (value: string) => {
    const next = value.trim();
    if (next === latest.current) return;
    latest.current = next;
    setFailed(false);
    if (!next) return onChange({ query: "", hits: [] });
    onChange({ query: next });
    try {
      const hits = await call("book.search", { id: bookId, query: next });
      if (latest.current === next) onChange({ query: next, hits });
    } catch {
      if (latest.current !== next) return;
      latest.current = "";
      setFailed(true);
      onChange({ query: next, hits: [] });
    }
  };
  // Search while the user writes, but not in the middle of a Chinese word.
  useEffect(() => {
    const timer = setTimeout(() => !composing.current && void search(query), 250);
    return () => clearTimeout(timer);
  }, [query]);

  return (
    <>
      <input
        ref={field}
        type="search"
        className="reader-search"
        value={query}
        placeholder={text.searchPlaceholder}
        aria-label={text.searchPlaceholder}
        onChange={(event) => setQuery(event.target.value)}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={(event) => {
          composing.current = false;
          void search(event.currentTarget.value);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) void search(query);
        }}
      />
      {state.query && (
        <p className="muted small" role="status">
          {failed
            ? text.failed
            : !state.hits
              ? text.searching
              : state.hits.length
                ? text.results(state.hits.length)
                : text.noResults}
        </p>
      )}
      <ul className="reader-list">
        {state.hits?.map((hit, index) => {
          const title = props.titleOf(hit.place);
          const before = state.hits?.[index - 1];
          return (
            <li key={`${hit.place.unit}:${hit.place.start}`} className="reader-hit">
              {(!before || props.titleOf(before.place) !== title) && <h3 className="muted small">{title}</h3>}
              <button type="button" className="plain" onClick={() => props.onGoTo(hit.place)}>
                <span>
                  {hit.before}
                  <mark>{hit.place.quote}</mark>
                  {hit.after}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}

export interface SearchState {
  query: string;
  /** Not set while the search runs. */
  hits?: SearchHit[];
}

function Choice<T extends string>(props: {
  label: string;
  value: T;
  options: Partial<Record<T, string>>;
  onSelect: (value: T) => void;
}) {
  return (
    <div className="reader-choice" role="radiogroup" aria-label={props.label}>
      <span className="muted small">{props.label}</span>
      <div>
        {(Object.entries(props.options) as [T, string][]).map(([value, name]) => (
          <button
            type="button"
            role="radio"
            key={value}
            data-value={value}
            aria-checked={props.value === value}
            onClick={() => props.onSelect(value)}
          >
            {name}
          </button>
        ))}
      </div>
    </div>
  );
}

/** The page waits this many milliseconds, so it does not change for each node that a fast finger passes. */
const SLIDE_TIME = 60;
/** More nodes than this stand too close together to see them. */
const MAX_NODES = 13;

/** A line with nodes. The thumb shows the name of the setting, or its value. */
function Slider({ name, value: shown }: { name: keyof typeof limits; value?: boolean }) {
  const text = useText(texts);
  const saved = useSettings()[name];
  const [value, setValue] = useState(saved);
  const timer = useRef<number>(undefined);
  const { min, max, step } = limits[name];
  const count = Math.round((max - min) / step);
  const change = (next: number) => {
    setValue(next);
    clearTimeout(timer.current);
    // This also runs after the panel closes, so no change gets lost.
    timer.current = window.setTimeout(() => changeSettings({ [name]: next }), SLIDE_TIME);
  };
  const [less, more] = text.ends[name];
  const at = (value - min) / (max - min);
  // The thumb would cover a part of the label. The two short lines have less space.
  const near = name === "size" || name === "weight" ? 0.12 : 0.27;
  return (
    <div className="reader-slider" data-name={name} style={{ ["--at" as string]: at }}>
      <span className="reader-slider-line" aria-hidden="true">
        <span style={{ opacity: at < near ? 0 : 1 }}>{less}</span>
        {count < MAX_NODES &&
          Array.from({ length: count - 1 }, (_, index) => (
            <i key={index} style={{ ["--node" as string]: (index + 1) / count }} />
          ))}
        <span style={{ opacity: at > 1 - near ? 0 : 1 }}>{more}</span>
      </span>
      <input
        type="range"
        aria-label={text[name]}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => change(Number(event.target.value))}
      />
      <span className="reader-slider-thumb" aria-hidden="true">
        {shown ? value : text[name]}
      </span>
    </div>
  );
}

/** Looks at the chapters on the page, because the language in the file is often wrong. A cover has no text. */
const isChinese = () => document.querySelector('.book-text:is([data-script="han"], :lang(zh))') !== null;

/** An English book with some Chinese words or with a translation needs both fonts. */
const hasChinese = () =>
  isChinese() || [...document.querySelectorAll(".book-text")].some((text) => /[\u3400-\u9fff]/.test(text.textContent ?? ""));

const names = <T extends HanFont | LatinFont>(fonts: Record<T, { name: string }>, installed: ReadonlySet<string>) =>
  Object.fromEntries(
    Object.entries<{ name: string }>(fonts)
      .filter(([id]) => installed.has(id))
      .map(([id, { name }]) => [id, name]),
  ) as Partial<Record<T, string>>;

export function LayoutPanel() {
  const text = useText(texts);
  const [chinese] = useState(isChinese);
  const [both] = useState(hasChinese);
  const settings = useSettings();
  const theme = useTheme();
  const installed = useInstalledFonts();
  useEffect(() => findFonts([...Object.keys(hanFonts), ...Object.keys(latinFonts)]), []);
  // Latin text has no Kai, so it shows the serif font then.
  const like = likeOf(settings.font);
  return (
    <div className="reader-layout">
      <Slider name="size" value />
      <Slider name="weight" />
      <div className="reader-sliders">
        <Slider name="margin" />
        <Slider name="lineHeight" />
      </div>
      <Choice
        label={text.theme}
        value={settings.sepia && theme !== "dark" && theme !== "eink" ? "sepia" : theme}
        options={text.themes}
        onSelect={(value) => {
          changeSettings({ sepia: value === "sepia" });
          setTheme(value === "sepia" ? "light" : value);
        }}
      />
      {both ? (
        <>
          <Choice<Typesetting["font"]>
            label={text.hanFont}
            value={settings.font}
            options={{ ...text.fonts, ...names(hanFonts, installed) }}
            onSelect={(font) => changeSettings({ font })}
          />
          <Choice<Typesetting["latin"]>
            label={text.latinFont}
            value={settings.latin}
            options={{ auto: text.autoFont, ...names(latinFonts, installed) }}
            onSelect={(latin) => changeSettings({ latin })}
          />
        </>
      ) : (
        <Choice<keyof typeof text.otherFonts | LatinFont>
          label={text.font}
          value={settings.latin !== "auto" ? settings.latin : settings.font === "book" ? "book" : like === "sans" ? "sans" : "serif"}
          options={{ ...text.otherFonts, ...names(latinFonts, installed) }}
          onSelect={(font) =>
            changeSettings(font === "book" || font === "serif" || font === "sans" ? { font, latin: "auto" } : { latin: font })
          }
        />
      )}
      <Choice label={text.mode} value={settings.mode} options={text.modes} onSelect={(mode) => changeSettings({ mode })} />
      {settings.mode === "paged" && (
        <div className="reader-wide-only">
          <Choice label={text.pages} value={settings.pages} options={text.pageChoices} onSelect={(pages) => changeSettings({ pages })} />
        </div>
      )}
      <label className="reader-check">
        <input
          type="checkbox"
          checked={settings.align === "justify" || (settings.align === "auto" && chinese)}
          onChange={(event) => changeSettings({ align: event.target.checked ? "justify" : "start" })}
        />
        {text.justify}
      </label>
    </div>
  );
}
