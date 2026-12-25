#!/usr/bin/env node
// Builds crates/core/data/dictionary.tsv. The same input always gives the same bytes. packs/SOURCES.md names the input.
//
// node scripts/dictionary.mjs <ecdict.csv> <the folder "dict" of WordNet 3.0>
//
// The lines are in the order of their bytes, because the core uses a binary search. A line has the fields word, Chinese
// and English, with a tab between them and " | " between the meanings. A line with "=" gives the basic form of the word
// instead: "went\t=go".
import fs from "node:fs";
import path from "node:path";

const [csv, wordnet] = process.argv.slice(2);
if (!wordnet) throw new Error("usage: node scripts/dictionary.mjs <ecdict.csv> <WordNet dict folder>");
const target = path.join(import.meta.dirname, "../crates/core/data/dictionary.tsv");

const maxLines = 3;
const maxMeanings = 4;
const maxSenses = 2;

function* rows(text) {
  const field = /("(?:[^"]|"")*"|[^,\n]*)(,|\r?\n|$)/y;
  let row = [];
  while (field.lastIndex < text.length) {
    const [, value, end] = field.exec(text);
    row.push(value.startsWith('"') ? value.slice(1, -1).replaceAll('""', '"') : value);
    if (end === ",") continue;
    yield row;
    row = [];
  }
}

// WordNet has no pronouns and no prepositions. For these words it has only others, such as "IT" and "Maine" (ME).
const noEnglish = new Set("a an as at but by can he her i if in it may me might must no or our she so them they to us we who".split(" "));

