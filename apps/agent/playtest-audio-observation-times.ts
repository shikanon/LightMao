import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import { perceptionResult, type PerceptionJob } from '../../packages/shared/perception.ts';
import type { CapturedPlaytestAudioSample, PlaytestAudioSample, PlaytestJob } from '../../packages/shared/types.ts';
import type { PlaytestVideoSample } from '../../packages/shared/playtest-video.ts';
import { playtestAudioWindowBindingSchema } from '../../packages/shared/playtest-audio-window.ts';
import { selectPlaytestAudioWindow } from './playtest-audio-window.ts';
import { inspectCapturedWav } from './playtest-audio.ts';
import { audiovisualAudioParentMatches } from './playtest-video-audio.ts';
import { nativePlaytestAudioParentMatches } from './godot-playtest-media.ts';
import { matchesPerceptionAudioManifest, playtestAudioReferenceBindingSchema, referenceAudioManifest } from './reference-window-contract.ts';
import { audioFidelityReviewContextSchema, audioFidelityReviewVersion } from '../../packages/shared/audio-fidelity-review.ts';

const hash = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');
function must(v: unknown, message: string): asserts v { if (!v) throw Error(message); }

/** Validate the original durable intent without going through the submitting
 * method. A missing/unknown job can never create a new request in this reader. */
