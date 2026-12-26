import { CallError, call } from "../api";

function send(error: boolean, text: string, at: string[] = []) {
  // A log that does not work must not disturb the user.
  call("log.report", { error, text, at }).catch(() => {});
}

/** The places of a stack, for example `index-a1b2.js:1:200`. The rest of a stack can contain other text. */
export function places(stack = ""): string[] {
  return stack.match(/[\w.-]+\.(?:js|mjs|ts|tsx):\d+:\d+/g)?.slice(0, 8) ?? [];
}

/** Writes an operation that the core does not see, for example a change of the page. No user content. */
export function reportStep(text: string) {
  send(false, text);
}

/** Writes an error of the interface. The core removes quoted values, addresses and paths from the text. */
export function reportError(error: unknown) {
  // The core wrote its own errors already.
  if (error instanceof CallError && error.code !== "unknown") return;
  if (error instanceof Error) send(true, `${error.name}: ${error.message}`, places(error.stack));
  else send(true, `an error of the type ${typeof error}`);
}

/** Writes the errors that no other code handles, and when the app comes to the front. */
export function watch() {
  window.addEventListener("error", (event) => reportError(event.error ?? new Error(event.message)));
  window.addEventListener("unhandledrejection", (event) => reportError(event.reason));
  document.addEventListener("visibilitychange", () => reportStep(`window ${document.visibilityState}`));
}
