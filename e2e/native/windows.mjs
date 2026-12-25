// Checks the installed Windows app with msedgedriver. .github/workflows/packages.yml runs it.
// Usage: node e2e/native/windows.mjs [paige.exe]. It also needs `cargo build -p paige-server`.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeBooks } from "./books.mjs";
import { checkDesktop } from "./desktop.mjs";
import { startServer } from "./server.mjs";
import { launch } from "./webdriver.mjs";

const binary = path.resolve(process.argv[2] ?? path.join(process.env.LOCALAPPDATA, "Paige/paige.exe"));
const driver = process.env.EDGEWEBDRIVER ? path.join(process.env.EDGEWEBDRIVER, "msedgedriver.exe") : "msedgedriver";
const out = path.resolve("test-results/native/windows");
fs.mkdirSync(out, { recursive: true });
const work = fs.mkdtempSync(path.join(os.tmpdir(), "paige-windows-"));

const server = await startServer(work, path.resolve("target/debug/paige-server.exe"));
await checkDesktop({
  start: (environment, args) => launch(driver, { browserName: "webview2", "ms:edgeOptions": { binary, args } }, environment),
  server,
  books: writeBooks(path.join(work, "books")),
  work,
  out,
});
server.stop();
process.exit(0);