/** For each word its senses, the most frequent one first. */
function readSenses() {
  const kinds = { 1: ["noun", "n."], 2: ["verb", "v."], 3: ["adj", "adj."], 4: ["adv", "adv."], 5: ["adj", "adj."] };
  const data = Object.fromEntries(["noun", "verb", "adj", "adv"].map((name) => [name, fs.readFileSync(path.join(wordnet, `data.${name}`))]));
  const senses = new Map();
  for (const line of fs.readFileSync(path.join(wordnet, "index.sense"), "utf8").trim().split("\n")) {
    const [key, offset, number, count] = line.split(" ");
    const [word, rest] = key.split("%");
    if (word.includes("_")) continue;
    const [file, kind] = kinds[rest[0]];
    if (!senses.has(word)) senses.set(word, []);
    senses.get(word).push({ file, kind, offset: Number(offset), number: Number(number), count: Number(count) });
  }
  for (const list of senses.values()) list.sort((a, b) => b.count - a.count || a.number - b.number);
  const define = ({ file, kind, offset }) => {
    const line = data[file].subarray(offset, data[file].indexOf(10, offset)).toString("utf8");
    // The examples and the remarks come after the first semicolon.
    const meaning = line.slice(line.indexOf(" | ") + 3).split(/;|: "/)[0].replace(/\([^)]*\)/g, "").replace(/\s+/g, " ").trim();
    return `${kind} ${meaning}`;
  };
  return { senses, define };
}

const { senses, define } = readSenses();
for (const word of noEnglish) senses.delete(word);
const weight = (word) => (senses.get(word) ?? []).reduce((sum, { count }) => sum + count, 0);

// "find的过去式和过去分词", "egg的复数形式"
const formNote = /^\s*(?:[a-z]+\.\s*)?\(?\s*([A-Za-z-]+)\s*的(?:过去|现在|复数|单数|第[一二三]|比较级|最高级|名词复数|动词)/;

// ECDICT often has these kinds last, but they can be the usual use of a common word: "well", "still", "like", "mine".
const small = /^(ad|adv|prep|conj|pron|aux|art)\b/;

function chinese(translation) {
  const lines = translation.split(/(?:\\r)?\\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("[网络]"));
  // The meanings in one science are only useful if there is no general meaning.
  const general = lines.filter((line) => !/^([a-z]+\.\s*)?\[/.test(line));
  const all = general.length ? general : lines.map((line) => line.replace(/^\[[^\]]*\]\s*/, ""));
  const first = all.slice(0, maxLines);
  const late = first.some((line) => small.test(line)) ? undefined : all.slice(maxLines).find((line) => small.test(line));
  return [...first, late ?? ""]
    .map((line) => line.replace(/^=\s*/, "").replace(/^a\. ?/, "adj. ").replace(/^ad\. ?/, "adv. "))
    .map((line) => {
      // A separator in brackets does not end a meaning.
      const parts = line.split(/[,，;；]\s*(?![^(（]*[)）])/).map((part) => part.trim()).filter(Boolean);
      return parts.slice(0, maxMeanings).join("；").replace(/\s+/g, " ").replaceAll("|", "/");
    })
    .filter(Boolean);
}

const words = new Map();
for (const [word, , , translation, , collins, oxford, , bnc, frq, exchange] of rows(fs.readFileSync(csv, "utf8"))) {
  if (!/^[A-Za-z]+(?:['-][A-Za-z]+)*$/.test(word) || word.length > 40 || !translation.trim()) continue;
  const key = word.toLowerCase();
  const forms = Object.fromEntries(exchange.split("/").filter(Boolean).map((part) => part.split(":")));
  const lines = chinese(translation);
  const [noted, note] = translation.split("\\n").map((line) => formNote.exec(line)).find(Boolean) ?? [];
  words.set(key, {
    word,
    lines,
    own: lines.some((line) => !formNote.test(line)),
    base: (/[pdi3s]/.test(forms[1] ?? "") ? forms[0] : note)?.toLowerCase(),
    // "wounds" can also be the plural of a noun.
    ofVerb: /[pdi3s]/.test(forms[1] ?? "") ? !forms[1].includes("s") : /过去|现在|第三|动词/.test(noted ?? ""),
    known: Number(collins) > 0 || Number(oxford) > 0 || Number(bnc) > 0 || Number(frq) > 0 || senses.has(key) || word.includes("-") || word.includes("'"),
    forms: ["p", "d", "i", "3", "s", "r", "t"].map((name) => forms[name]).filter(Boolean),
  });
}

/** The basic form of an inflected form. */
function baseOf(key) {
  // ECDICT has only the plural of "doe" here.
  const base = key === "does" ? "do" : words.get(key).base;
  return base !== key && words.get(base)?.known ? base : undefined;
}

/** "left" and "rose" are also common words of their own. "saw" is almost always a form of "see". */
const isOwnWord = (key, base) => words.get(key).own && senses.has(key) && weight(key) * 50 >= weight(base);

/** The most frequent sense, and the second one if it is also frequent. */
function english(key, [line = ""], onlyVerb = false) {
  // Without a frequency, the first kind of word in the Chinese text decides.
  const kind = { vt: "v.", vi: "v." }[/^[a-z]+/.exec(line)?.[0]] ?? /^[a-z]+\./.exec(line)?.[0];
  const often = ({ count }) => (count < 5 ? 0 : count);
  const list = (senses.get(key) ?? []).filter((sense) => !onlyVerb || sense.kind === "v.").sort((a, b) => often(b) - often(a) || (b.kind === kind) - (a.kind === kind) || a.number - b.number);
  return list.filter((sense, index) => index === 0 || (often(sense) && often(sense) * 5 >= often(list[0]))).slice(0, maxSenses).map(define);
}

const lines = new Map();
const inflected = new Map();
for (const [key, entry] of words) {
  const base = baseOf(key);
  if (base && !isOwnWord(key, base)) {
    inflected.set(key, base);
    continue;
  }
  // An abbreviation has only its capital letters, so "Alice" does not find "ALICE".
  if (!entry.known || !entry.lines.length || (/^[A-Z]{2,}$/.test(entry.word) && !senses.has(key) && !noEnglish.has(key))) continue;
  let chinese = entry.lines;
  let meanings = english(key, chinese);
  if (base) {
    const note = `${base} 的变化形式`;
    const own = chinese.filter((line) => !formNote.test(line)).slice(0, maxLines - 1);
    const [other] = english(base, words.get(base).lines, entry.ofVerb);
    const first = weight(base) > weight(key);
    chinese = first ? [note, ...own] : [...own, note];
    meanings = first ? [other, meanings[0]] : [meanings[0], other];
  }
  lines.set(key, `${chinese.join(" | ")}\t${[...new Set(meanings.filter(Boolean))].join(" | ")}`);
}
// A basic form without an entry is a mistake in the source, such as "ach" for "aches".
const entries = new Set(lines.keys());
for (const [key, base] of inflected) if (entries.has(base)) lines.set(key, `=${base}`);
for (const [key, { forms }] of words) {
  if (!entries.has(key)) continue;
  for (const form of forms) {
    const other = form.toLowerCase();
    if (/^[a-z'-]+$/.test(other) && !lines.has(other)) lines.set(other, `=${key}`);
  }
}

// All keys are ASCII, so the order of the characters is the order of the bytes.
const text = [...lines.keys()].sort().map((key) => `${key}\t${lines.get(key)}\n`).join("");
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target, text);
console.log(`${lines.size} words, ${Buffer.byteLength(text)} bytes`);
