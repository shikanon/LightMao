// Trusted recorder only. Never injected into the game renderer.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('__lightmaoVideoRecorderStopped', () =>
  ipcRenderer.send('lightmao-video-stopped'),
);
contextBridge.exposeInMainWorld('__lightmaoVideoRecorderStarting', () =>
  ipcRenderer.invoke('lightmao-video-starting'),
);
contextBridge.executeInMainWorld({
  func: () => {
    let capture;
    const stopTracks = (state) => {
      state.stream?.getTracks().forEach((track) => track.stop());
      if (state.preview) { state.preview.srcObject = null; state.preview.remove(); }
    };
    const stop = (state, reason) => {
      clearTimeout(state.timer);
      state.stopReason ||= reason;
      if (state.recorder?.state === 'recording') state.recorder.stop();
      else if (!state.recorder) stopTracks(state);
    };
    const api = {
      async start({ maxSeconds, maxBytes, fps, expectedWidth, expectedHeight, includeAudio = false }) {
        if (capture) throw Error('VIDEO_ALREADY_STARTED');
        const state = (capture = { chunks: [], bytes: 0 });
        try {
          state.stream = await navigator.mediaDevices.getDisplayMedia({
            video: {
              frameRate: { ideal: fps, max: fps },
              width: { ideal: expectedWidth, max: expectedWidth },
              height: { ideal: expectedHeight, max: expectedHeight },
            },
            audio: includeAudio
              ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false,
          });
          if (state.stream.getVideoTracks().length !== 1 ||
              state.stream.getAudioTracks().length !== (includeAudio ? 1 : 0))
            throw Error('VIDEO_TRACK_UNAVAILABLE');
          const track = state.stream.getVideoTracks()[0];
          const initial = track.getSettings();
          state.settings = { width: initial.width, height: initial.height,
            frameRate: initial.frameRate, displaySurface: initial.displaySurface };
          // Chromium may report default display dimensions before the first tab frame.
          // Inspect native video-frame metadata before accepting or recording any pixels.
          if (initial.displaySurface !== 'browser') throw Error('VIDEO_SOURCE_UNPROVEN');
          const preview = (state.preview = document.createElement('video'));
          preview.muted = true;
          preview.srcObject = new MediaStream([track]);
          document.body.appendChild(preview);
          const firstFrame = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(Error('VIDEO_FIRST_FRAME_TIMEOUT')), 3000);
            preview.requestVideoFrameCallback((_now, metadata) => {
              clearTimeout(timer);
              resolve({ width: metadata.width, height: metadata.height });
            });
          });
          // Observe rejection before awaiting play, including startup failures.
          firstFrame.catch(() => {});
          await preview.play();
          const first = await firstFrame;
          const settings = track.getSettings();
          state.settings = { width: settings.width, height: settings.height,
            frameRate: settings.frameRate, displaySurface: settings.displaySurface,
            firstFrame: first };
          if (!Number.isInteger(settings.width) || !Number.isInteger(settings.height) ||
              settings.width < 1 || settings.height < 1 || settings.width * settings.height > 4000000 ||
              !Number.isFinite(settings.frameRate) || settings.frameRate <= 0 || settings.frameRate > fps ||
              settings.displaySurface !== 'browser' || first.width !== expectedWidth ||
              first.height !== expectedHeight || settings.width !== first.width || settings.height !== first.height)
            throw Error('VIDEO_SETTINGS_INVALID');
          state.settings = { width: settings.width, height: settings.height, frameRate: settings.frameRate,
            displaySurface: settings.displaySurface };
          const mime = (includeAudio
            ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus']
            : ['video/webm;codecs=vp9', 'video/webm;codecs=vp8'])
            .find((value) => MediaRecorder.isTypeSupported(value));
          if (!mime) throw Error('VIDEO_CODEC_UNAVAILABLE');
          state.includeAudio = includeAudio;
          state.recorder = new MediaRecorder(new MediaStream(state.stream.getTracks()), {
            mimeType: mime, videoBitsPerSecond: 1000000,
            ...(includeAudio ? { audioBitsPerSecond: 64000 } : {}),
          });
          state.done = new Promise((resolve) => {
            state.recorder.addEventListener('stop', () => {
              clearTimeout(state.timer);
              stopTracks(state);
              resolve();
              globalThis.__lightmaoVideoRecorderStopped();
            }, { once: true });
          });
          state.recorder.addEventListener('error', () => {
            state.error = 'VIDEO_RECORDING_FAILED';
            stop(state, 'error');
          });
          for (const capturedTrack of state.stream.getTracks()) capturedTrack.addEventListener('ended', () => {
            if (!state.stopReason) {
              state.error = 'VIDEO_TRACK_ENDED';
              stop(state, 'source-ended');
            }
          }, { once: true });
          state.recorder.addEventListener('dataavailable', (event) => {
            if (state.error || !event.data.size) return;
            state.bytes += event.data.size;
            if (state.bytes > maxBytes) {
              state.error = 'VIDEO_CAPTURE_TOO_LARGE';
              state.chunks = [];
              stop(state, 'byte_limit');
            } else state.chunks.push(event.data);
          });
          // The host acknowledges a monotonic lower bound before recording
          // starts. A delayed executeJavaScript response must not remove pixels
          // already encoded from the host's capture interval.
          if (await globalThis.__lightmaoVideoRecorderStarting() !== true)
            throw Error('VIDEO_SOURCE_UNPROVEN');
          await new Promise((resolve, reject) => {
            state.recorder.addEventListener('start', resolve, { once: true });
            state.recorder.addEventListener('error',
              () => reject(Error('VIDEO_RECORDING_FAILED')), { once: true });
            state.recorder.start(250);
          });
          state.limits = { maxSeconds, maxBytes, fps };
          state.timer = setTimeout(() => stop(state, 'max_seconds'), maxSeconds * 1000);
          return { started: true, settings: state.settings, mime: state.recorder.mimeType };
        } catch (error) {
          state.error = /^VIDEO_[A-Z_]+$/.test(error.message)
            ? error.message : 'VIDEO_CAPTURE_UNAVAILABLE';
          stop(state, 'error');
          stopTracks(state);
          return { status: 'unavailable', reason: state.error, trackSettings: state.settings };
        }
      },
      async finish(stopReason = 'finish') {
        if (stopReason !== 'finish' && stopReason !== 'max_seconds')
          return { status: 'unavailable', reason: 'VIDEO_INVALID_STOP_REASON' };
        const state = capture;
        if (!state) return { status: 'unavailable', reason: 'VIDEO_NOT_STARTED' };
        stop(state, stopReason);
        await state.done;
        if (state.error) return { status: 'unavailable', reason: state.error };
        try {
          const blob = new Blob(state.chunks, { type: state.recorder.mimeType });
          if (!blob.size || blob.size > state.limits.maxBytes) throw Error('VIDEO_INVALID_BYTES');
          const bytes = new Uint8Array(await blob.arrayBuffer());
          let text = '';
          for (let offset = 0; offset < bytes.length; offset += 32768)
            text += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
          return {
            status: 'captured', webmBase64: btoa(text), mime: state.recorder.mimeType,
            settings: state.settings, stopReason: state.stopReason, audioCaptured: state.includeAudio,
          };
        } catch (error) {
          return { status: 'unavailable', reason: /^VIDEO_[A-Z_]+$/.test(error.message)
            ? error.message : 'VIDEO_COLLECTION_FAILED' };
        } finally {
          state.chunks = [];
          stopTracks(state);
        }
      },
      abort() {
        if (!capture) return;
        capture.error = 'VIDEO_CAPTURE_ABORTED';
        stop(capture, 'abort');
        stopTracks(capture);
      },
    };
    Object.defineProperty(globalThis, '__lightmaoVideoRecorder', { value: Object.freeze(api) });
  },
});
