import { type CallError, call } from "../api";
import type { AiSource } from "../commands";
import { queue, shared } from "./order";

/** An AI, and `true` if it runs on the computer that answers this phone. */
export interface Choice {
  source: AiSource;
  remote: boolean;
}

interface Change {
  /** The last choice. It is only for data from before `saves`. */
  choice?: Choice;
  /** Gets `false` if the change failed. Not set without a change that runs. */
  saving?: Promise<boolean>;
  /** The number of changes that ended. Data that was read at a smaller number can be old. */
  saves: number;
  error?: { code: string; at: number };
}

/** The app has one choice. The user can close the panel during a change, or have two fields for questions. */
const change = shared<Change>({ saves: 0 });
export const useChange = change.use;
export const onChange = change.on;

/** Data with the number of changes before it. */
export async function stamped<T>(load: Promise<T>): Promise<{ value: T; at: number }> {
  const at = change.get().saves;
  return { value: await load, at };
}

let last = 0;
let replaced = (_saved: boolean) => {};
// The computer can be slow. A change of the phone does not wait for it.
const here = queue();
const onComputer = queue();

/** Runs one choice of a menu. A newer one replaces it: `isLast` is then `false`. */
async function run(choice: Choice, save: (isLast: () => boolean) => Promise<void>) {
  const number = ++last;
  const isLast = () => number === last;
  let done = (_saved: boolean) => {};
  const saving = new Promise<boolean>((resolve) => {
    done = resolve;
  });
  change.set({ choice, saving, saves: change.get().saves });
  // Who waits for the older change now waits for this one.
  replaced(true);
  replaced = done;

  const end = (next: Omit<Change, "saves">, saved: boolean) => {
    const now = change.get();
    // A newer choice replaces this one, also its error. But data from before this moment is old.
    change.set({ ...(isLast() ? next : now), saves: now.saves + 1 });
    if (isLast()) done(saved);
  };
  try {
    await save(isLast);
    end({ choice }, true);
  } catch (reason) {
    end({ error: { code: (reason as CallError).code, at: change.get().saves + 1 } }, false);
  }
}

/** A choice in a menu. The menu shows an error from `useChange`. */
export function choose(choice: Choice, isPhone: boolean) {
  const { source, remote } = choice;
  void run(choice, async (isLast) => {
    if (remote) await onComputer(async () => isLast() && call("ai.selectRemote", { source }));
    // A phone also keeps who answers first. Its services stay for the time without a computer.
    if (!isLast()) return;
    if (remote) await here(() => call("ai.computerFirst"));
    else await here(() => call("ai.select", isPhone ? { source, phoneFirst: true } : { source }));
  });
}

/**
 * A change in the settings. It does not replace a choice in a menu: on a phone, the settings keep the service, and the menu
 * says who answers first.
 */
export async function saveInSettings(save: () => Promise<unknown>) {
  try {
    await here(save);
  } finally {
    const now = change.get();
    change.set({ ...(now.saving && now), saves: now.saves + 1 });
  }
}

/** Waits until the menu shows the AI that answers. Returns `false` if the change failed. */
export async function settled(): Promise<boolean> {
  for (let saving = change.get().saving; saving; saving = change.get().saving) if (!(await saving)) return false;
  return true;
}
