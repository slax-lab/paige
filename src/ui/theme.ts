import { useSyncExternalStore } from "react";

export type Theme = "system" | "light" | "dark" | "eink";

const names: Theme[] = ["system", "light", "dark", "eink"];
const saved = localStorage.getItem("theme") as Theme;
let theme: Theme = names.includes(saved) ? saved : "system";
const listeners = new Set<() => void>();
// The test environment has no matchMedia.
const systemDark = window.matchMedia?.("(prefers-color-scheme: dark)");

function show() {
  document.documentElement.dataset.theme = theme === "system" ? (systemDark?.matches ? "dark" : "light") : theme;
}

show();
systemDark?.addEventListener("change", show);

export function getTheme(): Theme {
  return theme;
}

/** The theme stays on this device, because an e-ink device needs its own. */
export function setTheme(next: Theme) {
  theme = next;
  localStorage.setItem("theme", next);
  show();
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTheme(): Theme {
  return useSyncExternalStore(subscribe, getTheme);
}
