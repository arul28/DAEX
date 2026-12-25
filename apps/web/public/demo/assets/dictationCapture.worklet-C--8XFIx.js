// The audio thread batches 32 ms at 16 kHz, independent of composer renders.
class DictationCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Float32Array(512);
    this.offset = 0;
    this.port.onmessage = () => {
      if (this.offset) this.port.postMessage(this.samples.slice(0, this.offset));
      this.offset = 0;
      this.port.postMessage(null);
    };
  }
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (channel) {
      for (const sample of channel) {
        this.samples[this.offset++] = sample;
        if (this.offset === this.samples.length) {
          this.port.postMessage(this.samples);
          this.offset = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor("dictation-capture", DictationCapture);
