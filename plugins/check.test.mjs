import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { check } from "./check.mjs";

const base = { paigePlugin: 1, id: "me.words", version: 1, name: "Words", show: ["marks"], prompt: "Find hard words." };
const cases = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "cases.json"), "utf8"));

for (const { about, change, field } of cases) {
  test(about, () => assert.equal(check({ ...base, ...change })?.[0], field));
}
