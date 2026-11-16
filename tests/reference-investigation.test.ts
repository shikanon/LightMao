import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { referenceInvestigation } from '../apps/agent/reference-investigation.ts';
import { reviewCheckpoint } from '../apps/agent/long-horizon.ts';
import type { GoalRuntimeState } from '../packages/shared/long-horizon.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const scope = {
  projectId: 'project',
  sessionId: 'session',
  runIds: new Set(['run']),
  references: [{ id: 'reference', sha256: sha('original video'), status: 'ready' }],
};
const job = (frame = 'frame') => ({
  id: randomUUID(),
  projectId: scope.projectId,
  sessionId: scope.sessionId,
  runId: 'run',
  status: 'completed',
  purpose: 'vision',
  sourceVersion: scope.references[0].sha256,
  outputSha256: sha('actual output'),
  inputManifest: [{ id: 'frame-0', kind: 'image', sha256: sha(frame), bytes: 1234, seconds: 0 }],
  result: {
    summary: '下方五名角色，上方敌军；仍未看到结算',
    observations: [],
    unknowns: ['最终胜负'],
  },
});
const observe = (value: ReturnType<typeof job>) =>
  referenceInvestigation('get_perception_result', { jobId: value.id }, value, scope)!;

test('new authenticated reference coverage informs investigation, without minting game progress, acceptance or a new identity for changed requests', () => {
  const a = job(),
    first = observe(a);
  assert(first);
  const changed = {
    ...a,
    id: randomUUID(),
    requestId: randomUUID(),
    updatedAt: new Date().toISOString(),
    model: 'different model',
    inputSha256: sha('different question'),
    inputManifest: [{ ...a.inputManifest[0], id: 'renamed-frame' }],
    result: { ...a.result, summary: '另一种表述' },
  };
  assert.equal(observe(changed).coverageSha256, first.coverageSha256);
  assert.notEqual(observe(changed).resultSha256, first.resultSha256);
  let state: GoalRuntimeState | undefined;
  for (let i = 0; i < 24; i++) {
    const value = job('actual decoded frame ' + i);
    state = reviewCheckpoint(
      state,
      {
        phase: 'tool',
        sourceVersion: sha('game'),
        operation: { name: 'get_perception_result', argsSha256: sha(value.id), succeeded: true },
        referenceObservation: observe(value),
      },
      {
        checkpointId: 'c' + i,
        at: new Date().toISOString(),
        planRevision: 1,
        evidencePolicy: 'playtest',
      },
    );
    assert.equal(state.action, 'continue');
    assert.equal(state.staleInvestigationCheckpoints, 0);
    assert.equal(state.noProgressCheckpoints, i + 1);
    assert.deepEqual(state.verifiedEvidence, []);
    assert.equal(state.lastProgressCheckpointId, undefined);
  }
  assert.equal(state!.investigationProgress, 24);
  const repeated = job('actual decoded frame 23');
  for (let i = 0; i < 16; i++)
    state = reviewCheckpoint(
      state,
      {
        phase: 'tool',
        sourceVersion: sha('game'),
        operation: { name: 'get_perception_result', argsSha256: sha(String(i)), succeeded: true },
        referenceObservation: observe({ ...repeated, id: randomUUID() }),
      },
      {
        checkpointId: 'repeated-' + i,
        at: new Date().toISOString(),
        planRevision: 1,
        evidencePolicy: 'playtest',
      },
    );
  assert.equal(
    state!.action,
    'blocked',
    'Duplicate media coverage still reaches the existing real-stagnation stop',
  );
  assert.equal(state!.investigationProgress, 24);
});

test('failed, pending, foreign, unselected, score, prompt-review and malformed records cannot manufacture reference investigation', () => {
  const original = job();
  for (const patch of [
    { id: randomUUID() },
    { projectId: 'other' },
    { sessionId: 'other' },
    { runId: 'foreign' },
    { status: 'queued' },
    { status: 'failed' },
    { status: 'unknown' },
    { purpose: 'score' },
    { sourceVersion: sha('other source') },
    { result: undefined },
    { outputSha256: undefined },
    { inputManifest: [] },
    { inputManifest: [{ ...original.inputManifest[0], kind: 'audio' }] },
    { assetPromptReview: {} },
    { result: { summary: 'invented', observations: 'not observations' } },
  ])
    assert.equal(
      referenceInvestigation(
        'get_perception_result',
        { jobId: original.id },
        { ...original, ...patch },
        scope,
      ),
      undefined,
    );
  assert.equal(
    referenceInvestigation('read_tool_result', { jobId: original.id }, original, scope),
    undefined,
  );
  assert.equal(
    referenceInvestigation('get_perception_result', { jobId: original.id }, original, {
      ...scope,
      references: [],
    }),
    undefined,
  );
  const audio = {
    ...original,
    purpose: 'audio',
    inputManifest: [{ ...original.inputManifest[0], kind: 'audio', durationSeconds: 12 }],
  };
  assert.equal(
    referenceInvestigation('get_perception_result', { jobId: audio.id }, audio, scope)?.purpose,
    'audio',
  );
});
