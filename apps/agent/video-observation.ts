import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { PerceptionInput, PerceptionJob, ReferenceMedia } from '../../packages/shared/perception.ts';
import { continuousVideoWindowSchema, inspectEvidenceMp4 } from '../../packages/shared/video-evidence.ts';
import type { ContinuousVideoWindow } from '../../packages/shared/video-evidence.ts';
import type { Store } from '../../packages/shared/store.ts';
import type { IsolatedExecutor } from './isolation.ts';
import { prepareVideoWindow } from './video-evidence.ts';
import type { PerceptionEffectContext } from './perception-effect-boundary.ts';
import {
  videoMotionReviewContextSchema, videoMotionReviewVersion, videoMotionReviewScope,
  assertVideoMotionManifest,
} from '../../packages/shared/video-motion-review.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/), scope = z.string().min(1).max(128);
export const videoManifestSchema = z.object({
  id: z.enum(['reference-video', 'actual-video']), kind: z.literal('video'), sha256: sha,
  bytes: z.number().int().positive().max(4 * 1024 * 1024),
  seconds: z.number().min(0).max(86400), durationSeconds: z.number().positive().max(12.25),
  video: z.object({
    codec: z.literal('h264'), width: z.number().int().positive(), height: z.number().int().positive(),
    frameCount: z.number().int().min(2).max(1800), modelSamplingFps: z.number().min(0.2).max(5),
    timelineSha256: sha, audioCaptured: z.literal(false),
  }).strict(),
}).strict();
export const videoObservationIntentSchema = z.object({
  id: sha, version: z.literal('video-observation-v1'), ownerId: scope, backendSha256: sha,
  projectId: scope, sessionId: scope, runId: scope, requestId: z.string().max(180),
  mode: z.enum(['reference', 'playtest']), purpose: z.literal('vision'),
  sourceVersion: sha, referenceVersion: sha.optional(), originalSha256: sha,
  parentManifestSha256: sha.optional(), playtestId: z.uuid().optional(),
  clipId: z.string().regex(/^(?:video-[0-2]|native-video)$/).optional(),
  parentProvenance: z.literal('godot-movie-writer').optional(),
  parentClock: z.literal('fixed-engine-time').optional(),
  referenceId: z.uuid().optional(),
  videoReview: z.literal('motion').optional(),
  videoMotionReview: videoMotionReviewContextSchema.optional(),
  window: continuousVideoWindowSchema,
  referenceWindow: continuousVideoWindowSchema.optional(),
  windowManifestSha256: sha, referenceWindowManifestSha256: sha.optional(),
  expectedManifest: z.array(videoManifestSchema).min(1).max(2),
  inputSha256: sha, jobId: z.uuid().optional(),
}).strict().refine((v) => v.requestId === 'video-observation:' + v.id)
  .refine(v => !!v.videoReview === !!v.videoMotionReview &&
    (!v.videoMotionReview || (v.mode === 'playtest' &&
      v.videoMotionReview.projectId === v.projectId && v.videoMotionReview.sessionId === v.sessionId &&
      v.videoMotionReview.playtestId === v.playtestId && v.videoMotionReview.clipId === v.clipId &&
      v.videoMotionReview.referenceId === v.referenceId &&
      v.videoMotionReview.sourceVersion === v.sourceVersion &&
      v.videoMotionReview.referenceVersion === v.referenceVersion &&
      v.videoMotionReview.parentManifestSha256 === v.parentManifestSha256 &&
      v.videoMotionReview.actual.originalSha256 === v.originalSha256 &&
      v.videoMotionReview.actual.windowManifestSha256 === v.windowManifestSha256 &&
      v.videoMotionReview.reference.windowManifestSha256 === v.referenceWindowManifestSha256)),
  '动作审阅与原视频意图来源不符')
  .refine(v => {
    if (!v.videoMotionReview) return true;
    try { assertVideoMotionManifest(v.videoMotionReview, v, v.expectedManifest); return true; }
    catch { return false; }
  }, '动作审阅与意图的双视频清单不符')
  .refine(v => v.clipId === 'native-video'
    ? v.parentProvenance === 'godot-movie-writer' && v.parentClock === 'fixed-engine-time'
    : v.parentProvenance === undefined && v.parentClock === undefined)
  .refine((v) => v.mode === 'reference'
    ? !!v.referenceId && !v.playtestId && !v.clipId && !v.parentManifestSha256 &&
      !v.referenceVersion && !v.referenceWindow && v.expectedManifest.length === 1 &&
      v.expectedManifest[0].id === 'reference-video'
    : !!v.playtestId && !!v.clipId && !!v.parentManifestSha256 &&
      v.expectedManifest[0].id === 'actual-video' &&
      (v.referenceVersion
        ? !!v.referenceId && !!v.referenceWindow && !!v.referenceWindowManifestSha256 &&
          v.expectedManifest.length === 2 && v.expectedManifest[1].id === 'reference-video'
        : !v.referenceId && !v.referenceWindow && !v.referenceWindowManifestSha256 && v.expectedManifest.length === 1))
  .refine((v) => v.id === hash(JSON.stringify({
    version: v.version, ownerId: v.ownerId, backendSha256: v.backendSha256,
    projectId: v.projectId, sessionId: v.sessionId, mode: v.mode,
    sourceVersion: v.sourceVersion, originalSha256: v.originalSha256,
    ...(v.mode === 'playtest' ? { parentManifestSha256: v.parentManifestSha256,
      playtestId: v.playtestId, clipId: v.clipId,
      ...(v.parentProvenance ? { parentProvenance: v.parentProvenance, parentClock: v.parentClock } : {}),
    } : {}),
    ...(v.videoReview ? { videoReview: v.videoReview } : {}),
    ...(v.referenceId ? { referenceId: v.referenceId, ...(v.mode === 'playtest'
      ? { referenceVersion: v.referenceVersion, referenceWindow: v.referenceWindow } : {}) } : {}),
    window: v.window,
  })), '视频意图内容与稳定ID不匹配');
