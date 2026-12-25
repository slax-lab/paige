// Checks the installed Linux app. It runs in the container of e2e/native/linux.sh.
// Usage: node linux.mjs <app> <directory for screenshots, which also has the books> <address of the server>
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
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
screen(path.join(out, "start.png"));
const second = spawn(binary, [], { env: environment, stdio: "inherit" });
await Promise.race([new Promise((resolve) => second.once("exit", resolve)), sleep(10000).then(() => second.kill())]);
assert.equal(second.exitCode, 0, "the second process ends");
assert.equal(first.exitCode, null);
console.log("ok one process");
// Node waits for a process that still runs and for the input.
first.kill();
process.exit(0);
