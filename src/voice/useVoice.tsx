import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { call } from "../api";
import type { VoiceProvider } from "../commands";
import { reportError } from "../log/report";
import { Dialog } from "../ui/Dialog";
import { Mark } from "../ui/Mark";
import { isEink } from "../ui/theme";
import { useText } from "../ui/text";
import { useData } from "../ui/useData";
import { record } from "./record";
import { providers, texts } from "./text";

const confirmed = new Set<VoiceProvider>();
type Phase = "preparing" | "listening" | "finishing" | "changed" | "long";

function Meter({ session }: { session: RefObject<ReturnType<typeof record> | undefined> }) {
  const text = useText(texts);
  const [seconds, setSeconds] = useState(0);
  const [still] = useState(() => isEink() || matchMedia("(prefers-reduced-motion: reduce)").matches);
  const [levels, setLevels] = useState<number[]>(() => Array(40).fill(0));
  useEffect(() => {
    const start = performance.now();
    const timer = setInterval(() => {
      setSeconds(Math.floor((performance.now() - start) / 1000));
      if (still) return;
      const level = session.current?.level ?? 0;
      setLevels((past) => [...past.slice(1), level]);
    }, still ? 1000 : 80);
    return () => clearInterval(timer);
  }, [session, still]);

  return (
    <div className="learn-voice-meter">
      <span role="timer" aria-label={text.listening}>
        {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
      </span>
      {!still ? (
        <svg viewBox="0 0 200 32" preserveAspectRatio="none" aria-hidden="true">
          {levels.map((level, i) => {
            const h = 1 + 13 * level;
            return <path key={i} d={`M${i * 5 + 2.5} ${16 - h}v${h * 2}`} />;
          })}
        </svg>
      ) : <span>{text.listening}</span>}
    </div>
  );
}

export function useVoice(field: RefObject<HTMLTextAreaElement | null>, change: (value: string) => void, draftKey: string, sending: boolean) {
  const text = useText(texts);
  const names = useText(providers);
  const { data } = useData(() => call("ai.voice"), ["voiceKey"]);
  const provider = data?.enabled && data.hasKey ? data.provider : undefined;
  const transcript = useRef<HTMLParagraphElement>(null);
  const session = useRef<ReturnType<typeof record> | undefined>(undefined);
  const [consent, setConsent] = useState(false);
  const [phase, setPhase] = useState<Phase>();
  const [preview, setPreview] = useState("");
  const [error, setError] = useState("");

  function cancel() {
    session.current?.cancel();
    session.current = undefined;
    setPhase(undefined);
    setConsent(false);
    setPreview("");
    setError("");
  }

  // A dialog can cover the composer without removing it from the page.
  function covered(event: Event) {
    const dialog = event.target instanceof Element && event.target.closest("dialog[open]");
    return dialog && !dialog.contains(field.current);
  }

  useLayoutEffect(() => {
    // Android can hide the page while the system asks for permission.
    const hide = () => { if (document.hidden && session.current?.started) cancel(); };
    const onFocus = (event: FocusEvent) => {
      if (session.current && !session.current.waitingForText && covered(event)) cancel();
    };
    document.addEventListener("visibilitychange", hide);
    document.addEventListener("focusin", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      document.removeEventListener("focusin", onFocus);
      cancel();
    };
  }, [draftKey, field]);

  // Another device can delete the key while the question is open.
  useLayoutEffect(() => {
    if (!provider) setConsent(false);
  }, [provider]);

  useLayoutEffect(() => {
    const line = transcript.current;
    if (line && phase === "listening") line.scrollTop = line.scrollHeight;
  }, [preview, phase]);

  useLayoutEffect(() => {
    if (!phase) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229 || covered(event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      cancel();
    };
    window.addEventListener("keydown", dismiss, true);
    return () => window.removeEventListener("keydown", dismiss, true);
  }, [phase]);

  function insert(value: string, at: number) {
    const input = field.current;
    if (!input) return;
    const next = input.value.slice(0, at) + value + input.value.slice(at);
    if (next.length > input.maxLength) {
      setPreview(value);
      setPhase("long");
      return;
    }
    change(next);
    cancel();
    requestAnimationFrame(() => {
      if (input.value === next) input.setSelectionRange(at + value.length, at + value.length);
    });
  }

  function start() {
    if (!provider || !field.current || sending) return;
    confirmed.add(provider);
    setConsent(false);
    setError("");
    setPhase("preparing");
    const { value, selectionStart } = field.current;
    field.current.blur();
    session.current = record(provider, {
      listening: () => setPhase("listening"),
      finishing: () => setPhase("finishing"),
      preview: setPreview,
      complete(result) {
        session.current = undefined;
        if (field.current?.value === value) insert(result, selectionStart);
        else {
          setPreview(result);
          setPhase("changed");
        }
      },
      error(reason) {
        session.current = undefined;
        setPhase(undefined);
        setPreview("");
        setError(text[reason]);
        reportError(new Error("Voice input: " + reason));
      },
    });
  }

  const review = phase === "changed" || phase === "long";
  return {
    busy: !!phase || consent,
    active: !!phase,
    error: error && <p className="learn-voice-note small error" role="alert">{error}</p>,
    button: provider && !phase && (
      <button type="button" className="learn-send learn-microphone" disabled={sending}
        aria-label={text.start} title={text.start}
        onClick={() => confirmed.has(provider) ? start() : setConsent(true)}>
        <Mark name="microphone" size={20} />
      </button>
    ),
    status: (
      <>
        {consent && provider && (
          <Dialog title={text.start} onClose={cancel}>
            <p className="learn-voice-consent">{text.consent(names[provider])}</p>
            <div className="learn-voice-actions">
              <button type="button" className="plain" onClick={cancel}>{text.cancel}</button>
              <button type="button" className="primary" onClick={start}>
                <Mark name="microphone" size={18} />{text.allow}
              </button>
            </div>
          </Dialog>
        )}
        {phase && preview && <p ref={transcript} className="learn-voice-preview">{preview}</p>}
        {review && <p className="learn-voice-note small muted" role="status">{text[phase]}</p>}
      </>
    ),
    controls: phase && (
      <div className="learn-voice-controls">
        <button type="button" className="learn-send" data-voice-cancel="" aria-label={text.cancel} title={text.cancel} onClick={cancel}>
          <Mark name="close" size={21} />
        </button>
        {phase === "listening" ? (
          <>
            <Meter session={session} />
            <button type="button" className="primary learn-send" aria-label={text.stop} title={text.stop}
              onClick={() => session.current?.stop()}>
              <Mark name="check" size={22} />
            </button>
          </>
        ) : review ? (
          <button type="button" className="primary" onClick={() => insert(preview, field.current?.selectionStart ?? 0)}>
            {text.insert}
          </button>
        ) : <span className="small muted" role="status">{text[phase]}</span>}
      </div>
    ),
  };
}
