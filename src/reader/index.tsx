import { type MouseEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type CallError, call, on } from "../api";
import type { BookDetail, Highlight, NoteDraft, Place, PluginItem, UnitContent } from "../commands";
import { AskPanel, ChapterHint, ChapterPanel, ReturnLine, useReturn } from "../learn";
import { reportError } from "../log/report";
import { closeTopDialog } from "../ui/Dialog";
import { dismissVoice } from "../voice/dismiss";
import { useLanguage, useText } from "../ui/text";
import { percentOf, useBookProgress } from "../ui/useBookProgress";
import { useData } from "../ui/useData";
import { Drafts } from "./drafts";
import { Engine, type Position } from "./engine";
import { footnote, isNoteLink } from "./footnotes";
import { families, findFonts, useInstalledFonts } from "./fonts";
import { Icon, type IconName } from "./icons";
import { openExternal } from "./openExternal";
import {
  ContentsPanel,
  currentEntry,
  flatten,
  type GoTo,
  LayoutPanel,
  NotesPanel,
  SearchPanel,
  type SearchState,
  UNDO_TIME,
} from "./panels";
import { known, PluginNote, PluginPanel, PluginsPanel } from "./plugins";
import { type Anchor, anchorAt, ExternalLink, Footnote, ImageZoom, NoteEditor, Popover, SelectionMenu, singleWord } from "./popups";
import { ChapterEnds, samePlace, useSavePlace } from "./progress";
import { useReadingTime } from "./time";
import "./reader.css";
import { boldOf, showsTranslation, showTranslation, useSettings } from "./settings";
import { texts } from "./text";
import { watchTouch } from "./touchSelection";
import { openTranslation, TranslationPanel } from "./translation";
import type { Mark } from "./view";

type OwnPanel = "contents" | "notes" | "chapter" | "ask" | "search" | "layout" | "plugins" | "translation";
type PanelName = OwnPanel | `plugin:${string}`;

type Popup =
  | { type: "tools"; anchor: Anchor }
  /** Without an anchor there is no menu, for example while the finger still moves. */
  | { type: "selection"; place: Place; copy: string; anchor?: Anchor; touch: boolean; continues?: boolean; room?: number }
  | { type: "highlight"; id: string; anchor: Anchor }
  | { type: "note"; place: Place; highlight?: Highlight; anchor: Anchor; draft?: string; failed?: boolean }
  | { type: "footnote"; content: HTMLElement | string; anchor: Anchor; target?: { unit: string; start: number } }
  | { type: "plugin"; item: PluginItem; anchor: Anchor }
  | { type: "image"; src: string; alt: string }
  | { type: "link"; href: string };

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement && target.closest("input, textarea, select, [contenteditable]") !== null;

/** All highlights look the same. Older versions had four colors, and the data keeps the color for them. */
const COLOR = "yellow";

/** The box can still move in the direction of the wheel. */
function canScroll(box: Element, { deltaX, deltaY }: WheelEvent): boolean {
  const more = (delta: number, position: number, size: number, visible: number) =>
    delta < 0 ? position > 1 : delta > 0 && position + visible < size - 1;
  return Math.abs(deltaX) > Math.abs(deltaY)
    ? more(deltaX, box.scrollLeft, box.scrollWidth, box.clientWidth)
    : more(deltaY, box.scrollTop, box.scrollHeight, box.clientHeight);
}

/**
 * `place` changes when the user opens a note or a question from another page.
 * `recap` opens the panel of the chapter, so a new user sees the recap first.
 */
