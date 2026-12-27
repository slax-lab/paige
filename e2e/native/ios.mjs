// Checks the iOS app in a simulator. Usage: node e2e/native/ios.mjs <Paige.app>. Build it with
// `npx tauri ios build --debug --target aarch64-sim --features e2e`.
// It also needs `cargo build -p paige-dev`. It creates its own simulator "Paige test", deletes it at the end and does not touch the others.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { connect, freePort, sleep } from "./app.mjs";
import { writeBooks } from "./books.mjs";
import { checkPlace, checkTables, closeBook, firstBook, read, waitForShared } from "./reading.mjs";
import { checkSecrets, saveSecrets } from "./secrets.mjs";
import { checkShell, OPEN_LINK, receiveFiles, shareLog } from "./shell.mjs";

const bundle = path.resolve(process.argv[2]);
const id = "com.slax.paige";
const out = path.resolve("test-results/native/ios");
fs.mkdirSync(out, { recursive: true });
const simctl = (...args) => execFileSync("xcrun", ["simctl", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 180000 }).trim();
const work = fs.mkdtempSync(path.join(os.tmpdir(), "paige-ios-"));
const books = writeBooks(work);

const old = Object.values(JSON.parse(simctl("list", "devices", "--json")).devices).flat().filter(({ name }) => name === "Paige test");
for (const { udid } of old) simctl("delete", udid);
const device = simctl("create", "Paige test", "iPhone 17");
const screenshot = (name) => simctl("io", device, "screenshot", path.join(out, name));
/** The system copies a shared file into the inbox of the app and then opens it. */
const share = (file) => simctl("openurl", device, `file://${encodeURI(file)}`);
const launch = () => simctl("launch", "--terminate-running-process", device, id);
/** The distance of an element from the top of the screen, and the height of the area of the clock and the camera. */
const distance = (app, selector) =>
  app.evaluate(`(() => { const probe = document.createElement("div"); probe.style.paddingTop = "env(safe-area-inset-top)"; document.body.append(probe);
    const area = Number.parseFloat(getComputedStyle(probe).paddingTop); probe.remove();
    return [document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect().top, area] })()`);

/** The simulator uses the network of this computer, so the app can connect to a real core here. */
async function checkPause(app, data) {
  const port = await freePort();
  const computer = spawn("target/debug/paige-dev", [path.join(work, "computer"), String(port), "test-library"], {
    stdio: "ignore",
    env: { ...process.env, PAIGE_LOCAL_PEERS: path.join(data, "peers"), PAIGE_PUBLIC_NETWORK: "" },
  });
  try {
    const call = async (name) => {
      const response = await fetch(`http://127.0.0.1:${port}/core/call/${name}`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
      return response.json();
    };
    const until = async (what, test) => {
      for (let i = 0; i < 80; i++) {
        if (await test().catch(() => false)) return;
        await sleep(250);
      }
      throw new Error(`no result in time: ${what}`);
    };
    const online = async () => (await call("devices.list")).some((device) => !device.current && device.online);
    const log = () => fs.readFileSync(path.join(data, "logs/paige.log"), "utf8");
    await until("the computer starts", async () => (await call("devices.state")).status === "open");
    const { code } = await call("devices.showCode");
    await app.run(`await window.__TAURI_INTERNALS__.invoke("call", { name: "devices.join", args: { code: "${code}" } })`);
    await until("the devices connect", online);
    simctl("launch", device, "com.apple.mobilesafari");
    await until("the phone disconnects in the background", async () => !(await online()));
    await until("the sync is paused", async () => /app in the background[^]*sync paused/.test(log()));
    simctl("launch", device, id);
    await until("the phone connects again", online);
    assert.match(log(), /sync paused[^]*app in the foreground/);
    console.log("ok the sync pauses in the background and starts again");
  } finally {
    computer.kill();
  }
}

try {
  simctl("bootstatus", device, "-b");
  simctl("install", device, bundle);
  const data = simctl("get_app_container", device, id, "data");
  launch();
  const app = connect(4199);
  await checkShell(app);
  await receiveFiles(app);
  fs.writeFileSync(path.join(work, "shared.epub"), "shared");
  share(path.join(work, "shared.epub"));
  assert.deepEqual(await app.wait("window.__files.length && window.__files"), [[true, "shared.epub", "shared"]]);
  const inbox = path.join(data, "Documents/Inbox");
  assert.deepEqual(fs.existsSync(inbox) ? fs.readdirSync(inbox) : [], []);
  console.log("ok a shared file, and no copy stays");

  const safari = () => simctl("spawn", device, "launchctl", "list").includes("com.apple.mobilesafari");
  if (safari()) simctl("terminate", device, "com.apple.mobilesafari");
  await app.evaluate(OPEN_LINK);
  for (let i = 0; i < 60 && !safari(); i++) await sleep(250);
  assert.ok(safari(), "the browser starts");
  simctl("launch", device, id);
  assert.match(await app.wait("document.visibilityState === 'visible' && location.href"), /^tauri:/);
  console.log("ok a web link opens in the browser");
  await checkPause(app, path.join(data, "Library/Application Support", id));

  // A new user: the app has no data from the checks above. The file selects the normal library, which has the books of the app.
  simctl("uninstall", device, id);
  simctl("install", device, bundle);
  const support = path.join(simctl("get_app_container", device, id, "data"), "Library/Application Support", id);
  fs.mkdirSync(support, { recursive: true });
  fs.writeFileSync(path.join(support, "no-test-library"), "");
  launch();
  await firstBook(app);
  screenshot("first-book.png");
  await closeBook(app);
  await shareLog(app);
  await sleep(3000);
  screenshot("share-log.png");
  // The button stays off while the share sheet is open. An error would show a message.
  assert.deepEqual(await app.evaluate(`[document.querySelector("dialog .primary").disabled, !!document.querySelector("dialog .error")]`), [true, false]);
  console.log("ok the share sheet opens with the log");
  launch();
  await app.wait(`!!document.querySelector("nav")`);
  await saveSecrets(app, { computer: false });
  share(books.sample);
  await waitForShared(app);
  await closeBook(app);
  const place = await read(app);
  screenshot("reading.png");
  launch();
  await checkPlace(app, place);
  await closeBook(app);
  await sleep(500);
  screenshot("shelf.png");
  share(books.tables);
  await waitForShared(app);
  await closeBook(app);
  await checkTables(app);
  await checkSecrets(app, support);
} finally {
  if (process.env.PAIGE_KEEP_SIMULATOR === undefined) {
    simctl("shutdown", device);
    simctl("delete", device);
  }
  fs.rmSync(work, { recursive: true, force: true });
}
process.exit(0);
