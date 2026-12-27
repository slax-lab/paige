import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Device, expect, test as base } from "./device";

export const test = base.extend<{ peers: string }>({
  peers: async ({}, use) => {
    const directory = await mkdtemp(path.join(tmpdir(), "paige-peers-"));
    await use(directory);
    await rm(directory, { recursive: true, force: true });
  },
  // The devices of one test find each other. They have no content packs, so the shelf starts empty.
  device: async ({ device, peers }, use) => {
    const started: Device[] = [];
    await use(async (options = {}) => {
      const next = await device({ peers, packs: "", ...options });
      started.push(next);
      return next;
    });
    // The devices write into the directory of `peers`, so they stop before its end.
    await Promise.all(started.map((device) => device.stop()));
  },
});

export { expect };

/** Types the code of one device on another one, without the interface. */
export async function connect(device: Device, host: Device) {
  const { code } = await host.call<{ code: string }>("devices.showCode");
  await device.call("devices.join", { code });
}

/** The ID of a connected device in the list of the devices. */
export async function deviceId(device: Device): Promise<string> {
  const devices = await device.call<{ id: string; current: boolean }[]>("devices.list");
  return devices.find(({ current }) => current)?.id ?? "";
}

/** Waits until a value of the core is correct. */
export function eventually<T>(load: () => Promise<T>) {
  return expect.poll(load, { timeout: 15_000 });
}

/** A computer and a phone that are connected. */
export async function pair(
  device: (options?: { phone?: boolean; publicNetwork?: boolean }) => Promise<Device>,
  options: { publicNetwork?: boolean } = {},
) {
  const computer = await device(options);
  const phone = await device({ ...options, phone: true });
  await connect(phone, computer);
  return { computer, phone };
}
