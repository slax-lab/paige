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

/** Runs one change. A newer one replaces it: `isLast` is then `false`. */
async function run<T>(choice: Choice | undefined, save: (isLast: () => boolean) => Promise<T>): Promise<T> {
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
    const result = await save(isLast);
    end({ choice }, true);
    return result;
  } catch (reason) {
    end({ error: { code: (reason as CallError).code, at: change.get().saves + 1 } }, false);
    throw reason;
  }
}

/** A choice in a menu. The menu shows an error from `useChange`. */
export function choose(choice: Choice) {
  const { source, remote } = choice;
  run(choice, async (isLast) => {
    if (remote) await onComputer(async () => isLast() && call("ai.selectRemote", { source }));
    // Without its own service, the phone asks the computer. The services and their keys stay.
    if (isLast()) await here(() => call("ai.select", { source: remote ? null : source }));
  }).catch(() => {});
}

/** A choice in the settings. */
export const saveSource = (source: AiSource | null, key?: string) =>
  run(source ? { source, remote: false } : undefined, () => here(() => call("ai.select", { source, key })));

/** Waits until the menu shows the AI that answers. Returns `false` if the change failed. */
export async function settled(): Promise<boolean> {
  for (let saving = change.get().saving; saving; saving = change.get().saving) if (!(await saving)) return false;
  return true;
}
