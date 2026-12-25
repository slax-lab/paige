import { useState } from "react";
import { call } from "../api";
import type { Exercise, Place } from "../commands";
import { useText } from "../ui/text";
import { useData } from "../ui/useData";
import { Exercises } from "./Exercises";
import { Loaded } from "./parts";
import { texts } from "./text";

/** The recap, the key ideas and the exercises of the chapter that contains `unit`. */
export function ChapterPanel(props: { bookId: string; unit: string; onGoTo: (place: Place) => void }) {
  const text = useText(texts);
  const { bookId, unit, onGoTo } = props;
  const chapter = useData(
    async () => {
      const pack = await call("learn.pack", { bookId });
      const found = pack?.chapters.find((item) => item.units.includes(unit));
      const exercises = found ? await call("learn.exercises", { bookId, chapterId: found.id }) : [];
      return { hasPack: !!pack, chapter: found, exercises };
    },
    ["book"],
    [bookId, unit],
  );
  return (
    <div className="learn-chapter">
      <Loaded from={chapter}>
        {({ hasPack, chapter, exercises }) => {
          if (!chapter) return <p className="muted">{hasPack ? text.noChapter : text.noPack}</p>;
          return (
            <>
              {chapter.recap && (
                <section>
                  <h3>{text.recap}</h3>
                  <p className="learn-prose">{chapter.recap}</p>
                </section>
              )}
              <section>
                <h3>{text.ideas}</h3>
                <ul className="learn-list">
                  {chapter.ideas.map((idea) => (
                    <li key={idea.title} className="learn-idea">
                      <strong>{idea.title}</strong>
                      <p className="learn-prose">{idea.text}</p>
                      {idea.place && (
                        <button
                          type="button"
                          className="learn-quote"
                          title={text.goTo}
                          onClick={() => idea.place && onGoTo(idea.place)}
                        >
                          {idea.place.quote}
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
              {exercises.length > 0 && (
                <ChapterExercises
                  key={chapter.id}
                  bookId={bookId}
                  chapterId={chapter.id}
                  exercises={exercises}
                  onGoTo={onGoTo}
                />
              )}
            </>
          );
        }}
      </Loaded>
    </div>
  );
}

function ChapterExercises(props: {
  bookId: string;
  chapterId: string;
  exercises: Exercise[];
  onGoTo: (place: Place) => void;
}) {
  const text = useText(texts);
  const { bookId, chapterId, exercises } = props;
  const [open, setOpen] = useState(false);
  const state = useData(
    async () => {
      const books = await call("learn.overview");
      const book = books.find((item) => item.bookId === bookId);
      return book?.chapters.find((item) => item.id === chapterId) ?? null;
    },
    ["chapter", "attempt"],
    [bookId, chapterId],
  );
  const read = state.data?.read ?? false;
  const answered = state.data?.answered ?? 0;
  return (
    <section>
      <h3>{text.exercises}</h3>
      {open ? (
        <Exercises exercises={exercises} onGoTo={props.onGoTo} onClose={() => setOpen(false)} />
      ) : (
        <div className="learn-row">
          {!read && !answered && <p className="muted">{text.exercisesLater(exercises.length)}</p>}
          <button type="button" className={read && !answered ? "primary" : undefined} onClick={() => setOpen(true)}>
            {answered >= exercises.length
              ? text.exercisesAgain
              : read || answered
                ? text.exercisesStart(exercises.length)
                : text.exercisesNow}
          </button>
        </div>
      )}
    </section>
  );
}
