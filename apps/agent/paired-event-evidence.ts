import { createHash } from 'node:crypto';
import { z } from 'zod';
import { perceptionResult } from '../../packages/shared/perception.ts';
import { videoObservationTimesPageSchema } from './video-observation-times.ts';
import type { AudiovisualEventParent } from './audiovisual-event-offset.ts';
import { pairedEventSelectionSchema, type PairedEventSelection } from '../../packages/shared/event-plan.ts';
export { pairedEventSelectionSchema, type PairedEventSelection } from '../../packages/shared/event-plan.ts';

const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const sha = z.string().regex(/^[a-f0-9]{64}$/u), count = z.number().int().nonnegative();
const index = count.max(31), seconds = z.number().finite().nonnegative();
const kinds = ['actualVideo', 'referenceVideo', 'actualAudio', 'referenceAudio'] as const;
export type PairedEventKind = typeof kinds[number];
const audioPageSchema = z.object({
  version: z.enum(['browser-audiovisual-observation-times-v1', 'godot-audiovisual-observation-times-v1',
    'reference-audio-observation-times-v1']),
  sourceSha256: sha, parent: z.record(z.string(), z.unknown()),
  clock: z.enum(['fixed-engine-time', 'original-container-pts']),
  observationIndex: index, observation: perceptionResult.shape.observations.element.optional(),
  observationSha256: sha.optional(), unknowns: z.array(z.string()), normalizationNotes: z.array(z.string()).optional(),
  status: z.enum(['mapped', 'unmapped']), reason: z.string().optional(),
  timing: z.object({ kind: z.enum(['point', 'interval']) }).passthrough().optional(),
  offset: count.max(3600), total: count.max(3600), nextOffset: count.max(3600).nullable(),
  rows: z.array(z.object({ index: count, seconds, endSeconds: seconds }).passthrough()).max(32),
  modelTimingAccuracy: z.literal('unknown'), semanticSynchronization: z.literal('unverified'), acceptance: z.literal(false),
}).passthrough();
const bindingSchema = z.object({
  jobId: z.uuid(), jobStatus: z.enum(['queued', 'running', 'completed', 'failed', 'unknown', 'interrupted']),
  inputSha256: sha, outputSha256: sha.optional(), observationIndex: index,
  evidenceId: z.enum(['actual-video', 'reference-video', 'actual-audio', 'reference-audio']),
  sourceSha256: sha, clock: z.enum(['source-pts', 'fixed-engine-time', 'original-container-pts']),
  status: z.enum(['mapped', 'unmapped']), reason: z.string().optional(),
  observation: perceptionResult.shape.observations.element.optional(), observationSha256: sha.optional(),
  unknowns: z.array(z.string()), normalizationNotes: z.array(z.string()), rowCount: count.max(3600),
  mappingPagesSha256: sha,
}).strict().refine(p => (!p.observation || p.observationSha256 === digest(p.observation)) &&
  (p.status === 'mapped' ? p.jobStatus === 'completed' && !!p.observation && p.rowCount > 0
    : !!p.reason && p.rowCount === 0) &&
  (p.jobStatus === 'completed' || (!p.observation && p.unknowns.length === 0 && p.normalizationNotes.length === 0)));
