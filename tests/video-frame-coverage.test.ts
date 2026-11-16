import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mergeVideoFrameCoverage, videoFrameReadSchema } from '../apps/agent/video-frame-coverage.ts';
import { reviewCheckpoint } from '../apps/agent/long-horizon.ts';
import type { GoalRuntimeState } from '../packages/shared/long-horizon.ts';

const source = '1'.repeat(64);
const page = (times: number[]) => ({
  kind: 'video-observation-read' as const, jobId: randomUUID(), sourceSha256: source, frameSeconds: times,
});
test('video reading tracks original PTS independently of new jobs, page spelling or overlapping encodes', () => {
  const first = mergeVideoFrameCoverage([], page([.3, .3333333333333333]));
  assert.equal(first.newFrames, 2);
  const overlap = mergeVideoFrameCoverage(first.coverage, page([.3333333333333333 + 1e-12, .36666666666666664]));
  assert.equal(overlap.newFrames, 1); assert.equal(overlap.coverage[0].frameSeconds.length, 3);
  assert.equal(mergeVideoFrameCoverage(overlap.coverage, page([.3, .36666666666666664])).newFrames, 0);
  assert.equal(first.coverage[0].frameSeconds.length, 2, 'Historical coverage is not mutated');
  assert(!videoFrameReadSchema.safeParse(page([])).success);
  assert(!videoFrameReadSchema.safeParse(page([.3, .3])).success);
  assert(!videoFrameReadSchema.safeParse(page([.3, .2])).success);
});
test('new verified frame reading avoids stale investigation stops without resetting gameplay progress or duplicate-read protection', () => {
  let state: GoalRuntimeState | undefined;
  const step = (frames: number[], name = 'inspect_playtest_capture', succeeded = true) => {
    state = reviewCheckpoint(state, { phase: 'tool', sourceVersion: '2'.repeat(64),
      operation: { name, argsSha256: randomUUID(), succeeded },
      videoObservationRead: page(frames) },
    { checkpointId: randomUUID(), at: new Date().toISOString(), planRevision: 1, evidencePolicy: 'playtest' });
    return state;
  };
  for (let i = 0; i < 24; i++) {
    const r = step([i / 30]); assert.notEqual(r.action, 'blocked');
    assert.equal(r.staleInvestigationCheckpoints, 0); assert.equal(r.noProgressCheckpoints, i + 1);
    assert.deepEqual(r.verifiedEvidence, []); assert.equal(r.lastProgressCheckpointId, undefined);
  }
  assert.equal(state!.investigationProgress, 24);
  for (let i = 0; i < 16; i++) step([23 / 30]);
  assert.equal(state!.action, 'blocked'); assert.equal(state!.investigationProgress, 24);
  const failed = step([24 / 30], 'inspect_playtest_capture', false);
  assert.equal(failed.videoReadCoverage![0].frameSeconds.length, 24);
  const foreign = step([24 / 30], 'write_file');
  assert.equal(foreign.videoReadCoverage![0].frameSeconds.length, 24);
});
