// The source picker uses the same page, with no narration bridge.
if (window.skillNarration) {
  const bridge = window.skillNarration;
  const label = document.getElementById('narration');
  let current;

  function status(text) {
    label.hidden = false;
    label.textContent = text;
  }
  function release() {
    const previous = current;
    current = undefined;
    if (!previous) return;
    for (const track of previous.stream?.getTracks() ?? []) track.stop();
    previous.input?.disconnect();
    previous.processor?.port.close();
    void previous.context?.close();
  }
  function fail(capture, error) {
    if (current !== capture) return;
    release();
    status('已关麦');
    bridge.sendState({ type: 'error', id: capture.id, denied: error?.name === 'NotAllowedError' });
  }
  async function listen(capture) {
    status('开麦中');
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });
    // Pause/stop may arrive while a system permission dialog is still open.
    if (current !== capture) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    capture.stream = stream;
    for (const track of stream.getTracks()) track.onended = () => fail(capture);
    const context = (capture.context = new AudioContext({ sampleRate: 16000 }));
    await context.audioWorklet.addModule('./pet/voice-capture.js');
    if (current !== capture) return;
    const input = (capture.input = context.createMediaStreamSource(stream));
    const processor = (capture.processor = new AudioWorkletNode(context, 'voice-capture', {
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: 1,
      channelCountMode: 'explicit',
    }));
    processor.onprocessorerror = () => fail(capture);
    await context.resume();
    if (current !== capture) return;
    processor.port.onmessage = ({ data }) => {
      if (current === capture) bridge.sendAudio(new Uint8Array(data));
    };
    input.connect(processor);
    status('讲解中');
    bridge.sendState({ type: 'ready', id: capture.id });
  }

  bridge.onControl(({ type, id }) => {
    release();
    if (type === 'start') {
      const capture = (current = { id });
      void listen(capture).catch((error) => fail(capture, error));
    } else {
      status(type === 'pause' ? '已停麦' : '已关麦');
    }
  });
  window.addEventListener('pagehide', release);
}
