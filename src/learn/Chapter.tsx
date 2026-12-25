import { useCallback, useEffect, useRef, useState } from "react";
import { call } from "../api";
import type { Chapter, Exercise, Pack, Place } from "../commands";
import { useText } from "../ui/text";
import { useData } from "../ui/useData";
import { Exercises } from "./Exercises";
import { Loaded } from "./parts";
import { texts } from "./text";

const PAUSE = 12 * 60 * 60 * 1000;

/**
 * Finds out that the user returns to a book after a long pause. `openedAt` is the time of the last reading.
 * The app can also stay open with the book on the screen, so this looks again when the window comes back.
 */
export function useReturn(openedAt?: number) {
  const last = useRef(openedAt ?? Date.now());
  const [returned, setReturned] = useState(() => Date.now() - last.current >= PAUSE);
  useEffect(() => {
    const look = () => {
      if (document.visibilityState === "visible" && Date.now() - last.current >= PAUSE) setReturned(true);
    };
    document.addEventListener("visibilitychange", look);
    window.addEventListener("focus", look);
    return () => {
      document.removeEventListener("visibilitychange", look);
      window.removeEventListener("focus", look);
    };
  }, []);
  const reading = useCallback(() => {
    last.current = Date.now();
  }, []);
  const close = useCallback(() => setReturned(false), []);
  return { returned, reading, close };
}

/** One line above the text. It offers the recap when the user returns to a book. */
export function ReturnLine(props: { pack?: Pack | null; unit: string; onOpen: () => void; onClose: () => void }) {
  const text = useText(texts);
  const recap = props.pack?.chapters.find((item) => item.units.includes(props.unit))?.recap;
  if (!recap) return null;
  return (
    <div className="learn-return">
      <button type="button" className="plain" onClick={props.onOpen}>
        <strong>{text.recap}</strong> {recap}
      </button>
      <button type="button" className="plain" aria-label={text.returnClose} title={text.returnClose} onClick={props.onClose}>
        ×
      </button>
    </div>
  );
}

/**
 * A quiet button in the reader. It offers the recap before a chapter, and the ideas and the exercises after it.
 * `fresh` means that the user did not turn a page since the book opened.
 * `passed` is the unit before this one, if it has only one page and the user just turned it.
 */
export function ChapterHint(props: {
  pack?: Pack | null;
  unit: string;
  passed?: string;
  page: number;
  atEnd: boolean;
  fresh: boolean;
  /** `unit` is in the chapter that the panel must show. */
  onOpen: (unit: string) => void;
}) {
  const text = useText(texts);
  const { unit, passed } = props;
  // The user had no other page to find the button of a short chapter.
  // Its exercises are more useful than the recap, which only repeats that chapter.
  if (passed && props.pack?.chapters.some((item) => item.units.at(-1) === passed)) {
    return (
      <button type="button" className="learn-hint" onClick={() => props.onOpen(passed)}>
        {text.chapterPassed}
      </button>
    );
  }
  const chapter = props.pack?.chapters.find((item) => item.units.includes(unit));
  if (!chapter) return null;
  const ended = props.atEnd && chapter.units.at(-1) === unit;
  const starts = props.fresh || (props.page === 0 && chapter.units[0] === unit);
  if (!ended && !(starts && chapter.recap)) return null;
  return (
    <button type="button" className="learn-hint" onClick={() => props.onOpen(unit)}>
      {ended ? text.chapterEnd : text.recap}
    </button>
  );
}

/**
 * The recap, the key ideas and the exercises of the chapter that contains `unit`.
 * `atEnd` means that the end of the unit is on the page.
 */
export function ChapterPanel(props: {
  bookId: string;
  unit: string;
  atEnd?: boolean;
  onGoTo: (place: Place) => void;
}) {
  const text = useText(texts);
  const { bookId, unit, onGoTo } = props;
  const chapter = useData(
    async () => {
      const [pack, overview] = await Promise.all([call("learn.pack", { bookId }), call("learn.overview")]);
      const found = pack?.chapters.find((item) => item.units.includes(unit));
      const exercises = found ? await call("learn.exercises", { bookId, chapterId: found.id }) : [];
      const book = overview.find((item) => item.bookId === bookId);
      const state = book?.chapters.find((item) => item.id === found?.id);
      return { hasPack: !!pack, chapter: found, exercises, read: !!state?.read, answered: state?.answered ?? 0 };
    },
    ["book", "chapter", "attempt"],
    [bookId, unit],
  );
  // The panel makes the page smaller, so the end can leave the page. The user has read it.
  const ended = useRef(new Set<string>());
  if (props.atEnd) ended.current.add(unit);
  return (
    <div className="learn-chapter">
      <Loaded from={chapter}>
        {({ hasPack, chapter, exercises, read, answered }) => {
          if (!chapter) return <p className="muted">{hasPack ? text.noChapter : text.noPack}</p>;
          const finished = read || ended.current.has(chapter.units.at(-1) ?? "");
          const recap = chapter.recap && (
            <section key="recap">
              <h3>{text.recap}</h3>
              <p className="learn-prose">{chapter.recap}</p>
            </section>
          );
          return (
            <>
              {!finished && recap}
              <section key="ideas">
                <h3>{text.ideas}</h3>
                {finished ? (
                  <Ideas ideas={chapter.ideas} onGoTo={onGoTo} />
                ) : (
                  <details>
                    <summary>{text.ideasEarly}</summary>
                    <Ideas ideas={chapter.ideas} onGoTo={onGoTo} />
                  </details>
                )}
              </section>
              {exercises.length > 0 && (
                <ChapterExercises
                  key={chapter.id}
                  exercises={exercises}
                  finished={finished}
                  answered={answered}
                  onGoTo={onGoTo}
                />
              )}
              {finished && recap}
            </>
          );
        }}
      </Loaded>
    </div>
  );
}

function Ideas(props: { ideas: Chapter["ideas"]; onGoTo: (place: Place) => void }) {
  const text = useText(texts);
  return (
    <ul className="learn-list">
      {props.ideas.map(({ title, text: explanation, place }) => (
        <li key={title}>
          <strong>{title}</strong>
          <p className="learn-prose">{explanation}</p>
          {place && (
            <button type="button" className="learn-quote" title={text.goTo} onClick={() => props.onGoTo(place)}>
              {place.quote}
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}

function ChapterExercises(props: {
  exercises: Exercise[];
  finished: boolean;
  answered: number;
  onGoTo: (place: Place) => void;
}) {
  const text = useText(texts);
  const { exercises, finished, answered } = props;
  const [open, setOpen] = useState(false);
  return (
    <section>
      <h3>{text.exercises}</h3>
      {open ? (
        <Exercises exercises={exercises} onGoTo={props.onGoTo} onClose={() => setOpen(false)} />
      ) : (
        <div className="learn-row">
          {!finished && !answered && <p className="muted">{text.exercisesLater(exercises.length)}</p>}
          <button type="button" className={finished && !answered ? "primary" : undefined} onClick={() => setOpen(true)}>
            {answered >= exercises.length
              ? text.exercisesAgain
              : finished || answered
                ? text.exercisesStart(exercises.length)
                : text.exercisesNow}
          </button>
        </div>
      )}
    </section>
  );
}
