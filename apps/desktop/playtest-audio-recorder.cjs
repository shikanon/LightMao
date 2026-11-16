const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { createHash, randomUUID } = require('node:crypto');

const MAX_BYTES = 1800000;
// file: is a secure context for getDisplayMedia; an opaque data: document is not.
const RECORDER_URL = pathToFileURL(join(__dirname, 'playtest-audio-recorder.html')).href;
const reason = (error) =>
  /^AUDIO_[A-Z_]+$/.test(error?.message || '') ? error.message : 'AUDIO_CAPTURE_UNAVAILABLE';

function captureOptions(input) {
  const maxSeconds = input?.maxSeconds,
    maxBytes = input?.maxBytes ?? MAX_BYTES;
  if (
    !Number.isFinite(maxSeconds) ||
    maxSeconds <= 0 ||
    maxSeconds > 30 ||
    !Number.isInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > MAX_BYTES
  )
    throw Error('AUDIO_INVALID_LIMITS');
  return { maxSeconds, maxBytes };
}

function capturedBytes(result, limits) {
  const decode = (value) => {
    if (typeof value !== 'string' || value.length > 4 * Math.ceil(limits.maxBytes / 3))
      throw Error('AUDIO_CAPTURE_TOO_LARGE');
    const bytes = Buffer.from(value, 'base64');
    if (!bytes.length || bytes.toString('base64') !== value) throw Error('AUDIO_INVALID_BYTES');
    return bytes;
  };
  const webm = decode(result.webmBase64),
    wav = decode(result.wavBase64);
  if (webm.length + wav.length > limits.maxBytes || wav.length > 1500000)
    throw Error('AUDIO_CAPTURE_TOO_LARGE');
  if (
    webm.subarray(0, 4).toString('hex') !== '1a45dfa3' ||
    wav.length < 46 ||
    wav.toString('ascii', 0, 4) !== 'RIFF' ||
    wav.readUInt32LE(4) !== wav.length - 8 ||
    wav.toString('ascii', 8, 16) !== 'WAVEfmt ' ||
    wav.readUInt32LE(16) !== 16 ||
    wav.readUInt16LE(20) !== 1 ||
    wav.readUInt16LE(22) !== 1 ||
    wav.readUInt32LE(24) !== 24000 ||
    wav.readUInt32LE(28) !== 48000 ||
    wav.readUInt16LE(32) !== 2 ||
    wav.readUInt16LE(34) !== 16 ||
    wav.toString('ascii', 36, 40) !== 'data' ||
    wav.readUInt32LE(40) !== wav.length - 44 ||
    (wav.length - 44) % 2
  )
    throw Error('AUDIO_INVALID_BYTES');
  const frameCount = (wav.length - 44) / 2;
  if (frameCount / 24000 > limits.maxSeconds + 0.5) throw Error('AUDIO_DURATION_INVALID');
  let peak = 0,
    sum = 0;
  for (let offset = 44; offset < wav.length; offset += 2) {
    const sample = wav.readInt16LE(offset) / 32768;
    peak = Math.max(peak, Math.abs(sample));
    sum += sample * sample;
  }
  const rms = Math.sqrt(sum / frameCount),
    digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
  return {
    webmBase64: webm.toString('base64'),
    wavBase64: wav.toString('base64'),
    webmBytes: webm.length,
    wavBytes: wav.length,
    webmSha256: digest(webm),
    wavSha256: digest(wav),
    sampleRate: 24000,
    channels: 1,
    frameCount,
    durationSeconds: frameCount / 24000,
    peak,
    rms,
    silent: peak <= 0.0001 && rms <= 0.00001,
  };
}

