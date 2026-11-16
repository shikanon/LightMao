import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { validatePerceptionOutput } from '../apps/api/perception.ts';
import type { PerceptionJob } from '../packages/shared/perception.ts';
import { perceptionInput } from '../packages/shared/perception.ts';
import { videoMotionReviewResultSchema, assertVideoMotionManifest } from '../packages/shared/video-motion-review.ts';
import { motionFixture, motionReply } from './video-motion-review-fixture.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
test('ordinary saved-video tool declares a distinct motion review selector', () => {
  const tools = createPerceptionTools({ references: {} as any, playtests: {} as any,
    owner: randomUUID(), project: randomUUID(), session: randomUUID(), run: randomUUID(),
    token: 'not-used', allowed: ['inspect_playtest_capture'], runs: new Set() });
  const tool = tools.find(t => t.name === 'inspect_playtest_capture')!;
  assert.deepEqual((tool.parameters as any).properties.videoReview, { const: 'motion', type: 'string' });
});

test('motion phases retain independent clocks, visible differences, corrections and unresolved occlusion', () => {
  const { context, job } = motionFixture(), review = motionReply(context);
  review.decision = 'revise';
  const body = review.criteria.find(c => c.criterion === 'body')!;
  body.status = 'different'; body.reason = 'Protocol fixture pose mismatch';
  body.actual[0].phase = 'release'; body.reference[0].phase = 'release';
  body.correction = 'Change the release pose without shifting the body root.';
  const timing = review.criteria.find(c => c.criterion === 'timing')!;
  timing.status = 'uncertain'; timing.actual[0].visibility = 'not-sampled';
  timing.reference[0].visibility = 'occluded';
  timing.reason = 'Impact onset is unsampled and reference weapon is occluded.';
  review.uncertainties.push(timing.reason);
  const raw = JSON.stringify({ summary: 'Protocol only', observations: [], unknowns: [],
    videoMotionReview: review });
  const checked = validatePerceptionOutput(job, raw);
  assert.equal(checked.result.videoMotionReview?.decision, 'revise');
  assert.equal(checked.result.videoMotionReview?.criteria[1].actual[0].startSeconds, 2);
  assert.equal(checked.result.videoMotionReview?.criteria[1].reference[0].startSeconds, 9);
  assert.equal(checked.result.videoMotionReview?.criteria[1].correction, body.correction);
  assert.deepEqual(checked.result.videoMotionReview?.uncertainties, review.uncertainties);
  assert.equal(review.criteria[1].actual[0].startSeconds, 0, 'original model JSON must not be changed');
  assert(checked.normalizationNotes?.some(n => n.includes('offset 9')));
});

test('motion result refuses guessed phase correspondence, scope inflation, missing channels and ungrounded success', () => {
  const { context, job } = motionFixture();
  for (const change of [
    (r: any) => r.criteria.pop(),
    (r: any) => r.criteria[0].criterion = 'body',
    (r: any) => r.criteria[1].actual[0].evidenceId = 'reference-video',
    (r: any) => r.criteria[1].confidence = .4,
    (r: any) => r.criteria[1].actual[0].visibility = 'occluded',
    (r: any) => r.criteria[1].actual[0].visibility = 'not-sampled',
    (r: any) => r.criteria[1].reference[0].phase = 'release',
    (r: any) => r.correspondence.status = 'uncertain',
    (r: any) => r.uncertainties.push('Unknown motion phase'),
    (r: any) => r.criteria[1].actual[0].endSeconds = 99,
    (r: any) => r.criteria[1].actual[0].startSeconds = .2,
    (r: any) => r.scope = 'whole-game',
    (r: any) => { r.decision = 'revise'; r.criteria[1].status = 'different'; },
    (r: any) => { r.criteria[1].actual.push({ ...r.criteria[1].actual[0] }); },
  ]) {
    const review = motionReply(context); change(review);
    assert.throws(() => validatePerceptionOutput(job, JSON.stringify({
      summary: 'Protocol only', observations: [], unknowns: [], videoMotionReview: review,
    })));
  }
  const uncertain = motionReply(context); uncertain.decision = 'uncertain';
  uncertain.correspondence.status = 'uncertain';
  uncertain.criteria.forEach(c => { c.status = 'uncertain'; c.actual[0].visibility = 'not-sampled'; });
  assert(videoMotionReviewResultSchema.safeParse(uncertain).success);
});

