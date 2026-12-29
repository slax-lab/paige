import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { type CallError, call } from "../api";
import type { AiModel, AiOffer, AiSource, Commands, Effort } from "../commands";
import { Dialog, ignoreComposition } from "../ui/Dialog";
import { Menu, type MenuItem } from "../ui/Menu";
import { useText } from "../ui/text";
import { useData } from "../ui/useData";
import { newest } from "./models";
import { errorText, texts } from "./text";

const EFFORTS: Record<Effort, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", max: "Max" };
const PROGRAMS = { claude: "Claude", codex: "ChatGPT" };

type Program = Extract<AiSource, { type: keyof typeof PROGRAMS }>;

const isProgram = (source?: AiSource): source is Program => source?.type === "claude" || source?.type === "codex";

const nameOf = (source: AiSource) =>
  isProgram(source) ? PROGRAMS[source.type] : source.type === "openai" ? hostOf(source.baseUrl) : "Claude API";

/** The menus of this computer. */
export function OwnMenus({ sources, onChange }: { sources: Commands["ai.sources"]["result"]; onChange: () => void }) {
  const models = useData(() => call("ai.models"), []).data;
  return <ModelMenus {...sources} models={models} select={(source) => call("ai.select", { source })} onChange={onChange} />;
}

/** The menus of the computer that answers this device. A choice also changes that computer. */
export function RemoteMenus({ computer, onChange }: { computer: string; onChange: () => void }) {
  const offer = useData(() => call("ai.remote"), [], [computer]);
  if (!offer.data) return null;
  return (
    <ModelMenus
      {...offer.data}
      select={(source) => call("ai.selectRemote", { source })}
      onChange={() => {
        void offer.reload();
        onChange();
      }}
    />
  );
}

/** One pill: the model with the AI that runs it, and how long the model thinks. */
function ModelMenus(props: {
  claude: boolean;
  codex: boolean;
  selected?: AiSource;
  recent: AiSource[];
  models?: AiOffer["models"];
  select: (source: AiSource) => Promise<unknown>;
  /** The choice is saved. */
  onChange: () => void;
}) {
  const text = useText(texts);
  const { models, recent } = props;
  // The choice shows at once, and the saved one follows.
  const [chosen, setChosen] = useState<AiSource>();
  const [error, setError] = useState<string>();
  const [typing, setTyping] = useState(false);
  const selected = chosen ?? props.selected;
  const program = isProgram(selected) ? selected : undefined;

  // Another device can also change the choice, so the saved one has the last word.
  useEffect(() => setChosen(undefined), [recent]);

  const choose = async (source: AiSource) => {
    setChosen(source);
    setError(undefined);
    try {
      await props.select(source);
      props.onChange();
    } catch (reason) {
      setChosen(undefined);
      setError((reason as CallError).code);
    }
  };

  const list = program ? (models?.[program.type] ?? []) : [];
  const find = (name: string) => list.find((one) => one.id === name || one.fullName === name);
  const model = program?.model ? find(program.model) : list.find((one) => one.isDefault);
  // The program can have a level that this model does not have.
  const effort = model?.efforts.find((level) => level === program?.effort) ?? model?.effort;

  const programs = (["claude", "codex"] as const).filter((type) => props[type] || selected?.type === type);
  const apis = recent.filter((source) => !isProgram(source));
  // The order must not change with each choice.
  apis.sort((a, b) => a.type.localeCompare(b.type));
  const ais = [
    ...programs.map((type): [AiSource, string] => [
      recent.find((source) => source.type === type) ?? { type },
      text.subscription,
    ]),
    ...apis.map((source): [AiSource, string] => [source, `API · ${source.model}`]),
  ].map(
    ([source, note]): MenuItem => ({
      key: source.type,
      label: nameOf(source),
      note,
      checked: selected?.type === source.type,
      onSelect: () => selected?.type !== source.type && void choose(source),
    }),
  );
  if (!ais.length) return null;

  const setModel = (id: string, next?: AiModel) =>
    program &&
    void choose({ type: program.type, model: id, effort: next?.efforts.find((level) => level === program.effort) });
  const names = newest(list).concat(list.filter((one) => one === model || one.isDefault));
  const modelItems = list
    .filter((one) => one.id && names.includes(one))
    .map(
      (one): MenuItem => ({
        key: one.id ?? "",
        label: one.name,
        note: one.isDefault ? text.byDefault : undefined,
        checked: one === model,
        onSelect: () => setModel(one.id ?? "", one),
      }),
    );
  if (program?.model && !model) modelItems.unshift({ key: "own", label: program.model, checked: true, onSelect: () => {} });
  const typeItems = program ? [{ key: "type", label: text.typeModel, onSelect: () => setTyping(true) }] : [];

  let value: string = text.chooseAi;
  if (program) {
    // Without the name of a model, only the name of the AI tells who answers.
    value = (model ? model.id && model.name : program.model) || `${nameOf(program)} · ${text.defaultModel}`;
  } else if (selected && !isProgram(selected)) value = selected.model;

  return (
    <>
      <span className="learn-pill">
        <Menu label={selected ? text.model : text.aiTitle} value={value} groups={[modelItems, typeItems, ais]} />
        {program && model && effort && (
          <Menu
            label={text.effort}
            value={EFFORTS[effort]}
            groups={[
              model.efforts.map((level) => ({
                key: level,
                label: EFFORTS[level],
                note: level === model.effort ? text.byDefault : undefined,
                checked: level === effort,
                onSelect: () => void choose({ ...program, model: program.model ?? model.id, effort: level }),
              })),
            ]}
          />
        )}
      </span>
      {error && (
        <p className="error small" role="alert">
          {errorText(text, error)}
        </p>
      )}
      {typing && (
        <ModelName
          name={program?.model ?? ""}
          onClose={() => setTyping(false)}
          onDone={(name) => {
            setTyping(false);
            setModel(name, find(name));
          }}
        />
      )}
    </>
  );
}

/** A program accepts models that it does not list, for example a model that is newer than the program. */
function ModelName({ name, onClose, onDone }: { name: string; onClose: () => void; onDone: (name: string) => void }) {
  const text = useText(texts);
  const [value, setValue] = useState(name);
  // The page cannot have a form inside the form with the question.
  return createPortal(
    <Dialog title={text.modelName} onClose={onClose}>
      <form
        onKeyDown={ignoreComposition}
        onSubmit={(event) => {
          event.preventDefault();
          // In React, the event still goes on to the form with the question.
          event.stopPropagation();
          if (value.trim()) onDone(value.trim());
        }}
      >
        <label>
          {text.model}
          <input value={value} maxLength={200} spellCheck={false} onChange={(event) => setValue(event.target.value)} />
        </label>
        <div className="learn-row">
          <button type="button" onClick={onClose}>
            {text.cancel}
          </button>
          <button type="submit" className="primary" disabled={!value.trim()}>
            {text.useModel}
          </button>
        </div>
      </form>
    </Dialog>,
    document.body,
  );
}

function hostOf(address: string): string {
  try {
    return new URL(address).hostname;
  } catch {
    return address;
  }
}
