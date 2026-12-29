import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { version } from "../../package.json";
import { call } from "../api";
import type { AppState, Source } from "../commands";
import { type Devices, DeviceSettings, useDevices, useDeviceSummary } from "../devices";
import { AiSettings, useAiSummary } from "../learn";
import { CatalogDialog } from "../library/CatalogDialog";
import { ConfirmDialog } from "../library/dialogs";
import { texts as libraryTexts } from "../library/text";
import { LogButton } from "../log";
import { Mark } from "../ui/Mark";
import { setLanguage, useLanguage, useText } from "../ui/text";
import { setTheme, useTheme } from "../ui/theme";
import { useData } from "../ui/useData";
import { providers } from "../voice/text";
import { Licences } from "./Licences";
import "./settings.css";
import { Plugins } from "./Plugins";
import { texts } from "./text";
import { Update, useUpdate } from "./Update";
import { Voice } from "./Voice";

const sections = ["devices", "ai", "voice", "catalogs", "plugins", "look", "background", "about"] as const;
export type Section = (typeof sections)[number];
const groups: Section[][] = [["devices", "ai", "voice"], ["catalogs", "plugins"], ["look", "background", "about"]];

/** The list and a page fit side by side. A narrower window shows one of them. */
const wide = globalThis.matchMedia?.("(min-width: 960px)");
export const isWide = () => wide?.matches ?? false;

function useWide() {
  return useSyncExternalStore((listener) => {
    wide?.addEventListener("change", listener);
    return () => wide?.removeEventListener("change", listener);
  }, isWide);
}

export function Settings(props: { state: AppState; section?: Section; onSection: (section?: Section) => void }) {
  const { state, onSection } = props;
  const text = useText(texts);
  const isWideNow = useWide();
  const section = props.section ?? (isWideNow ? "devices" : undefined);
  const devices = useDevices();
  const voice = useData(() => call("ai.voice"), []);
  const speech = voice.data;
  const names = useText(providers);
  const voiceSummary = speech && (!speech.enabled ? text.offVoice : speech.hasKey ? names[speech.provider] : text.noVoiceKey);
  // Only the app on a computer has the shell. The list needs this at once when the user comes back to it.
  const hasShell = !!useData(() => call("shell.state"), []).data;
  const removed = state.status === "open" && state.removed;
  const menu = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);

  // The first page stays open when the window gets narrow, for example with a code for another device.
  useEffect(() => {
    if (isWideNow && !props.section) onSection("devices");
  }, [isWideNow, props.section, onSection]);

  // The page and the list replace each other, so the focus moves with them.
  const last = useRef(section);
  useLayoutEffect(() => {
    const from = last.current;
    last.current = section;
    if (from === section) return;
    (title.current ?? menu.current)?.closest("main")?.scrollTo(0, 0);
    if (isWideNow) return;
    const target = section ? title.current : menu.current?.querySelector<HTMLElement>(`[data-section="${from}"]`);
    target?.focus({ preventScroll: true });
  }, [section, isWideNow]);

  return (
    <div className={isWideNow ? "settings settings-wide" : "settings"}>
      {(isWideNow || !section) && (
        <div className="settings-menu" ref={menu}>
          {!isWideNow && <h1>{text.title}</h1>}
          <Menu voice={voiceSummary} devices={devices} hasShell={hasShell} removed={removed} section={section} onSection={onSection} />
        </div>
      )}
      {section && (
        <div className="settings-page" key={section}>
          <div>
            {!isWideNow && (
              <button type="button" className="plain settings-back" onClick={() => onSection(undefined)}>
                <Mark name="back" size={18} />
                {text.back}
              </button>
            )}
            <h1 ref={title} tabIndex={-1}>
              {text.sections[section]}
            </h1>
          </div>
          {section === "devices" && <DeviceSettings from={devices} removed={removed} />}
          {section === "ai" && <AiSettings />}
          {section === "voice" && <Voice from={voice} />}
          {section === "catalogs" && <Catalogs />}
          {section === "plugins" && <Plugins />}
          {section === "look" && <Look />}
          {section === "background" && <Background />}
          {section === "about" && <About />}
        </div>
      )}
    </div>
  );
}

