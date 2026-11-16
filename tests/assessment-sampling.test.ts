import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeVisualAssessmentSelection,
  missingVisualResultCapture,
  visualScoreCoversReferenceResult,
  visualScoreCoversReferenceStages,
  selectedAssessmentFrames,
  visualAssessmentQuestion,
} from '../apps/agent/assessment-sampling.ts';
import type { Store } from '../packages/shared/store.ts';

test('a score against a reference with settlement requires a result frame in its own capture selection', () => {
  const reference = { selected: [{ stage: 'lineup' }, { stage: 'combat' }, { stage: 'result' }] };
  assert(missingVisualResultCapture(reference, ['lineup', 'transition', 'battle']));
  assert(!missingVisualResultCapture(reference, ['lineup', 'battle', 'victory', 'lineup']));
  assert(!missingVisualResultCapture({ selected: [{ stage: 'combat' }] }, ['battle']));
  assert(!missingVisualResultCapture(undefined, []));
});

test('final reference acceptance needs every identified game phase in actual submitted image bindings', () => {
  const source = 'a'.repeat(64), reference = 'b'.repeat(64);
  const requestId = 'visual:game-visual-v9:' + 'c'.repeat(64);
  const captures = ['lineup', 'preselect', 'battle', 'preselect', 'victory'].map((phase, seconds) => ({
    id: 'capture-' + seconds, seconds, phase,
    sha256: String(seconds).repeat(64), sourceSha256: source,
    phaseProvenance: 'game-declared-untrusted' as const,
  }));
  const images = captures.map((capture) => ({
    id: 'actual-' + capture.id,
    original: { sha256: capture.sha256 }, encoded: { sha256: 'e' + capture.sha256.slice(1) },
  }));
  const play = { id: 'play', projectId: 'project', sessionId: 'session', sourceSha256: source, captures };
  const receipt = {
    id: requestId, jobId: 'score', projectId: 'project', playtestId: play.id,
    sourceSha256: source, referenceSha256: reference, imageProvenance: images,
  };
  const store = {
    get: (kind: string, id: string, owner: string) => owner !== 'owner' ? undefined :
      kind === 'visual-assessment' && id === requestId ? receipt :
      kind === 'playtest' && id === play.id ? play : undefined,
  } as unknown as Pick<Store, 'get'>;
  const score = {
    id: 'score', requestId, projectId: 'project', sessionId: 'session',
    sourceVersion: source, referenceVersion: reference,
    inputManifest: images.slice(-1).map((image) => ({ id: image.id, sha256: image.encoded.sha256 })),
    result: { observations: [] as { evidenceId: string; text: string; confidence: number }[] },
  };
  const required = {
    selected: ['lineup', 'draft', 'combat', 'combat-choice', 'result', 'outside']
      .map((stage) => ({ stage })),
  };
  assert.equal(visualScoreCoversReferenceResult(store, 'owner', score, required), true,
    'the previous result-only invariant accepts this incomplete image selection');
  assert.equal(visualScoreCoversReferenceStages(store, 'owner', score, required), false);
  score.inputManifest = images.map((image) => ({ id: image.id, sha256: image.encoded.sha256 }));
  assert.equal(visualScoreCoversReferenceStages(store, 'owner', score, required), true);
  assert.equal(visualScoreCoversReferenceStages(store, 'another-owner', score, required), false);
  captures[1].sourceSha256 = 'f'.repeat(64);
  score.result.observations = [{
    evidenceId: images[1].id, text: '战斗前强化选择界面。', confidence: 0.98,
  }];
  assert.equal(visualScoreCoversReferenceStages(store, 'owner', score, required), false,
    'an observation of a stale-source capture cannot repair missing current-source coverage');
  captures[1].sourceSha256 = source;
  score.result.observations = [];
  const before = structuredClone(score.inputManifest);
  score.inputManifest[1].sha256 = 'f'.repeat(64);
  assert.equal(visualScoreCoversReferenceStages(store, 'owner', score, required), false,
    'an image with a changed encoded SHA cannot establish draft coverage');
  score.inputManifest = before;
  captures[3].phase = 'custom';
  assert.equal(visualScoreCoversReferenceStages(store, 'owner', score, required), false);
  score.result.observations = [{
    evidenceId: images[3].id, text: '战中弹出技能选择，当前是三选一面板。', confidence: 0.98,
  }];
  assert.equal(visualScoreCoversReferenceStages(store, 'owner', score, required), true,
    'an explicit actual-image observation can identify a custom game phase');
  score.result.observations[0].confidence = 0.84;
  assert.equal(visualScoreCoversReferenceStages(store, 'owner', score, required), false);
  score.result.observations[0].confidence = 0.98;
  score.result.observations[0].evidenceId = 'reference-frame-0';
  assert.equal(visualScoreCoversReferenceStages(store, 'owner', score, required), false,
    'a reference observation cannot cover an actual frame');
  score.result.observations = [
    { evidenceId: images[3].id, text: '战中弹出技能选择。', confidence: 0.98 },
    { evidenceId: images[3].id, text: '已进入战斗界面。', confidence: 0.98 },
  ];
  assert.equal(visualScoreCoversReferenceStages(store, 'owner', score, required), false,
    'conflicting observations cannot make one frame cover two stages');
  assert.equal(visualScoreCoversReferenceStages(store, 'owner', score, { selected: [{ stage: 'outside' }] }), true);
  assert.equal(visualScoreCoversReferenceStages(store, 'owner', score), true,
    'missing overview hints do not invent additional observed phases');
});

