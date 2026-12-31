import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { call, on } from "../api";
import type { AiModel, AiOffer, AiRoute, AiSource, Commands, Effort } from "../commands";
import { Dialog, ignoreComposition } from "../ui/Dialog";
import { Menu, type MenuItem } from "../ui/Menu";
import { useText } from "../ui/text";
import { useData } from "../ui/useData";
import { choose, stamped, useChange } from "./choice";
import { newest } from "./models";
import { paced } from "./order";
import { apiName, isApi, slotOf } from "./providers";
import { errorText, texts } from "./text";

const EFFORTS: Record<Effort, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", max: "Max" };
const PROGRAMS = { claude: "Claude", codex: "ChatGPT", agy: "Antigravity" };

type Program = Extract<AiSource, { type: keyof typeof PROGRAMS }>;

const isProgram = (source?: AiSource): source is Program => !!source && !isApi(source);

const nameOf = (source: AiSource) => (isApi(source) ? apiName(source) : PROGRAMS[source.type]);

type Sources = Commands["ai.sources"]["result"];

/** The menus of a computer. `at` is the stamp of `sources`. */
export function OwnMenus({ sources, at }: { sources: Sources; at: number }) {
  const models = useData(() => call("ai.models"), []).data;
  return <ModelMenus sources={sources} at={at} models={models} />;
}

/**
 * The menus of a phone: its own services, and the AIs of the computer that can answer it. A choice of the second kind also
 * changes that computer.
 */
export function PhoneMenus({ sources, at, route }: { sources: Sources; at: number; route: AiRoute }) {
  const { saves } = useChange();
  const local = route.via === "local";
  // A computer that is online without an AI also has a name. The user can choose one from here.
  const computer = local ? undefined : route.name;
  const { data, reload } = useData(() => stamped(call("ai.remote")), [], [computer, route.via, saves]);
  // Reload when sync, devices or visibility changes, so a missed offer or a newly online computer appears.
  useEffect(() => {
    if (!local && !computer) return;
    const load = paced(reload);
    const onVisible = () => {
      if (document.visibilityState === "visible") load.run();
    };
    const stops = [on("sync.changed", load.run), on("devices.changed", load.run), load.stop];
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      for (const stop of stops) stop();
    };
  }, [local, computer, reload]);
  const offer = local || computer ? (data?.value ?? undefined) : undefined;
  return <ModelMenus sources={sources} at={at} remote={!local} offer={offer} offerAt={data?.at} models={offer?.models} />;
}

/** One pill: the model with the AI that runs it, and how long the model thinks. */
function ModelMenus(props: {
  sources: Sources;
  /** The computer answers this phone now. */
  remote?: boolean;
  /** Only on a phone with a computer that is online. */
  offer?: AiOffer;
  /** The models of the programs. A computer with an older app does not have all programs. */
  models?: AiOffer["models"];
  /** The stamps of `sources` and `offer`. */
  at: number;
  offerAt?: number;
}) {
  const text = useText(texts);
  const { sources, offer, models } = props;
  const { choice, saving, saves, error } = useChange();
  // An error from before this menu is old.
  const [since] = useState(saves);
  const [typing, setTyping] = useState(false);
  // The choice shows at once, and the saved one follows. Another device can also change it, so new data has the last word.
  // The offer is only important while the computer answers.
  const isOld =
    !!saving || props.at < saves || (choice?.remote && props.remote && (props.offerAt ?? 0) < saves);
  const chosen = isOld ? choice : undefined;
  const remote = chosen?.remote ?? !!props.remote;
  const selected = chosen?.source ?? (remote ? offer?.selected : sources.selected);
  const program = isProgram(selected) ? selected : undefined;

  const list = program ? (models?.[program.type] ?? []) : [];
  const find = (name: string) => list.find((one) => one.id === name || one.fullName === name);
  const model = program?.model ? find(program.model) : list.find((one) => one.isDefault);
  // The program can have a level that this model does not have.
  const effort = model?.efforts.find((level) => level === program?.effort) ?? model?.effort;

  const isPhone = !sources.computer;
  const slot = selected && slotOf(selected);
  const itemsOf = (from: Sources | AiOffer, isRemote: boolean, noteOf: (model?: string) => string | undefined) => {
    const isOn = (source: AiSource) => remote === isRemote && slot === slotOf(source);
    const programs = (["claude", "codex", "agy"] as const).filter((type) => from[type] || isOn({ type }));
    const apis = from.recent.filter(isApi);
    // The order must not change with each choice.
    apis.sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
    return [
      ...programs.map((type): AiSource => from.recent.find((source) => source.type === type) ?? { type }),
      ...apis,
    ].map(
      (source): MenuItem => ({
        key: `${isRemote ? "computer" : "own"} ${slotOf(source)}`,
        label: nameOf(source),
        // The menu has no list of models for an API, so this is the only place with the full name.
        note: noteOf(isApi(source) ? source.model : undefined),
        checked: isOn(source),
        onSelect: () => {
          // The API of a phone can answer only because no computer is online. A choice of it stays, also after that.
          const isFixed = isRemote || !isPhone || sources.phoneFirst;
          if (!isOn(source) || !isFixed) choose({ source, remote: isRemote }, isPhone);
        },
      }),
    );
  };
  const ownAis = itemsOf(sources, false, (model) => model);
  // Next to the services of the phone, the user must see which AIs need the computer.
  const remoteAis = offer ? itemsOf(offer, true, ownAis.length ? text.onComputer : (model) => model) : [];
  if (!ownAis.length && !remoteAis.length) return null;

  const setModel = (id: string, next?: AiModel) =>
    program &&
    choose(
      {
        source: { type: program.type, model: id, effort: next?.efforts.find((level) => level === program.effort) },
        remote,
      },
      isPhone,
    );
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
                onSelect: () => choose({ source: { ...program, model: program.model ?? model.id, effort: level }, remote }, isPhone),
              })),
            ]}
          />
        )}
      </span>
      {error && error.at > since && (
        <p className="error small" role="alert">
          {errorText(text, error.code)}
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
