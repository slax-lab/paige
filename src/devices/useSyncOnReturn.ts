import { useEffect } from "react";
import { call } from "../api";

/** A phone stops the app in the background, so the first look after that needs the newest data. */
export function useSyncOnReturn() {
  useEffect(() => {
    const syncNow = () => {
      if (document.visibilityState === "visible") call("sync.now").catch(() => {});
    };
    document.addEventListener("visibilitychange", syncNow);
    return () => document.removeEventListener("visibilitychange", syncNow);
  }, []);
}
