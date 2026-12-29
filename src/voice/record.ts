import { call, type CallError } from "../api";
import type { VoiceProvider } from "../commands";
import { reportError } from "../log/report";
import processor from "./pcm.js?url&no-inline";

type Failure = "badKey" | "permission" | "failed" | "empty";
type Events = {
  listening: () => void;
  finishing: () => void;
  preview: (text: string) => void;
  complete: (text: string) => void;
  error: (error: Failure) => void;
};

function encode(chunk: Int16Array<ArrayBuffer>) {
  return btoa(String.fromCharCode(...new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)));
}

function closeStream(id: string) {
  void call("ai.cancelVoice", { id }).catch(reportError);
}

export function record(provider: VoiceProvider, events: Events) {
  const soniox = provider === "soniox";
  const native = !soniox && provider !== "elevenlabs";
  const samples = provider === "iflytek" ? 640 : provider === "tencent" || provider === "doubao" ? 3200 : 1600;
  let level = 0;
  let session: string | undefined;
  let sending = false;
  let context: AudioContext | undefined;
  let stream: MediaStream | undefined;
  let node: AudioWorkletNode | undefined;
  let socket: WebSocket | undefined;
  let closed = false;
  let stopping = false;
  let flushed = false;
  let connected = false;
  let stable = "";
  const pending: Int16Array<ArrayBuffer>[] = [];
  let timer: ReturnType<typeof setTimeout>;
  let deadline: ReturnType<typeof setTimeout>;

  function release() {
    stream?.getTracks().forEach((track) => track.stop());
    stream = undefined;
    node?.disconnect();
    node = undefined;
    if (context) void context.close();
    context = undefined;
  }

  function cancel() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    clearTimeout(deadline);
    release();
    pending.length = 0;
    socket?.close();
    if (session) closeStream(session);
  }

  function fail(error: Failure = "failed") {
    if (closed) return;
    cancel();
    events.error(error);
  }

  function send(chunk: Int16Array<ArrayBuffer>, commit = false) {
    if (!socket || socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 512_000) return fail();
    if (soniox) socket.send(chunk);
    else socket.send(JSON.stringify({
      message_type: "input_audio_chunk",
      audio_base_64: encode(chunk),
      sample_rate: 16000,
      commit,
    }));
  }

  function finish(text: string) {
    cancel();
    if (text.trim()) events.complete(text.trim());
    else events.error("empty");
  }

  // Only one command can send audio at a time. Keep the last frame until the worklet stops.
  async function forward(id: string) {
    if (sending) return;
    sending = true;
    try {
      while (pending.length > (flushed ? 0 : 1)) {
        const audio = encode(pending.shift()!);
        const last = flushed && !pending.length;
        const text = await call("ai.voiceChunk", { id, audio, last });
        if (closed) return;
        if (last) {
          session = undefined;
          return finish(text);
        }
        events.preview(text);
      }
    } catch (reason) {
      fail((reason as CallError).code === "badKey" ? "badKey" : "failed");
    } finally {
      sending = false;
    }
  }

  function drain() {
    if (!connected || closed) return;
    if (session) return void forward(session);
    // Keep the last chunk for the ElevenLabs commit. Soniox ends with an empty text frame.
    while (pending.length > (soniox || flushed ? 0 : 1)) {
      const chunk = pending.shift()!;
      send(chunk, flushed && !pending.length);
    }
    if (flushed && soniox && !closed) socket?.send("");
  }

  function stop() {
    if (stopping || closed || !node) return;
    stopping = true;
    events.finishing();
    clearTimeout(timer);
    clearTimeout(deadline);
    deadline = setTimeout(() => fail(), 15000);
    node.port.postMessage("flush");
  }

  function receive(data: string) {
    if (typeof data !== "string" || data.length > 256_000) return fail();
    const message = JSON.parse(data);
    let partial = "";
    let done = false;
    if (soniox) {
      if (message.error_code) return fail();
      for (const token of message.tokens ?? []) {
        if (typeof token.text !== "string") return fail();
        if (token.is_final) stable += token.text;
        else partial += token.text;
      }
      done = message.finished === true;
    } else {
      const type = message.message_type;
      if (type === "session_started") return;
      if (typeof message.text !== "string") return fail();
      if (type === "partial_transcript") partial = message.text;
      else if (type === "committed_transcript") {
        stable += message.text;
        done = flushed;
      } else return fail();
    }
    if (stable.length + partial.length > 32_000) return fail();
    if (!done) return events.preview(stable + partial);
    if (!flushed) return fail();
    finish(stable);
  }

  async function start() {
    try {
      context = new AudioContext({ sampleRate: 16000 });
      const audio = context;
      const ready = Promise.all([audio.resume(), audio.audioWorklet.addModule(processor),
        navigator.mediaDevices.getUserMedia({ audio: true }).then((input) => {
          if (closed) input.getTracks().forEach((track) => track.stop());
          else stream = input;
        }),
      ]);
      await ready;
      if (closed || !stream) return;
      if (document.hidden) return fail("permission");
      node = new AudioWorkletNode(audio, "paige-pcm", {
        channelCount: 1, channelCountMode: "explicit", processorOptions: { samples },
      });
      const track = stream.getAudioTracks()[0];
      track.onended = () => { if (!stopping) fail("permission"); };
      node.onprocessorerror = () => fail("permission");
      let heard = false;
      node.port.onmessage = ({ data }: MessageEvent<Int16Array<ArrayBuffer> | null>) => {
        if (closed || flushed) return;
        if (data === null) {
          flushed = true;
          release();
          if (!heard) return fail("empty");
        } else {
          heard = true;
          // Use the same mono samples for the meter. Silence leaves a row of dots.
          let energy = 0;
          for (const sample of data) energy += sample * sample;
          level = Math.min(1, Math.sqrt(energy / data.length) / 6000);
          if (pending.length * samples >= 16 * 16000) return fail();
          pending.push(data);
        }
        drain();
      };
      audio.createMediaStreamSource(stream).connect(node).connect(audio.destination);
      events.listening();
      timer = setTimeout(stop, 120000);
    } catch {
      return fail("permission");
    }

    try {
      deadline = setTimeout(() => fail(), 15000);
      if (native) {
        const id = await call("ai.startVoice", { provider });
        if (closed) return closeStream(id);
        session = id;
        connected = true;
        if (!stopping) clearTimeout(deadline);
        return drain();
      }
      const token = await call("ai.voiceToken", { provider });
      if (closed) return;
      const ws = new WebSocket(soniox ? "wss://stt-rt.soniox.com/transcribe-websocket" :
        "wss://api.elevenlabs.io/v1/speech-to-text/realtime?model_id=scribe_v3_live&audio_format=pcm_16000" +
        "&multilang_mode=true&token=" + encodeURIComponent(token));
      socket = ws;
      ws.onopen = () => {
        if (closed) return;
        if (!stopping) clearTimeout(deadline);
        if (soniox) ws.send(JSON.stringify({
          api_key: token, model: "stt-rt-v6", audio_format: "pcm_s16le",
          sample_rate: 16000, num_channels: 1, language_hints: ["zh", "en"],
        }));
        connected = true;
        drain();
      };
      ws.onmessage = (event) => {
        if (closed) return;
        try {
          receive(event.data);
        } catch {
          fail();
        }
      };
      ws.onerror = ws.onclose = () => fail();
    } catch (reason) {
      fail((reason as CallError).code === "badKey" ? "badKey" : "failed");
    }
  }

  void start();
  return {
    cancel,
    stop,
    get level() { return level; },
    get started() { return !!node || stopping; },
    get waitingForText() { return flushed && connected && !pending.length; },
  };
}
