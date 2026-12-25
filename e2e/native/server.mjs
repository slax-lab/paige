// The real account server for the checks of the sign-in. Build it with `cargo build -p paige-server`.
import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import { sleep } from "./app.mjs";

/** It prints the codes, because it has no mail service. */
export async function startServer(directory, program = path.join(import.meta.dirname, "../../target/debug/paige-server")) {
  const codes = new Map();
  const running = spawn(program, {
    stdio: ["ignore", "pipe", "inherit"],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PAIGE_LISTEN: "127.0.0.1:0", PAIGE_DATABASE: path.join(directory, "server.db") },
  });
  process.on("exit", () => running.kill());
  const url = await new Promise((resolve, reject) => {
    createInterface(running.stdout).on("line", (line) => {
      const [name, first, second] = line.split(" ");
      if (name === "ready") resolve(`http://${first}`);
      if (name === "code") codes.set(first, second);
    });
    running.once("exit", (code) => reject(new Error(`the account server stopped with code ${code}`)));
  });
  async function code(email) {
    for (let i = 0; i < 50 && !codes.has(email); i++) await sleep(200);
    if (!codes.has(email)) throw new Error("the server sent no code");
    return codes.get(email);
  }
  return { url, port: Number(new URL(url).port), code, stop: () => running.kill() };
}
