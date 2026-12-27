// Checks that the interface can open a web link in the system browser. Usage: node e2e/native/review-link.mjs [program]
// The address is on this computer and nothing listens there.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { connect, freePort } from "./app.mjs";

const work = fs.mkdtempSync(path.join(os.tmpdir(), "paige-link-"));
const port = await freePort();
const app = connect(port);
const running = spawn(path.resolve(process.argv[2] ?? "target/debug/paige"), [], {
  env: { ...process.env, PAIGE_DATA: path.join(work, "data"), PAIGE_TEST_LIBRARY: "1", PAIGE_E2E_PORT: String(port) },
  stdio: "inherit",
});
try {
  await app.wait("document.readyState === 'complete' && !!document.querySelector('#root')");
  // The same call as in src/reader/openExternal.ts.
  const result = await app.run(`return await window.__TAURI_INTERNALS__
    .invoke("plugin:opener|open_url", { url: "http://127.0.0.1:9/" }).then(() => "opened", (error) => String(error))`);
  assert.equal(result, "opened");
  console.log("ok a web link opens");
  const refused = await app.run(`return await window.__TAURI_INTERNALS__
    .invoke("plugin:opener|open_url", { url: "file:///etc/hosts" }).then(() => "opened", (error) => String(error))`);
  assert.match(refused, /not allowed/i);
  console.log("ok a file link does not open");
} finally {
  running.kill();
  fs.rmSync(work, { recursive: true, force: true });
}
