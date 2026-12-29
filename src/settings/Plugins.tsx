import { type ChangeEvent, useRef, useState } from "react";
import { type CallError, call } from "../api";
import type { Plugin } from "../commands";
import { ConfirmDialog } from "../library/dialogs";
import { texts as readerTexts } from "../reader/text";
import { Dialog } from "../ui/Dialog";
import { isPhone } from "../ui/device";
import { useLanguage, useText } from "../ui/text";
import { useData } from "../ui/useData";
import { texts } from "./text";

/** A plugin file is much smaller. The core has the exact limit. */
const MAX_FILE = 1024 * 1024;

/** The installed plugins. The user turns them on in a book. */
export function Plugins() {
  const text = useText(texts);
  const reader = useText(readerTexts);
  const language = useLanguage();
  const { data } = useData(() => call("plugins.list"), ["plugin"]);
  const input = useRef<HTMLInputElement>(null);
  const [chosen, setChosen] = useState<{ plugin: Plugin; file: string }>();
  const [removed, setRemoved] = useState<Plugin>();
  const [error, setError] = useState<string>();
  const report = ({ code, message }: CallError) =>
    setError(code === "badPlugin" ? text.badPlugin(message) : code === "tooManyPlugins" ? text.tooManyPlugins : text.pluginFailed);

  const choose = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // The same file must work again after a correction.
    event.target.value = "";
    if (!file) return;
    setError(undefined);
    if (file.size > MAX_FILE) return setError(text.badPlugin("json"));
    try {
      const content = await file.text();
      setChosen({ plugin: await call("plugins.check", { text: content }), file: content });
    } catch (reason) {
      report(reason as CallError);
    }
  };
  const install = async () => {
    if (!chosen) return;
    setChosen(undefined);
    await call("plugins.install", { text: chosen.file }).catch(report);
  };
  const authorOf = (plugin: Plugin) => (plugin.author ? text.pluginBy(plugin.author) : text.pluginNoAuthor);

  return (
    <div className="rows-group">
      <ul className="rows settings-list">
        {/* The translation is a part of the app, so the core does not list it. In a book, it has a switch next to the plugins. */}
        <li className="row">
          <div className="row-text">
            <strong>{reader.translation}</strong>
            <span className="small muted">{reader.plugin.translation}</span>
            <span className="small muted">{text.official}</span>
          </div>
        </li>
        {data?.map((plugin) => (
          <li className="row" key={plugin.id}>
            <div className="row-text">
              <strong>{plugin.name[language]}</strong>
              <span className="small muted">{plugin.description[language]}</span>
              <span className="small muted">{plugin.official ? text.official : authorOf(plugin)}</span>
            </div>
            {!plugin.official && (
              <button type="button" className="danger row-button" aria-label={text.remove(plugin.name[language])} onClick={() => setRemoved(plugin)}>
                {text.removeShort}
              </button>
            )}
          </li>
        ))}
        {!isPhone() && (
          <li>
            <input ref={input} type="file" accept=".json,application/json" hidden onChange={(event) => void choose(event)} />
            <button type="button" className="row row-action" onClick={() => input.current?.click()}>
              {text.installPlugin}
            </button>
          </li>
        )}
      </ul>
      <p className="rows-note">{isPhone() ? text.pluginsPhone : text.pluginsNote}</p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {chosen && (
        <Dialog title={text.pluginTitle(chosen.plugin.name[language])} onClose={() => setChosen(undefined)}>
          <div className="settings-plugin">
            <p>{chosen.plugin.description[language]}</p>
            <p className="small muted">
              {authorOf(chosen.plugin)} · {text.version(String(chosen.plugin.version))} · {chosen.plugin.id}
            </p>
            <p className="small muted">{text.pluginBooks(chosen.plugin.languages)}</p>
            {data?.some(({ id }) => id === chosen.plugin.id) && <p>{text.pluginReplaces}</p>}
            <p>{text.pluginSends}</p>
            <strong>{text.pluginTask}</strong>
            <pre className="small">{chosen.plugin.prompt}</pre>
          </div>
          <div className="library-actions">
            <button type="button" onClick={() => setChosen(undefined)}>
              {text.cancel}
            </button>
            <button type="button" className="primary" onClick={() => void install()}>
              {text.install}
            </button>
          </div>
        </Dialog>
      )}
      {removed && (
        <ConfirmDialog
          title={text.removePluginTitle(removed.name[language])}
          action={text.removeShort}
          onClose={() => setRemoved(undefined)}
          onConfirm={() => call("plugins.remove", { id: removed.id })}
        >
          <p>{text.removePluginText}</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
