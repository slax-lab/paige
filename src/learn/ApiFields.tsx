import { useRef, useState } from "react";
import { type CallError, call } from "../api";
import type { Commands } from "../commands";
import { Menu } from "../ui/Menu";
import { useText } from "../ui/text";
import { type ApiSource, CLAUDE, CUSTOM, isApi, keyIdOf, PROVIDERS, providerOf } from "./providers";
import { errorText, texts } from "./text";

type Sources = Commands["ai.sources"]["result"];

/** The service, its key and its model. It is a part of the form of the AI settings. */
export function ApiFields(props: {
  sources: Sources;
  provider: string;
  onProvider: (id: string) => void;
  busy: boolean;
  /** Returns `false` if the choice is not saved. */
  onSave: (source: ApiSource, key: string) => Promise<boolean>;
}) {
  const text = useText(texts);
  const services = [...PROVIDERS, { id: CUSTOM, name: text.custom }];
  return (
    <div className="learn-fields">
      <div className="menu-field">
        <span aria-hidden="true">{text.provider}</span>
        <Menu
          label={text.provider}
          value={services.find(({ id }) => id === props.provider)?.name ?? ""}
          disabled={props.busy}
          groups={[
            services.map(({ id, name }) => ({
              key: id,
              label: name,
              checked: id === props.provider,
              onSelect: () => id !== props.provider && props.onProvider(id),
            })),
          ]}
        />
      </div>
      {/* A key of one service must not stay in the field of another one. */}
      <Fields key={props.provider} {...props} />
    </div>
  );
}

function Fields({ sources, provider, busy, onSave }: Parameters<typeof ApiFields>[0]) {
  const text = useText(texts);
  const known = PROVIDERS.find((one) => one.id === provider);
  const last = [...sources.recent, sources.selected].filter(isApi).findLast((one) => providerOf(one) === provider);
  const [address, setAddress] = useState(known?.baseUrl ?? (last?.type === "openai" ? last.baseUrl : ""));
  const [key, setKey] = useState("");
  // Until the user changes it, the field follows the other devices.
  const [typed, setModel] = useState<string>();
  const model = typed ?? last?.model ?? (provider === CLAUDE ? "claude-opus-5-6" : "");
  const [list, setList] = useState<string[]>();
  const [typing, setTyping] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const request = useRef(0);

  const source: ApiSource =
    provider === CLAUDE
      ? { type: "anthropic", model: model.trim() }
      : { type: "openai", baseUrl: address.trim(), model: model.trim() };
  const hasKey = sources.keys.some(({ id }) => id === keyIdOf(source));

  /** The list belongs to an address and a key, so a change of them removes it. */
  const forget = () => {
    request.current++;
    setList(undefined);
    setLoading(false);
    setError(undefined);
  };

  const load = async () => {
    forget();
    const mine = request.current;
    setLoading(true);
    try {
      const models = await call("ai.apiModels", { source, key: key.trim() || undefined });
      if (mine !== request.current) return;
      setList(models);
      setTyping(false);
      if (!models.length) setError(text.noModels);
    } catch (reason) {
      if (mine === request.current) setError(errorText(text, (reason as CallError).code));
    }
    if (mine === request.current) setLoading(false);
  };

  const save = async () => {
    // Each known service needs a key. A server of the user can work without one.
    if (known && !hasKey && !key.trim()) return setError(text.errors.noKey);
    setError(undefined);
    if (await onSave(source, key.trim())) setKey("");
  };

  return (
    <>
      {provider === CUSTOM && (
        <label>
          {text.address}
          <input
            type="url"
            required
            spellCheck={false}
            placeholder="https://example.com/v1"
            value={address}
            onChange={(event) => {
              setAddress(event.target.value);
              forget();
            }}
          />
          <span className="small muted">{text.addressNote}</span>
        </label>
      )}
      <label>
        {text.key}
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={hasKey ? text.keySaved : undefined}
          value={key}
          onChange={(event) => {
            setKey(event.target.value);
            forget();
          }}
        />
        <span className="small muted">{text.keyNote}</span>
      </label>
      {known?.keyPage && (
        <a className="small" href={known.keyPage} target="_blank" rel="noreferrer">
          {text.getKey(known.name)}
        </a>
      )}
      {list?.length ? (
        <div className="menu-field">
          <span aria-hidden="true">{text.model}</span>
          <Menu
            label={text.model}
            value={model || text.chooseModel}
            groups={[
              // The list of a service is not always complete, so the model of the user stays.
              (model && !list.includes(model) ? [model, ...list] : list).map((id) => ({
                key: id,
                label: id,
                checked: id === model,
                onSelect: () => setModel(id),
              })),
              [
                {
                  key: "other name",
                  label: text.otherModel,
                  onSelect: () => {
                    forget();
                    setTyping(true);
                  },
                },
              ],
            ]}
          />
        </div>
      ) : (
        <label>
          {text.model}
          <input
            required
            autoFocus={typing}
            maxLength={200}
            spellCheck={false}
            autoCapitalize="none"
            value={model}
            onChange={(event) => setModel(event.target.value)}
          />
        </label>
      )}
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
      <div className="learn-row">
        {!list?.length && (
          <button type="button" disabled={busy || loading || (provider === CUSTOM && !address.trim())} onClick={() => void load()}>
            {loading ? text.loadingModels : text.loadModels}
          </button>
        )}
        <button type="button" className="primary" disabled={busy || !model.trim()} onClick={() => void save()}>
          {text.save}
        </button>
      </div>
    </>
  );
}
