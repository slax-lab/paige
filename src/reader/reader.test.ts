import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Pack, TocItem } from "../commands";
import type { Position } from "./engine";
import { footnote, isNoteLink } from "./footnotes";
import { currentEntry, flatten } from "./panels";
import { singleWord } from "./popups";
import { ChapterEnds } from "./progress";
import { readSettings, showsTranslation } from "./settings";
import { locate, TextMap } from "./textMap";
import { nearLine, offsetAt, paragraphAt, sentenceEnd, settled, wordAt } from "./touchSelection";
import { isHanText, typeset } from "./typeset";

function element(html: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.replaceChildren(root);
  return root;
}

test("offsets and text nodes agree in both directions", () => {
  const root = element("<p>一二<b>三</b></p><p></p><p>四😀五</p>");
  const map = new TextMap(root);
  expect(map.text).toBe("一二三四😀五");
  for (let offset = 0; offset < map.text.length; offset++) {
    const range = map.range(offset, offset + 1);
    expect(map.offsetOf(range.startContainer, range.startOffset)).toBe(offset);
    expect(range.toString()).toBe(map.text[offset]);
  }
  // A selection can start and end in elements.
  expect(map.offsetOf(root, 0)).toBe(0);
  expect(map.offsetOf(root, 2)).toBe(3);
  expect(map.offsetOf(root, 3)).toBe(map.text.length);
});

test("only one English word goes to the dictionary", () => {
  expect(["doubtfully", "“Alice’s,", " looking-glass!”", "doubt\u00adful", "don't"].map(singleWord)).toEqual([
    "doubtfully",
    "Alice’s",
    "looking-glass",
    "doubtful",
    "don't",
  ]);
  for (const text of ["two words", "one—two", "月光", "月light", "1st", "café", "...", ""]) expect(singleWord(text), text).toBeUndefined();
});

test("a finger finds the nearest place between two letters", () => {
  // Two lines: "abcd", and "ef" with empty space after it.
  const text = "abcdef";
  const letters = [...text].map((_, index) => {
    const left = (index % 4) * 10;
    const top = index < 4 ? 0 : 30;
    return { start: index, end: index + 1, left, right: left + 10, top, bottom: top + 20 };
  });
  const at = (x: number, y: number) => offsetAt(letters, text, x, y);
  expect([at(-50, 10), at(14, 10), at(16, 10), at(900, 10)]).toEqual([0, 1, 2, 4]);
  // A finger next to the short line stays on it, and above and below the text the nearest line counts.
  expect([at(39, 31), at(12, 24), at(12, 26), at(900, 900)]).toEqual([6, 1, 5, 6]);
  expect(offsetAt([], "", 1, 1)).toBeUndefined();
});

test("a finger that drifts stays on its line, and a clear movement leaves it", () => {
  const letter = (start: number, top: number) => ({ start, end: start + 1, left: 0, right: 10, top, bottom: top + 20 });
  const letters = [letter(0, 0), letter(1, 30), letter(2, 60)];
  const lines = (y: number) => nearLine(letters, { top: 30, bottom: 50 }, y).length;
  expect([lines(40), lines(21), lines(59), lines(19), lines(61)]).toEqual([1, 1, 1, 3, 3]);
});

test("the small movement of a finger that lifts does not change the selection", () => {
  const sample = (time: number, x: number, end: number) => ({ time, x, y: 0, start: 0, end });
  // The finger rests, then it rolls 5 pixels.
  expect(settled([sample(0, 0, 1), sample(100, 50, 6), sample(290, 55, 7)], 300)?.end).toBe(6);
  // A fast movement counts to its end.
  expect(settled([sample(0, 0, 1), sample(100, 50, 6), sample(290, 90, 11)], 300)?.end).toBe(11);
  // A finger that goes away and comes back also moved.
  expect(settled([sample(200, 50, 6), sample(240, 120, 14), sample(290, 55, 7)], 300)?.end).toBe(7);
  expect(settled([sample(290, 5, 2)], 300)?.end).toBe(2);
  expect(settled([], 300)).toBeUndefined();
});

