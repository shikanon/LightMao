import type { ReferenceMedia } from '../../packages/shared/perception.ts';
import type { PlaytestJob } from '../../packages/shared/types.ts';
import { actualScoreStage, referenceOverviewFrames, type ReferenceScoreStage } from './reference-score-stages.ts';

/** Pair a bounded recording with consecutive reference samples of the same
 * stage. The frame labels locate an interval, not exact sound-event alignment. */
export function playtestAudioRecipe(
  job: PlaytestJob,
  reference: ReferenceMedia,
  hints: readonly ReferenceScoreStage[],
  canReplay: boolean,
) {
  if (
    job.status !== 'passed' || !job.inputActions ||
    reference.projectId !== job.projectId || reference.status !== 'ready' ||
    (!reference.hasAudio && !reference.audios.length) || !reference.durationSeconds ||
    job.audioCapture?.status === 'disabled'
  ) return;

  const labels = new Map(hints.map(({ frameId, stage }) => [frameId, stage]));
  const windows: { stage: ReferenceScoreStage['stage']; frameIds: string[]; start: number; end: number }[] = [];
  let window: (typeof windows)[number] | undefined;
  for (const frame of referenceOverviewFrames(reference.frames).toSorted((a, b) => a.seconds - b.seconds)) {
    const stage = labels.get(frame.id);
    if (!stage || stage === 'outside') {
      window = undefined;
      continue;
    }
    if (window?.stage !== stage) {
      window = { stage, frameIds: [], start: Math.ceil(frame.seconds * 1000), end: 0 };
      windows.push(window);
    }
    window.frameIds.push(frame.id);
    window.end = Math.floor(Math.min(frame.seconds, reference.durationSeconds) * 1000);
  }

  for (const candidate of windows.sort((a, b) =>
    Number(b.stage === 'combat') - Number(a.stage === 'combat') ||
    (b.end - b.start) - (a.end - a.start),
  )) {
    const { stage, frameIds, start, end } = candidate;
    const durationMs = Math.min(12000, end - start);
    if (frameIds.length < 2 || durationMs < 1000 || start < 0 || start > 1800000) continue;
    const scope = {
      protocol: 'playtest-stage-audio-recipe-v1',
      sourceVersion: job.sourceSha256,
      referenceVersion: reference.sha256,
      stage,
      referenceFrames: frameIds,
      referenceBounds: { startSeconds: start / 1000, endSeconds: end / 1000 },
      alignment: 'sampled-stage-only',
      grantsAcceptance: false,
    } as const;
    const sample = job.audioCapture?.samples.find((clip) =>
      clip.playtestId === job.id && clip.sourceSha256 === job.sourceSha256 &&
      clip.projectId === job.projectId && clip.sessionId === job.sessionId &&
      clip.provenance === 'host-webcontents-audio-capture' &&
      /^[a-f0-9]{64}$/.test(clip.sha256) && /^[a-f0-9]{64}$/.test(clip.manifestSha256) &&
      /^audio-[0-2]$/.test(clip.id) &&
      clip.startObservation.phaseProvenance === 'game-declared-untrusted' &&
      clip.endObservation?.phaseProvenance === 'game-declared-untrusted' &&
      clip.startObservation.observationId !== clip.endObservation?.observationId &&
      actualScoreStage(clip.startObservation.phase) === stage &&
      actualScoreStage(clip.endObservation?.phase) === stage &&
      Number.isFinite(clip.durationSeconds) && clip.durationSeconds >= 1 &&
      // Small recorder padding is reported separately by the verified WAV metadata.
      clip.durationSeconds * 1000 <= durationMs + 100,
    );
    if (sample) return {
      ...scope,
      action: 'compare' as const,
      arguments: {
        playtestId: job.id, captureKind: 'audio' as const, audioClipId: sample.id,
        referenceAudio: {
          referenceId: reference.id,
          window: { startSeconds: start / 1000, durationSeconds: Math.min(durationMs, Math.floor(sample.durationSeconds * 1000)) / 1000 },
        },
      },
    };

    const phase = job.captures?.find((capture) =>
      capture.sourceSha256 === job.sourceSha256 &&
      capture.phaseProvenance === 'game-declared-untrusted' && actualScoreStage(capture.phase) === stage,
    )?.phase;
    const seconds = Math.floor((durationMs - 100) / 1000);
    const joint = job.videoSample?.includeAudio;
    const [condition, ...otherConditions] = (joint ? job.videoSample?.when : job.audioSampleWhen) ?? [];
    const alreadyRequested = job.audioCapture?.requestedSeconds === seconds && !otherConditions.length &&
      condition?.field === 'phase' && condition.op === 'eq' && condition.value === phase;
    if (canReplay && phase && seconds >= 1 && !alreadyRequested) return {
      ...scope,
      action: 'recapture' as const,
      arguments: {
        replayOf: job.id, expectedSourceSha256: job.sourceSha256,
        ...(joint ? { videoSample: { seconds, includeAudio: true,
          when: [{ field: 'phase', op: 'eq' as const, value: phase }] } }
          : { audioSampleSeconds: seconds, audioSampleWhen: [{ field: 'phase', op: 'eq' as const, value: phase }] }),
      },
    };
  }
}
