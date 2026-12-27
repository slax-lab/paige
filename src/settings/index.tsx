import { useState } from "react";
import { version } from "../../package.json";
import { call } from "../api";
import type { AppState, Source } from "../commands";
import { DeviceSettings } from "../devices";
import { AiSettings } from "../learn";
import { CatalogDialog } from "../library/CatalogDialog";
import { ConfirmDialog } from "../library/dialogs";
import { texts as libraryTexts } from "../library/text";
import { LogButton } from "../log";
import { setLanguage, useLanguage, useText } from "../ui/text";
import { setTheme, useTheme } from "../ui/theme";
import { useData } from "../ui/useData";
import { Licences } from "./Licences";
import "./settings.css";
import { Plugins } from "./Plugins";
import { texts } from "./text";
import { Update } from "./Update";

export function Settings({ state }: { state: AppState }) {
  return (
    <div className="settings">
      <DeviceSettings state={state} />
      <AiSettings />
      <Catalogs />
      <Plugins />
      <Appearance />
      <Background />
      <About />
    </div>
  );
}

function Choice<T extends string>(props: { label: string; value: T; options: Record<T, string>; onChange: (value: T) => void }) {
  return (
    <fieldset className="settings-choice">
      <legend className="settings-hidden">{props.label}</legend>
      {(Object.keys(props.options) as T[]).map((name) => (
        <label key={name}>
          <input
            type="radio"
            name={props.label}
            checked={name === props.value}
            onChange={() => props.onChange(name)}
          />
          {props.options[name]}
        </label>
      ))}
    </fieldset>
  );
}

function Appearance() {
  const text = useText(texts);
  const theme = useTheme();
  const language = useLanguage();
  return (
    <>
      <section>
        <h2>{text.appearance}</h2>
        <Choice label={text.appearance} value={theme} options={text.themes} onChange={setTheme} />
        {theme === "eink" && <p className="small muted">{text.themeNote.eink}</p>}
        <p className="small muted">{text.sepiaNote}</p>
      </section>
      <section>
        <h2>{text.language}</h2>
        <Choice label={text.language} value={language} options={text.languages} onChange={setLanguage} />
      </section>
    </>
  );
}

/** Only the app on a computer has this. In a browser and on a phone the command is unknown. */
export function Background() {
  const text = useText(texts);
  const { data, reload } = useData(() => call("shell.state"), []);
  const [failed, setFailed] = useState(false);
  if (!data) return null;
  const change = (name: "shell.setKeepRunning" | "shell.setStartAtLogin", on: boolean) =>
    call(name, { on })
      .then(
        () => setFailed(false),
        () => setFailed(true),
      )
      .then(reload);
  return (
    <section>
      <h2>{text.background}</h2>
      {data.canKeepRunning && (
        <>
          <label className="settings-check">
            <input type="checkbox" checked={data.keepRunning} onChange={(event) => void change("shell.setKeepRunning", event.target.checked)} />
            {text.keepRunning}
          </label>
          <p className="small muted">{text.keepRunningNote}</p>
        </>
      )}
      <label className="settings-check">
        <input type="checkbox" checked={data.startAtLogin} onChange={(event) => void change("shell.setStartAtLogin", event.target.checked)} />
        {text.startAtLogin}
      </label>
      <p className="small muted">{text.startAtLoginNote}</p>
      {failed && <p role="alert">{text.notSaved}</p>}
      <button type="button" onClick={() => void call("shell.quit")}>
        {text.quit}
      </button>
    </section>
  );
}

function Catalogs() {
  const text = useText(texts);
  const libraryText = useText(libraryTexts);
  const { data } = useData(() => call("sources.list"), ["source"]);
  const [open, setOpen] = useState<{ type: "edit" | "delete"; source?: Source }>();
  const close = () => setOpen(undefined);
  return (
    <section>
      <h2>{text.catalogs}</h2>
      <p className="small muted">{text.catalogsNote}</p>
      {data?.length === 0 && <p>{text.noCatalogs}</p>}
      {data && data.length > 0 && (
        <ul className="settings-list">
          {data.map((source) => (
            <li key={source.id}>
              <div>
                <strong>{source.name}</strong>
                <span className="small muted">{source.url}</span>
                {source.hasPassword && <span className="small muted">{text.withPassword}</span>}
              </div>
              <button type="button" aria-label={text.edit(source.name)} onClick={() => setOpen({ type: "edit", source })}>
                {text.editShort}
              </button>
              <button
                type="button"
                className="danger"
                aria-label={text.remove(source.name)}
                onClick={() => setOpen({ type: "delete", source })}
              >
                {text.removeShort}
              </button>
            </li>
          ))}
        </ul>
      )}
      <button type="button" onClick={() => setOpen({ type: "edit" })}>
        {text.addCatalog}
      </button>
      {open?.type === "edit" && <CatalogDialog source={open.source} onClose={close} />}
      {open?.type === "delete" && open.source && (
        <ConfirmDialog
          title={libraryText.deleteCatalogTitle(open.source.name)}
          action={text.removeShort}
          onClose={close}
          onConfirm={() => call("sources.delete", { id: open.source?.id ?? "" })}
        >
          <p>{libraryText.deleteCatalogText}</p>
        </ConfirmDialog>
      )}
    </section>
  );
}

function About() {
  const text = useText(texts);
  return (
    <section>
      <h2>{text.about}</h2>
      <p>
        <span className="settings-app">{text.app}</span> <span className="muted">{text.version(version)}</span>
      </p>
      <Update />
      <p className="small muted">{text.services}</p>
      <LogButton />
      <Licences />
    </section>
  );
}
