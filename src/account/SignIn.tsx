import { type FormEvent, useState } from "react";
import { type CallError, call } from "../api";
import { LogButton } from "../log";
import { ignoreComposition } from "../ui/Dialog";
import { useText } from "../ui/text";
import { wasSignedOutElsewhere } from "./end";
import { CodeInput, ErrorText, Resend } from "./fields";
import { texts } from "./text";
import { useAction } from "./useAction";

export function SignIn() {
  const text = useText(texts);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  /** `early` means that the last code is still good, so the server did not send a new one. */
  const [sent, setSent] = useState<{ at: number; early: boolean }>();
  const [ended] = useState(wasSignedOutElsewhere);
  const { busy, error, run, clear } = useAction();

  const requestCode = () =>
    run(async () => {
      let early = false;
      try {
        await call("account.requestCode", { email });
      } catch (reason) {
        early = (reason as CallError).code === "tooSoon";
        if (!early) throw reason;
      }
      setCode("");
      setSent({ at: Date.now(), early });
    });
  // The event `account.changed` opens the app after this.
  const signIn = (code: string) => run(() => call("account.signIn", { email, code }));

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void (sent ? signIn(code) : requestCode());
  };

  return (
    <main className="account-page">
      <div className="account-card">
        <p className="account-brand">{text.brand}</p>
        {ended && !sent && <p className="account-note">{text.ended}</p>}
        <h1>{sent ? text.codeTitle : text.signInTitle}</h1>
        <form onSubmit={submit} onKeyDown={ignoreComposition} noValidate>
          {sent ? (
            <>
              <p>{sent.early ? text.codeSentBefore(email) : text.codeSent(email)}</p>
              <CodeInput
                value={code}
                onChange={(next) => {
                  setCode(next);
                  clear();
                  if (next.length === 6 && next !== code) void signIn(next);
                }}
              />
              <ErrorText>{error}</ErrorText>
              <button type="submit" className="primary" disabled={busy || code.length < 6}>
                {busy ? text.wait : text.signIn}
              </button>
              <div className="account-row">
                <Resend sentAt={sent.at} busy={busy} onSend={requestCode} />
                <button
                  type="button"
                  className="plain"
                  disabled={busy}
                  onClick={() => {
                    setSent(undefined);
                    clear();
                  }}
                >
                  {text.otherEmail}
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="muted">{text.signInText}</p>
              <label className="account-field">
                {text.email}
                <input
                  type="email"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  autoComplete="email"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="name@example.com"
                />
              </label>
              <ErrorText>{error}</ErrorText>
              <button type="submit" className="primary" disabled={busy || !email.trim()}>
                {busy ? text.wait : text.sendCode}
              </button>
            </>
          )}
        </form>
        {!sent && <Server />}
        <div className="account-row small">
          <LogButton plain />
        </div>
      </div>
    </main>
  );
}

/** The address of a test server. */
function Server() {
  const text = useText(texts);
  const [url, setUrl] = useState("");
  const [saved, setSaved] = useState(false);
  const { busy, error, run } = useAction();
  const load = () => run(async () => setUrl((await call("account.server", {})).url));
  const save = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      setUrl((await call("account.server", { url })).url);
      setSaved(true);
    });
  };
  return (
    <details className="account-server small" onToggle={(event) => event.currentTarget.open && void load()}>
      <summary className="muted">{text.server}</summary>
      <form onSubmit={save} onKeyDown={ignoreComposition} noValidate>
        <label className="account-field">
          {text.serverAddress}
          <input
            type="url"
            value={url}
            onChange={(event) => {
              setUrl(event.target.value);
              setSaved(false);
            }}
            autoCapitalize="none"
            spellCheck={false}
          />
        </label>
        <p className="muted">{text.serverNote}</p>
        <ErrorText>{error}</ErrorText>
        <div className="account-row">
          <button type="submit" disabled={busy}>
            {text.save}
          </button>
          {saved && <span role="status">{text.saved}</span>}
        </div>
      </form>
    </details>
  );
}