test("a long press selects a word", () => {
  const word = (text: string, offset: number) => text.slice(...(Object.values(wordAt(text, offset)) as [number, number]));
  expect(word("She said doubtfully that", 12)).toBe("doubtfully");
  expect(word("今天晚上，很好的月光。", 8)).toBe("月光");
  expect(word(`${"a ".repeat(500)}pigeon`, 1003)).toBe("pigeon");
});

test("a word does not continue in the paragraph before", () => {
  const map = new TextMap(element("<p>words here.</p><p><b>Para</b>graph one</p>"));
  const at = map.text.indexOf("graph");
  const { start, end } = wordAt(map.text, at, paragraphAt(map, at));
  expect(map.text.slice(start, end)).toBe("Paragraph");
});

test("a sentence ends at its sign or at the end of the paragraph", () => {
  const map = new TextMap(element("<p>走了。</p>\n<h2>第二<b>章</b></h2>\n<p>“好。”他说。月光很好。</p>"));
  const from = (start: string, limit = map.text.length) => {
    const at = map.text.indexOf(start);
    return map.text.slice(at, sentenceEnd(map, at, limit));
  };
  expect(from("走")).toBe("走了。");
  expect(from("第")).toBe("第二章");
  expect(from("月")).toBe("月光很好。");
  // The page can end before the sentence.
  expect(from("月", map.text.indexOf("很"))).toBe("月光");
  // Space before the text does not count.
  expect(sentenceEnd(map, 3, map.text.length)).toBe(map.text.indexOf("章") + 1);
});

test("a range ends in the paragraph of its last character", () => {
  const map = new TextMap(element("<p>一二</p><p>三四</p>"));
  const range = map.range(0, 2);
  expect(range.endContainer).toBe(range.startContainer);
});

test("a place never contains half of an emoji", () => {
  const map = new TextMap(element(`<p>${"😀".repeat(30)}</p>`));
  expect(map.place("a", 1, 3)).toEqual({ unit: "a", start: 0, end: 4, quote: "😀😀" });
  expect(() => encodeURIComponent(map.place("a", 1).quote)).not.toThrow();
  expect(map.place("a", 21).start).toBe(20);
});

test("a place moves to the nearest copy of its quote", () => {
  const place = (start: number, end: number, quote: string) => ({ unit: "a", start, end, quote });
  expect(locate("从前慢慢走", place(2, 4, "慢慢"))).toEqual({ start: 2, end: 4 });
  expect(locate("a....a....a", place(8, 9, "a"))).toEqual({ start: 10, end: 11 });
  expect(locate("xabc", place(1, 1, "bc"))).toEqual({ start: 2, end: 2 });
  expect(locate("abc", place(9, 12, "z"))).toEqual({ start: 3, end: 3 });
});

test("typesetting does not change the text", () => {
  const root = element("<p>他说：「好。」（笑）用Rust写了100行「『代码』」。</p><pre>中a。」</pre>");
  const before = root.textContent;
  typeset(root, true);
  expect(root.textContent).toBe(before);
  const wrapped = (name: string) => [...root.querySelectorAll(`[class^="reader-${name}"]`)].map((item) => item.textContent);
  // In a pair, the first sign gives the space if it closes.
  expect(wrapped("squeeze")).toEqual(["：", "。", "」", "『", "』", "」"]);
  expect(wrapped("space")).toEqual(["用", "t", "了", "0"]);
  expect(root.querySelector("pre")?.children).toHaveLength(0);
});

