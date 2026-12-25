import { useEffect, useState } from "react";
import { useText } from "../ui/text";
import { findCode } from "./code";
import { texts } from "./text";

/** The server sends the next code only after this time. */
const PAUSE = 60;

export function ErrorText({ children }: { children?: string }) {
  if (!children) return null;
  return (
    <p className="error" role="alert">
      {children}
    </p>
  );
}

export function CodeInput({ value, onChange }: { value: string; onChange: (code: string) => void }) {
  const text = useText(texts);
  return (
    <label className="account-field">
      {text.code}
      <input
        className="account-code"
        value={value}
        onChange={(event) => onChange(findCode(event.target.value))}
        inputMode="numeric"
        autoComplete="one-time-code"
        placeholder="000000"
        spellCheck={false}
        // The user asked for the code a moment ago, so this field is the next step.
        autoFocus
      />
    </label>
  );
}

/** Sends the code again. It waits for the pause of the server. */
export function Resend({ sentAt, busy, onSend }: { sentAt: number; busy: boolean; onSend: () => void }) {
  const text = useText(texts);
  const [now, setNow] = useState(Date.now);
  const left = Math.min(PAUSE, Math.ceil(PAUSE - (now - sentAt) / 1000));
  const waiting = left > 0;
  useEffect(() => {
    setNow(Date.now());
    if (!waiting) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [sentAt, waiting]);
  return (
    <button type="button" className="plain" disabled={busy || waiting} onClick={onSend}>
      {waiting ? text.resendIn(left) : text.resend}
    </button>
  );
}
