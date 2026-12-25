import { useEffect, useRef, useState } from "react";
import { type CallError, call } from "../api";
import type { Exercise, Place } from "../commands";
import { useText } from "../ui/text";
import { errorText, texts } from "./text";

/** Shows the exercises one after the other. The list must not change while the user works on it. */
export function Exercises(props: {
  exercises: Exercise[];
  /** The line above an exercise, for example the title of the book. */
  heading?: (exercise: Exercise) => string;
  onGoTo: (place: Place, exercise: Exercise) => void;
  onClose: () => void;
}) {
  const text = useText(texts);
  const [index, setIndex] = useState(0);
  const [right, setRight] = useState(0);
  const [rings, setRings] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  // On a phone, the exercise can be below the screen. If it is too long, its start is more important than its end.
  useEffect(() => {
    box.current?.scrollIntoView({ block: "nearest" });
    box.current?.firstElementChild?.scrollIntoView({ block: "nearest" });
  }, [index]);
  const { exercises } = props;
  const exercise = exercises[index];
  if (!exercise) {
    return (
      <div ref={box} className="learn-exercise">
        <div role="status">
          <p>{text.finished(right, exercises.length)}</p>
          {rings > 0 && <p className="learn-rings">{text.grew(rings)}</p>}
        </div>
        <div className="learn-row">
          <button type="button" onClick={props.onClose}>
            {text.finish}
          </button>
        </div>
      </div>
    );
  }
  return (
    <div ref={box} className="learn-exercise">
      <div className="learn-row">
        <p className="small muted">
          {props.heading && `${props.heading(exercise)} · `}
          {text.step(index + 1, exercises.length)}
          {/* On a small screen, some options can be below the edge. */}
          {exercise.options && ` · ${text.choose(exercise.options.length)}`}
        </p>
        <button type="button" className="learn-small plain" onClick={props.onClose}>
          {text.close}
        </button>
      </div>
      <ExerciseCard
        key={exercise.id}
        exercise={exercise}
        last={index === exercises.length - 1}
        onAnswer={(correct, ring) => {
          if (correct) setRight(right + 1);
          if (ring) setRings(rings + 1);
        }}
        onGoTo={(place) => props.onGoTo(place, exercise)}
        onNext={() => setIndex(index + 1)}
      />
    </div>
  );
}

function ExerciseCard(props: {
  exercise: Exercise;
  last: boolean;
  onAnswer: (correct: boolean, ring: boolean) => void;
  onGoTo: (place: Place) => void;
  onNext: () => void;
}) {
  const text = useText(texts);
  const { exercise } = props;
  const [selected, setSelected] = useState<number>();
  const [shown, setShown] = useState(false);
  const [result, setResult] = useState<{ correct: boolean; wait: number }>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const reference = useRef<HTMLDivElement>(null);
  const compare = useRef<HTMLDivElement>(null);
  const explanation = useRef<HTMLDivElement>(null);
  // If both do not fit, the answer is more important than the buttons below it.
  useEffect(() => {
    if (!shown) return;
    compare.current?.scrollIntoView({ block: "nearest" });
    reference.current?.scrollIntoView({ block: "nearest" });
  }, [shown]);
  useEffect(() => {
    if (result) explanation.current?.scrollIntoView({ block: "nearest" });
  }, [result]);

  const answer = async (correct: boolean, option?: number) => {
    if (busy || result) return;
    setBusy(true);
    setError(undefined);
    try {
      const { nextAt, ring } = await call("learn.answer", { exerciseId: exercise.id, correct });
      setSelected(option);
      setResult({ correct, wait: nextAt - Date.now() });
      props.onAnswer(correct, ring);
    } catch (reason) {
      setError((reason as CallError).code);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <p className="learn-exercise-question">{exercise.question}</p>
      {exercise.type === "choice" ? (
        <ol className="learn-options">
          {exercise.options?.map((option, index) => {
            const correct = index === exercise.answer;
            const mark = !result ? undefined : correct ? "right" : index === selected ? "wrong" : "other";
            return (
              <li key={index}>
                <button
                  type="button"
                  data-mark={mark}
                  disabled={busy || !!result}
                  onClick={() => void answer(correct, index)}
                >
                  <span>{option}</span>
                  {mark === "right" && <span className="learn-mark">✓ {text.correctOption}</span>}
                  {mark === "wrong" && <span className="learn-mark">✗ {text.yourOption}</span>}
                </button>
              </li>
            );
          })}
        </ol>
      ) : (
        <>
          <textarea rows={3} aria-label={text.yourAnswer} placeholder={text.yourAnswer} readOnly={shown} />
          {!shown && (
            <div className="learn-row">
              <button type="button" className="primary" onClick={() => setShown(true)}>
                {text.showAnswer}
              </button>
            </div>
          )}
          {shown && (
            <div ref={reference} className="learn-reference">
              <p className="small muted">{text.reference}</p>
              <p>{exercise.answer}</p>
            </div>
          )}
          {shown && !result && (
            <div ref={compare} className="learn-row">
              <p>{text.compare}</p>
              <button type="button" disabled={busy} onClick={() => void answer(false)}>
                {text.wasWrong}
              </button>
              <button type="button" disabled={busy} onClick={() => void answer(true)}>
                {text.wasRight}
              </button>
            </div>
          )}
        </>
      )}
      {error && (
        <p className="error" role="alert">
          {errorText(text, error)}
        </p>
      )}
      {result && (
        <div ref={explanation} className="learn-result" role="status">
          <p>
            {exercise.type === "choice" && <strong>{result.correct ? text.right : text.wrong} </strong>}
            {exercise.explanation}
          </p>
          <p className="small muted">{waitText(text, result.wait)}</p>
          <div className="learn-row">
            {exercise.place && (
              <button type="button" onClick={() => exercise.place && props.onGoTo(exercise.place)}>
                {text.goTo}
              </button>
            )}
            <button type="button" className="primary" onClick={props.onNext}>
              {props.last ? text.result : text.next}
            </button>
          </div>
        </div>
      )}
    </>
  );
}

export function waitText(text: (typeof texts)["zh"], ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return text.nextMinutes(minutes);
  const hours = Math.round(minutes / 60);
  return hours < 24 ? text.nextHours(hours) : text.nextDays(Math.round(hours / 24));
}
