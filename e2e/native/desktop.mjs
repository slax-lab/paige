// The checks of the Linux and the Windows app. Both use the release package.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { sleep } from "./app.mjs";
import { checkPlace, checkTables, closeBook, firstBook, read } from "./reading.mjs";
import { checkShell, KEEP_RUNNING } from "./shell.mjs";

/**
 * `start(environment, files)` starts the app with files as arguments and returns the functions of webdriver.mjs or cdp.mjs.
 * `books` are the paths from books.mjs, and `work` is an empty directory.
 */
export async function checkDesktop({ start, books, work, out }) {
  const early = path.join(work, "early 书.epub");
  fs.writeFileSync(early, "early");
  let app = await start({ PAIGE_DATA: path.join(work, "shell"), PAIGE_TEST_LIBRARY: "1" }, [early]);
  const snapshot = (name) => app.snapshot(path.join(out, name));
  try {
    await checkShell(app);
    // The import of this file fails, and the page shows its name.
    await app.wait(`document.body.textContent.includes("early 书.epub")`);
    console.log("ok a file that starts the app");
    await app.click("设置", "Settings");
    await app.click("后台运行", "In the background");
    await app.wait(`${KEEP_RUNNING}?.checked`);
    await app.evaluate(`(${KEEP_RUNNING}.scrollIntoView({ block: "center" }), 1)`);
    await sleep(300);
    await snapshot("settings.png");
    console.log("ok a button works, and the app can stay in the tray");
    const atLogin = (name, args) =>
      app.run(`return (await window.__TAURI_INTERNALS__.invoke("call", ${JSON.stringify({ name, args })})).startAtLogin`);
    assert.equal(await atLogin("shell.setStartAtLogin", { on: true }), true);
    assert.equal(await atLogin("shell.state", {}), true);
    assert.equal(await atLogin("shell.setStartAtLogin", { on: false }), false);
    console.log("ok the setting to start at login");
    await app.quit();

    const data = { PAIGE_DATA: path.join(work, "data") };
    app = await start(data, []);
    await firstBook(app);
    await snapshot("first-book.png");
    await closeBook(app);
    await app.quit();

    // Several files open no book.
    app = await start(data, [books.sample, books.tables]);
    await app.wait(`[...document.querySelectorAll(".library-book-open")].some((item) => item.textContent.includes("长表格"))`);
    const place = await read(app);
    await snapshot("reading.png");
    await app.quit();

    app = await start(data, []);
    await checkPlace(app, place);
    await closeBook(app);
    await snapshot("shelf.png");
    await checkTables(app);
    await snapshot("table.png");
  } finally {
    await app.quit();
  }
}
