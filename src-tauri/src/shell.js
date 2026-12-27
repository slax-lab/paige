// Runs in the window before the interface. It connects the system to the `window` events of the interface:
// - `paige:open-files`, detail `File[]`: files from the file manager, a drop or a share.
// - `paige:volume`, detail "up" or "down": the volume keys of Android, only while the reader shows a page
//   and nothing is open over it. Then the reader sets `document.documentElement.dataset.reading = "true"`.
// - `paige:back`: the back button of Android. The interface calls `preventDefault()` when it closes something.
//   If not, the app goes to the background.
(() => {
  if (window !== window.top) return;
  const type = "paige:open-files";
  const { invoke, convertFileSrc } = window.__TAURI_INTERNALS__;

  // Files wait until a page listens. The page can be absent: at the start, before the sign-in, or while a book is open.
  let waiting = [];
  const listeners = new Set();
  const { addEventListener, removeEventListener } = window;

  function deliver() {
    if (listeners.size === 0 || waiting.length === 0) return;
    const detail = waiting;
    waiting = [];
    window.dispatchEvent(new CustomEvent(type, { detail }));
  }

  window.addEventListener = function (name, listener, options) {
    addEventListener.call(window, name, listener, options);
    if (name !== type) return;
    listeners.add(listener);
    setTimeout(deliver);
  };
  window.removeEventListener = function (name, listener, options) {
    removeEventListener.call(window, name, listener, options);
    if (name === type) listeners.delete(listener);
  };

  async function collect() {
    for (const { id, name } of await invoke("opened_files")) {
      const response = await fetch(convertFileSrc(`opened/${id}`, "paige"));
      // An unreadable file becomes an empty file, so the import reports the error to the user.
      const content = response.ok ? await response.blob() : new Blob();
      waiting.push(new File([content], name, { type: "application/epub+zip" }));
    }
    deliver();
  }

  // The shell sends this event when new files arrive.
  window.addEventListener("paige:opened", () => void collect());

  document.addEventListener("DOMContentLoaded", () => {
    void collect();
    const activity = window.PaigeActivity;
    if (!activity) return;
    const root = document.documentElement;
    const report = () => {
      const paper = getComputedStyle(root).getPropertyValue("--paper").trim();
      // Android cannot read the short form `#fff`.
      activity.update(root.dataset.reading === "true", paper.replace(/^#(.)(.)(.)$/, "#$1$1$2$2$3$3"));
    };
    new MutationObserver(report).observe(root, { attributeFilter: ["data-reading", "data-theme", "data-paper"] });
    window.addEventListener("load", report);
    // A long press selects text some time after this event, so the activity knows the place before the menu opens.
    const touch = ({ target }) => activity.touch(target instanceof Element && !!target.closest("[data-own-menu]"));
    window.addEventListener("pointerdown", touch, { capture: true });
  });
})();
