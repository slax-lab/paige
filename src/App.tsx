import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { call, on } from "./api";
import type { AppState, Place } from "./commands";
import { useSyncOnReturn } from "./devices";
import { Learn, useDaily } from "./learn";
import { Library } from "./library";
import { LogButton } from "./log";
import { reportStep } from "./log/report";
import { Reader } from "./reader";
import { TranslationNotice } from "./reader/translation";
import { isWide, type Section, Settings } from "./settings";
import { UpdateNotice } from "./settings/Update";
import { onPageFocus, onPageScroll, useHeight } from "./ui/bars";
import { closeTopDialog } from "./ui/Dialog";
import { dismissVoice } from "./voice/dismiss";
import { Mark } from "./ui/Mark";
import { useLanguage, useText } from "./ui/text";

const texts = {
  zh: {
    library: "书架",
    learn: "学习",
    settings: "设置",
    brand: "小舒",
    unread: (count: number) => `${count} 条新消息`,
    closed: "没有打开你的书和笔记。请检查剩余空间，然后重新打开小舒。",
  },
  en: {
    library: "Books",
    learn: "Learn",
    settings: "Settings",
    brand: "Paige",
    unread: (count: number) => (count === 1 ? "1 new message" : `${count} new messages`),
    closed: "Your books and notes did not open. Check the free space, then open Paige again.",
  },
};

const tabs = ["library", "learn", "settings"] as const;

export function App() {
  const text = useText(texts);
  const [state, setState] = useState<AppState>();
  const [tab, setTab] = useState<(typeof tabs)[number]>("library");
  const [section, setSection] = useState<Section>();
  const [reading, setReading] = useState<{ bookId: string; place?: Place; recap?: boolean }>();

  useEffect(() => {
    void call("devices.state").then(setState);
    return on("app.changed", setState);
  }, []);
  useSyncOnReturn();

  const closed = state?.status === "closed";
  const page = !state ? undefined : closed ? "closed" : reading ? "reader" : tab;
  useEffect(() => {
    if (page) reportStep(`page ${page}`);
  }, [page]);

  // A file from a share, a drop or "open with" goes to the shelf. src/library/imports.ts adds it,
  // and on a phone it then opens the book.
  useEffect(() => {
    const showShelf = () => {
      setReading(undefined);
      setTab("library");
    };
    window.addEventListener("paige:open-files", showShelf);
    return () => window.removeEventListener("paige:open-files", showShelf);
  }, []);

  // The back button of Android. The reader handles it while a book is open.
  // The listener changes together with the page. With `useEffect`, a fast second press still gets the old one.
  useLayoutEffect(() => {
    if (reading) return;
    const back = (event: Event) => {
      if (dismissVoice() || closeTopDialog()) event.preventDefault();
      else if (tab !== "library") {
        event.preventDefault();
        // On a narrow window, a page of the settings replaces their list.
        if (tab === "settings" && section && !isWide()) setSection(undefined);
        else setTab("library");
      }
    };
    window.addEventListener("paige:back", back);
    return () => window.removeEventListener("paige:back", back);
  }, [reading, tab, section]);

  const open = useCallback((bookId: string, place?: Place) => setReading({ bookId, place }), []);

  // A new user starts in the middle of a book. The shelf stays if this fails.
  const firstRun = state?.status === "open" && state.firstRun ? state.libraryId : undefined;
  const started = useRef<string>(undefined);
  const language = useLanguage();
  useEffect(() => {
    if (!firstRun || started.current === firstRun) return;
    started.current = firstRun;
    call("learn.start", { language }).then(
      (start) => start && setReading((current) => current ?? { ...start, recap: true }),
      () => {},
    );
  }, [firstRun, language]);

  const frame = useRef<HTMLDivElement>(null);
  const nav = useHeight("--nav-height");
  // Each page starts with its bars.
  useLayoutEffect(() => {
    frame.current?.removeAttribute("data-bars-hidden");
  }, [tab]);

  const unread = useDaily(state?.status === "open" ? state.libraryId : undefined);

  if (!state) return null;
  if (closed) {
    return (
      <main>
        <p role="alert">{text.closed}</p>
        <LogButton />
      </main>
    );
  }
  if (reading) {
    return (
      <>
        <Reader key={reading.bookId} {...reading} onClose={() => setReading(undefined)} />
        <TranslationNotice />
      </>
    );
  }

  return (
    <div className="frame" ref={frame}>
      <nav ref={nav}>
        <div className="brand">{text.brand}</div>
        {tabs.map((name) => (
          <button
            type="button"
            key={name}
            aria-current={name === tab ? "page" : undefined}
            onClick={() => {
              setTab(name);
              setSection(undefined);
            }}
          >
            <span className="nav-icon">
              <Mark name={name} size={24} />
            </span>
            <span>{text[name]}</span>
            {name === "learn" && unread > 0 && (
              <span className="nav-count" role="img" aria-label={text.unread(unread)}>
                {unread}
              </span>
            )}
          </button>
        ))}
      </nav>
      <main onScrollCapture={onPageScroll} onFocus={onPageFocus}>
        {tab !== "settings" && <UpdateNotice />}
        {tab === "library" && <Library onOpen={open} />}
        {tab === "learn" && <Learn onOpen={open} />}
        {tab === "settings" && <Settings state={state} section={section} onSection={setSection} />}
      </main>
      <TranslationNotice onOpen={open} />
    </div>
  );
}