test('motion context requires both actual videos, exact manifest and separate native clock', () => {
  const { context, job } = motionFixture();
  assert.doesNotThrow(() => assertVideoMotionManifest(context, job, job.inputManifest));
  for (const change of [
    { projectId: randomUUID() }, { sessionId: randomUUID() }, { sourceVersion: sha('changed source') },
    { referenceVersion: sha('changed reference') },
  ]) assert.throws(() => assertVideoMotionManifest(context, { ...job, ...change }, job.inputManifest));
  for (const field of ['sha256', 'bytes', 'seconds', 'durationSeconds', 'video'] as const) {
    const manifest: any = structuredClone(job.inputManifest);
    manifest[0][field] = field === 'sha256' ? sha('new video') : field === 'video'
      ? { ...manifest[0].video, modelSamplingFps: 4 } : 99;
    assert.throws(() => assertVideoMotionManifest(context, job, manifest));
  }
  const input = { requestId: randomUUID(), projectId: job.projectId, sessionId: job.sessionId,
    purpose: 'vision', question: 'Only supplied videos', sourceVersion: job.sourceVersion,
    referenceVersion: job.referenceVersion, videos: [
      { id: 'actual-video', offsetSeconds: 2, durationSeconds: 1, mime: 'video/mp4', fps: 5, data: 'AAAAAAAA' },
      { id: 'reference-video', offsetSeconds: 9, durationSeconds: 1, mime: 'video/mp4', fps: 5, data: 'AAAAAAAA' },
    ], videoMotionReview: context };
  assert(perceptionInput.safeParse(input).success);
  assert(!perceptionInput.safeParse({ ...input, videos: [input.videos[0]] }).success);
  assert(!perceptionInput.safeParse({ ...input, purpose: 'score' }).success);
  assert(!perceptionInput.safeParse({ ...input, videoMotionReview: {
    ...context, clipId: 'native-video',
  } }).success);
});

test('Main receives phase corrections and uncertainty within the existing tool result budget', () => {
  const { context, job } = motionFixture(), review = motionReply(context);
  review.decision = 'revise'; review.criteria[1].status = 'different';
  review.criteria[1].correction = 'Repair release pose at a fixed body root.';
  review.criteria[1].reason = 'Release pose differs';
  review.criteria[1].actual[0].phase = 'release'; review.criteria[1].reference[0].phase = 'release';
  review.criteria[5].status = 'uncertain'; review.criteria[5].reason = 'Impact frame was not sampled';
  review.uncertainties.push(review.criteria[5].reason);
  const result = validatePerceptionOutput(job, JSON.stringify({
    summary: 'Protocol only', observations: [], unknowns: [], videoMotionReview: review,
  })).result;
  const summary = summarizeToolOutput('get_perception_result', JSON.stringify({
    ...job, requestId: 'video-observation:' + sha('motion identity'), result,
  }), false);
  assert(summary.includes('动作结论 revise'), summary);
  assert(summary.includes('timing=uncertain'), summary);
  assert(summary.includes('Impact frame was not sampled'), summary);
  assert(summary.includes('release[2–2.1s]'), summary);
  assert(summary.includes('release[9–9.1s]'), summary);
  assert(summary.includes('Repair release pose at a fixed body root.'), summary);
  assert(summary.includes('sampled-visible-phases-only'), summary);
  assert(summary.includes('全部相位/修正与未知读本次原工具归档'), summary);
});

test('unlocated occluded or unsampled phases retain unknown time without fabricating event timestamps', () => {
  const { context, job } = motionFixture();
  const review: any = motionReply(context);
  review.decision = 'uncertain'; review.criteria[5].status = 'uncertain';
  review.criteria[5].reason = 'The impact phase is not temporally localizable.';
  for (const side of ['actual', 'reference']) {
    const span = review.criteria[5][side][0];
    span.phase = 'impact'; span.visibility = side === 'actual' ? 'not-sampled' : 'occluded';
    delete span.startSeconds; delete span.endSeconds;
  }
  const checked = validatePerceptionOutput(job, JSON.stringify({
    summary: 'Protocol only', observations: [], unknowns: [], videoMotionReview: review,
  }));
  assert.equal(checked.result.videoMotionReview?.criteria[5].actual[0].startSeconds, undefined);
  assert.equal(checked.result.videoMotionReview?.criteria[5].reference[0].endSeconds, undefined);
  assert.equal(checked.result.videoMotionReview?.criteria[5].status, 'uncertain');
});

test('a completed ordinary video observation cannot add a motion verdict through its model output', () => {
  const job: PerceptionJob = {
    id: randomUUID(), projectId: randomUUID(), sessionId: randomUUID(), runId: randomUUID(),
    requestId: 'ordinary-video-observation', purpose: 'vision', model: 'uninvoked-protocol',
    status: 'completed', sourceVersion: sha('source'), referenceVersion: sha('reference'),
    inputSha256: sha('input'), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    inputManifest: ['actual-video', 'reference-video'].map(id => ({
      id, kind: 'video', sha256: sha(id), bytes: 200, seconds: 1, durationSeconds: 2,
      video: { codec: 'h264', width: 160, height: 96, frameCount: 60, modelSamplingFps: 5,
        timelineSha256: sha('timeline'), audioCaptured: false },
    })),
  };
  assert.throws(() => validatePerceptionOutput(job, JSON.stringify({
    summary: 'Protocol boundary, no real model finding', observations: [], unknowns: [],
    videoMotionReview: { version: 'game-video-motion-v1', scope: 'sampled-visible-phases-only',
      decision: 'matched', correspondence: {}, criteria: [], uncertainties: [] },
  })));
});
