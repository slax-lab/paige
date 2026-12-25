import { useSyncExternalStore } from "react";

export type Language = "zh" | "en";

const saved = localStorage.getItem("language");
let language: Language = saved === "zh" || saved === "en" ? saved : navigator.language.startsWith("zh") ? "zh" : "en";
const listeners = new Set<() => void>();

export function setLanguage(next: Language) {
  language = next;
  localStorage.setItem("language", next);
  document.documentElement.lang = next === "zh" ? "zh-CN" : "en";
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useLanguage(): Language {
  return useSyncExternalStore(subscribe, () => language);
}

/** Selects the text of the current language. Each module keeps its texts in its own `text.ts`. */
export function useText<T>(texts: { zh: T; en: NoInfer<T> }): T {
  return texts[useLanguage()];
}
