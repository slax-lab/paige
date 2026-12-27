import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { expect, test } from "./device";
import { epub, importBook } from "./epub";

// The targets of docs/spec.md section 10, in a browser with a release build of the core:
//   PAIGE_BOOK=/tmp/large.epub cargo test --release -p paige-core --test performance -- --ignored
//   cargo build --release -p paige-dev
//   PAIGE_BOOK=/tmp/large.epub PAIGE_DEV=target/release/paige-dev npx playwright test reader-speed --workers 1
const path = process.env.PAIGE_BOOK ?? "";
test.skip(!path, "only for measurements");

/** The time from an input until the browser has drawn the frame with the result. */
const drawn = `(start, done) => new Promise((resolve) => {
  const look = () => done() ? requestAnimationFrame(() => setTimeout(() => resolve(performance.now() - start))) : requestAnimationFrame(look);
  look();
})`;

const round = (value: unknown) => `${Number(value).toFixed(0)} ms`;

/** Turns 200 pages. At the end of the book it turns back. */
async function turnPages(page: Page) {
  const turns = (await page.evaluate(`(async () => {
    const turns = [];
    const unit = () => [...document.querySelectorAll(".reader-unit")].filter((item) => item.style.visibility !== "hidden").map((item) => item.style.transform).join();
    const foot = () => document.querySelector(".reader-foot").textContent;
    let key = "ArrowRight";
    for (let count = 0; count < 200; count++) {
      const before = unit();
      const from = foot();
      const start = performance.now();
      window.dispatchEvent(new KeyboardEvent("keydown", { key }));
      const time = await (${drawn})(start, () => unit() !== before);
      await new Promise((resolve) => setTimeout(resolve, 60));
      turns.push({ time, from, to: foot() });
      const [, now, all] = foot().match(/(\\d+) \\/ (\\d+)/) ?? [];
      if (foot().includes("100%")) key = "ArrowLeft";
      else if (now === "1" && key === "ArrowLeft") key = "ArrowRight";
    }
    return turns;
  })()`)) as { time: number; from: string; to: string }[];
  const times = turns.map(({ time }) => time).sort((a, b) => a - b);
  const slow = turns.filter(({ time }) => time > 50);
  const at = (share: number) => times[Math.floor((times.length - 1) * share)] ?? Number.NaN;
  const text = `${times.length} turns, median ${round(at(0.5))}, 95% ${round(at(0.95))}, slowest ${round(at(1))}, above 50 ms: ${slow.length}`;
  const where = slow.map(({ time, from, to }) => `\n    ${round(time)}: ${from} -> ${to}`).join("");
  return { p95: at(0.95), report: text + where };
}

test("a large book opens and turns quickly", async ({ page, device }, info) => {
  const one = await device({ testLibrary: true });
  const started = performance.now();
  await importBook(one, await readFile(path));
  const imported = performance.now() - started;
  await page.goto(one.url);
  const title = page.getByRole("button", { name: "T", exact: true });
  await title.waitFor();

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
  const turns = await turnPages(page);
  const searched = await page.evaluate(`(async () => {
    const start = performance.now();
    const id = (await (await fetch("/core/call/library.list", { method: "POST", body: "{}", headers: { "content-type": "application/json" } })).json())[0].id;
    await (await fetch("/core/call/book.search", { method: "POST", body: JSON.stringify({ id, query: "古久先生" }), headers: { "content-type": "application/json" } })).json();
    return performance.now() - start;
  })()`);
  console.log(
    `${info.project.name}: import ${round(imported)}, open ${round(opened)}, open again ${round(again)}, search ${round(searched)}\n  ${turns.report}`,
  );
  expect(Number(opened)).toBeLessThan(300);
  expect(turns.p95).toBeLessThan(50);
  expect(imported).toBeLessThan(1000);
  expect(Number(searched)).toBeLessThan(1000);
});

test("a chapter with a long table turns quickly", async ({ page, device }, info) => {
  const one = await device({ testLibrary: true });
  const rows = Array.from({ length: 600 }, (_, index) => `<tr><td>${index}</td><td>今天晚上，很好的月光。</td><td>赵家的狗</td></tr>`);
  const body = `<p>开头。</p><table border="1">${rows.join("")}</table><p>结尾。</p>`;
  await importBook(one, epub({ title: "长表格", chapters: { "a.xhtml": { title: "一", body } } }));
  await page.goto(one.url);
  await page.getByText("长表格").first().click();
  await expect(page.locator(".reader-foot")).toContainText("%");
  const { p95, report } = await turnPages(page);
  console.log(`${info.project.name}, long table: ${await page.locator(".reader-foot").textContent()}\n  ${report}`);
  expect(p95).toBeLessThan(50);
});
