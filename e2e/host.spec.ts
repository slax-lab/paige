import { spawn } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Question } from "../src/commands";
import { deviceId, EMAIL, eventually, expect, signIn, test as base } from "./accounts";
import { importBook, sampleBook } from "./epub";

/** `paige-host` with its own data. `run` ends with the exit code and the output. */
interface Host {
  run(args: string[], input?: (output: string) => Promise<string>): Promise<{ code: number | null; output: string }>;
  start(): Promise<void>;
  /** Without `signal`, the service ends in the same way as at the end of the computer. */
  stop(signal?: NodeJS.Signals): Promise<number | null>;
}

const test = base.extend<{ host: Host }>({
  host: async ({ server, peers }, use) => {
    const directory = await mkdtemp(path.join(tmpdir(), "paige-host-"));
    const answer = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "因为它背着壳。" });
    await writeFile(path.join(directory, "claude"), `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' '${answer}'\n`);
    await chmod(path.join(directory, "claude"), 0o755);
    const launch = (args: string[]) =>
      spawn("target/debug/paige-host", args, {
        env: { ...process.env, PAIGE_HOST_DATA: path.join(directory, "data"), PAIGE_LOCAL_PEERS: peers, PAIGE_PROGRAMS: directory },
      });
    let service: ReturnType<typeof launch> | undefined;
    const host: Host = {
      async run(args, input) {
        const child = launch(args);
        let output = "";
        let asked = false;
        const add = async (data: Buffer) => {
          output += data;
          if (!input || asked || !output.endsWith(": ")) return;
          asked = true;
          child.stdin.end(`${await input(output)}\n`);
        };
        child.stdout.on("data", add);
        child.stderr.on("data", add);
        const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
        return { code, output };
      },
      async start() {
        const child = launch(["run"]);
        service = child;
        await new Promise<void>((resolve, reject) => {
          child.stdout.on("data", (data) => String(data).includes("ready") && resolve());
          child.once("exit", (code) => reject(new Error(`the service stopped with code ${code}`)));
        });
      },
      async stop(signal = "SIGTERM") {
        const child = service;
        service = undefined;
        if (!child) return null;
        const ended = new Promise<number | null>((resolve) => child.once("exit", resolve));
        child.kill(signal);
        return ended;
      },
    };
    await host.run(["server", server.url]);
    await use(host);
    await host.stop();
    await rm(directory, { recursive: true, force: true });
  },
});

test("a computer without a window answers the phone, also after a crash", async ({ device, server, host }) => {
  const before = await host.run(["sign-in", EMAIL], () => server.code(EMAIL));
  expect(before).toMatchObject({ code: 0, output: expect.stringContaining(`Account: ${EMAIL}`) });
  await host.start();
  // From here on, the commands go through the service.
  expect((await host.run(["ai", "claude"])).output).toContain("answers.");

  const phone = await device({ phone: true });
  await signIn(phone, server);
  const id = await deviceId(phone);
  const code = id.slice(0, 8).toUpperCase();
  expect((await host.run(["devices"])).output).toContain(`${code.slice(0, 4)} ${code.slice(4)}  Test phone  (waits for approval)`);
  expect(await host.run(["approve", "0000 0000"])).toMatchObject({ code: 1, output: expect.stringContaining("check code") });
  expect(await host.run(["approve", code])).toMatchObject({ code: 0 });
  await eventually(async () => (await phone.call<{ approved: boolean }>("account.state")).approved).toBe(true);

  const bookId = await importBook(phone, sampleBook());
  const answers = async () => (await phone.call<Question[]>("ai.questions", { bookId })).map(({ answer }) => answer);
  await phone.call("ai.ask", { bookId, question: "它为什么走得慢？" });
  await eventually(answers).toEqual(["因为它背着壳。"]);

  await host.stop("SIGKILL");
  await host.start();
  await phone.call("ai.ask", { bookId, question: "它为什么还是慢？" });
  await eventually(answers).toEqual(["因为它背着壳。", "因为它背着壳。"]);
  expect((await host.run(["status"])).output).toMatch(/Service: running\n.*\nAI: claude\n/);
  expect(await host.stop()).toBe(0);
});

test("a second service does not open the same data", async ({ host }) => {
  await host.start();
  expect(await host.run(["run"])).toEqual({ code: 1, output: expect.stringContaining("Another Paige on this computer uses the same data") });
  expect((await host.run(["status"])).output).toBe("Service: running\nAccount: signed out\n");
  expect(await host.run(["devices"])).toEqual({ code: 1, output: expect.stringContaining("Nobody is signed in") });
});
