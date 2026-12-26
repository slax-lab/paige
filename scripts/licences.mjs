#!/usr/bin/env node
// Collects the licences of all Rust, npm, Java and Kotlin parts in the app. The interface shows them on the about page.
// vite.config.ts runs this for each build, so a part with a licence that is not on the list stops the build.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(import.meta.dirname, "..");

export const allowed = [
  "0BSD",
  "Apache-2.0",
  "BSD-3-Clause",
  // CDLA-Permissive-2.0 covers the list of root certificates. It only asks for its text, which the about page shows.
  "CDLA-Permissive-2.0",
  "ISC",
  "MIT",
  // MPL-2.0 covers only its own files: we use them without changes, and the about page links to their source.
  "MPL-2.0",
  // OFL-1.1 and UFL-1.0 cover the fonts in the app: we use them without changes, and the about page shows their text.
  "OFL-1.1",
  "UFL-1.0",
  "Unicode-3.0",
  "Zlib",
];

/** The platforms of the app. The list is the same in all packages. */
const targets = [
  "aarch64-apple-darwin",
  "x86_64-apple-darwin",
  "x86_64-pc-windows-msvc",
  "aarch64-pc-windows-msvc",
  "x86_64-unknown-linux-gnu",
  "aarch64-unknown-linux-gnu",
  "aarch64-apple-ios",
  "aarch64-linux-android",
  "armv7-linux-androideabi",
  "i686-linux-android",
  "x86_64-linux-android",
];

/**
 * Reads an SPDX expression and returns the licences that we use, or nothing if the expression does not permit it.
 * Old crates write "MIT/Apache-2.0" for a choice.
 */
export function choose(expression, list = allowed) {
  const tokens = expression.replaceAll("/", " OR ").match(/[()]|[^\s()]+/g) ?? [];
  const next = (word) => tokens[0] === word && tokens.shift();
  const any = () => {
    let found = all();
    while (next("OR")) {
      const other = all();
      found ??= other;
    }
    return found;
  };
  const all = () => {
    let found = one();
    while (next("AND")) {
      const other = one();
      found = found && other && [...found, ...other];
    }
    return found;
  };
  const one = () => {
    if (next("(")) {
      const found = any();
      return next(")") ? found : undefined;
    }
    let id = tokens.shift() ?? "";
    // An exception only adds permissions.
    if (next("WITH")) id += ` WITH ${tokens.shift()}`;
    return list.includes(id.split(" WITH ")[0]) ? [id] : undefined;
  };
  const found = any();
  return tokens.length === 0 ? found : undefined;
}

function cargo(...args) {
  return execFileSync("cargo", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] });
}

/** Only the parts in the app: no build tools, no macros and no test crates. */
function rustParts() {
  const tree = cargo(
    ...["tree", "--locked", "-p", "paige-app", "--edges", "normal,no-proc-macro", "--prefix", "none", "--format", "{p}"],
    ...targets.flatMap((target) => ["--target", target]),
  );
  const used = new Set(tree.split("\n").map((line) => line.split(" ", 2).join(" ")));
  const { packages } = JSON.parse(cargo("metadata", "--locked", "--format-version", "1"));
  return packages
    .filter(({ name, version, source }) => source && used.has(`${name} v${version}`))
    .map((part) => ({
      name: part.name,
      version: part.version,
      licence: part.license,
      source: part.repository ?? `https://crates.io/crates/${part.name}`,
      authors: part.authors.map((author) => author.replace(/\s*<.*>/, "")),
      directory: path.dirname(part.manifest_path),
    }));
}

function npmParts() {
  const { packages } = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
  return Object.entries(packages)
    .filter(([directory, part]) => directory && !part.dev)
    .map(([directory, part]) => {
      const name = directory.split("node_modules/").at(-1);
      const source = `https://www.npmjs.com/package/${name}`;
      return { name, version: part.version, licence: part.license, source, authors: [], directory: path.join(root, directory) };
    });
}