test("quotes in Chinese text get the space of a full character", () => {
  const root = element(
    "<p>患“迫害狂”之类。“好！”他说：“‘是’，《书》。”It’s</p><p>He said “yes” and “it’s 中”.</p><p>“《呐喊》”</p><p>说“<b>好</b>”</p>",
  );
  const before = root.textContent;
  typeset(root, false);
  expect(root.textContent).toBe(before);
  const wrapped = (name: string) => [...root.querySelectorAll(`[class^="reader-${name}"]`)].map((item) => item.textContent).join("");
  expect(wrapped("open-double")).toBe("“““““");
  expect(wrapped("close-double")).toBe("”””””");
  // Two signs next to each other share their space.
  expect(wrapped("squeeze")).toBe("。！：‘’，》。《》");
  // The English paragraph and the apostrophe do not change.
  expect(root.querySelectorAll("p")[1]?.children).toHaveLength(0);
  expect(wrapped("close-single")).toBe("");
});

test("finds the poems between the paragraphs", () => {
  const poems = (html: string) => {
    const root = element(html);
    typeset(root, false);
    return root.querySelectorAll(".reader-poem").length;
  };
  expect(poems("<p>one<br>two</p>")).toBe(1);
  expect(poems("<blockquote>one<br><em>two</em><br></blockquote>")).toBe(1);
  expect(poems("<p>one<br></p><p>one<br> <em> </em><br></p><p><br>one</p>")).toBe(0);
  expect(poems('<p style="text-align:center">one<br>two</p>')).toBe(0);
});

test("finds the poems of old books in plain boxes", () => {
  const poems = (html: string) => {
    const root = element(html);
    typeset(root, false);
    return root.querySelectorAll(".reader-poem").length;
  };
  expect(poems("<div>“The ribs and terrors in the whale,<br>Arched over me a dismal gloom,</div>")).toBe(1);
  expect(poems("<div>床前明月光，<br>疑是地上霜。</div>")).toBe(1);
  // Some books have one box for the chapter and a line break after each paragraph.
  expect(poems(`<div>${"He said that it was late. ".repeat(5)}<br><br>${"She went home. ".repeat(9)}</div>`)).toBe(0);
  expect(poems(`<div>${"天色已经很晚了，".repeat(4)}<br>${"他慢慢走回家去。".repeat(4)}</div>`)).toBe(0);
  expect(poems("<div><p>one</p><br><p>two</p></div>")).toBe(0);
});

test("a chapter does not start with a new page", () => {
  const root = element(
    '<div class="book-body"><div style="break-after:column"> </div><hr style="break-after:column"><section style="break-before:column"><h2 style="break-before:column">One</h2><p style="break-before:column">Two</p></section></div>',
  );
  typeset(root, false);
  const breaks = (name: string) => {
    const { breakBefore, breakAfter } = (root.querySelector(name) as HTMLElement).style;
    return [breakBefore, breakAfter];
  };
  expect(breaks(".book-body > div")).toEqual(["auto", "auto"]);
  expect(breaks("hr")).toEqual(["auto", "auto"]);
  expect(breaks("section")).toEqual(["auto", ""]);
  expect(breaks("h2")).toEqual(["auto", ""]);
  expect(breaks("p")).toEqual(["column", ""]);
});

test("a line feed in the file makes no space between Chinese characters", () => {
  const root = element("<p>眾人\n倒捧著他去．\r\n  “好”\n说 話\nReader\n中\n　　新段</p><pre>一\n二</pre>");
  const before = root.textContent;
  typeset(root, false);
  expect(root.textContent).toBe(before);
  const hidden = [...root.querySelectorAll(".reader-feed")];
  expect(hidden.map((item) => item.textContent)).toEqual(["\n", "\n  ", "\n"]);
  expect(root.querySelectorAll("pre *")).toHaveLength(0);
});

