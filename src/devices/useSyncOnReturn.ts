import { useEffect } from "react";
import { call } from "../api";
import { isEink, onTheme } from "../ui/theme";

/**
 * Tells the core what the user sees, so a phone can close its network and save energy.
 * After the app was in the background, the first look at it needs the newest data.
 */
export function useSyncOnReturn() {
  useEffect(() => {
    const show = () => {
      const screen = document.visibilityState === "hidden" ? "hidden" : isEink() ? "eink" : "normal";
      call("sync.screen", { screen }).catch(() => {});
    };
    const change = () => {
      show();
      if (document.visibilityState === "visible") call("sync.now").catch(() => {});
    };
    show();
    document.addEventListener("visibilitychange", change);
    const stop = onTheme(show);
    return () => {
      document.removeEventListener("visibilitychange", change);
      stop();
    };
  }, []);
}
