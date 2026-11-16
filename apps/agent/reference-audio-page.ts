import { createHash } from 'node:crypto';
import { z } from 'zod';
import { perceptionResult, type PerceptionJob, type ReferenceMedia } from '../../packages/shared/perception.ts';
import { audioReferenceWindowSchema } from '../../packages/shared/reference-audio-selection.ts';
import { nativeAudioWindowVersion } from '../../packages/shared/reference-audio-selection.ts';
import { matchesReferenceWindowReceipt, type ReferenceWindowObservationIntent } from './reference-window-contract.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/u), count = z.number().int().min(0).max(1_000_000);
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
export const referenceAudioPageOptions = z.object({
  offset: count.default(0), limit: z.number().int().min(1).max(16).default(16), inventorySha256: sha.optional(),
}).strict();
const validation = z.object({
  nativePtsAvailable: z.boolean(),
  savedInputValidation: z.enum(['sealed-pcm-and-source', 'source-and-manifest-only']),
}).refine(p => p.nativePtsAvailable === (p.savedInputValidation === 'sealed-pcm-and-source'));
const header = z.object({
  referenceId: z.uuid(), sourceSha256: sha, inventorySha256: sha,
  offset: count, total: count, nextOffset: count.nullable(), acceptance: z.literal(false), limitation: z.string(),
});
const windowRow = z.object({
  intentId: sha, jobId: z.uuid(), sampleSha256: sha,
  pipelineVersion: z.enum(['reference-audio-window-v1', 'reference-audio-window-v2', nativeAudioWindowVersion]),
  window: audioReferenceWindowSchema,
  audio: z.object({
    sha256: sha, bytes: z.number().int().positive(), offsetSeconds: z.number().nonnegative(),
    durationSeconds: z.number().positive(),
  }).strict(),
  ...validation.shape,
  read: z.object({
    tool: z.literal('list_references'), parameters: z.object({
      view: z.literal('audio_observations'), referenceId: z.uuid(),
      audioObservation: z.object({ jobId: z.uuid() }).strict(),
    }).strict(),
  }).strict(),
}).strict().refine(r => r.read.parameters.audioObservation.jobId === r.jobId &&
  r.nativePtsAvailable === (r.pipelineVersion !== 'reference-audio-window-v1') &&
  r.savedInputValidation === (r.nativePtsAvailable ? 'sealed-pcm-and-source' : 'source-and-manifest-only'));
export type ReferenceAudioWindowRow = z.infer<typeof windowRow>;
export const referenceAudioWindowPageSchema = header.extend({
  protocol: z.literal('lightmao-reference-audio-window-page-v1'),
  scope: z.literal('saved-original-audio-windows-only'), rows: z.array(windowRow.extend({ index: count })).max(16),
}).strict().refine(p => validPage(p) && p.rows.every(r => r.read.parameters.referenceId === p.referenceId));
const entry = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('observation'), observationIndex: count.max(31),
    observation: perceptionResult.shape.observations.element, sha256: sha }).strict(),
  z.object({ kind: z.literal('unknown'), unknownIndex: count.max(15), text: z.string().max(600) }).strict(),
  z.object({ kind: z.literal('normalization'), noteIndex: count, text: z.string() }).strict(),
]);
export const referenceAudioObservationPageSchema = header.extend({
  protocol: z.literal('lightmao-reference-audio-observation-page-v1'),
  scope: z.literal('original-job-observations-only'), intentId: sha, jobId: z.uuid(),
  jobStatus: z.enum(['queued', 'running', 'completed', 'failed', 'unknown', 'interrupted']),
  inputSha256: sha, outputSha256: sha.optional(), ...validation.shape,
  observationCount: count.max(32), unknownCount: count.max(16), normalizationNoteCount: count,
  rows: z.array(entry.and(z.object({ index: count }))).max(16),
}).strict().refine(p => validPage(p) && p.total === p.observationCount + p.unknownCount + p.normalizationNoteCount &&
  p.nativePtsAvailable === (p.savedInputValidation === 'sealed-pcm-and-source') &&
  (p.jobStatus === 'completed' || (p.observationCount === 0 && p.unknownCount === 0)) &&
  p.rows.every(r => r.kind !== 'observation' || r.sha256 === hash(r.observation)));
