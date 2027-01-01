import { type ReactNode, useState } from "react";
import { type CallError, call } from "../api";
import type { BookPlugin, BookPlugins, Place, PluginItem, TranslationState } from "../commands";
import { ConfirmButton } from "../learn/parts";
import { texts as learnTexts } from "../learn/text";
import { useLanguage, useText } from "../ui/text";
import { Icon, type IconName } from "./icons";
import { type Anchor, Popover } from "./popups";
import { texts } from "./text";
import { PARAGRAPHS, useSeen, useWorker } from "./translation";

const TRANSLATION = "paige.translation";

/** Puts the text of a plugin at the end of the paragraph that contains the node. */
export function addBelow(node: Text | undefined, { title, text }: PluginItem): Element | undefined {
  const paragraph = node?.parentElement?.closest(PARAGRAPHS);
  if (!paragraph) return undefined;
  const element = document.createElement("x-plugin");
  // The text comes from a model, so it is never HTML.
  if (title) {
    const name = document.createElement("strong");
    name.textContent = title;
    element.append(name, " ");
  }
  element.append(text);
  paragraph.append(element);
  return element;
}

/** The results up to the end of the page, so a list never tells what comes later. The order is the one of the book. */
export function known(items: PluginItem[], units: string[], position: { index: number; end: number }): PluginItem[] {
  const indexes = new Map(units.map((unit, index) => [unit, index]));
  const indexOf = ({ place }: PluginItem) => indexes.get(place.unit) ?? Number.POSITIVE_INFINITY;
  return items
    .filter((item) => {
      const index = indexOf(item);
      return index < position.index || (index === position.index && item.place.start < position.end);
    })
    .sort((a, b) => indexOf(a) - indexOf(b) || a.place.start - b.place.start);
}

/** One entry for each title, the one with the latest place first. An item without a title has its own entry. */
export function entries(items: PluginItem[]): PluginItem[][] {
  const groups = new Map<unknown, PluginItem[]>();
  for (const item of items) {
    const key = item.title || item;
    const group = groups.get(key) ?? [];
    // The map keeps the order of the latest item.
    groups.delete(key);
    groups.set(key, [...group, item]);
  }
  return [...groups.values()].reverse();
}

/** All plugins that fit this book, each with its switch. The switch starts the work, so the panel first says what it sends. */
export function PluginsPanel(props: {
  bookId: string;
  data: BookPlugins;
  /** Missing for a book that has no translation. */
  translation?: TranslationState;
  here?: { unit: string; start: number };
}) {
  const { bookId, data, translation, here } = props;
  const text = useText(texts);
  const language = useLanguage();
  const { errors, unknownError } = useText(learnTexts);
  const [error, setError] = useState<string>();
  const by = useWorker(text.plugin.by, "bookPluginWork", "translationWork");
  const turn = async (pluginId: string, on: boolean, { done, total, changed }: WorkState) => {
    // Finished work needs no start. A new start of a changed task deletes the old results, so the user has a button for it.
    const starts = on && !changed && (done < total || total === 0);
    try {
      if (starts && pluginId !== TRANSLATION) await call("plugins.start", { bookId, pluginId, here });
      else {
        // The switch is on only after the start, so a start never follows when the user turns it off.
        if (starts) await call("translation.start", { bookId, here });
        try {
          await call("plugins.turn", { bookId, pluginId, on });
        } catch (reason) {
          // The switch stays off, so the panel has no button that stops the work.
          if (starts) await call("translation.stop", { bookId });
          throw reason;
        }
      }
      setError(undefined);
    } catch (reason) {
      setError((reason as CallError).code);
    }
  };
  // Work that runs names its computer, and finished work needs none.
  const states: WorkState[] = translation ? [translation, ...data.plugins] : data.plugins;
  const needsWorker = states.some(({ status, done, total, changed }) => status !== "working" && (changed || done < total));
  const row = (id: string, icon: IconName, name: string, description: string, on: boolean, state: WorkState, work: ReactNode) => (
    <li key={id}>
      <label>
        <Icon name={icon} />
        <span>
          <strong>{name}</strong>
          <span className="small muted">{description}</span>
        </span>
        <input type="checkbox" role="switch" aria-label={name} checked={on} onChange={(event) => void turn(id, event.target.checked, state)} />
      </label>
      {on && work}
    </li>
  );
  return (
    <div className="reader-plugins">
      {!translation && data.plugins.length === 0 ? (
        <>
          <p>{text.plugin.none}</p>
          <p className="small muted">{text.plugin.more}</p>
        </>
      ) : (
        <p className="small muted">
          {text.plugin.brief}
          {needsWorker && (
            <>
              <br />
              {by}
            </>
          )}
        </p>
      )}
      <ul>
        {translation &&
          row(
            TRANSLATION,
            "translation",
            text.translation,
            text.plugin.translation,
            data.translation,
            translation,
            <TranslationWork bookId={bookId} state={translation} here={here} />,
          )}
        {data.plugins.map((plugin) => {
          const { id: pluginId, icon, name, description, on } = plugin;
          return row(
            pluginId,
            icon,
            name[language],
            description[language],
            on,
            plugin,
            <Work
              state={plugin}
              text={text.plugin}
              onStart={() => call("plugins.start", { bookId, pluginId, here })}
              onStop={() => call("plugins.stop", { bookId, pluginId })}
            />,
          );
        })}
      </ul>
      {error && (
        <p className="error" role="alert">
          {errors[error] ?? unknownError}
        </p>
      )}
    </div>
  );
}