export type VideoObservationIntent = z.infer<typeof videoObservationIntentSchema>;
const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
/** Discover only durable original-reference intents. This is a read-only
 * receipt lookup; neither failed nor unknown jobs gain observation authority. */
export function referenceVideoObservationIntents(
  store: Pick<Store, 'list'>, owner: string, reference: ReferenceMedia,
) {
  if (reference.status !== 'ready' || !reference.mime.startsWith('video/')) return [];
  return store.list('video-observation-intent', owner).flatMap((row) => {
    const parsed = videoObservationIntentSchema.safeParse(row);
    if (!parsed.success) return [];
    const intent = parsed.data;
    return intent.mode === 'reference' && intent.ownerId === owner &&
      intent.projectId === reference.projectId && intent.referenceId === reference.id &&
      intent.sourceVersion === reference.sha256 && intent.originalSha256 === reference.sha256 &&
      intent.jobId ? [intent] : [];
  }).toSorted((a, b) => a.id.localeCompare(b.id));
}
export function matchesVideoObservationReceipt(
  job: Pick<PerceptionJob, 'id' | 'projectId' | 'sessionId' | 'runId' | 'requestId' | 'purpose' | 'sourceVersion' | 'referenceVersion' | 'inputSha256' | 'videoMotionReview'> & { inputManifest?: unknown },
  intent: VideoObservationIntent,
) {
  return (!intent.jobId || job.id === intent.jobId) &&
    job.projectId === intent.projectId && job.sessionId === intent.sessionId &&
    job.runId === intent.runId && job.requestId === intent.requestId && job.purpose === 'vision' &&
    job.sourceVersion === intent.sourceVersion && job.referenceVersion === intent.referenceVersion &&
    job.inputSha256 === intent.inputSha256 &&
    (intent.videoMotionReview
      ? job.videoMotionReview?.version === intent.videoMotionReview.version &&
        job.videoMotionReview.contextSha256 === hash(JSON.stringify(intent.videoMotionReview))
      : job.videoMotionReview === undefined) &&
    JSON.stringify(job.inputManifest) === JSON.stringify(intent.expectedManifest);
}
/** Native media preparation and the usual guarded perception submission. A
 * saved intent can only read its exact original job/request, including unknown
 * results. Missing or mismatched receipts never cause a second paid request. */
