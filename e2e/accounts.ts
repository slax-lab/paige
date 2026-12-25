import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { type Device, expect, test as base } from "./device";

/** The real account server. It prints the codes, because it has no mail service. */
export interface AccountServer {
  url: string;
  /** The newest code for this address. */
  code(email: string): Promise<string>;
  stop(): Promise<void>;
  start(): Promise<void>;
}

export const EMAIL = "reader@example.com";

async function accountServer(directory: string, model: string, codePause: string): Promise<AccountServer> {
  let child: ChildProcess | undefined;
  let address = "127.0.0.1:0";
  const codes = new Map<string, string>();
  const server: AccountServer = {
    url: "",
    async start() {
      const started = spawn("target/debug/paige-server", {
        stdio: ["ignore", "pipe", "ignore"],
        env: {
          PATH: process.env.PATH,
          PAIGE_LISTEN: address,
          PAIGE_DATABASE: path.join(directory, "server.db"),
          PAIGE_TEST_CODE_PAUSE_MS: codePause,
          ...(model && {
            PAIGE_AI_TYPE: "openai",
            PAIGE_AI_URL: model,
            PAIGE_AI_KEY: "test-key",
            PAIGE_AI_MODEL: "test-model",
            PAIGE_AI_NAME: "Test model",
          }),
        },
      });
      child = started;
      address = await new Promise<string>((resolve, reject) => {
        createInterface(started.stdout).on("line", (line) => {
          const [name, first, second] = line.split(" ");
          if (name === "ready") resolve(first);
          if (name === "code") codes.set(first, second);
        });
        started.once("exit", (code) => reject(new Error(`the account server stopped with code ${code}`)));
      });
      server.url = `http://${address}`;
    },
    async stop() {
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      const stopped = new Promise((resolve) => child?.once("exit", resolve));
      child.kill();
      await stopped;
    },
    async code(email) {
      await expect.poll(() => codes.has(email), { message: `a code for ${email}` }).toBe(true);
      const code = codes.get(email) ?? "";
      codes.delete(email);
      return code;
    },
  };
  await server.start();
  return server;
}

export const test = base.extend<{ server: AccountServer; peers: string; trialModel: string; codePause: string }>({
  // The address of a stand-in for the model service. Without it, the server offers no trial questions.
  trialModel: "",
  // The time between two codes for one address, in milliseconds. The real server waits one minute.
  codePause: "0",
  peers: async ({}, use) => {
    const directory = await mkdtemp(path.join(tmpdir(), "paige-peers-"));
    await use(directory);
    await rm(directory, { recursive: true, force: true });
  },
  server: async ({ trialModel, codePause }, use) => {
    const directory = await mkdtemp(path.join(tmpdir(), "paige-server-"));
    const server = await accountServer(directory, trialModel, codePause);
    await use(server);
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  },
  // The devices of one test find each other. They have no content packs, so the shelf starts empty.
  device: async ({ device, server, peers }, use) => {
    const started: Device[] = [];
    await use(async (options = {}) => {
      const next = await device({ server: server.url, peers, packs: "", ...options });
      started.push(next);
      return next;
    });
    // The devices write into the directory of `peers`, so they stop before its end.
    await Promise.all(started.map((device) => device.stop()));
  },
});

export { expect };

/** Signs in without the interface. */
export async function signIn(device: Device, server: AccountServer, email = EMAIL) {
  await device.call("account.requestCode", { email });
  await device.call("account.signIn", { email, code: await server.code(email) });
}

export async function deviceId(device: Device): Promise<string> {
  const state = await device.call<{ deviceId: string }>("account.state");
  return state.deviceId;
}

/** Waits until a value of the core is correct. */
export function eventually<T>(load: () => Promise<T>) {
  return expect.poll(load, { timeout: 15_000 });
}

/** A computer and a phone of one account. The phone is approved. */
export async function pair(
  device: (options?: { phone?: boolean; publicNetwork?: boolean }) => Promise<Device>,
  server: AccountServer,
  options: { publicNetwork?: boolean } = {},
) {
  const computer = await device(options);
  const phone = await device({ ...options, phone: true });
  await signIn(computer, server);
  await signIn(phone, server);
  await computer.call("account.approve", { deviceId: await deviceId(phone) });
  await eventually(async () => (await phone.call<{ approved: boolean }>("account.state")).approved).toBe(true);
  return { computer, phone };
}