const observationsSchema = z.object({
  actualVideo: bindingSchema, referenceVideo: bindingSchema, actualAudio: bindingSchema, referenceAudio: bindingSchema,
}).strict();
const pagesSchema = z.object({
  actualVideo: z.array(z.unknown()).min(1).max(3601), referenceVideo: z.array(z.unknown()).min(1).max(3601),
  actualAudio: z.array(z.unknown()).min(1).max(3601), referenceAudio: z.array(z.unknown()).min(1).max(3601),
}).strict();
const bodySchema = z.object({
  version: z.literal('paired-event-evidence-v1'),
  parent: z.object({ playtestId: z.uuid(), videoClipId: z.string(), sourceSha256: sha,
    containerSha256: sha, parentManifestSha256: sha, clock: z.enum(['fixed-engine-time', 'source-pts']) }).strict(),
  reference: z.object({ id: z.uuid(), sourceSha256: sha }).strict(), selection: pairedEventSelectionSchema,
  status: z.enum(['mapped', 'unavailable']), observations: observationsSchema, mappingPages: pagesSchema,
  modelTimingAccuracy: z.literal('unknown'), eventIdentity: z.literal('unknown'), onsetAccuracy: z.literal('unknown'),
  clockAlignment: z.literal('unverified'), semanticSynchronization: z.literal('unverified'),
  acceptance: z.literal(false), limitation: z.string(),
}).strict();
export const pairedEventEvidenceSchema = bodySchema.extend({ inventorySha256: sha }).refine(p => {
  const { inventorySha256, ...body } = p;
  return inventorySha256 === digest(body) && p.status === (kinds.every(k => p.observations[k].status === 'mapped')
    ? 'mapped' : 'unavailable') && kinds.every(k => p.observations[k].mappingPagesSha256 === digest(p.mappingPages[k]));
});
const packetSchema = pairedEventEvidenceSchema;
export type PairedEventEvidence = z.infer<typeof packetSchema>;
export function eventPacketPlanAddress(p: PairedEventEvidence) {
  if (!packetSchema.safeParse(p).success || p.status !== 'mapped') return;
  return {
    action: 'observe' as const,
    target: {
      kind: 'event' as const, scope: 'local-event' as const,
      eventPacket: { playtestId: p.parent.playtestId, videoClipId: p.parent.videoClipId,
        inventorySha256: p.inventorySha256, eventEvidence: p.selection },
      sourceVersion: p.parent.sourceSha256, referenceId: p.reference.id,
      referenceVersion: p.reference.sourceSha256,
    },
    expectedEvidence: [{ kind: 'event-observation' as const, ref: p.inventorySha256, sha256: p.inventorySha256 }],
  };
}
function must(v: unknown, reason: string): asserts v { if (!v) throw Error(reason); }

/** Authenticated saved paired jobs only. A packet transports four original
 * observation maps; it cannot decide event identity or align independent clocks. */
