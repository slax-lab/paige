import { useEffect, useState } from "react";
import { type CallError, call } from "../api";
import type { AiRoute, Commands, TranslationState } from "../commands";
import { ConfirmButton } from "../learn/parts";
import { texts as learnTexts } from "../learn/text";
import { reportError } from "../log/report";
import { useText } from "../ui/text";
import { useData } from "../ui/useData";
import { showsTranslation, showTranslation, useSettings } from "./settings";
import { texts } from "./text";

/** The elements that can hold one paragraph. The same list as `PARAGRAPHS` in crates/core/src/book/html.rs. */
export const PARAGRAPHS =
  "address, article, aside, blockquote, center, dd, div, dt, figcaption, footer, h1, h2, h3, h4, h5, h6, header, li, nav, p, section";

/** Puts a sign and the hidden translation at the end of the paragraph that contains the node. */
export function addTranslation(node: Text | undefined, text: string) {
  const paragraph = node?.parentElement?.closest(PARAGRAPHS);
  if (!paragraph) return;
  const sign = document.createElement("button");
  sign.type = "button";
  sign.className = "reader-translate";
  // The focus would scroll the page to a paragraph that is not on it.
  sign.tabIndex = -1;
  sign.setAttribute("aria-label", "译文");
  sign.setAttribute("aria-expanded", "false");
  const translation = document.createElement("x-translation");
  translation.lang = "zh-CN";
  // The text comes from a model, so it is never HTML.
  translation.textContent = text;
  paragraph.append(sign, translation);
}

export function removeTranslations(root: Element) {
  for (const part of root.querySelectorAll(".reader-translate, x-translation")) part.remove();
}

/** Shows or hides one translation. Returns `false` if the target is not its sign. */
export function openTranslation(target: Element): boolean {
  const sign = target.closest(".reader-translate");
  if (!sign) return false;
  sign.setAttribute("aria-expanded", String(sign.getAttribute("aria-expanded") !== "true"));
  return true;
}

interface By {
  local: (name: string) => string;
  computer: (name: string) => string;
  noSource: (name: string) => string;
  noneHere: string;
  none: string;
}

/** Says which computer and which AI do the work for a whole book. `work` has the kinds of its records. */
export function useWorker(by: By, ...work: string[]): string {
  const load = async (): Promise<AiRoute & Commands["ai.sources"]["result"]> => ({
    ...(await call("ai.route", { wholeBook: true })),
    ...(await call("ai.sources")),
  });
  const { data } = useData(load, work);
  if (!data) return "";
  const { via, name } = data;
  if (via === "local" || via === "computer") return by[via](name ?? "");
  // The trial is only for questions.
  if (name) return by.noSource(name);
  return data.computer ? by.noneHere : by.none;
}

/** For a panel that says that the book is ready, so no notice follows. */
export function useSeen(bookId: string, status: TranslationState["status"]) {
  useEffect(() => {
    if (status === "done" && document.visibilityState === "visible") call("translation.seen", { bookId }).catch(reportError);
  }, [status, bookId]);
}

export function TranslationPanel(props: {
  bookId: string;
  state: TranslationState;
  here?: { unit: string; start: number };
}) {
  const { bookId, state, here } = props;
  const { translate: text } = useText(texts);
  const { errors, unknownError } = useText(learnTexts);
  const settings = useSettings();
  const [error, setError] = useState<string>();
  const by = useWorker(text.by, "translationWork");
  const { done, total, hasText, computer = "" } = state;
  useSeen(bookId, state.status);
  // A finished translation that the user turned off and on again has the status `off`.
  const status = state.status === "off" && total > 0 && done === total ? "done" : state.status;
  const messageOf = (code: string) => errors[code] ?? unknownError;

  const run = (action: Promise<null>) =>
    action.then(
      () => setError(undefined),
      (reason: CallError) => setError(reason.code),
    );
  const start = () => void run(call("translation.start", { bookId, here }));

  const line = status === "working" ? text.status.working(computer) : text.status[status];
  return (
    <div className="reader-translation">
      {hasText && (
        <div>
          <label className="reader-check">
            <input
              type="checkbox"
              checked={showsTranslation(settings, bookId)}
              onChange={(event) => showTranslation(bookId, event.target.checked)}
            />
            {text.show}
          </label>
          <p className="muted small">{text.hint}</p>
        </div>
      )}
      {(hasText || status !== "off") && (
        <div role="status">
          {status !== "off" && <p>{line}</p>}
          {status === "failed" && <p className="error">{messageOf(state.errorCode ?? "")}</p>}
          {status !== "done" && (
            <>
              <progress max={total} value={done} aria-label={text.ready(done, total)} />
              <p className="muted small">{text.ready(done, total)}</p>
            </>
          )}
        </div>
      )}
      {(status === "working" || status === "waiting") && (
        <p className="small">{text.leave(computer)}</p>
      )}
      {status === "failed" && (
        <button type="button" onClick={start}>
          {text.again}
        </button>
      )}
      {status === "off" && done < total && (
        <div>
          <button type="button" className="primary" onClick={start}>
            {text.all}
          </button>
          <p className="muted small">{text.allNote}</p>
        </div>
      )}
      {status !== "off" && status !== "done" && (
        <button type="button" onClick={() => void run(call("translation.stop", { bookId }))}>
          {text.stop}
        </button>
      )}
      {error && (
        <p className="error" role="alert">
          {messageOf(error)}
        </p>
      )}
      {done < total && status !== "working" && (
        <div className="muted small">
          <p>{by}</p>
          {status === "off" && <p>{text.sent}</p>}
        </div>
      )}
      {hasText && (
        <ConfirmButton
          label={text.remove}
          confirm={text.removeConfirm}
          onConfirm={() => void run(call("translation.delete", { bookId }))}
        />
      )}
    </div>
  );
}

/** Tells the user on every page that a whole book is ready. It has the look of a notice. It takes no focus, because the user can read now. */
export function TranslationNotice({ onOpen }: { onOpen?: (bookId: string) => void }) {
  const text = useText(texts);
  const { data } = useData(() => call("translation.finished"), ["translation", "translationSeen", "translationPart", "book"]);
  const book = data?.[0];
  if (!book) return null;
  const seen = () => void call("translation.seen", { bookId: book.bookId }).catch(reportError);
  return (
    <aside className={onOpen ? "devices-notice" : "devices-notice reader-ready"} role="status" aria-label={text.translation}>
      <p>{text.translate.finished(book.title)}</p>
      <div className="devices-actions">
        <button type="button" onClick={seen}>
          {text.translate.gotIt}
        </button>
        {onOpen && (
          <button
            type="button"
            className="primary"
            onClick={() => {
              seen();
              onOpen(book.bookId);
            }}
          >
            {text.translate.open}
          </button>
        )}
      </div>
    </aside>
  );
}
