#!/usr/bin/env node
// Checks the official packs against their books: node packs/build/check.mjs [id...]
import fs from "node:fs";
import path from "node:path";
import { plainText, unzip } from "./lib.mjs";

const packs = path.join(import.meta.dirname, "..");
const ids = process.argv.length > 2 ? process.argv.slice(2) : ["nahan", "alice", "sunzi"];
const errors = [];
const seen = new Set();

function checkPack(id) {
  const fail = (where, message) => errors.push(`${id} ${where}: ${message}`);
  const pack = JSON.parse(fs.readFileSync(path.join(packs, id, "pack.json"), "utf8"));
  const book = unzip(fs.readFileSync(path.join(packs, id, "book.epub")));
  const text = (unit) => (book.has(`OEBPS/${unit}`) ? plainText(book.get(`OEBPS/${unit}`).toString("utf8")) : undefined);
  const filled = (where, value) => {
    if (typeof value !== "string" || value.trim() === "") fail(where, "text is missing");
    else if (value !== value.trim() || /[\n\t]| {2}/.test(value)) fail(where, "text has stray white space");
    else if (pack.language === "zh" && /[\u4e00-\u9fff][,;:?!"']|！/.test(value)) fail(where, `punctuation: ${value.slice(0, 30)}`);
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
  const choices = positions.reduce((sum, value) => sum + value, 0);
  if (positions.some((value) => value < choices * 0.15 || value > choices * 0.35)) fail("pack", `correct options are not spread: ${positions}`);
  // The length of an option must not give the answer away.
  if (longest > choices * 0.45 || shortest > choices * 0.45) fail("pack", `correct option is longest in ${longest} and shortest in ${shortest} of ${choices}`);
  console.log(`${id}: ${pack.chapters.length} chapters, ${ideas} ideas, ${count} exercises (${choices} choice), correct options ${positions.join("/")}, correct is longest in ${longest}, shortest in ${shortest}`);
}

for (const id of ids) checkPack(id);
if (errors.length > 0) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log("Check passed.");