/** The Java and Kotlin parts of the Android app. scripts/licences-android.mjs writes the list. */
function androidParts() {
  return JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "licences/android.json"), "utf8"));
}

/** Parts that no list of packages has: they come with the compiler, inside of libsqlite3-sys and in the dictionary. */
function otherParts() {
  const rust = { name: "Rust standard library", licence: "MIT OR Apache-2.0", source: "https://github.com/rust-lang/rust" };
  const version = execFileSync("rustc", ["--version"], { cwd: root, encoding: "utf8" }).split(" ")[1];
  return [
    { ...rust, version, texts: [fs.readFileSync(standard("Apache-2.0"), "utf8")] },
    { name: "SQLite", version: "", licence: "Public domain", source: "https://sqlite.org/copyright.html", texts: [] },
    { name: "ECDICT", version: "", licence: "MIT", source: "https://github.com/skywind3000/ECDICT", texts: [fs.readFileSync(standard("ECDICT"), "utf8")] },
    { name: "WordNet", version: "3.0", licence: "WordNet License", source: "https://wordnet.princeton.edu", texts: [fs.readFileSync(standard("WordNet"), "utf8")] },
  ];
}

const standard = (id) => path.join(import.meta.dirname, "licences", `${id}.txt`);

const isLicence = (name) => /^(un)?licen[cs]e|^copying|^notice|^copyright/i.test(name) && !name.endsWith(".spdx");

/** The licence files of the part. A part without a file gets the standard text of its licence. */
function readTexts({ name, licence, authors, directory, notices }) {
  if (notices) return [fs.readFileSync(standard("Apache-2.0"), "utf8"), ...notices];
  const files = fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && isLicence(entry.name))
    .map((entry) => fs.readFileSync(path.join(directory, entry.name), "utf8"));
  if (files.length > 0) return files;

  // The text of Apache-2.0 needs no name of an owner, so it is the best choice if the part offers it.
  const ids = choose(licence, ["Apache-2.0"]) ?? choose(licence);
  return ids.map((id) => {
    if (!fs.existsSync(standard(id))) throw new Error(`${name}: no licence file, and scripts/licences has no text for ${id}`);
    const owner = authors.join(", ") || `the ${name} authors`;
    const text = fs.readFileSync(standard(id), "utf8");
    return id === "Apache-2.0" ? text : text.replace(/^Copyright \(c\) .*$/m, `Copyright (c) ${owner}`);
  });
}

/** Returns the parts, and each different text once. */
export function collect() {
  const parts = [...rustParts(), ...npmParts(), ...androidParts()];
  const refused = parts.filter(({ licence }) => !choose(licence ?? ""));
  if (refused.length > 0) {
    const lines = refused.map(({ name, version, licence }) => `  ${name} ${version}: ${licence ?? "no licence"}`);
    throw new Error(`These parts have a licence that is not on the list in scripts/licences.mjs:\n${lines.join("\n")}`);
  }
  const texts = [];
  const known = new Map();
  const add = (text) => {
    const key = text.replace(/\s+/g, " ").trim();
    if (!known.has(key)) known.set(key, texts.push(text.replaceAll("\r\n", "\n").trim()) - 1);
    return known.get(key);
  };
  const all = [...parts.map((part) => ({ ...part, texts: readTexts(part) })), ...otherParts()];
  return {
    parts: all
      .sort((a, b) => a.name.localeCompare(b.name, "en"))
      .map(({ name, version, licence, source, texts }) => {
        return { name, version, licence, source, texts: [...new Set(texts.map(add))] };
      }),
    texts,
  };
}

/** A Vite plugin: `import("virtual:licences")` gives the result of `collect`. */
export function licences() {
  const id = "virtual:licences";
  return {
    name: "licences",
    resolveId: (source) => (source === id ? `\0${id}` : undefined),
    load: (source) => (source === `\0${id}` ? `export default ${JSON.stringify(collect())}` : undefined),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { parts, texts } = collect();
  console.log(`${parts.length} parts, ${texts.length} different texts. All licences are on the list.`);
}
