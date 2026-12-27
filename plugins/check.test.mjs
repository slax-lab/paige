import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { check, checkFile } from "./check.mjs";

const base = { paigePlugin: 1, id: "me.words", version: 1, name: "Words", show: ["marks"], prompt: "Find hard words." };
const cases = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "cases.json"), "utf8"));

for (const { about, change, field } of cases) {
  test(about, () => assert.equal(check({ ...base, ...change })?.[0], field));
}

test("a file with a mark of Windows at the start", (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "paige-plugin-"));
  context.after(() => fs.rmSync(directory, { recursive: true }));
  const file = path.join(directory, "words.json");
  fs.writeFileSync(file, `\uFEFF${JSON.stringify(base)}`);
  assert.equal(checkFile(file), undefined);
});
