#!/usr/bin/env node
// Checks the guidance files offline: local links, skill entries and tracked secret files.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, ".."));
const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" })
  .split("\0")
  .filter((file) => file && fs.existsSync(path.join(root, file)));
const errors = [];

const read = (file) => fs.readFileSync(path.join(root, file), "utf8").replace(/\r\n/g, "\n");

// Returns the repository paths that a Markdown file links to. Ignores web links and anchors in the same file.
function links(file) {
  return [...read(file).matchAll(/\]\(([^)\s]+)\)/g)]
    .map((match) => match[1])
    .filter((target) => !/^(https?:|mailto:|#)/.test(target))
    .map((target) => path.posix.join(path.posix.dirname(file), decodeURI(target.split("#")[0])));
}

function requireLink(from, to) {
  if (!files.includes(from)) errors.push(`${from}: file is missing`);
  else if (!links(from).includes(to)) errors.push(`${from}: must link to ${to}`);
}

for (const file of files.filter((name) => name.endsWith(".md"))) {
  for (const target of links(file)) {
    if (target.startsWith("..") || !fs.existsSync(path.join(root, target))) errors.push(`${file}: broken link to ${target}`);
  }
}

requireLink("CLAUDE.md", "AGENTS.md");
requireLink(".github/copilot-instructions.md", "AGENTS.md");

const header = (file) => read(file).match(/^---\n([\s\S]*?)\n---\n/)?.[1];
const skillNames = new Set(files.map((file) => file.match(/^\.(?:agents|claude)\/skills\/([^/]+)\/SKILL\.md$/)?.[1]).filter(Boolean));
for (const name of skillNames) {
  const body = `.agents/skills/${name}/SKILL.md`;
  const entry = `.claude/skills/${name}/SKILL.md`;
  requireLink("AGENTS.md", body);
  requireLink(entry, body);
  if (!files.includes(body)) errors.push(`${body}: file is missing`);
  else {
    if (!new RegExp(`^name: ${name}\\ndescription: \\S`).test(header(body) ?? "")) errors.push(`${body}: name must be ${name}, and description must not be empty`);
    if (files.includes(entry) && header(entry) !== header(body)) errors.push(`${entry}: header must match ${body}`);
  }
}

for (const file of files) {
  if (/(^|\/)\.env($|\.(?!example$))|\.(pem|key|p12|pfx)$/.test(file)) errors.push(`${file}: secret files must not be in the repository`);
}

if (errors.length > 0) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log(`Check passed: ${files.length} files, ${skillNames.size} skills.`);
