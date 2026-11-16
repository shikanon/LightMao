import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { ReferenceMedia } from '../../packages/shared/perception.ts';
import { generationImageDimensions } from '../../packages/shared/generation-layers.ts';
import { readReferenceWindowFrame, referenceWindowIntentSchema } from './reference-window-contract.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const dimension = z.number().int().min(1).max(32768);
const dimensions = z.object({ width: dimension, height: dimension }).strict();
const seconds = z.number().finite().nonnegative();
export const referenceFramePixelSelector = z.object({
  referenceId: z.uuid(), frameId: z.string().regex(/^frame-(?:[0-9]|1[01])$/u),
  windowIntentId: sha.optional(),
}).strict();
export const referenceFramePixelSource = z.object({
  kind: z.literal('reference-frame'), referenceId: z.uuid(),
  frameId: z.string().regex(/^frame-(?:[0-9]|1[01])$/u),
  sourceSha256: sha, referenceMetadataSha256: sha,
  sourceDimensions: dimensions, savedDimensions: dimensions,
  pixelsSha256: sha, pixelsBytes: z.number().int().positive(),
  seconds, requestedSeconds: seconds.nullable(),
  timeEvidence: z.enum(['saved-overview-record', 'saved-window-decoder-record']),
  window: z.object({
    intentId: sha, intentSha256: sha, sampleSha256: sha, manifestSha256: sha, decoderSha256: sha,
    startSeconds: seconds, durationSeconds: z.number().finite().positive(),
    crop: z.object({
      x: z.number().int().nonnegative(), y: z.number().int().nonnegative(),
      width: dimension, height: dimension,
    }).strict().nullable(),
  }).strict().nullable(),
}).strict().refine(f => f.window
  ? f.timeEvidence === 'saved-window-decoder-record' && f.requestedSeconds !== null &&
    f.seconds >= f.window.startSeconds && f.seconds <= f.window.startSeconds + f.window.durationSeconds &&
    f.requestedSeconds >= f.window.startSeconds &&
    f.requestedSeconds <= f.window.startSeconds + f.window.durationSeconds &&
    (!f.window.crop || (f.window.crop.x + f.window.crop.width <= f.sourceDimensions.width &&
      f.window.crop.y + f.window.crop.height <= f.sourceDimensions.height))
  : f.timeEvidence === 'saved-overview-record' && f.requestedSeconds === null);
export type ReferenceFramePixelSource = z.infer<typeof referenceFramePixelSource>;
const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');

/** Read exactly one previously saved JPEG. Authentication is repeated by the
 * caller after normalization. No original-video decoder or provider is used. */
export async function readSavedReferenceFramePixels(o: {
  store: Pick<Store, 'get'>; owner: string; project: string; apiUrl: string;
  reference: ReferenceMedia; folder: string; selector: z.infer<typeof referenceFramePixelSelector>;
  signal?: AbortSignal;
}) {
  const { reference: ref, selector: a } = o;
  o.signal?.throwIfAborted();
  if (ref.id !== a.referenceId || ref.projectId !== o.project || ref.status !== 'ready' ||
      !ref.width || !ref.height || !ref.durationSeconds)
    throw Error('原片像素读取需要当前项目已就绪的选定视频');
  let frame = ref.frames.find(f => f.id === a.frameId);
  let window: ReferenceFramePixelSource['window'] = null;
  let requestedSeconds: number | null = null;
  if (a.windowIntentId) {
    const raw = o.store.get('reference-window-observation-intent', a.windowIntentId, o.owner);
    const intent = referenceWindowIntentSchema.parse(raw);
    const selected = readReferenceWindowFrame(o.store, o.owner, ref, a.windowIntentId, a.frameId);
    if (!selected || intent.id !== hash(JSON.stringify([
      o.owner, o.apiUrl, o.project, intent.sessionId, ref.id, ref.sha256, intent.sample.window,
    ])) || intent.sample.durationSeconds !== ref.durationSeconds ||
      intent.sample.window.startSeconds + intent.sample.window.durationSeconds > ref.durationSeconds)
      throw Error('静帧窗口的原片、后端或请求身份不符；未回退到概览或连续视频');
    const manifest = await readFile(join(o.folder, 'motion-windows', intent.id, 'video-sample.json'),
      { signal: o.signal });
    const sample = referenceWindowIntentSchema.shape.sample.parse(JSON.parse(manifest.toString('utf8')));
    if (JSON.stringify(sample) !== JSON.stringify(intent.sample))
      throw Error('静帧保存清单与原输入不符');
    frame = selected.frame;
    requestedSeconds = sample.frames[Number(a.frameId.slice(6))].requestedSeconds;
    window = {
      intentId: intent.id, intentSha256: hash(JSON.stringify(raw)),
      sampleSha256: hash(JSON.stringify(sample)), manifestSha256: hash(manifest),
      decoderSha256: sample.decoderSha256, startSeconds: sample.window.startSeconds,
      durationSeconds: sample.window.durationSeconds, crop: sample.window.crop || null,
    };
  }
  if (!frame || !Number.isFinite(frame.seconds) || frame.seconds < 0 || frame.seconds > ref.durationSeconds)
    throw Error('实际保存帧不存在或时间无效；不按时间猜帧');
  const bytes = await readFile(join(o.folder,
    ...(window ? ['motion-windows', window.intentId] : []), a.frameId + '.jpg'), { signal: o.signal });
  if (bytes.length !== frame.bytes || hash(bytes) !== frame.sha256)
    throw Error('保存参考帧的字节或哈希已变化');
  const saved = generationImageDimensions(bytes);
  if (saved.mime !== 'image/jpeg') throw Error('保存参考帧不是实际JPEG');
  const source = referenceFramePixelSource.parse({
    kind: 'reference-frame', referenceId: ref.id, frameId: frame.id,
    sourceSha256: ref.sha256, referenceMetadataSha256: hash(JSON.stringify(ref)),
    sourceDimensions: { width: ref.width, height: ref.height },
    savedDimensions: { width: saved.width, height: saved.height },
    pixelsSha256: frame.sha256, pixelsBytes: frame.bytes, seconds: frame.seconds,
    requestedSeconds, timeEvidence: window ? 'saved-window-decoder-record' : 'saved-overview-record', window,
  });
  o.signal?.throwIfAborted();
  return { source, bytes };
}
