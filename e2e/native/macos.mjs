// Checks the macOS app. Usage: node e2e/native/macos.mjs [app], default is the test build of
// `npx tauri build --debug --features e2e --bundles app`.
// The screen can be locked.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { connect, freePort, sleep } from "./app.mjs";
import { writeBooks } from "./books.mjs";
import { checkPlace, checkTables, closeBook, firstBook, read } from "./reading.mjs";
import { checkSecrets, saveSecrets } from "./secrets.mjs";
import { checkShell, receiveFiles, shareLog } from "./shell.mjs";

const bundle = path.resolve(process.argv[2] ?? "target/debug/bundle/macos/Paige.app");
const out = path.resolve("test-results/native/macos");
fs.mkdirSync(out, { recursive: true });
const work = fs.mkdtempSync(path.join(os.tmpdir(), "paige-macos-"));
const port = await freePort();
const app = connect(port);
const snapshot = (name) => app.snapshot(path.join(out, name));
let running;
process.on("exit", () => running?.kill());

function start(data, environment, ...files) {
  running = spawn(path.join(bundle, "Contents/MacOS/paige"), files, {
    env: { ...process.env, PAIGE_DATA: path.join(work, data), PAIGE_E2E_PORT: String(port), ...environment },
    stdio: "inherit",
  });
}

/** While the screen is locked, the page is hidden and the system draws no frames, but the reader waits for one. */
const drawFrames = async () => {
  await app.wait(`!!document.querySelector("#root > *")`);
  await app.evaluate(`(document.hidden && (window.requestAnimationFrame = (draw) => setTimeout(() => draw(performance.now()), 16)), 1)`);
};

const shell = (name, args = {}) => app.run(`return window.__TAURI_INTERNALS__.invoke("call", ${JSON.stringify({ name, args })})`);

async function quit() {
  const { pid } = running;
  const ended = new Promise((resolve, reject) => {
    running.once("exit", resolve);
    setTimeout(() => reject(new Error(`the app ${pid} does not quit`)), 8000).unref();
  });
  await app.evaluate(`(window.__TAURI_INTERNALS__.invoke("call", { name: "shell.quit", args: {} }), 1)`);
  await ended;
  assert.equal(running.exitCode, 0);
}

/** The system sends this Apple event to a running app when the user opens a file. */
function openFile(file) {
  execFileSync("osascript", ["-l", "JavaScript", "-e", `ObjC.import("AppKit");
    const target = $.NSAppleEventDescriptor.descriptorWithProcessIdentifier(${running.pid});
    const event = $.NSAppleEventDescriptor.appleEventWithEventClassEventIDTargetDescriptorReturnIDTransactionID(0x61657674, 0x6f646f63, target, -1, 0);
    const files = $.NSAppleEventDescriptor.listDescriptor;
    files.insertDescriptorAtIndex($.NSAppleEventDescriptor.descriptorWithFileURL($.NSURL.fileURLWithPath(${JSON.stringify(file)})), 0);
    event.setParamDescriptorForKeyword(files, 0x2d2d2d2d);
    event.sendEventWithOptionsTimeoutError(1, 5, null); 1`]);
}

/** The windows of the app that the user can see. */
const windows = () => JSON.parse(execFileSync("osascript", ["-l", "JavaScript", "-e", `ObjC.import("CoreGraphics");
  const all = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(0, 0)));
  JSON.stringify(all.filter((item) => item.kCGWindowOwnerPID === ${running.pid} && item.kCGWindowIsOnscreen).map((item) => item.kCGWindowBounds))`]));

