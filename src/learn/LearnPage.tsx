import { useEffect, useRef, useState } from "react";
import { call } from "../api";
import type { Question } from "../commands";
import { Dialog } from "../ui/Dialog";
import { Mark } from "../ui/Mark";
import { useLanguage, useText } from "../ui/text";
import type { OpenBook } from "../ui/types";
import { useData } from "../ui/useData";
import { Composer, findAnswering, isDaily, QuestionList } from "./Ask";
import { Loaded } from "./parts";
import { ReadingTime } from "./ReadingTime";
import { texts } from "./text";

const PAGE = 10;

export function Learn({ onOpen }: { onOpen: OpenBook }) {
  const text = useText(texts);
  const language = useLanguage();
  const [limit, setLimit] = useState(PAGE);
  const page = useData(
    async () => {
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
      const replies = new Map<string, Question[]>();
      const posts: Question[] = [];
      for (const question of questions) {
        if (!question.topicId) posts.push(question);
        else {
          const thread = replies.get(question.topicId) ?? [];
          thread.push(question);
          replies.set(question.topicId, thread);
        }
      }
      return { books: new Set(books.map(({ id }) => id)), titles, questions, posts, replies, daily };
    },
    ["book", "deletedBook", "qa", "setting"],
    [text],
  );
  const days = useData(() => call("reading.days"), ["readingDay"]);
  const feed = useRef<HTMLElement>(null);
  const chat = useRef<HTMLElement>(null);
  const [topic, setTopic] = useState<string>();
  const [quoteId, setQuoteId] = useState<string>();
  const root = page.data?.posts.find((post) => post.id === topic);
  const discussion = root ? [...(page.data?.replies.get(root.id) ?? []), root] : [];
  const active = findAnswering(discussion);
  const back = () => {
    setTopic(undefined);
    setQuoteId(undefined);
  };
  useEffect(() => {
    if (topic && !root) back();
  }, [topic, root]);

  // The core sorts the questions, the newest first.
  const newest = page.data?.posts.find((question) => isDaily(question) && question.status === "done");
  const seen = !topic && page.data?.daily.unread ? newest?.id : undefined;
  useEffect(() => {
    // The number on the tab stays if this fails.
    if (seen) call("ai.seeDaily", { id: seen }).catch(() => {});
  }, [seen]);

  const heading = (question: Question) => {
    if (question.topicId) return;
    const date = dayText(question, language);
    const name = question.bookId
      ? (page.data?.titles.get(question.bookId) ?? text.deletedBook)
      : isDaily(question)
        ? text.paige
        : text.me;
    return `${date} · ${name}`;
  };
  return (
    <>
      <div className="learn learn-feed">
        <header className="learn-head">
          <h1>{text.title}</h1>
          {days.data && page.data && (
            <ReadingTime
              days={days.data}
              questions={page.data.questions}
              titleOf={(bookId) => page.data?.titles.get(bookId) ?? text.deletedBook}
              canOpen={(bookId) => page.data?.books.has(bookId) ?? false}
              onOpen={onOpen}
            />
          )}
        </header>
        <Loaded from={page}>
          {({ books, posts, replies, daily }) => {
            const more = posts.length - limit;
            const visible = posts.slice(0, limit);
            const answering = findAnswering(visible);
            return (
              <>
                <section ref={feed} aria-label={text.feed}>
                  <div>
                    <QuestionList
                      questions={visible}
                      topics={{ replies, open: setTopic }}
                      empty={daily.on ? text.dailyNone : undefined}
                      heading={heading}
                      stopElsewhere={answering?.id}
                      canGoTo={(question) => books.has(question.bookId)}
                      onGoTo={(question) => onOpen(question.bookId, question.place)}
                    />
                    {more > 0 && (
                      <button type="button" className="plain" onClick={() => setLimit(limit + PAGE)}>
                        {text.more(Math.min(more, PAGE))}
                      </button>
                    )}
                  </div>
                </section>
                <Composer
                  newTopic
                  answering={answering}
                  onAsked={async () => {
                    await page.reload();
                    if (feed.current) feed.current.scrollTop = 0;
                  }}
                />
              </>
            );
          }}
        </Loaded>
      </div>
      {root && page.data && (
        <Dialog title={text.conversation} onClose={back}>
          <div className="learn learn-thread">
            <header className="learn-head">
              <button type="button" className="plain" onClick={back} aria-label={text.backFeed}>
                <Mark name="back" size={20} />
                {text.title}
              </button>
              <h1>{text.paige}</h1>
            </header>
            <section ref={chat} aria-label={text.conversation}>
              <div>
                <QuestionList
                  questions={discussion}
                  topics={{ replies: page.data.replies, quote: (q) => setQuoteId(q.id) }}
                  heading={heading}
                  stopElsewhere={active?.id}
                  canGoTo={(question) => page.data?.books.has(question.bookId) ?? false}
                  onGoTo={(question) => onOpen(question.bookId, question.place)}
                />
              </div>
            </section>
            <Composer
              topicId={root.id}
              quote={discussion.find((question) => question.id === quoteId)}
              onRemovePlace={() => setQuoteId(undefined)}
              answering={active}
              onAsked={async () => {
                setQuoteId(undefined);
                await page.reload();
                if (chat.current) chat.current.scrollTop = 0;
              }}
            />
          </div>
        </Dialog>
      )}
    </>
  );
}

/** The ID has the date of the user. The time of the record can be on another day. */
function dayText(question: Question, language: string): string {
  const date = isDaily(question)
    ? new Date(question.id.slice("daily/".length) + "T12:00:00")
    : new Date(question.createdAt);
  return date.toLocaleDateString(language === "zh" ? "zh-CN" : "en", {
    month: "long",
    day: "numeric",
    weekday: "long",
  });
}
