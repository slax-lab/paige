// Checks the installed Windows app. .github/workflows/packages.yml runs it.
// Usage: node e2e/native/windows.mjs [paige.exe]. It also needs `cargo build -p paige-server`.
// A run on GitHub is slow, so each part runs also when an earlier part fails, and all results are in the artifact.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sleep } from "./app.mjs";
import { writeBooks } from "./books.mjs";
import { findWay, launch } from "./cdp.mjs";
import { checkDesktop } from "./desktop.mjs";
import { signIn } from "./reading.mjs";
import { checkSecrets } from "./secrets.mjs";
import { startServer } from "./server.mjs";

const binary = path.resolve(process.argv[2] ?? path.join(process.env.LOCALAPPDATA, "Paige/paige.exe"));
const out = path.resolve("test-results/native/windows");
fs.mkdirSync(out, { recursive: true });
const work = fs.mkdtempSync(path.join(os.tmpdir(), "paige-windows-"));
const books = writeBooks(path.join(work, "books"));
const started = new Date().toISOString();

/** Prints the state of the process and saves it with a picture of the screen. */
let told = 0;
function tell(reason, id, since = started) {
  const name = `${++told}-${reason}`;
  const script = path.join(import.meta.dirname, "windows-state.ps1");
  const { stdout, stderr } = spawnSync("pwsh", ["-NoProfile", "-File", script, "-Id", String(id), "-Since", since, "-Picture", path.join(out, `${name}.png`)], { encoding: "utf8", timeout: 60_000 });
  fs.writeFileSync(path.join(out, `${name}.txt`), `${stdout}\n${stderr}`);
  console.log(`${stdout}\n${stderr}`);
}

/** Starts the app as a user does, without a debugging port. The interface must give the book to the core. */
async function checkStart() {
  const data = path.join(work, "start");
  const log = path.join(out, "start-output.txt");
  const output = fs.openSync(log, "w");
  const since = new Date().toISOString();
  const app = spawn(binary, [books.sample], { env: { ...process.env, PAIGE_DATA: data, PAIGE_SIGNED_IN: "1", RUST_BACKTRACE: "1" }, stdio: ["ignore", output, output] });
  const error = new Promise((resolve) => app.once("error", resolve));
  const size = fs.statSync(books.sample).size;
  const files = () => (fs.existsSync(data) ? fs.readdirSync(data, { recursive: true }) : []).filter((name) => !name.includes("EBWebView"));
  const imported = () => files().some((name) => fs.statSync(path.join(data, name), { throwIfNoEntry: false })?.size === size);
  const start = Date.now();
  while (Date.now() - start < 40_000 && app.exitCode === null && !imported()) await Promise.race([error, sleep(250)]);
  const result = { imported: imported(), exitCode: app.exitCode, signal: app.signalCode, ms: Date.now() - start };
  console.log("the start without a debugging port:", JSON.stringify(result));
  await sleep(2000);
  tell("start", app.pid ?? 0, since);
  console.log(`-- Output of the app\n${fs.readFileSync(log, "utf8")}\n-- Files\n${files().join("\n")}`);
  // This also ends the WebView2 processes.
  spawnSync("taskkill", ["/PID", String(app.pid), "/T", "/F"]);
  await sleep(1000);
  assert.ok(result.imported && result.exitCode === null, "the app runs, and its interface imports a book");
}

const failures = [];
async function part(name, check) {
  const since = new Date().toISOString();
  console.log(`== ${name}`);
  try {
    await check();
    console.log(`ok ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`FAILED ${name}: ${error.stack}`);
    const running = spawnSync("pwsh", ["-NoProfile", "-Command", "(Get-Process paige -ErrorAction SilentlyContinue | Select-Object -First 1).Id"], { encoding: "utf8" });
    tell("failed", Number(running.stdout) || 0, since);
    // On GitHub no other Paige runs. On the computer of a user this would end the real app.
    if (process.env.CI) spawnSync("taskkill", ["/IM", "paige.exe", "/T", "/F"]);
    await sleep(1000);
  }
}

await part("the app starts and imports a book", checkStart);
const log = path.join(out, "output.txt");
let way;
await part("a way to the page", async () => {
  way = await findWay({ binary, log, tell, work });
});
const start = (environment, args) => {
  assert.ok(way, "there is a way to the page");
  return launch(way, { binary, args, environment, log, tell });
};
const server = await startServer(work, path.resolve("target/debug/paige-server.exe"));
await part("the shell and the reader", () => checkDesktop({ start, server, books, work, out }));
await part("the key store", async () => {
  const data = path.join(work, "keys");
  let app = await start({ PAIGE_DATA: data, PAIGE_KEY_STORE: "1" }, []);
  await signIn(app, server, "keys@example.com");
  await app.quit();
  app = await start({ PAIGE_DATA: data, PAIGE_KEY_STORE: "1" }, []);
  await app.wait(`!!document.querySelector("#root > *")`);
  await checkSecrets(app, data);
  await app.quit();
});
server.stop();
fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
if (failures.length > 0) console.log(`FAILED: ${failures.join(", ")}`);
process.exit(failures.length > 0 ? 1 : 0);
