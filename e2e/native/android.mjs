// Checks the Android app in an emulator or on a device.
// Usage: node e2e/native/android.mjs <apk> [serial]. Build the APK with
// `npx tauri android build --debug --apk --target aarch64 --features e2e`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { connect, freePort, sleep } from "./app.mjs";
import { checkShell, OPEN_LINK, receiveFiles } from "./shell.mjs";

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
  await until("the app is in front", front);
}

/** Puts a file into the downloads and returns its content URI, like a file manager does. */
function download(name, content) {
  const file = path.join(out, "file.tmp");
  fs.writeFileSync(file, content);
  adb("push", file, "/data/local/tmp/file.tmp");
  fs.rmSync(file);
  shell(`rm -f '/sdcard/Download/${name}'; cp /data/local/tmp/file.tmp '/sdcard/Download/${name}'`);
  shell(`content call --uri content://media/ --method scan_volume --arg external_primary`);
  const row = shell(`content query --uri content://media/external/file --projection _id --where "_display_name='${name}'"`);
  return `content://media/external/file/${row.match(/_id=(\d+)/)[1]}`;
}

adb("install", "-r", apk);
shell(`pm clear ${id}; input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard`);
// The storage is ready some time after the system has started.
await until("the storage is ready", () => shell("touch /sdcard/Download/.paige && rm /sdcard/Download/.paige && echo yes || true") === "yes");
// On a slow emulator, the "not responding" windows of other apps cover the app and take the keys.
shell("settings put global hide_error_dialogs 1; am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS");
const port = await freePort();
adb("forward", `tcp:${port}`, "tcp:4199");
const app = connect(port);
try {
  const early = download("early.epub", "early");
  const late = download("late.epub", "late");
  shell(`am start -W -n ${activity} -a android.intent.action.VIEW -d ${early} -t application/epub+zip --grant-read-uri-permission`);
  await checkShell(app);
  await receiveFiles(app);
  assert.deepEqual(await app.wait("window.__files.length && window.__files"), [[true, "early.epub", "early"]]);
  console.log("ok a file that starts the app");
  // `am` grants access only to the data address. A real app grants access to the shared file.
  shell(`am start -n ${activity} -a android.intent.action.SEND --eu android.intent.extra.STREAM ${late} -d ${late} -t application/epub+zip --grant-read-uri-permission`);
  assert.deepEqual((await app.wait("window.__files.length === 2 && window.__files"))[1], [true, "late.epub", "late"]);
  console.log("ok a file that another app shares");
  assert.equal(shell(`run-as ${id} find cache/opened cache/opening -type f 2>/dev/null | wc -l`), "0");
  console.log("ok no copy stays in the cache");
  screenshot("start.png");

  await app.evaluate(`(window.__volume = [], window.addEventListener("paige:volume", (event) => window.__volume.push(event.detail)), 1)`);
  shell("input keyevent KEYCODE_VOLUME_DOWN");
  await sleep(500);
  assert.deepEqual(await app.evaluate("window.__volume"), []);
  await app.evaluate(`(document.documentElement.dataset.reading = "true", 1)`);
  await sleep(300);
  shell("input keyevent KEYCODE_VOLUME_DOWN; input keyevent KEYCODE_VOLUME_UP");
  assert.deepEqual(await app.wait("window.__volume.length === 2 && window.__volume"), ["down", "up"]);
  await app.evaluate(`(delete document.documentElement.dataset.reading, 1)`);
  console.log("ok the volume keys work only in the reader");

  await app.evaluate(`(window.addEventListener("paige:back", (event) => { event.preventDefault(); window.__back = true }, { once: true }), 1)`);
  shell("input keyevent KEYCODE_BACK");
  await app.wait("window.__back");
  assert.ok(front());
  shell("input keyevent KEYCODE_BACK");
  await until("the app is in the background", () => !front());
  await comeBack();
  await app.wait("window.__back");
  console.log("ok the back button");

  // The page ends above the keyboard and the system bars.
  const height = await app.evaluate("innerHeight");
  await app.evaluate(`(() => { const field = document.createElement("input"); field.id = "probe"; field.style = "position:fixed;top:100px;left:40px"; document.body.append(field); return 1 })()`);
  const ratio = await app.evaluate("devicePixelRatio");
  const top = Number(shell("dumpsys window").match(/type=statusBars frame=\[0,0\]\[\d+,(\d+)\]/)?.[1] ?? 0);
  // The window ignores a touch while it moves back to the screen.
  for (let i = 0; i < 5 && (await app.evaluate("document.activeElement.id")) !== "probe"; i++) {
    shell(`input tap ${Math.round(100 * ratio)} ${Math.round(115 * ratio) + top}`);
    await sleep(1000);
  }
  await app.wait(`innerHeight < ${height} - 100`);
  screenshot("keyboard.png");
  await app.evaluate(`(document.querySelector("#probe").remove(), 1)`);
  console.log("ok the keyboard makes the page smaller");
  await app.wait(`innerHeight === ${height}`);
  assert.ok(front());

  await app.evaluate(`(document.documentElement.dataset.theme = "dark", 1)`);
  await sleep(500);
  screenshot("dark.png");
  await app.evaluate(`(delete document.documentElement.dataset.theme, 1)`);

  assert.ok(front());
  await app.click("设置", "Settings");
  await app.wait(`document.querySelector("nav [aria-current]")?.textContent.match(/设置|Settings/)`);
  await sleep(500);
  screenshot("settings.png");
  await app.evaluate(OPEN_LINK);
  await until("the link opens in the browser", () => /chrome|browser/i.test(resumed()));
  console.log("ok a web link opens in the browser");
  await comeBack();
  assert.match(await app.evaluate("location.href"), /tauri\.localhost/);
} finally {
  fs.writeFileSync(path.join(out, "log.txt"), adb("logcat", "-d", "-t", "2000"));
  shell("rm -f /sdcard/Download/early.epub /sdcard/Download/late.epub || true");
  shell("settings delete global hide_error_dialogs || true");
  adb("forward", "--remove", `tcp:${port}`);
}
