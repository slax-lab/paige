#!/usr/bin/env node
// Collects the licences of the Java and Kotlin parts of the Android app into scripts/licences/android.json.
// scripts/licences.mjs reads this file, because a build for another platform has no Gradle.
// Run it after a change of the dependencies in src-tauri/gen/android. The Android app must have a build before:
// packaging/android.sh loads the parts and makes the projects of the Tauri plugins.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.join(import.meta.dirname, "..");
const cache = path.join(process.env.GRADLE_USER_HOME ?? path.join(os.homedir(), ".gradle"), "caches/modules-2/files-2.1");
const names = [
  [/apache/i, "Apache-2.0"],
  [/^(the )?mit( license)?$/i, "MIT"],
];

/** Returns the first file of a part that passes the test. Gradle puts each file into a directory with its SHA-1. */
function find([group, artifact, version], test) {
  const directory = path.join(cache, group, artifact, version);
  const files = fs.existsSync(directory) ? fs.readdirSync(directory, { recursive: true }) : [];
  const file = files.find((name) => test.test(name));
  return file && path.join(directory, file);
}

const archive = (part) => find(part, /(?<!-sources|-javadoc)\.(jar|aar)$/);

const tag = (xml, name) => xml?.match(new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`))?.[1];

/** The licence can be in the parent of a part. */
function readPom(part) {
  const file = find(part, /\.pom$/);
  if (!file) return {};
  const xml = fs.readFileSync(file, "utf8").replace(/<!--[\s\S]*?-->/g, "");
  const parent = xml.match(/<parent>[\s\S]*?<\/parent>/)?.[0];
  const own = xml.replace(parent ?? "", "").replace(/<(dependencies|dependencyManagement|build)>[\s\S]*?<\/\1>/g, "");
  const licences = [...(own.match(/<licenses>[\s\S]*?<\/licenses>/)?.[0] ?? "").matchAll(/<name>\s*([^<]*?)\s*<\/name>/g)].map(([, name]) => name);
  const rest = parent && (licences.length === 0 || !tag(own, "url")) ? readPom(["groupId", "artifactId", "version"].map((name) => tag(parent, name))) : {};
  return { licences: licences.length > 0 ? licences : rest.licences, url: tag(own.replace(/<licenses>[\s\S]*?<\/licenses>|<scm>[\s\S]*?<\/scm>|<developers>[\s\S]*?<\/developers>|<organization>[\s\S]*?<\/organization>/g, ""), "url") ?? rest.url };
}

/** The Apache licence asks for the text of a NOTICE file. */
function readNotices(part) {
  const file = archive(part);
  if (!file) return [];
  const list = execFileSync("unzip", ["-Z1", file], { encoding: "utf8" }).split("\n");
  return list.filter((name) => /(^|\/)notice(\.txt|\.md)?$/i.test(name)).map((name) => execFileSync("unzip", ["-p", file, name], { encoding: "utf8" }).trim());
}

const tree = execFileSync(
  path.join(root, "src-tauri/gen/android/gradlew"),
  ["-q", ":app:dependencies", "--configuration", "universalReleaseRuntimeClasspath"],
  { cwd: path.join(root, "src-tauri/gen/android"), encoding: "utf8", maxBuffer: 1 << 26, stdio: ["ignore", "pipe", "inherit"] },
);
const parts = new Map();
for (const line of tree.split("\n")) {
  // "(c)" is only a limit for the version of another part.
  const match = line.match(/--- ([\w.-]+):([\w.-]+)(?::(\S+))?(?: -> (\S+))?/);
  if (!match || line.endsWith("(c)")) continue;
  const [, group, artifact, asked, used] = match;
  const version = used ?? asked;
  parts.set(`${group}:${artifact}`, [group, artifact, version]);
}

const result = [];
for (const [name, part] of [...parts].sort(([a], [b]) => a.localeCompare(b, "en"))) {
  if (!archive(part)) {
    // Such a part only names the archive for this platform or the versions of other parts.
    console.log(`no archive: ${part.join(":")}`);
    continue;
  }
  const { licences, url } = readPom(part);
  const known = (licences ?? []).map((licence) => names.find(([pattern]) => pattern.test(licence))?.[1]);
  // The files of this part have no licence. It belongs to the Rust crate of the same name.
  const licence = part[0] === "org.rustls" ? "MIT OR Apache-2.0" : known.join(" OR ");
  if (!licence || known.includes(undefined)) throw new Error(`${name}: unknown licence ${licences}`);
  const source = part[0] === "org.rustls" ? "https://github.com/rustls/rustls-platform-verifier" : (url ?? `https://mvnrepository.com/artifact/${part[0]}/${part[1]}`);
  result.push({ name, version: part[2], licence, source, notices: readNotices(part) });
}
const file = path.join(root, "scripts/licences/android.json");
fs.writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
console.log(`${result.length} parts in ${path.relative(root, file)}`);
