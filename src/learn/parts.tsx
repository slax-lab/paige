import { type ReactNode, useEffect, useState } from "react";
import type { CallError } from "../api";
import { useText } from "../ui/text";
import { texts } from "./text";

/** Shows the loading state or the failed state until the data is there. */
export function Loaded<T>(props: {
  from: { data?: T; error?: CallError; reload: () => void };
  children: (data: T) => ReactNode;
}) {
  const text = useText(texts);
  const { data, error, reload } = props.from;
  if (data !== undefined) return props.children(data);
  if (!error) return <p className="muted">{text.loading}</p>;
  return (
    <p className="learn-row" role="alert">
      <span className="error">{text.failed}</span>
      <button type="button" onClick={reload}>
        {text.tryAgain}
      </button>
    </p>
  );
}

/** A button that asks once more before it acts. */
export function ConfirmButton(props: { label: string; icon?: ReactNode; confirm: string; onConfirm: () => void }) {
  const [asked, setAsked] = useState(false);
  useEffect(() => {
    if (!asked) return;
    const timer = setTimeout(() => setAsked(false), 4000);
    return () => clearTimeout(timer);
  }, [asked]);
  return (
    <button
      type="button"
      aria-label={props.icon && !asked ? props.label : undefined}
      title={props.icon && !asked ? props.label : undefined}
      className={asked ? "learn-small danger" : "learn-small plain"}
      onBlur={() => setAsked(false)}
      onClick={() => (asked ? props.onConfirm() : setAsked(true))}
    >
      {asked ? props.confirm : props.icon ?? props.label}
    </button>
  );
}
