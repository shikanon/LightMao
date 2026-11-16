import { createHash } from 'node:crypto';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserAudioStart, BrowserAudioCaptureResult } from './browser-driver.ts';
import type { DecisionObservation } from '../../packages/shared/system-one.ts';
import { inspectPcm16Wav } from '../../packages/shared/wav.ts';
import type {
  PlaytestJob,
  PlaytestAudioMarker,
  PlaytestAudioSample,
} from '../../packages/shared/types.ts';
import { playtestConditionMatches } from './playtest-conditions.ts';
import { readAudiovisualAudioParent } from './playtest-video-audio.ts';

export const PLAYTEST_AUDIO_LIMITS = { samples: 3, clipSeconds: 30, clipBytes: 1_800_000 } as const;
const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
function must(value: unknown, reason: string): asserts value {
  if (!value) throw Error(reason);
}
const identity = (sample: PlaytestAudioSample) => {
  const { manifestSha256: _, ...body } = sample;
  return body;
};
/** Decode actual canonical PCM, never a page's audio counters or metadata. */
export function inspectCapturedWav(bytes: Buffer) {
  return inspectPcm16Wav(
    bytes,
    PLAYTEST_AUDIO_LIMITS.clipBytes,
    PLAYTEST_AUDIO_LIMITS.clipSeconds + 1,
    { channels: 1, sampleRate: 24000, mismatch: '需要24kHz单声道PCM16' },
  );
}
function decode(value: string) {
  must(
    typeof value === 'string' &&
      value.length <= Math.ceil((PLAYTEST_AUDIO_LIMITS.clipBytes * 4) / 3) + 4,
    '采音回包超过预算',
  );
  const bytes = Buffer.from(value, 'base64');
  must(bytes.toString('base64') === value, '采音回包不是规范base64');
  return bytes;
}
function marker(job: PlaytestJob, observation: DecisionObservation): PlaytestAudioMarker {
  return {
    observationId: observation.id,
    observedAt: observation.runtimeDiagnostics?.observedAt || new Date().toISOString(),
    step: job.steps,
    ...(typeof observation.gameState?.phase === 'string'
      ? { phase: observation.gameState.phase.slice(0, 80) }
      : {}),
    phaseProvenance: 'game-declared-untrusted',
  };
}
export async function sealPlaytestAudio(input: {
  directory: string;
  job: PlaytestJob;
  slot: number;
  started: Extract<BrowserAudioStart, { status: 'started' }>;
  result: Extract<BrowserAudioCaptureResult, { status: 'captured' }>;
  startObservation: PlaytestAudioMarker;
  endObservation?: PlaytestAudioMarker;
}) {
  const { directory, job, slot, started, result } = input;
  must(
    Number.isFinite(started.maxSeconds) &&
      started.maxSeconds > 0 &&
      started.maxSeconds <= PLAYTEST_AUDIO_LIMITS.clipSeconds &&
      Number.isSafeInteger(started.maxBytes) &&
      started.maxBytes > 0 &&
      started.maxBytes <= PLAYTEST_AUDIO_LIMITS.clipBytes,
    '宿主采音启动预算无效',
  );
  must(
    Number.isInteger(slot) && slot >= 0 && slot < PLAYTEST_AUDIO_LIMITS.samples,
    '采音编号超出媒体预算',
  );
  must(
    started.captureId === result.captureId &&
      started.sourceWebContentsId === result.sourceWebContentsId &&
      started.sourceURL === result.sourceURL &&
      started.sourceFrameProcessId === result.sourceFrameProcessId &&
      started.sourceFrameRoutingId === result.sourceFrameRoutingId &&
      started.startedAt === result.startedAt &&
      started.captureReadyAt === result.captureReadyAt &&
      started.startedMonotonicNs === result.startedMonotonicNs &&
      result.hostAudioMuted === true &&
      result.enableLocalEcho === false,
    '采音来源或宿主时钟不匹配',
  );
  must(
    /^[a-f0-9]{64}$/.test(job.sourceSha256) &&
      Number.isSafeInteger(result.sourceWebContentsId) &&
      result.sourceWebContentsId > 0,
    '采音缺少真实源码与窗口身份',
  );
  const elapsed = Number(BigInt(result.endedMonotonicNs) - BigInt(result.startedMonotonicNs)) / 1e9;
  const startedMs = Date.parse(result.startedAt),
    endedMs = Date.parse(result.endedAt),
    readyMs = Date.parse(result.captureReadyAt || result.startedAt);
  must(
    Number.isFinite(elapsed) &&
      elapsed >= 0 &&
      Number.isFinite(startedMs) &&
      Number.isFinite(endedMs) &&
      Number.isFinite(readyMs) &&
      readyMs >= startedMs &&
      readyMs <= endedMs &&
      Number.isFinite(Date.parse(job.startedAt)),
    '采音实际时间无效',
  );
  const wav = decode(result.wavBase64),
    webm = decode(result.webmBase64);
  must(
    wav.length + webm.length <= started.maxBytes &&
      wav.length === result.wavBytes &&
      webm.length === result.webmBytes &&
      hash(wav) === result.wavSha256 &&
      hash(webm) === result.webmSha256,
    '采音实际字节或哈希不匹配',
  );
  must(webm.length >= 4 && webm.readUInt32BE(0) === 0x1a45dfa3, '原始录制不是WebM');
  const pcm = inspectCapturedWav(wav);
  must(
    pcm.frameCount === result.frameCount &&
      pcm.sampleRate === result.sampleRate &&
      pcm.channels === result.channels &&
      Math.abs(pcm.durationSeconds - result.durationSeconds) <= 1 / 24000 &&
      pcm.durationSeconds <= started.maxSeconds + 1 &&
      pcm.durationSeconds <= elapsed + 1,
    '采音实际样本与窗口时钟不一致',
  );
  const body: Omit<PlaytestAudioSample, 'manifestSha256'> = {
    id: 'audio-' + slot,
    playtestId: job.id,
    projectId: job.projectId,
    sessionId: job.sessionId,
    sourceSha256: job.sourceSha256,
    captureSessionId: result.captureId,
    sourceWebContentsId: result.sourceWebContentsId,
    sourceURL: result.sourceURL,
    startedAt: result.startedAt,
    endedAt: result.endedAt,
    captureReadyAt: result.captureReadyAt,
    observationTiming: 'request-and-collection',
    offsetSeconds: Math.max(
      0,
      (Date.parse(result.captureReadyAt || result.startedAt) - Date.parse(job.startedAt)) / 1000,
    ),
    ...pcm,
    mime: 'audio/wav',
    sha256: hash(wav),
    bytes: wav.length,
    webm: { mime: 'audio/webm', sha256: hash(webm), bytes: webm.length },
    startObservation: input.startObservation,
    endObservation: input.endObservation,
    provenance: 'host-webcontents-audio-capture',
    playbackMuted: true,
    acceptance: false,
  };
  const sample: PlaytestAudioSample = { ...body, manifestSha256: hash(JSON.stringify(body)) };
  // Unique filenames and no-clobber writes retain every prior sample and failed artifact.
  await writeFile(join(directory, sample.id + '.webm'), webm, { flag: 'wx', mode: 0o600 });
  await writeFile(join(directory, sample.id + '.wav'), wav, { flag: 'wx', mode: 0o600 });
  await writeFile(join(directory, sample.id + '.json'), JSON.stringify(sample, null, 2) + '\n', {
    flag: 'wx',
    mode: 0o600,
  });
  return sample;
}
export async function readPlaytestAudio(directory: string, job: PlaytestJob, clipId?: string) {
  const samples = job.audioCapture?.samples || [],
    sample = clipId ? samples.find((s) => s.id === clipId) : samples.at(-1);
  must(
    sample && /^audio-[0-2]$/.test(sample.id),
    '该试玩没有已封存的真实音轨；旧静音标记和页面计数不是音轨证据',
  );
  must(
    sample.playtestId === job.id &&
      sample.projectId === job.projectId &&
      sample.sessionId === job.sessionId &&
      sample.sourceSha256 === job.sourceSha256 &&
      hash(JSON.stringify(identity(sample))) === sample.manifestSha256,
    '音轨来源或清单哈希不匹配',
  );
  const load = async (extension: string, bytes: number, digest: string) => {
    const path = join(directory, sample.id + extension),
      stat = await lstat(path);
    must(
      stat.isFile() &&
        !stat.isSymbolicLink() &&
        stat.size === bytes &&
        bytes <= PLAYTEST_AUDIO_LIMITS.clipBytes,
      '封存音轨文件类型或尺寸不匹配',
    );
    const value = await readFile(path);
    must(hash(value) === digest, '封存音轨字节哈希不匹配');
    return value;
  };
  const manifestPath = join(directory, sample.id + '.json'),
    manifestStat = await lstat(manifestPath);
  must(
    manifestStat.isFile() && !manifestStat.isSymbolicLink() && manifestStat.size <= 16384,
    '音轨清单文件类型或尺寸无效',
  );
  const manifest = await readFile(manifestPath, 'utf8');
  must(JSON.stringify(JSON.parse(manifest)) === JSON.stringify(sample), '音轨原始清单已变化');
  await readAudiovisualAudioParent(directory, job, sample);
  const bytes = await load('.wav', sample.bytes, sample.sha256);
  await load('.webm', sample.webm.bytes, sample.webm.sha256);
  const pcm = inspectCapturedWav(bytes);
  must(
    pcm.frameCount === sample.frameCount && pcm.durationSeconds === sample.durationSeconds,
    '音轨样本计量不匹配',
  );
  return { bytes, metadata: sample };
}

