import { z } from 'zod';

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const count = z.number().int().nonnegative();
const seconds = z.number().finite().min(0).max(60);
const parent = z.object({
  engineJobId: z.uuid(), movieManifestSha256: sha, blocksSha256: sha,
  commandsSha256: sha, observationsSha256: sha, driverSha256: sha,
  container: z.object({ sha256: sha, bytes: count, mime: z.literal('video/x-msvideo') }).strict(),
  exactPcm: z.object({ sha256: sha, bytes: count, sampleRate: count, channels: count, frameCount: count }).strip(),
}).strict();
const common = {
  playtestId: z.uuid(), sourceSha256: sha, videoClipId: z.literal('native-video'), parent,
  offset: count.max(3600), total: count.max(3600), nextOffset: count.max(3600).nullable(),
  clock: z.literal('fixed-engine-time'),
  mapping: z.literal('original-avi-blocks-and-frame-order-resample-quantized'),
  maximumModelSampleRoundingSeconds: z.literal(1 / 24000),
  semanticSynchronization: z.literal('unverified'), acceptance: z.literal(false),
  rawSampleRate: z.number().int().min(8000).max(48000), rawChannels: z.union([z.literal(1), z.literal(2)]),
  modelSampleRate: z.literal(24000),
};
const completed = z.object({
  commandIndex: count.max(63), beforeObservationId: z.string(), afterObservationId: z.string(),
  beforeEngineFrame: count.max(3600), afterEngineFrame: count.max(3600),
  operation: z.enum(['WAIT', 'PRESS_KEY']), actionId: z.string().optional(), key: z.string().optional(),
  frames: count.optional(), waitFrames: z.literal(60).optional(),
  completionObservationId: z.string(), completionRenderedFrame: count.max(3599),
}).strict();
const rendered = z.object({
  observationId: z.string(), engineFrame: count, renderedFrame: count,
  stateSha256: sha, stateProvenance: z.literal('game-declared-untrusted'),
}).strict();
const rowBase = {
  index: count.max(3599), frameIndex: count.max(3599), seconds, endSeconds: seconds,
  renderedObservations: z.array(rendered).max(65), completedCommands: z.array(completed).max(64),
};
const videoRow = z.object({
  ...rowBase, video: z.object({ dataOffset: count, bytes: count, sha256: sha }).strict(),
}).strict();
const audioRow = z.object({
  ...rowBase, dataOffset: count, bytes: count, sha256: sha, pcmDataOffset: count,
  ptsSamples: count, firstSample: count, frameCount: count, endSample: count,
  modelStartSample: count, modelEndSample: count,
  modelRanges: z.array(z.object({
    audioClipId: z.string().regex(/^audio-[0-1]$/), startSample: count, endSample: count,
  }).strict()).min(1).max(2),
}).strict();
const timelinePage = z.object({
  ...common, version: z.literal('godot-audiovisual-timeline-page-v1'),
  view: z.enum(['video', 'audio']), modelFrameCount: count,
  audioClips: z.array(z.object({
    id: z.string().regex(/^audio-[0-1]$/), manifestSha256: sha, sha256: sha, bytes: count,
    offsetSeconds: seconds, firstSample: count, endSample: count, frameCount: count,
  }).strict()).min(1).max(2),
  rows: z.array(z.union([videoRow, audioRow])).max(32),
}).strip().refine(p => p.rows.every((r, i) => r.index === p.offset + i && r.frameIndex === r.index &&
  r.seconds === r.frameIndex / 60 && r.endSeconds === (r.frameIndex + 1) / 60 &&
  (p.view === 'video' ? videoRow.safeParse(r).success : audioRow.safeParse(r).success)) &&
  p.offset + p.rows.length <= p.total &&
  p.nextOffset === (p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null));
const observationRow = z.object({
  index: count, frameIndex: count.max(3599), modelStartSample: count, modelEndSample: count,
  globalModelStartSample: count, globalModelEndSample: count, ptsStartSample: count, ptsEndSample: count,
  seconds, endSeconds: seconds, containerDataOffset: count, pcmDataOffset: count, sampleBytes: count,
  originalAudioBlockSha256: sha,
}).strict();
const observationPage = z.object({
  ...common, version: z.literal('godot-audiovisual-observation-times-v1'),
  audioClipId: z.string().regex(/^audio-[0-1]$/),
  perception: z.object({
    id: z.uuid(), status: z.enum(['queued', 'running', 'completed', 'failed', 'unknown', 'interrupted']),
    inputSha256: sha, outputSha256: sha.optional(),
  }).strict(),
  observationIndex: count.max(31), observationSha256: sha.optional(),
  modelWindow: z.object({ startSample: count, endSample: count, offsetSeconds: seconds }).strict(),
  modelParentFirstSample: count, unknowns: z.array(z.string()), normalizationNotes: z.array(z.string()),
  observationTimeSource: z.literal('canonical-perception-result'),
  status: z.enum(['mapped', 'unmapped']), reason: z.string().optional(),
  timing: z.object({
    kind: z.enum(['point', 'interval']), startSample: count, endSample: count,
    globalStartSample: count, globalEndSample: count,
  }).strict().optional(),
  modelTimingAccuracy: z.literal('unknown'), rows: z.array(observationRow).max(32),
}).strip().refine(p => p.rows.every((r, i) => r.index === p.offset + i) &&
  (p.status === 'mapped' ? !!p.timing && !!p.observationSha256 && p.perception.status === 'completed' &&
    p.offset + p.rows.length <= p.total &&
    p.nextOffset === (p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null)
    : p.total === 0 && p.rows.length === 0 && p.nextOffset === null && !!p.reason));

