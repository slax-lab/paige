// Checks the installed Linux app. It runs in the container of e2e/native/linux.sh.
// Usage: node linux.mjs <app> <directory for screenshots, which also has the books> <address of the server>
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { sleep } from "./app.mjs";
import { checkDesktop } from "./desktop.mjs";
import { signIn } from "./reading.mjs";
import { checkSecrets } from "./secrets.mjs";
import { launch } from "./webdriver.mjs";

const [binary, out, url] = process.argv.slice(2);
const work = fs.mkdtempSync("/tmp/paige-linux-");
const screen = (file) => execFileSync("import", ["-window", "root", file]);
/** The screenshot of the WebDriver can wait without end for the older WebKit in the AppImage, so X11 makes it. */
const start = async (environment, args) => ({ ...(await launch("WebKitWebDriver", { "webkitgtk:browserOptions": { binary, args } }, environment)), snapshot: screen });

/** The server runs outside of the container. Its output, which has the codes, is the input of this check. */
const codes = new Map();
createInterface(process.stdin).on("line", (line) => {
  const [name, email, digits] = line.split(" ");
  if (name === "code") codes.set(email, digits);
});
async function code(email) {
  for (let i = 0; i < 50 && !codes.has(email); i++) await sleep(200);
  assert.ok(codes.has(email), "the server sends a code");
  return codes.get(email);
}

await checkDesktop({
  start,
  server: { url, code },
  books: Object.fromEntries(["sample", "tables"].map((name) => [name, path.join(out, "books", `${name}.epub`)])),
  work,
  out,
});

// The key store: GNOME Keyring, as on a normal desktop.
const data = path.join(work, "keys");
const withKeys = () => start({ PAIGE_DATA: data, PAIGE_KEY_STORE: "1" }, []);
let app = await withKeys();
try {
  await signIn(app, { url, code }, "keys@example.com");
  await app.quit();
  app = await withKeys();
  await app.wait(`!!document.querySelector("#root > *")`);
  const entry = (name) => execFileSync("secret-tool", ["search", "--all", "service", "Paige", "username", name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }) !== "";
  await checkSecrets(app, data, entry);
} finally {
  await app.quit();
}

// The normal start: one process, and an opened file goes to it.
const environment = { ...process.env, HOME: path.join(work, "home"), XDG_DATA_HOME: "" };
delete environment.XDG_DATA_HOME;
fs.mkdirSync(environment.HOME);
const window = () => {
  try {
    return execFileSync("xdotool", ["search", "--onlyvisible", "--name", "^(Paige|小舒)$"]).toString().trim();
  } catch {
    return "";
  }
};
/** The app can end or hang without any output, so this tells everything that the system knows. */
function tell(pid) {
  const print = (command) => console.log(spawnSync("sh", ["-c", command], { encoding: "utf8" }).stdout);
  print("ps -eo pid,ppid,etimes,stat,wchan:24,args | cut -c1-160");
  print(`for task in /proc/${pid}/task/*; do echo "$(cat $task/comm): $(cat $task/wchan)"; done 2>/dev/null`);
  print("xdotool search --name '' 2>/dev/null | while read -r id; do echo \"window $id of $(xdotool getwindowpid $id): $(xdotool getwindowname $id)\"; done");
  screen(path.join(out, "no-window.png"));
}
// The window of the app before this one can stay for a moment. It must not count as the window of the new app.
for (let i = 0; i < 40 && window(); i++) await sleep(250);
if (window()) {
  tell(execFileSync("xdotool", ["getwindowpid", window().split("\n")[0]]).toString().trim());
  assert.fail("the window of the app before is gone");
}
const first = spawn(binary, [], { env: { ...environment, RUST_BACKTRACE: "1" }, stdio: "inherit" });
process.on("exit", () => first.kill());
const ended = () => first.exitCode !== null || first.signalCode !== null;
let shown = "";
for (let i = 0; i < 60 && !shown && !ended(); i++) {
  await sleep(250);
  shown = window();
}
if (ended() || !shown) {
  console.log(ended() ? `the app ended with code ${first.exitCode}, signal ${first.signalCode}` : `the app ${first.pid} runs, but it shows no window`);
  tell(first.pid);
  assert.fail("the app shows its window");
}
await sleep(1000);
screen(path.join(out, "start.png"));
const second = spawn(binary, [], { env: environment, stdio: "inherit" });
await Promise.race([new Promise((resolve) => second.once("exit", resolve)), sleep(10000).then(() => second.kill())]);
assert.equal(second.exitCode, 0, "the second process ends");
assert.equal(first.exitCode, null);
console.log("ok one process");
first.kill();
for (let i = 0; i < 40 && window(); i++) await sleep(250);

// The start at login opens no window. The next start shows it.
const hidden = spawn(binary, ["--hidden"], { env: environment, stdio: "inherit" });
process.on("exit", () => hidden.kill());
await sleep(5000);
assert.equal(hidden.exitCode, null, "the hidden app runs");
assert.equal(window(), "", "the hidden app has no window");
const third = spawn(binary, [], { env: environment, stdio: "inherit" });
await Promise.race([new Promise((resolve) => third.once("exit", resolve)), sleep(10000).then(() => third.kill())]);
for (let i = 0; i < 40 && !window(); i++) await sleep(250);
assert.notEqual(window(), "", "the second start shows the window");
console.log("ok a start without a window");
// Node waits for a process that still runs and for the input.
hidden.kill();
process.exit(0);
