import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { choose } from "./licences.mjs";

const list = ["MIT", "Apache-2.0", "ISC"];

test("one permitted licence of a choice is enough", () => {
  assert.deepEqual(choose("GPL-3.0-only OR MIT", list), ["MIT"]);
  assert.deepEqual(choose("LGPL-2.1/MIT", list), ["MIT"]);
});

test("all licences of a combination must be permitted", () => {
  assert.deepEqual(choose("ISC AND (GPL-2.0 OR MIT)", list), ["ISC", "MIT"]);
  assert.equal(choose("MIT AND GPL-3.0-only", list), undefined);
  assert.equal(choose("GPL-3.0-only AND MIT", list), undefined);
  // AND binds stronger than OR.
  assert.deepEqual(choose("MIT OR ISC AND GPL-3.0-only", list), ["MIT"]);
});

test("an exception keeps its name", () => {
  assert.deepEqual(choose("Apache-2.0 WITH LLVM-exception", list), ["Apache-2.0 WITH LLVM-exception"]);
});

test("refuses missing, unknown and damaged expressions", () => {
  for (const text of ["", "AGPL-3.0-only", "(MIT", "MIT)", "MIT ISC", "SEE LICENSE IN file"]) {
    assert.equal(choose(text, list), undefined, text);
  }
});

test("the list of the Android parts is up to date", () => {
  const read = (file) => fs.readFileSync(path.join(import.meta.dirname, file), "utf8");
  const parts = new Map(JSON.parse(read("licences/android.json")).map(({ name, version }) => [name, version]));
  const used = [...read("../src-tauri/gen/android/app/build.gradle.kts").matchAll(/^ {4}implementation\("([^"]+):([^":]+)"\)/gm)];
  assert.ok(used.length > 3);
  // After a change, run scripts/licences-android.mjs.
  for (const [, name, version] of used) assert.equal(parts.get(name), version, name);
  for (const licence of new Set(JSON.parse(read("licences/android.json")).map(({ licence }) => licence))) assert.ok(choose(licence), licence);
});
