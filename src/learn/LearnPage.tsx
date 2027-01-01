import { useEffect, useMemo, useRef, useState } from "react";
import { call } from "../api";
import type { Highlight, Question } from "../commands";
import { showBars, useHeight } from "../ui/bars";
import { Dialog } from "../ui/Dialog";
import { LoadMore } from "../ui/LoadMore";
import { Mark } from "../ui/Mark";
import { useLanguage, useText } from "../ui/text";
import type { OpenBook } from "../ui/types";
import { useData } from "../ui/useData";
import { Composer, findAnswering, isDaily, QuestionItem, QuestionList, useLive } from "./Ask";
import { HighlightItem } from "./HighlightItem";
import { Loaded } from "./parts";
import { type Post, toPosts } from "./posts";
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
      return { books: new Set(books.map(({ id }) => id)), titles, questions, daily };
    },
    ["book", "deletedBook", "qa", "setting"],
    [text],
  );
  // Apart from the page, so the conversations stay if the notes do not load.
  const notes = useData(() => call("notes.list", {}), ["highlight"]);
  const { posts, replies, highlights } = useMemo(() => {
    const { questions = [], titles } = page.data ?? {};
    // The sync can bring a highlight before its book.
    const posts = toPosts(questions, notes.data?.highlights.filter(({ bookId }) => titles?.has(bookId)) ?? []);
    const replies = new Map<string, Question[]>();
    const highlights = new Map<string, Highlight>();
    for (const post of posts) {
      if (!post.question) continue;
      replies.set(post.id, post.replies);
      if (post.highlight) highlights.set(post.id, post.highlight);
    }
    return { posts, replies, highlights };
  }, [page.data, notes.data]);
  const days = useData(() => call("reading.days"), ["readingDay"]);
  const feed = useRef<HTMLElement>(null);
  const chat = useRef<HTMLElement>(null);
  const head = useHeight("--head-height");
  const composer = useHeight("--composer-height");
  const [topic, setTopic] = useState<string>();
  const [quoteId, setQuoteId] = useState<string>();
  const [fresh, setFresh] = useState<string>();
  const live = useLive(page.data?.questions);
  // The first question about a highlight becomes the topic. The conversation stays open then.
  const post = topic ? posts.find(({ id, highlight }) => id === topic || highlight?.id === topic) : undefined;
  const root = post?.question;
  const discussion = root ? [...post.replies, root] : [];
  const active = findAnswering(discussion);
  const back = () => {
    setTopic(undefined);
    setQuoteId(undefined);
  };
  useEffect(() => {
    if (topic && !post) back();
  }, [topic, post]);

  // The core sorts the questions, the newest first.
  const newest = page.data?.questions.find((question) => isDaily(question) && question.status === "done");
  const seen = !topic && page.data?.daily.unread ? newest?.id : undefined;
  useEffect(() => {
    // The number on the tab stays if this fails.
    if (!seen) return;
    setFresh(seen);
    call("ai.seeDaily", { id: seen }).catch(() => {});
  }, [seen]);
  // New highlights must not hide a message that the user has not seen. It stays first until the user leaves or asks.
  const first = (posts: Post[]) => {
    const top = posts.find(({ id }) => id === (seen ?? fresh));
    return top ? [top, ...posts.filter((item) => item !== top)] : posts;
  };

  const heading = (item: Question | Highlight) => {
    const question = "question" in item ? item : undefined;
    if (question?.topicId) return "";
    const daily = !!question && isDaily(question);
    const date = dayText(daily ? new Date(`${item.id.slice("daily/".length)}T12:00:00`) : new Date(item.createdAt), language);
    if (daily) return `${text.paige} · ${date}`;
    return `${date} · ${item.bookId ? (page.data?.titles.get(item.bookId) ?? text.deletedBook) : text.me}`;
  };
  const goTo = ({ bookId, place }: Question | Highlight) =>
    page.data?.books.has(bookId) ? () => onOpen(bookId, place) : undefined;
  return (
    <>
      <div className="learn learn-feed">
        <header ref={head} className="learn-head">
          <h1>{text.title}</h1>
          {days.data && page.data && (
            <ReadingTime
              live={live}
              days={days.data}
              questions={page.data.questions}
              titleOf={(bookId) => page.data?.titles.get(bookId) ?? text.deletedBook}
              canOpen={(bookId) => page.data?.books.has(bookId) ?? false}
              onOpen={onOpen}
            />
          )}
        </header>
        <Loaded from={page}>
          {({ daily }) => {
            const visible = first(posts).slice(0, limit);
            const answering = findAnswering(visible.flatMap(({ question }) => question ?? []));
            return (
              <>
                <section ref={feed} aria-label={text.feed}>
                  <div>
                    <Loaded from={notes}>{() => null}</Loaded>
                    {visible.length === 0 && notes.data && <p className="muted">{daily.on ? text.dailyNone : text.noHistory}</p>}
                    <ul className="learn-list">
                      {visible.map(({ id, question, highlight }) =>
                        question ? (
                          <QuestionItem
                            key={id}
                            question={question}
                            topics={{ replies, highlights, open: setTopic }}
                            live={live[id]}
                            heading={heading(question)}
                            stopElsewhere={answering?.id === id}
                            onGoTo={goTo(question)}
                          />
                        ) : (
                          highlight && (
                            <HighlightItem
                              key={id}
                              highlight={highlight}
                              heading={heading(highlight)}
                              onGoTo={goTo(highlight)}
                              onOpen={goTo(highlight) && (() => setTopic(id))}
                            />
                          )
                        ),
                      )}
                    </ul>
                    {posts.length > limit && <LoadMore key={limit} onLoad={() => setLimit(limit + PAGE)} />}
                  </div>
                </section>
                <Composer
                  ref={composer}
                  newTopic
                  answering={answering}
                  onAsked={async () => {
                    setFresh(undefined);
                    await page.reload();
                    if (feed.current) feed.current.scrollTop = 0;
                  }}
                />
                {/* On a phone, it takes the place of the hidden box. */}
                <button
                  type="button"
                  className="primary learn-new"
                  aria-label={text.startTopic}
                  title={text.startTopic}
                  onClick={({ currentTarget }) => {
                    showBars(currentTarget);
                    // iOS opens the keyboard only for a focus during the tap.
                    currentTarget.parentElement?.querySelector("textarea")?.focus({ preventScroll: true });
                  }}
                >
                  <Mark name="newChat" size={24} />
                </button>
              </>
            );
          }}
        </Loaded>
      </div>
      {post && page.data && (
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
                {root ? (
                  <QuestionList
                    questions={discussion}
                    live={live}
                    topics={{
                      replies,
                      highlights,
                      quote: (question) => setQuoteId(question.id),
                    }}
                    heading={heading}
                    stopElsewhere={active?.id}
                    canGoTo={(question) => page.data?.books.has(question.bookId) ?? false}
                    onGoTo={(question) => onOpen(question.bookId, question.place)}
                  />
                ) : (
                  post.highlight && (
                    <ul className="learn-list">
                      <HighlightItem
                        highlight={post.highlight}
                        heading={heading(post.highlight)}
                        onGoTo={goTo(post.highlight)}
                      />
                    </ul>
                  )
                )}
              </div>
            </section>
            <Composer
              key={post.id}
              highlight={post.highlight}
              {...(root
                ? { topicId: root.id }
                : {
                    bookId: post.highlight?.bookId,
                    place: post.highlight?.place,
                    draftKey: `highlight/${post.id}`,
                  })}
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

function dayText(date: Date, language: string): string {
  return date.toLocaleDateString(language === "zh" ? "zh-CN" : "en", {
    month: "long",
    day: "numeric",
    weekday: "long",
  });
}
