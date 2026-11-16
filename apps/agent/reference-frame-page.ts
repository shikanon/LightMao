import { createHash } from 'node:crypto';
import { z } from 'zod';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const count = z.number().int().nonnegative().max(1_000_000);
const dimension = z.number().int().min(1).max(32768);
const frame = z.object({
  assetId: z.uuid(), sha256: sha, referenceId: z.uuid(), sourceSha256: sha, manifestSha256: sha,
  frameId: z.string(), seconds: z.number().finite().nonnegative(),
  crop: z.object({ x: count, y: count, width: dimension, height: dimension }).strict().nullable(),
  width: dimension, height: dimension, resolution: z.enum(['sample', 'native']),
  assetKind: z.literal('foreground-anchor').optional(), sourceAssetId: z.uuid().optional(),
}).strict();
export { frame as referenceFrameIndexEntrySchema };
export const referenceFramePageOptions = z.object({
  offset: count.default(0), limit: z.number().int().min(1).max(16).default(16),
  inventorySha256: sha.optional(),
}).strict();
export const referenceFramePageSchema = z.object({
  protocol: z.literal('lightmao-exported-reference-frame-page-v1'),
  scope: z.literal('model-reference-only'), referenceIds: z.array(z.uuid()),
  inventorySha256: sha, offset: count, total: count, nextOffset: count.nullable(),
  frames: z.array(frame.extend({ index: count })).max(16),
  acceptance: z.literal(false), limitation: z.string(),
}).strict().refine(p => p.offset <= p.total && p.offset + p.frames.length <= p.total &&
  new Set(p.referenceIds).size === p.referenceIds.length &&
  p.frames.every(f => p.referenceIds.includes(f.referenceId)) &&
  p.frames.every((f, i) => f.index === p.offset + i) &&
  p.nextOffset === (p.offset + p.frames.length < p.total ? p.offset + p.frames.length : null));

/** Metadata from authenticated original grants, never candidate names or a
 * new upload. A continuation is valid only for this current selected index. */
export function referenceFramePage(
  referenceIds: string[], frames: z.infer<typeof frame>[],
  raw: z.input<typeof referenceFramePageOptions>,
) {
  const options = referenceFramePageOptions.parse(raw), ids = [...new Set(referenceIds)].sort();
  const inventory = { referenceIds: ids, frames: frames.map(f => frame.parse(f)) };
  const inventorySha256 = createHash('sha256').update(JSON.stringify(inventory)).digest('hex');
  if ((options.offset > 0 && !options.inventorySha256) ||
      (options.inventorySha256 && options.inventorySha256 !== inventorySha256))
    throw Error('原片导出索引 inventory 已变化或缺少原清单SHA；从offset:0重新读取，不重导出素材');
  if (options.offset > frames.length) throw Error('导出帧offset超过当前有效索引');
  const rows = inventory.frames.slice(options.offset, options.offset + options.limit)
    .map((f, i) => ({ ...f, index: options.offset + i }));
  return referenceFramePageSchema.parse({
    protocol: 'lightmao-exported-reference-frame-page-v1', scope: 'model-reference-only',
    referenceIds: ids, inventorySha256, offset: options.offset, total: inventory.frames.length, frames: rows,
    nextOffset: options.offset + rows.length < inventory.frames.length ? options.offset + rows.length : null,
    acceptance: false,
    limitation: '已选原片的有效导出索引；不生成、不上传、不授予写权限或角色/阶段/动作验收。续页复用inventorySha256，索引变化重新读首页。',
  });
}

/** Continue after displayed rows, including when the existing budget fits no
 * row. Original complete pages remain available through their archive ref. */
export function referenceFramePageContext(name: string, raw: unknown, limit: number) {
  if (name !== 'list_references') return;
  const parsed = referenceFramePageSchema.safeParse(raw); if (!parsed.success) return;
  const p = parsed.data, { frames: all, limitation: _, ...header } = p, frames = [...all];
  const render = () => JSON.stringify({
    ...header, frames, nextOffset: p.offset + frames.length < p.total ? p.offset + frames.length : null,
    contextOmittedRows: all.length - frames.length,
    note: frames.length || !all.length
      ? '续页复用inventorySha256；省略行从nextOffset读。原页见归档，索引不验收。'
      : '预算未容纳完整行，读归档原页；未推进覆盖，不重导出。',
  });
  while (frames.length && render().length > limit) frames.pop();
  if (render().length <= limit) return render();
  const fallback = JSON.stringify({
    protocol: p.protocol, inventorySha256: p.inventorySha256,
    offset: p.offset, total: p.total, frames: [], nextOffset: all.length ? p.offset : p.nextOffset,
    contextOmittedRows: all.length, acceptance: false, note: '完整行与来源见原归档。',
  });
  if (fallback.length <= limit) return fallback;
}
