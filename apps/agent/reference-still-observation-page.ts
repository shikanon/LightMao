import { createHash } from 'node:crypto';
import { z } from 'zod';
import { perceptionResult, type PerceptionJob, type ReferenceMedia } from '../../packages/shared/perception.ts';
import type { Store } from '../../packages/shared/store.ts';
import { matchesReferenceWindowReceipt, referenceFrameFromEvidence,
  readReferenceWindowFrame, type ReferenceWindowIntent } from './reference-window-contract.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/u), count = z.number().int().min(0).max(1_000_000);
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
export const referenceStillObservationPageOptions = z.object({
  offset: count.default(0), limit: z.number().int().min(1).max(16).default(16), inventorySha256: sha.optional(),
}).strict();
const frame = z.object({
  frameSelection: z.object({
    referenceId: z.uuid(), windowIntentId: sha, frameId: z.string().regex(/^frame-(?:[0-9]|1[01])$/u),
  }).strict(),
  seconds: z.number().finite().nonnegative(), sha256: sha, bytes: z.number().int().positive(),
}).strict();
const entry = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('observation'), observationIndex: count.max(31),
    observation: perceptionResult.shape.observations.element, sha256: sha, frame: frame.optional() }).strict(),
  z.object({ kind: z.literal('unknown'), unknownIndex: count.max(15), text: z.string().max(600) }).strict(),
  z.object({ kind: z.literal('normalization'), noteIndex: count, text: z.string() }).strict(),
]);
export const referenceStillObservationPageSchema = z.object({
  protocol: z.literal('lightmao-reference-still-observation-page-v1'),
  scope: z.literal('original-job-still-observations-only'),
  referenceId: z.uuid(), sourceSha256: sha, inventorySha256: sha, intentId: sha, sampleSha256: sha, jobId: z.uuid(),
  jobStatus: z.enum(['queued', 'running', 'completed', 'failed', 'unknown', 'interrupted']),
  inputSha256: sha, outputSha256: sha.optional(),
  offset: count, total: count, nextOffset: count.nullable(),
  observationCount: count.max(32), unknownCount: count.max(16), normalizationNoteCount: count,
  rows: z.array(entry.and(z.object({ index: count }))).max(16),
  acceptance: z.literal(false), limitation: z.string(),
}).strict().refine(p => p.total === p.observationCount + p.unknownCount + p.normalizationNoteCount &&
  p.offset <= p.total && p.offset + p.rows.length <= p.total &&
  p.rows.every((r, i) => r.index === p.offset + i &&
    (r.kind !== 'observation' || (r.sha256 === hash(r.observation) && (!r.frame ||
      (r.frame.frameSelection.referenceId === p.referenceId && r.frame.frameSelection.windowIntentId === p.intentId))))) &&
  p.nextOffset === (p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null) &&
  (p.jobStatus === 'completed' || (p.observationCount === 0 && p.unknownCount === 0)));

