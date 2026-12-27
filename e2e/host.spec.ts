import { spawn } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Question } from "../src/commands";
import { eventually, expect, test as base } from "./devices";
import { importBook, sampleBook } from "./epub";

/** `paige-host` with its own data. `run` ends with the exit code and the output. */
interface Host {
  run(args: string[], onOutput?: (output: string) => void): Promise<{ code: number | null; output: string }>;
  start(): Promise<void>;
  /** Without `signal`, the service ends in the same way as at the end of the computer. */
  stop(signal?: NodeJS.Signals): Promise<number | null>;
}

const test = base.extend<{ host: Host }>({
  host: async ({ peers }, use) => {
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
      async run(args, onOutput) {
        const child = launch(args);
        let output = "";
        const add = (data: Buffer) => {
          output += data;
          onOutput?.(output);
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
    await use(host);
    await host.stop();
    await rm(directory, { recursive: true, force: true });
  },
});

test("a computer without a window answers the phone, also after a crash", async ({ device, host }) => {
  await host.start();
  // From here on, the commands go through the service.
  expect((await host.run(["ai", "claude"])).output).toContain("answers.");

  const phone = await device({ phone: true });
  let joined: Promise<unknown> | undefined;
  const { output } = await host.run(["connect"], (output) => {
    const code = output.match(/\d{4} \d{4}/)?.[0];
    if (code) joined ??= phone.call("devices.join", { code });
  });
  await joined;
  expect(output).toContain("Connected: Test phone");
  await eventually(async () => (await host.run(["devices"])).output).toMatch(/\(this computer\)\n[0-9a-f]{8}  Test phone  \(online\)\n/);

  const bookId = await importBook(phone, sampleBook());
  const answers = async () => (await phone.call<Question[]>("ai.questions", { bookId })).map(({ answer }) => answer);
  await phone.call("ai.ask", { bookId, question: "它为什么走得慢？" });
  await eventually(answers).toEqual(["因为它背着壳。"]);

  await host.stop("SIGKILL");
  await host.start();
  await phone.call("ai.ask", { bookId, question: "它为什么还是慢？" });
  await eventually(answers).toEqual(["因为它背着壳。", "因为它背着壳。"]);
  expect((await host.run(["status"])).output).toMatch(/Service: running\nDevices: 1 besides this computer\nAI: claude\n/);
  expect(await host.stop()).toBe(0);
});

test("a second service does not open the same data", async ({ host }) => {
  await host.start();
  expect(await host.run(["run"])).toEqual({ code: 1, output: expect.stringContaining("Another Paige on this computer uses the same data") });
  expect((await host.run(["status"])).output).toMatch(/^Service: running\nDevices: none\. Run: paige-host connect\n/);
});

test("the terminal types the code of a phone, and removes and leaves", async ({ device, host }) => {
  const phone = await device({ phone: true });
  const { code } = await phone.call<{ code: string }>("devices.showCode");
  expect(await host.run(["connect", "1234"])).toMatchObject({ code: 1, output: expect.stringContaining("8 digits") });
  // The service does not run. The connection stays for its start.
  expect(await host.run(["connect", code])).toMatchObject({ code: 0, output: "Connected: Test phone\n" });
  await host.start();
  const names = async () => (await phone.call<{ name: string }[]>("devices.list")).length;
  expect(await names()).toBe(2);
  const id = (await host.run(["devices"])).output.match(/([0-9a-f]{8})  Test phone/)?.[1] ?? "";
  expect(await host.run(["remove", "00000000"])).toMatchObject({ code: 1, output: expect.stringContaining("paige-host devices") });
  expect(await host.run(["remove", id])).toMatchObject({ code: 0, output: "Removed: Test phone\n" });
  expect((await host.run(["status"])).output).toContain("Devices: none");
  expect(await host.run(["leave"])).toMatchObject({ code: 0 });
});
