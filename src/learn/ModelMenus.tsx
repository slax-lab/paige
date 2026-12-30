import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { type CallError, call, on } from "../api";
import type { AiModel, AiOffer, AiSource, Commands, Effort } from "../commands";
import { Dialog, ignoreComposition } from "../ui/Dialog";
import { Menu, type MenuItem } from "../ui/Menu";
import { useText } from "../ui/text";
import { useData } from "../ui/useData";
import { newest } from "./models";
import { paced, queue } from "./order";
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

interface Saving {
  /** Gets `false` if the change failed. A question waits for it. */
  onSaving: (saved: Promise<boolean>) => void;
  /** The choice is saved. */
  onChange: () => void;
}

/** The menus of a computer. */
export function OwnMenus({ sources, ...saving }: { sources: Sources } & Saving) {
  const models = useData(() => call("ai.models"), []).data;
  const [inOrder] = useState(queue);
  const select = ({ source }: Choice) => inOrder(() => call("ai.select", { source }));
  return <ModelMenus sources={sources} models={models} select={select} {...saving} />;
}

/**
 * The menus of a phone: its own services, and the AIs of the computer that answers it. A choice of the second kind also
 * changes that computer. `computer` is its name, if the route has it.
 */
export function PhoneMenus({ sources, computer, ...saving }: { sources: Sources; computer?: string } & Saving) {
  const { data, reload } = useData(() => call("ai.remote"), [], [computer]);
  const own = !!sources.selected;
  // The route of a phone with its own service does not tell when a computer comes or goes.
  useEffect(() => {
    if (!own) return;
    const load = paced(reload);
    const off = on("sync.changed", load.run);
    return () => {
      off();
      load.stop();
    };
  }, [own, reload]);
  // The computer can be slow. A change of the phone does not wait for it.
  const [onPhone] = useState(queue);
  const [onComputer] = useState(queue);
  const select = async ({ source, remote }: Choice, isLast: () => boolean) => {
    if (!remote) return onPhone(() => call("ai.select", { source }));
    await onComputer(async () => isLast() && call("ai.selectRemote", { source }));
    // Without its own service, the phone asks the computer. The services and their keys stay. `sources` can be old here,
    // so the phone always saves this.
    if (isLast()) await onPhone(() => call("ai.select", { source: null }));
  };
  const offer = own || computer ? (data ?? undefined) : undefined;
  return <ModelMenus sources={sources} offer={offer} models={offer?.models} select={select} refresh={reload} {...saving} />;
}

/** One pill: the model with the AI that runs it, and how long the model thinks. */
function ModelMenus(props: {
  sources: Sources;
  /** Only on a phone with a computer that is online. */
  offer?: AiOffer;
  /** The models of the programs. A computer with an older app does not have all programs. */
  models?: AiOffer["models"];
  /** `isLast` is `false` after a newer choice. */
  select: (choice: Choice, isLast: () => boolean) => Promise<unknown>;
  /** Reads the offer again. */
  refresh?: () => Promise<void>;
} & Saving) {
  const text = useText(texts);
  const { sources, offer, models } = props;
  // The choice shows at once, and the saved one follows.
  const [chosen, setChosen] = useState<Choice>();
  const [error, setError] = useState<string>();
  const [typing, setTyping] = useState(false);
  const saved = sources.selected ?? offer?.selected;
  const remote = chosen?.remote ?? (!sources.computer && !sources.selected);
  const selected = chosen?.source ?? saved;
  const program = isProgram(selected) ? selected : undefined;

  // Another device can also change the choice, so the saved one has the last word. Until the end of a change, it is old.
  // Then `onChange` brings new `sources`. The offer is new before that.
  const last = useRef(0);
  const changing = useRef(false);
  useEffect(() => {
    if (!changing.current) setChosen(undefined);
  }, [sources.recent]);

  const choose = async (choice: Choice) => {
    const run = ++last.current;
    const isLast = () => run === last.current;
    changing.current = true;
    setChosen(choice);
    setError(undefined);
    const save = async () => {
      try {
        await props.select(choice, isLast);
        return true;
      } catch (reason) {
        // A newer choice replaces this one, also its error.
        if (!isLast()) return true;
        changing.current = false;
        setChosen(undefined);
        setError((reason as CallError).code);
        void props.refresh?.();
        return false;
      }
    };
    const saved = save();
    props.onSaving(saved);
    if (!(await saved) || !isLast()) return;
    if (choice.remote) await props.refresh?.();
    if (!isLast()) return;
    changing.current = false;
    props.onChange();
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
