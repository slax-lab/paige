import { type FormEvent, useState } from "react";
import { call } from "../api";
import type { Source } from "../commands";
import { Dialog, ignoreComposition } from "../ui/Dialog";
import { useText } from "../ui/text";
import { useAction } from "./dialogs";
import "./library.css";
import { errorText, texts } from "./text";

/** Adds or changes a catalog of the user. The settings page uses it. */
export function CatalogDialog(props: { source?: Source; onClose: () => void; onDelete?: () => void }) {
  const text = useText(texts);
  const { onClose } = props;
  const [source, setSource] = useState(props.source);
  const [name, setName] = useState(source?.name ?? "");
  const [url, setUrl] = useState(source?.url ?? "");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [forget, setForget] = useState(false);
  const [warning, setWarning] = useState<string>();
  const { busy, error, run } = useAction();

  const save = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      setWarning(undefined);
      // An empty field keeps the saved value.
      const login = forget ? { username: "", password: "" } : { username: username || undefined, password: password || undefined };
      const saved = await call("sources.save", { id: source?.id, name, url, ...login });
      setSource(saved);
      setUrl(saved.url);
      try {
        await call("sources.search", { sourceId: saved.id });
      } catch (reason) {
        setWarning(errorText(text, reason));
        return;
      }
      onClose();
    });
  };

  return (
    <Dialog title={props.source ? text.catalogEditTitle : text.catalogTitle} onClose={onClose}>
      <form onSubmit={save} onKeyDown={ignoreComposition}>
        {!props.source && <p className="muted">{text.catalogIntro}</p>}
        <label>
          {text.catalogUrl}
          <input
            value={url}
            inputMode="url"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="https://"
            onChange={(event) => setUrl(event.target.value)}
          />
        </label>
        <label>
          {text.catalogName}
          <input value={name} placeholder={text.catalogNameHint} onChange={(event) => setName(event.target.value)} />
        </label>
        <div className="library-login">
          <label>
            {text.username}
            <input
              value={username}
              disabled={forget}
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              placeholder={source?.hasPassword ? text.passwordKept : text.optional}
              onChange={(event) => setUsername(event.target.value)}
            />
          </label>
          <label>
            {text.password}
            <input
              type="password"
              value={password}
              disabled={forget}
              autoComplete="new-password"
              placeholder={source?.hasPassword ? text.passwordKept : text.optional}
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>
        </div>
        {source?.hasPassword && (
          <label className="library-checkbox">
            <input type="checkbox" checked={forget} onChange={(event) => setForget(event.target.checked)} />
            {text.forget}
          </label>
        )}
        <p className="small muted">{text.passwordNote}</p>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        {warning && (
          <p className="error" role="alert">
            {text.catalogSaved} {warning}
          </p>
        )}
        {busy && <p role="status">{text.checking}</p>}
        <div className="library-actions">
          {props.onDelete && (
            <button type="button" className="danger library-left" disabled={busy} onClick={props.onDelete}>
              {text.delete}
            </button>
          )}
          <button type="button" onClick={onClose}>
            {warning ? text.close : text.cancel}
          </button>
          <button type="submit" className="primary" disabled={busy || !url.trim()}>
            {text.save}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