/** Retain authenticated temporal rows before generic summaries discard arrays.
 * The next page starts after the last displayed row, including small contexts. */
export function nativeAudiovisualContext(name: string, value: unknown, limit: number) {
  if (name !== 'inspect_playtest_capture') return;
  const timeline = timelinePage.safeParse(value), observation = observationPage.safeParse(value);
  if (!timeline.success && !observation.success) return;
  const p = timeline.success ? timeline.data : observation.data!;
  const rows: unknown[] = observation.success ? observation.data.rows.map(({
    globalModelStartSample: _, globalModelEndSample: __, originalAudioBlockSha256: ___, ...row
  }) => row) : timeline.data!.rows.map(row => {
    // modelRanges retains exact clip-local samples, and the parent header
    // retains each clip's global origin; duplicate global samples cost a row
    // at later input completions in the ordinary context allowance.
    const base = 'video' in row ? row : (({
      ptsSamples: _, frameCount: __, modelStartSample: ___, modelEndSample: ____, ...audio
    }) => audio)(row);
    return { ...base,
      renderedObservations: row.renderedObservations.map(({ engineFrame: _, stateSha256: __, ...o }) => o),
      completedCommands: row.completedCommands.map(({
        beforeObservationId: _, afterObservationId: __, actionId: ___, afterEngineFrame: ____,
        completionObservationId: _____, completionRenderedFrame: ______, ...command
      }) => command),
    };
  });
  const header = {
    version: p.version, playtestId: p.playtestId, sourceSha256: p.sourceSha256, videoClipId: p.videoClipId,
    parent: { engineJobId: p.parent.engineJobId, movieManifestSha256: p.parent.movieManifestSha256 },
    rawSampleRate: p.rawSampleRate, rawChannels: p.rawChannels, modelSampleRate: p.modelSampleRate,
    ...(timeline.success ? { view: timeline.data.view, modelFrameCount: timeline.data.modelFrameCount,
      audioClips: timeline.data.audioClips.map(c => ({
        id: c.id, offsetSeconds: c.offsetSeconds, firstSample: c.firstSample, endSample: c.endSample,
      })) } : { jobId: observation.data!.perception.id, jobStatus: observation.data!.perception.status,
      audioClipId: observation.data!.audioClipId, observationIndex: observation.data!.observationIndex,
      observationSha256: observation.data!.observationSha256, modelWindow: observation.data!.modelWindow,
      modelParentFirstSample: observation.data!.modelParentFirstSample,
      status: observation.data!.status, reason: observation.data!.reason,
      timing: observation.data!.timing ? {
        kind: observation.data!.timing!.kind, startSample: observation.data!.timing!.startSample,
        endSample: observation.data!.timing!.endSample,
      } : undefined,
      observationTimeSource: observation.data!.observationTimeSource, modelTimingAccuracy: 'unknown' }),
    offset: p.offset, total: p.total, clock: p.clock, mapping: p.mapping,
    maximumModelSampleRoundingSeconds: p.maximumModelSampleRoundingSeconds,
    semanticSynchronization: p.semanticSynchronization, acceptance: false,
  };
  const render = () => JSON.stringify({
    ...header, rows, nextOffset: observation.success && observation.data.status === 'unmapped' ? null
      : p.offset + rows.length < p.total ? p.offset + rows.length : null,
    contextOmittedRows: p.rows.length - rows.length,
    note: '完整字段见归档；量化不证明事件精度/同步。按nextOffset继续。',
  });
  while (rows.length && render().length > limit) rows.pop();
  const text = render();
  if (text.length <= limit && (rows.length || !p.rows.length)) return text;
  const unavailable = JSON.stringify({
    version: p.version, playtestId: p.playtestId, videoClipId: p.videoClipId,
    ...(observation.success ? { jobId: observation.data.perception.id,
      observationIndex: observation.data.observationIndex } : { view: timeline.data!.view }),
    offset: p.offset, total: p.total, nextOffset: p.rows.length ? p.offset : null,
    contextOmittedRows: p.rows.length, semanticSynchronization: 'unverified', acceptance: false,
    note: '当前上下文不足以保留一行原生音画时间；按归档引用读取完整原页。',
  });
  return unavailable.length <= limit ? unavailable : undefined;
}
