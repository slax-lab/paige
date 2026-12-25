import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef } from "react";

/** A modal dialog of the browser. It keeps the focus inside, and Escape closes it. */
export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();

  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) {
      element.showModal();
      // On a phone, a focus on the first field opens the keyboard over the dialog.
      if (window.matchMedia("(pointer: coarse)").matches) element.focus();
    }
    return () => element?.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      className="dialog"
      tabIndex={-1}
      aria-labelledby={id}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <h2 id={id}>{title}</h2>
      {children}
    </dialog>
  );
}

/** Closes the dialog on the top in the same way as Escape. Returns `false` if no dialog is open. */
export function closeTopDialog(): boolean {
  const dialog =
    document.activeElement?.closest<HTMLDialogElement>("dialog[open]") ??
    [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].at(-1);
  if (!dialog) return false;
  if (dialog.dispatchEvent(new Event("cancel", { cancelable: true }))) dialog.close();
  return true;
}

/** Enter selects a word of an input method. It must not send the form. Safari reports this only with the key code 229. */
export function ignoreComposition(event: KeyboardEvent) {
  if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
}
