import { useEffect, useMemo, useRef, useState } from "react";
import { call } from "../api";
import type { Question, ReadingDay } from "../commands";
import { Dialog } from "../ui/Dialog";
import { useLanguage, useText } from "../ui/text";
import type { OpenBook } from "../ui/types";
import { useData } from "../ui/useData";
import { isDaily, QuestionList, type useLive } from "./Ask";
import { dayOf } from "./daily";
import { byDay, isNoted } from "./dayLog";
import { Loaded } from "./parts";
import { texts } from "./text";

const WEEKS = 53;
/** The first minute of each step of the color. The steps stay the same, so a color always means the same time. */
const STEPS = [0, 15, 30, 60];

/** `2026-01-31` as a time at noon, so a change of the clock does not move the day. */
function noon(date: string): Date {
  const [year = 0, month = 1, day = 1] = date.split("-").map(Number);
  return new Date(year, month - 1, day, 12);
}

export function moveDay(date: string, days: number): string {
  const time = noon(date);
  time.setDate(time.getDate() + days);
  return dayOf(time.getTime());
}

/** The Monday of the week. */
export function weekStart(date: string): string {
  return moveDay(date, -((noon(date).getDay() + 6) % 7));
}

/** From 0 for no time to 4. */
export function level(seconds: number): number {
  return seconds > 0 ? STEPS.filter((minutes) => seconds >= minutes * 60).length : 0;
}

interface Records {
  days: ReadingDay[];
  questions: Question[];
  live: ReturnType<typeof useLive>;
  titleOf: (bookId: string) => string;
  /** `false` if the book is deleted. */
  canOpen: (bookId: string) => boolean;
  onOpen: OpenBook;
}

/** The time of today and of this week in one line. It opens the calendar. */
export function ReadingTime(props: Records) {
  const { days } = props;
  const text = useText(texts);
  const [open, setOpen] = useState(false);
  const today = dayOf(Date.now());
  const start = weekStart(today);
  const now = days.find(({ date }) => date === today)?.seconds ?? 0;
  const week = days.reduce((sum, { date, seconds }) => (date >= start && date <= today ? sum + seconds : sum), 0);
  return (
    <>
      <button type="button" className="plain small learn-time" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <span>{text.readingTime}</span>
        {/* A zero would push the user. */}
        <span className="muted">
          {[now > 0 && text.timeToday(text.duration(now)), week > 0 && text.timeWeek(text.duration(week))]
            .filter(Boolean)
            .join(" · ")}
        </span>
      </button>
      {open && <Calendar {...props} today={today} onClose={() => setOpen(false)} />}
    </>
  );
}