export function Reader(props: { bookId: string; place?: Place; recap?: boolean; onClose: () => void }) {
  const { bookId, place, recap, onClose } = props;
  const text = useText(texts);
  const [detail, setDetail] = useState<BookDetail>();
  const [error, setError] = useState<string>();
  const [slow, setSlow] = useState(false);

  const open = useCallback(() => {
    let active = true;
    const timer = setTimeout(() => active && setSlow(true), 300);
    call("book.open", { id: bookId }).then(
      (next) => {
        if (!active) return;
        setDetail(next);
        setError(undefined);
      },
      (reason: CallError) => active && setError(reason.code),
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [bookId]);
  useEffect(open, [open]);

  // The back button of Android, while the book is not on the page. After that, `OpenBook` handles it.
  const waiting = !detail || !!error;
  useEffect(() => {
    if (!waiting) return;
    const back = (event: Event) => {
      event.preventDefault();
      onClose();
    };
    window.addEventListener("paige:back", back);
    return () => window.removeEventListener("paige:back", back);
  }, [waiting, onClose]);

  if (error === "notReady") return slow ? <Arriving bookId={bookId} onArrive={open} onClose={onClose} /> : <div className="reader-message" />;
  if (error) {
    return (
      <div className="reader-message">
        <p role="alert">{text.errors[error] ?? text.errors.other}</p>
        <button type="button" onClick={onClose}>
          {text.back}
        </button>
      </div>
    );
  }
  if (!detail) return <div className="reader-message">{slow && <p className="muted">{text.opening}</p>}</div>;
  return <OpenBook detail={detail} place={place} recap={recap} onClose={onClose} onError={setError} />;
}

/** The file is on another device. The core gets it after the first try to open the book. */
function Arriving({ bookId, onArrive, onClose }: { bookId: string; onArrive: () => void; onClose: () => void }) {
  const text = useText(texts);
  const download = useBookProgress()?.download;
  const own = download?.bookId === bookId ? download : undefined;
  useEffect(() => {
    // The file possibly came before this listener.
    onArrive();
    return on("records.changed", ({ kinds }) => kinds.includes("book") && onArrive());
  }, [onArrive]);
  return (
    <div className="reader-message">
      <p role="status">
        {own
          ? (own.active ? text.arriving : text.arrivalPaused)(percentOf(own))
          : download?.active
            ? text.nextBook
            : text.onOtherDevice}
      </p>
      {own && <progress value={own.done} max={own.size} aria-hidden="true" />}
      <button type="button" onClick={onClose}>
        {text.back}
      </button>
    </div>
  );
}

function OpenBook(props: {
  detail: BookDetail;
  place?: Place;
  recap?: boolean;
  onClose: () => void;
  onError: (code: string) => void;
}) {
  const { detail, onClose } = props;
  const { id: bookId, title } = detail.book;
  const text = useText(texts);
  const settings = useSettings();
  const language = useLanguage();
  const installed = useInstalledFonts();
  useEffect(() => findFonts(["sourceSerif", settings.font, settings.latin]), [settings.font, settings.latin]);
  const family = families(settings);
  const host = useRef<HTMLDivElement>(null);
  const engine = useRef<Engine>(null);
  const [position, setPosition] = useState<Position>();
  // A new user sees the toolbar first, and with it the way back to the shelf.
  const [bars, setBars] = useState(props.recap === true);
  const [panel, setPanel] = useState<PanelName | undefined>(props.recap ? "chapter" : undefined);
  const [popup, setPopup] = useState<Popup>();
  const [asked, setAsked] = useState<Place>();
  const [found, setFound] = useState<Place>();
  const [search, setSearch] = useState<SearchState>({ query: "" });
  const [message, setMessage] = useState<string>();
  /** The user just turned on the translations, but this page has none. */
  const translated = showsTranslation(settings, bookId);
  const [untranslated, setUntranslated] = useState(false);
  /** The button changed the setting, and the page did not change yet. */
  const toggled = useRef(false);
  /** The places before each jump. */
  const [history, setHistory] = useState<Place[]>([]);
  const [turnsAfterJump, setTurnsAfterJump] = useState(0);
  /** The chapter before this one had one page, and the user just turned it. */
  const [passed, setPassed] = useState<string>();
  /** The chapter panel shows this unit and not the current one. */
  const [reviewed, setReviewed] = useState<string>();
  const { save, isOwn } = useSavePlace(bookId);
  const time = useReadingTime(bookId);
  /** The newer place of another device, and the pages that the user turned since it arrived. */
  const [elsewhere, setElsewhere] = useState<{ place: Place; progress: number; turns: number }>();
  const { returned, reading, close: closeReturn } = useReturn(detail.book.openedAt);
  const latest = useRef({ position, popup, panel, bars, onClose });
  latest.current = { position, popup, panel, bars, onClose };

  // ---- The text ----

  const loadUnit = useMemo(() => {
    const known = new Map<string, Promise<UnitContent>>();
    return (unit: string) => {
      const running = known.get(unit) ?? call("book.unit", { id: bookId, unit });
      known.delete(unit);
      known.set(unit, running);
      running.catch(() => known.delete(unit));
      for (const old of known.keys()) {
        if (known.size <= 6) break;
        known.delete(old);
      }
      return running;
    };
  }, [bookId]);

  const translation = useData(
    () => call("translation.state", { bookId }),
    ["translation", "translationWork", "translationPart", "progress"],
    [bookId],
  );
  useEffect(
    () =>
      on("records.changed", ({ kinds }) => {
        const reader = engine.current;
        // The second kind has the switch of the translation.
        if (!reader || !(kinds.includes("translationPart") || kinds.includes("bookPlugin"))) return;
        void reader.refreshTranslation().then(() => setUntranslated((old) => old && !reader.hasTranslation()));
      }),
    [],
  );

  const plugins = useData(
    () => call("plugins.book", { bookId }),
    ["plugin", "bookPlugin", "bookPluginWork", "bookPluginPart", "translation", "translationPart"],
    [bookId],
  );
  const results = useData(() => call("plugins.items", { bookId }), ["plugin", "bookPlugin", "bookPluginPart"], [bookId]);
  const active = plugins.data?.plugins.filter((plugin) => plugin.on) ?? [];
  const hasTranslation = translation.data?.available === true && plugins.data?.translation === true;
  const openPlugin = active.find(({ id }) => panel === `plugin:${id}`);
  // Another device can turn a plugin off while its panel is open.
  const isGone = plugins.data !== undefined && ((panel?.startsWith("plugin:") && !openPlugin) || (panel === "translation" && !plugins.data.translation));
  useEffect(() => {
    if (isGone) setPanel(undefined);
  }, [isGone]);
  /** The results of the plugins with this display. */
  const shownAs = (display: "marks" | "below") => {
    const ids = new Set(plugins.data?.plugins.filter(({ on, show }) => on && show.includes(display)).map(({ id }) => id));
    return results.data?.filter(({ pluginId }) => ids.has(pluginId)) ?? [];
  };
  const marked = useMemo(() => shownAs("marks"), [plugins.data, results.data]);
  const below = useMemo(() => shownAs("below"), [plugins.data, results.data]);
  useEffect(() => engine.current?.setBelow(below), [below, detail, loadUnit]);

  const pack = useData(() => call("learn.pack", { bookId }), [], [bookId]);
  const ends = useMemo(
    () => new ChapterEnds(bookId, detail.units.map((unit) => unit.unit)),
    [bookId, detail],
  );
  useEffect(() => {
    if (pack.data !== undefined || pack.error) ends.setPack(pack.data ?? null);
  }, [ends, pack.data, pack.error]);
  /**
   * The user moved in the book. Before that, this device has no place of its own to save.
   * A new user has no other device, and the app selected the start in the middle of the book. So that place counts.
   */
  const touched = useRef(props.recap === true);
  /** The page on the screen, for the ghost that a large picture leaves on electronic paper. */
  const shown = useRef<{ index: number; page: number; picture: boolean }>(undefined);
  const moved = useRef((_: Position) => {});
  moved.current = (next) => {
    const activity = window.PaigeActivity;
    if (activity) {
      const { index, page } = next;
      const old = shown.current;
      if (next.reason !== "layout" && old?.picture && (old.index !== index || old.page !== page)) activity.refreshScreen();
      shown.current = { index, page, picture: engine.current?.hasLargePicture() ?? false };
    }
    const before = position;
    // In scroll mode, a jump also ends with a scroll event. The text did not move then, so it is no turn.
    const turnedPage = next.reason === "turn" && (next.index !== before?.index || next.page !== before.page);
    const turned = turnedPage || (next.reason === "turn" && next.start !== before?.start);
    if (turned || next.reason === "jump") {
      touched.current = true;
      time.read();
    }
    time.show(engine.current?.pageText(next) ?? "");
    setPosition(next);
    if (next.reason !== "layout") {
      setUntranslated(false);
      reading();
      const short = turned && before?.pages === 1 && before.atEnd && next.index === before.index + 1;
      if (short) setPassed(detail.units[before.index]?.unit);
      else if (next.index !== before?.index || next.page > 0) setPassed(undefined);
      // In scroll mode, the menu of selected text moves with the text.
      const kept = next.reason === "turn" && settings.mode === "scroll" && latest.current.popup?.type === "selection";
      if (!kept) setPopup((old) => (old?.type === "note" || old?.type === "image" || old?.type === "link" ? old : undefined));
      const start = engine.current?.place(next.start);
      if (start && touched.current) save(start, next.progress);
    }
    // One movement of a finger in scroll mode has many events, so only a whole page counts.
    if (turnedPage) {
      setTurnsAfterJump((count) => count + 1);
      setElsewhere((old) => (old && old.turns < 4 ? { ...old, turns: old.turns + 1 } : undefined));
    }
    if (turned) {
      // In scroll mode the line has its own space, and the text would move if the line went away now.
      if (settings.mode === "paged") closeReturn();
    }
    ends.move(next);
  };

  useEffect(() => {
    if (panel !== "chapter") setReviewed(undefined);
  }, [panel]);

  useEffect(() => {
    if (!bars || !translated) setUntranslated(false);
  }, [bars, translated]);

  // The menu belongs to the bar at the top, so it closes with the bar or when a panel opens.
  useEffect(() => {
    const close = () => setPopup((old) => (old?.type === "tools" ? undefined : old));
    close();
    // The button moves with the edge of the window.
    window.addEventListener("resize", close);
    return () => window.removeEventListener("resize", close);
  }, [bars, panel]);

  /** The engine has its first place. */
  const started = useRef(false);
  useEffect(() => {
    if (!host.current) return;
    const reader = new Engine({
      host: host.current,
      detail,
      load: loadUnit,
      translation: (unit) => call("translation.unit", { bookId, unit }),
      onMove: (next) => moved.current(next),
      onError: (error) => {
        reportError(error);
        setMessage(text.failed);
      },
    });
    engine.current = reader;
    return () => {
      reader.destroy();
      engine.current = null;
      started.current = false;
    };
  }, [detail, loadUnit]);

  useEffect(() => {
    const { mode, pages, size, margin } = settings;
    engine.current?.configure({ paged: mode === "paged", onePage: pages === "one", size, margin, translated });
    // A font that arrives changes the layout.
  }, [settings, installed, detail, loadUnit]);

  // After the layout, because that also adds the translations that waited.
  useEffect(() => {
    if (toggled.current && translated) setUntranslated(engine.current?.hasTranslation() === false);
    toggled.current = false;
  }, [translated]);

  useEffect(() => {
    const first = !started.current;
    started.current = true;
    if (props.place) {
      if (!first) remember();
      if (props.place.end > props.place.start) setFound(props.place);
      void engine.current?.goTo(props.place, first ? "open" : "jump");
    } else if (first) {
      const start = detail.place ?? { unit: detail.units[0]?.unit ?? "", start: 0 };
      void engine.current?.goTo(start, "open");
    }
  }, [props.place, detail]);

  // Another device can send a newer place while the book is open. The page goes there only if the user did not move yet.
  // After that, the user decides with one tap.
  const lastSeen = useRef(detail.place);
  useEffect(
    () =>
      on("records.changed", async ({ kinds, remote }) => {
        if (!remote || !kinds.includes("progress")) return;
        const next = await call("book.open", { id: bookId }).catch(() => undefined);
        const reader = engine.current;
        // The news can be about another book.
        if (!reader || !next?.place || samePlace(lastSeen.current, next.place) || isOwn(next.place)) return;
        lastSeen.current = next.place;
        if (reader.boxOf(next.place)) setElsewhere(undefined);
        else if (touched.current || latest.current.popup || props.place) {
          setElsewhere({ place: next.place, progress: next.book.progress, turns: 0 });
        } else void reader.goTo(next.place, "open");
      }),
    [bookId, props.place],
  );

  const remember = useCallback(() => {
    const { position } = latest.current;
    const here = position && (engine.current?.held() ?? engine.current?.place(position.start));
    if (!here) return;
    setHistory((old) => [...old.slice(-19), here]);
    setTurnsAfterJump(0);
    closeReturn();
  }, []);

  const phone = () => window.innerWidth < 720;

  const jump: GoTo = useCallback(
    (target) => {
      remember();
      if (phone()) setPanel(undefined);
      setBars(false);
      void engine.current?.goTo(target);
    },
    [remember],
  );

  const goBack = () => {
    const target = history[history.length - 1];
    if (!target) return;
    setHistory(history.slice(0, -1));
    setTurnsAfterJump(0);
    void engine.current?.goTo(target);
  };

  // ---- Notes and questions ----

  const notes = useData(() => call("notes.list", { bookId }), ["highlight", "bookmark"], [bookId]);
  const questions = useData(() => call("ai.questions", { bookId }), ["qa"], [bookId]);
  const highlights = notes.data?.highlights ?? [];
  const bookmarks = notes.data?.bookmarks ?? [];

  const marks = useMemo(() => {
    const all: Mark[] = [];
    for (const { id, place, note } of notes.data?.highlights ?? []) {
      all.push({ id, place, style: "line", sign: note ? "note" : undefined });
    }
    for (const { id, place } of questions.data ?? []) {
      if (place) all.push({ id, place, style: "question", sign: "question" });
    }
    for (const [index, { place }] of marked.entries()) all.push({ id: `plugin:${index}`, place, style: "plugin" });
    if (found) all.push({ id: "found", place: found, style: "found" });
    if (asked && panel === "ask") all.push({ id: "asked", place: asked, style: "chosen" });
    if (popup?.type === "note" && !popup.highlight) all.push({ id: "new", place: popup.place, style: "chosen" });
    return all;
  }, [notes.data, questions.data, marked, found, asked, panel, popup]);
  useEffect(() => engine.current?.setMarks(marks), [marks, detail, loadUnit]);

  const attempt = async (action: () => Promise<unknown>) => {
    try {
      await action();
      setMessage(undefined);
    } catch (error) {
      reportError(error);
      setMessage(text.failed);
    }
  };

  const saveHighlight = (place: Place) => {
    document.getSelection()?.removeAllRanges();
    setPopup(undefined);
    void attempt(() => call("notes.saveHighlight", { bookId, place, color: COLOR, note: "" }));
  };

  const drafts = useMemo(() => new Drafts(bookId), [bookId]);
  /** The notes that the app could not save the last time. */
  const [unsaved, setUnsaved] = useState<NoteDraft[]>([]);
  useEffect(() => {
    let active = true;
    call("notes.drafts", { bookId }).then((found) => active && setUnsaved(found), () => undefined);
    return () => {
      active = false;
    };
  }, [bookId]);

  /** The highlights that the user deleted in this opening of the book. */
  const deleted = useRef(new Set<string>());
  // The undo of a deletion also brings the offer back.
  const offers = unsaved.filter(({ id, note }) => {
    const current = highlights.find((item) => item.id === id);
    return current ? current.note !== note.trim() : !id || !deleted.current.has(id);
  });

  const isAt = (draft: NoteDraft, place: Place) => samePlace(draft.place, place) && draft.place.end === place.end;
  const draftOf = ({ place, highlight }: Popup & { type: "note" }, note: string): NoteDraft => {
    const saved = highlight && { note: highlight.note, color: highlight.color };
    return { id: highlight?.id, place, color: highlight?.color ?? COLOR, note, saved };
  };

  /** Opens the editor. It continues the unsaved text for this place, so no offer stays that could replace a newer note later. */
  const editNote = (place: Place, anchor: Anchor, highlight?: Highlight) => {
    const draft = unsaved.find((item) => (highlight && item.id === highlight.id) || isAt(item, place));
    if (!draft) return setPopup({ type: "note", place, highlight, anchor });
    setUnsaved((old) => old.filter((item) => item !== draft));
    const { note, saved } = draft;
    // The note can change after the user wrote this text, for example on another device. Then the user sees both texts.
    const newer = highlight?.note && highlight.note !== saved?.note && highlight.note !== note.trim();
    setPopup({
      type: "note",
      place,
      highlight,
      anchor,
      draft: newer ? `${highlight.note}\n\n${note}` : note,
    });
  };

  const continueNote = async (draft: NoteDraft) => {
    setBars(false);
    if (phone()) setPanel(undefined);
    if (!engine.current?.boxOf(draft.place)) {
      remember();
      await engine.current?.goTo(draft.place);
    }
    const frame = host.current?.getBoundingClientRect();
    if (!frame) return;
    const middle = { left: frame.left, right: frame.right, top: frame.top + frame.height / 2, bottom: frame.top + frame.height / 2 };
    // Another device can delete the highlight. Then the note becomes a new one.
    const highlight = highlights.find((item) => item.id === draft.id);
    editNote(draft.place, engine.current?.anchorOf(draft.place) ?? anchorAt(middle), highlight);
  };

  /** The user must never write a note again, so an error opens the editor with the text. */
  const saveNote = (from: Popup & { type: "note" }, note: string) => {
    const color = from.highlight?.color ?? COLOR;
    document.getSelection()?.removeAllRanges();
    const id = from.highlight?.id;
    drafts
      .settled()
      .then(() => call("notes.saveHighlight", { id, bookId, place: from.place, color, note }))
      .then(
        () => {
          setMessage(undefined);
          setUnsaved((old) => old.filter((item) => !isAt(item, from.place)));
        },
        () => {
          setMessage(text.failed);
          setPopup({ ...from, draft: note, failed: true });
          // The user can leave the editor now, and continue later.
          if (note.trim()) setUnsaved((old) => [...old.filter((item) => !isAt(item, from.place)), draftOf(from, note)]);
        },
      );
  };

  const remove = (kind: "highlight" | "bookmark", id: string) => {
    setPopup(undefined);
    deleted.current.add(id);
    void attempt(() => call("notes.delete", { kind, id }));
  };

  /** The highlights that the user deleted in the text a moment ago. The page offers the last one. */
  const [removed, setRemoved] = useState<{ item: Highlight; failed: boolean }[]>([]);
  const offerUndo = (item: Highlight, failed: boolean) => {
    const offer = { item, failed };
    setRemoved((old) => [...old.filter((other) => other.item.id !== item.id), offer]);
    setTimeout(() => setRemoved((old) => old.filter((other) => other !== offer)), UNDO_TIME);
  };
  const removeInText = (item: Highlight) => {
    setPopup(undefined);
    deleted.current.add(item.id);
    void attempt(async () => {
      await call("notes.delete", { kind: "highlight", id: item.id });
      offerUndo(item, false);
    });
  };
  const restore = (item: Highlight) =>
    call("notes.restore", { kind: "highlight", item }).then(
      () => setRemoved((old) => old.filter((other) => other.item.id !== item.id)),
      // The text of the note exists only here now, so the offer stays and its time starts again.
      () => offerUndo(item, true),
    );
  const undo = removed[removed.length - 1];

  const ask = (place?: Place) => {
    document.getSelection()?.removeAllRanges();
    setPopup(undefined);
    setAsked(place);
    setPanel("ask");
    setBars(false);
  };

  /** Continues the selection of a finger on the next page. */
  const selectNextPage = () => {
    const reader = engine.current;
    if (!reader?.continueSelection()) return;
    setFound(undefined);
    const chosen = reader.selection();
    if (!chosen) return;
    // The reader needs the next lines to move the end.
    const room = settings.size * settings.lineHeight * 3;
    setPopup({ type: "selection", ...chosen, anchor: reader.anchorOf(chosen.place), touch: true, continues: reader.continues, room });
  };

  const copy = (place: Place) => {
    // The quote of a long selection is shorter than the selection.
    const chosen = popup?.type === "selection" ? popup.copy : undefined;
    void attempt(() => navigator.clipboard.writeText(chosen || place.quote));
    document.getSelection()?.removeAllRanges();
    setPopup(undefined);
  };

  const unit = position ? (detail.units[position.index]?.unit ?? "") : "";
  const pageBookmarks = bookmarks.filter(
    ({ place }) => position && place.unit === unit && place.start >= position.start && place.start < Math.max(position.end, position.start + 1),
  );

  const toggleBookmark = () => {
    if (pageBookmarks.length) {
      for (const { id } of pageBookmarks) remove("bookmark", id);
      return;
    }
    const place = position && engine.current?.place(position.start);
    if (place) void attempt(() => call("notes.saveBookmark", { bookId, place, title: chapterTitle || title }));
  };

  // ---- Contents ----

  const entries = useMemo(() => flatten(detail.toc), [detail]);
  const current = position ? currentEntry(entries, detail, position.index, position.start) : -1;
  const chapterTitle = entries[current]?.title ?? (position && detail.units[position.index]?.title) ?? "";
  const titleOf = useCallback(
    (place: Place) => {
      const index = detail.units.findIndex((item) => item.unit === place.unit);
      return entries[currentEntry(entries, detail, index, place.start)]?.title ?? detail.units[index]?.title ?? "";
    },
    [detail, entries],
  );

  /** Goes to a sentence and marks it until the next page turn. */
  const show = (place: Place) => {
    setFound(place);
    jump(place);
  };

  const elsewhereTitle = elsewhere && titleOf(elsewhere.place);
  const elsewhereName =
    elsewhereTitle && elsewhereTitle !== chapterTitle ? elsewhereTitle : `${Math.round((elsewhere?.progress ?? 0) * 100)}%`;

  // ---- Input ----

  const turn = useCallback((step: 1 | -1, animate = false) => {
    setBars(false);
    setFound(undefined);
    void engine.current?.turn(step, animate);
  }, []);

  useEffect(() => {
    const volume = (event: Event) => {
      const { popup, panel } = latest.current;
      if (popup || panel || document.querySelector("dialog[open]")) return;
      turn((event as CustomEvent<string>).detail === "up" ? -1 : 1);
    };
    /** The back button of Android. */
    const back = (event: Event) => {
      event.preventDefault();
      const { popup, panel } = latest.current;
      if (dismissVoice() || closeTopDialog()) return;
      if (popup) setPopup(undefined);
      else if (panel) setPanel(undefined);
      else latest.current.onClose();
    };
    const key = (event: KeyboardEvent) => {
      // These keys belong to the input method. Safari reports them with the key code 229.
      if (event.isComposing || event.keyCode === 229) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setPanel("search");
        return;
      }
      if (event.key === "Escape") {
        const { popup, panel, bars } = latest.current;
        if (event.defaultPrevented || document.querySelector("dialog[open]")) return;
        if (popup) setPopup(undefined);
        else if (panel) setPanel(undefined);
        else setBars(!bars);
        return;
      }
      if (event.altKey || event.metaKey || event.ctrlKey || isTyping(event.target)) return;
      if (document.querySelector("dialog[open]")) return;
      // Space and the arrow keys belong to a control that has the focus.
      const control = event.target instanceof HTMLElement && event.target.closest("button, [role=radio], .reader-panel");
      if (control && [" ", "Enter"].includes(event.key)) return;
      const rtl = detail.direction === "rtl";
      const paged = settings.mode === "paged";
      let step: 1 | -1 | undefined;
      if (event.key === "ArrowRight") step = rtl ? -1 : 1;
      else if (event.key === "ArrowLeft") step = rtl ? 1 : -1;
      else if (event.key === "PageDown" || (event.key === " " && !event.shiftKey)) step = 1;
      else if (event.key === "PageUp" || event.key === " ") step = -1;
      else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (paged) step = event.key === "ArrowDown" ? 1 : -1;
        else host.current?.scrollBy(0, event.key === "ArrowDown" ? 60 : -60);
        event.preventDefault();
      }
      if (!step) return;
      event.preventDefault();
      turn(step);
    };
    window.addEventListener("keydown", key);
    window.addEventListener("paige:volume", volume);
    window.addEventListener("paige:back", back);
    return () => {
      window.removeEventListener("paige:back", back);
      window.removeEventListener("keydown", key);
      window.removeEventListener("paige:volume", volume);
    };
  }, [turn, detail, settings.mode]);

  // The Android app sends the volume keys only while this is set. Otherwise they change the volume.
  const covered = popup !== undefined || panel !== undefined;
  useLayoutEffect(() => {
    if (covered) return;
    document.documentElement.dataset.reading = "true";
    return () => {
      delete document.documentElement.dataset.reading;
    };
  }, [covered]);

  // This is on the root, because shell.js gives the colour of the root to the bars of Android.
  useLayoutEffect(() => {
    if (!settings.sepia) return;
    document.documentElement.dataset.paper = "sepia";
    return () => {
      delete document.documentElement.dataset.paper;
    };
  }, [settings.sepia]);

  // The selection of text. On phones the handles change it after the finger is up, so this follows the selection itself.
  const pressed = useRef(false);
  const hadPopup = useRef(false);
  useEffect(() => {
    let timer = 0;
    const show = () => {
      if (pressed.current || engine.current?.selecting) return;
      const chosen = engine.current?.selection();
      if (!chosen) return;
      setBars(false);
      setPopup({ type: "selection", ...chosen, anchor: engine.current?.anchorOf(chosen.place), touch: false });
    };
    const change = () => {
      if (engine.current?.selecting) return;
      clearTimeout(timer);
      if (document.getSelection()?.isCollapsed !== false) {
        setPopup((old) => (old?.type === "selection" ? undefined : old));
      } else timer = window.setTimeout(show, 200);
    };
    // A mouse that stays at the edge with selected text turns the page, so a selection can continue there.
    let edge = 0;
    const move = (event: PointerEvent) => {
      const frame = host.current?.getBoundingClientRect();
      const selecting = pressed.current && document.getSelection()?.isCollapsed === false;
      const step = !frame || !selecting ? 0 : event.clientX > frame.right - 30 ? 1 : event.clientX < frame.left + 30 ? -1 : 0;
      if (!step) {
        clearTimeout(edge);
        edge = 0;
      } else if (!edge) {
        edge = window.setTimeout(() => turn(step === 1 === (detail.direction !== "rtl") ? 1 : -1), 700);
      }
    };
    const up = () => {
      pressed.current = false;
      clearTimeout(edge);
      edge = 0;
      clearTimeout(timer);
      timer = window.setTimeout(show, 30);
    };
    if (settings.mode === "paged") window.addEventListener("pointermove", move);
    document.addEventListener("selectionchange", change);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("selectionchange", change);
      clearTimeout(edge);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
  }, [settings.mode, detail, turn]);

  // The selection of a finger. The menu waits until the finger is up.
  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const show = (anchored: boolean) => {
      const reader = engine.current;
      const chosen = reader?.selection();
      if (!chosen) {
        reader?.select();
        return setPopup(undefined);
      }
      setPopup({ type: "selection", ...chosen, anchor: anchored ? reader?.anchorOf(chosen.place) : undefined, touch: true, continues: anchored && reader?.continues });
    };
    return watchTouch({
      host: element,
      textAt: (y) => engine.current?.textAt(y),
      selected: () => engine.current?.selectedText(),
      onStart: () => {
        document.getSelection()?.removeAllRanges();
        setBars(false);
        show(false);
      },
      onEnd: () => show(true),
    });
  }, []);
  const touching = popup?.type === "selection" && popup.touch;
  useEffect(() => {
    if (!touching) engine.current?.select();
  }, [touching]);
  // A handle at the start of a line is where Android starts its back gesture.
  useEffect(() => {
    const [first, last] = [...(host.current?.querySelectorAll(".reader-handle") ?? [])].map((handle) => {
      const { top, bottom } = handle.getBoundingClientRect();
      return (top + bottom) / 2;
    });
    window.PaigeActivity?.keepEdges?.(first ?? -1, last ?? -1);
  }, [popup]);

  // The menu follows the selected text when the text scrolls or the window changes.
  const hasSelection = popup?.type === "selection";
  useEffect(() => {
    if (hasSelection) time.read();
  }, [hasSelection]);
  useEffect(() => {
    const element = host.current;
    if (!element || !hasSelection) return;
    let timer = 0;
    const place = (anchored: boolean) =>
      setPopup((old) => (old?.type === "selection" ? { ...old, anchor: anchored ? engine.current?.anchorOf(old.place) : undefined, continues: anchored && engine.current?.continues } : old));
    const moved = () => {
      place(false);
      clearTimeout(timer);
      timer = window.setTimeout(() => place(true), 150);
    };
    element.addEventListener("scroll", moved, { passive: true });
    window.addEventListener("resize", moved);
    return () => {
      clearTimeout(timer);
      element.removeEventListener("scroll", moved);
      window.removeEventListener("resize", moved);
    };
  }, [hasSelection]);

  // Swipes. The listeners are not passive, because a horizontal swipe must not move the page of the browser.
  const swiped = useRef(false);
  useEffect(() => {
    const element = host.current;
    if (!element || settings.mode !== "paged") return;
    let start: { x: number; y: number; time: number } | undefined;
    let moving = false;
    const down = (event: TouchEvent) => {
      const touch = event.touches[0];
      const selecting = engine.current?.selecting || document.getSelection()?.isCollapsed === false;
      moving = false;
      swiped.current = false;
      start = touch && event.touches.length === 1 && !selecting
        ? { x: touch.clientX, y: touch.clientY, time: event.timeStamp }
        : undefined;
    };
    const move = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (!start || !touch) return;
      // A long press selects text.
      if (engine.current?.selecting || document.getSelection()?.isCollapsed === false) {
        start = undefined;
        if (moving) engine.current?.settle();
        return;
      }
      const [x, y] = [touch.clientX - start.x, touch.clientY - start.y];
      if (!moving && Math.abs(x) > 10 && Math.abs(x) > Math.abs(y)) {
        // A wide table or code block scrolls first.
        const box = event.target instanceof Element && event.target.closest("table, pre");
        if (box && box.scrollWidth > box.clientWidth + 1) {
          start = undefined;
          return;
        }
        moving = true;
      }
      if (!moving) return;
      event.preventDefault();
      swiped.current = true;
      engine.current?.drag(x);
    };
    const up = (event: TouchEvent) => {
      const touch = event.changedTouches[0];
      if (!moving || !start || !touch) return;
      const x = touch.clientX - start.x;
      const fast = Math.abs(x) / Math.max(1, event.timeStamp - start.time) > 0.3;
      moving = false;
      if (Math.abs(x) < element.clientWidth / 4 && !(fast && Math.abs(x) > 20)) engine.current?.settle();
      else turn((x < 0) === (detail.direction !== "rtl") ? 1 : -1, true);
    };
    const cancel = () => {
      if (moving) engine.current?.settle();
      moving = false;
    };
    // A trackpad sends many events for one movement. Only the first one turns the page.
    let quiet = 0;
    let inBox = Number.NEGATIVE_INFINITY;
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey) return;
      // A table that is wider than the page scrolls first. At its end, the wheel turns the page after a short pause.
      const box = event.target instanceof Element && event.target.closest(".reader-wide");
      if (box && (canScroll(box, event) || event.timeStamp - inBox < 180)) {
        inBox = event.timeStamp;
        return;
      }
      event.preventDefault();
      const distance = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      const next = event.timeStamp - quiet > 180;
      quiet = event.timeStamp;
      if (next && Math.abs(distance) > 2) turn(distance > 0 ? 1 : -1);
    };
    element.addEventListener("touchstart", down, { passive: true });
    element.addEventListener("touchmove", move, { passive: false });
    element.addEventListener("touchend", up);
    element.addEventListener("touchcancel", cancel);
    element.addEventListener("wheel", wheel, { passive: false });
    return () => {
      element.removeEventListener("touchstart", down);
      element.removeEventListener("touchmove", move);
      element.removeEventListener("touchend", up);
      element.removeEventListener("touchcancel", cancel);
      element.removeEventListener("wheel", wheel);
    };
  }, [settings.mode, detail, turn]);

  const openLink = async (link: HTMLElement) => {
    const { href, unit: target, start = "0" } = link.dataset;
    if (href) return setPopup({ type: "link", href });
    if (!target) return;
    const goal = { unit: target, start: Number(start) };
    if (isNoteLink(link)) {
      const anchor = anchorAt(link.getBoundingClientRect());
      const content = await loadUnit(target).then((unit) => footnote(unit, goal.start, bookId), () => undefined);
      if (content) return setPopup({ type: "footnote", content, anchor, target: goal });
    }
    jump(goal);
  };

  const click = (event: MouseEvent<HTMLDivElement>) => {
    // A tap next to the text of a finger closes the menu. A tap on a handle does nothing.
    if (engine.current?.selecting) {
      if (!(event.target as Element).closest(".reader-handle")) setPopup(undefined);
      return;
    }
    if (swiped.current || hadPopup.current || document.getSelection()?.isCollapsed === false) return;
    const target = event.target as Element;
    const link = target.closest<HTMLElement>("a[data-unit], a[data-href]");
    if (link) return void openLink(link);
    if (openTranslation(target)) return engine.current?.relayout();

    const image = target.closest("img");
    if (image?.dataset.note !== undefined) {
      const content = image.dataset.note || image.alt;
      if (content) return setPopup({ type: "footnote", content, anchor: anchorAt(image.getBoundingClientRect()) });
    }

    const mark = engine.current?.marksAt(event.clientX, event.clientY).find((item) => !["found", "chosen"].includes(item.style));
    if (mark) {
      if (mark.style === "question") return ask(mark.place);
      const anchor = engine.current?.anchorOf(mark.place);
      const item = mark.style === "plugin" && marked[Number(mark.id.slice("plugin:".length))];
      if (item) return anchor && setPopup({ type: "plugin", item, anchor });
      return anchor && setPopup({ type: "highlight", id: mark.id, anchor });
    }
    // A cover fills the page, so a click on it is a click on the page. While the toolbar is open, a click opens the picture.
    const isPage = !bars && image?.closest(".reader-picture");
    if (image && !isPage && image.naturalWidth > 80 && !image.classList.contains("reader-broken")) {
      setBars(false);
      return setPopup({ type: "image", src: image.src, alt: image.alt });
    }

    const frame = event.currentTarget.getBoundingClientRect();
    const share = (event.clientX - frame.left) / frame.width;
    if (settings.mode === "paged" && !bars && (share < 0.3 || share > 0.7)) {
      turn(share < 0.3 === (detail.direction === "rtl") ? 1 : -1);
    } else setBars(!bars);
  };

  // ---- The page ----

  const togglePanel = (name: PanelName) => {
    if (name === "ask") setAsked(undefined);
    setPanel(panel === name ? undefined : name);
    if (phone()) setBars(false);
  };
  const chosen = popup?.type === "highlight" ? highlights.find((item) => item.id === popup.id) : undefined;
  const percent = position ? `${(position.progress * 100).toFixed(position.progress < 0.1 ? 1 : 0)}%` : "";
  const panelTitle = openPlugin ? openPlugin.name[language] : panel && text[panel as OwnPanel];
  const tool = (name: PanelName, icon: IconName, label: string) => (
    <button
      type="button"
      className="plain reader-tool"
      key={name}
      aria-expanded={panel === name}
      onClick={() => togglePanel(name)}
    >
      <Icon name={icon} />
      <span>{label}</span>
    </button>
  );
  const menuItem = (name: "search" | "translation" | "plugins" | "layout") => (
    <button type="button" className="plain" onClick={() => togglePanel(name)}>
      <Icon name={name} />
      {text[name]}
    </button>
  );

  return (
    <div className="reader" data-panel={panel}>
      <div className="reader-stage" data-bars={bars || undefined}>
        <div
          ref={host}
          className="reader-host"
          // Text here has the menu of the reader, so the Android app does not show the menu of the system.
          data-own-menu
          data-font={settings.font}
          data-latin={settings.latin}
          style={{
            ["--book-size" as string]: `${settings.size}px`,
            ["--book-weight" as string]: settings.weight,
            ["--book-bold" as string]: boldOf(settings.weight),
            ["--book-line" as string]: settings.lineHeight,
            ["--book-font" as string]: family.han,
            ["--book-font-latin" as string]: family.latin,
            ["--book-letters" as string]: family.letters,
            ["--book-align" as string]: settings.align === "start" ? "start" : "justify",
            ["--book-align-latin" as string]: settings.align === "justify" ? "justify" : "start",
          }}
          onPointerDown={() => {
            pressed.current = true;
            swiped.current = false;
            // The click that closes a menu does not turn the page.
            hadPopup.current = latest.current.popup !== undefined;
            // The selection of a finger stays while the text scrolls. `click` closes it.
            if (hadPopup.current && !engine.current?.selecting) setPopup(undefined);
          }}
          onClick={click}
        />

        <div className="reader-head small" aria-hidden="true">
          {chapterTitle}
        </div>
        {returned && (
          <ReturnLine
            pack={pack.data}
            unit={unit}
            onOpen={() => {
              closeReturn();
              setPanel("chapter");
            }}
            onClose={closeReturn}
          />
        )}
        <div className="reader-foot small">
          <span>{position?.bookPage !== undefined && text.page(position.bookPage + 1, position.bookPages ?? 1)}</span>
          <span data-testid="percent">{percent}</span>
        </div>

        {bars && (
          <>
            <header className="reader-bar reader-top">
              <button type="button" className="plain reader-icon" aria-label={text.back} title={text.back} onClick={onClose}>
                <Icon name="back" />
              </button>
              <h1>{title}</h1>
              {hasTranslation && translation.data?.hasText && (
                <button
                  type="button"
                  className="plain reader-icon"
                  aria-label={text.showTranslation}
                  title={text.showTranslation}
                  aria-pressed={translated}
                  onClick={() => {
                    toggled.current = true;
                    showTranslation(bookId, !translated);
                  }}
                >
                  <span className="reader-translate-icon" aria-hidden="true">
                    译
                  </span>
                </button>
              )}
              <button
                type="button"
                className="plain reader-icon"
                aria-label={pageBookmarks.length ? text.removeBookmark : text.addBookmark}
                title={pageBookmarks.length ? text.removeBookmark : text.addBookmark}
                aria-pressed={pageBookmarks.length > 0}
                onClick={toggleBookmark}
              >
                <Icon name="bookmark" filled={pageBookmarks.length > 0} />
              </button>
              <button
                type="button"
                className="plain reader-icon"
                aria-label={text.tools}
                title={text.tools}
                aria-haspopup="dialog"
                aria-expanded={popup?.type === "tools"}
                onClick={(event) => setPopup({ type: "tools", anchor: anchorAt(event.currentTarget.getBoundingClientRect()) })}
              >
                <Icon name="tools" />
              </button>
            </header>
            <footer className="reader-bar reader-bottom">
              <button
                type="button"
                className="plain reader-progress"
                dir={detail.direction}
                title={text.contents}
                aria-expanded={panel === "contents"}
                onClick={() => togglePanel("contents")}
              >
                <span>{chapterTitle}</span>
                <span>{percent}</span>
              </button>
              <div className="reader-tools">
                {(["contents", "notes", "chapter", "ask"] as const).map((name) => tool(name, name, text[name]))}
                {active.map(({ id, icon, name }) => tool(`plugin:${id}`, icon, name[language]))}
              </div>
            </footer>
          </>
        )}

        <div className="reader-center">
          {history.length > 0 && turnsAfterJump < 5 && !popup && (
            <button type="button" className="reader-return" onClick={goBack}>
              <Icon name="returning" />
              {text.goBack}
            </button>
          )}
          {elsewhere && !popup && (
            <button
              type="button"
              className="reader-elsewhere"
              onClick={() => {
                setElsewhere(undefined);
                jump(elsewhere.place);
              }}
            >
              {text.elsewhere[0]}
              <span>{elsewhereName}</span>
              {text.elsewhere[1]}
            </button>
          )}
          {position && notes.data && offers[0] && !elsewhere && !popup && (
            <button type="button" className="reader-unsaved" onClick={() => offers[0] && void continueNote(offers[0])}>
              {text.continueNote}
            </button>
          )}
          {position && !bars && !panel && !popup && !returned && !elsewhere && !offers.length && (
            <ChapterHint
              pack={pack.data}
              unit={unit}
              passed={passed}
              page={position.page}
              atEnd={position.atEnd}
              fresh={!history.length && !turnsAfterJump}
              onOpen={(target) => {
                setReviewed(target === unit ? undefined : target);
                setPanel("chapter");
              }}
            />
          )}
        </div>
        {message && (
          <button type="button" className="reader-toast" role="alert" onClick={() => setMessage(undefined)}>
            {message}
          </button>
        )}
        {untranslated && !message && !undo && (
          <button type="button" className="reader-toast reader-untranslated" onClick={() => setUntranslated(false)}>
            <span role="status">{text.untranslated}</span>
          </button>
        )}
        {undo && !message && (
          <button type="button" className="reader-toast reader-undo" onClick={() => void restore(undo.item)}>
            <span role="status">{undo.failed ? text.failed : text.removed}</span> <strong>{text.undo}</strong>
          </button>
        )}

        {popup?.type === "tools" && (
          <>
            <div className="reader-tools-cover" onClick={() => setPopup(undefined)} aria-hidden="true" />
            <Popover anchor={popup.anchor} label={text.tools}>
              <div className="reader-tools-menu">
                {menuItem("search")}
                {hasTranslation && menuItem("translation")}
                {menuItem("plugins")}
                {menuItem("layout")}
              </div>
            </Popover>
          </>
        )}
        {popup?.type === "selection" && popup.anchor && (
          <SelectionMenu
            anchor={popup.anchor}
            word={singleWord(popup.place.quote)}
            handles={popup.touch}
            room={popup.room}
            onCopy={() => copy(popup.place)}
            onHighlight={() => saveHighlight(popup.place)}
            onNote={() => popup.anchor && editNote(popup.place, popup.anchor)}
            onAsk={() => ask(popup.place)}
            onNextPage={popup.continues ? selectNextPage : undefined}
          />
        )}
        {popup?.type === "highlight" && chosen && (
          <SelectionMenu
            anchor={popup.anchor}
            note={chosen.note}
            onNote={() => editNote(chosen.place, popup.anchor, chosen)}
            onCopy={() => copy(chosen.place)}
            onAsk={() => ask(chosen.place)}
            onRemove={() => removeInText(chosen)}
          />
        )}
        {popup?.type === "note" && (
          <NoteEditor
            key={popup.highlight?.id ?? popup.place.start}
            anchor={popup.anchor}
            note={popup.highlight?.note ?? ""}
            draft={popup.draft}
            failed={popup.failed}
            saved={popup.highlight !== undefined}
            onDraft={(note) => {
              // The core replaces the old text for this place, or removes it.
              setUnsaved((old) => old.filter((item) => !isAt(item, popup.place)));
              drafts.keep(draftOf(popup, note));
            }}
            onSave={(note) => saveNote(popup, note)}
            onClose={() => setPopup(undefined)}
          />
        )}
        {popup?.type === "footnote" && (
          <Footnote
            anchor={popup.anchor}
            content={popup.content}
            onGoTo={
              popup.target &&
              (() => {
                const { target } = popup;
                setPopup(undefined);
                if (target) jump(target);
              })
            }
          />
        )}
        {popup?.type === "plugin" && (
          <PluginNote
            anchor={popup.anchor}
            item={popup.item}
            name={active.find(({ id }) => id === popup.item.pluginId)?.name[language] ?? ""}
          />
        )}
        {popup?.type === "image" && <ImageZoom {...popup} onClose={() => setPopup(undefined)} />}
        {popup?.type === "link" && (
          <ExternalLink
            href={popup.href}
            onClose={() => setPopup(undefined)}
            onOpen={() => {
              setPopup(undefined);
              void attempt(() => openExternal(popup.href));
            }}
          />
        )}
      </div>

      {panel && (
        <>
          <div className="reader-shade" onClick={() => setPanel(undefined)} aria-hidden="true" />
          <aside className="reader-panel" aria-label={panelTitle}>
            <header>
              <h2>
                {panelTitle}
                {panel === "plugins" && <span className="small muted">{text.plugin.note}</span>}
              </h2>
              <button type="button" className="plain reader-icon" aria-label={text.close} onClick={() => setPanel(undefined)}>
                <Icon name="close" />
              </button>
            </header>
            <div className="reader-panel-body">
              {panel === "contents" && <ContentsPanel entries={entries} current={current} onGoTo={jump} />}
              {panel === "notes" && (
                <NotesPanel
                  detail={detail}
                  highlights={highlights}
                  bookmarks={bookmarks}
                  titleOf={titleOf}
                  onGoTo={jump}
                  onRemove={remove}
                />
              )}
              {panel === "search" && (
                <SearchPanel
                  bookId={bookId}
                  state={search}
                  onChange={setSearch}
                  titleOf={titleOf}
                  onGoTo={show}
                />
              )}
              {panel === "layout" && <LayoutPanel />}
              {panel === "translation" && translation.data && (
                <TranslationPanel
                  bookId={bookId}
                  state={translation.data}
                  here={position && { unit, start: position.start }}
                />
              )}
              {panel === "plugins" && plugins.data && (
                <PluginsPanel
                  bookId={bookId}
                  data={plugins.data}
                  translation={translation.data?.available ? translation.data : undefined}
                  here={position && { unit, start: position.start }}
                />
              )}
              {openPlugin && (
                <PluginPanel
                  key={openPlugin.id}
                  bookId={bookId}
                  plugin={openPlugin}
                  items={
                    position
                      ? known(
                          (results.data ?? []).filter(({ pluginId }) => pluginId === openPlugin.id),
                          detail.units.map((item) => item.unit),
                          position,
                        )
                      : []
                  }
                  here={position && { unit, start: position.start }}
                  onGoTo={show}
                />
              )}
              {panel === "ask" && (
                <AskPanel
                  bookId={bookId}
                  place={asked}
                  chapter={asked && titleOf(asked)}
                  onRemovePlace={() => setAsked(undefined)}
                  here={position && { unit, start: position.start, end: position.end, progress: position.progress }}
                  onGoTo={jump}
                />
              )}
              {panel === "chapter" && (
                <ChapterPanel
                  bookId={bookId}
                  unit={reviewed ?? unit}
                  atEnd={reviewed !== undefined || position?.atEnd}
                  onGoTo={(place) => {
                    // In a low window, the exercises lie over the book (reader.css).
                    if (window.innerHeight <= 480) setPanel(undefined);
                    show(place);
                  }}
                />
              )}
            </div>
          </aside>
        </>
      )}
    </div>
  );
}
