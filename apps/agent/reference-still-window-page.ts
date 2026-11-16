import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { ReferenceMedia } from '../../packages/shared/perception.ts';
import { readReferenceWindowFrame, referenceWindowIntentSchema } from './reference-window-contract.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const count = z.number().int().min(0).max(1_000_000);
const dimension = z.number().int().min(1).max(32768);
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
export const referenceStillFrameSchema = z.object({
  frameSelection: z.object({
    referenceId: z.uuid(), windowIntentId: sha, frameId: z.string().regex(/^frame-(?:[0-9]|1[01])$/u),
  }).strict(),
  sourceSha256: sha, sampleSha256: sha, decoderSha256: sha,
  sourceDimensions: z.object({ width: dimension, height: dimension }).strict(),
  window: z.object({
    startSeconds: z.number().finite().nonnegative(), durationSeconds: z.number().finite().positive(),
    crop: z.object({ x: count, y: count, width: dimension, height: dimension }).strict().nullable(),
  }).strict(),
  requestedSeconds: z.number().finite().nonnegative(),
  seconds: z.number().finite().nonnegative(), sha256: sha, bytes: z.number().int().positive(),
  observationRead: z.object({
    tool: z.literal('list_references'), parameters: z.object({
      view: z.literal('still_observations'), referenceId: z.uuid(),
      stillObservation: z.object({ jobId: z.uuid() }).strict(),
    }).strict(),
  }).strict().optional(),
}).strict().refine(f => f.seconds >= f.window.startSeconds &&
  f.seconds <= f.window.startSeconds + f.window.durationSeconds &&
  f.requestedSeconds >= f.window.startSeconds &&
  f.requestedSeconds <= f.window.startSeconds + f.window.durationSeconds &&
  (!f.window.crop || (f.window.crop.x + f.window.crop.width <= f.sourceDimensions.width &&
    f.window.crop.y + f.window.crop.height <= f.sourceDimensions.height)));
export type ReferenceStillFrame = z.infer<typeof referenceStillFrameSchema>;
export const referenceStillFramePageOptions = z.object({
  offset: count.default(0), limit: z.number().int().min(1).max(16).default(16),
  inventorySha256: sha.optional(),
}).strict();
export const referenceStillFramePageSchema = z.object({
  protocol: z.literal('lightmao-reference-still-frame-page-v1'),
  scope: z.literal('saved-reference-pixels-only'), referenceId: z.uuid(), sourceSha256: sha,
  inventorySha256: sha, offset: count, total: count, nextOffset: count.nullable(),
  frames: z.array(referenceStillFrameSchema.extend({ index: count })).max(16),
  acceptance: z.literal(false), limitation: z.string(),
}).strict().refine(p => p.offset <= p.total && p.offset + p.frames.length <= p.total &&
  p.frames.every((f, i) => f.index === p.offset + i &&
    f.frameSelection.referenceId === p.referenceId && f.sourceSha256 === p.sourceSha256) &&
  p.nextOffset === (p.offset + p.frames.length < p.total ? p.offset + p.frames.length : null));

/** Local saved namespaces only. A job address is not a verified verdict and
 * no job is necessary to rediscover pixels saved before an uncertain POST. */
