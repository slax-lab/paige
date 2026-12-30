import { useLayoutEffect, useRef, useState } from "react";
import { call, type CallError } from "../api";
import type { Commands, VoiceProvider, VoiceSettings } from "../commands";
import { ConfirmButton, Loaded } from "../learn/parts";
import { ignoreComposition } from "../ui/Dialog";
import { Mark } from "../ui/Mark";
import { Menu } from "../ui/Menu";
import { useText } from "../ui/text";
import type { useData } from "../ui/useData";
import { providers, texts } from "../voice/text";
import "./voice.css";

export function Voice({ from }: { from: ReturnType<typeof useData<VoiceSettings>> }) {
  // Before the first choice, a key from another device changes the provider. This must not end the work of the user.
  const [open, setOpen] = useState<VoiceSettings>();
  return (
    <Loaded from={from}>
      {(data) => {
        const settings = open && !data.chosen && open.provider !== data.provider ? open : data;
        return <Form key={settings.provider} settings={settings} onSave={from.setData} onOpen={setOpen} />;
      }}
    </Loaded>
  );
}

function Form({ settings, onSave, onOpen }: {
  settings: VoiceSettings;
  onSave: (saved: VoiceSettings) => void;
  /** The settings of the form while the user types or edits. */
  onOpen: (settings?: VoiceSettings) => void;
}) {
  const text = useText(texts);
  const names = useText(providers);
  const { enabled, provider, hasKey, shared } = settings;
  const ids = provider === "tencent" ? ["AppID", "SecretId", "SecretKey"] :
    provider === "iflytek" ? ["appId", "accessKeyId", "accessKeySecret"] : undefined;
  const [appId, setAppId] = useState("");
  const [accessId, setAccessId] = useState("");
  const [key, setKey] = useState("");
  const complete = key.trim() && (!ids || (appId.trim() && accessId.trim()));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [editing, setEditing] = useState(false);
  const manage = useRef<HTMLButtonElement>(null);
  const toManage = useRef(false);
  const fields = useRef<HTMLDivElement>(null);
  const dirty = !!(key || appId || accessId);
  // A key from another device must not hide the fields while the user types.
  const saved = hasKey && !editing && !dirty;

  const isOpen = dirty || editing;
  useLayoutEffect(() => {
    if (!isOpen) return;
    onOpen(settings);
    return () => onOpen(undefined);
  }, [isOpen, settings, onOpen]);

  // The user can then empty the fields or cancel.
  useLayoutEffect(() => {
    if (hasKey && dirty) setEditing(true);
  }, [hasKey, dirty]);

  // Not in the next frame: it can come late, and then a key that the user types goes into the first field.
  useLayoutEffect(() => {
    // With text in the fields, a key from another device opened the edit. The focus of the user then stays.
    if (editing && !dirty) fields.current?.querySelector("input")?.focus();
  }, [editing]);

  // The button cannot take the focus before the end of the save.
  useLayoutEffect(() => {
    if (busy || !toManage.current) return;
    toManage.current = false;
    manage.current?.focus({ preventScroll: true });
  }, [busy]);

  function reset() {
    setKey("");
    setAppId("");
    setAccessId("");
    setEditing(false);
    setError(undefined);
  }

  function cancelEdit() {
    reset();
    requestAnimationFrame(() => manage.current?.focus());
  }

  async function update(change: Partial<Commands["ai.setVoice"]["args"]>) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      onSave(await call("ai.setVoice", { enabled, provider, ...change }));
      if (change.enabled === undefined) reset();
      toManage.current = !!(change.key || change.share);
    } catch (reason) {
      setError((reason as CallError).code === "badKey" ? text.badKey : text.saveFailed);
    } finally {
      setBusy(false);
    }
  }

  const options = (Object.keys(names) as VoiceProvider[]).map((id) => ({
    key: id,
    label: names[id],
    checked: provider === id,
    onSelect: () => { if (id !== provider) void update({ provider: id }); },
  }));

  return (
    <form className="settings-voice" onSubmit={(event) => {
      event.preventDefault();
      if (complete) void update({ key: key.trim(), ...(ids && { appId: appId.trim(), accessId: accessId.trim() }) });
    }} onKeyDown={(event) => {
      ignoreComposition(event);
      if (event.key === "Escape" && event.keyCode !== 229 && editing && !busy && !event.nativeEvent.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        cancelEdit();
      }
    }}>
      <fieldset className="rows" disabled={busy}>
        <label className="row settings-voice-switch">
          <span className="settings-voice-icon"><Mark name="wave" size={24} /></span>
          <span className="row-text">
            <strong>{text.start}</strong>
            <span className="small muted">{enabled && !hasKey ? text.needsKey : text.description}</span>
          </span>
          <input className="switch" type="checkbox" aria-label={text.enable} checked={enabled}
            onChange={() => update({ enabled: !enabled })} />
        </label>
        <div className="row settings-voice-provider">
          <span className="row-text">{text.provider}</span>
          <Menu label={text.provider} value={names[provider]} groups={[options.slice(0, 2), options.slice(2)]} />
        </div>
        {saved ? (
          <button type="button" className="row" ref={manage} aria-label={text.manage} aria-describedby="voice-saved"
            onClick={() => setEditing(true)}>
            <span className="row-text">{text.key}</span>
            <span id="voice-saved" className="settings-voice-saved" role="status"><Mark name="check" size={16} />{text.saved}</span>
            <span className="row-next"><Mark name="next" size={16} /></span>
          </button>
        ) : (
          <div ref={fields} className="settings-voice-fields">
            {ids && (
              <>
                <label className="row">
                  {ids[0]}
                  <input type="text" autoComplete="off" spellCheck={false} autoCapitalize="none"
                    value={appId} placeholder={text.required} maxLength={128} onChange={(e) => setAppId(e.target.value)} />
                </label>
                <label className="row">
                  {ids[1]}
                  <input type="password" autoComplete="new-password" value={accessId}
                    placeholder={text.required} maxLength={128} onChange={(e) => setAccessId(e.target.value)} />
                </label>
              </>
            )}
            <label className="row">
              {ids?.[2] ?? text.key}
              <input type="password" autoComplete="new-password" value={key} maxLength={4096}
                aria-label={ids?.[2] ?? names[provider] + " " + text.key}
                placeholder={ids ? text.required : text.paste} onChange={(e) => setKey(e.target.value)} />
            </label>
          </div>
        )}
      </fieldset>
      {error && <p className="small error" role="alert">{error}</p>}
      {!saved && <p className="small muted">{text.hint[provider]}</p>}
      {hasKey && editing && <p className="small muted">{shared ? text.noteDelete : text.noteSave}</p>}
      <div className="settings-voice-actions">
        {hasKey && editing ? (
          <>
            <ConfirmButton label={text.remove} icon={<Mark name="trash" size={18} />} confirm={text.confirm}
              onConfirm={() => update({ deleteKey: true })} />
            <button type="button" className="plain" data-voice-cancel="" disabled={busy} onClick={cancelEdit}>{text.cancel}</button>
          </>
        ) : (
          <span className="small muted">
            <Mark name="lock" />{!saved ? text.noteSave : shared ? text.noteShared : text.note}
          </span>
        )}
        {saved && !shared && (
          <button type="button" className="plain" disabled={busy} onClick={() => update({ share: true })}>{text.share}</button>
        )}
        {(dirty || editing) && <button type="submit" className="primary" disabled={busy || !complete}>{text.save}</button>}
      </div>
    </form>
  );
}
