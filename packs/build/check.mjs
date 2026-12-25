#!/usr/bin/env node
// Checks the official packs against their books: node packs/build/check.mjs [id...]
import fs from "node:fs";
import path from "node:path";
import { plainText, unzip } from "./lib.mjs";

const packs = path.join(import.meta.dirname, "..");
const ids = process.argv.length > 2 ? process.argv.slice(2) : ["nahan", "alice", "sunzi"];
const errors = [];

// Quotation marks around words that are not in the book. Each entry needs a reason.
const permitted = [
  ["alice", 'ch03 idea "One word, two worlds"', "the two meanings of a word", ["not wet", "boring"]],
  ["alice", "alice-ch07-1", "example sentences that the reader must compare", [
    "No cat is a dog", "No dog is a cat", "You are younger than I", "I read what I buy", "I buy what I read", "Alice met the Hare", "The Hare was met by Alice",
  ]],
  ["alice", "alice-ch07-3", "possible meanings of a word", [
    "another cup", "a stronger drink", "a little later", "a longer time", "just the right amount", "some again", "a larger amount",
  ]],
  ["alice", "alice-ch11-4", "possible meanings of a word", ["unlucky", "without money", "not good", "without friends"]],
  ["sunzi", 'ch01 idea "“示”是做给人看的样子"', "a translation into modern Chinese", ["让他看见"]],
  ["sunzi", "sunzi-ch02-5", "the same words in the modern order", ["未有之也"]],
  ["sunzi", "sunzi-ch06-1", "the words of a wrong option", ["让敌人先到"]],
  ["sunzi", 'ch10 idea "不为名，也不怕罪"', "a translation into modern Chinese", ["只保护百姓"]],
];
const seen = new Set();

