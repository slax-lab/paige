import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { test as base } from "@playwright/test";

export interface Device {
  /** The address of the interface of this device. A restart changes it. */
  url: string;
  /** The data directory. */
  data: string;
  call<T = unknown>(name: string, args?: object): Promise<T>;
  /** Moves the clock of the review schedule. */
  advance(ms: number): Promise<void>;
  /** Stops the app at once and keeps its data. */
  quit(): Promise<void>;
  /** Starts the app again with the same data. */
  restart(): Promise<void>;
  /** Stops the app and deletes its data. */
  stop(): Promise<void>;
}

interface Options {
  phone?: boolean;
  /** Opens a library without the books of the app, so the shelf starts empty. */
  testLibrary?: boolean;
  /** The state of a first run. Use it together with `testLibrary`. */
  firstRun?: boolean;
  /** The directory through which the devices of one test find each other. */
  peers?: string;
  /** Uses the public network for the sync. Only the check in e2e/sync.spec.ts that a person starts does this. */
  publicNetwork?: boolean;
  /** The address of a stand-in for Project Gutenberg and Open Library. */
  online?: string;
  /** A directory of content packs. */
  packs?: string;
  /** A directory of stand-ins for `claude`, `codex` and `agy`. */
  programs?: string;
  /** The address of a stand-in for the public list of models. */
  publicModels?: string;
  /** The address of a stand-in for the Anthropic API. */
  anthropic?: string;
  /** The address of a stand-in for the DeepSeek API. */
  deepseek?: string;
  /** The time in milliseconds that a computer waits before it takes work that all computers see. */
  queueWait?: number;
  /** The time in milliseconds before a computer starts the message of the day. Without it, a test gets no message. */
  dailyWait?: number;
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
    options.testLibrary && "test-library",
    options.firstRun && "first-run",
  ].filter((flag) => typeof flag === "string");
  // PAIGE_DEV is the path of a release build, for measurements.
  const program = process.env.PAIGE_DEV ?? "target/debug/paige-dev";
  let child: ChildProcess;
  const start = async () => {
    child = spawn(program, [data, "0", ...flags], {
      stdio: ["ignore", "pipe", "inherit"],
      env: {
        ...process.env,
        PAIGE_ONLINE: options.online ?? "http://127.0.0.1:9",
        PAIGE_PUBLIC_NETWORK: options.publicNetwork ? "1" : "",
        ...(options.peers && { PAIGE_LOCAL_PEERS: options.peers }),
        ...(options.packs !== undefined && { PAIGE_PACKS: options.packs }),
        ...(options.programs && { PAIGE_PROGRAMS: options.programs }),
        ...(options.publicModels && { PAIGE_PUBLIC_MODELS: options.publicModels }),
        ...(options.anthropic && { PAIGE_ANTHROPIC: options.anthropic }),
        ...(options.deepseek && { PAIGE_DEEPSEEK: options.deepseek }),
        PAIGE_DAILY_WAIT: String(options.dailyWait ?? 60 * 60 * 1000),
        ...(options.queueWait !== undefined && { PAIGE_QUEUE_WAIT: String(options.queueWait) }),
      },
    });
    return `http://${await waitForLine(child, "ready ")}`;
  };
  const device: Device = {
    data,
    url: await start(),
    async call(name, args = {}) {
      const response = await fetch(`${device.url}/core/call/${name}`, {
        method: "POST",
        body: JSON.stringify(args),
        headers: { "content-type": "application/json" },
      });
      const reply = await response.json();
      if (!response.ok) throw new Error(`${name}: ${JSON.stringify(reply)}`);
      return reply;
    },
    async advance(ms) {
      await fetch(`${device.url}/core/advance/${ms}`, { method: "POST" });
    },
    async quit() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const stopped = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await stopped;
    },
    async restart() {
      await device.quit();
      device.url = await start();
      // The first command starts the work in the background.
      await device.call("devices.state");
    },
    async stop() {
      await device.quit();
      await rm(data, { recursive: true, force: true });
    },
  };
  return device;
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