type AudioDriver = {
  startAudioCapture(options: { maxSeconds: number; maxBytes?: number }): Promise<BrowserAudioStart>;
  finishAudioCapture(): Promise<BrowserAudioCaptureResult>;
};
/** Observed state schedules bounded native audio capture. State labels are
 * hints; only the captured bytes attest to sound. */
export class PlaytestAudioSampler {
  private active?: {
    started: Extract<BrowserAudioStart, { status: 'started' }>;
    marker: PlaytestAudioMarker;
  };
  private windows = 0;
  private finished = false;
  constructor(
    private options: {
      job: PlaytestJob;
      driver: Partial<AudioDriver>;
      directory: string;
      url: string;
      seconds: number;
      save: () => void;
      observe?: (sample: PlaytestAudioSample) => void;
    },
  ) {
    options.job.audioCapture = {
      status: options.seconds === 0 ? 'disabled' : 'pending',
      requestedSeconds: options.seconds,
      maxSamples: PLAYTEST_AUDIO_LIMITS.samples,
      samples: [],
      provenance: 'host-webcontents-audio-capture',
      playbackMuted: true,
      acceptance: false,
    };
  }
  private failure(reason: string) {
    const state = this.options.job.audioCapture!;
    state.failures = [
      ...(state.failures || []),
      { at: new Date().toISOString(), reason: reason.slice(0, 240) },
    ].slice(-3);
    state.reason = reason.slice(0, 240);
    state.status = state.samples.length ? 'available' : 'unavailable';
    this.options.save();
  }
  private async collect(observation?: DecisionObservation) {
    const active = this.active;
    if (!active) return;
    this.active = undefined;
    try {
      const result = await this.options.driver.finishAudioCapture!();
      if (result.status !== 'captured') throw Error(result.reason);
      const source = new URL(result.sourceURL),
        expected = new URL(this.options.url);
      source.hash = '';
      expected.hash = '';
      must(source.href === expected.href, '采音来自其它页面或导航后的来源');
      const sample = await sealPlaytestAudio({
        directory: this.options.directory,
        job: this.options.job,
        slot: this.options.job.audioCapture!.samples.length,
        started: active.started,
        result,
        startObservation: active.marker,
        endObservation: observation ? marker(this.options.job, observation) : undefined,
      });
      this.options.job.audioCapture!.samples.push(sample);
      this.options.job.audioCapture!.status = 'available';
      this.options.save();
      this.options.observe?.(sample);
    } catch (error) {
      this.failure(error instanceof Error ? error.message : '真实音轨未取得');
    }
  }
  async observe(observation: DecisionObservation) {
    if (
      this.finished ||
      this.options.seconds === 0 ||
      (this.windows >= PLAYTEST_AUDIO_LIMITS.samples && !this.active)
    )
      return;
    const target = this.options.job.audioSampleWhen;
    const targetMatches =
      !target ||
      target.every((condition) => playtestConditionMatches(condition, observation.gameState));
    const phase =
      typeof observation.gameState?.phase === 'string'
        ? observation.gameState.phase.slice(0, 80)
        : undefined;
    if (
      this.active &&
      (Date.now() -
        Date.parse(this.active.started.captureReadyAt || this.active.started.startedAt) >=
        this.options.seconds * 1000 ||
        (target ? !targetMatches : phase !== this.active.marker.phase))
    )
      await this.collect(observation);
    if (!targetMatches || this.active || this.windows >= PLAYTEST_AUDIO_LIMITS.samples) return;
    if (!this.options.driver.startAudioCapture || !this.options.driver.finishAudioCapture) {
      this.finished = true;
      this.failure('当前渲染器没有原生采音能力，未用页面计数替代');
      return;
    }
    this.windows++;
    try {
      const started = await this.options.driver.startAudioCapture({
        maxSeconds: this.options.seconds,
        maxBytes: PLAYTEST_AUDIO_LIMITS.clipBytes,
      });
      if (started.status !== 'started') throw Error(started.reason);
      this.active = { started, marker: marker(this.options.job, observation) };
      this.options.job.audioCapture!.status = 'recording';
      this.options.save();
    } catch (error) {
      this.finished = true;
      this.failure(error instanceof Error ? error.message : '原生采音未启动');
    }
  }
  async finish(observation?: DecisionObservation) {
    if (this.finished) return;
    this.finished = true;
    await this.collect(observation);
    const state = this.options.job.audioCapture!;
    if (state.status !== 'disabled') {
      state.status = state.samples.length ? 'available' : 'unavailable';
      if (this.options.job.audioSampleWhen && !this.windows)
        state.reason = '试玩期间未观察到满足采音条件的状态。';
    }
    this.options.save();
  }
}