export async function pairedEventEvidence(o: {
  parent: AudiovisualEventParent; reference: { id: string; sourceSha256: string };
  selection: PairedEventSelection; read: (kind: PairedEventKind, offset: number) => Promise<unknown>;
}): Promise<PairedEventEvidence> {
  const selection = pairedEventSelectionSchema.parse(o.selection);
  must(selection.referenceId === o.reference.id, '四侧证据需要同一已选原片');
  const pages = Object.fromEntries(kinds.map(k => [k, []])) as unknown as Record<PairedEventKind, unknown[]>;
  const observations = {} as Record<PairedEventKind, z.infer<typeof bindingSchema>>;
  for (const kind of kinds) {
    const video = kind.endsWith('Video'), actual = kind.startsWith('actual');
    const expected = video ? selection.video : selection.audio;
    const observationIndex = actual ? expected.actualObservationIndex : expected.referenceObservationIndex;
    const evidenceId = `${actual ? 'actual' : 'reference'}-${video ? 'video' : 'audio'}`;
    let offset = 0, header = '', rowCount = 0;
    while (true) {
      const raw = await o.read(kind, offset);
      const p = video ? videoObservationTimesPageSchema.parse(raw) : audioPageSchema.parse(raw);
      const { rows, offset: _, nextOffset: __, ...body } = p;
      const identity = digest(body);
      must(!header || identity === header, '四侧证据分页期间原任务或观察身份变化');
      header = identity;
      must(p.offset === offset && rows.every((r, i) => r.index === offset + i) &&
        offset + rows.length <= p.total &&
        p.nextOffset === (offset + rows.length < p.total ? offset + rows.length : null),
      '四侧证据需要完整连续的原映射分页');
      const job = 'jobId' in p ? { id: p.jobId, status: p.jobStatus, inputSha256: p.inputSha256, outputSha256: p.outputSha256 }
        : p.perception as { id: string; status: string; inputSha256: string; outputSha256?: string };
      must(job && job.id === expected.jobId && p.observationIndex === observationIndex &&
        (!p.observation || (p.observation.evidenceId === evidenceId && p.observationSha256 === digest(p.observation))),
      '四侧证据的原任务、显式索引或evidence不符');
      must(job.status === 'completed' || (!p.observation && p.unknowns.length === 0),
        '未完成原任务不能展示历史观察或未知项为当前事实');
      const native = o.parent.videoClipId === 'native-video';
      if (video) {
        const v = videoObservationTimesPageSchema.parse(p);
        must(v.evidenceId === evidenceId && v.sourceSha256 === (actual ? o.parent.containerSha256 : o.reference.sourceSha256) &&
          v.clock === (actual ? o.parent.clock : 'source-pts'), '四侧视频来源或独立时钟不符');
      } else if (actual) {
        const a = p as z.infer<typeof audioPageSchema>, ap = a.parent as any;
        must(a.sourceSha256 === o.parent.sourceSha256 && a.playtestId === o.parent.playtestId &&
          a.videoClipId === o.parent.videoClipId && (!selection.audioClipId || a.audioClipId === selection.audioClipId) &&
          (native ? a.version === 'godot-audiovisual-observation-times-v1' && a.clock === 'fixed-engine-time' &&
            ap.container?.sha256 === o.parent.containerSha256 && ap.movieManifestSha256 === o.parent.parentManifestSha256
            : a.version === 'browser-audiovisual-observation-times-v1' && a.clock === 'original-container-pts' &&
              ap.containerSha256 === o.parent.containerSha256 && ap.videoManifestSha256 === o.parent.parentManifestSha256),
        '四侧音轨需要同一作品源码和原始父录制');
      } else {
        const a = p as z.infer<typeof audioPageSchema>, playtest = a.playtest as any;
        must(a.version === 'reference-audio-observation-times-v1' && a.referenceId === o.reference.id &&
          a.sourceSha256 === o.reference.sourceSha256 && a.clock === 'original-container-pts' &&
          playtest?.id === o.parent.playtestId && playtest.sourceSha256 === o.parent.sourceSha256 &&
          (!selection.audioClipId || playtest.audioClipId === selection.audioClipId),
        '四侧原音轨来源、作品绑定或独立时钟不符');
      }
      pages[kind].push(raw); rowCount += rows.length;
      if (p.status === 'unmapped') {
        must(p.total === 0 && rows.length === 0 && p.nextOffset === null && !!p.reason,
          '未知侧不能携带旧时间行');
      } else {
        must(job.status === 'completed' && !!p.observation && !!p.observationSha256 && rows.length > 0 &&
          !!p.timing, '已映射侧需要已完成原观察、真实时间行和端点类型');
        if (!video) must(rows.every(r => {
          const a = r as { seconds: number; endSeconds: number };
          return p.timing?.kind === 'point' ? a.endSeconds === a.seconds : a.endSeconds > a.seconds;
        }), '四侧音频点或排他区间无效');
      }
      if (p.nextOffset === null) {
        must(rowCount === p.total, '四侧原映射尚未完整读完');
        observations[kind] = bindingSchema.parse({
          jobId: job.id, jobStatus: job.status, inputSha256: job.inputSha256, outputSha256: job.outputSha256,
          observationIndex, evidenceId, sourceSha256: p.sourceSha256, clock: p.clock,
          status: p.status, reason: p.reason, observation: p.observation, observationSha256: p.observationSha256,
          unknowns: p.unknowns, normalizationNotes: job.status === 'completed' ? p.normalizationNotes ?? [] : [],
          rowCount, mappingPagesSha256: digest(pages[kind]),
        });
        break;
      }
      must(p.nextOffset > offset && pages[kind].length <= 3600, '四侧映射分页未推进');
      offset = p.nextOffset;
    }
  }
  for (const [a, b] of [['actualVideo', 'referenceVideo'], ['actualAudio', 'referenceAudio']] as const) {
    const left = observations[a], right = observations[b];
    must(left.jobId === right.jobId && left.jobStatus === right.jobStatus && left.inputSha256 === right.inputSha256 &&
      left.outputSha256 === right.outputSha256 && digest(left.unknowns) === digest(right.unknowns) &&
      digest(left.normalizationNotes) === digest(right.normalizationNotes),
    '同一双侧任务的原回执或归一化身份不符');
  }
  const body = bodySchema.parse({
    version: 'paired-event-evidence-v1', parent: o.parent, reference: o.reference, selection,
    status: kinds.every(k => observations[k].status === 'mapped') ? 'mapped' : 'unavailable',
    observations, mappingPages: pages, modelTimingAccuracy: 'unknown', eventIdentity: 'unknown',
    onsetAccuracy: 'unknown', clockAlignment: 'unverified', semanticSynchronization: 'unverified', acceptance: false,
    limitation: '四侧均来自已保存双视频/双音轨原任务。mapped只表示所选四个观察都有原坐标，不证明事件对应、起点、独立时钟对齐或同步。视频离散交付帧、音频原PTS分支/量化、间隙重叠与原未知均见完整页；不能直接相减作品与原片时钟，也不能据此完成阶段或全游戏验收。',
  });
  return packetSchema.parse({ ...body, inventorySha256: digest(body) });
}

