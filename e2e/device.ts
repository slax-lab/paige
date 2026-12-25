import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { test as base } from "@playwright/test";

export interface Device {
  /** The address of the interface of this device. */
  url: string;
  call<T = unknown>(name: string, args?: object): Promise<T>;
  /** Moves the clock of the review schedule. */
  advance(ms: number): Promise<void>;
  stop(): Promise<void>;
}

interface Options {
  phone?: boolean;
  /** Opens a local test account without the account server. */
  signedIn?: boolean;
  /** The state directly after the first sign-in. Use it together with `signedIn`. */
  firstRun?: boolean;
  /** The address of the account server. */
  server?: string;
  /** The address of a stand-in for Project Gutenberg and Open Library. */
  online?: string;
  /** A directory of content packs. */
  packs?: string;
  /** A directory of stand-ins for `claude` and `codex`. */
  programs?: string;
  /** The address of a stand-in for the Anthropic API. */
  anthropic?: string;
}

function waitForLine(child: ChildProcess, prefix: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!child.stdout) return reject(new Error("no output"));
    createInterface(child.stdout).on("line", (line) => {
      if (line.startsWith(prefix)) resolve(line.slice(prefix.length));
    });
    child.once("exit", (code) => reject(new Error(`the process stopped with code ${code}`)));
  });
}

async function startDevice(options: Options): Promise<Device> {
  const data = await mkdtemp(path.join(tmpdir(), "paige-e2e-"));
  const flags = [
    options.phone && "phone",
    options.signedIn && "signed-in",
    options.firstRun && "first-run",
  ].filter((flag) => typeof flag === "string");
  // PAIGE_DEV is the path of a release build, for measurements.
  const program = process.env.PAIGE_DEV ?? "target/debug/paige-dev";
  const child = spawn(program, [data, "0", options.server ?? "http://127.0.0.1:9", ...flags], {
    stdio: ["ignore", "pipe", "inherit"],
    env: {
      ...process.env,
      PAIGE_ONLINE: options.online ?? "http://127.0.0.1:9",
      ...(options.packs && { PAIGE_PACKS: options.packs }),
      ...(options.programs && { PAIGE_PROGRAMS: options.programs }),
      ...(options.anthropic && { PAIGE_ANTHROPIC: options.anthropic }),
    },
  });
  const url = `http://${await waitForLine(child, "ready ")}`;
  return {
    url,
    async call(name, args = {}) {
      const response = await fetch(`${url}/core/call/${name}`, {
        method: "POST",
        body: JSON.stringify(args),
        headers: { "content-type": "application/json" },
      });
      const reply = await response.json();
      if (!response.ok) throw new Error(`${name}: ${JSON.stringify(reply)}`);
      return reply;
    },
    async advance(ms) {
      await fetch(`${url}/core/advance/${ms}`, { method: "POST" });
    },
    async stop() {
      if (child.exitCode === null) {
        const stopped = new Promise((resolve) => child.once("exit", resolve));
        child.kill();
        await stopped;
      }
      await rm(data, { recursive: true, force: true });
    },
  };
}

/** `device()` starts a real core with an empty data directory. Each call is a separate device. */
export const test = base.extend<{ device: (options?: Options) => Promise<Device> }>({
  device: async ({}, use) => {
    const started: Device[] = [];
    await use(async (options = {}) => {
      const device = await startDevice(options);
      started.push(device);
      return device;
    });
    await Promise.all(started.map((device) => device.stop()));
  },
});

export { expect } from "@playwright/test";
