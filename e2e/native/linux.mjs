// Checks the installed Linux app. It runs in the container of e2e/native/linux.sh.
// Usage: node linux.mjs <app> <directory for screenshots>
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { sleep } from "./app.mjs";
import { checkShell, receiveFiles } from "./shell.mjs";
import { launch } from "./webdriver.mjs";

const [binary, out] = process.argv.slice(2);
const work = fs.mkdtempSync("/tmp/paige-linux-");
const book = path.join(work, "early 书.epub");
fs.writeFileSync(book, "early");
const screen = (name) => execFileSync("import", ["-window", "root", path.join(out, name)]);

const app = await launch(
  "WebKitWebDriver",
  { "webkitgtk:browserOptions": { binary, args: [book] } },
  { PAIGE_DATA: path.join(work, "data"), PAIGE_SIGNED_IN: "1" },
);
try {
  await checkShell(app);
  await receiveFiles(app);
  assert.deepEqual(await app.wait("window.__files.length && window.__files"), [[true, "early 书.epub", "early"]]);
  console.log("ok a file that starts the app");
  await app.click("设置", "Settings");
  await app.wait(`document.querySelector("nav [aria-current]")?.textContent.match(/设置|Settings/)`);
  screen("window.png");
  console.log("ok a button works");
  const state = await app.run(`return window.__TAURI_INTERNALS__.invoke("call", { name: "shell.state", args: {} })`);
  console.log("the tray:", JSON.stringify(state));
} finally {
  await app.quit();
}

// The normal start: one process, and an opened file goes to it.
const environment = { ...process.env, HOME: path.join(work, "home"), XDG_DATA_HOME: "" };
delete environment.XDG_DATA_HOME;
fs.mkdirSync(environment.HOME);
const first = spawn(binary, [], { env: environment, stdio: "inherit" });
process.on("exit", () => first.kill());
const window = () => {
  try {
    return execFileSync("xdotool", ["search", "--onlyvisible", "--name", "^(Paige|小舒)$"]).toString().trim();
  } catch {
    return "";
  }
};
for (let i = 0; i < 60 && !window(); i++) await sleep(250);
assert.ok(window());
await sleep(1000);
screen("start.png");
const second = spawn(binary, [book], { env: environment, stdio: "inherit" });
await Promise.race([new Promise((resolve) => second.once("exit", resolve)), sleep(10000).then(() => second.kill())]);
assert.equal(second.exitCode, 0, "the second process ends");
assert.equal(first.exitCode, null);
console.log("ok one process");
// Node waits for a process that still runs.
first.kill();
