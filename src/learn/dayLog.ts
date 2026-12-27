import type { Highlight, Question } from "../commands";
import { isDaily } from "./Ask";
import { dayOf } from "./daily";

export interface DayRecords {
  highlights: Highlight[];
  questions: Question[];
}

/** Paige writes the message of a day without the user, so the message alone does not mark a day. */
export function isNoted(day?: DayRecords): boolean {
  return !!day && (day.highlights.length > 0 || day.questions.some((question) => !isDaily(question)));
}

/** The highlights and the questions of each day, by the local date of the user. The order in a day stays the same. */
export function byDay(highlights: Highlight[], questions: Question[]): Map<string, DayRecords> {
  const days = new Map<string, DayRecords>();
  const of = (date: string) => {
    const day = days.get(date) ?? { highlights: [], questions: [] };
    days.set(date, day);
    return day;
  };
  for (const highlight of highlights) of(dayOf(highlight.createdAt)).highlights.push(highlight);
  for (const question of questions) {
    // The time of the message of a day can be on another day.
    of(isDaily(question) ? question.id.slice("daily/".length) : dayOf(question.createdAt)).questions.push(question);
  }
  return days;
}
