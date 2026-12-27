import { useEffect, useRef, useState } from "react";
import { call } from "../api";
import type { Question } from "../commands";
import { useLanguage, useText } from "../ui/text";
import type { OpenBook } from "../ui/types";
import { useData } from "../ui/useData";
import { Composer, findAnswering, isDaily, QuestionList } from "./Ask";
import { Loaded } from "./parts";
import { ReadingTime } from "./ReadingTime";
import { texts } from "./text";

const PAGE = 10;

/** One conversation with Paige: the messages of the days and all questions. The newest part and the box are at the bottom. */
export function Learn({ onOpen }: { onOpen: OpenBook }) {
  const text = useText(texts);
  const language = useLanguage();
  const [limit, setLimit] = useState(PAGE);
  const page = useData(async () => {
    const [books, deleted, questions, daily] = await Promise.all([
      call("library.list"),
      call("library.deleted"),
      call("ai.questions", {}),
      call("ai.daily"),
    ]);
    const titles = new Map([
      ...deleted.map(({ id, title }) => [id, `${title} · ${text.deletedBook}`] as const),
      ...books.map(({ id, title }) => [id, title] as const),
    ]);
    return { books: new Set(books.map(({ id }) => id)), titles, questions, daily };
  }, ["book", "deletedBook", "qa", "setting"], [text]);
  const days = useData(() => call("reading.days"), ["readingDay"]);
  const history = useRef<HTMLElement>(null);
  const answering = findAnswering(page.data?.questions);

  // The core sorts the questions, the newest first.
  const newest = page.data?.questions.find((question) => isDaily(question) && question.status === "done");
  const seen = page.data?.daily.unread ? newest?.id : undefined;
  useEffect(() => {
    // The number on the tab stays if this fails.
    if (seen) call("ai.seeDaily", { id: seen }).catch(() => {});
  }, [seen]);

  const heading = (question: Question) => {
    if (isDaily(question)) return dayText(question, language);
    return question.bookId ? (page.data?.titles.get(question.bookId) ?? text.deletedBook) : undefined;
  };
  return (
    <div className="learn">
      <h1 className="learn-hidden">{text.title}</h1>
      {days.data && page.data && (
        <ReadingTime
          days={days.data}
          questions={page.data.questions}
          titleOf={(bookId) => page.data?.titles.get(bookId) ?? text.deletedBook}
          canOpen={(bookId) => page.data?.books.has(bookId) ?? false}
          onOpen={onOpen}
        />
      )}
      <Loaded from={page}>
        {({ books, questions, daily }) => {
          const more = questions.length - limit;
          return (
            <>
              <section ref={history} aria-label={text.conversation}>
                <div>
                  {more > 0 && (
                    <button type="button" className="plain" onClick={() => setLimit(limit + PAGE)}>
                      {text.more(Math.min(more, PAGE))}
                    </button>
                  )}
                  <QuestionList
                    questions={questions.slice(0, limit)}
                    empty={daily.on ? text.dailyNone : undefined}
                    heading={heading}
                    stopElsewhere={answering?.id}
                    canGoTo={(question) => books.has(question.bookId)}
                    onGoTo={(question) => onOpen(question.bookId, question.place)}
                  />
                </div>
              </section>
              <Composer
                answering={answering}
                onAsked={async () => {
                  await page.reload();
                  // The new question is at the end.
                  if (history.current) history.current.scrollTop = 0;
                }}
              />
            </>
          );
        }}
      </Loaded>
    </div>
  );
}

/** The ID has the date of the user. The time of the record can be on another day. */
function dayText(question: Question, language: string): string {
  const [year = 0, month = 1, day = 1] = question.id.slice(question.id.indexOf("/") + 1).split("-").map(Number);
  const date = new Date(year, month - 1, day);
  return date.toLocaleDateString(language === "zh" ? "zh-CN" : "en", { month: "long", day: "numeric", weekday: "long" });
}
