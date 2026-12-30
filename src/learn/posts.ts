import type { Highlight, Question } from "../commands";

/** One entry of the feed: a topic, a highlight, or a highlight together with the topic about the same text. */
export interface Post {
  id: string;
  question?: Question;
  highlight?: Highlight;
  /** The newest reply is first. */
  replies: Question[];
}

const time = ({ question, highlight }: Post) => Math.max(question?.createdAt ?? 0, highlight?.createdAt ?? 0);

/** The newest post is first. A reply does not move its post. */
export function toPosts(questions: Question[], highlights: Highlight[]): Post[] {
  const replies = new Map<string, Question[]>();
  for (const question of questions) {
    if (question.topicId) replies.set(question.topicId, [...(replies.get(question.topicId) ?? []), question]);
  }
  const posts: Post[] = [];
  const byPlace = new Map<string, Post>();
  const key = ({ bookId, place }: Highlight | Question) =>
    place && JSON.stringify([bookId, place.unit, place.start, place.end]);
  // The core sorts the questions, the newest first. The first question about a text keeps the highlight,
  // so a later question does not take the replies away from it.
  for (const question of questions) {
    if (question.topicId) continue;
    const post: Post = { id: question.id, question, replies: replies.get(question.id) ?? [] };
    posts.push(post);
    const place = key(question);
    if (place) byPlace.set(place, post);
  }
  for (const highlight of highlights) {
    const post = byPlace.get(key(highlight) ?? "");
    if (post && !post.highlight) post.highlight = highlight;
    else posts.push({ id: highlight.id, highlight, replies: [] });
  }
  return posts.sort((a, b) => time(b) - time(a));
}
