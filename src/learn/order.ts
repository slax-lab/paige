import { useSyncExternalStore } from "react";

/** The shortest time between two requests for the state of the devices, in milliseconds. */
const PAUSE = 1000;

/**
 * Runs a load again after each event. One load runs at a time, because a computer that stopped answers none of them for
 * some seconds. A load can itself cause an event, so the pause prevents a loop without a rest.
 */
export function paced(load: () => Promise<unknown>) {
  let stopped = false;
  let running = false;
  let again = false;
  const run = async () => {
    again = true;
    if (running) return;
    running = true;
    while (again && !stopped) {
      again = false;
      await load();
      await new Promise((resolve) => setTimeout(resolve, PAUSE));
    }
    running = false;
  };
  return {
    run: () => void run(),
    stop: () => {
      stopped = true;
    },
  };
}

/** Starts each piece of work after the end of the one before it. */
export function queue() {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const next = last.then(work);
    last = next.catch(() => {});
    return next;
  };
}

/** A value that all parts of the interface see. */
export function shared<T>(value: T) {
  const listeners = new Set<() => void>();
  const on = (listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  const get = () => value;
  return {
    get,
    on,
    set: (next: T) => {
      value = next;
      for (const listener of [...listeners]) listener();
    },
    use: () => useSyncExternalStore(on, get),
  };
}
