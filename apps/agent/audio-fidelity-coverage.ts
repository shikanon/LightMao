import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { Run } from '../../packages/shared/types.ts';
import type { ReferenceMedia } from '../../packages/shared/perception.ts';
import type { ReferenceMediaService } from './reference-media.ts';
import type { PlaytestService } from './playtests.ts';
import { readBoundAudioFidelityReview } from './audio-fidelity-acceptance.ts';
import { selectPlaytestAudioWindow, playtestAudioWindowParent } from './playtest-audio-window.ts';
import {
  audioContinuityDiagnostic, audioContinuityDiagnosticPage, type AudioContinuityReview,
} from './audio-continuity-diagnostic.ts';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const interval = z.object({ startSample: z.number().int().nonnegative(), endSample: z.number().int().positive() }).strict();
const aggregateSchema = z.object({
  id: sha, version: z.enum(['audio-fidelity-coverage-v1', 'audio-fidelity-coverage-v2-native-pts',
    'audio-fidelity-coverage-v3-frame-order']),
  projectId: z.uuid(), sessionId: z.uuid(), goalId: z.uuid().optional(),
  referenceId: z.uuid(), sourceVersion: sha, referenceVersion: sha,
  timelineReceiptId: sha, timelineReceiptSha256: sha,
  amendmentCutoff: z.number().finite().nonnegative(),
  required: interval,
  requiredIntervals: z.array(interval).min(1).max(1_000_000).optional(),
  nativeFrameOrderRequired: interval.optional(), parentPcmRequired: interval.optional(),
  reviews: z.array(z.object({
    jobId: z.uuid(), outputSha256: sha, inputSha256: sha,
    requestId: z.string().regex(/^playtest-audio-observation:[a-f0-9]{64}$/u),
    contextSha256: sha, manifestSha256: sha, startSample: z.number().int().nonnegative(),
    endSample: z.number().int().positive(),
    nativeFrameOrderIntervals: z.array(interval).min(1).max(1_000_000).optional(),
    parentPcmIntervals: z.array(interval).min(1).max(1_000_000).optional(),
  }).strict()).min(1),
}).strict().refine(v => (v.version !== 'audio-fidelity-coverage-v1') === !!v.requiredIntervals &&
  (v.version === 'audio-fidelity-coverage-v3-frame-order') === !!v.nativeFrameOrderRequired &&
  (v.version === 'audio-fidelity-coverage-v3-frame-order') === !!v.parentPcmRequired &&
  (v.version !== 'audio-fidelity-coverage-v3-frame-order' ||
    v.reviews.every(r => r.nativeFrameOrderIntervals && r.parentPcmIntervals)),
  '覆盖版本与真实原PTS/父帧序采样不符');
export type AudioFidelityCoverageAggregate = z.infer<typeof aggregateSchema>;
type Host = {
  store: Store; references: ReferenceMediaService; playtests: PlaytestService;
  ownerId: string; projectId: string; sessionId: string; goalId?: string;
  root: string; sourceVersion: string; token: string; amendmentCutoff?: number;
  signal?: AbortSignal;
};
function union(intervals: { startSample: number; endSample: number }[]) {
  const result: typeof intervals = [];
  for (const item of intervals.toSorted((a, b) => a.startSample - b.startSample || a.endSample - b.endSample)) {
    const last = result.at(-1);
    if (last && item.startSample <= last.endSample) last.endSample = Math.max(last.endSample, item.endSample);
    else result.push({ ...item });
  }
  return result;
}
function missingCoverage(required: z.infer<typeof interval>[], covered: z.infer<typeof interval>[]) {
  const missing: typeof covered = [];
  for (const requiredSpan of required) {
    let cursor = requiredSpan.startSample;
    for (const span of covered) {
      if (span.endSample <= cursor || span.startSample >= requiredSpan.endSample) continue;
      if (span.startSample > cursor)
        missing.push({ startSample: cursor, endSample: Math.min(span.startSample, requiredSpan.endSample) });
      cursor = Math.min(requiredSpan.endSample, Math.max(cursor, span.endSample));
    }
    if (cursor < requiredSpan.endSample) missing.push({ startSample: cursor, endSample: requiredSpan.endSample });
  }
  return missing;
}