class PlaytestAudioRecorder {
  constructor(game, prefix) {
    this.game = game;
    this.prefix = prefix;
  }
  sameSource(run) {
    return (
      !this.game.isDestroyed() &&
      !this.game.webContents.isDestroyed() &&
      this.game.webContents.mainFrame === run.frame &&
      this.game.webContents.getURL() === run.sourceURL &&
      run.sourceURL.startsWith(this.prefix)
    );
  }
  metadata(run) {
    return {
      captureId: run.captureId,
      sourceWebContentsId: run.sourceWebContentsId,
      sourceURL: run.sourceURL,
      sourceFrameProcessId: run.sourceFrameProcessId,
      sourceFrameRoutingId: run.sourceFrameRoutingId,
      hostAudioMuted: true,
      enableLocalEcho: false,
      startedAt: run.startedAt,
      captureReadyAt: run.captureReadyAt,
      startedMonotonicNs: run.startedMonotonicNs,
    };
  }
  async start(input) {
    if (this.run && !this.run.collected)
      return { status: 'unavailable', reason: 'AUDIO_ALREADY_STARTED' };
    let limits;
    try {
      limits = captureOptions(input);
    } catch (error) {
      return { status: 'unavailable', reason: reason(error) };
    }
    if (this.game.isDestroyed() || !this.game.webContents.getURL().startsWith(this.prefix))
      return { status: 'unavailable', reason: 'AUDIO_SOURCE_UNAVAILABLE' };
    const { BrowserWindow, session } = require('electron');
    const run = (this.run = {
      ...limits,
      captureId: randomUUID(),
      frame: this.game.webContents.mainFrame,
      sourceFrameProcessId: this.game.webContents.mainFrame.processId,
      sourceFrameRoutingId: this.game.webContents.mainFrame.routingId,
      sourceWebContentsId: this.game.webContents.id,
      sourceURL: this.game.webContents.getURL(),
      startedAt: new Date().toISOString(),
      startedMonotonicNs: process.hrtime.bigint().toString(),
      removers: [],
    });
    try {
      this.game.webContents.setAudioMuted(true);
      const partition = session.fromPartition('lightmao-audio-' + randomUUID(), { cache: false });
      run.partition = partition;
      run.recorder = new BrowserWindow({
        show: false,
        width: 240,
        height: 240,
        webPreferences: {
          session: partition,
          preload: join(__dirname, 'playtest-audio-preload.cjs'),
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webSecurity: true,
          backgroundThrottling: false,
        },
      });
      const recorderContents = run.recorder.webContents;
      partition.setPermissionRequestHandler((contents, permission, callback) =>
        callback(contents === recorderContents && permission === 'display-capture'),
      );
      partition.setPermissionCheckHandler(
        (contents, permission) => contents === recorderContents && permission === 'display-capture',
      );
      partition.webRequest.onBeforeRequest((details, callback) =>
        callback({ cancel: details.url !== RECORDER_URL && details.url !== 'about:blank' }),
      );
      run.recorder.setMenu(null);
      recorderContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      recorderContents.on('will-navigate', (event) => event.preventDefault());
      await run.recorder.loadURL(RECORDER_URL);
      const requester = recorderContents.mainFrame;
      recorderContents.on('ipc-message', (event, channel) => {
        if (channel !== 'lightmao-audio-stopped' || event.senderFrame !== requester || run.result)
          return;
        run.recordingEndedAt = new Date().toISOString();
        run.recordingEndedMonotonicNs = process.hrtime.bigint().toString();
        void this.finishRun(run);
      });
      partition.setDisplayMediaRequestHandler(
        (request, callback) => {
          const allowed =
            request.frame === requester &&
            this.sameSource(run) &&
            !run.result &&
            !run.recorder.isDestroyed();
          callback(allowed ? { video: run.frame, audio: run.frame, enableLocalEcho: false } : null);
        },
        { useSystemPicker: false },
      );
      const abort = () => this.dispose('AUDIO_SOURCE_CHANGED');
      const navigated = (_event, _url, _inPlace, mainFrame) => {
        if (mainFrame) abort();
      };
      const sourceContents = this.game.webContents;
      sourceContents.on('did-start-navigation', navigated);
      sourceContents.on('render-process-gone', abort);
      sourceContents.on('destroyed', abort);
      run.removers.push(() => {
        sourceContents.removeListener('did-start-navigation', navigated);
        sourceContents.removeListener('render-process-gone', abort);
        sourceContents.removeListener('destroyed', abort);
      });
      await this.bounded(
        run,
        recorderContents.executeJavaScript(
          'globalThis.__lightmaoAudioRecorder.start(' + JSON.stringify(limits) + ')',
          true,
        ),
      );
      if (run.result || !this.sameSource(run)) throw Error('AUDIO_SOURCE_CHANGED');
      run.captureReadyAt = new Date().toISOString();
      run.timer = setTimeout(() => {
        void this.finishRun(run, 'max_seconds');
      }, limits.maxSeconds * 1000);
      return { status: 'started', ...this.metadata(run), ...limits };
    } catch (error) {
      this.dispose(reason(error));
      return run.result;
    }
  }
  bounded(run, promise) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('AUDIO_CAPTURE_TIMEOUT')), 10000);
      run.operationTimer = timer;
      promise.then(resolve, reject).finally(() => {
        clearTimeout(timer);
        if (run.operationTimer === timer) run.operationTimer = undefined;
      });
    });
  }
  async finishRun(run, stopReason = 'finish') {
    if (run.result) return run.result;
    if (run.finishing) return run.finishing;
    run.finishing = (async () => {
      try {
        if (!this.sameSource(run)) throw Error('AUDIO_SOURCE_CHANGED');
        const recorded = await this.bounded(
          run,
          run.recorder.webContents.executeJavaScript(
            'globalThis.__lightmaoAudioRecorder.finish(' + JSON.stringify(stopReason) + ')',
          ),
        );
        if (run.result) return run.result;
        if (!this.sameSource(run)) throw Error('AUDIO_SOURCE_CHANGED');
        if (recorded.status !== 'captured')
          throw Error(recorded.reason || 'AUDIO_CAPTURE_UNAVAILABLE');
        run.result = {
          status: 'captured',
          ...this.metadata(run),
          ...capturedBytes(recorded, run),
          endedAt: run.recordingEndedAt || new Date().toISOString(),
          endedMonotonicNs: run.recordingEndedMonotonicNs || process.hrtime.bigint().toString(),
          stopReason: recorded.stopReason === 'max_seconds' ? 'max_seconds' : 'finish',
        };
      } catch (error) {
        run.result ||= {
          status: 'unavailable',
          reason: reason(error),
          ...this.metadata(run),
          endedAt: new Date().toISOString(),
        };
      } finally {
        this.cleanup(run);
      }
      return run.result;
    })();
    return run.finishing;
  }
  async finish() {
    if (!this.run) return { status: 'unavailable', reason: 'AUDIO_NOT_STARTED' };
    const result = await this.finishRun(this.run);
    this.run.collected = true;
    return result;
  }
  cleanup(run) {
    clearTimeout(run.timer);
    clearTimeout(run.operationTimer);
    for (const remove of run.removers.splice(0)) remove();
    if (!this.game.isDestroyed() && !this.game.webContents.isDestroyed())
      this.game.webContents.setAudioMuted(true);
    if (run.partition) {
      run.partition.setDisplayMediaRequestHandler((_request, callback) => callback(null));
      run.partition.setPermissionRequestHandler((_contents, _permission, callback) =>
        callback(false),
      );
      run.partition.setPermissionCheckHandler(() => false);
    }
    // Destroying the private recorder ends every capture track, including in-flight starts.
    if (run.recorder && !run.recorder.isDestroyed()) run.recorder.destroy();
  }
  dispose(failure = 'AUDIO_CAPTURE_ABORTED') {
    const run = this.run;
    if (!run) return;
    run.result ||= {
      status: 'unavailable',
      reason: failure,
      ...this.metadata(run),
      endedAt: new Date().toISOString(),
    };
    this.cleanup(run);
  }
}

module.exports = { PlaytestAudioRecorder, captureOptions, capturedBytes };
