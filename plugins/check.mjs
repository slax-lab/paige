#!/usr/bin/env node
// Checks plugin files with the rules of plugins/README.md. The app has the same rules in crates/core/src/plugins/manifest.rs.
// plugins/cases.json tests both.
// Usage: node plugins/check.mjs [file.json ...]
import fs from "node:fs";
import path from "node:path";

const FIELDS = ["paigePlugin", "id", "version", "name", "description", "author", "icon", "books", "show", "prompt"];
const ICONS = ["plugin", "people", "place", "idea", "time"];
const DISPLAYS = ["marks", "below", "list"];
const MAX_BYTES = 64 * 1024;

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value, limit) => typeof value === "string" && value.trim() !== "" && [...value].length <= limit;
const isLocal = (value, limit) =>
  isText(value, limit) ||
  (isObject(value) &&
    Object.keys(value).length > 0 &&
    Object.entries(value).every(([language, text]) => ["zh", "en"].includes(language) && isText(text, limit)));
const isList = (value, limit, test) =>
  Array.isArray(value) && value.length > 0 && value.length <= limit && new Set(value).size === value.length && value.every(test);

/** Returns the first field with a problem and its rule, or nothing. */
export function check(plugin, { official = false } = {}) {
  if (!isObject(plugin)) return ["json", "the file must contain one JSON object"];
  // The app reads `null` as a missing field.
  const all = Object.fromEntries(Object.entries(plugin).filter(([, value]) => value !== null));
  const optional = (field, test) => all[field] === undefined || test(all[field]);
  if (all.paigePlugin !== 1) return ["paigePlugin", "must be the number 1"];
  const extra = Object.keys(all).find((field) => !FIELDS.includes(field));
  if (extra) return ["unknown", `the field "${extra}" does not exist`];
  const idOk = typeof all.id === "string" && all.id.length <= 64 && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(all.id);
  if (!idOk) return ["id", 'must look like "your-name.words": small letters, digits, "-" and at least one dot, at most 64 characters'];
  if (all.id.startsWith("paige.") !== official) return ["id", 'only official plugins start with "paige."'];
  if (!Number.isInteger(all.version) || all.version < 1 || all.version > 1_000_000) return ["version", "must be a whole number from 1 on"];
  if (!isLocal(all.name, 30)) return ["name", 'must be a text, or { "zh": "…", "en": "…" }, with at most 30 characters'];
  if (!optional("description", (value) => isLocal(value, 200))) return ["description", "must be like the name, with at most 200 characters"];
  if (!optional("author", (value) => isText(value, 60))) return ["author", "must be a text with at most 60 characters"];
  if (!optional("icon", (value) => ICONS.includes(value))) return ["icon", `must be one of: ${ICONS.join(", ")}`];
  const languages = (value) =>
    isObject(value) && Object.keys(value).join() === "languages" && isList(value.languages, 20, (code) => typeof code === "string" && /^[a-z]{2,3}$/.test(code));
  if (!optional("books", languages)) return ["books", 'must be like { "languages": ["en"] }, with codes of 2 or 3 letters'];
  if (!isList(all.show, 3, (value) => DISPLAYS.includes(value))) return ["show", `must be a list of: ${DISPLAYS.join(", ")}`];
  if (!isText(all.prompt, 4000)) return ["prompt", "must be a text with at most 4000 characters"];
  return undefined;
}

export function checkFile(file, options) {
  const text = fs.readFileSync(file, "utf8");
  if (Buffer.byteLength(text) > MAX_BYTES) return ["json", "the file is larger than 64 KB"];
  let plugin;
  try {
    // Some editors on Windows write a mark at the start of the file.
    plugin = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    return ["json", error.message];
  }
  return check(plugin, options);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === import.meta.filename) {
  const root = import.meta.dirname;
  const own = () => [
    path.join(root, "people.json"),
    ...fs.readdirSync(path.join(root, "examples")).map((name) => path.join(root, "examples", name)),
  ];
  const files = process.argv.length > 2 ? process.argv.slice(2) : own();
  let failed = false;
  for (const file of files) {
    const problem = checkFile(file, { official: path.dirname(path.resolve(file)) === root });
    if (problem) failed = true;
    console.log(problem ? `${file}: ${problem[0]}: ${problem[1]}` : `${file}: OK`);
  }
  process.exit(failed ? 1 : 0);
}
