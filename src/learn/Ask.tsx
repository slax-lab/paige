import { type KeyboardEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { type CallError, call, on } from "../api";
import type { AiRoute, Commands, Events, Place, Question, ReadingPoint } from "../commands";
import { Mark } from "../ui/Mark";
import { useText } from "../ui/text";
import { useData } from "../ui/useData";
import { Markdown } from "./Markdown";
import { OwnMenus, RemoteMenus } from "./ModelMenus";
import { ConfirmButton, Loaded } from "./parts";
import { errorText, texts } from "./text";

const LONGEST_QUESTION = 2000;

/** The user can close the panel to look at the page. The text must not get lost. */
const drafts = new Map<string, string>();
let watching = false;

function keepDraft(bookId: string, draft: string) {
  if (!watching) {
    watching = true;
    // The next account must not see the drafts of this one.
    on("account.changed", (account) => account.status === "signedOut" && drafts.clear());
  }
  drafts.set(bookId, draft);
}

/** The panel for questions in the reader. `place` is the selected text, and `here` is the page. */
export function AskPanel(props: {
  bookId: string;
  place?: Place;
  here?: ReadingPoint;
  /** The name of the chapter of `place`. */
  chapter?: string;
  /** Asks about the whole book again. */
  onRemovePlace?: () => void;
  onGoTo: (place: Place) => void;
}) {
  const text = useText(texts);
  const { bookId, place } = props;
  const [draft, setDraft] = useState(drafts.get(bookId) ?? "");
  const [error, setError] = useState<string>();
  const [sending, setSending] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const history = useRef<HTMLElement>(null);
  const note = useId();
  const questions = useData(() => call("ai.questions", { bookId }), ["qa"], [bookId]);
  const [route, reloadRoute] = useRoute();

  // On a phone, the focus opens the keyboard. It would cover the old answers.
  useEffect(() => {
    if (place || matchMedia("(pointer: fine)").matches) field.current?.focus({ preventScroll: true });
  }, [place]);

  // The field grows with the text.
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  }, [draft]);

  // The button stops the newest answer.
  const answering = questions.data
    ?.filter((question) => question.status === "answering")
    .reduce<Question | undefined>((a, b) => (a && a.createdAt > b.createdAt ? a : b), undefined);
  const stop = (id: string) => {
    setError(undefined);
    call("ai.stop", { id }).catch((reason: CallError) => setError(reason.code));
  };

  const change = (next: string) => {
    keepDraft(bookId, next);
    setDraft(next);
  };

  const ask = async () => {
    const question = draft.trim();
    if (!question || sending) return;
    setSending(true);
    setError(undefined);
    try {
      await call("ai.ask", { bookId, place, here: props.here, question });
      change("");
      await questions.reload();
      // The new question is at the end.
      if (history.current) history.current.scrollTop = 0;
    } catch (reason) {
      setError((reason as CallError).code);
    } finally {
      setSending(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    // Enter during IME composition selects a word. Safari reports it with the key code 229.
    const composing = event.nativeEvent.isComposing || event.keyCode === 229;
    if (event.key !== "Enter" || event.shiftKey || composing) return;
    event.preventDefault();
    void ask();
  };

  return (
    <div className="learn-ask">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void ask();
        }}
      >
        {!place && (
          <p id={note}>
            <strong>{text.wholeBook}</strong>
            <br />
            <span className="small muted">{text.wholeBookNote}</span>
          </p>
        )}
        <p className="small muted" title={place ? text.sent : text.sentBook}>
          {route && routeText(text, route.route, route.sources.computer)}
        </p>
        <div className="learn-composer">
          {place && (
            <blockquote className="learn-composer-quote">
              {props.chapter && <span className="muted">{props.chapter}</span>}
              <p>{place.quote}</p>
              {props.onRemovePlace && (
                <button
                  type="button"
                  aria-label={text.removeQuote}
                  title={text.removeQuote}
                  onClick={props.onRemovePlace}
                >
                  <Mark name="close" />
                </button>
              )}
            </blockquote>
          )}
          <textarea
            ref={field}
            rows={1}
            maxLength={LONGEST_QUESTION}
            enterKeyHint="send"
            aria-label={text.askLabel}
            aria-describedby={place ? undefined : note}
            placeholder={place ? text.askAboutPlace : text.askAboutBook}
            value={draft}
            onChange={(event) => change(event.target.value)}
            onKeyDown={onKeyDown}
          />
          <div className="learn-composer-row">
            <span className="learn-choices">
              {route?.sources.computer ? (
                <OwnMenus sources={route.sources} onChange={reloadRoute} />
              ) : (
                // A computer that is online without an AI also has a name. The user can choose one from here.
                route?.route.name && <RemoteMenus computer={route.route.name} onChange={reloadRoute} />
              )}
            </span>
            {(!answering || draft.trim()) && (
              <button
                type="submit"
                className="primary learn-send"
                aria-label={text.send}
                title={text.send}
                disabled={!draft.trim() || sending}
              >
                <Mark name="send" size={20} />
              </button>
            )}
            {answering && (
              <button
                type="button"
                className="learn-send"
                aria-label={text.stop}
                title={text.stop}
                onClick={() => stop(answering.id)}
              >
                <Mark name="stop" size={20} />
              </button>
            )}
          </div>
        </div>
        {error && (
          <p className="error" role="alert">
            {errorText(text, error)}
          </p>
        )}
      </form>
      <section ref={history}>
        <div>
          <h3>{text.history}</h3>
          <Loaded from={questions}>
            {(data) => (
              <QuestionList
                questions={data}
                stopElsewhere={answering?.id}
                onGoTo={(question) => question.place && props.onGoTo(question.place)}
              />
            )}
          </Loaded>
        </div>
      </section>
    </div>
  );
}

