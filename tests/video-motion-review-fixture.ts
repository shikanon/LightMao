import { createHash, randomUUID } from 'node:crypto';
import type { PerceptionJob } from '../packages/shared/perception.ts';
import {
  videoMotionCriteria, videoMotionReviewContextSchema, videoMotionReviewResultSchema,
  type VideoMotionReviewContext,
} from '../packages/shared/video-motion-review.ts';

export const motionSha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
/** Typed protocol data only. Descriptions never claim real model observations. */
export function motionFixture(inputManifest: PerceptionJob['inputManifest'] = ['actual-video', 'reference-video'].map((id, i) => ({
  id, kind: 'video', sha256: motionSha(id), bytes: 200, seconds: i ? 9 : 2, durationSeconds: 1,
  video: { codec: 'h264', width: 160, height: 96, frameCount: 30, modelSamplingFps: 5,
    timelineSha256: motionSha('fixture time table'), audioCaptured: false },
}))) {
  const projectId = randomUUID(), sessionId = randomUUID(), runId = randomUUID();
  const clip = (id: string) => {
    const m = inputManifest.find(m => m.id === id)!;
    return { evidenceId: id, originalSha256: motionSha(id + ' original'),
      windowManifestSha256: motionSha(id + ' window'), sha256: m.sha256, bytes: m.bytes,
      offsetSeconds: m.seconds, durationSeconds: m.durationSeconds,
      clock: 'source-pts', video: m.video };
  };
  const context = videoMotionReviewContextSchema.parse({
    version: 'game-video-motion-v1', scope: 'sampled-visible-phases-only',
    projectId, sessionId, referenceId: randomUUID(), playtestId: randomUUID(), clipId: 'video-0',
    sourceVersion: motionSha('protocol source'), referenceVersion: motionSha('reference-video original'),
    parentManifestSha256: motionSha('protocol parent'), actual: clip('actual-video'), reference: clip('reference-video'),
  });
  const job: PerceptionJob = {
    id: randomUUID(), projectId, sessionId, runId, requestId: 'protocol-motion', purpose: 'vision',
    model: 'not-invoked-protocol', status: 'completed', sourceVersion: context.sourceVersion,
    referenceVersion: context.referenceVersion, inputSha256: motionSha('protocol input'),
    inputManifest, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    videoMotionReview: { version: context.version, contextSha256: motionSha(JSON.stringify(context)) },
  };
  return { context, job };
}

export function motionReply(context: VideoMotionReviewContext) {
  const span = (evidenceId: 'actual-video' | 'reference-video') => ({
    evidenceId, phase: 'context', visibility: 'visible',
    description: 'Local protocol fixture only; visual content is not judged.',
    timeBasis: 'clip-relative', startSeconds: 0, endSeconds: .1,
  });
  return videoMotionReviewResultSchema.parse({
    version: context.version, scope: context.scope, decision: 'matched',
    correspondence: { status: 'established', confidence: .95,
      reason: 'Protocol-only correspondence', actual: span('actual-video'), reference: span('reference-video') },
    criteria: videoMotionCriteria.map(criterion => ({ criterion, status: 'matched', confidence: .95,
      reason: 'Protocol-only comparison', actual: [span('actual-video')], reference: [span('reference-video')] })),
    uncertainties: [],
  });
}
