// A small WebDriver client. It gives the same functions as app.mjs, but it needs no test build.
// Linux: WebKitWebDriver. Windows: msedgedriver.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { freePort, sleep } from "./app.mjs";

/** Starts the driver and the app. `capabilities(port)` returns the vendor part of the request. */
export async function launch(driver, capabilities, environment) {
  const port = await freePort();
  const running = spawn(driver, [`--port=${port}`], { env: { ...process.env, TAURI_WEBVIEW_AUTOMATION: "true", TAURI_AUTOMATION: "true", ...environment }, stdio: "inherit" });
  process.on("exit", () => running.kill());

  async function send(method, path, body) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, body: body && JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    const { value } = await response.json();
    if (value?.error) throw new Error(`${value.error}: ${value.message}`);
    return value;
  }

  let session;
  for (let i = 0; !session; i++) {
    try {
      session = `/session/${(await send("POST", "/session", { capabilities: { alwaysMatch: capabilities } })).sessionId}`;
    } catch (error) {
      // The driver needs a moment before it listens.
      if (i === 40 || error.cause?.code !== "ECONNREFUSED") throw error;
      await sleep(250);
    }
  }

  const evaluate = (source) => send("POST", `${session}/execute/sync`, { script: `return (${source}) ?? null`, args: [] });
  async function run(body) {
    const script = `const done = arguments[0]; (async () => { ${body} })().then((value) => done({ value }), (error) => done({ error: error?.message ?? JSON.stringify(error) }))`;
    const { value, error } = await send("POST", `${session}/execute/async`, { script, args: [] });
    if (error) throw new Error(error);
    return value;
  }
  async function wait(source, seconds = 30) {
    let last;
    for (let i = 0; i < seconds * 5; i++) {
      last = await evaluate(source).catch((error) => error);
      if (last && !(last instanceof Error)) return last;
      await sleep(200);
    }
    const page = await evaluate("document.body.innerText.slice(0, 500)").catch(String);
    throw new Error(`no result in time: ${source} (${last})\nThe page shows: ${page}`);
  }
  /** Clicks the first button or link with one of these texts. */
  const click = (...texts) =>
    wait(`(() => { const found = [...document.querySelectorAll("button, a, [role=button]")].find((item) => ${JSON.stringify(texts)}.some((text) => (item.textContent + " " + item.ariaLabel).includes(text))); found?.click(); return !!found })()`);
  const snapshot = async (file) => fs.writeFileSync(file, Buffer.from(await send("GET", `${session}/screenshot`), "base64"));
  const quit = async () => {
    await send("DELETE", session).catch(() => {});
    running.kill();
  };
  return { evaluate, run, wait, click, snapshot, quit };
}
