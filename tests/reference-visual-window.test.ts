import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { gameVisualSelectionSchema, normalizeVisualAssessmentSelection } from '../apps/agent/assessment-sampling.ts';
import { selectReferenceVisualWindowFrames } from '../apps/agent/reference-visual-window.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
test('window selections preserve their namespace while legacy comparison identities stay unchanged', () => {
  const pairs = [{ referenceFrameId: 'frame-1', actualCaptureId: 'capture-8' }];
  const legacy = normalizeVisualAssessmentSelection({ pairs });
  assert.deepEqual(legacy.plan, {
    referenceFrameIds: ['frame-1'], actualCaptureIds: ['capture-8'], pairs, includeFinal: false,
  });
  const windowIntentId = sha('saved still-image window');
  const input = gameVisualSelectionSchema.parse({ windowIntentId, pairs });
  assert(!('stagePairs' in input));
  const selected = normalizeVisualAssessmentSelection(input);
  assert.equal(selected.explicit, true);
  assert.deepEqual(selected.plan, { ...legacy.plan, windowIntentId });
  assert.notDeepEqual(selected.plan, normalizeVisualAssessmentSelection({
    ...input, windowIntentId: sha('another saved still-image window'),
  }).plan);
  assert(gameVisualSelectionSchema.safeParse({
    windowIntentId, stagePairs: [{ referenceFrameId: 'frame-1', actualWhen: {
      all: [{ field: 'cutin', op: 'eq', value: 1 }],
    } }],
  }).success);
  for (const input of [
    { windowIntentId }, { windowIntentId, actualCaptureIds: ['capture-8'] },
    { windowIntentId: randomUUID(), pairs }, { windowIntentId, pairs: [] },
  ]) assert.equal(gameVisualSelectionSchema.safeParse(input).success, false);
});

test('saved windows bind exact frames, crop and requested versus decoded times without promoting observations', () => {
  const reference: any = { id: randomUUID(), projectId: randomUUID(), status: 'ready',
    sha256: sha('original'), width: 320, height: 240 };
  const id = sha('first window'), rows = new Map<string, any>();
  const intent = (id: string, start: number) => ({
    id, ownerId: 'owner', referenceId: reference.id, projectId: reference.projectId,
    sessionId: 'original-session', runId: 'original-run', sourceVersion: reference.sha256,
    requestId: 'reference-window:' + id, purpose: 'vision',
    sample: { pipelineVersion: 'attachment-video-visible-v1', sourceSha256: reference.sha256,
      decoderSha256: sha('decoder'), durationSeconds: 3, width: 320, height: 240,
      samplesOnly: true, audioAnalyzed: false,
      window: { startSeconds: start, durationSeconds: .6, frameCount: 2,
        crop: { x: 4, y: 8, width: 80, height: 64 } },
      frames: [
        { seconds: start, requestedSeconds: start, sha256: sha(id + '-0'), bytes: 60 },
        { seconds: start + .5, requestedSeconds: start + .49, sha256: sha(id + '-1'), bytes: 64 },
      ],
    },
  });
  rows.set(id, intent(id, .5)); const otherId = sha('another window'); rows.set(otherId, intent(otherId, 1.5));
  const store: any = { get: (_: string, id: string) => rows.get(id) };
  const selected = selectReferenceVisualWindowFrames(store, 'owner', reference, id, ['frame-1']);
  assert.deepEqual(selected.frames, [{ id: 'frame-1', seconds: 1, sha256: sha(id + '-1'), bytes: 64 }]);
  assert.deepEqual(selected.binding.window.crop, { x: 4, y: 8, width: 80, height: 64 });
  assert.equal(selected.binding.frames[0].requestedSeconds, .99);
  assert.equal(selected.binding.frames[0].seconds, 1);
  assert.equal(selected.binding.sourceSha256, reference.sha256);
  const other = selectReferenceVisualWindowFrames(store, 'owner', reference, otherId, ['frame-1']);
  assert.equal(other.frames[0].seconds, 2);
  assert.notEqual(other.binding.sampleSha256, selected.binding.sampleSha256);
  for (const args of [
    [store, 'foreign', reference, id, ['frame-1']],
    [store, 'owner', { ...reference, projectId: randomUUID() }, id, ['frame-1']],
    [store, 'owner', { ...reference, sha256: sha('stale') }, id, ['frame-1']],
    [store, 'owner', reference, id, ['frame-5']],
    [store, 'owner', reference, sha('continuous-video-window'), ['frame-1']],
    [store, 'owner', reference, id, ['frame-1', 'frame-1']],
  ] as const) assert.throws(() => selectReferenceVisualWindowFrames(args[0], args[1], args[2], args[3], args[4]),
    { code: 'REFERENCE_WINDOW_FRAME_MISSING', submission: 'not_started' });
});