function TranslationWork({ bookId, state, here }: { bookId: string; state: TranslationState; here?: { unit: string; start: number } }) {
  const { translate: text } = useText(texts);
  useSeen(bookId, state.status);
  return (
    <Work
      state={state}
      text={{ ...text, start: text.all }}
      leave={text.leave(state.computer ?? "")}
      onStart={() => call("translation.start", { bookId, here })}
      onStop={() => call("translation.stop", { bookId })}
    />
  );
}

type WorkState = Pick<BookPlugin, "status" | "computer" | "errorCode" | "done" | "total"> & { changed?: boolean };

/** The state of the work for a whole book, with the one action that fits it. */
function Work(props: {
  state: WorkState;
  text: Pick<(typeof texts)["zh"]["plugin"], "start" | "stop" | "again" | "ready" | "status">;
  /** What the user must know before leaving the book. */
  leave?: string;
  onStart: () => Promise<null>;
  onStop: () => Promise<null>;
}) {
  const { state, text, leave, onStart, onStop } = props;
  const { status, computer = "", errorCode = "", done, total, changed } = state;
  const { plugin: shared } = useText(texts);
  const { errors, unknownError } = useText(learnTexts);
  const [error, setError] = useState<string>();
  const messageOf = (code: string) => errors[code] ?? unknownError;
  const run = (action: Promise<null>) =>
    void action.then(
      () => setError(undefined),
      (reason: CallError) => setError(reason.code),
    );
  // A finished translation that the user turned off and on again has the status `off`.
  if (status === "done" || (status === "off" && !changed && total > 0 && done === total))
    return (
      <p className="reader-plugin-work small" role="status">
        {text.status.done}
      </p>
    );
  const off = status === "off";
  return (
    <div className="reader-plugin-work small">
      {(!off || done > 0) && (
        <div role="status">
          {!off && <p>{status === "working" ? text.status.working(computer) : text.status[status]}</p>}
          {status === "failed" && <p className="error">{messageOf(errorCode)}</p>}
          <progress max={total} value={done} aria-label={text.ready(done, total)} />
          <p className="muted">{text.ready(done, total)}</p>
        </div>
      )}
      {changed && <p>{shared.changed}</p>}
      {(off || status === "failed") && (
        <button type="button" className={off ? "primary" : undefined} onClick={() => run(onStart())}>
          {status === "failed" ? text.again : changed ? shared.restart : done ? shared.goOn : text.start}
        </button>
      )}
      {!off && (
        <button type="button" onClick={() => run(onStop())}>
          {text.stop}
        </button>
      )}
      {error && (
        <p className="error" role="alert">
          {messageOf(error)}
        </p>
      )}
      {(status === "working" || status === "waiting") && leave && <p className="muted">{leave}</p>}
    </div>
  );
}

