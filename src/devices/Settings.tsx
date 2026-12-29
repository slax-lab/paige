import { useCallback, useEffect, useState } from "react";
import { type CallError, call, on } from "../api";
import type { BookProgress, Device, RelayState, SyncState } from "../commands";
import { Dialog } from "../ui/Dialog";
import { Mark } from "../ui/Mark";
import { useLanguage, useText } from "../ui/text";
import { percentOf, useBookProgress } from "../ui/useBookProgress";
import { Connect } from "./Connect";
import { ErrorText } from "./fields";
import { errorText, texts } from "./text";
import { useAction } from "./useAction";

/** The devices of the user and the state of the sync. */
export function useDevices() {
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

  return { devices, error, sync, setSync, load };
}

export type Devices = ReturnType<typeof useDevices>;

const statusOf = (sync: SyncState) => (sync.status === "idle" && !sync.lastSyncAt ? "never" : sync.status);

/** The state for the list of the settings. */
export function useDeviceSummary({ devices, error, sync }: Devices, removed: boolean): { text: string; failed?: boolean } | undefined {
  const text = useText(texts);
  const books = useBookProgress();
  if (!devices) return error && { text: text.notLoaded, failed: true };
  if (devices.length === 1) return removed ? { text: text.removedShort, failed: true } : { text: text.alone };
  if (!sync) return;
  const status = statusOf(sync);
  if (status === "idle" && books?.missing) return { text: text.booksShort(books.missing) };
  return { text: text.syncStates[status], failed: status === "failed" };
}

/** A page of the settings: the devices, and the sync state if there is more than one device. */
export function DeviceSettings({ from, removed }: { from: Devices; removed: boolean }) {
  const { devices, error, sync, setSync, load } = from;
  return (
    <>
      {devices && devices.length > 1 && <Sync state={sync} onChange={setSync} />}
      {devices && devices.length > 1 && devices.some((device) => device.current && device.computer) && <Relay />}
      <DeviceList devices={devices} error={error} removed={removed} onChange={load} />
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
  const status = statusOf(state);
  const details = [text.syncHelp[status], state.lastSyncAt && text.lastSync(ago(state.lastSyncAt))].filter(Boolean).join(" ");
  return (
    <div className="rows-group">
      <div className="rows">
        <div className="row">
          <div className="row-text">
            <span role="status">{status === "idle" && books?.missing ? text.booksMissing : text.syncStates[status]}</span>
            {details && <span className="small muted">{details}</span>}
          </div>
          <button
            type="button"
            className="row-button row-action"
            disabled={busy || state.status === "syncing"}
            onClick={() => run(async () => onChange(await call("sync.now")))}
          >
            {text.syncNow}
          </button>
        </div>
        {!!books?.missing && <Books {...books} />}
      </div>
      {state.errorCode && <ErrorText>{errorText(text, { code: state.errorCode })}</ErrorText>}
      <ErrorText>{error}</ErrorText>
      <p className="rows-note">{text.syncNote}</p>
    </div>
  );
}

/** The relay for the time when the devices do not find each other in the usual ways. */
function Relay() {
  const text = useText(texts);
  const [state, setState] = useState<RelayState>();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const load = () => void call("devices.relay").then(setState, () => {});
    load();
    return on("devices.changed", load);
  }, []);
  if (!state) return null;
  return (
    <div className="rows">
      <button type="button" className="row" onClick={() => setOpen(true)}>
        <span className="row-text">
          <span>{text.relay}</span>
          <span className="small muted">{text.relayStates[state.status]}</span>
        </span>
        <span className="row-next">
          <Mark name="next" size={16} />
        </span>
      </button>
      {open && <RelayDialog state={state} onChange={setState} onClose={() => setOpen(false)} />}
    </div>
  );
}

