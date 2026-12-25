import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

// Rust writes this file. See `the_text_of_awkward_chapters_is_known` in crates/core/src/book/tests.rs.
test("the browser reads the same plain text as Rust", async ({ page }) => {
  const cases: { source: string; html: string; text: string }[] = JSON.parse(await readFile("tests/fixtures/plain-text.json", "utf8"));
  expect(cases.length).toBeGreaterThan(40);
  await page.setContent("<!doctype html><body></body>");
  const texts = await page.evaluate(
    (list) =>
      list.map((html) => {
        const element = document.createElement("div");
        element.innerHTML = html;
        return element.textContent;
      }),
    cases.map(({ html }) => html),
  );
  for (const [index, item] of cases.entries()) expect(texts[index], item.source).toBe(item.text);
});