test("typed spaces at the start of a paragraph are hidden and stay in the text", () => {
  const hidden = (html: string) => {
    const root = element(html);
    const before = root.textContent;
    typeset(root, false);
    expect(root.textContent).toBe(before);
    return [...root.querySelectorAll(".reader-indent")].map((item) => item.textContent);
  };
  expect(hidden("<p>\u3000\u3000天黑了。</p><p>\n\u3000\u3000<b>他</b>\u3000走了。</p>")).toEqual(["\u3000\u3000", "\n\u3000\u3000"]);
  expect(hidden("<p><span>\u3000\u3000</span><span>天黑了。</span></p>")).toEqual(["\u3000\u3000"]);
  expect(hidden("<p>\u00a0\u00a0\u00a0\u00a0It was late.</p>")).toEqual(["\u00a0".repeat(4)]);
  // A signature, a poem, code and an empty line keep their spaces.
  expect(hidden(`<p>${"\u3000".repeat(8)}鲁迅</p>`)).toEqual([]);
  expect(hidden("<p>\u3000\u3000床前明月光，<br>\u3000\u3000疑是地上霜。</p>")).toEqual([]);
  expect(hidden("<pre>\u3000\u3000一</pre><p>\u3000\u3000</p>")).toEqual([]);
  // One box for the chapter, with a line break after each paragraph.
  const line = `\u3000\u3000${"天色已经很晚了，".repeat(4)}`;
  expect(hidden(`<div>${line}<br>${line}<br><br>${line}</div>`)).toEqual(Array(3).fill("\u3000\u3000"));
  const root = element(`<div>${line}<br>${line}<br><br>${line}</div>`);
  typeset(root, false);
  expect(root.querySelectorAll(".reader-line-gap")).toHaveLength(1);
});

test("knows Chinese text from English text", () => {
  expect(isHanText("他读了 Alice’s Adventures 这本书。")).toBe(true);
  expect(isHanText("The word 中 means middle.")).toBe(false);
  expect(isHanText("")).toBe(false);
});

test("damaged settings become the default settings", () => {
  const defaults = readSettings(null);
  for (const text of ["{", "null", "1", '{"size":900,"font":"x","latin":"x","weight":950,"mode":1,"align":true,"pages":2}']) {
    expect(readSettings(text)).toEqual(defaults);
  }
  expect(readSettings('{"size":22,"mode":"scroll","sepia":true}')).toMatchObject({ size: 22, mode: "scroll", sepia: true });
  // An older version saved `justify: true` without a choice of the user.
  expect(readSettings('{"justify":true}').align).toBe("auto");
  expect(readSettings('{"justify":false}').align).toBe("start");
  expect(readSettings('{"font":"xuansan","latin":"ubuntu"}')).toMatchObject({ font: "xuansan", latin: "ubuntu" });
  expect(readSettings('{"weight":400}').weight).toBe(400);
  // Settings from before this choice get the heavier default.
  expect(readSettings('{"size":22}').weight).toBe(500);
  expect(readSettings('{"font":"notoSerif"}').font).toBe("serif");
  // The choice of an older version counts for books without their own choice.
  const old = readSettings('{"translation":true,"translations":{"a":false,"b":7}}');
  expect([showsTranslation(old, "a"), showsTranslation(old, "b")]).toEqual([false, true]);
});

test("finds footnote links without a label from the book", () => {
  const link = (html: string) => isNoteLink(element(html).querySelector("a") as HTMLElement);
  expect(link('<p>text<a data-note="">more</a></p>')).toBe(true);
  expect(link("<p>text<sup><a>12</a></sup></p>")).toBe(true);
  expect(link("<p>text<a>[3]</a></p>")).toBe(true);
  expect(link("<p>text<a>①</a></p>")).toBe(true);
  expect(link("<p>see page <a>12</a></p>")).toBe(false);
  expect(link("<p>see <a>Chapter 2</a></p>")).toBe(false);
  // The note itself links back to the text.
  expect(link("<p><a>[3]</a> The note</p>")).toBe(false);
});

test("reads the note at the target and leaves out the link back", () => {
  const html = '<div class="book-body"><p>正文</p><ol><li>一<p>甲 <a data-unit="a" data-start="0">↩</a></p></li><li>二</li></ol></div>';
  const note = (start: number) => footnote({ html, css: "" }, start, "b")?.textContent?.trim();
  expect(note(3)).toBe("一甲");
  expect(note(6)).toBe("二");
  const long = `<div class="book-body"><p>${"长".repeat(4000)}</p></div>`;
  expect(footnote({ html: long, css: "" }, 0, "b")).toBeUndefined();
});