/** The shortest time between two requests for the route, in milliseconds. */
const ROUTE_PAUSE = 1000;

/**
 * Who answers now. One request runs at a time, because a computer that stopped answers none of them for some seconds.
 * A request can itself change the sync state, so the pause prevents a loop without a rest.
 */
function useRoute() {
  const [data, setData] = useState<{ route: AiRoute; sources: Commands["ai.sources"]["result"] }>();
  const reload = useRef(() => {});
  useEffect(() => {
    let stopped = false;
    let running = false;
    let again = false;
    const load = async () => {
      again = true;
      if (running) return;
      running = true;
      while (again && !stopped) {
        again = false;
        try {
          const [route, sources] = await Promise.all([call("ai.route"), call("ai.sources")]);
          if (!stopped) setData({ route, sources });
        } catch {
          // The old text stays. The next event asks again.
        }
        await new Promise((resolve) => setTimeout(resolve, ROUTE_PAUSE));
      }
      running = false;
    };
    reload.current = () => void load();
    void load();
    const stops = [
      on("sync.changed", () => void load()),
      on("account.changed", () => void load()),
      on("ai.selected", () => void load()),
      // A finished question can use up the trial quota.
      on("records.changed", (event) => event.kinds.includes("qa") && void load()),
    ];
    return () => {
      stopped = true;
      for (const stop of stops) stop();
    };
  }, []);
  return [data, () => reload.current()] as const;
}

function routeText(text: (typeof texts)["zh"], route: AiRoute, computer: boolean): string {
  switch (route.via) {
    case "local":
      return text.route.local(route.name ?? "");
    case "computer":
      return text.route.computer(route.name ?? "");
    case "trial":
      return text.route.trial(route.trialLeft ?? 0);
    case "none":
      if (computer) return text.route.noneOnComputer;
      return route.name ? text.route.noSource(route.name) : text.route.none;
  }
}

/** Says why a question waits. The same data as for the next question, so the two texts agree. */
function Queued() {
  const text = useText(texts);
  const [data] = useRoute();
  const reason = () => {
    switch (data?.route.via) {
      case "local":
        return text.queuedHere;
      case "computer":
        return text.queuedOnline(data.route.name ?? "");
      case "none":
        if (data.sources.computer) return text.queuedNoSourceHere;
        return data.route.name ? text.queuedNoSource(data.route.name) : text.queuedOffline;
      default:
        return text.queued;
    }
  };
  return <p className="muted">{reason()}</p>;
}

