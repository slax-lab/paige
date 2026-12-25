import { useCallback, useEffect, useState } from "react";
import { call, on } from "../api";
import type { AccountState, Device } from "../commands";
import { useText } from "../ui/text";
import { accountIsOpen } from "./end";
import { ErrorText } from "./fields";
import { texts } from "./text";
import { useAction } from "./useAction";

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
  if (!account.approved) return reading ? null : <Waiting />;
  return <NewDevice key={account.accountId} />;
}

/** On the new device: it waits for an approved computer. */
function Waiting() {
  const text = useText(texts);
  const [open, setOpen] = useState(true);
  if (!open) return null;
  return (
    <aside className="account-notice" aria-label={text.waitingTitle}>
      <h2>{text.waitingTitle}</h2>
      <p>{text.waitingText}</p>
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
  const [devices, setDevices] = useState<Device[]>([]);
  const [, setHidden] = useState(0);
  const { busy, error, run, clear } = useAction();
  const load = useCallback(() => {
    call("account.devices").then(setDevices, () => {});
  }, []);
  useEffect(() => {
    load();
    return on("devices.changed", load);
  }, [load]);

  const canApprove = devices.some((device) => device.current && device.computer);
  const device = devices.find(({ id, approved }) => !approved && !later.has(id));
  if (!canApprove || !device) return null;
  const answer = (name: "account.approve" | "account.removeDevice") =>
    run(async () => {
      await call(name, { deviceId: device.id });
      setDevices(await call("account.devices"));
    });
  return (
    <aside className="account-notice" role="alert" aria-label={text.askTitle(device.name)}>
      <h2>{text.askTitle(device.name)}</h2>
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
