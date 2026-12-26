import { useState } from "react";
import { type CallError, call } from "../api";
import type { TranslationState } from "../commands";
import { ConfirmButton } from "../learn/parts";
import { texts as learnTexts } from "../learn/text";
import { useText } from "../ui/text";
import { useData } from "../ui/useData";
import { changeSettings, useSettings } from "./settings";
import { texts } from "./text";

/** The elements that can hold one paragraph. The same list as `PARAGRAPHS` in crates/core/src/book/html.rs. */
const PARAGRAPHS =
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
  const route = useData(async () => ({ ...(await call("ai.route")), ...(await call("ai.sources")) }), ["translationWork"]);
  const { status, done, total, computer = "" } = state;
  const messageOf = (code: string) => errors[code] ?? unknownError;

  const run = (action: Promise<null>) =>
    action.then(
      () => setError(undefined),
      (reason: CallError) => setError(reason.code),
    );
  const start = () => void run(call("translation.start", { bookId, here }));

  const by = () => {
    if (!route.data) return "";
    const { via, name } = route.data;
    if (via === "local" || via === "computer") return text.by[via](name ?? "");
    // The trial is only for questions.
    if (name) return text.by.noSource(name);
    return route.data.computer ? text.by.noneHere : text.by.none;
  };
  const line = status === "working" ? text.status.working(computer) : text.status[status];
  return (
    <div className="reader-translation">
      {done > 0 && (
        <div>
          <label className="reader-check">
            <input
              type="checkbox"
              checked={settings.translation}
              onChange={(event) => changeSettings({ translation: event.target.checked })}
            />
            {text.show}
          </label>
          <p className="muted small">{text.hint}</p>
        </div>
      )}
      {(done > 0 || status !== "off") && (
        <div role="status">
          <p>{line}</p>
          {status === "failed" && <p className="error">{messageOf(state.errorCode ?? "")}</p>}
          <progress max={total} value={done} aria-label={text.ready(done, total)} />
          <p className="muted small">{text.ready(done, total)}</p>
        </div>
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
      {done < total && (
        <div className="muted small">
          <p>{by()}</p>
          <p>{text.sent}</p>
        </div>
      )}
      {done > 0 && (
        <ConfirmButton
          label={text.remove}
          confirm={text.removeConfirm}
          onConfirm={() => void run(call("translation.delete", { bookId }))}
        />
      )}
    </div>
  );
}
