import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AccountNotices, SignIn } from "./account";
import { call, on } from "./api";
import type { AccountState, Place } from "./commands";
import { Learn, useDaily } from "./learn";
import { Library } from "./library";
import { reportStep } from "./log/report";
import { Reader } from "./reader";
import { TranslationNotice } from "./reader/translation";
import { Settings } from "./settings";
import { UpdateNotice } from "./settings/Update";
import { closeTopDialog } from "./ui/Dialog";
import { useLanguage, useText } from "./ui/text";

const texts = {
  zh: { library: "书架", learn: "学习", settings: "设置", brand: "小舒", unread: (count: number) => `${count} 条新消息` },
  en: { library: "Books", learn: "Learn", settings: "Settings", brand: "Paige", unread: (count: number) => (count === 1 ? "1 new message" : `${count} new messages`) },
};

const tabs = ["library", "learn", "settings"] as const;

export function App() {
  const text = useText(texts);
  const [account, setAccount] = useState<AccountState>();
  const [tab, setTab] = useState<(typeof tabs)[number]>("library");
  const [reading, setReading] = useState<{ bookId: string; place?: Place; recap?: boolean }>();

  useEffect(() => {
    void call("account.state").then(setAccount);
    return on("account.changed", setAccount);
  }, []);

  const signedOut = account?.status === "signedOut";
  useEffect(() => {
    if (!signedOut) return;
    // The next account starts on its shelf.
    setReading(undefined);
    setTab("library");
  }, [signedOut]);

  const page = !account ? undefined : signedOut ? "signIn" : reading ? "reader" : tab;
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
      if (closeTopDialog()) event.preventDefault();
      else if (tab !== "library") {
        event.preventDefault();
        setTab("library");
      }
    };
    window.addEventListener("paige:back", back);
    return () => window.removeEventListener("paige:back", back);
  }, [reading, tab]);

  const open = useCallback((bookId: string, place?: Place) => setReading({ bookId, place }), []);

  // A new user starts in the middle of a book. The shelf stays if this fails.
  const firstRun = account?.status === "signedIn" && account.firstRun ? account.accountId : undefined;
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

  const unread = useDaily(account?.status === "signedIn" ? account.accountId : undefined);

  if (!account) return null;
  if (account.status === "signedOut") return <SignIn />;
  if (reading) {
    return (
      <>
        <Reader key={reading.bookId} {...reading} onClose={() => setReading(undefined)} />
        <TranslationNotice />
        <AccountNotices account={account} reading />
      </>
    );
  }

  return (
    <div className="frame">
      <nav>
        <div className="brand">{text.brand}</div>
        {tabs.map((name) => (
          <button type="button" key={name} aria-current={name === tab ? "page" : undefined} onClick={() => setTab(name)}>
            {text[name]}
            {name === "learn" && unread > 0 && (
              <span className="nav-count" role="img" aria-label={text.unread(unread)}>
                {unread}
              </span>
            )}
          </button>
        ))}
      </nav>
      <main>
        {tab !== "settings" && <UpdateNotice />}
        {tab === "library" && <Library onOpen={open} />}
        {tab === "learn" && <Learn onOpen={open} />}
        {tab === "settings" && <Settings account={account} />}
      </main>
      <TranslationNotice onOpen={open} />
      <AccountNotices account={account} reading={false} />
    </div>
  );
}
