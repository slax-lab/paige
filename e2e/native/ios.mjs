// Checks the iOS app in a simulator. Usage: node e2e/native/ios.mjs <Paige.app>. Build it with
// `npx tauri ios build --debug --target aarch64-sim --features e2e`.
// It creates its own simulator "Paige test" and does not touch the others.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { connect, sleep } from "./app.mjs";
import { checkShell, OPEN_LINK, receiveFiles } from "./shell.mjs";

const bundle = path.resolve(process.argv[2]);
const id = "com.slax.paige";
const out = path.resolve("test-results/native/ios");
fs.mkdirSync(out, { recursive: true });
// `xcrun simctl` can start an installation that needs an administrator. This is the installed program.
const program = "/Library/Developer/PrivateFrameworks/CoreSimulator.framework/Versions/A/Resources/bin/simctl";
const simctl = (...args) => execFileSync(program, args, { encoding: "utf8", timeout: 180000 }).trim();
const screenshot = (name) => execFileSync(program, ["io", device, "screenshot", path.join(out, name)], { stdio: "ignore" });

const devices = Object.values(JSON.parse(simctl("list", "devices", "--json")).devices).flat();
const device = devices.find(({ name }) => name === "Paige test")?.udid ?? simctl("create", "Paige test", "iPhone 17");
simctl("bootstatus", device, "-b");
simctl("install", device, bundle);
const data = simctl("get_app_container", device, id, "data");

/** The system copies a shared file into the inbox of the app and then opens it. */
function share(name, content) {
  const file = path.join(out, name);
  fs.writeFileSync(file, content);
  simctl("openurl", device, `file://${encodeURI(file)}`);
}

try {
  simctl("launch", "--terminate-running-process", device, id);
  const app = connect(4199);
  await checkShell(app);
  await sleep(1000);
  screenshot("start.png");
  await receiveFiles(app);
  share("shared.epub", "shared");
  assert.deepEqual(await app.wait("window.__files.length && window.__files"), [[true, "shared.epub", "shared"]]);
  const inbox = path.join(data, "Documents/Inbox");
  assert.deepEqual(fs.existsSync(inbox) ? fs.readdirSync(inbox) : [], []);
  console.log("ok a shared file, and no copy stays");

  const safe = await app.evaluate(`(() => { const probe = document.createElement("div"); probe.style.paddingTop = "env(safe-area-inset-top)"; document.body.append(probe); const top = getComputedStyle(probe).paddingTop; probe.remove(); return [top, innerWidth, innerHeight, document.documentElement.scrollHeight] })()`);
  console.log("the safe area and the size:", safe.join(" "));
  await app.click("设置", "Settings");
  await sleep(500);
  screenshot("settings.png");
  console.log("ok a button works");

  const safari = () => simctl("spawn", device, "launchctl", "list").includes("com.apple.mobilesafari");
  if (safari()) simctl("terminate", device, "com.apple.mobilesafari");
  await app.evaluate(OPEN_LINK);
  for (let i = 0; i < 60 && !safari(); i++) await sleep(250);
  assert.ok(safari(), "the browser starts");
  simctl("launch", device, id);
  assert.match(await app.wait("document.visibilityState === 'visible' && location.href"), /^tauri:/);
  console.log("ok a web link opens in the browser");
} finally {
  simctl("terminate", device, id);
}
