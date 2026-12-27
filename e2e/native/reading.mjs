// The use of the real interface, the same on every platform. `app` comes from app.mjs or webdriver.mjs.
import assert from "node:assert/strict";
import { sleep } from "./app.mjs";

const EMAIL = "reader@example.com";
const text = (selector) => `document.querySelector(${JSON.stringify(selector)})?.textContent`;
const foot = text(".reader-foot");
const head = text(".reader-head");

const click = async (app, selector) => {
  await app.wait(`!!document.querySelector(${JSON.stringify(selector)})`);
  await app.evaluate(`(document.querySelector(${JSON.stringify(selector)}).click(), 1)`);
};
/** Types a text into a field of React. */
const fill = (app, selector, value) =>
  app.evaluate(`(() => { const field = document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event("input", { bubbles: true })); return 1 })()`);
export const press = (app, key) =>
  app.evaluate(`(window.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true })), 1)`);

/** Signs in on the real page. A new user starts in the middle of a book. */
export async function signIn(app, server, email = EMAIL) {
  await app.wait(`!!document.querySelector(".account-server")`);
  await app.evaluate(`(document.querySelector(".account-server").open = true, 1)`);
  await app.wait(`!!document.querySelector(".account-server input").value`);
  await fill(app, ".account-server input", server.url);
  await click(app, ".account-server button[type=submit]");
  await app.wait(`!!document.querySelector(".account-server [role=status]")`);
  await fill(app, "input[type=email]", email);
  await click(app, ".account-card form button[type=submit]");
  await app.wait(`!document.querySelector("input[type=email]") && !!document.querySelector(".account-card form input")`);
  await fill(app, ".account-card form input", await server.code(email));
  await app.wait(`${foot}?.includes("%")`);
  console.log("ok sign-in, and the first book opens in the middle");
}

/** Goes back to the shelf. `back` is one press of the back button. */
export async function closeBook(app, back = () => app.evaluate(`(window.dispatchEvent(new Event("paige:back", { cancelable: true })), 1)`)) {
  for (let i = 0; i < 4 && (await app.evaluate(`!!document.querySelector(".reader-foot")`)); i++) {
    await back();
    await sleep(700);
  }
  assert.ok(await app.evaluate(`!!document.querySelector("nav")`));
}

const row = (title) => `[...document.querySelectorAll(".library-book-open")].find((item) => item.textContent.includes(${JSON.stringify(title)}))`;

export async function openBook(app, title) {
  await app.wait(`!!${row(title)}`, 60);
  await app.evaluate(`(${row(title)}.click(), 1)`);
  await app.wait(`${foot}?.includes("%")`);
}

/** On a phone, a book from another app opens by itself. The shelf must be in front before the share. */
export async function waitForShared(app) {
  await app.wait(`${foot}?.includes("%")`, 60);
  console.log("ok a shared book opens");
}

/** Turns one page with `turn` and waits for the next page. */
export async function turnPage(app, turn = () => press(app, "ArrowRight")) {
  const before = await app.evaluate(foot);
  await turn();
  return app.wait(`${foot} !== ${JSON.stringify(before)} && ${foot}`);
}

/** Opens the sample book, turns pages and makes a highlight. Returns the place for `checkPlace`. */
export async function read(app, turn) {
  // The cover comes from the scheme `paige`.
  await app.wait(`(() => { const image = ${row("呐喊（测试）")}?.closest("li, article, div")?.querySelector("img.library-cover"); return image?.complete && image.naturalWidth > 0 })()`, 60);
  console.log("ok the shelf shows the book and its cover");
  await openBook(app, "呐喊（测试）");
  while ((await app.evaluate(head)) !== "狂人日记") await turnPage(app);
  await turnPage(app, turn);
  await turnPage(app, turn);
  await app.evaluate(`(() => {
    const walker = document.createTreeWalker(document.querySelector(".reader-host"), NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const range = document.createRange();
      range.setStart(node, 0);
      range.setEnd(node, Math.min(4, node.length));
      const box = range.getBoundingClientRect();
      if (node.data.trim().length < 5 || node.parentElement.closest("[style*=hidden]") || !box.width || box.left < 0 || box.left > innerWidth || box.top < 60) continue;
      document.getSelection().setBaseAndExtent(node, 0, node, 4);
      return 1;
    }
    return 0 })()`);
  await click(app, ".reader-colors button");
  await app.wait(`!!document.querySelector(".reader-mark")`);
  const place = await app.evaluate(foot);
  console.log(`ok pages turn and a highlight stays (${place})`);
  // The reader saves the place a moment after the last page.
  await sleep(1500);
  return place;
}

/** After a restart: the book opens at the same place and has its highlight. */
export async function checkPlace(app, place) {
  await openBook(app, "呐喊（测试）");
  await app.wait(`${foot} === ${JSON.stringify(place)}`, 10).catch(async () => assert.equal(await app.evaluate(foot), place));
  await app.wait(`!!document.querySelector(".reader-mark")`);
  console.log("ok a restart keeps the place and the highlight");
}

/** Opens a footnote next to a long table and reads through the table. This once stopped the page in Chromium. */
export async function checkTables(app) {
  await openBook(app, "长表格");
  // The book opens at the last place.
  while ((await app.evaluate(head)) !== "第一章") await turnPage(app, () => press(app, "ArrowLeft"));
  while ((await app.evaluate(head)) !== "第二章") await turnPage(app);
  await app.evaluate(`([...document.querySelectorAll("a[data-note]")].find((link) => link.closest(".reader-unit").style.visibility !== "hidden" && link.closest(".reader-unit").querySelector("table")).click(), 1)`);
  await app.wait(`!!${text(".reader-popover")}?.includes("表格的脚注。")`);
  await press(app, "Escape");
  await app.wait(`!document.querySelector(".reader-popover")`);
  let pages = 0;
  while ((await app.evaluate(head)) === "第二章") {
    await turnPage(app);
    pages++;
  }
  assert.ok(pages > 1, `the chapter has ${pages} pages`);
  const size = await app.evaluate("innerWidth + ' × ' + innerHeight");
  console.log(`ok a long table on ${pages} pages, window ${size}`);
}
