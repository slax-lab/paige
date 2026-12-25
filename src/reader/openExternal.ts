import { invoke, isTauri } from "@tauri-apps/api/core";

/** Opens a web address in the browser of the system. The app shell provides the opener plugin. */
export async function openExternal(address: string) {
  if (isTauri()) await invoke("plugin:opener|open_url", { url: new URL(address).href });
  else window.open(address, "_blank", "noopener,noreferrer");
}
