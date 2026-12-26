import { type FormEvent, useCallback, useEffect, useState } from "react";
import { type CallError, call, on } from "../api";
import type { AccountState, BookProgress, Device, SyncState } from "../commands";
import { Dialog, ignoreComposition } from "../ui/Dialog";
import { useLanguage, useText } from "../ui/text";
import { percentOf, useBookProgress } from "../ui/useBookProgress";
import { leave } from "./end";
import { CodeInput, ErrorText, Resend } from "./fields";
import { hasNoApprover } from "./Notices";
import { DeviceCode, TransferGuide } from "./Pairing";
import { errorText, texts } from "./text";
import { useAction } from "./useAction";

/** Sections of the settings page: the account, the devices and the sync state. */
export function AccountSettings({ account }: { account: AccountState }) {
  const [devices, setDevices] = useState<Device[]>();
  const [error, setError] = useState<CallError>();
  const [sync, setSync] = useState<SyncState>();

  const load = useCallback(() => {
    call("account.devices").then((list) => {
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

  if (account.status === "signedOut") return null;
  return (
    <>
      <Account account={account} />
      <Devices devices={devices} error={error} account={account} onChange={load} />
      <Sync state={sync} alone={devices?.length === 1} onChange={setSync} />
    </>
  );
}

type Open = Extract<AccountState, { status: "signedIn" }>;

function Account({ account }: { account: Open }) {
  const text = useText(texts);
  const [dialog, setDialog] = useState<"signOut" | "delete">();
  const close = () => setDialog(undefined);
  return (
    <section>
      <h2>{text.account}</h2>
      <p className="account-email">{account.email}</p>
      {account.offline && <p className="small muted">{text.offline}</p>}
      {account.trialLeft > 0 && account.approved && <p className="small muted">{text.trialLeft(account.trialLeft)}</p>}
      <div className="account-row">
        <button type="button" onClick={() => setDialog("signOut")}>
          {text.signOut}
        </button>
        <button type="button" className="danger" onClick={() => setDialog("delete")}>
          {text.deleteAccount}
        </button>
      </div>
      {dialog === "signOut" && (
        <Confirm title={text.signOutTitle} action={text.signOut} onClose={close} onConfirm={() => leave(() => call("account.signOut"))}>
          {text.signOutText}
        </Confirm>
      )}
      {dialog === "delete" && <DeleteAccount email={account.email} onClose={close} />}
    </section>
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
      <div className="account-actions">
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

function DeleteAccount({ email, onClose }: { email: string; onClose: () => void }) {
  const text = useText(texts);
  /** `early` means that the last code is still good, so the server did not send a new one. */
  const [sent, setSent] = useState<{ at: number; early: boolean }>();
  const [code, setCode] = useState("");
  const { busy, error, run, clear } = useAction();
  const requestCode = () =>
    run(async () => {
      let early = false;
      try {
        await call("account.requestCode", { email });
      } catch (reason) {
        early = (reason as CallError).code === "tooSoon";
        if (!early) throw reason;
      }
      setSent({ at: Date.now(), early });
    });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (sent) void run(() => leave(() => call("account.delete", { code })));
    else void requestCode();
  };
  return (
    <Dialog title={text.deleteTitle} onClose={onClose}>
      <ul className="account-consequences">
        {text.deleteItems.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
      <p>
        <strong>{text.deleteForever}</strong>
      </p>
      <form onSubmit={submit} onKeyDown={ignoreComposition} noValidate>
        {sent && (
          <>
            <p>{sent.early ? text.codeSentBefore(email) : text.codeSent(email)}</p>
            <CodeInput
              value={code}
              onChange={(next) => {
                setCode(next);
                clear();
              }}
            />
            <Resend sentAt={sent.at} busy={busy} onSend={requestCode} />
          </>
        )}
        <ErrorText>{error}</ErrorText>
        <div className="account-actions">
          <button type="button" onClick={onClose}>
            {text.cancel}
          </button>
          <button type="submit" className="danger" disabled={busy || (sent !== undefined && code.length < 6)}>
            {busy ? text.wait : sent ? text.deleteConfirm : text.sendDeleteCode}
          </button>
        </div>
      </form>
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

function Sync({ state, alone, onChange }: { state?: SyncState; alone: boolean; onChange: (state: SyncState) => void }) {
  const text = useText(texts);
  const books = useBookProgress();
  const ago = useAgo();
  const { busy, error, run } = useAction();
  if (!state) return null;
  const waiting = state.status === "pending";
  const status = alone && state.status === "idle" ? "alone" : state.status === "idle" && !state.lastSyncAt ? "never" : state.status;
  return (
    <section>
      <h2>{text.sync}</h2>
      <p role="status">{status === "idle" && books?.missing ? text.booksMissing : text.syncStates[status]}</p>
      {state.errorCode && <ErrorText>{errorText(text, { code: state.errorCode })}</ErrorText>}
      {!!books?.missing && <Books {...books} />}
      {state.lastSyncAt && <p className="small muted">{text.lastSync(ago(state.lastSyncAt))}</p>}
      <p className="small muted">{text.syncNote}</p>
      <ErrorText>{error}</ErrorText>
      {!waiting && !alone && (
        <button
          type="button"
          disabled={busy || state.status === "syncing"}
          onClick={() => run(async () => onChange(await call("sync.now")))}
        >
          {text.syncNow}
        </button>
      )}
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
    <div className="account-books small">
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

function Devices(props: { devices?: Device[]; error?: CallError; account: Open; onChange: () => void }) {
  const text = useText(texts);
  const ago = useAgo();
  const { devices, account, onChange } = props;
  const { approved, email } = account;
  const [showGuide, setShowGuide] = useState(false);
  const [removing, setRemoving] = useState<Device>();
  const { busy, error, run } = useAction();
  const canApprove = approved && !!devices?.some((device) => device.current && device.computer);
  // Keep the order after approval so that the next button does not move under the pointer.
  const rows = devices && [...devices].sort((a, b) => Number(b.current) - Number(a.current));
  const noApprover = hasNoApprover(devices);
  const state = (device: Device) => {
    if (!device.approved) return device.current ? text.waitingTitle : text.pending;
    if (device.online) return text.online;
    return device.lastSeenAt ? text.lastSeen(ago(device.lastSeenAt)) : text.notOnline;
  };
  return (
    <section>
      <div className="account-device-heading">
        <h2>{text.devices}</h2>
        {approved && devices && (
          <button type="button" className="primary" aria-expanded={showGuide} onClick={() => setShowGuide(!showGuide)}>
            <span aria-hidden="true">{showGuide ? "−" : "+"} </span>{text.setup}
          </button>
        )}
      </div>
      {approved && devices && showGuide && <TransferGuide devices={devices} email={email} />}
      {!approved && <p>{noApprover ? text.waitingAlone : text.waitingText}</p>}
      {!approved && !noApprover && <p className="small muted">{text.waitingLost}</p>}
      {approved && !showGuide && devices?.some((device) => !device.approved) && (
        <p>{canApprove ? text.match : text.approveOnComputer}</p>
      )}
      {rows && (
        <ul className="account-devices">
          {rows.map((device) => (
            <li key={device.id}>
              <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
                {device.computer ? (
                  <><rect x="2" y="3" width="20" height="14" rx="2" /><path d="M12 17v4M7 21h10" /></>
                ) : (
                  <><rect x="6" y="2" width="12" height="20" rx="2" /><path d="M10 19h4" /></>
                )}
              </svg>
              <div className="account-device-info" id={`device-${device.id}`}>
                <strong><bdi>{device.name}</bdi></strong>
                <span className="small muted">
                  {device.computer ? text.computer : text.phone} · {device.current ? text.thisDevice : state(device)}
                </span>
                {!device.approved && (canApprove || (device.current && !noApprover)) && <DeviceCode id={device.id} />}
              </div>
              {approved && !device.current && (
                <div className="account-actions">
                  {canApprove && !device.approved && (
                    <button
                      type="button"
                      className="primary"
                      disabled={busy}
                      aria-label={text.approveName(device.name)}
                      aria-describedby={`device-${device.id}`}
                      onClick={() =>
                        run(async () => {
                          await call("account.approve", { deviceId: device.id });
                          onChange();
                        })
                      }
                    >
                      {text.approve}
                    </button>
                  )}
                  <button
                    type="button"
                    className="danger"
                    disabled={busy}
                    aria-label={text.removeName(device.name)}
                    aria-describedby={`device-${device.id}`}
                    onClick={() => setRemoving(device)}
                  >
                    {device.approved ? text.remove : text.reject}
                  </button>
                </div>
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
      <ErrorText>{error}</ErrorText>
      {removing && (
        <Confirm
          title={text.removeTitle(removing.name)}
          action={removing.approved ? text.remove : text.reject}
          onClose={() => setRemoving(undefined)}
          onConfirm={async () => {
            await call("account.removeDevice", { deviceId: removing.id });
            onChange();
          }}
        >
          {removing.approved ? text.removeText : text.rejectText}
        </Confirm>
      )}
    </section>
  );
}
