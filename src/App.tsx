import { useCallback, useEffect, useState } from "react";
import { AccountNotices, SignIn } from "./account";
import { call, on } from "./api";
import type { AccountState, Place } from "./commands";
import { Learn } from "./learn";
import { Library } from "./library";
import { Reader } from "./reader";
import { Settings } from "./settings";
import { useText } from "./ui/text";

const texts = {
  zh: { library: "书架", learn: "学习", settings: "设置", brand: "小舒" },
  en: { library: "Books", learn: "Learn", settings: "Settings", brand: "Paige" },
};

const tabs = ["library", "learn", "settings"] as const;

export function App() {
  const text = useText(texts);
  const [account, setAccount] = useState<AccountState>();
  const [tab, setTab] = useState<(typeof tabs)[number]>("library");
  const [reading, setReading] = useState<{ bookId: string; place?: Place }>();

  useEffect(() => {
    void call("account.state").then(setAccount);
    return on("account.changed", setAccount);
  }, []);

  const signedOut = account?.status === "signedOut";
  useEffect(() => {
    if (signedOut) setReading(undefined);
  }, [signedOut]);

  // A file from a share, a drop or "open with" goes to the shelf. src/library/imports.ts adds it.
  useEffect(() => {
    const showShelf = () => {
      setReading(undefined);
      setTab("library");
    };
    window.addEventListener("paige:open-files", showShelf);
    return () => window.removeEventListener("paige:open-files", showShelf);
  }, []);

  const open = useCallback((bookId: string, place?: Place) => setReading({ bookId, place }), []);

  if (!account) return null;
  if (account.status === "signedOut") return <SignIn />;
  if (reading) {
    return (
      <>
        <Reader key={reading.bookId} {...reading} onClose={() => setReading(undefined)} />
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
          </button>
        ))}
      </nav>
      <main>
        {tab === "library" && <Library onOpen={open} />}
        {tab === "learn" && <Learn onOpen={open} />}
        {tab === "settings" && <Settings account={account} />}
      </main>
      <AccountNotices account={account} reading={false} />
    </div>
  );
}