function checkPack(id) {
  const fail = (where, message) => errors.push(`${id} ${where}: ${message}`);
  const pack = JSON.parse(fs.readFileSync(path.join(packs, id, "pack.json"), "utf8"));
  const book = unzip(fs.readFileSync(path.join(packs, id, "book.epub")));
  const text = (unit) => (book.has(`OEBPS/${unit}`) ? plainText(book.get(`OEBPS/${unit}`).toString("utf8")) : undefined);
  const words = [...book.keys()].filter((name) => /\/ch\d+\.xhtml$/.test(name)).map((name) => plainText(book.get(name).toString("utf8"))).join("\n");
  // The first letter can change its case, because a phrase can start a sentence.
  const inBook = (phrase) => [phrase, phrase[0].toLowerCase() + phrase.slice(1), phrase[0].toUpperCase() + phrase.slice(1)].some((form) => words.includes(form));
  const exceptions = new Set(permitted.filter(([pack]) => pack === id).flatMap(([, where, , list]) => list.map((phrase) => `${where}: ${phrase}`)));
  const unused = new Set(exceptions);
  let phrases = 0;
  const quoted = (where, value) => {
    for (const [, inside] of value.matchAll(/“([^“”]*)”/g)) {
      for (const part of inside.split(/…+/)) {
        const phrase = part.replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, "");
        if ([...phrase].length < 4) continue;
        phrases += 1;
        if (inBook(phrase)) continue;
        if (!exceptions.has(`${where}: ${phrase}`)) fail(where, `quoted words are not in the book: ${phrase}`);
        unused.delete(`${where}: ${phrase}`);
      }
    }
  };
  const filled = (where, value) => {
    if (typeof value !== "string" || value.trim() === "") fail(where, "text is missing");
    else if (value !== value.trim() || /[\n\t]| {2}/.test(value)) fail(where, "text has stray white space");
    else if (pack.language === "zh" && /[\u4e00-\u9fff][,;:?!"']|！/.test(value)) fail(where, `punctuation: ${value.slice(0, 30)}`);
    if (typeof value === "string") quoted(where, value);
  };

  if (pack.id !== id) fail("pack", "id must be the folder name");
  for (const key of ["title", "author", "language", "source"]) if (!pack[key]) fail("pack", `${key} is missing`);
  if (!Number.isInteger(pack.version) || pack.version < 1) fail("pack", "version must be a positive integer");
  if (!pack.chapters.some((chapter) => chapter.id === pack.startChapter)) fail("pack", "startChapter does not exist");

  const spine = [...book.get("OEBPS/content.opf").toString("utf8").matchAll(/<itemref idref="(ch\d+)"/g)].map((match) => `text/${match[1]}.xhtml`);
  const units = pack.chapters.flatMap((chapter) => chapter.units);
  if (units.join() !== spine.join()) fail("pack", "units must be the chapters of the book, in order");

  const positions = [0, 0, 0, 0];
  let count = 0;
  let ideas = 0;
  let longest = 0;
  let shortest = 0;
  const chapterIds = new Set();
  for (const [index, chapter] of pack.chapters.entries()) {
    if (chapterIds.has(chapter.id)) fail(chapter.id, "chapter id is not unique");
    chapterIds.add(chapter.id);
    const pages = chapter.units.map(text);
    if (pages.includes(undefined)) {
      fail(chapter.id, "a unit is not in the book");
      continue;
    }
    if (!pages[0].trimStart().startsWith(chapter.title)) fail(chapter.id, "title differs from the title in the book");
    const quote = (where, value) => {
      if (typeof value !== "string" || value === "") fail(where, "quote is missing");
      else if (value.length > 1000) fail(where, "quote is longer than 1,000 characters");
      else if (!pages.some((page) => page.includes(value))) fail(where, `quote is not in the text: ${value}`);
      else if (pages.reduce((sum, page) => sum + page.split(value).length - 1, 0) > 1) fail(where, `quote is in the text more than once: ${value}`);
    };
    if (index === 0 ? chapter.recap !== "" : !chapter.recap) fail(chapter.id, index === 0 ? "first recap must be empty" : "recap is missing");
    if (chapter.recap) filled(`${chapter.id} recap`, chapter.recap);

    if (chapter.ideas.length < 2 || chapter.ideas.length > 4) fail(chapter.id, `${chapter.ideas.length} ideas`);
    for (const idea of chapter.ideas) {
      ideas += 1;
      const where = `${chapter.id} idea "${idea.title}"`;
      filled(where, idea.title);
      filled(where, idea.text);
      quote(where, idea.quote);
    }

    if (chapter.exercises.length < 3 || chapter.exercises.length > 5) fail(chapter.id, `${chapter.exercises.length} exercises`);
    for (const exercise of chapter.exercises) {
      count += 1;
      if (seen.has(exercise.id)) fail(exercise.id, "exercise id is not unique");
      seen.add(exercise.id);
      filled(exercise.id, exercise.question);
      filled(exercise.id, exercise.explanation);
      quote(exercise.id, exercise.quote);
      if (exercise.type === "open") filled(exercise.id, exercise.answer);
      else if (exercise.type === "choice") {
        if (exercise.options.length !== 4 || new Set(exercise.options).size !== 4) fail(exercise.id, "must have 4 different options");
        for (const option of exercise.options) filled(exercise.id, option);
        if (!Number.isInteger(exercise.answer) || exercise.answer < 0 || exercise.answer > 3) fail(exercise.id, "answer must be 0 to 3");
        else {
          positions[exercise.answer] += 1;
          const lengths = exercise.options.map((option) => option.length);
          if (lengths.every((length, option) => option === exercise.answer || length < lengths[exercise.answer])) longest += 1;
          if (lengths.every((length, option) => option === exercise.answer || length > lengths[exercise.answer])) shortest += 1;
        }
      } else fail(exercise.id, `unknown type ${exercise.type}`);
    }
  }
  for (const entry of unused) fail("exception", `is not necessary: ${entry}`);
  const choices = positions.reduce((sum, value) => sum + value, 0);
  if (positions.some((value) => value < choices * 0.15 || value > choices * 0.35)) fail("pack", `correct options are not spread: ${positions}`);
  // The length of an option must not give the answer away.
  if (longest > choices * 0.45 || shortest > choices * 0.45) fail("pack", `correct option is longest in ${longest} and shortest in ${shortest} of ${choices}`);
  console.log(`${id}: ${pack.chapters.length} chapters, ${ideas} ideas, ${count} exercises (${choices} choice), correct options ${positions.join("/")}, correct is longest in ${longest}, shortest in ${shortest}, ${phrases} quoted phrases (${exceptions.size} permitted exceptions)`);
}

for (const id of ids) checkPack(id);
if (errors.length > 0) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log("Check passed.");
