import { readFile } from "node:fs/promises";
import { expect, test } from "./device";
import { importBook } from "./epub";

// The targets of docs/spec.md section 10, in a browser with a release build of the core:
//   PAIGE_BOOK=/tmp/large.epub cargo test --release -p paige-core --test performance -- --ignored
//   cargo build --release -p paige-dev
//   PAIGE_BOOK=/tmp/large.epub PAIGE_DEV=target/release/paige-dev npx playwright test reader-speed --workers 1
const path = process.env.PAIGE_BOOK ?? "";
test.skip(!path, "only for measurements");

test("a large book opens and turns quickly", async ({ page, device }, info) => {
  const one = await device({ signedIn: true });
  const started = performance.now();
  await importBook(one, await readFile(path));
  const imported = performance.now() - started;
  await page.goto(one.url);
  const title = page.getByRole("button", { name: "T", exact: true });
  await title.waitFor();

  /** The time from an input until the browser has drawn the frame with the result. */
  const drawn = `(start, done) => new Promise((resolve) => {
    const look = () => done() ? requestAnimationFrame(() => setTimeout(() => resolve(performance.now() - start))) : requestAnimationFrame(look);
    look();
  })`;
  const open = () => page.evaluate(`(async () => {
    const button = [...document.querySelectorAll("button")].find((item) => item.getAttribute("aria-label") === "T" || item.textContent.startsWith("T"));
    const start = performance.now();
    button.click();
    return (${drawn})(start, () => document.querySelector(".reader-foot")?.textContent.includes("/"));
  })()`);
  // The first text of a new browser process costs extra time that has nothing to do with the book.
  const opened = await open();
  await page.goto(one.url);
  await title.waitFor();
  const again = await open();
  const turns = (await page.evaluate(`(async () => {
    const times = [];
    const unit = () => [...document.querySelectorAll(".reader-unit")].filter((item) => item.style.visibility !== "hidden").map((item) => item.style.transform).join();
    for (let count = 0; count < 60; count++) {
      const before = unit();
      const start = performance.now();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
      times.push(await (${drawn})(start, () => unit() !== before));
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    return times.sort((a, b) => a - b);
  })()`)) as number[];
  const searched = await page.evaluate(`(async () => {
    const start = performance.now();
    const id = (await (await fetch("/core/call/library.list", { method: "POST", body: "{}", headers: { "content-type": "application/json" } })).json())[0].id;
    await (await fetch("/core/call/book.search", { method: "POST", body: JSON.stringify({ id, query: "古久先生" }), headers: { "content-type": "application/json" } })).json();
    return performance.now() - start;
  })()`);
  const round = (value: unknown) => `${Number(value).toFixed(0)} ms`;
  console.log(
    `${info.project.name}: import ${round(imported)}, open ${round(opened)}, open again ${round(again)}, search ${round(searched)}, ` +
      `turn median ${round(turns[30])}, 95% ${round(turns[57])}, slowest ${round(turns[59])}`,
  );
  expect(Number(opened)).toBeLessThan(300);
  expect(turns[57]).toBeLessThan(50);
  expect(imported).toBeLessThan(1000);
  expect(Number(searched)).toBeLessThan(1000);
});
