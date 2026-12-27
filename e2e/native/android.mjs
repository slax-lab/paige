// Checks the Android app in an emulator or on a device.
// Usage: node e2e/native/android.mjs <apk> [serial]. Build the APK with
// `npx tauri android build --debug --apk --target aarch64 --features e2e`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { buildProvider } from "./android-provider/build.mjs";
import { connect, freePort, sleep } from "./app.mjs";
import { writeBooks } from "./books.mjs";
import { checkPlace, checkTables, closeBook, firstBook, read, waitForShared } from "./reading.mjs";
import { checkShell, OPEN_LINK, receiveFiles, shareLog } from "./shell.mjs";

const [apk, serial = "emulator-5590"] = process.argv.slice(2);
const sdk = process.env.ANDROID_HOME ?? path.join(process.env.HOME, "Library/Android/sdk");
const id = "com.slax.paige";
const activity = `${id}/.MainActivity`;
const out = path.resolve("test-results/native/android");
fs.mkdirSync(out, { recursive: true });

const adb = (...args) => execFileSync(path.join(sdk, "platform-tools/adb"), ["-s", serial, ...args], { maxBuffer: 1 << 26, timeout: 180000 });
const shell = (command) => adb("shell", command).toString().trim();
const screenshot = (name) => fs.writeFileSync(path.join(out, name), adb("exec-out", "screencap", "-p"));
const resumed = () => shell("dumpsys activity activities").match(/topResumedActivity=.*/)?.[0] ?? "";
const front = () => resumed().includes(id);
async function until(what, test) {
  for (let i = 0; i < 60; i++) {
    if (test()) return;
    await sleep(250);
  }
  throw new Error(`no result in time: ${what}`);
}

/** Opens the running app again. `am start -W` can wait for ever here. */
async function comeBack() {
  shell(`am start -n ${activity}`);
  await until("the app is in front", front).catch((error) => {
    screenshot("not-in-front.png");
    throw new Error(`${error.message}; in front: ${resumed()}\n${shell("dumpsys window | grep -E 'mCurrentFocus|mFocusedApp|Not Responding'")}`);
  });
}

/** Puts a file into the downloads and returns its content URI, like a file manager does. */
function download(name, file) {
  adb("push", file, "/data/local/tmp/file.tmp");
  shell(`rm -f '/sdcard/Download/${name}'; cp /data/local/tmp/file.tmp '/sdcard/Download/${name}'; rm /data/local/tmp/file.tmp`);
  shell("content call --uri content://media/ --method scan_volume --arg external_primary");
  const row = shell(`content query --uri content://media/external/file --projection _id --where "_display_name='${name}'"`);
  return `content://media/external/file/${row.match(/_id=(\d+)/)[1]}`;
}
const view = (uri) => shell(`am start -n ${activity} -a android.intent.action.VIEW -d '${uri}' -t application/epub+zip --grant-read-uri-permission`);
const key = (name) => shell(`input keyevent KEYCODE_${name}`);
/** The files that the page got after `receiveFiles`: the name and the content. */
const files = () => app.evaluate("window.__files.map(([, name, text]) => [name, text])");