/** The work and the results of one plugin in this book. `items` has only the results that the user can know. */
export function PluginPanel(props: {
  bookId: string;
  plugin: BookPlugin;
  items: PluginItem[];
  here?: { unit: string; start: number };
  onGoTo: (place: Place) => void;
}) {
  const { bookId, plugin, items, here, onGoTo } = props;
  const { plugin: text } = useText(texts);
  const { errors, unknownError } = useText(learnTexts);
  const language = useLanguage();
  const [error, setError] = useState<string>();
  const by = useWorker(text.by, "bookPluginWork");
  const { id: pluginId, status, done, total, computer = "", changed } = plugin;
  const messageOf = (code: string) => errors[code] ?? unknownError;
  const run = (action: Promise<null>) =>
    void action.then(
      () => setError(undefined),
      (reason: CallError) => setError(reason.code),
    );
  const start = () => run(call("plugins.start", { bookId, pluginId, here }));
  const running = status === "working" || status === "waiting" || status === "failed";
  return (
    <div className="reader-plugin">
      <p>{plugin.description[language]}</p>
      {(done > 0 || running) && (
        <div role="status">
          {status !== "off" && <p>{status === "working" ? text.status.working(computer) : text.status[status]}</p>}
          {status === "failed" && <p className="error">{messageOf(plugin.errorCode ?? "")}</p>}
          {status !== "done" && (
            <>
              <progress max={total} value={done} aria-label={text.ready(done, total)} />
              <p className="muted small">{text.ready(done, total)}</p>
            </>
          )}
        </div>
      )}
      {changed && <p>{text.changed}</p>}
      {status === "off" && (
        <div>
          <button type="button" className="primary" onClick={start}>
            {changed ? text.restart : done ? text.goOn : text.start}
          </button>
          <p className="muted small">{text.cost}</p>
        </div>
      )}
      {status === "failed" && (
        <button type="button" onClick={start}>
          {text.again}
        </button>
      )}
      {running && (
        <button type="button" onClick={() => run(call("plugins.stop", { bookId, pluginId }))}>
          {text.stop}
        </button>
      )}
      {error && (
        <p className="error" role="alert">
          {messageOf(error)}
        </p>
      )}
      {status !== "done" && (
        <div className="muted small">
          {status !== "working" && <p>{by}</p>}
          {status === "off" && <p>{text.sent}</p>}
          <details>
            <summary>{text.task}</summary>
            <p className="reader-plugin-task">{plugin.prompt}</p>
          </details>
        </div>
      )}
      {plugin.show.includes("list") && done > 0 && <PluginList items={items} onGoTo={onGoTo} />}
      {done > 0 && (
        <ConfirmButton
          label={text.remove}
          confirm={text.removeConfirm}
          onConfirm={() => run(call("plugins.clear", { bookId, pluginId }))}
        />
      )}
    </div>
  );
}

function PluginList({ items, onGoTo }: { items: PluginItem[]; onGoTo: (place: Place) => void }) {
  const { plugin: text } = useText(texts);
  const show = (item: PluginItem) => (
    <>
      <p>{item.text}</p>
      <button type="button" className="plain small" onClick={() => onGoTo(item.place)}>
        {text.goTo}
      </button>
    </>
  );
  return (
    <div className="reader-plugin-list">
      <p className="small muted">{items.length ? text.upTo : text.nothing}</p>
      <ul>
        {entries(items).map((group) => {
          const latest = group[group.length - 1] as PluginItem;
          const earlier = group.slice(0, -1).reverse();
          const keyOf = ({ place }: PluginItem) => `${place.unit} ${place.start}`;
          return (
            <li key={latest.title || keyOf(latest)}>
              {latest.title && <strong>{latest.title}</strong>}
              {show(latest)}
              {earlier.length > 0 && (
                <details>
                  <summary className="small muted">{text.earlier(earlier.length)}</summary>
                  {earlier.map((item) => (
                    <div key={keyOf(item)}>{show(item)}</div>
                  ))}
                </details>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** What a plugin says about words in the text. */
export function PluginNote({ anchor, item, name }: { anchor: Anchor; item: PluginItem; name: string }) {
  return (
    <Popover anchor={anchor} label={name}>
      <div className="reader-plugin-note">
        <span className="small muted">{name}</span>
        {item.title && <strong>{item.title}</strong>}
        <p>{item.text}</p>
      </div>
    </Popover>
  );
}
