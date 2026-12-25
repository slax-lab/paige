// Talks to the page of the Windows app over the DevTools protocol, as in https://playwright.dev/docs/webview2.
// It gives the same functions as webdriver.mjs. msedgedriver is no choice, because it takes files as switches.
//
// The release app has no debugging port, so the port comes from outside of the app. A process with administrator rights,
// as on GitHub, ignores the environment of WebView2 since version 150 and takes only the policy of the computer:
// https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/security
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";
import { freePort, sleep } from "./app.mjs";

const POLICY = "HKLM\\Software\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments";
const argument = (port) => `--remote-debugging-port=${port}`;

function startDirectly({ binary, args, environment, log }) {
  const output = fs.openSync(log, "a");
  const running = spawn(binary, args, { env: { ...process.env, ...environment }, stdio: ["ignore", output, output] });
  fs.closeSync(output);
  return { pid: () => running.pid, exitCode: () => running.exitCode };
}

/** Each way starts the app with a debugging port. */
const ways = {
  "the environment variable": (app, port) =>
    startDirectly({ ...app, environment: { ...app.environment, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: argument(port) } }),

  "the policy of the computer": (app, port) => {
    // Another Paige on the computer of a user must not get a port.
    if (!process.env.CI) throw new Error("only a test computer may change its policy");
    const name = path.basename(app.binary);
    const { status, stderr } = spawnSync("reg", ["add", POLICY, "/v", name, "/t", "REG_SZ", "/d", argument(port), "/f"], { encoding: "utf8" });
    if (status !== 0) throw new Error(`the policy did not change: ${stderr}`);
    if (!policies.has(name)) process.on("exit", () => spawnSync("reg", ["delete", POLICY, "/v", name, "/f"]));
    policies.add(name);
    return startDirectly(app);
  },

  "a start without administrator rights": (app, port) => {
    const file = path.join(path.dirname(app.log), `start-${port}.cmd`);
    const code = `${file}.code`;
    const variables = { ...app.environment, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: argument(port) };
    const lines = [
      "@echo off",
      "chcp 65001 >nul",
      ...Object.entries(variables).map(([name, value]) => `set "${name}=${value}"`),
      `${[app.binary, ...app.args].map((part) => `"${part}"`).join(" ")} >>"${app.log}" 2>&1`,
      `echo %errorlevel% >"${code}"`,
    ];
    fs.writeFileSync(file, `${lines.join("\r\n")}\r\n`);
    const { status, stdout, stderr } = spawnSync("runas", ["/trustlevel:0x20000", `cmd /c ${file}`], { encoding: "utf8" });
    if (status !== 0) throw new Error(`runas failed: ${stdout} ${stderr}`);
    const process = path.basename(app.binary, ".exe");
    const query = `(Get-Process ${process} -ErrorAction SilentlyContinue | Sort-Object StartTime | Select-Object -Last 1).Id`;
    let pid = 0;
    return {
      pid: () => (pid ||= Number(spawnSync("pwsh", ["-NoProfile", "-Command", query], { encoding: "utf8" }).stdout)),
      exitCode: () => (fs.existsSync(code) ? Number(fs.readFileSync(code, "utf8")) : null),
    };
  },
};
const policies = new Set();

const state = (running) => (running.exitCode() === null ? "the app runs" : `the app ended with code ${running.exitCode()}`);
/** Also ends the processes of WebView2, which hold the data directory. */
const kill = (running) => running.pid() && spawnSync("taskkill", ["/PID", String(running.pid()), "/T", "/F"]);

/** The next start needs the data directory. WebView2 releases it a moment after the app has ended. */
async function released(port) {
  for (let i = 0; i < 40; i++) {
    const answers = await fetch(`http://127.0.0.1:${port}/json/version`).then(() => true, () => false);
    if (!answers) break;
    await sleep(250);
  }
  await sleep(1000);
}

/** Starts the app and waits for its page. When there is none, `tell(name, pid)` runs before the app ends. */
async function open(way, app, seconds) {
  const port = await freePort();
  const running = ways[way](app, port);
  let browser;
  let last;
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end && running.exitCode() === null) {
    try {
      browser ??= await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 5000 });
      const page = browser.contexts()[0]?.pages()[0];
      if (page) return { running, browser, page, port };
    } catch (error) {
      last = error.message.split("\n")[0];
    }
    await sleep(250);
  }
  const reason = `no page on port ${port}: ${state(running)} (${last})`;
  app.tell("no-page", running.pid() ?? 0);
  await browser?.close().catch(() => {});
  kill(running);
  await released(port);
  throw new Error(reason);
}

/** Finds the first way that works and returns its name. `app` has `binary`, `log`, `tell` and an empty directory `work`. */
export async function findWay({ work, ...app }) {
  for (const [index, way] of Object.keys(ways).entries()) {
    try {
      const { running, browser, port } = await open(way, { ...app, args: [], environment: { PAIGE_DATA: path.join(work, `way-${index}`) } }, 12);
      await browser.close().catch(() => {});
      kill(running);
      await released(port);
      console.log(`the way to the page: ${way}`);
      return way;
    } catch (error) {
      console.log(`no way to the page: ${way}: ${error.message}`);
    }
  }
  throw new Error("no way to the page works");
}

/** Starts the app and connects to its page. `app` has `binary`, `args`, `environment`, `log` and `tell`. */
export async function launch(way, app) {
  const { running, browser, page, port } = await open(way, app, 30);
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
    app.tell("no-result", running.pid() ?? 0);
    throw new Error(`no result in time: ${source} (${error ?? "no error"}); ${state(running)}\nThe page shows: ${text}`);
  }
  /** Clicks the first button or link with one of these texts. */
  const click = (...texts) =>
    wait(`(() => { const found = [...document.querySelectorAll("button, a, [role=button]")].find((item) => ${JSON.stringify(texts)}.some((text) => (item.textContent + " " + item.ariaLabel).includes(text))); found?.click(); return !!found })()`);
  /** A missing picture does not stop the check. */
  const snapshot = (file) => page.screenshot({ path: file, timeout: 15_000 }).catch((error) => console.log(`no picture: ${error.message}`));
  /** Ends the app as its menu does. */
  async function quit() {
    if (running.exitCode() === null) {
      evaluate(`(window.__TAURI_INTERNALS__.invoke("call", { name: "shell.quit", args: {} }), 1)`).catch(() => {});
      for (let i = 0; i < 40 && running.exitCode() === null; i++) await sleep(250);
      const code = running.exitCode();
      if (code !== 0) {
        if (code === null) app.tell("no-quit", running.pid() ?? 0);
        kill(running);
        throw new Error(`the app did not quit: exit code ${code}`);
      }
    }
    await browser.close().catch(() => {});
    await released(port);
  }
  return { evaluate, run, wait, click, snapshot, quit };
}