test("finds the entry of the contents for a position", () => {
  const item = (title: string, unit: string, start: number, children: TocItem[] = []): TocItem => ({ title, unit, start, children });
  const toc = [item("Part", "b", 0, [item("One", "b", 0), item("Two", "b", 50)]), item("Three", "c", 0)];
  const units = ["a", "b", "c", "d"].map((unit) => ({ unit, length: 100 }));
  const entries = flatten(toc);
  const title = (index: number, offset: number) =>
    entries[currentEntry(entries, { units } as Parameters<typeof currentEntry>[1], index, offset)]?.title;
  expect([title(0, 0), title(1, 49), title(1, 50), title(3, 9)]).toEqual([undefined, "One", "Two", "Three"]);
});

const requests: string[] = [];
beforeEach(() => {
  requests.length = 0;
  vi.stubGlobal("fetch", async (_: string, { body }: { body: string }) => {
    requests.push(JSON.parse(body).chapterId);
    return Response.json(null);
  });
});
afterEach(() => vi.unstubAllGlobals());

type Step = [index: number, atEnd: boolean, reason: Position["reason"], start?: number];

function read(pack: Pack | null, steps: Step[]) {
  const ends = new ChapterEnds("b", ["cover", "one", "two"], pack);
  for (const [index, atEnd, reason, start = 0] of steps) {
    ends.move({ index, atEnd, reason, start, end: 0, page: 0, pages: 1, progress: 0 });
  }
  return requests;
}

test("a chapter ends when the reader reads its last page, not after a jump", () => {
  expect(read(null, [[1, true, "jump"]])).toEqual([]);
  expect(read(null, [[1, false, "jump"], [1, true, "turn"], [1, true, "turn"], [2, false, "turn"]])).toEqual(["one"]);
});

test("the end of a chapter does not count after a jump to it", () => {
  // To the last page, then on to the next chapter.
  expect(read(null, [[1, true, "jump", 90], [2, false, "turn"]])).toEqual([]);
  // The next chapter, back to the last page, and on again.
  expect(read(null, [[2, false, "jump"], [1, true, "turn", 90], [2, false, "turn"]])).toEqual([]);
  // Small movements in scroll mode.
  expect(read(null, [[1, true, "jump", 90], [1, true, "turn", 91], [1, true, "turn", 92]])).toEqual([]);
  // A change of the window is not reading.
  expect(read(null, [[1, false, "jump", 50], [1, true, "layout", 50]])).toEqual([]);
  // The reader goes back and reads the end.
  expect(read(null, [[1, true, "jump", 90], [1, false, "turn", 60], [1, true, "turn", 90]])).toEqual(["one"]);
});

test("a chapter with one page ends with the next page, and the last one immediately", () => {
  expect(read(null, [[1, true, "jump"], [2, true, "turn"]])).toEqual(["one", "two"]);
});

test("a content pack decides what a chapter is", () => {
  const chapter = { id: "ch1", title: "", units: ["one", "two"], recap: "", ideas: [] };
  const pack = { id: "p", title: "", chapters: [chapter] };
  expect(read(pack, [[0, true, "jump"], [1, false, "turn"], [1, true, "turn"], [2, true, "turn"]])).toEqual(["ch1"]);
});

test("a chapter that ends before its content pack arrives counts with the ID of the pack", () => {
  const step = { start: 0, end: 0, page: 0, pages: 1, progress: 0 };
  const ends = new ChapterEnds("b", ["cover", "one", "two"]);
  ends.move({ ...step, index: 1, atEnd: true, reason: "open" });
  ends.move({ ...step, index: 2, atEnd: false, reason: "turn" });
  expect(requests).toEqual([]);
  const chapter = { id: "ch1", title: "", units: ["one"], recap: "", ideas: [] };
  ends.setPack({ id: "p", title: "", chapters: [chapter] });
  expect(requests).toEqual(["ch1"]);
});
