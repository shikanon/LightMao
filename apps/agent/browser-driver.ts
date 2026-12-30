import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { resolve, basename } from 'node:path';
import { once } from 'node:events';
import { browserWorkerEntrypoint } from './browser-runtime.ts';
import type { BrowserVideoStart, BrowserVideoResult } from '../../packages/shared/playtest-video.ts';
import { isDeepStrictEqual } from 'node:util';
import { browserInputReceiptSchema, type BrowserInputCommand } from '../../packages/shared/browser-input-replay.ts';
import {
  playtestViewportReceiptSchema,
  browserFailureDiagnosticSchema,
  browserFailureOperationSchema,
  type DecisionObservation,
  type PlaytestViewportReceipt,
  type BrowserRenderingCapture,
} from '../../packages/shared/system-one.ts';

export type BrowserInput = { expectedDownloads?: number } & (
  | { action: 'activate'; actionId: string; text?: string }
  | { action: 'upload'; actionId: string; files: string[]; origin: string; directory?: boolean; chooserWaitMs?: number }
  | { action: 'click'; x: number; y: number }
  | { action: 'press'; key: string; durationMs?: number }
  | { action: 'scroll'; deltaY: number }
  | { action: 'back' | 'forward' | 'reload' });
export type BrowserTransfer = {
  batch: string; id: string; state: string; path: string; bytes: number; sha256?: string; verified?: boolean;
  candidateBatches?: string[];
};

export interface BrowserView {
  visible: boolean;
  background?: boolean;
  permissionNotice?: string;
  permissionPending?: boolean;
  networkFailures?: { origin: string; code: string; resource: string }[];
  popup?: { depth: number; returned?: boolean };
  sandbox: boolean;
  contextIsolation: boolean;
  nodeIntegration: boolean;
  viewport: { width: number; height: number };
  canGoBack: boolean;
  canGoForward: boolean;
  observation: DecisionObservation & {
    sourceTruncationReasons?: string[];
    uploads?: { id: string; label: string; multiple: boolean; accept: string; directory?: boolean; scope?: string }[];
  };
  fileSelection?: { count: number; verified: boolean; mode?: 'directory-list' };
  download?: { state: string; path: string; bytes: number };
  downloads?: BrowserTransfer[];
  downloadBatches?: { batch: string; expected: number; missing: number; expired: boolean }[];
}

interface BrowserAudioSource {
  captureId: string;
  sourceWebContentsId: number;
  sourceURL: string;
  sourceFrameProcessId: number;
  sourceFrameRoutingId: number;
  hostAudioMuted: true;
  enableLocalEcho: false;
  startedAt: string;
  captureReadyAt?: string;
  startedMonotonicNs: string;
}
export type BrowserAudioStart =
  | ({ status: 'started'; maxSeconds: number; maxBytes: number } & BrowserAudioSource)
  | ({ status: 'unavailable'; reason: string } & Partial<BrowserAudioSource>);
export type BrowserAudioCaptureResult =
  | (BrowserAudioSource & {
      status: 'captured';
      webmBase64: string;
      wavBase64: string;
      webmBytes: number;
      wavBytes: number;
      webmSha256: string;
      wavSha256: string;
      sampleRate: number;
      channels: number;
      frameCount: number;
      durationSeconds: number;
      peak: number;
      rms: number;
      silent: boolean;
      endedAt: string;
      endedMonotonicNs: string;
      stopReason: 'max_seconds' | 'finish';
    })
  | ({ status: 'unavailable'; reason: string; endedAt?: string } & Partial<BrowserAudioSource>);

