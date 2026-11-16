import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import { perceptionResult, type PerceptionJob } from '../../packages/shared/perception.ts';
import type { ReferenceMedia } from '../../packages/shared/perception.ts';
import { matchesVideoObservationReceipt, videoObservationIntentSchema,
  type VideoObservationIntent } from './video-observation.ts';
import type { PreparedVideoWindow } from './video-evidence.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
function must(v: unknown, reason: string): asserts v { if (!v) throw Error(reason); }

/** Select the original durable job before any GET. No submission or intent repair. */
export function savedVideoObservation(store: Pick<Store, 'list'>, scope: {
  owner: string; backend: string; project: string; session: string; runs: ReadonlySet<string>; jobId: string;
}) {
  must(z.uuid().safeParse(scope.jobId).success, '视频观测jobId无效');
  const candidates = store.list('video-observation-intent', scope.owner).flatMap(raw => {
    const parsed = videoObservationIntentSchema.safeParse(raw);
    return parsed.success && parsed.data.jobId === scope.jobId ? [parsed.data] : [];
  });
  must(candidates.length === 1, '已有视频观测意图缺失、损坏或不唯一，未GET或重发');
  const intent = candidates[0];
  must(intent.ownerId === scope.owner && intent.backendSha256 === sha(scope.backend) &&
    intent.projectId === scope.project && intent.sessionId === scope.session && scope.runs.has(intent.runId),
  '已有视频观测不属于当前账号、后端、项目或会话运行，未GET或重发');
  return intent;
}

/** An explicitly selected original is reusable project input. This separate
 * read selector grants no authority to another session's actual playtest. */
export function savedReferenceVideoObservation(store: Pick<Store, 'list'>, scope: {
  owner: string; backend: string; project: string; jobId: string; reference: ReferenceMedia;
}) {
  must(z.uuid().safeParse(scope.jobId).success, '原片视频观测jobId无效');
  const candidates = store.list('video-observation-intent', scope.owner).flatMap(raw => {
    const parsed = videoObservationIntentSchema.safeParse(raw);
    return parsed.success && parsed.data.jobId === scope.jobId ? [parsed.data] : [];
  });
  must(candidates.length === 1, '原片视频观测意图缺失、损坏或不唯一，未GET或重发');
  const intent = candidates[0], ref = scope.reference;
  must(intent.mode === 'reference' && intent.ownerId === scope.owner &&
    intent.backendSha256 === sha(scope.backend) && intent.projectId === scope.project &&
    ref.projectId === scope.project && ref.status === 'ready' && ref.mime.startsWith('video/') &&
    intent.referenceId === ref.id && intent.sourceVersion === ref.sha256 &&
    intent.originalSha256 === ref.sha256,
  '原片视频观测不属于当前账号、后端、项目或已选原片，未GET或重发');
  return intent;
}

const digest = z.string().regex(/^[a-f0-9]{64}$/), count = z.number().int().nonnegative();
const seconds = z.number().finite().min(0).max(86400);
export const videoObservationTimesPageSchema = z.object({
  version: z.literal('video-observation-times-v1'), intentId: digest,
  jobId: z.uuid(), jobStatus: z.enum(['queued', 'running', 'completed', 'failed', 'unknown', 'interrupted']),
  inputSha256: digest, outputSha256: digest.optional(),
  evidenceId: z.enum(['actual-video', 'reference-video']),
  sourceSha256: digest, windowManifestSha256: digest, mp4Sha256: digest,
  observationIndex: count.max(31), observation: perceptionResult.shape.observations.element.optional(),
  observationSha256: digest.optional(), unknowns: z.array(z.string()), normalizationNotes: z.array(z.string()),
  modelSamplingFps: z.number().min(.2).max(5), modelTimingAccuracy: z.literal('unknown'),
  clock: z.enum(['source-pts', 'fixed-engine-time']),
  status: z.enum(['mapped', 'unmapped']), reason: z.string().optional(),
  timing: z.object({ kind: z.enum(['point', 'interval']), startSeconds: seconds, endSeconds: seconds }).strict().optional(),
  offset: count.max(3600), total: count.max(1800), nextOffset: count.max(3600).nullable(),
  rows: z.array(z.object({
    index: count.max(1799), deliveredFrameIndex: count.max(1799),
    deliveredSeconds: seconds, sourceSeconds: seconds,
    sourceGapAfterSeconds: seconds.optional(),
    sourceFrameIndex: count.max(3599).optional(),
    nativeFrame: z.object({
      dataOffset: count, bytes: count.positive(), sha256: digest,
    }).strict().optional(),
  }).strict()).max(32),
  mapping: z.literal('saved-mp4-pts-to-source-frame-pts'),
  observationTimeSource: z.literal('canonical-perception-result'),
  semanticSynchronization: z.literal('unverified'), acceptance: z.literal(false),
  limitation: z.string(),
}).strict().refine(p => p.rows.every((r, i) => r.index === p.offset + i) &&
  (p.status === 'mapped' ? p.jobStatus === 'completed' && !!p.observationSha256 && !!p.timing &&
    p.offset <= p.total && p.offset + p.rows.length <= p.total &&
    p.nextOffset === (p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null)
    : p.rows.length === 0 && p.total === 0 && p.nextOffset === null && !!p.reason));