/** Re-read exact native jobs and bytes. Requested windows, ordinary transcripts,
 * model prose and labels cannot create even one sample of covered sound. */
export async function observeAudioFidelityCoverage(host: Host, referenceId: string) {
  const { store, references, playtests, ownerId, projectId, sessionId, goalId, signal } = host;
  const timelineReceipt = await references.audioTimelineReceipt(ownerId, projectId, referenceId, signal);
  const timeline = timelineReceipt.timeline;
  const cutoff = host.amendmentCutoff || 0;
  const required = { startSample: timeline.startSample, endSample: timeline.endSample };
  const nativePts = timeline.pipelineVersion === 'reference-audio-container-v2';
  const requiredIntervals = await references.audioTimelineIntervals(ownerId, projectId, referenceId, signal);
  const candidates = store.list<Record<string, any>>('audio-assessment', ownerId).filter((row) =>
    row.projectId === projectId && row.sessionId === sessionId && row.referenceId === referenceId &&
    row.sourceSha256 === host.sourceVersion && row.referenceSha256 === timeline.sourceSha256 &&
    (!cutoff || Date.parse(row.createdAt) >= cutoff),
  ).filter((row) => !goalId || store.get<Run>('run', row.runId, ownerId)?.goalId === goalId)
    .toSorted((a, b) => String(a.jobId).localeCompare(String(b.jobId)));
  const reviews: {
    jobId: string; status: string; decision?: string; interval?: z.infer<typeof interval>; reason?: string;
  }[] = [];
  const approved: AudioFidelityCoverageAggregate['reviews'] = [];
  const actualReviews: AudioContinuityReview[] = [];
  for (const candidate of candidates) {
    signal?.throwIfAborted();
    try {
      z.uuid().parse(candidate.jobId);
      const job = await references.perception(ownerId, projectId, candidate.jobId, host.token, 0, signal);
      if (job.id !== candidate.jobId) throw Error('原音轨审阅jobId不符');
      const bound = readBoundAudioFidelityReview(store, { ownerId, projectId, sessionId, goalId }, job);
      if (!bound) throw Error('缺少已完成且完整绑定的独立音轨审阅');
      const play = playtests.get(ownerId, bound.receipt.playtestId);
      if (play.status !== 'passed' || !play.inputActions || !play.assertions.every((item) => item.passed) ||
        (cutoff && Date.parse(play.startedAt) < cutoff)) throw Error('音轨对应试玩或用户修订时点未通过');
      await playtests.verifyVersion(ownerId, play.id, host.root, signal);
      const capture = await playtests.capturedAudioSample(ownerId, play.id, bound.receipt.clipId);
      if (JSON.stringify(capture.metadata) !== JSON.stringify(bound.sample))
        throw Error('实际音轨原始清单已变化');
      const selected = bound.context.actualWindow;
      const derived = selected && selectPlaytestAudioWindow(capture.metadata, capture.bytes, selected.window);
      if (derived && JSON.stringify(derived.binding) !== JSON.stringify(selected))
        throw Error('实际音轨窗口无法从原始PCM字节重新推导');
      const submitted = derived?.binding.actual ?? capture.metadata;
      if (submitted.sha256 !== bound.context.actual.sha256 ||
        submitted.bytes !== bound.context.actual.bytes ||
        submitted.offsetSeconds !== bound.context.actual.offsetSeconds ||
        submitted.durationSeconds !== bound.context.actual.durationSeconds)
        throw Error('实际提交音轨字节、偏移或时长不符');
      const currentTimeline = await references.verifyAudioReferenceWindow(ownerId, projectId, bound.referenceBinding, signal);
      if (currentTimeline.id !== timelineReceipt.id || currentTimeline.manifestSha256 !== timelineReceipt.manifestSha256)
        throw Error('完整音轨时间轴已变化');
      const referenceSample = bound.referenceBinding.sample, audio = referenceSample.audio;
      if (referenceSample.pipelineVersion !== 'reference-audio-window-v1' &&
          referenceSample.segments.length !== 1)
        throw Error('原PTS窗口跨间隙或重叠；帧序听觉结果不能批准原片间隔，需分别审阅连续映射段');
      const segment = referenceSample.pipelineVersion !== 'reference-audio-window-v1' ? referenceSample.segments[0] : undefined;
      const nativeRate = referenceSample.pipelineVersion !== 'reference-audio-window-v1'
        ? referenceSample.parent.nativeSampleRate : timeline.sampleRate;
      const startSample = segment ? Math.floor(segment.ptsSamples * timeline.sampleRate / nativeRate)
        : audio.offsetSeconds * timeline.sampleRate;
      // Decimal time is a projection of the original integer PTS; tolerate
      // floating representation only, never a missing sample or real gap.
      if (Math.abs(startSample - Math.round(startSample)) > 1e-6)
        throw Error('音轨窗口缺少可核对的整数采样端点');
      const span = { startSample: Math.round(startSample), endSample: segment
        ? Math.ceil(segment.endPtsSamples * timeline.sampleRate / nativeRate)
        : Math.round(startSample) + audio.frameCount };
      if (segment && Math.abs((segment.endPtsSamples - segment.ptsSamples) / nativeRate - audio.durationSeconds) > 1 / 24000)
        throw Error('模型WAV时长与实际连续原PTS映射段不符');
      if (span.startSample < required.startSample || span.endSample > required.endSample)
        throw Error('音轨窗口实际区间超出完整原片');
      const frameOrder = nativePts
        ? await references.audioReferenceWindowCoverage(ownerId, projectId, bound.referenceBinding, signal) : undefined;
      if (nativePts && (!frameOrder?.nativeIntervals.length || !frameOrder.parentIntervals.length))
        throw Error('原PTS审阅缺少实际父PCM及原帧序样本覆盖');
      reviews.push({ jobId: job.id, status: 'verified', decision: bound.verdict.decision, interval: span });
      actualReviews.push({
        parent: selected?.parent ?? playtestAudioWindowParent(capture.metadata) as AudioContinuityReview['parent'],
        jobId: job.id, decision: bound.verdict.decision, reference: span,
        actual: selected?.window ?? { startSample: 0, endSample: capture.metadata.frameCount },
      });
      if (bound.verdict.decision === 'faithful') approved.push({
        jobId: job.id, outputSha256: job.outputSha256!, inputSha256: job.inputSha256,
        requestId: job.requestId, contextSha256: job.audioFidelityReview!.contextSha256,
        manifestSha256: bound.sample.manifestSha256, ...span,
        ...(frameOrder ? { nativeFrameOrderIntervals: frameOrder.nativeIntervals,
          parentPcmIntervals: frameOrder.parentIntervals } : {}),
      });
    } catch (error) {
      signal?.throwIfAborted();
      reviews.push({
        jobId: String(candidate.jobId), status: 'unverified',
        reason: (error instanceof Error ? error.message : '原音轨证据不可核验').slice(0, 240),
      });
    }
  }
  const covered = union(approved.map(({ startSample, endSample }) => ({ startSample, endSample })));
  const missing = missingCoverage(requiredIntervals, covered);
  const nativeFrameOrderRequired = nativePts ? { startSample: 0, endSample: timeline.native.frameCount } : undefined;
  const parentPcmRequired = nativePts ? { startSample: 0, endSample: timeline.frameCount } : undefined;
  const nativeCovered = union(approved.flatMap(r => r.nativeFrameOrderIntervals || []));
  const parentCovered = union(approved.flatMap(r => r.parentPcmIntervals || []));
  const nativeMissing = nativeFrameOrderRequired ? missingCoverage([nativeFrameOrderRequired], nativeCovered) : [];
  const parentMissing = parentPcmRequired ? missingCoverage([parentPcmRequired], parentCovered) : [];
  const unobservedIntervals = requiredIntervals.slice(1).map((span, i) => ({
    startSample: requiredIntervals[i].endSample, endSample: span.startSample,
  }));
  const blockingReviews = reviews.filter((row) => row.status !== 'verified' || row.decision !== 'faithful');
  let aggregate: AudioFidelityCoverageAggregate | undefined;
  if (!missing.length && !nativeMissing.length && !parentMissing.length && !blockingReviews.length && approved.length) {
    const body = {
      version: nativePts ? 'audio-fidelity-coverage-v3-frame-order' as const : 'audio-fidelity-coverage-v1' as const, projectId, sessionId,
      ...(goalId ? { goalId } : {}), referenceId, sourceVersion: host.sourceVersion,
      referenceVersion: timeline.sourceSha256,
      timelineReceiptId: timelineReceipt.id, timelineReceiptSha256: timelineReceipt.manifestSha256,
      amendmentCutoff: cutoff, required,
      ...(nativePts ? { requiredIntervals, nativeFrameOrderRequired, parentPcmRequired } : {}),
      reviews: approved,
    };
    aggregate = aggregateSchema.parse({ id: hash(body), ...body });
    const old = store.get('audio-fidelity-coverage', aggregate.id, ownerId);
    if (old && JSON.stringify(old) !== JSON.stringify(aggregate)) throw Error('完整音轨覆盖原始回执冲突');
    if (!old) store.db.prepare(
      'INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING',
    ).run('audio-fidelity-coverage', aggregate.id, ownerId, JSON.stringify(aggregate));
  }
  return {
    referenceId, sourceVersion: host.sourceVersion, referenceVersion: timeline.sourceSha256,
    timelineReceiptId: timelineReceipt.id, timelineReceiptSha256: timelineReceipt.manifestSha256,
    sampleRate: timeline.sampleRate, requiredIntervals, coveredIntervals: covered,
    missingIntervals: missing, reviews, blockingReviews, aggregate,
    outputContinuity: audioContinuityDiagnostic(actualReviews, requiredIntervals),
    ...(nativePts ? { frameOrderCoverage: {
      native: { sampleRate: timeline.native.sampleRate, required: nativeFrameOrderRequired!,
        coveredIntervals: nativeCovered, missingIntervals: nativeMissing },
      parentPcm: { sampleRate: timeline.sampleRate, required: parentPcmRequired!,
        coveredIntervals: parentCovered, missingIntervals: parentMissing },
      authority: 'verified-original-frame-order-samples' as const,
    } } : {}),
    ...(nativePts ? { referenceTiming: {
      clock: 'original-container-pts' as const, maximumSampleRoundingSeconds: 1 / 24000,
      nativeSampleRate: timeline.native.sampleRate, gaps: timeline.native.gaps, overlaps: timeline.native.overlaps,
      unobservedIntervals, semanticSynchronization: 'unverified' as const,
    } } : {}),
    completeRecordedAudio: !!aggregate, wholeGameAcceptance: false,
  };
}