test('selected pairs canonicalize without mutating the caller and never silently add a final frame', () => {
  const pairs = [
    { referenceFrameId: 'frame-9', actualCaptureId: 'capture-44' },
    { referenceFrameId: 'frame-1', actualCaptureId: 'stop' },
  ];
  const before = structuredClone(pairs),
    a = normalizeVisualAssessmentSelection({ pairs }),
    b = normalizeVisualAssessmentSelection({ pairs: pairs.toReversed() });
  assert.deepEqual(a, b);
  assert.deepEqual(pairs, before);
  assert.equal(a.explicit, true);
  assert.equal(a.plan.includeFinal, false);
  assert.deepEqual(normalizeVisualAssessmentSelection(), {
    explicit: false,
    plan: { includeFinal: true },
  });
  assert.equal(normalizeVisualAssessmentSelection({ includeFinal: false }).explicit, true);
});
test('invalid, duplicate, mixed or empty frame selections fail instead of widening the comparison', () => {
  for (const input of [
    { actualCaptureIds: [] },
    { referenceFrameIds: ['frame-1', 'frame-1'] },
    {
      pairs: [{ referenceFrameId: 'frame-1', actualCaptureId: 'capture-1' }],
      actualCaptureIds: ['capture-1'],
    },
    {
      pairs: [
        { referenceFrameId: 'frame-1', actualCaptureId: 'stop' },
        { referenceFrameId: 'frame-1', actualCaptureId: 'stop' },
      ],
    },
    { actualCaptureIds: ['final'] },
    { referenceFrameIds: ['../frame-1'] },
  ])
    assert.throws(() => normalizeVisualAssessmentSelection(input as any));
  const frames = [
    { id: 'frame-9', seconds: 9 },
    { id: 'frame-1', seconds: 1 },
  ];
  assert.deepEqual(selectedAssessmentFrames(frames, ['frame-9', 'frame-1']), frames.toReversed());
  assert.throws(() => selectedAssessmentFrames(frames, ['frame-404']), /does not exist/);
});
test('visual diagnosis remains generic and treats a canonical goal as bounded auxiliary data', () => {
  const question = visualAssessmentQuestion({
    samplingVersion: 'game-comparison-v1',
    markerProvenance: 'untrusted',
    labels: [],
    pairs: [{ referenceFrameId: 'frame-1', actualCaptureId: 'capture-2' }],
    objective: '复刻这段方块消除游戏，保留棋盘布局',
  });
  assert.match(question, /方块消除/);
  assert.doesNotMatch(question, /国风Q版仙侠|战前5轮|5波敌人/);
  assert.match(question, /caller-selected/);
  assert.match(question, /截图未覆盖/);
  assert.match(question, /非游戏画面/);
  const huge = visualAssessmentQuestion({
    samplingVersion: 'game-visual-v4',
    markerProvenance: 'untrusted',
    labels: [],
    objective: '\u0000\n"\\'.repeat(10000),
  });
  assert(huge.length <= 6000);
  const context = JSON.parse(huge.split('\n用户目标定位：')[1]);
  assert.equal(context.excerptOnly, true);
  assert.equal(context.originalChars, 40000);
  assert.match(context.sha256, /^[0-9a-f]{64}$/);
  assert.throws(
    () =>
      visualAssessmentQuestion({
        samplingVersion: 'x',
        markerProvenance: 'x'.repeat(6000),
        labels: [],
      }),
    /budget/,
  );
});