/** Fixed RPC into an ephemeral Electron renderer. No caller-supplied code or selectors. */
export class BrowserDriver {
  private child: ChildProcessWithoutNullStreams;
  private sequence = 0;
  private pending = new Map<
    number,
    {
      resolve: (value: any) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
      operation: string;
    }
  >();
  private closed = false;
  private exited = false;
  // GUI Electron on Windows sees EOF on stdin even with a pipe attached.
  private readonly ipc = process.platform === 'win32';
  private confirmedInputs = 0;
  readonly done: Promise<unknown>;
  static builtIn(profile: string, electronPath?: string) {
    return new BrowserDriver(profile, electronPath, import.meta.dirname, true);
  }
  constructor(profile: string, electronPath?: string, runtimeDirectory = import.meta.dirname,
    private readonly builtIn = false) {
    const main = browserWorkerEntrypoint(runtimeDirectory);
    const require = createRequire(import.meta.url);
    const executable =
      electronPath || (process.versions.electron ? process.execPath : require('electron'));
    if (typeof executable !== 'string')
      throw Error(builtIn ? '内置浏览器需要随应用提供的桌面运行时。' : '浏览器试玩需要桌面运行时');
    const args = [
      ...(/^electron(?:\.exe)?$/i.test(basename(executable)) ? [main] : []),
      '--lightmao-playtest-worker',
      '--lightmao-playtest-profile=' + profile,
      // The built-in browser resolves public origins in the host. No
      // Chromium DNS fallback, system proxies, or direct UDP peer connections.
      ...(builtIn ? [
        '--lightmao-builtin-browser', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--no-proxy-server', '--disable-quic',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      ] : []),
      // Fractional desktop scaling rounds Electron's content bounds on Windows.
      // Keep the isolated renderer's CSS viewport and captured pixels identical.
      ...(process.platform === 'win32' ? ['--force-device-scale-factor=1'] : []),
    ];
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin', LANG: 'zh_CN.UTF-8' };
    if (this.ipc) Object.assign(env, {
      SystemRoot: process.env.SystemRoot, PATH: process.env.SystemRoot + '\\System32',
      TEMP: profile, TMP: profile, LOCALAPPDATA: profile, APPDATA: profile, USERPROFILE: profile,
    });
    for (const name of ['HOME', 'TMPDIR', 'USER', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR'])
      if (process.env[name]) env[name] = process.env[name];
    this.child = spawn(executable, args, {
      env,
      stdio: this.ipc ? ['pipe', 'pipe', 'pipe', 'ipc'] : ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      cwd: resolve('.'),
    }) as ChildProcessWithoutNullStreams; // stdin/out/err are all pipes, including with the extra IPC fd.
    this.done = once(this.child, 'exit').catch(() => {});
    const receive = (line: string) => {
      if (line.length > 8 * 1024 * 1024) return;
      let data;
      try {
        data = JSON.parse(line);
      } catch {
        return;
      }
      const p = this.pending.get(data.id);
      if (!p) return;
      this.pending.delete(data.id);
      clearTimeout(p.timer);
      if (data.ok) p.resolve(data.result);
      else {
        const viewport = playtestViewportReceiptSchema.safeParse(data.viewportReceipt);
        const failure = browserFailureDiagnosticSchema.safeParse(data.browserFailure);
        p.reject(
          Object.assign(Error(data.error || '浏览器动作未执行'), {
            outcome: data.outcome,
            ...(typeof data.filesDispatched === 'boolean' && { filesDispatched: data.filesDispatched }),
            ...(viewport.success ? { viewportReceipt: viewport.data } : {}),
            ...(failure.success && failure.data.boundary === 'worker' &&
              failure.data.commandId === data.id &&
              failure.data.operation === this.operation(p.operation) &&
              failure.data.outcome === data.outcome
              ? { browserFailure: failure.data } : {}),
          }),
        );
      }
    };
    if (this.ipc) {
      this.child.stdout.resume();
      this.child.on('message', line => { if (typeof line === 'string') receive(line); });
    } else createInterface({ input: this.child.stdout }).on('line', receive);
    this.child.stderr.resume();
    const failed = () => {
      this.exited = true;
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(this.transportFailure(this.builtIn ? '内置浏览器窗口已关闭，请重新打开。' : '浏览器试玩进程已结束', id, p.operation, 'worker-ended'));
      }
      this.pending.clear();
    };
    this.child.on('error', failed);
    this.child.on('exit', failed);
    this.child.stdin.on('error', () => {});
  }
  private operation(op: string) {
    if (this.builtIn && op === 'browser_observe') return 'observe';
    if (this.builtIn && op === 'browser_input') return 'act';
    const parsed = browserFailureOperationSchema.safeParse(op);
    return parsed.success ? parsed.data : 'unsupported' as const;
  }
  private transportFailure(
    message: string, id: number, op: string,
    reason: 'worker-ended' | 'rpc-timeout' | 'driver-closed',
  ) {
    return Object.assign(Error(message), {
      ...(this.builtIn ? { outcome: reason === 'driver-closed' ? 'not_executed' : 'unknown' } : {}),
      browserFailure: browserFailureDiagnosticSchema.parse({
        protocol: 'browser-rpc-failure-v1', provenance: 'host-browser-rpc', boundary: 'driver',
        commandId: id, operation: this.operation(op),
        stage: reason === 'driver-closed' ? 'rpc-dispatch' : 'rpc-response',
        reason, outcome: this.builtIn && reason === 'driver-closed' ? 'not_executed' : 'unknown', observedAt: new Date().toISOString(), acceptance: false,
      }),
    });
  }
  request<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
    if (this.closed || this.exited)
      return Promise.reject(this.transportFailure(this.builtIn ? '内置浏览器窗口已关闭，请重新打开。' : '试玩已关闭或进程已结束', this.sequence + 1, op, 'driver-closed'));
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(this.transportFailure('浏览器观察/动作超过时限', id, op, 'rpc-timeout'));
      }, op === 'browser_input' && (args.input as BrowserInput | undefined)?.action === 'upload'
        ? ((args.input as { chooserWaitMs?: number }).chooserWaitMs ?? 30000) + 20000 : 20000);
      this.pending.set(id, { resolve, reject, timer, operation: op });
      const request = JSON.stringify({ id, op, ...args });
      if (this.ipc) this.child.send(request);
      else this.child.stdin.write(request + '\n');
    });
  }
  initBrowser(url: string, options: {
    fullAccess?: boolean;
    allowedOrigins?: string[];
    reveal?: boolean;
    background?: boolean;
    resourceScope?: string;
    viewport?: { width: number; height: number };
  } = {}) {
    if (!this.builtIn) throw Error('请使用独立的内置浏览器实例。');
    return this.request<BrowserView>('init', {
      url, allowedOrigins: options.allowedOrigins, fullAccess: options.fullAccess === true, resourceScope: options.resourceScope,
      viewport: options.viewport, visible: !options.background, background: options.background,
    });
  }
  browserObserve() {
    return this.request<BrowserView>('browser_observe');
  }
  browserVisible() {
    return this.request<boolean>('browser_observe', { visibilityOnly: true });
  }
  browserInput(observationId: string, input: BrowserInput) {
    return this.request<BrowserView>('browser_input', { observationId, input });
  }
  init(
    url: string,
    visible = false,
    viewport?: { width: number; height: number },
    resourceScope?: string,
    motionPaths?: string[],
    visualAssets = false,
  ) {
    return this.request<{
      pid: number;
      loadMs?: number;
      contextIsolation: boolean;
      sandbox: boolean;
      nodeIntegration: boolean;
      observation: DecisionObservation;
    }>('init', {
      url, visible, ...(viewport ? { viewport } : {}), resourceScope, motionPaths,
      ...(visualAssets ? { visualAssets } : {}),
    });
  }
  motionSample() {
    return this.request<unknown>('motion_sample');
  }
  observe() {
    return this.request<DecisionObservation>('observe');
  }
  initMonitor(url: string) {
    return this.request('init', { url, monitor: true, visible: false });
  }
  monitorScreenshot() {
    return this.request<{
      base64: string;
      thumbnail: string;
      errors: string[];
      url: string;
      viewportReceipt?: PlaytestViewportReceipt;
    }>('monitor_screenshot');
  }
  async act(observationId: string, actionId: string, text?: string, expectedCommand?: BrowserInputCommand) {
    const rpcCommandId = this.sequence + 1;
    const after = await this.request<{ observation: DecisionObservation; executed: string; receipt: unknown }>('act', {
      observationId,
      actionId,
      ...(text !== undefined ? { text } : {}),
      ...(expectedCommand ? { expectedCommand } : {}),
    });
    const receipt = browserInputReceiptSchema.safeParse(after.receipt);
    if (!receipt.success || receipt.data.observationId !== observationId ||
      receipt.data.afterObservationId !== after.observation?.id ||
      receipt.data.rpcCommandId !== rpcCommandId ||
      receipt.data.commandIndex !== this.confirmedInputs + 1 ||
      receipt.data.command.actionId !== actionId ||
      receipt.data.command.operation !== after.executed ||
      (expectedCommand && !isDeepStrictEqual(receipt.data.command, expectedCommand)))
      throw Object.assign(Error('浏览器输入回执未确认'), { outcome: 'unknown' });
    this.confirmedInputs++;
    return { ...after, receipt: receipt.data };
  }
  screenshot(observationId?: string) {
    return this.request<{
      base64: string;
      thumbnail?: string;
      errors: string[];
      viewportReceipt?: PlaytestViewportReceipt;
      rendering?: BrowserRenderingCapture;
    }>('screenshot', observationId === undefined ? {} : { observationId });
  }
  diagnostics() {
    return this.request<{ errors: string[] }>('diagnostics');
  }
  startAudioCapture(options: { maxSeconds: number; maxBytes?: number }) {
    return this.request<BrowserAudioStart>('audio_start', options);
  }
  finishAudioCapture() {
    return this.request<BrowserAudioCaptureResult>('audio_finish');
  }
  startVideoCapture(options: { maxSeconds: number; maxBytes?: number; fps?: number; includeAudio?: boolean }) {
    return this.request<BrowserVideoStart>('video_start', options);
  }
  finishVideoCapture() {
    return this.request<BrowserVideoResult>('video_finish');
  }
  async close() {
    if (this.closed) {
      await this.done;
      return;
    }
    this.closed = true;
    if (this.ipc && this.child.connected) this.child.disconnect();
    this.child.stdin.end();
    const timer = setTimeout(() => {
      if (this.child.exitCode === null) this.child.kill('SIGTERM');
    }, 2000);
    await this.done;
    clearTimeout(timer);
  }
}