function RelayDialog({ state, onChange, onClose }: { state: RelayState; onChange: (state: RelayState) => void; onClose: () => void }) {
  const text = useText(texts);
  const [address, setAddress] = useState(state.address ?? "");
  const { busy, error, run } = useAction();
  const save = (value: string | null) =>
    run(async () => {
      onChange(await call("devices.setRelay", { address: value }));
      onClose();
    });
  return (
    <Dialog title={text.relay} onClose={onClose}>
      <p>{text.relayText}</p>
      <p className="small muted">{text.relayWarning}</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          save(address);
        }}
      >
        <label className="devices-field">
          {text.relayAddress}
          <input
            value={address}
            onChange={(event) => setAddress(event.target.value)}
            placeholder="relay://"
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <ErrorText>{error}</ErrorText>
        <div className="devices-actions">
          <button type="button" onClick={onClose}>
            {text.cancel}
          </button>
          {state.address && (
            <button type="button" className="danger" disabled={busy} onClick={() => save(null)}>
              {text.relayOff}
            </button>
          )}
          <button type="submit" disabled={busy || !address.trim()}>
            {busy ? text.wait : text.relaySave}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** The books that still come from other devices. */
function Books({ missing, download }: BookProgress) {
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
      <p>{text.booksLeft(missing)}</p>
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

function DeviceList(props: { devices?: Device[]; error?: CallError; removed: boolean; onChange: () => void }) {
  const text = useText(texts);
  const ago = useAgo();
  const { devices, removed, onChange } = props;
  const [connecting, setConnecting] = useState(false);
  const [shown, setShown] = useState<Device>();
  const [removing, setRemoving] = useState<Device>();
  const close = useCallback(() => setConnecting(false), []);
  const alone = devices?.length === 1;
  const current = devices?.find((device) => device.current);
  const state = (device: Device) => {
    if (device.current) return text.thisDevice;
    if (device.online) return text.online;
    return device.lastSeenAt ? text.lastSeen(ago(device.lastSeenAt)) : text.notOnline;
  };
  const about = (device: Device) => `${device.computer ? text.computer : text.phone} · ${state(device)}`;
  const content = (device: Device) => (
    <>
      <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
        {device.computer ? (
          <><rect x="2" y="3" width="20" height="14" rx="2" /><path d="M12 17v4M7 21h10" /></>
        ) : (
          <><rect x="6" y="2" width="12" height="20" rx="2" /><path d="M10 19h4" /></>
        )}
      </svg>
      <span className="row-text">
        <strong><bdi>{device.name}</bdi></strong>
        <span className="small muted">{about(device)}</span>
      </span>
    </>
  );
  return (
    <>
      <div className="rows-group">
        {!alone && <h2 className="rows-title">{text.devices}</h2>}
        {removed && alone && <p className="devices-note">{text.removedNote}</p>}
        {devices && !alone && (
          <ul className="rows devices-list">
            {devices.map((device) => (
              <li key={device.id}>
                {device.current ? (
                  <div className="row">{content(device)}</div>
                ) : (
                  <button type="button" className="row" onClick={() => setShown(device)}>
                    {content(device)}
                    <span className="row-next">
                      <Mark name="next" size={16} />
                    </span>
                  </button>
                )}
              </li>
            ))}
            <li>
              <button type="button" className="row row-action" onClick={() => setConnecting(true)}>
                {text.connect}
              </button>
            </li>
          </ul>
        )}
        {alone && (
          <>
            <div className="rows">
              <button type="button" className="row row-action" onClick={() => setConnecting(true)}>
                {text.connect}
              </button>
            </div>
            <p className="rows-note">{text.aloneText}</p>
          </>
        )}
        {!devices && !props.error && <p className="muted">{text.loading}</p>}
        {props.error && (
          <div className="devices-row">
            <ErrorText>{errorText(text, props.error)}</ErrorText>
            <button type="button" onClick={onChange}>
              {text.retry}
            </button>
          </div>
        )}
      </div>
      {devices && !alone && (
        <div className="rows">
          <button type="button" className="row danger" onClick={() => setRemoving(current)}>
            {text.leave}
          </button>
        </div>
      )}
      {connecting && <Connect onClose={close} />}
      {shown && (
        <Dialog title={shown.name} onClose={() => setShown(undefined)}>
          <p className="muted">{about(shown)}</p>
          <div className="devices-actions">
            <button
              type="button"
              className="danger"
              onClick={() => {
                setShown(undefined);
                setRemoving(shown);
              }}
            >
              {text.remove}
            </button>
            <button type="button" onClick={() => setShown(undefined)}>
              {text.close}
            </button>
          </div>
        </Dialog>
      )}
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
    </>
  );
}