/** The list of the pages. Each row says the current state. */
function Menu(props: {
  voice?: string;
  devices: Devices;
  hasShell: boolean;
  removed: boolean;
  section?: Section;
  onSection: (section: Section) => void;
}) {
  const text = useText(texts);
  const theme = useTheme();
  const deviceState = useDeviceSummary(props.devices, props.removed);
  const ai = useAiSummary();
  const catalogs = useData(() => call("sources.list"), ["source"]).data;
  const plugins = useData(() => call("plugins.list"), ["plugin"]).data;
  const update = useUpdate();
  const values: Partial<Record<Section, string>> = {
    devices: deviceState?.text,
    ai,
    voice: props.voice,
    catalogs: catalogs && text.count(catalogs.length),
    // The page also lists the translation, which is not a plugin file.
    plugins: plugins && text.count(plugins.length + 1),
    look: text.themes[theme],
    about: update ? text.hasUpdate : version,
  };
  return groups.map((group) => (
    <div className="rows" key={group[0]}>
      {group
        .filter((name) => name !== "background" || props.hasShell)
        .map((name) => (
          <button
            type="button"
            className="row"
            key={name}
            data-section={name}
            aria-current={name === props.section ? "true" : undefined}
            onClick={() => props.onSection(name)}
          >
            <span className="row-text">{text.sections[name]}</span>
            <span className={name === "devices" && deviceState?.failed ? "row-value error" : "row-value"}>{values[name]}</span>
            <span className="row-next">
              <Mark name="next" size={16} />
            </span>
          </button>
        ))}
    </div>
  ));
}

function Choice<T extends string>(props: {
  label: string;
  value: T;
  options: Record<T, string>;
  notes?: Partial<Record<T, string>>;
  onChange: (value: T) => void;
}) {
  return (
    <div className="rows-group" role="radiogroup" aria-label={props.label}>
      <h2 className="rows-title">{props.label}</h2>
      <div className="rows">
        {(Object.keys(props.options) as T[]).map((name) => (
          <label className="row" key={name}>
            <span className="row-text">
              {props.options[name]}
              {props.notes?.[name] && <span className="small muted">{props.notes[name]}</span>}
            </span>
            <input type="radio" name={props.label} checked={name === props.value} onChange={() => props.onChange(name)} />
          </label>
        ))}
      </div>
    </div>
  );
}

function Look() {
  const text = useText(texts);
  const theme = useTheme();
  const language = useLanguage();
  return (
    <>
      <div className="rows-group">
        <Choice label={text.appearance} value={theme} options={text.themes} notes={text.themeNote} onChange={setTheme} />
        <p className="rows-note">{text.sepiaNote}</p>
      </div>
      <Choice label={text.language} value={language} options={text.languages} onChange={setLanguage} />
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
    <>
      {data.canKeepRunning && (
        <div className="rows-group">
          <div className="rows">
            <label className="row settings-check">
              <span className="row-text">{text.keepRunning}</span>
              <input
                type="checkbox"
                className="switch"
                checked={data.keepRunning}
                onChange={(event) => void change("shell.setKeepRunning", event.target.checked)}
              />
            </label>
          </div>
          <p className="rows-note">{text.keepRunningNote}</p>
        </div>
      )}
      <div className="rows-group">
        <div className="rows">
          <label className="row settings-check">
            <span className="row-text">{text.startAtLogin}</span>
            <input
              type="checkbox"
              className="switch"
              checked={data.startAtLogin}
              onChange={(event) => void change("shell.setStartAtLogin", event.target.checked)}
            />
          </label>
        </div>
        <p className="rows-note">{text.startAtLoginNote}</p>
      </div>
      {failed && (
        <p className="error" role="alert">
          {text.notSaved}
        </p>
      )}
      <div className="rows">
        <button type="button" className="row" onClick={() => void call("shell.quit")}>
          {text.quit}
        </button>
      </div>
    </>
  );
}

function Catalogs() {
  const text = useText(texts);
  const libraryText = useText(libraryTexts);
  const { data } = useData(() => call("sources.list"), ["source"]);
  const [open, setOpen] = useState<{ type: "edit" | "delete"; source?: Source }>();
  const close = () => setOpen(undefined);
  return (
    <div className="rows-group">
      <ul className="rows settings-list">
        {data?.length === 0 && <li className="row muted">{text.noCatalogs}</li>}
        {data?.map((source) => (
          <li key={source.id}>
            <button type="button" className="row" aria-label={text.edit(source.name)} onClick={() => setOpen({ type: "edit", source })}>
              <span className="row-text">
                <strong>{source.name}</strong>
                <span className="small muted">{source.url}</span>
                {source.hasPassword && <span className="small muted">{text.withPassword}</span>}
              </span>
              <span className="row-next">
                <Mark name="next" size={16} />
              </span>
            </button>
          </li>
        ))}
        <li>
          <button type="button" className="row row-action" onClick={() => setOpen({ type: "edit" })}>
            {text.addCatalog}
          </button>
        </li>
      </ul>
      <p className="rows-note">{text.catalogsNote}</p>
      {open?.type === "edit" && (
        <CatalogDialog
          source={open.source}
          onClose={close}
          onDelete={open.source && (() => setOpen({ type: "delete", source: open.source }))}
        />
      )}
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
    </div>
  );
}

function About() {
  const text = useText(texts);
  return (
    <>
      <Update />
      <div className="rows-group">
        <div className="rows">
          <p className="row">
            <span className="row-text settings-app">{text.app}</span>
            <span className="row-value">{text.version(version)}</span>
          </p>
          <LogButton className="row" />
          <Licences />
        </div>
        <p className="rows-note">{text.services}</p>
      </div>
    </>
  );
}
