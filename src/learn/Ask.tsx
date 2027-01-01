import { Fragment, type KeyboardEvent, type Ref, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { type CallError, call, on } from "../api";
import type { AiRoute, Commands, Events, Highlight, Place, Question, ReadingPoint } from "../commands";
import { Mark } from "../ui/Mark";
import { isEink } from "../ui/theme";
import { useText } from "../ui/text";
import { useData } from "../ui/useData";
import { useVoice } from "../voice/useVoice";
import { onChange, settled, stamped, useChange } from "./choice";
import { Markdown } from "./Markdown";
import { OwnMenus, PhoneMenus } from "./ModelMenus";
import { paced, shared } from "./order";
import { ConfirmButton, Loaded } from "./parts";
import { errorText, texts } from "./text";

const LONGEST_QUESTION = 2000;
/** The feed shows this many replies below a post. */
const VISIBLE_REPLIES = 2;

/** A quote or a reply below a post has no Markdown layout. */
export function previewText(answer: string) {
  return answer
    .replace(/^\s*(#{1,6}|[-*+]|>)\s+/gm, "")
    .replace(/(\*\*|__|`)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The user can close the panel to look at the page. The text must not get lost. */
const drafts = shared<Record<string, string>>({});
/** The drafts that go out now. A panel that opens again must not send them a second time. */
const sends = shared<Record<string, boolean>>({});
/** Why a draft did not go out. */
const failures = shared<Record<string, string | undefined>>({});

/** The message that Paige writes each day. It has no question and no book. */
export const isDaily = (question: Question) => question.id.startsWith("daily/");

/** The newest question that gets its answer now. The button of the composer stops it. */
export function findAnswering(questions?: Question[]): Question | undefined {
  return questions
    ?.filter((question) => question.status === "answering" && !isDaily(question))
    .reduce<Question | undefined>((a, b) => (a && a.createdAt > b.createdAt ? a : b), undefined);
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
  const { bookId } = props;
  const history = useRef<HTMLElement>(null);
  const questions = useData(() => call("ai.questions", { bookId }), ["qa"], [bookId]);
  const live = useLive(questions.data);
  const answering = findAnswering(questions.data);
  return (
    <div className="learn-ask">
      <Composer
        {...props}
        answering={answering}
        onAsked={async () => {
          await questions.reload();
          // The new question is at the end.
          if (history.current) history.current.scrollTop = 0;
        }}
      />
      <section ref={history}>
        <div>
          <h3>{text.history}</h3>
          <Loaded from={questions}>
            {(data) => (
              <QuestionList
                questions={data}
                live={live}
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

/** A new topic uses the shelf and notes. A reply uses only its topic. */
export function Composer(props: {
  bookId?: string;
  place?: Place;
  here?: ReadingPoint;
  chapter?: string;
  onRemovePlace?: () => void;
  answering?: Question;
  topicId?: string;
  quote?: Question;
  newTopic?: boolean;
  /** Keeps the draft apart from the draft of the book in the reader. */
  draftKey?: string;
  /** The highlight of the conversation. Its note goes to the model too. */
  highlight?: Highlight;
  ref?: Ref<HTMLFormElement>;
  onAsked: () => Promise<void>;
}) {
  const text = useText(texts);
  const { bookId, place, answering } = props;
  const draftKey = props.draftKey ?? (props.topicId ? `topic/${props.topicId}` : (bookId ?? ""));
  const draft = drafts.use()[draftKey] ?? "";
  const error = failures.use()[draftKey];
  const setError = (code?: string) => failures.set({ ...failures.get(), [draftKey]: code });
  // Only a panel that was closed at the failure still has to show it.
  useEffect(() => () => failures.set({ ...failures.get(), [draftKey]: undefined }), [draftKey]);
  const sending = sends.use()[draftKey] ?? false;
  const field = useRef<HTMLTextAreaElement>(null);
  const note = useId();
  const [route] = useRoute();
  // On a phone, the focus opens the keyboard. It would cover the old answers.
  useEffect(() => {
    if (place || props.quote || (bookId && matchMedia("(pointer: fine)").matches)) {
      field.current?.focus({ preventScroll: true });
    }
  }, [place, props.quote?.id, bookId]);

  const stop = (id: string) => {
    setError(undefined);
    call("ai.stop", { id }).catch((reason: CallError) => setError(reason.code));
  };

  const change = (next: string) => {
    drafts.set({ ...drafts.get(), [draftKey]: next });
  };

  const voice = useVoice(field, change, draftKey, sending);

  // The field grows with the text.
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  }, [draft, voice.active]);

  const ask = async () => {
    const question = draft.trim();
    if (!question || sends.get()[draftKey] || voice.busy) return;
    const setSending = (on: boolean) => sends.set({ ...sends.get(), [draftKey]: on });
    setSending(true);
    setError(undefined);
    try {
      // The question goes to the AI that the menu shows. Without the change, the user decides again.
      if (!(await settled())) return;
      await call("ai.ask", {
        bookId,
        place,
        here: props.here,
        question,
        topicId: props.topicId,
        quoteId: props.quote?.id,
        highlightId: props.highlight?.note ? props.highlight.id : undefined,
      });
      // The user can write more during a slow change of the AI.
      if (drafts.get()[draftKey] === draft) change("");
      await props.onAsked();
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

  const wholeBook = !!bookId && !place;
  const content = props.topicId ? text.sentTopic : place ? text.sent : bookId ? text.sentBook : text.sentTalk;
  const sent = props.highlight?.note ? `${content}${text.sentNote}` : content;
  // The menus already name the AI of this device. During a change, the route is old.
  const { saving, saves } = useChange();
  const receiver = route && !saving && route.at >= saves && route.route.via !== "local" && (
    <p className="small muted learn-receiver" title={sent}>
      {routeText(text, route.route, route.sources.computer)}
    </p>
  );
  return (
    <form
      ref={props.ref}
      className="learn-form"
      data-in-use={!!(draft || answering || sending || error || voice.busy || voice.error) || undefined}
      onSubmit={(event) => {
        event.preventDefault();
        void ask();
      }}
    >
      {wholeBook && (
        <p id={note}>
          <span className="small muted">{text.wholeBookNote}</span>
        </p>
      )}
      {receiver}
      <div className="learn-composer">
        {(place || props.quote) && (
          <blockquote className="learn-composer-quote">
            {props.chapter && <span className="muted">{props.chapter}</span>}
            <p>{place?.quote ?? previewText(props.quote?.answer ?? "")}</p>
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
        {voice.error}
        <textarea
          ref={field}
          rows={1}
          maxLength={LONGEST_QUESTION}
          enterKeyHint="send"
          aria-label={text.askLabel}
          aria-describedby={wholeBook ? note : undefined}
          placeholder={
            place ? text.askAboutPlace : bookId ? text.askAboutBook : props.newTopic ? text.newTopic : text.askPaige
          }
          value={draft}
          onChange={(event) => change(event.target.value)}
          onKeyDown={onKeyDown}
        />
        {voice.status}
        <div className="learn-composer-row">
          <span className="learn-choices" title={sent} hidden={voice.active}>
            {route?.sources.computer && <OwnMenus sources={route.sources} at={route.at} />}
            {route && !route.sources.computer && (
              <PhoneMenus sources={route.sources} at={route.at} route={route.route} />
            )}
          </span>
          {voice.controls ?? voice.button}
          {!voice.active && (!!draft.trim() || (!answering && !voice.button)) && (
            <button
              type="submit"
              className="primary learn-send"
              aria-label={text.send}
              title={text.send}
              disabled={!draft.trim() || sending || voice.busy}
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
  );
}

/** Who answers now. `at` is the stamp of the data. */
export function useRoute() {
  const [data, setData] = useState<{ route: AiRoute; sources: Commands["ai.sources"]["result"]; at: number }>();
  useEffect(() => {
    let stopped = false;
    const load = paced(async () => {
      try {
        const { value, at } = await stamped(Promise.all([call("ai.route", {}), call("ai.sources")]));
        if (!stopped) setData({ route: value[0], sources: value[1], at });
      } catch {
        // The old text stays. The next event asks again.
      }
    });
    load.run();
    const onVisible = () => {
      if (document.visibilityState === "visible") load.run();
    };
    const stops = [
      on("sync.changed", load.run),
      on("devices.changed", load.run),
      on("ai.selected", load.run),
      onChange(load.run),
      load.stop,
    ];
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      document.removeEventListener("visibilitychange", onVisible);
      for (const stop of stops) stop();
    };
  }, []);
  return [data] as const;
}

function routeText(text: (typeof texts)["zh"], route: AiRoute, computer: boolean): string {
  if (route.via === "computer") return text.route.computer(route.name ?? "");
  if (computer) return text.route.noneOnComputer;
  return route.name ? text.route.noSource(route.name) : text.route.none;
}

/**
 * Says why a question waits. The same data as for the next question, so the two texts agree.
 * `paused` is for a question that already has a part of its answer.
 */
function Queued({ paused }: { paused: boolean }) {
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
        if (data.route.name) return text.queuedNoSource(data.route.name);
        return paused ? text.paused : text.queuedOffline;
      default:
        return paused ? text.paused : text.queued;
    }
  };
  return <p className="muted">{reason()}</p>;
}

interface TopicActions {
  replies: Map<string, Question[]>;
  /** The highlight of the same text as a topic. */
  highlights: Map<string, Highlight>;
  open?: (id: string) => void;
  quote?: (question: Question) => void;
}

/**
 * The answers that arrive now, by the ID of the question. The core sends each step only once, so use this in the
 * component that loads the questions: an answer can start before the list is there.
 */
export function useLive(questions?: Question[]) {
  const [live, setLive] = useState<Record<string, Events["ai.answer"]>>({});
  useEffect(() => on("ai.answer", (event) => setLive((old) => ({ ...old, [event.id]: event }))), []);
  // The record of an answer that ended has everything. A later retry must not show the old end.
  useEffect(() => {
    const ended = new Set(questions?.filter(({ status }) => status !== "answering").map(({ id }) => id));
    setLive((old) => {
      // A slow list can be older than a step that arrives now, so only an end goes away.
      const left = Object.entries(old).filter(([id, { status }]) => status === "answering" || !ended.has(id));
      return left.length < Object.keys(old).length ? Object.fromEntries(left) : old;
    });
  }, [questions]);
  return live;
}

/** Shows questions, the newest first. Answers grow while they arrive. */
export function QuestionList(props: {
  questions: Question[];
  live: ReturnType<typeof useLive>;
  topics?: TopicActions;
  /** The text without questions. */
  empty?: string;
  onGoTo: (question: Question) => void;
  /** `false` if the book of the question is deleted. */
  canGoTo?: (question: Question) => boolean;
  /** The line above a question, for example the title of the book. */
  heading?: (question: Question) => string | undefined;
  /** The question that has its stop button at another place. */
  stopElsewhere?: string;
}) {
  const text = useText(texts);
  // A topic keeps its first post above the replies, even if two devices have different clocks.
  const questions = props.topics ? props.questions : [...props.questions].sort((a, b) => b.createdAt - a.createdAt);
  const quotes = props.topics?.quote ? new Map(questions.map((q) => [q.id, q])) : undefined;
  if (!questions.length) return <p className="muted">{props.empty ?? text.noHistory}</p>;
  return (
    <ul className="learn-list">
      {questions.map((question) => (
        <QuestionItem
          key={question.id}
          question={question}
          topics={props.topics}
          quoted={question.quoteId ? quotes?.get(question.quoteId) : undefined}
          live={props.live[question.id]}
          heading={props.heading?.(question)}
          stopElsewhere={props.stopElsewhere === question.id}
          onGoTo={props.canGoTo?.(question) === false ? undefined : () => props.onGoTo(question)}
        />
      ))}
    </ul>
  );
}

export function QuestionItem(props: {
  question: Question;
  topics?: TopicActions;
  quoted?: Question;
  live?: Events["ai.answer"];
  heading?: string;
  stopElsewhere: boolean;
  onGoTo?: () => void;
}) {
  const text = useText(texts);
  const { question, topics } = props;
  const daily = isDaily(question);
  const replies = topics?.replies.get(question.id);
  const highlight = topics?.highlights.get(question.id);
  const note = highlight?.note;
  const [actions, setActions] = useState(false);
  const open = topics?.open;
  const touch = useRef<{ x: number; y: number } | undefined>(undefined);
  const [error, setError] = useState<string>();
  // The record has the last word. The event is only newer while the answer arrives.
  const live = question.status === "answering" ? props.live : undefined;
  const status = live?.status ?? question.status;
  const answer = live?.text || question.answer;
  const collapsible = status === "done" && !!topics?.quote;
  const code = live?.errorCode ?? question.errorCode;

  const act = (name: "ai.stop" | "ai.retry" | "ai.deleteQuestion") => {
    setError(undefined);
    const withReplies = name === "ai.deleteQuestion" && replies?.length ? true : undefined;
    call(name, { id: question.id, withReplies }).catch((reason: CallError) => setError(reason.code));
  };

  return (
    <li
      className="learn-question"
      data-status={status}
      data-daily={daily || undefined}
      data-highlight={!!highlight || undefined}
      id={topics?.quote ? `learn-${question.id}` : undefined}
      onClick={(event) => {
        if (!topics || (event.target as Element).closest("button") || window.getSelection()?.toString()) return;
        if (collapsible) setActions(!actions);
        open?.(question.id);
      }}
      onTouchStart={(event) => {
        if (!collapsible) return;
        const point = event.touches[0];
        touch.current = point && event.touches.length === 1 ? { x: point.clientX, y: point.clientY } : undefined;
      }}
      onTouchEnd={(event) => {
        if (!collapsible) return;
        const end = event.changedTouches[0];
        const start = touch.current;
        if (
          start &&
          end &&
          end.clientX - start.x > 64 &&
          Math.abs(end.clientY - start.y) < 32 &&
          !window.getSelection()?.toString()
        )
          topics?.quote?.(question);
      }}
    >
      {props.heading && (
        <p className="learn-post-head small muted">
          {daily && <Mark name="learn" size={18} />}
          {props.heading}
        </p>
      )}
      {question.place && !props.onGoTo ? (
        <blockquote className="learn-quote">{question.place.quote}</blockquote>
      ) : (
        question.place && (
          <button type="button" className="learn-quote" title={text.goTo} onClick={props.onGoTo}>
            {question.place.quote}
          </button>
        )
      )}
      {props.quoted && (
        <button
          type="button"
          className="learn-quote learn-quoted"
          onClick={() => document.getElementById(`learn-${props.quoted?.id}`)?.scrollIntoView({ block: "center" })}
        >
          {previewText(props.quoted.answer)}
        </button>
      )}
      {note && (
        <p className="learn-post-note">
          <strong>{text.note}</strong> {note}
        </p>
      )}
      {!daily && (
        <p className="learn-question-text">
          {question.reaction ? (
            <ReactionIcon up={question.question === "👍"} />
          ) : (
            question.question
          )}
        </p>
      )}
      <div className="learn-response" aria-live="polite" aria-busy={status === "answering"}>
        {answer && <Markdown text={answer} />}
        {collapsible && (
          <button
            type="button"
            className="plain learn-icon learn-more"
            aria-expanded={actions}
            aria-label={text.messageActions}
            title={text.messageActions}
            onClick={() => setActions(!actions)}
          >
            <Mark name="more" size={19} />
          </button>
        )}
        {status === "answering" && !answer && (
          daily || live?.lookingUp ? <p className="muted">{daily ? text.dailyWriting : text.lookingUp}</p> : <Answering />
        )}
        {status === "queued" && (daily ? (
            <p className="muted">{text.dailyWriting}</p>
          ) : (
            <Queued paused={!!answer} />
          ))}
        {status === "stopped" && <p className="muted">{text.stopped}</p>}
        {status === "failed" && (
          <p className="error">
            {daily && `${text.dailyFailed} `}
            {errorText(text, code)}
          </p>
        )}
      </div>
      {status === "done" && !!question.lookedUp?.length && (
        <p className="small muted">{text.lookedUp(question.lookedUp.map((book) => book.title))}</p>
      )}
      {error && (
        <p className="error" role="alert">
          {errorText(text, error)}
        </p>
      )}
      {(!collapsible || actions) && (
        <div className="learn-row">
          {status === "done" && !daily && <span className="small muted">{question.answeredBy}</span>}
          {((status === "answering" && !props.stopElsewhere) || status === "queued") && (
            <button type="button" className="learn-small" onClick={() => act("ai.stop")}>
              {text.stop}
            </button>
          )}
          {!daily && (status === "failed" || status === "stopped") && (
            <button type="button" className="learn-small" onClick={() => act("ai.retry")}>
              {text.retry}
            </button>
          )}
          {collapsible && (
            <button
              type="button"
              className="plain learn-icon"
              title={text.quoteAnswer}
              aria-label={text.quoteAnswer}
              onClick={() => {
                setActions(false);
                topics?.quote?.(question);
              }}
            >
              <Mark name="reply" size={18} />
            </button>
          )}
          {status !== "answering" && (
            <ConfirmButton
              label={text.remove}
              icon={topics && <Mark name="trash" size={17} />}
              confirm={replies?.length ? text.removeTopic : text.removeConfirm}
              onConfirm={() => act("ai.deleteQuestion")}
            />
          )}
        </div>
      )}
      {open && <PostActions root={question} replies={replies} open={open} />}
    </li>
  );
}

/** Three moving dots, as in a chat. The words stay where motion is not good: electronic paper and reduced motion. */
function Answering() {
  const text = useText(texts);
  const [still] = useState(() => isEink() || matchMedia("(prefers-reduced-motion: reduce)").matches);
  if (still) return <p className="muted">{text.answering}</p>;
  return (
    <p className="muted">
      <span className="learn-hidden">{text.answering}</span>
      <span className="learn-dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
    </p>
  );
}

function ReactionIcon({ up }: { up: boolean }) {
  const text = useText(texts);
  return (
    <span className={up ? "learn-up" : "learn-down"} role="img" aria-label={up ? text.like : text.dislike}>
      <Mark name="like" size={20} />
    </span>
  );
}

function PostActions({ root, replies, open }: { root: Question; replies?: Question[]; open: (id: string) => void }) {
  const text = useText(texts);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // The oldest of the visible replies is first, as in the conversation.
  const visible = replies?.slice(0, VISIBLE_REPLIES).reverse() ?? [];
  const hidden = (replies?.length ?? 0) - visible.length;
  const reaction = replies?.find((reply) => reply.reaction);
  const react = async (question: string) => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      if (reaction?.question === question) {
        await call("ai.deleteQuestion", { id: reaction.id });
      } else {
        await call("ai.ask", { topicId: root.id, question, reaction: true });
      }
    } catch (reason) {
      setError((reason as CallError).code);
    } finally {
      setBusy(false);
    }
  };
  const answerOf = (reply: Question) =>
    ({
      done: previewText(reply.answer),
      queued: previewText(reply.answer) || text.queued,
      answering: text.answering,
      failed: errorText(text, reply.errorCode),
      stopped: text.stopped,
    })[reply.status];
  return (
    <>
      <div className="learn-actions">
        {root.status === "done" &&
          ["👍", "👎"].map((sign) => (
            <button
              key={sign}
              type="button"
              className="plain learn-icon"
              aria-pressed={reaction?.question === sign}
              title={sign === "👍" ? text.like : text.dislike}
              disabled={busy}
              onClick={() => void react(sign)}
            >
              <ReactionIcon up={sign === "👍"} />
            </button>
          ))}
        <button type="button" className="plain learn-chat" onClick={() => open(root.id)}>
          <Mark name="chat" size={19} />
          {visible.length ? text.resume : text.chat}
        </button>
      </div>
      {error && (
        <p className="error" role="alert">
          {errorText(text, error)}
        </p>
      )}
      {visible.length > 0 && (
        <div className="learn-preview" aria-live="polite">
          {hidden > 0 && (
            <button type="button" className="plain" onClick={() => open(root.id)}>
              {text.allReplies(visible.length + hidden)}
            </button>
          )}
          {visible.map((reply) => (
            <Fragment key={reply.id}>
              <p>
                <strong>{text.me}</strong>{" "}
                {reply.reaction ? <ReactionIcon up={reply.question === "👍"} /> : previewText(reply.question)}
              </p>
              <p>
                <strong>{text.paige}</strong> {answerOf(reply)}
              </p>
            </Fragment>
          ))}
        </div>
      )}
    </>
  );
}
