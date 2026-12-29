// The audio context supplies mono samples at 16 kHz. Flush the last partial chunk on stop.
class PCM extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super();
    this.chunk = new Int16Array(processorOptions.samples);
    this.offset = 0;
    this.port.onmessage = () => {
      if (this.offset) this.port.postMessage(this.chunk.slice(0, this.offset));
      this.port.postMessage(null);
      this.done = true;
    };
  }

  process(inputs) {
    if (this.done) return false;
    const channel = inputs[0][0];
    if (channel) {
      for (const sample of channel) {
        this.chunk[this.offset++] = Math.max(-32768, Math.min(32767, sample * 32768));
        if (this.offset === this.chunk.length) {
          this.port.postMessage(this.chunk);
          this.offset = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor("paige-pcm", PCM);
