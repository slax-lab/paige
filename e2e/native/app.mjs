// Talks to the test port of an app that was built with the feature `e2e`. See src-tauri/src/e2e.rs.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";

function request(port, action, script = "") {
  return new Promise((resolve, reject) => {
    const parts = [];
    const socket = net.connect(port, "127.0.0.1", () => socket.write(`${action} ${Buffer.byteLength(script)}\n${script}`));
    socket.on("data", (part) => parts.push(part));
    socket.on("end", () => resolve(Buffer.concat(parts)));
    socket.on("error", reject);
  });
}

/** A free port, so a check never talks to the app of another run. */
export function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function connect(port = 4199) {
  /** Runs JavaScript in the page. `source` is an expression. A promise is not possible. */
  async function evaluate(source) {
    const script = `(() => { try { return JSON.stringify({ value: (${source}) ?? null }) } catch (error) { return JSON.stringify({ error: String(error) }) } })()`;
    const reply = (await request(port, "eval", script)).toString();
    if (!reply) throw new Error("the page does not answer");
    const { value, error } = JSON.parse(JSON.parse(reply));
    if (error) throw new Error(`${source}: ${error}`);
    return value;
  }

  /** Waits until the expression is truthy, at most 30 seconds. */
  async function wait(source, seconds = 30) {
    let last;
    for (let i = 0; i < seconds * 5; i++) {
      try {
        const value = await evaluate(source);
        if (value) return value;
        last = value;
      } catch (error) {
        last = error;
      }
      await sleep(200);
    }
    throw new Error(`no result in time: ${source} (${last})`);
  }

  /** Runs an async function body in the page and returns its result. */
  async function run(body) {
    const key = `__run${Math.random().toString(36).slice(2)}`;
    await evaluate(`((async () => { ${body} })().then((value) => { window.${key} = { value } }, (error) => { window.${key} = { error: error?.message ?? JSON.stringify(error) } }), 1)`);
    const { value, error } = await wait(`window.${key}`);
    if (error) throw new Error(error);
    return value;
  }

  /** Clicks the first button or link with one of these texts, for example the Chinese and the English one. */
  const click = (...texts) =>
    wait(`(() => { const found = [...document.querySelectorAll("button, a, [role=button]")].find((item) => ${JSON.stringify(texts)}.some((text) => (item.textContent + " " + item.ariaLabel).includes(text))); found?.click(); return !!found })()`);

  /** macOS only. The other systems have their own command for a screenshot. */
  async function snapshot(file) {
    const image = await request(port, "snapshot");
    if (image.length === 0) throw new Error("no snapshot");
    fs.writeFileSync(`${file}.tiff`, image);
    execFileSync("sips", ["-s", "format", "png", `${file}.tiff`, "--out", file], { stdio: "ignore" });
    fs.rmSync(`${file}.tiff`);
  }

  return { evaluate, wait, run, click, snapshot };
}