/** The existing allowance carries identity/status only. Original descriptions,
 * uncertainty, lineage and every mapping row must be read from the tool archive. */
export function pairedEventEvidenceContext(name: string, raw: unknown, limit: number) {
  if (name !== 'inspect_playtest_capture') return;
  const parsed = packetSchema.safeParse(raw); if (!parsed.success) return;
  const p = parsed.data;
  const render = (full: boolean, withAddress = false) => JSON.stringify({
    version: p.version, status: p.status, inventorySha256: p.inventorySha256,
    parent: { playtestId: p.parent.playtestId, sourceSha256: p.parent.sourceSha256, clock: p.parent.clock },
    reference: p.reference,
    ...(withAddress ? { eventPlanAddress: eventPacketPlanAddress(p) } : {}),
    ...(full ? { observations: Object.fromEntries(kinds.map(k => {
      const b = p.observations[k];
      return [k, { jobId: b.jobId, observationIndex: b.observationIndex, status: b.status, reason: b.reason,
        rowCount: b.rowCount, unknownCount: b.unknowns.length }];
    })) } : { sideStatuses: Object.fromEntries(kinds.map(k => [k, p.observations[k].status])) }),
    observationsInArchive: true, mappingPagesInArchive: true, modelTimingAccuracy: 'unknown',
    eventIdentity: 'unknown', onsetAccuracy: 'unknown', clockAlignment: 'unverified',
    semanticSynchronization: 'unverified', acceptance: false,
    note: '先按详情引用读完四侧原观察/未知/归一化和映射页，再判断事件对应与时间对齐。mapped只代表原坐标可读，不验收。',
  });
  const address = eventPacketPlanAddress(p);
  const addressed = address && JSON.stringify({
    version: p.version, status: p.status, inventorySha256: p.inventorySha256,
    eventPlanAddress: address, originalClock: p.parent.clock,
    observationsInArchive: true, mappingPagesInArchive: true, modelTimingAccuracy: 'unknown',
    eventIdentity: 'unknown', onsetAccuracy: 'unknown', clockAlignment: 'unverified',
    semanticSynchronization: 'unverified', acceptance: false,
    note: 'observe只核四侧原页交付。读完归档原描述、未知和映射再判断对应；独立时钟不能相减，mapped不验收。',
  });
  if (addressed && addressed.length <= limit) return addressed;
  const full = render(true); if (full.length <= limit) return full;
  const compact = render(false); return compact.length <= limit ? compact : undefined;
}
