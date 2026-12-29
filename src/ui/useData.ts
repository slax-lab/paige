import { useCallback, useEffect, useRef, useState } from "react";
import { type CallError, on } from "../api";

/** Loads data, and loads it again when records of these kinds change. */
export function useData<T>(load: () => Promise<T>, kinds: string[], deps: unknown[] = []) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<CallError>();
  const latest = useRef(0);

  const reload = useCallback(async () => {
    const run = ++latest.current;
    try {
      const next = await load();
      if (run !== latest.current) return;
      setData(next);
      setError(undefined);
    } catch (reason) {
      if (run === latest.current) setError(reason as CallError);
    }
  }, deps);

  useEffect(() => {
    void reload();
    const stop = on("records.changed", (event) => {
      if (event.kinds.some((kind) => kinds.includes(kind))) void reload();
    });
    return () => {
      latest.current++;
      stop();
    };
  }, [reload]);

  return { data, error, reload, setData };
}