/** Both completion boundaries call this exact fresh byte/job audit. The saved
 * aggregate identifies the expected jobs; it never substitutes for that audit. */
export async function verifyAudioFidelityCoverage(host: Host, ref: string) {
  const stored = aggregateSchema.parse(host.store.get('audio-fidelity-coverage', ref, host.ownerId));
  const { id, ...body } = stored;
  if (id !== ref || hash(body) !== id || stored.projectId !== host.projectId ||
    stored.sessionId !== host.sessionId || stored.goalId !== host.goalId ||
    stored.sourceVersion !== host.sourceVersion || stored.amendmentCutoff !== (host.amendmentCutoff || 0))
    throw Error('完整音轨覆盖回执不属于当前目标、源码或用户修订');
  const current = await observeAudioFidelityCoverage(host, stored.referenceId);
  if (!current.aggregate || JSON.stringify(current.aggregate) !== JSON.stringify(stored))
    throw Error('完整录音尚缺已核验音频保真区间，或当前审阅仍有差异/不确定');
  return stored;
}

export function audioFidelityCoveragePage(
  observation: Awaited<ReturnType<typeof observeAudioFidelityCoverage>>, offset = 0, limit = 16,
) {
  const { aggregate, reviews, blockingReviews, coveredIntervals, missingIntervals, outputContinuity,
    requiredIntervals, referenceTiming, frameOrderCoverage, ...rest } = observation;
  // A bounded status projection; the full immutable aggregate remains native.
  const page = reviews.slice(offset, offset + limit);
  return {
    ...rest, offset, requiredIntervals: requiredIntervals.slice(offset, offset + limit),
    ...(referenceTiming ? { totalRequiredIntervals: requiredIntervals.length, referenceTiming: {
      ...referenceTiming, unobservedIntervals: referenceTiming.unobservedIntervals.slice(offset, offset + limit),
      totalUnobservedIntervals: referenceTiming.unobservedIntervals.length,
    } } : {}),
    ...(frameOrderCoverage ? { frameOrderCoverage: Object.fromEntries(
      (['native', 'parentPcm'] as const).map(key => {
        const v = frameOrderCoverage[key];
        return [key, { ...v, coveredIntervals: v.coveredIntervals.slice(offset, offset + limit),
          missingIntervals: v.missingIntervals.slice(offset, offset + limit),
          totalCoveredIntervals: v.coveredIntervals.length, totalMissingIntervals: v.missingIntervals.length }];
      }),
    ), frameOrderCoverageAuthority: frameOrderCoverage.authority } : {}),
    coveredIntervals: coveredIntervals.slice(offset, offset + limit),
    missingIntervals: missingIntervals.slice(offset, offset + limit),
    totalCoveredIntervals: coveredIntervals.length, totalMissingIntervals: missingIntervals.length,
    reviews: page, totalReviews: reviews.length, blockingReviewCount: blockingReviews.length,
    outputContinuity: audioContinuityDiagnosticPage(outputContinuity, offset, limit),
    ...(offset + limit < Math.max(reviews.length, coveredIntervals.length, missingIntervals.length,
      requiredIntervals.length, referenceTiming?.unobservedIntervals.length || 0, outputContinuity.parents.length,
      frameOrderCoverage?.native.coveredIntervals.length || 0, frameOrderCoverage?.native.missingIntervals.length || 0,
      frameOrderCoverage?.parentPcm.coveredIntervals.length || 0, frameOrderCoverage?.parentPcm.missingIntervals.length || 0)
      ? { nextOffset: offset + limit } : {}),
    ...(aggregate ? { audioAssessmentRef: aggregate.id, verifiedVerdictJobCount: aggregate.reviews.length } : {}),
    coverageAuthority: 'verified-current-source-native-audio-reviews-only',
  };
}

