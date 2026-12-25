// Checks the macOS app. Usage: node e2e/native/macos.mjs [app], default is the test build of
// `npx tauri build --debug --features e2e --bundles app`. The screen can be locked.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { connect, freePort, sleep } from "./app.mjs";
import { checkShell, receiveFiles } from "./shell.mjs";

const bundle = path.resolve(process.argv[2] ?? "target/debug/bundle/macos/Paige.app");
const out = path.resolve("test-results/native/macos");
fs.mkdirSync(out, { recursive: true });
const work = fs.mkdtempSync(path.join(os.tmpdir(), "paige-macos-"));
const port = await freePort();
const app = connect(port);

function start(...files) {
  return spawn(path.join(bundle, "Contents/MacOS/paige"), files, {
    env: { ...process.env, PAIGE_DATA: path.join(work, "data"), PAIGE_SIGNED_IN: "1", PAIGE_E2E_PORT: String(port) },
    stdio: "inherit",
  });
}


fs.writeFileSync(path.join(work, "early 书.epub"), "early");
fs.writeFileSync(path.join(work, "late.epub"), "late");
const running = start(path.join(work, "early 书.epub"));
process.on("exit", () => running.kill());
try {
  await checkShell(app);

  await sleep(500);
  await receiveFiles(app);
  assert.deepEqual(await app.wait("window.__files.length && window.__files"), [[true, "early 书.epub", "early"]]);
  console.log("ok a file that arrives before the interface is ready");

  // The system sends an Apple event to a running app when the user opens a file.
  execFileSync("osascript", ["-l", "JavaScript", "-e", `ObjC.import("AppKit");
    const target = $.NSAppleEventDescriptor.descriptorWithProcessIdentifier(${running.pid});
    const event = $.NSAppleEventDescriptor.appleEventWithEventClassEventIDTargetDescriptorReturnIDTransactionID(0x61657674, 0x6f646f63, target, -1, 0);
    const files = $.NSAppleEventDescriptor.listDescriptor;
    files.insertDescriptorAtIndex($.NSAppleEventDescriptor.descriptorWithFileURL($.NSURL.fileURLWithPath(${JSON.stringify(path.join(work, "late.epub"))})), 0);
    event.setParamDescriptorForKeyword(files, 0x2d2d2d2d);
    event.sendEventWithOptionsTimeoutError(1, 5, null); 1`]);
  assert.deepEqual((await app.wait("window.__files.length === 2 && window.__files"))[1], [true, "late.epub", "late"]);
  console.log("ok a file that opens in the running app");

  await app.snapshot(path.join(out, "start.png"));
  await app.click("设置", "Settings");
  await app.wait(`document.querySelector("nav [aria-current]")?.textContent.match(/设置|Settings/)`);
  await app.snapshot(path.join(out, "settings.png"));
  console.log("ok a button works");

  const shell = (name, args = {}) => app.run(`return window.__TAURI_INTERNALS__.invoke("call", ${JSON.stringify({ name, args })})`);
  assert.deepEqual(await shell("shell.state"), { keepRunning: true, canKeepRunning: true });
  assert.equal((await shell("shell.setKeepRunning", { on: false })).keepRunning, false);
  assert.equal((await shell("shell.setKeepRunning", { on: true })).keepRunning, true);
  console.log("ok the setting to keep running");
  await app.evaluate(`(window.__TAURI_INTERNALS__.invoke("call", { name: "shell.quit", args: {} }), 1)`);
  await new Promise((resolve, reject) => {
    running.once("exit", resolve);
    setTimeout(() => reject(new Error("the app does not quit")), 5000);
  });
  assert.equal(running.exitCode, 0);
  console.log("ok quit");
} finally {
  running.kill();
  fs.rmSync(work, { recursive: true, force: true });
}