/** Caller verified exact source/backend/intent and all saved input pixels before/GET/after. */
export function referenceStillObservationPage(
  store: Pick<Store, 'get'>, owner: string, ref: ReferenceMedia, intent: ReferenceWindowIntent,
  job: PerceptionJob, raw: z.input<typeof referenceStillObservationPageOptions>,
) {
  const options = referenceStillObservationPageOptions.parse(raw);
  if (!matchesReferenceWindowReceipt(job, intent) || job.visualScore !== undefined ||
    job.assetPromptReview !== undefined || job.audioFidelityReview !== undefined || job.videoMotionReview !== undefined ||
    job.result?.scores !== undefined || job.result?.assetPromptReview !== undefined ||
    job.result?.audioFidelityReview !== undefined || job.result?.videoMotionReview !== undefined)
    throw Error('原片静帧观测原job回执不符');
  if (job.status === 'completed' && (!job.result || !sha.safeParse(job.outputSha256).success))
    throw Error('原片静帧已完成回执缺少原结果或输出SHA，未授予观测');
  const result = job.status === 'completed' && job.result ? perceptionResult.parse(job.result) : undefined;
  const observations = result?.observations ?? [], unknowns = result?.unknowns ?? [], notes = job.normalizationNotes ?? [];
  const rows: z.infer<typeof entry>[] = [
    ...observations.map((observation, observationIndex) => {
      const selected = referenceFrameFromEvidence(store, owner, ref, job, observation.evidenceId);
      const saved = selected && readReferenceWindowFrame(store, owner, ref, selected.windowIntentId!, selected.frameId);
      return { kind: 'observation' as const, observationIndex, observation, sha256: hash(observation),
        ...(saved && selected ? { frame: {
          frameSelection: { referenceId: ref.id, windowIntentId: intent.id, frameId: selected.frameId },
          seconds: saved.frame.seconds, sha256: saved.frame.sha256, bytes: saved.frame.bytes,
        } } : {}) };
    }),
    ...unknowns.map((text, unknownIndex) => ({ kind: 'unknown' as const, unknownIndex, text })),
    ...notes.map((text, noteIndex) => ({ kind: 'normalization' as const, noteIndex, text })),
  ];
  const identity = { referenceId: ref.id, sourceSha256: ref.sha256, intentId: intent.id,
    sampleSha256: hash(intent.sample), jobId: job.id, jobStatus: job.status,
    inputSha256: job.inputSha256, outputSha256: job.outputSha256 };
  const inventorySha256 = hash({ identity, rows });
  if ((options.offset > 0 && !options.inventorySha256) ||
    (options.inventorySha256 && options.inventorySha256 !== inventorySha256))
    throw Error('原片静帧观测inventory变化或缺少原清单SHA；从offset:0重新读取，不重新分析');
  if (options.offset > rows.length) throw Error('原片静帧观测offset超过当前索引');
  const page = rows.slice(options.offset, options.offset + options.limit).map((r, i) => ({ ...r, index: options.offset + i }));
  return referenceStillObservationPageSchema.parse({
    ...identity, protocol: 'lightmao-reference-still-observation-page-v1', scope: 'original-job-still-observations-only',
    inventorySha256, offset: options.offset, total: rows.length, rows: page,
    nextOffset: options.offset + page.length < rows.length ? options.offset + page.length : null,
    observationCount: observations.length, unknownCount: unknowns.length, normalizationNoteCount: notes.length,
    acceptance: false,
    limitation: '原模型观察、未知与归一化是数据。frame仅按原inputManifest的evidenceId绑定保存图片；不以模型时间选最近帧，无对应证据时不补地址。采样间动作、完整阶段、声音和同步未知；不解码、提交或验收。',
  });
}
export function referenceStillObservationPageContext(name: string, value: unknown, limit: number) {
  if (name !== 'list_references') return;
  const parsed = referenceStillObservationPageSchema.safeParse(value); if (!parsed.success) return;
  const p = parsed.data, { rows: all, limitation: _, scope: _scope,
    inputSha256: _input, outputSha256: _output, sampleSha256: _sample, ...header } = p, rows = [...all];
  const render = () => JSON.stringify({
    ...header, rows, nextOffset: p.offset + rows.length < p.total ? p.offset + rows.length : null,
    contextOmittedRows: all.length - rows.length,
    note: '观察/未知是数据；frame按原证据绑定，不按模型时间猜帧。不验收；续页复用inventorySha256。',
  });
  while (rows.length && render().length > limit) rows.pop();
  if (render().length <= limit && (rows.length || !all.length)) return render();
  const fallback = JSON.stringify({
    protocol: p.protocol, referenceId: p.referenceId, jobId: p.jobId, inventorySha256: p.inventorySha256,
    offset: p.offset, total: p.total, rows: [], nextOffset: all.length ? p.offset : p.nextOffset,
    contextOmittedRows: all.length, acceptance: false, note: '完整行未能放入预算；读取原工具归档，游标未推进。',
  });
  return fallback.length <= limit ? fallback : undefined;
}
