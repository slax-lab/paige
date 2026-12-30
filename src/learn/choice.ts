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

export async function choose(choice: Choice) {
  const run = ++last;
  const isLast = () => run === last;
  let done = (_saved: boolean) => {};
  const saving = new Promise<boolean>((resolve) => {
    done = resolve;
  });
  const { saves } = change.get();
  change.set({ choice, saving, saves });
  // Who waits for the older change now waits for this one.
  replaced(true);
  replaced = done;

  let error: string | undefined;
  try {
    const { source } = choice;
    if (choice.remote) await onComputer(async () => isLast() && call("ai.selectRemote", { source }));
    // Without its own service, the phone asks the computer. The services and their keys stay.
    if (isLast()) await here(() => call("ai.select", { source: choice.remote ? null : source }));
  } catch (reason) {
    error = (reason as CallError).code;
  }
  const now = change.get();
  const at = now.saves + 1;
  // A newer choice replaces this one, also its error.
  if (!isLast()) return change.set({ ...now, saves: at });
  change.set(error ? { saves: at, error: { code: error, at } } : { choice, saves: at });
  done(!error);
}

/** Waits until the menu shows the AI that answers. Returns `false` if the change failed. */
export async function settled(): Promise<boolean> {
  for (let saving = change.get().saving; saving; saving = change.get().saving) if (!(await saving)) return false;
  return true;
}
