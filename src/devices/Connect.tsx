import { type FormEvent, useEffect, useState } from "react";
import { type CallError, call } from "../api";
import { Dialog, ignoreComposition } from "../ui/Dialog";
import { useText } from "../ui/text";
import { DIGITS, findCode, showCode } from "./code";
import { ErrorText } from "./fields";
import { errorText, texts } from "./text";
import { useAction } from "./useAction";

/** Shows a code for the other device, and takes the code of the other device. One of the two is enough. */
export function Connect({ onClose }: { onClose: () => void }) {
  const text = useText(texts);
  const [connected, setConnected] = useState<string>();
  if (connected !== undefined) {
    return (
      <Dialog title={text.connectedTitle} onClose={onClose}>
        <p role="status">{text.connected(connected)}</p>
        <div className="devices-actions">
          <button type="button" className="primary" onClick={onClose}>
            {text.done}
          </button>
        </div>
      </Dialog>
    );
  }
  return (
    <Dialog title={text.connect} onClose={onClose}>
      <p>{text.connectText}</p>
      <OwnCode onConnected={setConnected} />
      <OtherCode onConnected={setConnected} />
      <p className="small muted">{text.connectNote}</p>
      <div className="devices-actions">
        <button type="button" onClick={onClose}>
          {text.cancel}
        </button>
      </div>
    </Dialog>
  );
}

function OwnCode({ onConnected }: { onConnected: (name: string) => void }) {
  const text = useText(texts);
  const [code, setCode] = useState<string>();
  const [error, setError] = useState<CallError>();
  const [round, setRound] = useState(0);

  // A new round asks for a new code.
  useEffect(() => {
    let closed = false;
    setCode(undefined);
    setError(undefined);
    const show = async () => {
      setCode((await call("devices.showCode")).code);
      const { name } = await call("devices.waitForDevice");
      if (!closed) onConnected(name);
    };
    show().catch((reason) => !closed && setError(reason));
    return () => {
      closed = true;
      call("devices.hideCode").catch(() => {});
    };
  }, [round, onConnected]);

  return (
    <section className="devices-own-code">
      <h3>{text.ownCode}</h3>
      {error ? (
        <>
          <ErrorText>{errorText(text, error)}</ErrorText>
          <button type="button" onClick={() => setRound(round + 1)}>
            {text.newCode}
          </button>
        </>
      ) : (
        <>
          <output className="devices-code">{code ? showCode(code) : "···· ····"}</output>
          <p className="small muted">{text.ownCodeNote}</p>
        </>
      )}
    </section>
  );
}

function OtherCode({ onConnected }: { onConnected: (name: string) => void }) {
  const text = useText(texts);
  const [code, setCode] = useState("");
  const { busy, error, run, clear } = useAction();
  const join = (code: string) => run(async () => onConnected((await call("devices.join", { code })).name));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (code.length === DIGITS) void join(code);
  };
  return (
    <form onSubmit={submit} onKeyDown={ignoreComposition} noValidate>
      <label className="devices-field">
        {text.otherCode}
        <input
          className="devices-code"
          value={showCode(code)}
          onChange={(event) => {
            const next = findCode(event.target.value);
            setCode(next);
            clear();
            if (next.length === DIGITS && next !== code) void join(next);
          }}
          readOnly={busy}
          inputMode="numeric"
          autoComplete="off"
          spellCheck={false}
          placeholder="0000 0000"
        />
      </label>
      {busy && (
        <p className="small muted" role="status">
          {text.connecting}
        </p>
      )}
      <ErrorText>{error}</ErrorText>
      {error && (
        <button type="submit" disabled={busy || code.length < DIGITS}>
          {text.retry}
        </button>
      )}
    </form>
  );
}