/** Select actual transmitted PTS, never a nearest frame, inferred held duration,
 * model sampling schedule, or another window. Canonical times stay unchanged. */
export function videoObservationTimesPage(o: {
  intent: VideoObservationIntent; job: PerceptionJob; prepared: PreparedVideoWindow;
  evidenceId: 'actual-video' | 'reference-video'; observationIndex: number; offset: number; limit: number;
  parentFrameSeconds?: number[];
  nativeFrames?: { frameIndex: number; seconds: number; video: { dataOffset: number; bytes: number; sha256: string } }[];
}) {
  const { intent, job, prepared, evidenceId, observationIndex, offset, limit } = o;
  must(matchesVideoObservationReceipt(job, intent), '视频观测原job回执与意图不符');
  must(Number.isInteger(observationIndex) && observationIndex >= 0 && observationIndex < 32 &&
    Number.isInteger(offset) && offset >= 0 && offset <= 3600 &&
    Number.isInteger(limit) && limit >= 1 && limit <= 32, '视频观测分页参数无效');
  const sample = prepared.sample, clip = intent.expectedManifest.find(m => m.id === evidenceId);
  const expectedWindow = evidenceId === 'actual-video' || intent.mode === 'reference'
    ? intent.windowManifestSha256 : intent.referenceWindowManifestSha256;
  must(clip && expectedWindow === sample.manifestSha256 && sha(prepared.bytes) === clip.sha256 &&
    sample.mp4.sha256 === clip.sha256 && sample.offsetSeconds === clip.seconds &&
    sample.mp4.durationSeconds === clip.durationSeconds &&
    sha(JSON.stringify(sample.mp4.frameSeconds)) === clip.video.timelineSha256 &&
    sample.sourceFrameSeconds.length === clip.video.frameCount &&
    sample.sourceSha256 === (evidenceId === 'actual-video' || intent.mode === 'reference'
      ? intent.originalSha256 : intent.referenceVersion), '视频观测原窗口与实际输入谱系不符');
  const result = job.status === 'completed' && job.result ? perceptionResult.parse(job.result) : undefined;
  const observation = result?.observations[observationIndex];
  const base = {
    version: 'video-observation-times-v1' as const, intentId: intent.id,
    jobId: job.id, jobStatus: job.status, inputSha256: job.inputSha256, outputSha256: job.outputSha256,
    evidenceId, sourceSha256: sample.sourceSha256, windowManifestSha256: sample.manifestSha256,
    mp4Sha256: clip.sha256, observationIndex, ...(observation ? {
      observation, observationSha256: sha(JSON.stringify(observation)),
    } : {}),
    unknowns: result?.unknowns ?? [], normalizationNotes: job.normalizationNotes ?? [],
    modelSamplingFps: sample.modelSamplingFps, modelTimingAccuracy: 'unknown' as const,
    clock: evidenceId === 'actual-video' && intent.parentClock === 'fixed-engine-time'
      ? 'fixed-engine-time' as const : 'source-pts' as const,
    mapping: 'saved-mp4-pts-to-source-frame-pts' as const,
    observationTimeSource: 'canonical-perception-result' as const,
    semanticSynchronization: 'unverified' as const, acceptance: false as const,
    limitation: '行只定位实际传输帧PTS，不表示模型看过全部帧、帧间动作完整、可辨事件对应或同步。点不选最近帧，区间末端排他。原片和作品保留独立时间轴。',
  };
  const unmapped = (reason: string) => videoObservationTimesPageSchema.parse({
    ...base, status: 'unmapped', reason, offset, total: 0, rows: [], nextOffset: null,
  });
  if (!result) return unmapped('job-not-completed');
  if (!observation) return unmapped('observation-not-present');
  if (observation.evidenceId !== evidenceId) return unmapped('different-evidence');
  const { startSeconds: start, endSeconds: end } = observation;
  if (start === undefined && end === undefined) return unmapped('observation-without-time');
  if (observation.timeBasis !== 'source-absolute') return unmapped('noncanonical-video-time');
  const first = start ?? end!, last = end ?? start!;
  const point = start === undefined || end === undefined || start === end;
  const relative = first - clip.seconds, relativeEnd = last - clip.seconds;
  // Ignore only floating arithmetic noise; this is not timestamp quantization.
  const same = (a: number, b: number) => Math.abs(a - b) < 1e-9;
  const duration = sample.mp4.durationSeconds;
  if (relative < -1e-9 || relativeEnd < relative || relativeEnd > duration + 1e-9)
    return unmapped('observation-outside-model-window');
  if (point && (relative > duration || same(relative, duration))) return unmapped('point-at-exclusive-window-end');
  const selected = sample.mp4.frameSeconds.flatMap((time, i) => {
    if (point ? !same(time, relative) : (time < relative && !same(time, relative)) ||
      time > relativeEnd || same(time, relativeEnd)) return [];
    const sourceSeconds = sample.sourceFrameSeconds[i];
    let sourceFrameIndex: number | undefined, nativeFrame:
      { dataOffset: number; bytes: number; sha256: string } | undefined;
    if (evidenceId === 'actual-video' && o.parentFrameSeconds) {
      sourceFrameIndex = o.parentFrameSeconds.findIndex(t => same(t, sourceSeconds));
      must(sourceFrameIndex >= 0, '视频窗口帧不属于原父影片PTS');
    }
    if (evidenceId === 'actual-video' && o.nativeFrames) {
      const original = o.nativeFrames.find(f => same(f.seconds, sourceSeconds));
      must(original && (sourceFrameIndex === undefined || sourceFrameIndex === original.frameIndex),
        '视频窗口帧与原AVI块不符');
      sourceFrameIndex = original.frameIndex; nativeFrame = original.video;
    }
    return [{ deliveredFrameIndex: i, deliveredSeconds: time, sourceSeconds,
      ...(i + 1 < sample.sourceFrameSeconds.length ? {
        sourceGapAfterSeconds: sample.sourceFrameSeconds[i + 1] - sourceSeconds,
      } : {}),
      ...(sourceFrameIndex !== undefined ? { sourceFrameIndex } : {}),
      ...(nativeFrame ? { nativeFrame } : {}),
    }];
  });
  if (!selected.length) return unmapped(point ? 'no-frame-pts-at-point' : 'no-frame-pts-in-interval');
  must(offset <= selected.length, '视频观测页offset超出实际帧数');
  const rows = selected.slice(offset, offset + limit).map((r, i) => ({ index: offset + i, ...r }));
  return videoObservationTimesPageSchema.parse({ ...base, status: 'mapped',
    timing: { kind: point ? 'point' : 'interval', startSeconds: first, endSeconds: last },
    offset, total: selected.length, rows, nextOffset: offset + rows.length < selected.length ? offset + rows.length : null });
}