function Calendar(props: Records & { today: string; onClose: () => void }) {
  const { days, today, questions } = props;
  const text = useText(texts);
  const locale = useLanguage() === "zh" ? "zh-CN" : "en";
  const [selected, setSelected] = useState(today);
  const scroller = useRef<HTMLDivElement>(null);
  const notes = useData(() => call("notes.list", {}), ["highlight"]);
  const records = useMemo(() => byDay(notes.data?.highlights ?? [], questions), [notes.data, questions]);
  const byDate = useMemo(() => new Map(days.map((day) => [day.date, day])), [days]);
  const weeks = useMemo(() => {
    const first = moveDay(weekStart(today), -7 * (WEEKS - 1));
    return Array.from({ length: WEEKS }, (_, week) => {
      const monday = moveDay(first, week * 7);
      return Array.from({ length: 7 }, (_, day) => moveDay(monday, day));
    });
  }, [today]);
  const first = weeks[0]?.[0] ?? today;
  const year = days.reduce((sum, { date, seconds }) => (date >= first && date <= today ? sum + seconds : sum), 0);
  const day = byDate.get(selected);
  const record = records.get(selected);

  // The newest week is at the right end, and the arrows can select a day that is not visible.
  // This is no layout effect, because the dialog opens in an effect of its own. Before that, nothing can scroll.
  useEffect(() => {
    scroller.current?.querySelector("[data-selected]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [selected]);

  const time = (createdAt: number) =>
    new Date(createdAt).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  const month = (date: string) => noon(date).toLocaleDateString(locale, { month: "short" });
  return (
    <Dialog title={text.readingTime} onClose={props.onClose}>
      <p className="muted">{year > 0 ? text.timeYear(text.duration(year)) : text.timeNone}</p>
      <div className="learn-calendar">
        <div className="learn-weekdays small muted" aria-hidden="true">
          {(weeks[0] ?? []).map((date, index) => (
            <span key={date}>{index % 2 === 0 && index < 6 && noon(date).toLocaleDateString(locale, { weekday: "short" })}</span>
          ))}
        </div>
        {/* The buttons below select a day with the keyboard, so 371 squares need no focus. */}
        <div
          ref={scroller}
          className="learn-weeks"
          role="img"
          aria-label={text.timeCalendar}
          onClick={(event) => {
            const date = event.target instanceof HTMLElement && event.target.dataset.date;
            if (date) setSelected(date);
          }}
        >
          {weeks.map((week, index) => {
            const [monday = ""] = week;
            const before = weeks[index - 1]?.[0];
            // The first column has no label, because the next month can start one column later.
            const label = before && before.slice(0, 7) !== monday.slice(0, 7) ? month(monday) : "";
            return (
              <div key={monday} className="learn-week">
                <span className="learn-month small muted">{label}</span>
                {week.map((date) =>
                  date <= today ? (
                    <span
                      key={date}
                      className="learn-day"
                      data-date={date}
                      data-level={level(byDate.get(date)?.seconds ?? 0)}
                      data-noted={(!byDate.get(date)?.seconds && isNoted(records.get(date))) || undefined}
                      data-selected={date === selected || undefined}
                    />
                  ) : (
                    <span key={date} />
                  ),
                )}
              </div>
            );
          })}
        </div>
      </div>
      <p className="learn-legend small muted">
        {STEPS.map((_, index) => (
          <span key={text.timeSteps[index]}>
            <span className="learn-day" data-level={index + 1} />
            {text.timeSteps[index]}
          </span>
        ))}
        <span>
          <span className="learn-day" data-noted />
          {text.dayNoted}
        </span>
      </p>
      <section className="learn-day-detail">
        <div className="learn-day-head">
          <button
            type="button"
            className="plain"
            aria-label={text.dayBefore}
            disabled={selected <= first}
            onClick={() => setSelected(moveDay(selected, -1))}
          >
            ‹
          </button>
          <p aria-live="polite">
            {noon(selected).toLocaleDateString(locale, { month: "long", day: "numeric", weekday: "short" })}
            <strong>{text.duration(day?.seconds ?? 0)}</strong>
          </p>
          <button
            type="button"
            className="plain"
            aria-label={text.dayAfter}
            disabled={selected >= today}
            onClick={() => setSelected(moveDay(selected, 1))}
          >
            ›
          </button>
        </div>
        <ul>
          {day?.books.map(({ bookId, seconds }) => (
            <li key={bookId}>
              <span>{props.titleOf(bookId)}</span>
              <span className="muted">{text.duration(seconds)}</span>
            </li>
          ))}
        </ul>
        <Loaded from={notes}>
          {() =>
            record?.highlights.length ? (
              <section aria-label={text.dayNotes}>
                <h3>{text.dayNotes}</h3>
                <ul className="learn-day-notes">
                  {record.highlights.map(({ id, bookId, place, note, createdAt }) => (
                    <li key={id}>
                      <p className="small muted">
                        {time(createdAt)} · {props.titleOf(bookId)}
                      </p>
                      {props.canOpen(bookId) ? (
                        <button
                          type="button"
                          className="learn-quote"
                          title={text.goTo}
                          onClick={() => props.onOpen(bookId, place)}
                        >
                          {place.quote}
                        </button>
                      ) : (
                        <blockquote className="learn-quote">{place.quote}</blockquote>
                      )}
                      {note && <p className="learn-day-note">{note}</p>}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null
          }
        </Loaded>
        {record && record.questions.length > 0 && (
          <section aria-label={text.dayTalk}>
            <h3>{text.dayTalk}</h3>
            <QuestionList
              questions={record.questions}
              live={props.live}
              // The message of a day can have a time on another day.
              heading={(question) =>
                isDaily(question)
                  ? undefined
                  : [time(question.createdAt), question.bookId && props.titleOf(question.bookId)].filter(Boolean).join(" · ")
              }
              canGoTo={(question) => props.canOpen(question.bookId)}
              onGoTo={(question) => props.onOpen(question.bookId, question.place)}
            />
          </section>
        )}
      </section>
      <div className="learn-calendar-foot">
        <button type="button" onClick={props.onClose}>
          {text.closeCalendar}
        </button>
      </div>
    </Dialog>
  );
}