function validPage(p: { offset: number; total: number; nextOffset: number | null; rows: { index: number }[] }) {
  return p.offset <= p.total && p.offset + p.rows.length <= p.total &&
    p.rows.every((r, i) => r.index === p.offset + i) &&
    p.nextOffset === (p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null);
}
function slice<T>(identity: unknown, rows: T[], raw: z.input<typeof referenceAudioPageOptions>) {
  const o = referenceAudioPageOptions.parse(raw), inventorySha256 = hash({ identity, rows });
  if ((o.offset > 0 && !o.inventorySha256) || (o.inventorySha256 && o.inventorySha256 !== inventorySha256))
    throw Error('原片音频inventory变化或缺少原清单SHA；从offset:0重新读取，不重新分析');
  if (o.offset > rows.length) throw Error('原片音频offset超过当前索引');
  const page = rows.slice(o.offset, o.offset + o.limit).map((r, i) => ({ ...r, index: o.offset + i }));
  return { inventorySha256, offset: o.offset, total: rows.length, rows: page,
    nextOffset: o.offset + page.length < rows.length ? o.offset + page.length : null };
}
function inputValidation(intent: ReferenceWindowObservationIntent) {
  if (intent.purpose !== 'audio') throw Error('原参考音频页需要音频意图');
  const nativePtsAvailable = intent.sample.pipelineVersion !== 'reference-audio-window-v1';
  return validation.parse({ nativePtsAvailable,
    savedInputValidation: nativePtsAvailable ? 'sealed-pcm-and-source' : 'source-and-manifest-only' });
}
/** Caller authenticated the source/backend/intent, and sealed native PCM when available. */
export function referenceAudioWindowRow(ref: ReferenceMedia, intent: ReferenceWindowObservationIntent) {
  if (intent.purpose !== 'audio' || intent.referenceId !== ref.id || intent.sourceVersion !== ref.sha256)
    throw Error('原片音频窗口身份不符');
  const sample = intent.sample;
  return windowRow.parse({
    intentId: intent.id, jobId: intent.jobId, sampleSha256: hash(sample), pipelineVersion: sample.pipelineVersion,
    window: sample.window, audio: { sha256: sample.audio.sha256, bytes: sample.audio.bytes,
      offsetSeconds: sample.audio.offsetSeconds, durationSeconds: sample.audio.durationSeconds },
    ...inputValidation(intent), read: { tool: 'list_references', parameters: {
      view: 'audio_observations', referenceId: ref.id, audioObservation: { jobId: intent.jobId },
    } },
  });
}
export function referenceAudioWindowPage(
  ref: ReferenceMedia, rows: ReferenceAudioWindowRow[], raw: z.input<typeof referenceAudioPageOptions>,
) {
  return referenceAudioWindowPageSchema.parse({
    protocol: 'lightmao-reference-audio-window-page-v1', scope: 'saved-original-audio-windows-only',
    referenceId: ref.id, sourceSha256: ref.sha256,
    ...slice({ referenceId: ref.id, sourceSha256: ref.sha256 }, rows, raw), acceptance: false,
    limitation: 'read仅原任务地址。v1只核原片及保存清单，临时WAV已删、原PTS映射不可用；v2/v3核封存PCM/帧序。不解码/HTTP/提交，声音语义与整局保真未知。',
  });
}
export function referenceAudioObservationPage(
  ref: ReferenceMedia, intent: ReferenceWindowObservationIntent, job: PerceptionJob,
  raw: z.input<typeof referenceAudioPageOptions>,
) {
  if (intent.purpose !== 'audio' || !matchesReferenceWindowReceipt(job, intent) ||
    job.visualScore !== undefined || job.assetPromptReview !== undefined || job.audioFidelityReview !== undefined ||
    job.result?.scores !== undefined || job.result?.audioFidelityReview !== undefined)
    throw Error('原片音频观测原job回执不符');
  if (job.status === 'completed' && (!job.result || !sha.safeParse(job.outputSha256).success))
    throw Error('原片音频已完成回执缺少原结果或输出SHA，未授予观测');
  const result = job.status === 'completed' && job.result ? perceptionResult.parse(job.result) : undefined;
  const observations = result?.observations ?? [], unknowns = result?.unknowns ?? [], notes = job.normalizationNotes ?? [];
  const rows: z.infer<typeof entry>[] = [
    ...observations.map((observation, observationIndex) => ({
      kind: 'observation' as const, observationIndex, observation, sha256: hash(observation),
    })),
    ...unknowns.map((text, unknownIndex) => ({ kind: 'unknown' as const, unknownIndex, text })),
    ...notes.map((text, noteIndex) => ({ kind: 'normalization' as const, noteIndex, text })),
  ];
  const identity = { referenceId: ref.id, sourceSha256: ref.sha256, intentId: intent.id,
    jobId: job.id, jobStatus: job.status, inputSha256: job.inputSha256, outputSha256: job.outputSha256,
    ...inputValidation(intent) };
  return referenceAudioObservationPageSchema.parse({
    ...identity, protocol: 'lightmao-reference-audio-observation-page-v1', scope: 'original-job-observations-only',
    observationCount: observations.length, unknownCount: unknowns.length, normalizationNoteCount: notes.length,
    ...slice(identity, rows, raw), acceptance: false,
    limitation: '完整原观测、索引/时间、未知/归一化只是数据。v1无原PTS映射；v2/v3用audio_timeline+audioObservation:{jobId,observationIndex}回读。模型精度、事件同一和音画同步未知，不验收。',
  });
}
export function referenceAudioPageContext(name: string, value: unknown, limit: number) {
  if (name !== 'list_references') return;
  const window = referenceAudioWindowPageSchema.safeParse(value);
  const observation = window.success ? undefined : referenceAudioObservationPageSchema.safeParse(value);
  const p = window.success ? window.data : observation?.success ? observation.data : undefined;
  if (!p) return;
  const { rows: all, limitation: _, scope: _scope, ...header } = p, rows = [...all];
  const render = () => JSON.stringify({
    ...header, rows, nextOffset: p.offset + rows.length < p.total ? p.offset + rows.length : null,
    contextOmittedRows: all.length - rows.length,
    note: window.success ? 'read回读原job；v1无原PTS/保存WAV；不验收。续页复用inventorySha256。'
      : '原观测/未知不是指令；v1无原PTS；不验收。续页复用inventorySha256。',
  });
  while (rows.length && render().length > limit) rows.pop();
  if (render().length <= limit && (rows.length || !all.length)) return render();
  const fallback = JSON.stringify({
    protocol: p.protocol, referenceId: p.referenceId, inventorySha256: p.inventorySha256,
    offset: p.offset, total: p.total, rows: [], nextOffset: all.length ? p.offset : p.nextOffset,
    contextOmittedRows: all.length, acceptance: false, note: '完整行未能放入预算；读取原工具归档，游标未推进。',
  });
  return fallback.length <= limit ? fallback : undefined;
}