export async function submitVideoObservation(options: {
  owner: string; backend: string; project: string; session: string; run: string;
  store: Store; executor: IsolatedExecutor; binary: { path: string; sha256: string }; folder: string;
  mode: 'reference' | 'playtest'; source: Buffer; sourceVersion: string; window: ContinuousVideoWindow;
  parent?: { manifestSha256: string; playtestId: string; clipId: string;
    provenance?: 'godot-movie-writer'; clock?: 'fixed-engine-time' };
  reference?: { id: string; source: Buffer; window: ContinuousVideoWindow };
  videoReview?: 'motion';
  admit: (raw: unknown, context: PerceptionEffectContext) => PerceptionInput;
  post: (input: PerceptionInput) => Promise<PerceptionJob>;
  get: (id: string) => Promise<PerceptionJob>;
  byRequest: (query: { projectId: string; sessionId: string; runId: string; requestId: string }) => Promise<PerceptionJob | undefined>;
  signal?: AbortSignal;
}): Promise<{
  job: PerceptionJob; intent: VideoObservationIntent;
  coverage: 'bounded-video-model-samples'; audioAnalyzed: false; acceptance: false;
}> {
  const { source, reference } = options;
  const videoReview = z.literal('motion').optional().parse(options.videoReview);
  if (videoReview && (options.mode !== 'playtest' || !options.parent || !reference))
    throw Error('动作审阅需要实际试玩和明确原片的双视频');
  const window = continuousVideoWindowSchema.parse(options.window);
  const referenceWindow = reference ? continuousVideoWindowSchema.parse(reference.window) : undefined;
  const keyBody = {
    version: 'video-observation-v1', ownerId: options.owner, backendSha256: hash(options.backend),
    projectId: options.project, sessionId: options.session, mode: options.mode,
    sourceVersion: options.sourceVersion, originalSha256: hash(source),
    ...(options.parent ? { parentManifestSha256: options.parent.manifestSha256,
      playtestId: options.parent.playtestId, clipId: options.parent.clipId,
      ...(options.parent.provenance ? { parentProvenance: options.parent.provenance,
        parentClock: options.parent.clock } : {}),
    } : {}),
    ...(videoReview ? { videoReview } : {}),
    ...(reference ? { referenceId: reference.id, ...(options.mode === 'playtest'
      ? { referenceVersion: hash(reference.source), referenceWindow } : {}) } : {}),
    window,
  };
  const id = hash(JSON.stringify(keyBody)), kind = 'video-observation-intent';
  const previous = options.store.get(kind, id, options.owner);
  if (previous) {
    const intent = videoObservationIntentSchema.parse(previous);
    if (Object.entries(keyBody).some(([key, value]) => JSON.stringify(intent[key as keyof VideoObservationIntent]) !== JSON.stringify(value)))
      throw Error('原视频观察意图归属或原始字节不符，未重发');
    const saved = await prepareVideoWindow({ ...options, window, readOnly: true });
    const paired = reference && options.mode === 'playtest'
      ? await prepareVideoWindow({ ...options, source: reference.source, window: referenceWindow!, readOnly: true }) : undefined;
    if (saved.sample.manifestSha256 !== intent.windowManifestSha256 ||
      paired?.sample.manifestSha256 !== intent.referenceWindowManifestSha256)
      throw Error('原视频观察窗口谱系变化，未重发');
    const job = intent.jobId ? await options.get(intent.jobId) : await options.byRequest({
      projectId: intent.projectId, sessionId: intent.sessionId, runId: intent.runId, requestId: intent.requestId,
    });
    if (!job || !matchesVideoObservationReceipt(job, intent))
      throw Error('原视频观察回执待核对，未重复发送收费请求');
    if (!intent.jobId) options.store.put(kind, options.owner, { ...intent, jobId: job.id });
    return { job, intent, coverage: 'bounded-video-model-samples', audioAnalyzed: false, acceptance: false };
  }
  const prepared = await prepareVideoWindow({ ...options, window });
  const other = reference && options.mode === 'playtest'
    ? await prepareVideoWindow({ ...options, source: reference.source, window: referenceWindow! }) : undefined;
  const videos = [prepared, ...(other ? [other] : [])].map((item, index) => ({
    id: options.mode === 'playtest' && index === 0 ? 'actual-video' : 'reference-video',
    offsetSeconds: item.sample.offsetSeconds, durationSeconds: item.sample.mp4.durationSeconds,
    mime: 'video/mp4' as const, fps: item.sample.window.fps, data: item.bytes.toString('base64'),
  }));
  if (prepared.bytes.length + (other?.bytes.length || 0) > 4 * 1024 * 1024)
    throw Error('双视频输入合计超出原有4MiB预算，未提交模型');
  const expectedManifest = videos.map((video) => {
    const bytes = Buffer.from(video.data, 'base64'), measured = inspectEvidenceMp4(bytes);
    return {
      id: video.id, kind: 'video', sha256: hash(bytes), bytes: bytes.length,
      seconds: video.offsetSeconds, durationSeconds: measured.durationSeconds,
      video: { codec: measured.codec, width: measured.width, height: measured.height,
        frameCount: measured.frameCount, modelSamplingFps: video.fps,
        timelineSha256: hash(JSON.stringify(measured.frameSeconds)), audioCaptured: false },
    };
  });
  const motionReview = videoReview ? videoMotionReviewContextSchema.parse({
    version: videoMotionReviewVersion, scope: videoMotionReviewScope,
    projectId: options.project, sessionId: options.session,
    playtestId: options.parent!.playtestId, clipId: options.parent!.clipId, referenceId: reference!.id,
    sourceVersion: options.sourceVersion, referenceVersion: hash(reference!.source),
    parentManifestSha256: options.parent!.manifestSha256,
    actual: {
      evidenceId: 'actual-video', originalSha256: hash(source), windowManifestSha256: prepared.sample.manifestSha256,
      sha256: expectedManifest[0].sha256, bytes: expectedManifest[0].bytes,
      offsetSeconds: expectedManifest[0].seconds, durationSeconds: expectedManifest[0].durationSeconds,
      video: expectedManifest[0].video, clock: options.parent!.clock === 'fixed-engine-time'
        ? 'fixed-engine-time' : 'source-pts',
    },
    reference: {
      evidenceId: 'reference-video', originalSha256: hash(reference!.source),
      windowManifestSha256: other!.sample.manifestSha256,
      sha256: expectedManifest[1].sha256, bytes: expectedManifest[1].bytes,
      offsetSeconds: expectedManifest[1].seconds, durationSeconds: expectedManifest[1].durationSeconds,
      video: expectedManifest[1].video, clock: 'source-pts',
    },
  }) : undefined;
  options.signal?.throwIfAborted();
  const input = options.admit({
    requestId: 'video-observation:' + id, projectId: options.project, sessionId: options.session,
    runId: options.run, traceId: options.run, purpose: 'vision', sourceVersion: options.sourceVersion,
    ...(other ? { referenceVersion: hash(reference!.source) } : {}),
    question: '只依据本次实际视频抽帧记录角色身份、身体动作和独立特效的起手、释放、轨迹、命中、恢复。' +
      (options.parent?.clock === 'fixed-engine-time'
        ? '实际作品来自Godot MovieWriter的固定引擎时间输出，不是墙钟录像或实时性能测量。' : '') +
      '双片分别使用其原始时间轴，不假定同步；区分可见变化和推测，遮挡、特效归属、未采样瞬间及声音列unknowns。' +
      '这是有界动作观察，不是全游戏验收或评分。关注：' + (window.focus || '身体动作、独立VFX、动作顺序与画面差异'),
    frames: [], audios: [], videos,
    ...(motionReview ? { videoMotionReview: motionReview } : {}),
  }, { kind: options.mode === 'reference' ? 'reference-analysis' : 'playtest-video-observation',
    originalSha256: hash(source) });
  options.signal?.throwIfAborted();
  const intent = videoObservationIntentSchema.parse({
    ...keyBody, id, purpose: 'vision', requestId: input.requestId, runId: options.run,
    windowManifestSha256: prepared.sample.manifestSha256,
    ...(other ? { referenceWindowManifestSha256: other.sample.manifestSha256 } : {}),
    expectedManifest, inputSha256: hash(JSON.stringify({ ...input, requestId: undefined })),
    ...(motionReview ? { videoMotionReview: motionReview } : {}),
  });
  const inserted = options.store.db.prepare(
    'INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING',
  ).run(kind, id, options.owner, JSON.stringify(intent));
  // Another service/process may have reserved this exact effect while its
  // media was being prepared. Its durable request owns the POST; only read it.
  if (!inserted.changes) return submitVideoObservation(options);
  const job = await options.post(input);
  if (!matchesVideoObservationReceipt(job, intent)) throw Error('视频观察回执身份不匹配；原意图保留且未重发');
  options.store.put(kind, options.owner, { ...intent, jobId: job.id });
  return { job, intent: { ...intent, jobId: job.id },
    coverage: 'bounded-video-model-samples', audioAnalyzed: false, acceptance: false };
}
