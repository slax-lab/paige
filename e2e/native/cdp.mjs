// Talks to the page of the Windows app over the DevTools protocol, as in https://playwright.dev/docs/webview2.
// It gives the same functions as webdriver.mjs. The port comes only from the environment of this check: WebView2 adds the
// arguments of this variable to the arguments of the app. msedgedriver is no choice, because it takes files as switches.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { chromium } from "@playwright/test";
import { freePort, sleep } from "./app.mjs";

/** Starts the app and connects to its page. The output of the app goes into the file `log`. */
export async function launch(binary, args, environment, log) {
  const port = await freePort();
  const output = fs.openSync(log, "a");
  const running = spawn(binary, args, {
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`, ...environment },
    stdio: ["ignore", output, output],
  });
  fs.closeSync(output);
  const kill = () => running.kill();
  process.on("exit", kill);
  const ended = new Promise((resolve) => running.once("exit", resolve));
  const state = () => (running.exitCode === null ? "the app runs" : `the app ended with code ${running.exitCode}`);

  let browser;
  let page;
  let last;
  for (let i = 0; !page && i < 120; i++) {
    if (running.exitCode !== null) throw new Error(state());
    try {
      browser ??= await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 5000 });
      page = browser.contexts()[0]?.pages()[0];
    } catch (error) {
      last = error.message.split("\n")[0];
    }
    if (!page) await sleep(250);
  }
  if (!page) {
    kill();
    throw new Error(`no page on port ${port}: ${state()} (${last})`);
  }

  const evaluate = (source) => page.evaluate(`(${source}) ?? null`);
  const run = (body) => page.evaluate(`(async () => { ${body} })().catch((error) => { throw new Error(error?.message ?? JSON.stringify(error)) })`);
  async function wait(source, seconds = 30) {
    let error;
    for (let i = 0; i < seconds * 5; i++) {
      const value = await evaluate(source).catch((reason) => {
        error = reason;
      });
      if (value) return value;
      await sleep(200);
    }
    const text = await evaluate("document.body.innerText.slice(0, 500)").catch(String);
    throw new Error(`no result in time: ${source} (${error ?? "no error"}); ${state()}\nThe page shows: ${text}`);
  }
  /** Clicks the first button or link with one of these texts. */
  const click = (...texts) =>
    wait(`(() => { const found = [...document.querySelectorAll("button, a, [role=button]")].find((item) => ${JSON.stringify(texts)}.some((text) => (item.textContent + " " + item.ariaLabel).includes(text))); found?.click(); return !!found })()`);
  /** A missing picture does not stop the check. */
  const snapshot = (file) => page.screenshot({ path: file, timeout: 15_000 }).catch((error) => console.log(`no picture: ${error.message}`));
  /** Ends the app as its menu does. The next start needs the data directory, which WebView2 releases a moment later. */
  async function quit() {
    if (running.exitCode === null) {
      evaluate(`(window.__TAURI_INTERNALS__.invoke("call", { name: "shell.quit", args: {} }), 1)`).catch(() => {});
      const code = await Promise.race([ended, sleep(10_000).then(() => "none")]);
      if (code !== 0) {
        kill();
        throw new Error(`the app did not quit: exit code ${code}`);
      }
    }
    await browser.close().catch(() => {});
    await sleep(2000);
  }
  return { evaluate, run, wait, click, snapshot, quit };
}
