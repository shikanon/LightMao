// Trusted recorder only. This preload is never attached to the game renderer.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('__lightmaoAudioRecorderStopped', () =>
  ipcRenderer.send('lightmao-audio-stopped'),
);

contextBridge.executeInMainWorld({
  func: () => {
    let capture;
    const stopTracks = (state) => state.stream?.getTracks().forEach((track) => track.stop());
    const base64 = (bytes) => {
      let text = '';
      for (let offset = 0; offset < bytes.length; offset += 32768)
        text += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
      return btoa(text);
    };
    const stop = (state, reason) => {
      clearTimeout(state.timer);
      state.stopReason ||= reason;
      if (state.recorder?.state === 'recording') state.recorder.stop();
      else if (!state.recorder) stopTracks(state);
    };
    const api = {
      async start({ maxSeconds, maxBytes }) {
        if (capture) throw Error('AUDIO_ALREADY_STARTED');
        const state = (capture = { chunks: [], bytes: 0 });
        try {
          // Native handler selects one owned WebContents, never a microphone or loopback.
          state.stream = await navigator.mediaDevices.getDisplayMedia({
            video: { frameRate: { max: 1 } },
            audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
          });
          if (state.stream.getAudioTracks().length !== 1) throw Error('AUDIO_TRACK_UNAVAILABLE');
          // getDisplayMedia requires video, but this recorder only consumes audio.
          // Release its unused video track before another recorder captures the
          // same WebContents; keeping it alive limits that shared source to 1fps.
          state.stream.getVideoTracks().forEach((track) => track.stop());
          const mime = 'audio/webm;codecs=opus';
          if (!MediaRecorder.isTypeSupported(mime)) throw Error('AUDIO_CODEC_UNAVAILABLE');
          state.recorder = new MediaRecorder(new MediaStream(state.stream.getAudioTracks()), {
            mimeType: mime,
            audioBitsPerSecond: 64000,
          });
          state.done = new Promise((resolve) => {
            state.recorder.addEventListener(
              'stop',
              () => {
                clearTimeout(state.timer);
                stopTracks(state);
                resolve();
                globalThis.__lightmaoAudioRecorderStopped();
              },
              { once: true },
            );
          });
          state.recorder.addEventListener('error', () => {
            state.error = 'AUDIO_RECORDING_FAILED';
            stop(state, 'error');
          });
          state.recorder.addEventListener('dataavailable', (event) => {
            if (state.error || !event.data.size) return;
            state.bytes += event.data.size;
            if (state.bytes > maxBytes) {
              state.error = 'AUDIO_CAPTURE_TOO_LARGE';
              state.chunks = [];
              stop(state, 'byte_limit');
            } else state.chunks.push(event.data);
          });
          await new Promise((resolve, reject) => {
            state.recorder.addEventListener('start', resolve, { once: true });
            state.recorder.addEventListener(
              'error',
              () => reject(Error('AUDIO_RECORDING_FAILED')),
              {
                once: true,
              },
            );
            state.recorder.start(250);
          });
          state.timer = setTimeout(() => stop(state, 'max_seconds'), maxSeconds * 1000);
          state.limits = { maxSeconds, maxBytes };
          return { started: true };
        } catch (error) {
          state.error = /^AUDIO_[A-Z_]+$/.test(error.message)
            ? error.message
            : 'AUDIO_CAPTURE_UNAVAILABLE';
          stop(state, 'error');
          stopTracks(state);
          throw Error(state.error);
        }
      },
      async finish(stopReason = 'finish') {
        if (stopReason !== 'finish' && stopReason !== 'max_seconds')
          return { status: 'unavailable', reason: 'AUDIO_INVALID_STOP_REASON' };
        const state = capture;
        if (!state) return { status: 'unavailable', reason: 'AUDIO_NOT_STARTED' };
        stop(state, stopReason);
        await state.done;
        if (state.error) return { status: 'unavailable', reason: state.error };
        try {
          const blob = new Blob(state.chunks, { type: state.recorder.mimeType });
          const original = await blob.arrayBuffer();
          if (!original.byteLength) throw Error('AUDIO_EMPTY_RECORDING');
          // Decode real captured bytes, then derive a bounded 24kHz mono PCM16 WAV.
          // OfflineAudioContext never connects captured audio to the speakers.
          const decoded = await new OfflineAudioContext(1, 1, 24000).decodeAudioData(
            original.slice(0),
          );
          if (
            !decoded.length ||
            decoded.numberOfChannels > 8 ||
            decoded.duration > state.limits.maxSeconds + 0.5
          )
            throw Error('AUDIO_DURATION_INVALID');
          const wav = new Uint8Array(44 + decoded.length * 2);
          if (wav.length > 1500000 || wav.length + original.byteLength > state.limits.maxBytes)
            throw Error('AUDIO_CAPTURE_TOO_LARGE');
          const view = new DataView(wav.buffer);
          const text = (offset, value) => {
            for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
          };
          text(0, 'RIFF');
          view.setUint32(4, wav.length - 8, true);
          text(8, 'WAVE');
          text(12, 'fmt ');
          view.setUint32(16, 16, true);
          view.setUint16(20, 1, true);
          view.setUint16(22, 1, true);
          view.setUint32(24, 24000, true);
          view.setUint32(28, 48000, true);
          view.setUint16(32, 2, true);
          view.setUint16(34, 16, true);
          text(36, 'data');
          view.setUint32(40, decoded.length * 2, true);
          const channels = Array.from({ length: decoded.numberOfChannels }, (_, channel) =>
            decoded.getChannelData(channel),
          );
          for (let frame = 0; frame < decoded.length; frame++) {
            let sample = 0;
            for (const channel of channels) sample += channel[frame] / channels.length;
            if (!Number.isFinite(sample)) throw Error('AUDIO_INVALID_PCM');
            view.setInt16(
              44 + frame * 2,
              Math.round(Math.max(-1, Math.min(1, sample)) * 32767),
              true,
            );
          }
          return {
            status: 'captured',
            webmBase64: base64(new Uint8Array(original)),
            wavBase64: base64(wav),
            stopReason: state.stopReason,
          };
        } catch (error) {
          return {
            status: 'unavailable',
            reason: /^AUDIO_[A-Z_]+$/.test(error.message) ? error.message : 'AUDIO_DECODE_FAILED',
          };
        } finally {
          state.chunks = [];
          stopTracks(state);
        }
      },
      abort() {
        if (!capture) return;
        capture.error = 'AUDIO_CAPTURE_ABORTED';
        stop(capture, 'abort');
        stopTracks(capture);
      },
    };
    Object.defineProperty(globalThis, '__lightmaoAudioRecorder', { value: Object.freeze(api) });
  },
});
