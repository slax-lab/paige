import { useSyncExternalStore } from "react";

/** The theme of the whole app. It stays on this device. `system` follows the settings of the system. */
export type Theme = "system" | "light" | "dark" | "eink";

const themes: readonly string[] = ["system", "light", "dark", "eink"];
const listeners = new Set<() => void>();
const saved = localStorage.getItem("theme");
let theme: Theme = saved && themes.includes(saved) ? (saved as Theme) : "system";

const dark = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
const monochrome = globalThis.matchMedia?.("(monochrome)");

function apply() {
  const system = monochrome?.matches ? "eink" : dark?.matches ? "dark" : "light";
  const next = theme === "system" ? system : theme;
  if (next === "light") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = next;
  for (const listener of listeners) listener();
}

export function setTheme(next: Theme) {
  theme = next;
  localStorage.setItem("theme", next);
  apply();
}

/** `true` on electronic paper, also if the user selected another theme there. */
export function isEink(): boolean {
  return document.documentElement.dataset.theme === "eink" || window.PaigeActivity?.isEink?.() === true;
}

export function onTheme(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTheme(): Theme {
  return useSyncExternalStore(onTheme, () => theme);
}

dark?.addEventListener("change", apply);
monochrome?.addEventListener("change", apply);
apply();