export function requiresRecordedAudioFidelity(
  evidencePolicy: string | undefined, requirements: string, references: readonly ReferenceMedia[],
) {
  return evidencePolicy === 'playtest' &&
    /参考|录屏|录像|视频|复刻|还原|reference|recording|replicat|recreat/iu.test(requirements) &&
    references.some((reference) => reference.hasAudio || reference.audios.length);
}

export async function verifyRequiredAudioFidelityEvidence(
  host: Host, selected: readonly ReferenceMedia[], evidence: readonly { kind: string; ref: string }[],
  required: boolean,
) {
  const expected = selected.filter((reference) => reference.hasAudio || reference.audios.length).map((row) => row.id);
  const audio = evidence.filter((item) => item.kind === 'audio-assessment');
  if (required && !audio.length)
    throw Error('本目标要求完整原片声音保真；先用list_references的audio_timeline/audio_fidelity视图补齐真实审阅，再提交audio-assessment证据');
  const checked = new Map<string, AudioFidelityCoverageAggregate>();
  for (const item of audio) {
    const aggregate = await verifyAudioFidelityCoverage(host, item.ref);
    if (!selected.some((reference) => reference.id === aggregate.referenceId))
      throw Error('完整音轨覆盖参考未在当前会话选定');
    checked.set(item.ref, aggregate);
  }
  if (required && expected.some((id) => ![...checked.values()].some((item) => item.referenceId === id)))
    throw Error('仍有本会话所选原片缺少完整音轨保真证据');
  return checked;
}