export function savedAudiovisualAudioObservation(options: {
  store: Store; owner: string; backend: string; project: string;
  playtest: PlaytestJob; sample: CapturedPlaytestAudioSample; bytes: Buffer; jobId: string;
}) {
  const { store, owner, backend, project, playtest, sample, bytes, jobId } = options;
  const native = sample.provenance === 'godot-movie-writer-audio';
  must(z.uuid().safeParse(jobId).success && playtest.projectId === project &&
    (native ? nativePlaytestAudioParentMatches(store, owner, playtest, sample)
      : audiovisualAudioParentMatches(playtest, sample) && sample.audiovisualParent) &&
    JSON.stringify((native ? playtest.nativeMedia?.audioSamples : playtest.audioCapture?.samples)
      ?.find(s => s.id === sample.id)) === JSON.stringify(sample),
  '观测时间需要当前试玩的已封存联合音轨');
  const candidates = store.list('playtest-audio-observation-intent', owner).filter((v: any) => v.jobId === jobId);
  must(candidates.length === 1, '没有唯一已归档的原音频任务，未提交或重发');
  const intent = candidates[0] as {
    id: string; ownerId: string; projectId: string; sessionId: string; runId: string;
    requestId: string; purpose: string; sha256: string; sourceVersion: string;
    audio: unknown; actualAudioWindow?: unknown; reference?: unknown;
    referenceVersion?: string; audioFidelityReview?: unknown; jobId: string;
  };
  const binding = intent.actualAudioWindow === undefined ? undefined
    : playtestAudioWindowBindingSchema.parse(intent.actualAudioWindow);
  const selected = binding && selectPlaytestAudioWindow(sample, bytes, binding.window);
  must(!binding || JSON.stringify(binding) === JSON.stringify(selected!.binding),
    '原音频观测窗口父谱系或实际PCM已变化');
  const { manifestSha256, ...body } = sample;
  const pcm = inspectCapturedWav(bytes);
  must(hash(JSON.stringify(body)) === manifestSha256 && hash(bytes) === sample.sha256 &&
    bytes.length === sample.bytes && Object.entries(pcm).every(([k, v]) => sample[k as keyof typeof pcm] === v),
  '原音频观测PCM或清单身份不符');
  const actual = selected?.binding.actual ?? sample;
  const audio = {
    id: 'actual-audio', sha256: actual.sha256, bytes: actual.bytes, mime: 'audio/wav',
    offsetSeconds: actual.offsetSeconds, durationSeconds: actual.durationSeconds,
    playtestId: sample.playtestId, clipId: sample.id, manifestSha256: sample.manifestSha256,
  };
  const reference = intent.reference === undefined ? undefined
    : playtestAudioReferenceBindingSchema.parse(intent.reference);
  const review = intent.audioFidelityReview === undefined ? undefined
    : audioFidelityReviewContextSchema.parse(intent.audioFidelityReview);
  const scope = [owner, backend, project, sample.playtestId, sample.id, sample.sourceSha256];
  const legacyIdentity = reference ? JSON.stringify([
    ...scope, review ? audioFidelityReviewVersion : 'audio-reference-pair-v1', intent.sessionId,
    reference.referenceId, reference.sample.sourceSha256, reference.sample.window,
  ]) : scope.join('\0');
  const parentIdentity = native
    ? JSON.stringify(['godot-movie-writer-audio', legacyIdentity, sample.manifestSha256, sample.parent])
    : JSON.stringify(['browser-audiovisual-audio-v1', legacyIdentity, sample.manifestSha256, sample.audiovisualParent]);
  const legacyId = hash(binding ? JSON.stringify([binding.version, parentIdentity, binding]) : parentIdentity);
  const id = reference && reference.sample.pipelineVersion !== 'reference-audio-window-v1'
    ? hash(JSON.stringify([reference.sample.pipelineVersion, legacyId])) : legacyId;
  must(intent.id === id && intent.ownerId === owner && intent.projectId === project &&
    z.uuid().safeParse(intent.sessionId).success && z.uuid().safeParse(intent.runId).success &&
    intent.requestId === 'playtest-audio-observation:' + id && intent.purpose === 'audio' &&
    intent.sha256 === actual.sha256 && intent.sourceVersion === sample.sourceSha256 &&
    JSON.stringify(intent.audio) === JSON.stringify(audio) &&
    intent.referenceVersion === reference?.sample.sourceSha256 &&
    (!review || (reference && review.projectId === project && review.sessionId === intent.sessionId &&
      review.playtestId === playtest.id && review.clipId === sample.id &&
      review.sourceVersion === sample.sourceSha256 && review.referenceVersion === reference.sample.sourceSha256 &&
      review.referenceId === reference.referenceId && review.manifestSha256 === sample.manifestSha256 &&
      JSON.stringify(review.actualWindow) === JSON.stringify(binding) &&
      review.actual.sha256 === actual.sha256 && review.actual.bytes === actual.bytes &&
      review.actual.offsetSeconds === actual.offsetSeconds && review.actual.durationSeconds === actual.durationSeconds &&
      review.reference.sha256 === reference.sample.audio.sha256 && review.reference.bytes === reference.sample.audio.bytes &&
      review.reference.offsetSeconds === reference.sample.audio.offsetSeconds &&
      review.reference.durationSeconds === reference.sample.audio.durationSeconds &&
      JSON.stringify(review.reference.clock) === JSON.stringify(referenceAudioManifest(reference.sample).clock))),
  '原音频观测意图与封存输入身份不符，未重发');
  return {
    intent, binding, actual, reference,
    assertReceipt(job: PerceptionJob) {
      must(job.id === jobId && job.projectId === project && job.sessionId === intent.sessionId &&
        job.runId === intent.runId && job.requestId === intent.requestId && job.purpose === 'audio' &&
        /^[a-f0-9]{64}$/.test(job.inputSha256) && job.sourceVersion === sample.sourceSha256 &&
        job.referenceVersion === intent.referenceVersion &&
        ['queued', 'running', 'completed', 'failed', 'unknown', 'interrupted'].includes(job.status) &&
        (review ? job.audioFidelityReview?.version === review.version &&
          job.audioFidelityReview.contextSha256 === hash(JSON.stringify(review)) : !job.audioFidelityReview) &&
        matchesPerceptionAudioManifest(job.inputManifest, reference ? [audio, referenceAudioManifest(reference.sample)] : [audio]) &&
        JSON.stringify(store.get('playtest-audio-observation-intent', id, owner)) === JSON.stringify(intent) &&
        JSON.stringify(store.get<PlaytestJob>('playtest', playtest.id, owner)) === JSON.stringify(playtest),
      '原音频观测回执或父记录变化，未映射或重发');
    },
  };
}

