import { type ReactNode, useEffect, useState } from "react";
import { type CallError, call, on } from "../api";
import type { AiSource, Commands } from "../commands";
import { useText } from "../ui/text";
import { useData } from "../ui/useData";
import { ApiFields } from "./ApiFields";
import { useRoute } from "./Ask";
import { ConfirmButton, Loaded } from "./parts";
import { CLAUDE, isApi, providerOf } from "./providers";
import { errorText, texts } from "./text";

type Sources = Commands["ai.sources"]["result"];
type Type = "claude" | "codex" | "agy" | "api" | "none";

const typeOf = (source?: AiSource): Type => (!source ? "none" : isApi(source) ? "api" : source.type);

/** Who answers, for the list of the settings. */
export function useAiSummary(): string | undefined {
  const text = useText(texts);
  const [data] = useRoute();
  if (!data) return;
  const { route, sources } = data;
  if (route.via !== "none") return route.name;
  return sources.computer || route.name ? text.aiNotSet : text.aiOffline;
}

/** A page of the settings: the AI source of this device. */
export function AiSettings() {
  const sources = useData(() => call("ai.sources"), []);
  // Another device can share a service or delete a key.
  useEffect(() => on("ai.selected", () => void sources.reload()), [sources.reload]);
  return (
    <>
      <Loaded from={sources}>
        {(data) => (
          <>
            {!data.computer && !data.selected && <Computer />}
            <SourceForm sources={data} onSaved={sources.reload} />
          </>
        )}
      </Loaded>
      <DailyChoice />
    </>
  );
}

/** On a phone without its own source: the computer that answers. */
function Computer() {
  const text = useText(texts);
  const [data] = useRoute();
  const route = data?.route;
  return (
    <div className="rows-group">
      <div className="rows">
        <p className="row">
          <span className="row-text">{text.aiComputer}</span>
          <span className="row-value">{route && (route.name ?? text.aiOffline)}</span>
        </p>
      </div>
      <p className="rows-note">{route?.via === "none" && route.name ? text.route.noSource(route.name) : text.aiPhone}</p>
    </div>
  );
}

/** The choice is for all devices of the user. */
function DailyChoice() {
  const text = useText(texts);
  const { data } = useData(() => call("ai.daily"), ["setting"]);
  const [error, setError] = useState<string>();
  if (!data) return null;
  const change = (on: boolean) => {
    setError(undefined);
    call("ai.setDaily", { on }).catch((reason: CallError) => setError(reason.code));
  };
  return (
    <div className="rows-group">
      <div className="rows">
        <label className="row">
          <span className="row-text">{text.dailyOn}</span>
          <input type="checkbox" className="switch" checked={data.on} onChange={(event) => change(event.target.checked)} />
        </label>
      </div>
      <p className="rows-note">{text.dailyNote}</p>
      {error && (
        <p className="error" role="alert">
          {errorText(text, error)}
        </p>
      )}
    </div>
  );
}

function SourceForm({ sources, onSaved }: { sources: Sources; onSaved: () => Promise<void> }) {
  const text = useText(texts);
  const { selected, computer } = sources;
  const [type, setType] = useState<Type>(typeOf(selected));
  const lastApi = selected && isApi(selected) ? selected : sources.recent.findLast(isApi);
  const [provider, setProvider] = useState(lastApi ? providerOf(lastApi) : CLAUDE);
  const [state, setState] = useState<{ status: "saved" | "testing" | "good" | "failed"; detail?: string }>();
  const busy = state?.status === "testing";

  const run = async (work: () => Promise<typeof state>) => {
    try {
      setState(await work());
      return true;
    } catch (reason) {
      setState({ status: "failed", detail: errorText(text, (reason as CallError).code) });
      return false;
    }
  };

  const save = (source: AiSource | null, key?: string) =>
    run(async () => {
      await call("ai.select", { source, key: key || undefined, share: !!source && isApi(source) });
      await onSaved();
      return { status: "saved" };
    });

  const deleteKey = (id: string) =>
    run(async () => {
      await call("ai.deleteKey", { id });
      await onSaved();
      return undefined;
    });

  const test = () => {
    setState({ status: "testing" });
    return run(async () => ({ status: "good", detail: text.testGood((await call("ai.test")).name) }));
  };

  /** A choice without more fields is saved at once. */
  const choose = (next: Type) => {
    setType(next);
    setState(undefined);
    if (next === "api") return;
    if (next === "none") return void save(null);
    // The model that the user chose for this program stays.
    void save(sources.recent.find((source) => source.type === next) ?? { type: next });
  };

  const option = (value: Type, label: string, note: string, available = true, fields?: ReactNode) => (
    <div className="learn-source">
      <label className="row">
        <span className="row-text">
          {label}
          <span className="small muted">{note}</span>
        </span>
        <input
          type="radio"
          name="learn-source"
          checked={type === value}
          disabled={busy || (!available && type !== value)}
          onChange={() => choose(value)}
        />
      </label>
      {type === value && fields}
    </div>
  );

  const same = selected && typeOf(selected) === type && (!isApi(selected) || providerOf(selected) === provider);

  return (
    // Enter in a field must not reload the page. The button in the fields saves.
    <form className="learn-ai" onSubmit={(event) => event.preventDefault()} autoComplete="off">
      <div className="rows-group" role="radiogroup" aria-label={text.aiChoose}>
        <h2 className="rows-title">{text.aiChoose}</h2>
        <div className="rows">
          {computer && (
            <>
              {option("claude", text.claude, sources.claude ? text.installed : text.missingClaude, sources.claude)}
              {option("codex", text.codex, sources.codex ? text.installed : text.missingCodex, sources.codex)}
              {option("agy", text.agy, sources.agy ? text.installed : text.missingAgy, sources.agy)}
            </>
          )}
          {option(
            "api",
            text.api,
            computer ? text.apiNote : text.apiNotePhone,
            true,
            <ApiFields
              sources={sources}
              provider={provider}
              onProvider={(id) => {
                setProvider(id);
                setState(undefined);
              }}
              busy={busy}
              onSave={save}
            />,
          )}
          {computer ? option("none", text.aiNone, text.aiNoneNote) : option("none", text.aiMyComputer, text.aiMyComputerNote)}
        </div>
        <p className="rows-note">{computer ? text.aiNote : text.aiNotePhone}</p>
        {same && (
          <div className="rows learn-ai-test">
            <button type="button" className="row row-action" disabled={busy} onClick={() => void test()}>
              {text.test}
            </button>
          </div>
        )}
        <p role="status" className={state?.status === "failed" ? "rows-note error" : "rows-note"}>
          {state?.status === "testing" ? text.testing : state?.status === "saved" ? text.saved : state?.detail}
        </p>
      </div>
      {sources.keys.length > 0 && (
        <div className="rows-group">
          <h2 className="rows-title">{text.keys}</h2>
          <ul className="rows" aria-label={text.keys}>
            {sources.keys.map(({ id, name }) => (
              <li className="row" key={id}>
                <span className="row-text">{name}</span>
                <ConfirmButton label={text.remove} confirm={text.removeConfirm} onConfirm={() => void deleteKey(id)} />
              </li>
            ))}
          </ul>
          <p className="rows-note">{text.keysNote}</p>
        </div>
      )}
    </form>
  );
}
