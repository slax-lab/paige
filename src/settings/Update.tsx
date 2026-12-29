import { useEffect, useState } from "react";
import { call, on } from "../api";
import type { UpdateState } from "../commands";
import { useText } from "../ui/text";
import { texts } from "./text";

const RELEASES = "https://github.com/slax-lab/paige/releases/latest";

/** The version that the user wants to install later. It stays in the settings. */
let later: string | null = null;

/** Only the app on a computer has this. In a browser and on a phone the command is unknown. */
export function useUpdate() {
  const [update, setUpdate] = useState<UpdateState>();
  useEffect(() => {
    call("shell.update").then(setUpdate, () => {});
    return on("update.changed", setUpdate);
  }, []);
  return update?.status === "none" ? undefined : update;
}

/** In the settings: the new version, if there is one. */
export function Update() {
  const update = useUpdate();
  if (!update) return null;
  return (
    <div className="rows">
      <div className="row">
        <Message update={update} />
      </div>
    </div>
  );
}

/** Above the shelf and the learning page. It does not disturb a reader in a book. */
export function UpdateNotice() {
  const update = useUpdate();
  const text = useText(texts);
  const [, setHidden] = useState(0);
  if (!update || (update.status === "ready" && update.version === later)) return null;
  return (
    <aside className="settings-update-notice" aria-label={text.updateReady(update.version ?? "")}>
      <Message
        update={update}
        onLater={() => {
          later = update.version;
          setHidden((count) => count + 1);
        }}
      />
    </aside>
  );
}

function Message({ update, onLater }: { update: UpdateState; onLater?: () => void }) {
  const text = useText(texts);
  // The event `update.changed` brings the result.
  const install = () => void call("shell.installUpdate").catch(() => {});
  if (update.status === "installing") return <p role="status">{text.updating}</p>;
  const failed = update.status === "failed";
  return (
    <div className="settings-update">
      <p role={failed ? "alert" : "status"}>{failed ? text.updateFailed : text.updateReady(update.version ?? "")}</p>
      {failed && (
        <a href={RELEASES} target="_blank" rel="noreferrer">
          {text.updateDownload}
        </a>
      )}
      {onLater && !failed && (
        <button type="button" className="plain" onClick={onLater}>
          {text.updateLater}
        </button>
      )}
      <button type="button" className="primary" onClick={install}>
        {text.updateNow}
      </button>
    </div>
  );
}
