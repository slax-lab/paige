import { Component, type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { call } from "../api";
import type { Commands } from "../commands";
import { Dialog } from "../ui/Dialog";
import { useText } from "../ui/text";
import { readLines } from "./lines";
import "./log.css";
import { reportError } from "./report";
import { shareLog } from "./share";
import { texts } from "./text";

/** Opens the log. This also works without an account. */
export function LogButton({ plain }: { plain?: boolean }) {
  const text = useText(texts);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={plain ? "plain" : undefined} onClick={() => setOpen(true)}>
        {text.open}
      </button>
      {open && <LogDialog onClose={() => setOpen(false)} />}
    </>
  );
}

function LogDialog({ onClose }: { onClose: () => void }) {
  const text = useText(texts);
  const [log, setLog] = useState<Commands["log.read"]["result"]>();
  const [onlyErrors, setOnlyErrors] = useState(false);
  const [state, setState] = useState<"notRead" | "sharing" | "saved" | "notShared">();
  const lines = useMemo(() => readLines(log?.lines ?? "", onlyErrors), [log, onlyErrors]);

  const load = useCallback(() => {
    setState(undefined);
    call("log.read", { agent: navigator.userAgent }).then(setLog, () => setState("notRead"));
  }, []);
  useEffect(load, [load]);

  const share = async () => {
    if (!log) return;
    setState("sharing");
    try {
      setState((await shareLog(log.about + log.lines)) ? "saved" : undefined);
    } catch (error) {
      reportError(error);
      setState("notShared");
    }
  };

  return (
    <Dialog title={text.title} onClose={onClose}>
      <p className="small muted">{text.note}</p>
      {log && (
        <>
          <label className="log-filter">
            <input type="checkbox" checked={onlyErrors} onChange={(event) => setOnlyErrors(event.target.checked)} />
            {text.onlyErrors}
          </label>
          {lines.length > 0 ? (
            <>
              {/* The focus lets the keyboard scroll the list. */}
              <ol className="log-lines small" aria-label={text.lines} tabIndex={0}>
                {lines.map((line) => (
                  <li key={line.id} className={line.error ? "log-error" : undefined}>
                    <time>{line.time}</time> {line.text}
                  </li>
                ))}
              </ol>
              <p className="small muted">{text.latest(lines.length)}</p>
            </>
          ) : (
            <p>{onlyErrors ? text.noErrors : text.empty}</p>
          )}
        </>
      )}
      {!log && state !== "notRead" && <p className="muted">{text.loading}</p>}
      {state === "saved" && <p role="status">{text.saved}</p>}
      {(state === "notRead" || state === "notShared") && (
        <p className="error" role="alert">
          {text[state]}
        </p>
      )}
      <div className="log-actions">
        <button type="button" onClick={onClose}>
          {text.close}
        </button>
        {state === "notRead" ? (
          <button type="button" className="primary" onClick={load}>
            {text.retry}
          </button>
        ) : (
          <button type="button" className="primary" disabled={!log || state === "sharing"} onClick={() => void share()}>
            {text.share}
          </button>
        )}
      </div>
    </Dialog>
  );
}

/** Without this, an error while React draws a page leaves an empty window. */
export class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    reportError(error);
  }

  render() {
    return this.state.failed ? <Crash /> : this.props.children;
  }
}

function Crash() {
  const text = useText(texts);
  return (
    <main className="log-crash">
      <h1>{text.crashTitle}</h1>
      <p>{text.crashText}</p>
      <div className="log-actions">
        <button type="button" className="primary" onClick={() => location.reload()}>
          {text.reload}
        </button>
        <LogButton />
      </div>
    </main>
  );
}