/**
 * Shows questions, the newest first. Answers grow while they arrive.
 * Render it without questions too: the first piece of an answer can arrive before the question is in the list.
 */
export function QuestionList(props: {
  questions: Question[];
  onGoTo: (question: Question) => void;
  /** `false` if the book of the question is deleted. */
  canGoTo?: (question: Question) => boolean;
  /** The line above a question, for example the title of the book. */
  heading?: (question: Question) => string;
  /** The question that has its stop button at another place. */
  stopElsewhere?: string;
}) {
  const [live, setLive] = useState<Record<string, Events["ai.answer"]>>({});
  useEffect(() => on("ai.answer", (event) => setLive((old) => ({ ...old, [event.id]: event }))), []);
  const text = useText(texts);
  const questions = [...props.questions].sort((a, b) => b.createdAt - a.createdAt);
  if (!questions.length) return <p className="muted">{text.noHistory}</p>;
  return (
    <ul className="learn-list">
      {questions.map((question) => (
        <QuestionItem
          key={question.id}
          question={question}
          live={live[question.id]}
          heading={props.heading?.(question)}
          stopElsewhere={props.stopElsewhere === question.id}
          onGoTo={props.canGoTo?.(question) === false ? undefined : () => props.onGoTo(question)}
        />
      ))}
    </ul>
  );
}

function QuestionItem(props: {
  question: Question;
  live?: Events["ai.answer"];
  heading?: string;
  stopElsewhere: boolean;
  onGoTo?: () => void;
}) {
  const text = useText(texts);
  const { question } = props;
  const [error, setError] = useState<string>();
  // The record has the last word. The event is only newer while the answer arrives.
  const live = question.status === "answering" ? props.live : undefined;
  const status = live?.status ?? question.status;
  const answer = live?.text || question.answer;
  const code = live?.errorCode ?? question.errorCode;

  const act = (name: "ai.stop" | "ai.retry" | "ai.deleteQuestion") => {
    setError(undefined);
    call(name, { id: question.id }).catch((reason: CallError) => setError(reason.code));
  };

  return (
    <li className="learn-question" data-status={status}>
      {props.heading && <p className="small muted">{props.heading}</p>}
      {question.place && !props.onGoTo ? (
        <blockquote className="learn-quote">{question.place.quote}</blockquote>
      ) : question.place ? (
        <button type="button" className="learn-quote" title={text.goTo} onClick={props.onGoTo}>
          {question.place.quote}
        </button>
      ) : (
        <p className="small muted">{text.wholeBook}</p>
      )}
      <p className="learn-question-text">{question.question}</p>
      <div aria-live="polite" aria-busy={status === "answering"}>
        {answer && <Markdown text={answer} />}
        {status === "answering" && !answer && <p className="muted">{text.answering}</p>}
        {status === "queued" && <Queued />}
        {status === "stopped" && <p className="muted">{text.stopped}</p>}
        {status === "failed" && <p className="error">{errorText(text, code)}</p>}
      </div>
      {error && (
        <p className="error" role="alert">
          {errorText(text, error)}
        </p>
      )}
      <div className="learn-row">
        <span className="small muted">{status === "done" && question.answeredBy}</span>
        {((status === "answering" && !props.stopElsewhere) || status === "queued") && (
          <button type="button" className="learn-small" onClick={() => act("ai.stop")}>
            {text.stop}
          </button>
        )}
        {(status === "failed" || status === "stopped") && (
          <button type="button" className="learn-small" onClick={() => act("ai.retry")}>
            {text.retry}
          </button>
        )}
        {status !== "answering" && (
          <ConfirmButton label={text.remove} confirm={text.removeConfirm} onConfirm={() => act("ai.deleteQuestion")} />
        )}
      </div>
    </li>
  );
}