// Only cancel floating-point arithmetic noise around an exact integer sample.
// This tolerance is not a model recognition precision or a time correction.
const integerNoise = (n: number) => Math.abs(n - Math.round(n)) < 1e-7 ? Math.round(n) : n;
export function audiovisualAudioObservationPage(
  video: PlaytestVideoSample, audio: PlaytestAudioSample, job: PerceptionJob,
  window: { startSample: number; endSample: number; offsetSeconds: number },
  observationIndex: number, offset: number, limit: number,
) {
  must(video.audio && audio.audiovisualParent && Number.isInteger(observationIndex) &&
    observationIndex >= 0 && observationIndex < 32 && Number.isInteger(offset) && offset >= 0 && offset <= 1800 &&
    Number.isInteger(limit) && limit >= 1 && limit <= 32 &&
    window.startSample >= 0 && window.endSample <= audio.frameCount && window.endSample > window.startSample &&
    window.offsetSeconds === audio.offsetSeconds + window.startSample / audio.sampleRate,
  '音频观测时间分页参数或选窗起点无效');
  const result = job.status === 'completed' && job.result ? perceptionResult.parse(job.result) : undefined;
  const observation = result?.observations[observationIndex];
  const base = {
    version: 'browser-audiovisual-observation-times-v1' as const,
    playtestId: video.playtestId, sourceSha256: video.sourceSha256,
    videoClipId: video.id, audioClipId: audio.id, parent: audio.audiovisualParent,
    perception: { id: job.id, status: job.status, inputSha256: job.inputSha256,
      ...(job.outputSha256 ? { outputSha256: job.outputSha256 } : {}) },
    observationIndex, ...(observation ? { observation, observationSha256: hash(JSON.stringify(observation)) } : {}),
    unknowns: result?.unknowns ?? [], modelWindow: window,
    rawSampleRate: video.audio.rawPcm.sampleRate, modelSampleRate: audio.sampleRate,
    clock: 'original-container-pts' as const, mapping: 'decoded-frame-order-resample-quantized' as const,
    maximumModelSampleRoundingSeconds: 1 / audio.sampleRate,
    modelTimingAccuracy: 'unknown' as const, semanticSynchronization: 'unverified' as const, acceptance: false as const,
  };
  const unavailable = (reason: string) => ({
    ...base, status: 'unmapped' as const, reason, offset, total: 0, rows: [], nextOffset: null,
  });
  if (!result) return unavailable('job-not-completed');
  if (!observation) return unavailable('observation-not-present');
  if (observation.evidenceId !== 'actual-audio') return unavailable('different-evidence');
  const start = observation.startSeconds, end = observation.endSeconds;
  if (start === undefined && end === undefined) return unavailable('observation-without-time');
  const kind = start === undefined || end === undefined || start === end ? 'point' as const : 'interval' as const;
  const firstTime = start ?? end!, lastTime = end ?? start!;
  const first = integerNoise((firstTime - window.offsetSeconds) * audio.sampleRate);
  const last = integerNoise((lastTime - window.offsetSeconds) * audio.sampleRate);
  const length = window.endSample - window.startSample;
  if (!Number.isFinite(first) || !Number.isFinite(last) || first < 0 || last < first || last > length)
    return unavailable('observation-outside-model-window');
  if (kind === 'point' && first === length) return unavailable('point-at-exclusive-window-end');
  const startSample = window.startSample + (kind === 'point' ? Math.round(first) : Math.floor(first));
  const endSample = kind === 'point' ? startSample : window.startSample + Math.ceil(last);
  if (kind === 'point' && startSample >= window.endSample) return unavailable('point-rounds-to-exclusive-window-end');
  const rate = video.audio.rawPcm.sampleRate;
  const segments = video.audio.frames.flatMap((frame, frameIndex, frames) => {
    const a = Math.round(frame.firstSample * audio.sampleRate / rate);
    const b = Math.min(audio.frameCount, Math.round((frame.firstSample + frame.frameCount) * audio.sampleRate / rate));
    if (kind === 'point' ? startSample < a || startSample >= b : startSample >= b || endSample <= a) return [];
    const modelStartSample = Math.max(a, startSample), modelEndSample = kind === 'point'
      ? modelStartSample : Math.min(b, endSample);
    const rawStart = Math.max(frame.firstSample, Math.min(frame.firstSample + frame.frameCount - 1,
      kind === 'point' ? Math.round(modelStartSample * rate / audio.sampleRate)
        : Math.floor(modelStartSample * rate / audio.sampleRate)));
    const rawEnd = kind === 'point' ? rawStart
      : Math.min(frame.firstSample + frame.frameCount, Math.ceil(modelEndSample * rate / audio.sampleRate));
    const ptsStartSample = frame.ptsSamples + rawStart - frame.firstSample;
    const ptsEndSample = frame.ptsSamples + rawEnd - frame.firstSample;
    const previous = frames[frameIndex - 1];
    const deltaFromPreviousFrameSamples = previous
      ? frame.ptsSamples - previous.ptsSamples - previous.frameCount : null;
    return [{ frameIndex, modelStartSample, modelEndSample, ptsStartSample, ptsEndSample,
      seconds: ptsStartSample / rate, endSeconds: ptsEndSample / rate, deltaFromPreviousFrameSamples }];
  });
  if (!segments.length) return unavailable('no-covered-audio-frame');
  const rows = segments.slice(offset, offset + limit).map((row, i) => ({ index: offset + i, ...row }));
  return {
    ...base, status: 'mapped' as const, timing: { kind, startSample, endSample },
    offset, total: segments.length, rows, nextOffset: offset + rows.length < segments.length ? offset + rows.length : null,
    limitation: '这是模型WAV时间的采样量化映射；逐段保留原帧PTS间隙/重叠。模型事件时间精度、事件同一性和音画同步仍未验证。',
  };
}
