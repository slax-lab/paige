import { type ReactNode, useEffect, useState } from "react";
import { type CallError, call, on } from "../api";
import type { AiSource, Commands } from "../commands";
import { Mark } from "../ui/Mark";
import { useText } from "../ui/text";
import { useData } from "../ui/useData";
import { ApiFields } from "./ApiFields";
import { useRoute } from "./Ask";
import { saveInSettings } from "./choice";
import { ConfirmButton, Loaded } from "./parts";
import { apiName, CLAUDE, isApi, providerOf } from "./providers";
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
        {(data) => <SourceForm sources={data} onSaved={sources.reload} />}
      </Loaded>
      <DailyChoice />
    </>
  );
}

/** On a phone: who answers now. */
function Now({ selected }: { selected?: AiSource }) {
  const text = useText(texts);
  const [data] = useRoute();
  if (!data) return null;
  const { via, name } = data.route;
  if (via === "local") return isApi(selected) ? text.aiNow(apiName(selected)) : null;
  if (via === "computer") return text.route.computer(name ?? "");
  return name ? text.route.noSource(name) : text.aiNobody;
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
  /** On a phone, the fields of the API are open. */
  const [open, setOpen] = useState(false);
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
      await saveInSettings(() => call("ai.select", { source, key: key || undefined, share: !!source && isApi(source) }));
      await onSaved();
      return { status: "saved" };
    });

  const computerFirst = () =>
    run(async () => {
      await saveInSettings(() => call("ai.computerFirst"));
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

  const option = (value: Type, label: string, note: string | undefined, available = true, fields?: ReactNode) => (
    <div className="learn-source">
      <label className="row">
        <span className="row-text">
          {label}
          {note && <span className="small muted">{note}</span>}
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

  const fields = (
    <ApiFields
      sources={sources}
      provider={provider}
      onProvider={(id) => {
        setProvider(id);
        setState(undefined);
      }}
      busy={busy}
      onSave={save}
    />
  );

  // A phone has no choice of a type.
  const same = selected && (!computer || typeOf(selected) === type) && (!isApi(selected) || providerOf(selected) === provider);

  return (
    // Enter in a field must not reload the page. The button in the fields saves.
    <form className="learn-ai" onSubmit={(event) => event.preventDefault()} autoComplete="off">
      <div className="rows-group" role={computer ? "radiogroup" : "group"} aria-label={text.aiChoose}>
        <h2 className="rows-title">{text.aiChoose}</h2>
        {computer ? (
          <div className="rows">
            {option("claude", text.claude, sources.claude ? undefined : text.missingClaude, sources.claude)}
            {option("codex", text.codex, sources.codex ? undefined : text.missingCodex, sources.codex)}
            {option("agy", text.agy, sources.agy ? undefined : text.missingAgy, sources.agy)}
            {option("api", text.api, text.apiNote, true, fields)}
            {option("none", text.aiNone, text.aiNoneNote)}
          </div>
        ) : (
          <ol className="rows learn-order">
            <li className="row">
              <span className="row-text">
                {text.aiFirst}
                <span className="small muted">{sources.phoneFirst ? text.aiFirstOff : text.aiFirstNote}</span>
              </span>
            </li>
            <li>
              <button type="button" className="row" aria-expanded={open} onClick={() => setOpen(!open)}>
                <span className="row-text">
                  {text.aiSecond}
                  <span className="small muted">{sources.phoneFirst ? text.aiSecondOn : text.aiSecondNote}</span>
                </span>
                <span className="row-value">{isApi(selected) ? apiName(selected) : lastApi ? text.aiNotSet : text.aiNoApi}</span>
                <span className="row-next">
                  <Mark name="next" size={16} />
                </span>
              </button>
              {open && fields}
            </li>
          </ol>
        )}
        {!computer && (
          <p className="rows-note">
            <Now selected={selected} />
          </p>
        )}
        <p className="rows-note">{computer ? text.aiNote : text.aiNotePhone}</p>
        {(same || (!computer && selected)) && (
          <div className="rows learn-ai-test">
            {same && (
              <button type="button" className="row row-action" disabled={busy} onClick={() => void test()}>
                {computer ? text.test : text.testApi}
              </button>
            )}
            {sources.phoneFirst && (
              <button type="button" className="row row-action" disabled={busy} onClick={() => void computerFirst()}>
                {text.aiComputerFirst}
              </button>
            )}
            {!computer && (
              <button type="button" className="row row-action" disabled={busy} onClick={() => void save(null)}>
                {text.aiStopApi}
              </button>
            )}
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
