import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { Mark } from "./Mark";

export interface MenuItem {
  key: string;
  label: string;
  /** A short remark below the label, for example "Default". */
  note?: string;
  /** Not set for an action that is not a choice. */
  checked?: boolean;
  onSelect: () => void;
}

/** A button that opens a list with one choice. A line divides the groups. The list takes its place from the next positioned element around it. */
export function Menu(props: {
  /** What the menu is for. Screen readers read it before the value. */
  label: string;
  /** The text of the button. */
  value: string;
  groups: MenuItem[][];
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const items = () => [...(root.current?.querySelectorAll<HTMLButtonElement>("[role^=menuitem]") ?? [])];

  useEffect(() => {
    if (!open) return;
    const all = items();
    (all.find((item) => item.ariaChecked === "true") ?? all[0])?.focus({ preventScroll: true });
    // The button can be near the lower edge of a panel.
    root.current?.querySelector("[role=menu]")?.scrollIntoView?.({ block: "nearest" });
    document.activeElement?.scrollIntoView?.({ block: "nearest" });
    const away = (event: PointerEvent) => !root.current?.contains(event.target as Node) && setOpen(false);
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  const close = () => {
    setOpen(false);
    button.current?.focus();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (!open) return;
    if (event.key === "Tab") return setOpen(false);
    const all = items();
    const now = all.indexOf(document.activeElement as HTMLButtonElement);
    const next = { ArrowDown: now + 1, ArrowUp: now - 1, Home: 0, End: -1 }[event.key];
    if (next !== undefined) all.at(next % all.length)?.focus();
    else if (event.key === "Escape") close();
    else return;
    // These keys must not turn a page or close the panel around the menu.
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div className="menu" ref={root} onKeyDown={onKeyDown}>
      <button
        ref={button}
        type="button"
        className="menu-button"
        aria-label={`${props.label} ${props.value}`}
        title={props.label}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={props.disabled}
        onClick={() => setOpen(!open)}
      >
        <span className="menu-value">{props.value}</span>
        <Mark name="down" />
      </button>
      {open && (
        <div className="menu-list" role="menu" aria-label={props.label}>
          {props.groups
            .filter((group) => group.length)
            .map((group) => (
              <div key={group[0]?.key} role="group">
                {group.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    role={item.checked === undefined ? "menuitem" : "menuitemradio"}
                    aria-checked={item.checked}
                    onClick={() => {
                      close();
                      item.onSelect();
                    }}
                  >
                    <span>
                      {item.label}
                      {item.note && <span className="muted">{item.note}</span>}
                    </span>
                    {item.checked && <Mark name="check" />}
                  </button>
                ))}
              </div>
            ))}
        </div>
      )}
    </div>
  );
}
