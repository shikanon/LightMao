import { createHash } from 'node:crypto';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PlaytestJob } from '../../packages/shared/types.ts';
import type { BrowserVideoStart, BrowserVideoResult, PlaytestVideoSample, BrowserAudiovisualAudio } from '../../packages/shared/playtest-video.ts';
import type { DecisionObservation } from '../../packages/shared/system-one.ts';
import { decodeCapturedVideo } from './video-evidence.ts';
import type { IsolatedExecutor } from './isolation.ts';
import { playtestConditionMatches } from './playtest-conditions.ts';
import { decodeCapturedAudiovisual, sealAudiovisualAudio, readAudiovisualAudioParent } from './playtest-video-audio.ts';

const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
function must(value: unknown, reason: string): asserts value { if (!value) throw Error(reason); }
const identity = ({ manifestSha256: _, ...body }: PlaytestVideoSample) => body;
const marker = (job: PlaytestJob, observation: DecisionObservation) => ({
  observationId: observation.id, observedAt: observation.runtimeDiagnostics?.observedAt || new Date().toISOString(),
  step: job.steps, ...(typeof observation.gameState?.phase === 'string' ? { phase: observation.gameState.phase.slice(0, 80) } : {}),
  phaseProvenance: 'game-declared-untrusted' as const,
});
export async function sealPlaytestVideo(options: {
  directory: string; job: PlaytestJob; slot: number;
  started: Extract<BrowserVideoStart, { status: 'started' }>;
  result: Extract<BrowserVideoResult, { status: 'captured' }>;
  startObservation: PlaytestVideoSample['startObservation']; endObservation?: PlaytestVideoSample['startObservation'];
  executor: IsolatedExecutor; binary: { path: string; sha256: string };
}) {
  const { started, result, job } = options;
  for (const key of ['captureId', 'sourceWebContentsId', 'sourceURL', 'sourceFrameProcessId', 'sourceFrameRoutingId',
    'startedAt', 'startedMonotonicNs', 'captureReadyAt', 'captureReadyMonotonicNs', 'captureClockBoundary'] as const)
    must(started[key] === result[key], '视频启动与收取的原生来源或时钟不匹配');
  must(options.slot >= 0 && options.slot < 3 && Number.isInteger(options.slot), '视频窗口超出3段预算');
  must(started.maxSeconds > 0 && started.maxSeconds <= 30 && started.maxBytes > 0 &&
    started.maxBytes <= 4 * 1024 * 1024 && result.audioCaptured === !!started.includeAudio &&
    (!started.includeAudio || result.enableLocalEcho === false) &&
    result.hostAudioMuted === true && result.acceptance === false, '原生视频预算或模态无效');
  must(result.webmBase64.length <= 4 * Math.ceil(started.maxBytes / 3), '视频回包超出媒体预算');
  const bytes = Buffer.from(result.webmBase64, 'base64');
  must(bytes.toString('base64') === result.webmBase64 && bytes.length <= started.maxBytes &&
    bytes.length === result.webmBytes && hash(bytes) === result.webmSha256 &&
    bytes.subarray(0, 4).toString('hex') === '1a45dfa3', '原生视频实际字节不匹配');
  must(/^\d{1,24}$/.test(result.endedMonotonicNs) && /^\d{1,24}$/.test(result.captureReadyMonotonicNs),
    '视频宿主时间缺失');
  const elapsed = Number(BigInt(result.endedMonotonicNs) - BigInt(result.captureReadyMonotonicNs)) / 1e9;
  must(Number.isFinite(elapsed) && elapsed >= 0 && Number.isFinite(Date.parse(job.startedAt)) &&
    Date.parse(result.captureReadyAt) >= Date.parse(result.startedAt) &&
    Date.parse(result.endedAt) >= Date.parse(result.captureReadyAt), '视频宿主时间倒置');
  must(JSON.stringify(started.settings) === JSON.stringify(result.settings) &&
    result.settings.displaySurface === 'browser', '视频视口来源已变化');
  const id = 'video-' + options.slot;
  await writeFile(join(options.directory, id + '.webm'), bytes, { flag: 'wx', mode: 0o600 });
  const { webmBase64: _media, ...captureResult } = result;
  const captureReceipt = JSON.stringify({
    version: 'playtest-video-capture-diagnostic-v1', playtestId: job.id,
    sourceSha256: job.sourceSha256, started, result: captureResult,
    elapsedSeconds: elapsed, acceptance: false,
  });
  must(Buffer.byteLength(captureReceipt) <= 32000, '视频捕获诊断超出预算');
  await writeFile(join(options.directory, id + '.capture.json'), captureReceipt, { flag: 'wx', mode: 0o600 });
  // Saved bytes survive decode failures, but no successful sample is published.
  const decodeOptions = {
    executor: options.executor, binary: options.binary, folder: options.directory, filename: id + '.webm',
  };
  const decoded: Awaited<ReturnType<typeof decodeCapturedVideo>> & { audio?: BrowserAudiovisualAudio } = started.includeAudio
    ? await decodeCapturedAudiovisual({ ...decodeOptions, id })
    : await decodeCapturedVideo(decodeOptions);
  const audio = decoded.audio;
  const span = decoded.lastSeconds - decoded.firstSeconds;
  const checks = {
    dimensions: decoded.width === result.settings.width && decoded.height === result.settings.height,
    secondsBudget: span <= started.maxSeconds + 0.25,
    hostElapsed: span <= elapsed + 0.25,
    ...(audio ? { audioSecondsBudget: audio.lastEndSeconds <= started.maxSeconds + 0.5,
      audioHostElapsed: audio.lastEndSeconds <= elapsed + 0.5 } : {}),
  };
  if (!Object.values(checks).every(Boolean)) {
    await writeFile(join(options.directory, id + '.rejection.json'), JSON.stringify({
      version: 'playtest-video-rejection-diagnostic-v1', checks, decoded,
      expectedSettings: result.settings, elapsedSeconds: elapsed, maxSeconds: started.maxSeconds,
      toleranceSeconds: 0.25, webmSha256: result.webmSha256, decoderSha256: options.binary.sha256,
      acceptance: false,
    }), { flag: 'wx', mode: 0o600 });
    throw Error(!checks.dimensions ? `视频解码尺寸不匹配：${decoded.width}×${decoded.height}` :
      !checks.secondsBudget ? `视频解码超出时长预算：${span.toFixed(3)}s` :
        `视频解码超出宿主捕获范围：${span.toFixed(3)}s > ${elapsed.toFixed(3)}s + 0.250s`);
  }
  const { width: _, height: __, ...decodedBody } = decoded;
  const { audio: _audio, ...timeline } = decodedBody;
  const { status: ___, maxSeconds: ____, maxBytes: _____, settings: ______, fps: _______, mime: ________,
    includeAudio: _includeAudio, ...source } = started;
  const body: Omit<PlaytestVideoSample, 'manifestSha256'> = {
    id, playtestId: job.id, projectId: job.projectId, sessionId: job.sessionId, sourceSha256: job.sourceSha256,
    source, endedAt: result.endedAt, endedMonotonicNs: result.endedMonotonicNs, stopReason: result.stopReason,
    offsetSeconds: Math.max(0, (Date.parse(result.captureReadyAt) - Date.parse(job.startedAt)) / 1000),
    webm: { bytes: bytes.length, sha256: hash(bytes), mime: result.mime },
    settings: result.settings, timeline, decoderSha256: options.binary.sha256,
    startObservation: options.startObservation, ...(options.endObservation ? { endObservation: options.endObservation } : {}),
    provenance: 'host-webcontents-video-capture', audioCaptured: !!audio,
    ...(audio ? { audio } : {}), acceptance: false,
  };
  const sample: PlaytestVideoSample = { ...body, manifestSha256: hash(JSON.stringify(body)) };
  await writeFile(join(options.directory, id + '.json'), JSON.stringify(sample), { flag: 'wx', mode: 0o600 });
  return sample;
}
export async function readPlaytestVideo(directory: string, job: PlaytestJob, clipId?: string) {
  const sample = clipId ? job.videoCapture?.samples.find((item) => item.id === clipId) : job.videoCapture?.samples.at(-1);
  must(sample && /^video-[0-2]$/.test(sample.id), '没有已封存的原生连续录像，未用截图或绘制计数替代');
  must(sample.playtestId === job.id && sample.projectId === job.projectId && sample.sessionId === job.sessionId &&
    sample.sourceSha256 === job.sourceSha256 && hash(JSON.stringify(identity(sample))) === sample.manifestSha256,
    '视频来源或清单身份不匹配');
  const load = async (suffix: string, limit: number) => {
    const path = join(directory, sample.id + suffix), stat = await lstat(path);
    must(stat.isFile() && !stat.isSymbolicLink() && stat.size <= limit, '视频文件类型或字节预算无效');
    return readFile(path);
  };
  must(JSON.stringify(JSON.parse((await load('.json', 128000)).toString())) === JSON.stringify(sample),
    '已封存视频清单变化');
  const bytes = await load('.webm', 4 * 1024 * 1024);
  must(hash(bytes) === sample.webm.sha256 && bytes.length === sample.webm.bytes, '已封存视频实际字节变化');
  must(sample.audioCaptured === !!sample.audio, '联合视频模态与原清单不符');
  if (sample.audio) {
    const audio = job.audioCapture?.samples.find(s => s.id === sample.audio!.clipId);
    must(audio, '联合视频对应音轨未封存');
    await readAudiovisualAudioParent(directory, job, audio);
  }
  return { bytes, metadata: sample };
}
export class PlaytestVideoSampler {
  private active?: { started: Extract<BrowserVideoStart, { status: 'started' }>; marker: PlaytestVideoSample['startObservation'] };
  private attempts = 0;
  private finished = false;
  constructor(private options: {
    job: PlaytestJob; directory: string; url: string; seconds: number; save: () => void;
    executor: IsolatedExecutor; binary: { path: string; sha256: string };
    driver: { startVideoCapture: (options: { maxSeconds: number; includeAudio?: boolean }) => Promise<BrowserVideoStart>;
      finishVideoCapture: () => Promise<BrowserVideoResult> };
  }) {
    options.job.videoCapture = { status: 'pending', requestedSeconds: options.seconds, samples: [],
      provenance: 'host-webcontents-video-capture', audioCaptured: false, acceptance: false };
    if (options.job.videoSample?.includeAudio) options.job.audioCapture = {
      status: 'pending', requestedSeconds: options.seconds, maxSamples: 3, samples: [],
      provenance: 'host-webcontents-audio-capture', playbackMuted: true, acceptance: false,
    };
  }
  private failure(error: unknown) {
    const state = this.options.job.videoCapture!;
    state.reason = (error instanceof Error ? error.message : '原生录像不可用').slice(0, 240);
    state.status = state.samples.length ? 'available' : 'unavailable';
    if (this.options.job.videoSample?.includeAudio) {
      const audio = this.options.job.audioCapture!;
      audio.status = audio.samples.length ? 'available' : 'unavailable'; audio.reason = state.reason;
    }
    this.options.save();
  }
  private async collect(observation?: DecisionObservation) {
    const active = this.active;
    if (!active) return;
    this.active = undefined;
    try {
      const result = await this.options.driver.finishVideoCapture();
      if (result.status !== 'captured') throw Error(result.reason);
      must(result.sourceURL === this.options.url, '原生视频来源页面不匹配');
      const sample = await sealPlaytestVideo({
        ...this.options, slot: this.attempts - 1, started: active.started, result,
        startObservation: active.marker, endObservation: observation ? marker(this.options.job, observation) : undefined,
      });
      const audio = sample.audio
        ? await sealAudiovisualAudio(this.options.directory, this.options.job, sample) : undefined;
      this.options.job.videoCapture!.samples.push(sample);
      this.options.job.videoCapture!.audioCaptured ||= sample.audioCaptured;
      if (audio) {
        this.options.job.audioCapture!.samples.push(audio);
        this.options.job.audioCapture!.status = 'available';
      }
      this.options.job.videoCapture!.status = 'available';
      this.options.save();
    } catch (error) { this.failure(error); }
  }
  async observe(observation: DecisionObservation) {
    if (this.finished) return;
    const target = this.options.job.videoSample?.when;
    const matches = !target || target.every((c) => playtestConditionMatches(c, observation.gameState));
    if (this.active && (!matches ||
      Date.now() - Date.parse(this.active.started.captureReadyAt) >= this.options.seconds * 1000))
      await this.collect(observation);
    if (!matches || this.active || this.attempts >= 3) return;
    this.attempts++;
    try {
      const started = await this.options.driver.startVideoCapture({ maxSeconds: this.options.seconds,
        ...(this.options.job.videoSample?.includeAudio ? { includeAudio: true } : {}) });
      if (started.status !== 'started') throw Error(started.reason);
      must(!!started.includeAudio === !!this.options.job.videoSample?.includeAudio, '原生录像未启动请求的联合模态');
      this.active = { started, marker: marker(this.options.job, observation) };
      this.options.job.videoCapture!.status = 'recording'; this.options.save();
      if (this.options.job.videoSample?.includeAudio) {
        this.options.job.audioCapture!.status = 'recording'; this.options.save();
      }
    } catch (error) { this.finished = true; this.failure(error); }
  }
  async finish(observation?: DecisionObservation) {
    if (this.finished) return;
    this.finished = true;
    await this.collect(observation);
    const state = this.options.job.videoCapture!;
    state.status = state.samples.length ? 'available' : 'unavailable';
    if (!this.attempts) state.reason = '未观察到满足视频捕获条件的阶段。';
    if (this.options.job.videoSample?.includeAudio) {
      const audio = this.options.job.audioCapture!;
      audio.status = audio.samples.length ? 'available' : 'unavailable';
      if (!this.attempts) audio.reason = state.reason;
    }
    this.options.save();
  }
}
