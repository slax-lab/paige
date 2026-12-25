import { useRef, useState } from "react";
import { useText } from "../ui/text";
import { errorText, texts } from "./text";

/** Runs one action at a time and keeps its error. */
export function useAction() {
  const text = useText(texts);
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const run = async (action: () => Promise<unknown>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await action();
    } catch (reason) {
      setError(reason);
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return { busy, run, error: error === undefined ? undefined : errorText(text, error), clear: () => setError(undefined) };
}
