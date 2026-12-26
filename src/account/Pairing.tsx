import { call } from "../api";
import type { Device } from "../commands";
import { useText } from "../ui/text";
import { useData } from "../ui/useData";
import { ErrorText } from "./fields";
import { errorText, texts } from "./text";

/** The server gives each new device a random ID. Its prefix is a label, never a credential. */
export function DeviceCode({ id }: { id: string }) {
  const text = useText(texts);
  const code = id.slice(0, 8).toUpperCase();
  return (
    <span className="account-device-code">
      {text.compareCode} <code dir="ltr">{code.slice(0, 4)} {code.slice(4)}</code>
    </span>
  );
}

export function approver(devices: Device[]) {
  const computers = devices.filter((device) => device.approved && device.computer);
  return computers.find((device) => device.current) ?? computers.find((device) => device.online) ?? computers[0];
}

export function TransferGuide({ devices, email }: { devices: Device[]; email: string }) {
  const text = useText(texts);
  const computer = approver(devices);
  const { data: books, error, reload } = useData(() => call("library.list"), ["book"]);
  const ready = books?.filter((book) => book.ready).length ?? 0;
  return (
    <section className="account-guide" aria-label={text.setup}>
      <ol>
        <li>
          <strong>{text.newDevice}</strong>
          <p>{text.sameEmail}</p>
          <bdi>{email}</bdi>
          {!computer && <p>{text.noApproval}</p>}
        </li>
        {computer && (
          <li>
            <strong>{text.compare} · <bdi>{computer.name}</bdi></strong>
            <p>{text.match}</p>
          </li>
        )}
        <li>
          <strong>{text.checkBooks}</strong>
          <p>{text.checkText}</p>
          {error ? (
            <>
              <ErrorText>{errorText(text, error)}</ErrorText>
              <button type="button" onClick={reload}>{text.retry}</button>
            </>
          ) : (
            <p className="account-files" role="status">
              {!books ? text.loading : books.length ? text.localBooks(ready, books.length) : text.emptyShelf}
            </p>
          )}
        </li>
      </ol>
      <p className="small muted">{text.syncScope}</p>
    </section>
  );
}
