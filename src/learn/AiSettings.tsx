import { type FormEvent, type ReactNode, useState } from "react";
import { type CallError, call } from "../api";
import type { AiSource, Commands } from "../commands";
import { useText } from "../ui/text";
import { useData } from "../ui/useData";
import { ConfirmButton, Loaded } from "./parts";
import { errorText, texts } from "./text";

type Sources = Commands["ai.sources"]["result"];
type Type = AiSource["type"] | "none";

/** A section of the settings page: the AI source of this computer. */
export function AiSettings() {
  const text = useText(texts);
  const sources = useData(() => call("ai.sources"), []);
  return (
    <section className="learn-ai">
      <h2>{text.aiTitle}</h2>
      <Loaded from={sources}>
        {(data) =>
          data.computer ? (
            <SourceForm sources={data} onSaved={sources.reload} />
          ) : (
            <p className="muted">{text.aiPhone}</p>
          )
        }
      </Loaded>
      <DailyChoice />
    </section>
  );
}

/** The choice is for all devices of the account. */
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
    <>
      <label className="settings-check">
        <input type="checkbox" checked={data.on} onChange={(event) => change(event.target.checked)} />
        {text.dailyOn}
      </label>
      <p className="small muted">{text.dailyNote}</p>
      {error && (
        <p className="error" role="alert">
          {errorText(text, error)}
        </p>
      )}
    </>
  );
}

function SourceForm({ sources, onSaved }: { sources: Sources; onSaved: () => Promise<void> }) {
  const text = useText(texts);
  const { selected } = sources;
  const [type, setType] = useState<Type>(selected?.type ?? "none");
  const [state, setState] = useState<{ status: "saved" | "testing" | "good" | "failed"; detail?: string }>();
  const busy = state?.status === "testing";

  const run = async (work: () => Promise<typeof state>) => {
    try {
      setState(await work());
    } catch (reason) {
      setState({ status: "failed", detail: errorText(text, (reason as CallError).code) });
    }
  };

  const save = (source: AiSource | null, key?: string) =>
    run(async () => {
      await call("ai.select", { source, key: key || undefined });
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
    if (next === "none") void save(null);
    // The model that the user chose for this program stays.
    const last = sources.recent.find((source) => source.type === next);
    if (next === "claude" || next === "codex") void save(last ?? { type: next });
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const field = (name: string) => String(new FormData(event.currentTarget).get(name) ?? "").trim();
    if (type === "anthropic") void save({ type, model: field("model") }, field("key"));
    if (type === "openai") void save({ type, baseUrl: field("address"), model: field("model") }, field("key"));
  };

  const option = (value: Type, label: string, note: string, available = true, fields?: ReactNode) => (
    <div className="learn-source">
      <label>
        <input
          type="radio"
          name="learn-source"
          checked={type === value}
          disabled={busy || (!available && type !== value)}
          onChange={() => choose(value)}
        />
        <span>
          {label}
          <span className="small muted">{note}</span>
        </span>
      </label>
      {type === value && fields}
    </div>
  );

  const same = selected?.type === type;
  const keyField = (
    <label>
      {text.key}
      <input
        name="key"
        type="password"
        autoComplete="off"
        spellCheck={false}
        placeholder={same && sources.hasKey ? text.keySaved : undefined}
      />
      <span className="small muted">{text.keyNote}</span>
    </label>
  );
  const saveButton = (
    <div className="learn-row">
      <button type="submit" disabled={busy}>
        {text.save}
      </button>
    </div>
  );

  return (
    <form onSubmit={submit} autoComplete="off">
      <p className="small muted">{text.aiNote}</p>
      <fieldset>
        <legend className="learn-hidden">{text.aiTitle}</legend>
        {option("claude", text.claude, sources.claude ? text.installedClaude : text.missingClaude, sources.claude)}
        {option("codex", text.codex, sources.codex ? text.installedCodex : text.missingCodex, sources.codex)}
        {option(
          "anthropic",
          text.anthropic,
          text.anthropicNote,
          true,
          <div className="learn-fields">
            {keyField}
            <label>
              {text.model}
              <input
                name="model"
                required
                spellCheck={false}
                defaultValue={selected?.type === "anthropic" ? selected.model : "claude-opus-5-6"}
              />
            </label>
            {saveButton}
          </div>,
        )}
        {option(
          "openai",
          text.openai,
          text.openaiNote,
          true,
          <div className="learn-fields">
            <label>
              {text.address}
              <input
                name="address"
                type="url"
                required
                spellCheck={false}
                placeholder="https://example.com/v1"
                defaultValue={selected?.type === "openai" ? selected.baseUrl : undefined}
              />
            </label>
            {keyField}
            <label>
              {text.model}
              <input
                name="model"
                required
                spellCheck={false}
                defaultValue={selected?.type === "openai" ? selected.model : undefined}
              />
            </label>
            {saveButton}
          </div>,
        )}
        {option("none", text.aiNone, text.aiNoneNote)}
      </fieldset>
      <div className="learn-row learn-ai-state">
        {selected && same && (
          <button type="button" disabled={busy} onClick={() => void test()}>
            {text.test}
          </button>
        )}
        <p role="status" className={state?.status === "failed" ? "error" : "muted"}>
          {state?.status === "testing" ? text.testing : state?.status === "saved" ? text.saved : state?.detail}
        </p>
      </div>
      {sources.keys.length > 0 && (
        <div>
          <h3>{text.keys}</h3>
          <ul className="learn-list" aria-label={text.keys}>
            {sources.keys.map(({ id, name }) => (
              <li key={id}>
                <div className="learn-row">
                  <span>{name}</span>
                  <ConfirmButton label={text.remove} confirm={text.removeConfirm} onConfirm={() => void deleteKey(id)} />
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </form>
  );
}