/** A point of the page as `input` needs it. The numbers are CSS pixels. */
async function pointOf({ x, y }) {
  const ratio = await app.evaluate("devicePixelRatio");
  const top = Number(shell("dumpsys window").match(/type=statusBars frame=\[0,0\]\[\d+,(\d+)\]/)?.[1] ?? 0);
  return `${Math.round(x * ratio)} ${Math.round(y * ratio) + top}`;
}
/** Presses a point of the page for a long time. */
async function longPress(place) {
  const point = await pointOf(place);
  shell(`input swipe ${point} ${point} 900`);
}
const drag = async (action, place) => shell(`input motionevent ${action} ${await pointOf(place)}`);
/** Is the menu of the system for selected text on the screen? */
function systemMenu() {
  shell("uiautomator dump --windows /data/local/tmp/windows.xml");
  return shell("cat /data/local/tmp/windows.xml; rm /data/local/tmp/windows.xml").includes("floating_toolbar");
}
/** Selected text of the book has only the menu of the reader. A field keeps the menu of the system, because it has "Paste". */
async function checkMenus() {
  const selected = `document.querySelectorAll(".reader-selected").length`;
  const menu = `!!document.querySelector(".reader-menu")`;
  await longPress({ x: 200, y: 300 });
  await app.wait(`!!${selected} && ${menu}`);
  // The menu of the system opens a moment after the selection.
  await sleep(1500);
  screenshot("selection.png");
  assert.equal(systemMenu(), false, "the menu of the system covers the book");
  assert.ok(await app.evaluate(`!!${selected} && ${menu}`), "the selection stays");
  // The handle under a real finger follows it, and the menu waits.
  const end = `(({ left, right, top, bottom }) => [(left + right) / 2, top, bottom])(document.querySelector('.reader-handle[data-end="end"]').getBoundingClientRect())`;
  const [x, , bottom] = await app.evaluate(end);
  await drag("DOWN", { x, y: bottom + 7 });
  for (const step of [30, 60]) await drag("MOVE", { x, y: bottom + 7 + step });
  await app.wait(`${end}[2] > ${bottom + 20} && !${menu}`);
  await app.wait(`!!document.querySelector(".reader-magnifier")`);
  await drag("UP", { x, y: bottom + 67 });
  await app.wait(menu);
  assert.equal(systemMenu(), false, "the menu of the system covers the book after a drag");
  screenshot("selection-drag.png");
  key("BACK");
  await app.wait(`!${menu} && !${selected}`);
  await app.evaluate(`(() => { const field = document.createElement("input"); field.id = "probe"; field.value = "word"; field.style = "position:fixed;top:200px;left:40px;width:200px;font-size:30px;z-index:99"; document.body.append(field); return 1 })()`);
  await longPress({ x: 70, y: 220 });
  await until("the menu of the system opens in a field", systemMenu);
  screenshot("field-menu.png");
  await app.evaluate(`(document.querySelector("#probe").remove(), 1)`);
  await sleep(1000);
  console.log("ok selected text of a book has one menu, and a field keeps the menu of the system");
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), "paige-android-"));
const books = writeBooks(work);
adb("install", "-r", apk);
adb("install", "-r", "--force-queryable", buildProvider(sdk, work));
shell(`pm clear ${id}; input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard`);
// The storage is ready some time after the system has started.
await until("the storage is ready", () => shell("touch /sdcard/Download/.paige && rm /sdcard/Download/.paige && echo yes || true") === "yes");
// On a slow emulator, the "not responding" windows of other apps cover the app and take the keys.
shell("settings put global hide_error_dialogs 1; am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS");
const port = await freePort();
adb("forward", `tcp:${port}`, "tcp:4199");
const app = connect(port);
const downloads = ["early", "late", "sample", "large", "tables"].map((name) => `paige-${name}.epub`);
try {
  for (const name of ["early", "late"]) fs.writeFileSync(path.join(work, `${name}.epub`), name);
  const early = download("paige-early.epub", path.join(work, "early.epub"));
  const late = download("paige-late.epub", path.join(work, "late.epub"));
  view(early);
  await checkShell(app);
  // The import of this file fails, and the page shows its name.
  await app.wait(`document.body.textContent.includes("paige-early.epub")`);
  console.log("ok a file that starts the app");
  await receiveFiles(app);
  // `am` grants access only to the data address. A real app grants access to the shared file.
  shell(`am start -n ${activity} -a android.intent.action.SEND --eu android.intent.extra.STREAM ${late} -d ${late} -t application/epub+zip --grant-read-uri-permission`);
  await app.wait("window.__files.length === 1");
  assert.deepEqual(await files(), [["paige-late.epub", "late"]]);
  console.log("ok a file that another app shares");
  // `am` starts the app by its name, so it does not prove that the share sheet offers the app.
  for (const type of ["application/epub+zip", "application/octet-stream"]) {
    for (const action of ["SEND", "SEND_MULTIPLE"]) {
      const offered = shell(`cmd package query-activities --brief -a android.intent.action.${action} -c android.intent.category.DEFAULT -t ${type}`);
      assert.ok(offered.includes(id), `${action} ${type}: ${offered}`);
    }
  }
  console.log("ok the share sheet offers the app for books");

  const long = `${"书".repeat(150)}.epub`;
  view(`content://paige.test.files/?name=${encodeURIComponent(long)}`);
  await app.wait("window.__files.length === 2");
  const [name, content] = (await files())[1];
  assert.ok(long.endsWith(name) && Buffer.byteLength(name) > 250 && content === "named", name);
  console.log("ok a file with a very long name");
  // Another app must not make this app read its own private files.
  shell(`run-as ${id} sh -c 'echo -n private > cache/private.epub'`);
  for (const user of ["", "0@"]) view(`content://${user}${id}.fileprovider/my_cache_images/private.epub`);
  view("content://paige.test.files/?name=last.epub");
  await app.wait(`window.__files.some(([, name]) => name === "last.epub")`);
  assert.equal((await files()).length, 3);
  console.log("ok private files stay private");
  assert.equal(shell(`run-as ${id} find cache/opened cache/opening -type f 2>/dev/null | wc -l`), "0");
  console.log("ok no copy stays in the cache");

  // The page ends above the keyboard and the system bars.
  const height = await app.evaluate("innerHeight");
  await app.evaluate(`(() => { const field = document.createElement("input"); field.id = "probe"; field.style = "position:fixed;top:100px;left:40px;z-index:9"; document.body.append(field); return 1 })()`);
  const ratio = await app.evaluate("devicePixelRatio");
  const top = Number(shell("dumpsys window").match(/type=statusBars frame=\[0,0\]\[\d+,(\d+)\]/)?.[1] ?? 0);
  // The window ignores a touch while it moves to the screen.
  for (let i = 0; i < 5 && (await app.evaluate("document.activeElement.id")) !== "probe"; i++) {
    shell(`input tap ${Math.round(100 * ratio)} ${Math.round(115 * ratio) + top}`);
    await sleep(1000);
  }
  await app.wait(`innerHeight < ${height} - 100`);
  screenshot("keyboard.png");
  await app.evaluate(`(document.querySelector("#probe").remove(), 1)`);
  await app.wait(`innerHeight === ${height}`);
  console.log("ok the keyboard makes the page smaller");

  await app.evaluate(OPEN_LINK);
  await until("the link opens in the browser", () => /chrome|browser/i.test(resumed()));
  // A new browser opens its second window a moment later. That window would cover the app again.
  await sleep(3000);
  await comeBack();
  assert.match(await app.evaluate("location.href"), /tauri\.localhost/);
  console.log("ok a web link opens in the browser");

  // A tablet and a phone. The table once stopped the app.
  view(download("paige-tables.epub", books.tables));
  await waitForShared(app);
  await closeBook(app, () => key("BACK"));
  for (const size of ["2400x1600 320", "1080x2280 420"]) {
    const [pixels, density] = size.split(" ");
    shell(`wm size ${pixels}; wm density ${density}`);
    await sleep(1500);
    await checkTables(app);
    if (density === "320") screenshot("tablet.png");
    await closeBook(app, () => key("BACK"));
  }

  // A new user. The file selects the normal library, which has the books of the app.
  shell(`pm clear ${id}; run-as ${id} touch no-test-library; am start -W -n ${activity}`);
  await firstBook(app);
  screenshot("first-book.png");
  await closeBook(app, () => key("BACK"));
  console.log("ok the back button closes the book");
  await shareLog(app);
  await until("the share sheet opens", () => /chooser|resolver/i.test(resumed()));
  await sleep(1000);
  screenshot("share-log.png");
  const [shared, ...others] = shell(`run-as ${id} ls cache/shared`).split("\n");
  assert.deepEqual([/^\d{8}-\d{6}-paige-log\.txt$/.test(shared), others], [true, []]);
  assert.match(shell(`run-as ${id} cat cache/shared/${shared}`), /^Paige .* android .* phone\n[^]*INFO devices\.state ok/);
  key("BACK");
  await until("the app is in front again", front);
  await app.click("关闭", "Close");
  console.log("ok the share sheet opens with the log");
  view(download("paige-sample.epub", books.sample));
  await waitForShared(app);
  await closeBook(app, () => key("BACK"));
  const place = await read(app, () => key("VOLUME_DOWN"));
  screenshot("reading.png");
  await checkMenus();
  await closeBook(app, () => key("BACK"));
  shell(`am force-stop ${id}; am start -W -n ${activity}`);
  await checkPlace(app, place);
  // The keys turn pages only while the reader is open.
  const volume = () => shell("dumpsys audio | grep -A 3 -m 1 STREAM_MUSIC");
  await app.evaluate(`(window.__volume = [], window.addEventListener("paige:volume", (event) => window.__volume.push(event.detail)), 1)`);
  key("VOLUME_UP");
  await app.wait(`window.__volume.join() === "up"`);
  await closeBook(app, () => key("BACK"));
  key("VOLUME_UP");
  await sleep(500);
  assert.equal(await app.evaluate("window.__volume.join()"), "up", volume());
  console.log("ok the volume keys turn pages only in the reader");
  key("BACK");
  await until("the app is in the background", () => !front());
  // The core hears about it from the activity, and pauses the sync.
  const places = () => shell(`run-as ${id} sh -c 'cat logs/*'`).match(/app in the (fore|back)ground/g) ?? [];
  await until("the core knows about the background", () => places().at(-1) === "app in the background");
  await comeBack();
  await until("the core knows about the return", () => places().at(-1) === "app in the foreground");
  console.log("ok the core knows when the app is in the background");
  screenshot("shelf.png");

  const start = Date.now();
  view(download("paige-large.epub", books.large));
  await waitForShared(app);
  console.log(`ok a book of ${Math.round(fs.statSync(books.large).size / 1e6)} MB (${Math.round((Date.now() - start) / 1000)} s)`);
  assert.ok(front());
} catch (error) {
  screenshot("failed.png");
  throw error;
} finally {
  fs.writeFileSync(path.join(out, "log.txt"), adb("logcat", "-d", "-t", "4000"));
  shell(`rm -f ${downloads.map((name) => `/sdcard/Download/${name}`).join(" ")}; wm size reset; wm density reset; settings delete global hide_error_dialogs; true`);
  adb("uninstall", "paige.test.files");
  adb("forward", "--remove", `tcp:${port}`);
  fs.rmSync(work, { recursive: true, force: true });
}
process.exit(0);
