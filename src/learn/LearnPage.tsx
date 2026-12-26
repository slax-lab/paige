import { useState } from "react";
import { call } from "../api";
import type { Book, BookLearning, Exercise, Question } from "../commands";
import { Shell } from "../ui/Shell";
import { useText } from "../ui/text";
import type { OpenBook } from "../ui/types";
import { useData } from "../ui/useData";
import { QuestionList } from "./Ask";
import { Exercises } from "./Exercises";
import { Loaded } from "./parts";
import { texts } from "./text";

const PAGE = 10;
/** The most exercises for one time. A long list pushes the user. */
const SESSION = 10;

/** The exercises that wait, the shell of each book, the weak points and all questions. */
export function Learn({ onOpen }: { onOpen: OpenBook }) {
  const text = useText(texts);
  const [session, setSession] = useState<{ number: number; exercises: Exercise[] }>();
  const begin = (exercises: Exercise[]) => setSession((old) => ({ number: (old?.number ?? 0) + 1, exercises }));
  const page = useData(async () => {
    const [books, deleted, overview, due, weak, questions] = await Promise.all([
      call("library.list"),
      call("library.deleted"),
      call("learn.overview"),
      call("learn.due", { limit: SESSION }),
      call("learn.weak", {}),
      call("ai.questions", {}),
    ]);
    const titles = new Map([
      ...deleted.map(({ id, title }) => [id, `${title} · ${text.deletedBook}`] as const),
      ...books.map(({ id, title }) => [id, title] as const),
    ]);
    return { books: new Map(books.map((book) => [book.id, book])), titles, overview, due, weak, questions };
  }, ["book", "deletedBook", "attempt", "review", "chapter", "qa"]);

  return (
    <div className="learn">
      <h1>{text.title}</h1>
      <Loaded from={page}>
        {({ books, titles, overview, due, weak, questions }) => {
          const titleOf = (item: { bookId: string }) => titles.get(item.bookId) ?? text.deletedBook;
          const count = overview.reduce((sum, book) => sum + book.due, 0);
          return (
            <>
              <section>
                <h2>{text.due}</h2>
                {session ? (
                  <Exercises
                    key={session.number}
                    exercises={session.exercises}
                    heading={titleOf}
                    onGoTo={(place, exercise) => onOpen(exercise.bookId, place)}
                    onClose={() => setSession(undefined)}
                  />
                ) : due.length ? (
                  <div className="learn-row learn-due">
                    <p>{text.dueCount(count, due.length)}</p>
                    <button type="button" className="primary" onClick={() => begin(due)}>
                      {text.dueStart}
                    </button>
                  </div>
                ) : (
                  <p className="muted">{text.dueNone}</p>
                )}
              </section>
              <section>
                <h2>{text.shells}</h2>
                {overview.length ? (
                  <>
                    <p className="small muted">{text.shellNote}</p>
                    <ul className="learn-shells">
                      {overview.map((item) => (
                        <ShellCard key={item.bookId} item={item} book={books.get(item.bookId)} onOpen={onOpen} />
                      ))}
                    </ul>
                  </>
                ) : (
                  <p className="muted">{text.noBooks}</p>
                )}
              </section>
              <section>
                <h2>{text.weak}</h2>
                {weak.length ? (
                  <ul className="learn-list">
                    {weak.map((exercise) => (
                      <li key={exercise.id} className="learn-weak">
                        <div>
                          <p className="small muted">{titleOf(exercise)}</p>
                          <p>{exercise.question}</p>
                        </div>
                        {exercise.place && (
                          <button type="button" onClick={() => onOpen(exercise.bookId, exercise.place)}>
                            {text.goTo}
                          </button>
                        )}
                        <button type="button" onClick={() => begin([exercise])}>
                          {text.again}
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="muted">{text.weakNone}</p>
                )}
              </section>
              <AllQuestions
                questions={questions}
                titleOf={titleOf}
                canOpen={(question) => books.has(question.bookId)}
                onOpen={onOpen}
              />
            </>
          );
        }}
      </Loaded>
    </div>
  );
}

function ShellCard(props: { item: BookLearning; book?: Book; onOpen: OpenBook }) {
  const text = useText(texts);
  const { item, book } = props;
  const rings = item.chapters.flatMap((chapter) => (chapter.ringDone ? [chapter.ringAt ?? 0] : []));
  const read = item.chapters.filter((chapter) => chapter.read).length;
  const title = book?.title ?? text.deletedBook;
  // A book without a pack does not tell how many chapters it has. It grows like a book of a usual length.
  const total = book?.packId ? item.chapters.length : Math.max(20, rings.length);
  return (
    <li>
      <button type="button" className="learn-shell" onClick={() => props.onOpen(item.bookId)}>
        <Shell rings={rings} total={total} label={text.shellLabel(title, rings.length)} />
        <span className="learn-book">{title}</span>
        <span className="learn-rings">{text.rings(rings.length)}</span>
        <span className="small muted">
          {book?.packId ? text.chaptersRead(read, item.chapters.length) : text.chaptersReadOnly(read)}
        </span>
        <span className="small muted">{text.numbers(item.questions, item.correct)}</span>
      </button>
    </li>
  );
}

function AllQuestions(props: {
  questions: Question[];
  titleOf: (question: Question) => string;
  canOpen: (question: Question) => boolean;
  onOpen: OpenBook;
}) {
  const text = useText(texts);
  const [limit, setLimit] = useState(PAGE);
  const questions = [...props.questions].sort((a, b) => b.createdAt - a.createdAt);
  const rest = questions.length - limit;
  return (
    <section>
      <h2>{text.questions}</h2>
      <QuestionList
        questions={questions.slice(0, limit)}
        heading={props.titleOf}
        canGoTo={props.canOpen}
        onGoTo={(question) => props.onOpen(question.bookId, question.place)}
      />
      {rest > 0 && (
        <button type="button" onClick={() => setLimit(limit + PAGE)}>
          {text.more(Math.min(rest, PAGE))}
        </button>
      )}
    </section>
  );
}
