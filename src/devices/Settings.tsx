import { useCallback, useEffect, useState } from "react";
import { type CallError, call, on } from "../api";
import type { AppState, BookProgress, Device, SyncState } from "../commands";
import { Dialog } from "../ui/Dialog";
import { useLanguage, useText } from "../ui/text";
import { percentOf, useBookProgress } from "../ui/useBookProgress";
import { Connect } from "./Connect";
import { ErrorText } from "./fields";
import { errorText, texts } from "./text";
import { useAction } from "./useAction";

/** Sections of the settings page: the devices, and the sync state if there is more than one device. */
export function DeviceSettings({ state }: { state: AppState }) {
  const [devices, setDevices] = useState<Device[]>();
  const [error, setError] = useState<CallError>();
  const [sync, setSync] = useState<SyncState>();

  const load = useCallback(() => {
    call("devices.list").then((list) => {
      setDevices(list);
      setError(undefined);
    }, setError);
  }, []);
  useEffect(() => {
    load();
    call("sync.state").then(setSync, () => {});
    const stops = [
      on("devices.changed", load),
      // A connection to a device changes its state "online" too.
      on("sync.changed", (state) => {
        setSync(state);
        load();
      }),
    ];
    return () => {
      for (const stop of stops) stop();
    };
  }, [load]);

  return (
    <>
      <Devices devices={devices} error={error} removed={state.status === "open" && state.removed} onChange={load} />
      {devices && devices.length > 1 && <Sync state={sync} onChange={setSync} />}
    </>
  );
}

function Confirm(props: {
  title: string;
  action: string;
  children: string;
  onClose: () => void;
  onConfirm: () => Promise<unknown>;
}) {
  const text = useText(texts);
  const { busy, error, run } = useAction();
  return (
    <Dialog title={props.title} onClose={props.onClose}>
      <p>{props.children}</p>
      <ErrorText>{error}</ErrorText>
      <div className="devices-actions">
        <button type="button" onClick={props.onClose}>
          {text.cancel}
        </button>
        <button
          type="button"
          className="danger"
          disabled={busy}
          onClick={() =>
            run(async () => {
              await props.onConfirm();
              props.onClose();
            })
          }
        >
          {busy ? text.wait : props.action}
        </button>
      </div>
    </Dialog>
  );
}

/** "3 minutes ago" in the language of the interface. */
function useAgo() {
  const language = useLanguage();
  const text = useText(texts);
  return (time: number) => {
    const minutes = Math.round((Date.now() - time) / 60_000);
    if (minutes < 1) return text.justNow;
    const format = new Intl.RelativeTimeFormat(language, { numeric: "always" });
    if (minutes < 60) return format.format(-minutes, "minute");
    if (minutes < 24 * 60) return format.format(-Math.round(minutes / 60), "hour");
    return format.format(-Math.round(minutes / 60 / 24), "day");
  };
}

function Sync({ state, onChange }: { state?: SyncState; onChange: (state: SyncState) => void }) {
  const text = useText(texts);
  const books = useBookProgress();
  const ago = useAgo();
  const { busy, error, run } = useAction();
  if (!state) return null;
  const status = state.status === "idle" && !state.lastSyncAt ? "never" : state.status;
  return (
    <section>
      <h2>{text.sync}</h2>
      <p role="status">{status === "idle" && books?.missing ? text.booksMissing : text.syncStates[status]}</p>
      {state.errorCode && <ErrorText>{errorText(text, { code: state.errorCode })}</ErrorText>}
      {!!books?.missing && <Books {...books} />}
      {state.lastSyncAt && <p className="small muted">{text.lastSync(ago(state.lastSyncAt))}</p>}
      <p className="small muted">{text.syncNote}</p>
      <ErrorText>{error}</ErrorText>
      <button type="button" disabled={busy || state.status === "syncing"} onClick={() => run(async () => onChange(await call("sync.now")))}>
        {text.syncNow}
      </button>
    </section>
  );
}

/** The books that still come from other devices. */
function Books({ total, missing, download }: BookProgress) {
  const text = useText(texts);
  const language = useLanguage();
  const bytes = (count: number) => {
    const isSmall = count < 1_000_000;
    const unit = isSmall ? "kilobyte" : "megabyte";
    const format = new Intl.NumberFormat(language, { style: "unit", unit, maximumFractionDigits: isSmall ? 0 : 1 });
    return format.format(count / (isSmall ? 1000 : 1_000_000));
  };
  return (
    <div className="devices-books small">
      <p>{text.booksHere(total - missing, total)}</p>
      {download && (
        <>
          <progress value={download.done} max={download.size} aria-label={`${percentOf(download)}%`} />
          <p className="muted">
            {download.active
              ? text.bookFrom(download.from, bytes(download.done), bytes(download.size), bytes(download.speed))
              : text.bookPaused(download.from, bytes(download.done), bytes(download.size))}
          </p>
        </>
      )}
    </div>
  );
}

function Devices(props: { devices?: Device[]; error?: CallError; removed: boolean; onChange: () => void }) {
  const text = useText(texts);
  const ago = useAgo();
  const { devices, removed, onChange } = props;
  const [connecting, setConnecting] = useState(false);
  const [removing, setRemoving] = useState<Device>();
  const close = useCallback(() => setConnecting(false), []);
  const alone = devices?.length === 1;
  const current = devices?.find((device) => device.current);
  const state = (device: Device) => {
    if (device.current) return text.thisDevice;
    if (device.online) return text.online;
    return device.lastSeenAt ? text.lastSeen(ago(device.lastSeenAt)) : text.notOnline;
  };
  return (
    <section>
      <h2>{text.devices}</h2>
      {removed && alone && <p className="devices-note">{text.removedNote}</p>}
      {alone && <p>{text.aloneText}</p>}
      {devices && !alone && (
        <ul className="devices-list">
          {devices.map((device) => (
            <li key={device.id}>
              <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
                {device.computer ? (
                  <><rect x="2" y="3" width="20" height="14" rx="2" /><path d="M12 17v4M7 21h10" /></>
                ) : (
                  <><rect x="6" y="2" width="12" height="20" rx="2" /><path d="M10 19h4" /></>
                )}
              </svg>
              <div className="devices-info">
                <strong><bdi>{device.name}</bdi></strong>
                <span className="small muted">
                  {device.computer ? text.computer : text.phone} · {state(device)}
                </span>
              </div>
              {!device.current && (
                <button type="button" className="danger" aria-label={text.removeName(device.name)} onClick={() => setRemoving(device)}>
                  {text.remove}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {!devices && !props.error && <p className="muted">{text.loading}</p>}
      {props.error && (
        <>
          <ErrorText>{errorText(text, props.error)}</ErrorText>
          <button type="button" onClick={onChange}>
            {text.retry}
          </button>
        </>
      )}
      {devices && (
        <div className="devices-row">
          <button type="button" className="primary" onClick={() => setConnecting(true)}>
            {text.connect}
          </button>
          {!alone && (
            <button type="button" className="danger" onClick={() => setRemoving(current)}>
              {text.leave}
            </button>
          )}
        </div>
      )}
      {connecting && <Connect onClose={close} />}
      {removing && (
        <Confirm
          title={removing.current ? text.leaveTitle : text.removeTitle(removing.name)}
          action={removing.current ? text.leaveAction : text.remove}
          onClose={() => setRemoving(undefined)}
          onConfirm={() => call("devices.remove", { deviceId: removing.id }).then(onChange)}
        >
          {removing.current ? text.leaveText : text.removeText}
        </Confirm>
      )}
    </section>
  );
}
