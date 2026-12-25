// Checks the installed Windows app with msedgedriver. .github/workflows/packages.yml runs it.
// Usage: node e2e/native/windows.mjs [paige.exe]
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkShell, receiveFiles } from "./shell.mjs";
import { launch } from "./webdriver.mjs";

const binary = path.resolve(process.argv[2] ?? path.join(process.env.LOCALAPPDATA, "Paige/paige.exe"));
const driver = process.env.EDGEWEBDRIVER ? path.join(process.env.EDGEWEBDRIVER, "msedgedriver.exe") : "msedgedriver";
const out = path.resolve("test-results/native/windows");
fs.mkdirSync(out, { recursive: true });
const work = fs.mkdtempSync(path.join(os.tmpdir(), "paige-windows-"));
const book = path.join(work, "early 书.epub");
fs.writeFileSync(book, "early");

const app = await launch(
  driver,
  { browserName: "webview2", "ms:edgeOptions": { binary, args: [book] } },
  { PAIGE_DATA: path.join(work, "data"), PAIGE_SIGNED_IN: "1" },
);
try {
  await checkShell(app);
  await receiveFiles(app);
  assert.deepEqual(await app.wait("window.__files.length && window.__files"), [[true, "early 书.epub", "early"]]);
  console.log("ok a file that starts the app");
  await app.click("设置", "Settings");
  await app.snapshot(path.join(out, "settings.png"));
  console.log("ok a button works");
} finally {
  await app.quit();
}
