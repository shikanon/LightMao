const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { createHash, randomUUID } = require('node:crypto');

const MAX_BYTES = 4 * 1024 * 1024; // Stays inside the existing 8MiB fixed RPC line budget.
const RECORDER_URL = pathToFileURL(join(__dirname, 'playtest-video-recorder.html')).href;
const reason = (error) =>
  /^VIDEO_[A-Z_]+$/.test(error?.message || '') ? error.message : 'VIDEO_CAPTURE_UNAVAILABLE';
function captureOptions(input) {
  const maxSeconds = input?.maxSeconds, maxBytes = input?.maxBytes ?? MAX_BYTES, fps = input?.fps ?? 30,
    includeAudio = input?.includeAudio ?? false;
  if (!Number.isFinite(maxSeconds) || maxSeconds <= 0 || maxSeconds > 30 ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_BYTES ||
      !Number.isInteger(fps) || fps < 5 || fps > 30 || typeof includeAudio !== 'boolean')
    throw Error('VIDEO_INVALID_LIMITS');
  return { maxSeconds, maxBytes, fps, ...(includeAudio ? { includeAudio: true } : {}) };
}
function capturedBytes(result, limits) {
  const value = result.webmBase64;
  if (typeof value !== 'string' || value.length > 4 * Math.ceil(limits.maxBytes / 3))
    throw Error('VIDEO_CAPTURE_TOO_LARGE');
  const bytes = Buffer.from(value, 'base64');
  if (!bytes.length || bytes.toString('base64') !== value || bytes.length > limits.maxBytes ||
      bytes.subarray(0, 4).toString('hex') !== '1a45dfa3')
    throw Error('VIDEO_INVALID_BYTES');
  const { width, height, frameRate, displaySurface } = result.settings ?? {};
  if (!Number.isInteger(width) || !Number.isInteger(height) ||
      width < 1 || height < 1 || width * height > 4000000 ||
      !Number.isFinite(frameRate) || frameRate <= 0 || frameRate > limits.fps || displaySurface !== 'browser' ||
      !(limits.includeAudio
        ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus']
        : ['video/webm;codecs=vp9', 'video/webm;codecs=vp8']).includes(result.mime) ||
      result.audioCaptured !== !!limits.includeAudio)
    throw Error('VIDEO_SETTINGS_INVALID');
  return {
    webmBase64: value, webmBytes: bytes.length,
    webmSha256: createHash('sha256').update(bytes).digest('hex'),
    mime: result.mime, settings: { width, height, frameRate, displaySurface },
    // Stream settings and wall clocks are not decoded frame timestamps or coverage.
    decodedTimeline: 'not-inspected', audioCaptured: !!limits.includeAudio,
    ...(limits.includeAudio ? { enableLocalEcho: false } : {}), acceptance: false,
  };
}
class PlaytestVideoRecorder {
  constructor(game, prefix) { this.game = game; this.prefix = prefix; }
  sameSource(run) {
    return !this.game.isDestroyed() && !this.game.webContents.isDestroyed() &&
      this.game.webContents.mainFrame === run.frame &&
      this.game.getContentSize()[0] === run.expectedWidth && this.game.getContentSize()[1] === run.expectedHeight &&
      this.game.webContents.getURL() === run.sourceURL && run.sourceURL.startsWith(this.prefix);
  }
  metadata(run) {
    return {
      captureId: run.captureId, sourceWebContentsId: run.sourceWebContentsId,
      sourceURL: run.sourceURL, sourceFrameProcessId: run.sourceFrameProcessId,
      sourceFrameRoutingId: run.sourceFrameRoutingId, hostAudioMuted: true,
      startedAt: run.startedAt, captureReadyAt: run.captureReadyAt,
      startedMonotonicNs: run.startedMonotonicNs,
      captureReadyMonotonicNs: run.captureReadyMonotonicNs,
      ...(run.captureReadyMonotonicNs ?
        { captureClockBoundary: 'host-ack-before-recorder-start' } : {}),
      ...(run.initialTrackSettings ? { initialTrackSettings: run.initialTrackSettings } : {}),
    };
  }
  async start(input) {
    if (this.run && !this.run.collected)
      return { status: 'unavailable', reason: 'VIDEO_ALREADY_STARTED' };
    let limits;
    try { limits = captureOptions(input); }
    catch (error) { return { status: 'unavailable', reason: reason(error) }; }
    if (this.game.isDestroyed() || !this.game.webContents.getURL().startsWith(this.prefix))
      return { status: 'unavailable', reason: 'VIDEO_SOURCE_UNAVAILABLE' };
    const { BrowserWindow, session } = require('electron');
    const run = (this.run = {
      ...limits, captureId: randomUUID(), frame: this.game.webContents.mainFrame,
      sourceFrameProcessId: this.game.webContents.mainFrame.processId,
      sourceFrameRoutingId: this.game.webContents.mainFrame.routingId,
      sourceWebContentsId: this.game.webContents.id, sourceURL: this.game.webContents.getURL(),
      startedAt: new Date().toISOString(), startedMonotonicNs: process.hrtime.bigint().toString(),
      expectedWidth: this.game.getContentSize()[0], expectedHeight: this.game.getContentSize()[1],
      removers: [],
    });
    try {
      this.game.webContents.setAudioMuted(true);
      const partition = session.fromPartition('lightmao-video-' + randomUUID(), { cache: false });
      run.partition = partition;
      run.recorder = new BrowserWindow({
        show: false, width: 240, height: 240,
        webPreferences: {
          session: partition, preload: join(__dirname, 'playtest-video-preload.cjs'),
          sandbox: true, contextIsolation: true, nodeIntegration: false,
          webSecurity: true, backgroundThrottling: false,
        },
      });
      const contents = run.recorder.webContents;
      partition.setPermissionRequestHandler((requester, permission, callback) =>
        callback(requester === contents && permission === 'display-capture'));
      partition.setPermissionCheckHandler((requester, permission) =>
        requester === contents && permission === 'display-capture');
      partition.webRequest.onBeforeRequest((details, callback) =>
        callback({ cancel: details.url !== RECORDER_URL && details.url !== 'about:blank' }));
      run.recorder.setMenu(null);
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      contents.on('will-navigate', (event) => event.preventDefault());
      await run.recorder.loadURL(RECORDER_URL);
      const requester = contents.mainFrame;
      contents.ipc.handle('lightmao-video-starting', (event) => {
        if (event.senderFrame !== requester || run.captureReadyMonotonicNs ||
            run.result || !this.sameSource(run)) return false;
        run.captureReadyAt = new Date().toISOString();
        run.captureReadyMonotonicNs = process.hrtime.bigint().toString();
        return true;
      });
      run.removers.push(() => {
        if (!contents.isDestroyed()) contents.ipc.removeHandler('lightmao-video-starting');
      });
      contents.on('ipc-message', (event, channel) => {
        if (channel !== 'lightmao-video-stopped' || event.senderFrame !== requester || run.result) return;
        run.recordingEndedAt = new Date().toISOString();
        run.recordingEndedMonotonicNs = process.hrtime.bigint().toString();
        void this.finishRun(run);
      });
      partition.setDisplayMediaRequestHandler((request, callback) => {
        const allowed = request.frame === requester && this.sameSource(run) &&
          !run.result && !run.recorder.isDestroyed();
        callback(allowed ? { video: run.frame,
          ...(run.includeAudio ? { audio: run.frame, enableLocalEcho: false } : {}) } : null);
      }, { useSystemPicker: false });
      const abort = () => this.dispose('VIDEO_SOURCE_CHANGED');
      const navigated = (_event, _url, _inPlace, mainFrame) => { if (mainFrame) abort(); };
      const sourceContents = this.game.webContents;
      sourceContents.on('did-start-navigation', navigated);
      sourceContents.on('render-process-gone', abort);
      sourceContents.on('destroyed', abort);
      this.game.on('resize', abort);
      run.removers.push(() => {
        sourceContents.removeListener('did-start-navigation', navigated);
        sourceContents.removeListener('render-process-gone', abort);
        sourceContents.removeListener('destroyed', abort);
        this.game.removeListener('resize', abort);
      });
      const [expectedWidth, expectedHeight] = this.game.getContentSize();
      const started = await this.bounded(run, contents.executeJavaScript(
        'globalThis.__lightmaoVideoRecorder.start(' +
        JSON.stringify({ ...limits, expectedWidth, expectedHeight }) + ')', true));
      if (started?.status === 'unavailable') {
        run.initialTrackSettings = started.trackSettings;
        throw Error(started.reason);
      }
      if (started?.started !== true || !run.captureReadyMonotonicNs ||
          run.result || !this.sameSource(run)) throw Error('VIDEO_SOURCE_CHANGED');
      if (started.settings?.width !== run.expectedWidth || started.settings?.height !== run.expectedHeight)
        throw Error('VIDEO_SETTINGS_INVALID');
      run.timer = setTimeout(() => { void this.finishRun(run, 'max_seconds'); }, limits.maxSeconds * 1000);
      return { status: 'started', ...this.metadata(run), ...limits,
        settings: started.settings, mime: started.mime };
    } catch (error) {
      this.dispose(reason(error));
      return run.result;
    }
  }
  bounded(run, promise) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('VIDEO_CAPTURE_TIMEOUT')), 10000);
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
        if (!this.sameSource(run)) throw Error('VIDEO_SOURCE_CHANGED');
        const recorded = await this.bounded(run, run.recorder.webContents.executeJavaScript(
          'globalThis.__lightmaoVideoRecorder.finish(' + JSON.stringify(stopReason) + ')'));
        if (run.result) return run.result;
        if (!this.sameSource(run)) throw Error('VIDEO_SOURCE_CHANGED');
        if (recorded.status !== 'captured') throw Error(recorded.reason || 'VIDEO_CAPTURE_UNAVAILABLE');
        if (recorded.settings?.width !== run.expectedWidth || recorded.settings?.height !== run.expectedHeight)
          throw Error('VIDEO_SETTINGS_INVALID');
        run.result = {
          status: 'captured', ...this.metadata(run), ...capturedBytes(recorded, run),
          endedAt: run.recordingEndedAt || new Date().toISOString(),
          endedMonotonicNs: run.recordingEndedMonotonicNs || process.hrtime.bigint().toString(),
          stopReason: recorded.stopReason === 'max_seconds' ? 'max_seconds' : 'finish',
        };
      } catch (error) {
        run.result ||= { status: 'unavailable', reason: reason(error), ...this.metadata(run),
          endedAt: new Date().toISOString() };
      } finally { this.cleanup(run); }
      return run.result;
    })();
    return run.finishing;
  }
  async finish() {
    if (!this.run) return { status: 'unavailable', reason: 'VIDEO_NOT_STARTED' };
    const result = await this.finishRun(this.run);
    this.run.collected = true;
    return result;
  }
  cleanup(run) {
    clearTimeout(run.timer); clearTimeout(run.operationTimer);
    for (const remove of run.removers.splice(0)) remove();
    if (!this.game.isDestroyed() && !this.game.webContents.isDestroyed())
      this.game.webContents.setAudioMuted(true);
    if (run.partition) {
      run.partition.setDisplayMediaRequestHandler((_request, callback) => callback(null));
      run.partition.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      run.partition.setPermissionCheckHandler(() => false);
    }
    if (run.recorder && !run.recorder.isDestroyed()) run.recorder.destroy();
  }
  dispose(failure = 'VIDEO_CAPTURE_ABORTED') {
    const run = this.run;
    if (!run) return;
    run.result ||= { status: 'unavailable', reason: failure, ...this.metadata(run),
      endedAt: new Date().toISOString() };
    this.cleanup(run);
  }
}
module.exports = { PlaytestVideoRecorder, captureOptions, capturedBytes };
