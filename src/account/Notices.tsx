import { useCallback, useEffect, useState } from "react";
import { call, on } from "../api";
import type { AccountState, Device } from "../commands";
import { useText } from "../ui/text";
import { accountIsOpen } from "./end";
import { ErrorText } from "./fields";
import { approver, DeviceCode } from "./Pairing";
import { texts } from "./text";
import { useAction } from "./useAction";

/** A waiting device cannot get in by itself when the last computer leaves. The user must sign in again. */
export const hasNoApprover = (devices?: Device[]) => !!devices && !approver(devices);

/** The devices that the user wants to look at later. They stay in the settings. */
const later = new Set<string>();

/** The app shows this over every page while an account is open. */
export function AccountNotices({ account, reading }: { account: AccountState; reading: boolean }) {
  useEffect(accountIsOpen, []);

  // A phone stops the app in the background, so the first look after that needs the newest data.
  useEffect(() => {
    const syncNow = () => {
      if (document.visibilityState === "visible") call("sync.now").catch(() => {});
    };
    document.addEventListener("visibilitychange", syncNow);
    return () => document.removeEventListener("visibilitychange", syncNow);
  }, []);

  if (account.status === "signedOut") return null;
  if (!account.approved) return reading ? null : <Waiting id={account.deviceId} />;
  return <NewDevice key={account.accountId} />;
}

/** The devices of the account. The list stays current. `undefined` means that it did not load yet. */
function useDevices() {
  const [devices, setDevices] = useState<Device[]>();
  const load = useCallback(() => {
    call("account.devices").then(setDevices, () => {});
  }, []);
  useEffect(() => {
    load();
    return on("devices.changed", load);
  }, [load]);
  return [devices, setDevices] as const;
}

/** On the new device: it waits for an approved computer. */
function Waiting({ id }: { id: string }) {
  const text = useText(texts);
  const [open, setOpen] = useState(true);
  const [devices] = useDevices();
  if (!open) return null;
  const computer = devices && approver(devices);
  return (
    <aside className="account-notice" aria-label={text.waitingTitle}>
      <h2>{text.waitingTitle}</h2>
      {hasNoApprover(devices) ? <p>{text.waitingAlone}</p> : (
        <>
          <DeviceCode id={id} />
          <p>{text.waitingText}</p>
          {computer && <p className="small muted">{text.approver} · <bdi>{computer.name}</bdi></p>}
        </>
      )}
      <div className="account-actions">
        <button type="button" onClick={() => setOpen(false)}>
          {text.gotIt}
        </button>
      </div>
    </aside>
  );
}

/** On an approved computer: a new device asks for an approval. It takes no focus, because the user can type now. */
function NewDevice() {
  const text = useText(texts);
  const [devices, setDevices] = useDevices();
  const [, setHidden] = useState(0);
  const [answered, setAnswered] = useState<string>();
  const { busy, error, run, clear } = useAction();

  const canApprove = devices?.some((device) => device.current && device.computer);
  const device = devices?.find(({ id, approved }) => !approved && !later.has(id));
  useEffect(() => {
    if (!device) setAnswered(undefined);
  }, [device]);
  if (!canApprove || !device) return null;
  // A second click at the same position must not approve the next request.
  if (answered && answered !== device.id) {
    return (
      <aside className="account-notice">
        <button
          type="button"
          className="account-next-request"
          disabled={busy}
          onClick={() => {
            clear();
            setAnswered(undefined);
          }}
        >
          {text.nextRequest}
        </button>
      </aside>
    );
  }
  const answer = (name: "account.approve" | "account.removeDevice") =>
    run(async () => {
      setAnswered(device.id);
      await call(name, { deviceId: device.id });
      setDevices(await call("account.devices"));
    });
  return (
    <aside key={device.id} className="account-notice" role="alert" aria-label={text.askTitle(device.name)}>
      <h2>{text.askTitle(device.name)}</h2>
      <DeviceCode id={device.id} />
      <p>{text.askText}</p>
      <ErrorText>{error}</ErrorText>
      <div className="account-actions">
        <button
          type="button"
          className="plain"
          disabled={busy}
          onClick={() => {
            later.add(device.id);
            clear();
            setHidden((count) => count + 1);
          }}
        >
          {text.later}
        </button>
        <button type="button" disabled={busy} onClick={() => answer("account.removeDevice")}>
          {text.reject}
        </button>
        <button type="button" className="primary" disabled={busy} onClick={() => answer("account.approve")}>
          {text.approve}
        </button>
      </div>
    </aside>
  );
}
