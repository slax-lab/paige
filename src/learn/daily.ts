import { useEffect } from "react";
import { call, on } from "../api";
import { useLanguage } from "../ui/text";
import { useData } from "../ui/useData";

const CHECK = 30 * 60 * 1000;
/** A user who reads after midnight still has the same day. */
const DAY_START = 5 * 60 * 60 * 1000;

/** The local date of the user, such as `2026-01-31`. */
export function dayOf(time: number): string {
  const date = new Date(time - DAY_START);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/**
 * Starts the message of each day while the app is open. The core of a phone does nothing, and gets the message by sync.
 * Returns the number of new messages.
 */
export function useDaily(libraryId?: string): number {
  const language = useLanguage();
  const { data } = useData(
    async () => (libraryId ? call("ai.daily") : undefined),
    ["qa", "setting"],
    [libraryId],
  );
  useEffect(() => {
    if (!libraryId) return;
    let ready: string | undefined;
    let running = false;
    let again = false;
    let stopped = false;
    const check = async () => {
      // The user can choose an AI while a check runs. That check does not know it.
      again = true;
      if (running) return;
      running = true;
      while (again && !stopped) {
        again = false;
        const date = dayOf(Date.now());
        if (ready === date) break;
        try {
          if (await call("ai.startDaily", { date, language })) ready = date;
        } catch {
          // The log has the error. The next check tries again.
        }
      }
      running = false;
    };
    void check();
    const timer = setInterval(check, CHECK);
    window.addEventListener("focus", check);
    const stops = [
      on("ai.selected", () => void check()),
      on("records.changed", (event) => event.kinds.includes("setting") && void check()),
    ];
    return () => {
      stopped = true;
      clearInterval(timer);
      window.removeEventListener("focus", check);
      for (const stop of stops) stop();
    };
  }, [libraryId, language]);
  return data?.unread ?? 0;
}
