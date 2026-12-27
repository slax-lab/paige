import { isTauri } from "@tauri-apps/api/core";
import { type CallError, call } from "../api";

/** MainActivity.kt adds this object on Android. */
declare global {
  interface Window {
    PaigeActivity?: {
      shareText(name: string, text: string): void;
      /** Removes the ghost of the last page from a BOOX screen. Other devices do nothing. */
      refreshScreen(): void;
      /** `true` on a BOOX device. */
      isEink?(): boolean;
      /** A short vibration for selected text. `press` is the stronger one of a long press. */
      feel?(press: boolean): void;
      /** The back gesture of the system does not start near these heights of the page, in CSS pixels. */
      keepEdges?(first: number, second: number): void;
    };
  }
}

const two = (value: number) => String(value).padStart(2, "0");

export function fileName(now: Date): string {
  const day = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}`;
  return `${day}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}-paige-log.txt`;
}

/** Saves the text on a computer, or opens the share sheet of a phone. Returns `true` if it saved a file. */
export async function shareLog(text: string): Promise<boolean> {
  const name = fileName(new Date());
  if (window.PaigeActivity) {
    window.PaigeActivity.shareText(name, text);
    return false;
  }
  const file = new File([text], name, { type: "text/plain" });
  if (!isTauri()) {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(file);
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
    return true;
  }
  try {
    await call("shell.saveLog", { name, text });
    return true;
  } catch (error) {
    // Only a computer has this command.
    if ((error as CallError).code !== "unknownCommand") throw error;
  }
  try {
    await navigator.share({ files: [file] });
  } catch (error) {
    // The user closed the share sheet.
    if ((error as Error).name !== "AbortError") throw error;
  }
  return false;
}