export function videoObservationTimesContext(name: string, raw: unknown, limit: number) {
  if (!['list_references', 'inspect_playtest_capture'].includes(name)) return;
  const parsed = videoObservationTimesPageSchema.safeParse(raw);
  if (!parsed.success) return;
  const p = parsed.data;
  const { observation: _, unknowns: __, normalizationNotes: ___, rows: all, limitation: ____, ...header } = p;
  const rows = [...all];
  const render = () => JSON.stringify({ ...header, rows,
    nextOffset: p.status === 'unmapped' ? null : p.offset + rows.length < p.total ? p.offset + rows.length : null,
    contextOmittedRows: all.length - rows.length,
    note: '原观测/归一化/完整谱系见归档。帧PTS定位不证明模型精度、动作完整或同步；沿nextOffset继续。',
  });
  while (rows.length && render().length > limit) rows.pop();
  if (render().length <= limit && (rows.length || !all.length)) return render();
  return JSON.stringify({ version: p.version, jobId: p.jobId, evidenceId: p.evidenceId,
    observationIndex: p.observationIndex, offset: p.offset, total: p.total, nextOffset: all.length ? p.offset : null,
    contextOmittedRows: all.length, acceptance: false,
    note: '预算不足以显示原帧行；从归档读取完整原页。' });
}
