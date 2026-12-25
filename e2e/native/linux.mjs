// Checks the installed Linux app. It runs in the container of e2e/native/linux.sh.
// Usage: node linux.mjs <app> <directory for screenshots, which also has the books and the log of the server> <address of the server>
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { sleep } from "./app.mjs";
import { checkDesktop } from "./desktop.mjs";
import { launch } from "./webdriver.mjs";

const [binary, out, url] = process.argv.slice(2);
const work = fs.mkdtempSync("/tmp/paige-linux-");
const screen = (name) => execFileSync("import", ["-window", "root", path.join(out, name)]);

/** The server runs outside of the container and writes the codes into its log. */
async function code(email) {
  for (let i = 0; i < 50; i++) {
    const found = fs.readFileSync(path.join(out, "server.log"), "utf8").match(new RegExp(`^code ${email} (\\d+)$`, "m"));
    if (found) return found[1];
    await sleep(200);
  }
}

await checkDesktop({
  start: (environment, args) => launch("WebKitWebDriver", { "webkitgtk:browserOptions": { binary, args } }, environment),
  server: { url, code },
  books: Object.fromEntries(["sample", "tables"].map((name) => [name, path.join(out, "books", `${name}.epub`)])),
  work,
  out,
});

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
const second = spawn(binary, [], { env: environment, stdio: "inherit" });
await Promise.race([new Promise((resolve) => second.once("exit", resolve)), sleep(10000).then(() => second.kill())]);
assert.equal(second.exitCode, 0, "the second process ends");
assert.equal(first.exitCode, null);
console.log("ok one process");
// Node waits for a process that still runs.
first.kill();