export function referenceStillFrameInventory(
  store: Pick<Store, 'get' | 'list'>, owner: string, reference: ReferenceMedia,
) {
  if (reference.status !== 'ready') return [];
  return store.list('reference-window-observation-intent', owner).flatMap(raw => {
    const saved = referenceWindowIntentSchema.safeParse(raw);
    if (!saved.success) return [];
    const intent = saved.data;
    if (!reference.durationSeconds ||
      intent.sample.window.startSeconds + intent.sample.window.durationSeconds > reference.durationSeconds) return [];
    const stored = referenceWindowIntentSchema.safeParse(
      store.get('reference-window-observation-intent', intent.id, owner),
    );
    if (!stored.success || JSON.stringify(stored.data) !== JSON.stringify(intent)) return [];
    return intent.sample.frames.flatMap((savedFrame, index) => {
      const frameId = 'frame-' + index;
      const selected = readReferenceWindowFrame(store, owner, reference, intent.id, frameId);
      if (!selected || selected.window.sampleSha256 !== digest(intent.sample)) return [];
      const row = referenceStillFrameSchema.safeParse({
        frameSelection: { referenceId: reference.id, windowIntentId: intent.id, frameId },
        sourceSha256: intent.sourceVersion, sampleSha256: selected.window.sampleSha256,
        decoderSha256: intent.sample.decoderSha256,
        sourceDimensions: { width: intent.sample.width, height: intent.sample.height },
        window: { startSeconds: intent.sample.window.startSeconds,
          durationSeconds: intent.sample.window.durationSeconds, crop: intent.sample.window.crop || null },
        requestedSeconds: savedFrame.requestedSeconds, seconds: selected.frame.seconds,
        sha256: selected.frame.sha256, bytes: selected.frame.bytes,
        ...(intent.jobId ? { observationRead: {
          tool: 'list_references', parameters: { view: 'still_observations', referenceId: reference.id,
            stillObservation: { jobId: intent.jobId } },
        } } : {}),
      });
      return row.success ? [row.data] : [];
    });
  }).toSorted((a, b) => a.seconds - b.seconds ||
    a.frameSelection.windowIntentId.localeCompare(b.frameSelection.windowIntentId) ||
    a.frameSelection.frameId.localeCompare(b.frameSelection.frameId));
}

/** Callers authenticate current source and saved frame bytes before paging. */
export function referenceStillFramePage(
  reference: ReferenceMedia, frames: ReferenceStillFrame[],
  raw: z.input<typeof referenceStillFramePageOptions>,
) {
  const options = referenceStillFramePageOptions.parse(raw);
  const inventory = { referenceId: reference.id, sourceSha256: reference.sha256,
    frames: frames.map(f => referenceStillFrameSchema.parse(f)) };
  const inventorySha256 = digest(inventory);
  if ((options.offset > 0 && !options.inventorySha256) ||
    (options.inventorySha256 && options.inventorySha256 !== inventorySha256))
    throw Error('原片静帧inventory已变化或缺少原清单SHA；从offset:0重新读取，不重新分析或导出');
  if (options.offset > frames.length) throw Error('原片静帧offset超过当前有效索引');
  const rows = inventory.frames.slice(options.offset, options.offset + options.limit)
    .map((f, i) => ({ ...f, index: options.offset + i }));
  return referenceStillFramePageSchema.parse({
    protocol: 'lightmao-reference-still-frame-page-v1', scope: 'saved-reference-pixels-only',
    referenceId: reference.id, sourceSha256: reference.sha256, inventorySha256,
    offset: options.offset, total: frames.length, frames: rows,
    nextOffset: options.offset + rows.length < frames.length ? options.offset + rows.length : null,
    acceptance: false,
    limitation: '已核对当前原片及已保存静帧字节；仅这些采样画面。observationRead只给原任务地址，状态及模型判断需另读。不解码、不提交、不导出；不证明阶段、完整动作、音频或同步。',
  });
}

export function referenceStillFramePageContext(name: string, raw: unknown, limit: number) {
  if (name !== 'list_references') return;
  const parsed = referenceStillFramePageSchema.safeParse(raw); if (!parsed.success) return;
  const p = parsed.data, { frames: all, limitation: _, ...header } = p, frames = [...all];
  const render = () => JSON.stringify({
    ...header, frames, nextOffset: p.offset + frames.length < p.total ? p.offset + frames.length : null,
    contextOmittedRows: all.length - frames.length,
    note: '完整frameSelection可用于导出/导入；对比时复制windowIntentId及frameId。仅采样像素，不验收；续页复用inventorySha256，省略行从nextOffset读。',
  });
  while (frames.length && render().length > limit) frames.pop();
  if (render().length <= limit) return render();
  const fallback = JSON.stringify({
    protocol: p.protocol, referenceId: p.referenceId, inventorySha256: p.inventorySha256,
    offset: p.offset, total: p.total, frames: [], nextOffset: all.length ? p.offset : p.nextOffset,
    contextOmittedRows: all.length, acceptance: false, note: '预算未容纳完整行；从原工具归档回读，未推进覆盖。',
  });
  if (fallback.length <= limit) return fallback;
}