fs.writeFileSync(path.join(work, "early 书.epub"), "early");
fs.writeFileSync(path.join(work, "late.epub"), "late");
try {
  // The start at login writes into the home directory, so this app gets its own.
  const agent = path.join(work, "home/Library/LaunchAgents/Paige.plist");
  fs.mkdirSync(path.join(work, "home/Library"), { recursive: true });
  start("shell", { PAIGE_TEST_LIBRARY: "1", HOME: path.join(work, "home") }, path.join(work, "early 书.epub"));
  await checkShell(app);
  await sleep(500);
  await receiveFiles(app);
  // The interface took the early file before this listener. Its name is in the list of failed imports.
  await app.wait(`document.body.textContent.includes("early 书.epub")`);
  console.log("ok a file that arrives before the interface is ready");
  openFile(path.join(work, "late.epub"));
  assert.deepEqual(await app.wait("window.__files.length && window.__files"), [[true, "late.epub", "late"]]);
  console.log("ok a file that opens in the running app");

  await app.click("设置", "Settings");
  // Other settings also have a check box, so the text finds the right one.
  const box = (...texts) => `[...document.querySelectorAll(".settings-check")].find((item) => ${JSON.stringify(texts)}.some((text) => item.textContent.includes(text)))?.querySelector("input")`;
  const keep = box("关闭窗口后继续运行", "Keep running after the window closes");
  await app.wait(`${keep}?.checked`);
  await app.evaluate(`(${keep}.click(), 1)`);
  await app.wait(`!${keep}.checked`);
  assert.deepEqual(await shell("shell.state"), { keepRunning: false, canKeepRunning: true, startAtLogin: false });
  await app.evaluate(`(${keep}.click(), 1)`);
  await app.wait(`${keep}.checked`);
  assert.deepEqual(await shell("shell.state"), { keepRunning: true, canKeepRunning: true, startAtLogin: false });
  await app.evaluate(`(${keep}.scrollIntoView({ block: "center" }), 1)`);
  await sleep(300);
  await snapshot("settings.png");
  console.log("ok the setting to keep running");

  const login = box("登录电脑后自动启动", "Start when you log in to this computer");
  await app.evaluate(`(${login}.click(), 1)`);
  await app.wait(`${login}.checked`);
  const command = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", agent], { encoding: "utf8" }));
  assert.deepEqual(command.ProgramArguments, [fs.realpathSync(path.join(bundle, "Contents/MacOS/paige")), "--hidden"]);
  assert.equal(command.RunAtLoad, true);
  await app.evaluate(`(${login}.click(), 1)`);
  await app.wait(`!${login}.checked`);
  assert.ok(!fs.existsSync(agent));
  console.log("ok the setting to start at login");

  await shareLog(app);
  await app.wait(`!!document.querySelector("dialog [role=status]")`);
  await sleep(300);
  await snapshot("log.png");
  const saved = path.join(work, "shell/downloads");
  const [log] = fs.readdirSync(saved);
  assert.match(log, /^\d{8}-\d{6}-paige-log\.txt$/);
  const text = fs.readFileSync(path.join(saved, log), "utf8");
  assert.match(text, /^Paige .* macos .* computer\n.*AppleWebKit.*\ndevice /);
  assert.match(text, /INFO shell\.setKeepRunning ok/);
  assert.ok(!text.includes("early"), "no file name is in the log");
  await assert.rejects(shell("shell.saveLog", { name: "../x.txt", text: "" }), /name of the log/);
  await app.click("关闭", "Close");
  console.log("ok the log becomes a file");

  // The window is the title bar and the page, and the page did not move.
  await sleep(1000);
  const window = windows();
  const [top, bottom, width, height] = await app.evaluate(`(({ top, bottom }) => [top, bottom, innerWidth, innerHeight])(document.querySelector(".frame").getBoundingClientRect())`);
  console.log("the window and the page:", JSON.stringify(window), top, bottom, height);
  assert.deepEqual([top, bottom], [0, height]);
  // While the screen is locked, the system shows the window smaller, so only the ratio counts.
  const bar = window.map(({ Width, Height }) => (Height * width) / Width - height);
  assert.ok(bar.some((points) => points >= 20 && points <= 40), `the window has ${bar} points more than the page`);
  console.log("ok the page fills the window");
  await quit();
  console.log("ok quit");

  start("shell", { PAIGE_TEST_LIBRARY: "1" }, "--hidden");
  await app.wait("document.readyState === 'complete' && !!document.querySelector('#root > *')");
  await sleep(1000);
  // The menu bar icon is also a window, but it is small.
  assert.deepEqual(windows().filter(({ Height }) => Height > 100), []);
  await quit();
  console.log("ok a start without a window");

  const books = writeBooks(path.join(work, "books"));
  start("data");
  await drawFrames();
  await firstBook(app);
  await snapshot("first-book.png");
  await closeBook(app);
  openFile(books.sample);
  openFile(books.tables);
  // The app goes to the shelf when the file arrives. On a slow computer this once closed the next book.
  await app.wait(`[...document.querySelectorAll(".library-book-open")].some((item) => item.textContent.includes("长表格"))`);
  const place = await read(app);
  await snapshot("reading.png");
  await quit();
  start("data");
  await drawFrames();
  await checkPlace(app, place);
  await closeBook(app);
  await snapshot("shelf.png");
  await checkTables(app);
  await snapshot("table.png");
  await quit();

  // The real key store of this Mac. The check uses only the entries of its own library and removes them.
  const entry = (...names) => spawnSync("security", ["find-generic-password", "-s", "Paige", ...names], { stdio: "ignore" }).status === 0;
  if (entry()) {
    console.log("SKIPPED the key store: this Mac has entries of a real Paige");
  } else {
    fs.rmSync(path.join(work, "data"), { recursive: true });
    try {
      start("data", { PAIGE_KEY_STORE: "1" });
      await drawFrames();
      await firstBook(app);
      const service = await saveSecrets(app);
      await quit();
      start("data", { PAIGE_KEY_STORE: "1" });
      await drawFrames();
      await app.wait(`!!document.querySelector("#root > *")`);
      await checkSecrets(app, path.join(work, "data"), service, (name) => entry("-a", name));
      await quit();
    } finally {
      while (entry()) execFileSync("security", ["delete-generic-password", "-s", "Paige"], { stdio: "ignore" });
    }
  }
} finally {
  running.kill();
  fs.rmSync(work, { recursive: true, force: true });
}
