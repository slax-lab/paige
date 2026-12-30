import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { type CallError, call, on } from "../api";
import type { AiModel, AiOffer, AiSource, Commands, Effort } from "../commands";
import { Dialog, ignoreComposition } from "../ui/Dialog";
import { Menu, type MenuItem } from "../ui/Menu";
import { useText } from "../ui/text";
import { useData } from "../ui/useData";
import { newest } from "./models";
import { apiName, isApi, slotOf } from "./providers";
import { errorText, texts } from "./text";

const EFFORTS: Record<Effort, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", max: "Max" };
const PROGRAMS = { claude: "Claude", codex: "ChatGPT", agy: "Antigravity" };

type Program = Extract<AiSource, { type: keyof typeof PROGRAMS }>;

const isProgram = (source?: AiSource): source is Program => !!source && !isApi(source);

const nameOf = (source: AiSource) => (isApi(source) ? apiName(source) : PROGRAMS[source.type]);

type Sources = Commands["ai.sources"]["result"];

/** An AI, and `true` if it runs on the computer that answers this phone. */
interface Choice {
  source: AiSource;
  remote: boolean;
}

/** The menus of a computer. */
export function OwnMenus({ sources, onChange }: { sources: Sources; onChange: () => void }) {
  const models = useData(() => call("ai.models"), []).data;
  return <ModelMenus sources={sources} models={models} select={({ source }) => call("ai.select", { source })} onChange={onChange} />;
}

/**
 * The menus of a phone: its own services, and the AIs of the computer that answers it. A choice of the second kind also
 * changes that computer. `computer` is its name, if the route has it.
 */
export function PhoneMenus({ sources, computer, onChange }: { sources: Sources; computer?: string; onChange: () => void }) {
  const offer = useData(() => call("ai.remote"), [], [computer]);
  const { reload } = offer;
  // The route of a phone with its own service does not tell when a computer comes online.
  useEffect(() => {
    // The first event can also be the first connection.
    let offline = true;
    return on("sync.changed", ({ status }) => {
      if (offline && status !== "offline") void reload();
      offline = status === "offline";
    });
  }, [reload]);
  const select = async ({ source, remote }: Choice) => {
    if (!remote) return call("ai.select", { source });
    await call("ai.selectRemote", { source });
    await reload();
    // Without its own service, the phone asks the computer. The services and their keys stay.
    if (sources.selected) await call("ai.select", { source: null });
  };
  const remote = sources.selected || computer ? (offer.data ?? undefined) : undefined;
  return <ModelMenus sources={sources} offer={remote} models={remote?.models} select={select} onChange={onChange} />;
}

/** One pill: the model with the AI that runs it, and how long the model thinks. */
function ModelMenus(props: {
  sources: Sources;
  /** Only on a phone with a computer that is online. */
  offer?: AiOffer;
  /** The models of the programs. A computer with an older app does not have all programs. */
  models?: AiOffer["models"];
  select: (choice: Choice) => Promise<unknown>;
  /** The choice is saved. */
  onChange: () => void;
}) {
  const text = useText(texts);
  const { sources, offer, models } = props;
  // The choice shows at once, and the saved one follows.
  const [chosen, setChosen] = useState<Choice>();
  const [error, setError] = useState<string>();
  const [typing, setTyping] = useState(false);
  const saved = sources.selected ?? offer?.selected;
  const savedRemote = !sources.computer && !sources.selected;
  const remote = chosen?.remote ?? savedRemote;
  const selected = chosen?.source ?? saved;
  const program = isProgram(selected) ? selected : undefined;

  // Another device can also change the choice, so the saved one has the last word.
  // Only this phone changes between itself and the computer. Until the saved choice does the same, it is old.
  useEffect(
    () => setChosen((old) => (old && old.remote !== savedRemote ? old : undefined)),
    [sources.recent, offer?.recent, savedRemote],
  );

  const choose = async (choice: Choice) => {
    setChosen(choice);
    setError(undefined);
    try {
      await props.select(choice);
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

  const slot = selected && slotOf(selected);
  const itemsOf = (from: Sources | AiOffer, isRemote: boolean, noteOf: (note: string) => string) => {
    const isOn = (source: AiSource) => remote === isRemote && slot === slotOf(source);
    const programs = (["claude", "codex", "agy"] as const).filter((type) => from[type] || isOn({ type }));
    const apis = from.recent.filter(isApi);
    // The order must not change with each choice.
    apis.sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
    return [
      ...programs.map((type): [AiSource, string] => [
        from.recent.find((source) => source.type === type) ?? { type },
        text.subscription,
      ]),
      ...apis.map((source): [AiSource, string] => [source, `API · ${source.model}`]),
    ].map(
      ([source, note]): MenuItem => ({
        key: `${isRemote ? "computer" : "own"} ${slotOf(source)}`,
        label: nameOf(source),
        note: noteOf(note),
        checked: isOn(source),
        onSelect: () => !isOn(source) && void choose({ source, remote: isRemote }),
      }),
    );
  };
  const ownAis = itemsOf(sources, false, (note) => note);
  // Next to the services of the phone, the user must see which AIs need the computer.
  const remoteAis = offer ? itemsOf(offer, true, ownAis.length ? text.onComputer : (note) => note) : [];
  if (!ownAis.length && !remoteAis.length) return null;

  const setModel = (id: string, next?: AiModel) =>
    program &&
    void choose({
      source: { type: program.type, model: id, effort: next?.efforts.find((level) => level === program.effort) },
      remote,
    });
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

  // Without an offer, a phone does not know the AI of its computer.
  let value: string = remote && !offer ? text.aiMyComputer : text.chooseAi;
  if (program) {
    // Without the name of a model, only the name of the AI tells who answers.
    value = (model ? model.id && model.name : program.model) || `${nameOf(program)} · ${text.defaultModel}`;
  } else if (selected && !isProgram(selected)) value = selected.model;

  return (
    <>
      <span className="learn-pill">
        <Menu label={selected ? text.model : text.aiTitle} value={value} groups={[modelItems, typeItems, ownAis, remoteAis]} />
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
                onSelect: () => void choose({ source: { ...program, model: program.model ?? model.id, effort: level }, remote }),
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
