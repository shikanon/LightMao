// The AudioContext resamples the input device to mono 16 kHz. Transfer one
// 40 ms frame at a time regardless of the device's render quantum.
class VoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Int16Array(640);
    this.offset = 0;
  }

  process(inputs) {
    const data = inputs[0]?.[0];
    if (!data) return true;
    for (let i = 0; i < data.length; i++) {
      this.buffer[this.offset++] = Math.round(Math.max(-32768, Math.min(32767, data[i] * 32768)));
      if (this.offset === this.buffer.length) {
        const frame = this.buffer.buffer;
        this.port.postMessage(frame, [frame]);
        this.buffer = new Int16Array(640);
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor('voice-capture', VoiceCapture);
