import test from 'node:test';
import assert from 'node:assert/strict';
import {
  reviewCheckpoint,
  goalDigest,
  acceptsRecoveryOperation,
  projectRecoveryTools,
} from '../apps/agent/long-horizon.ts';
import type { GoalRuntimeState } from '../packages/shared/long-horizon.ts';

test('new historical source pages count as bounded investigation without becoming current-source or quality progress', () => {
  const source = goalDigest('current-source'),
    environment = goalDigest('environment');
  let runtime = reviewCheckpoint(
    undefined,
    { phase: 'start', sourceVersion: source, environmentVersion: environment },
    {
      checkpointId: 'start',
      at: '2026-11-04T00:00:00Z',
      planRevision: 1,
      evidencePolicy: 'playtest',
    },
  );
  const originalProgress = runtime.lastProgressAt;
  for (let page = 0; page < 20; page++) {
    runtime = reviewCheckpoint(
      runtime,
      {
        phase: 'tool',
        sourceVersion: source,
        environmentVersion: environment,
        operation: { name: 'read_game_version', argsSha256: goalDigest(page), succeeded: true },
        inspection: {
          origin: 'tool-archive',
          path: 'archive/' + goalDigest('old-render'),
          archiveRef: goalDigest('old-render'),
          fileSha256: goalDigest('historical-file'),
          offset: page * 4000,
          end: (page + 1) * 4000,
          totalChars: 80000,
        },
      },
      {
        checkpointId: 'page-' + page,
        at: '2026-11-04T00:01:00Z',
        planRevision: 1,
        evidencePolicy: 'playtest',
      },
    );
    assert.notEqual(runtime.action, 'blocked', 'Real new historical ranges must remain readable');
  }
  assert.equal(runtime.sourceVersion, source);
  assert.equal(runtime.noProgressCheckpoints, 20);
  assert.equal(runtime.staleInvestigationCheckpoints, 0);
  assert.equal(runtime.investigationProgress, 20);
  assert.equal(runtime.lastProgressAt, originalProgress);
  assert.deepEqual(runtime.verifiedEvidence, []);
  assert.equal(acceptsRecoveryOperation('rebase', 'read_game_version'), true);
});

test('repeated history pages still produce a strategy signal and tool projection retains precise reads', () => {
  const source = goalDigest('current-source');
  let runtime: GoalRuntimeState | undefined;
  for (let page = 0; page < 10; page++) {
    runtime = reviewCheckpoint(
      runtime,
      {
        phase: 'tool',
        sourceVersion: source,
        operation: {
          name: 'read_game_version',
          argsSha256: goalDigest({ offset: 0, spelling: page }),
          succeeded: true,
        },
        inspection: {
          origin: 'tool-archive',
          path: 'archive/' + goalDigest('old-file'),
          archiveRef: goalDigest('old-file'),
          fileSha256: goalDigest('old-file'),
          offset: 0,
          end: 4000,
          totalChars: 8000,
        },
      },
      {
        checkpointId: 'repeat-' + page,
        at: '2026-11-04T00:01:00Z',
        planRevision: 1,
        evidencePolicy: 'playtest',
      },
    );
  }
  assert(runtime);
  assert.equal(runtime.investigationProgress, 1);
  assert.equal(runtime.action, 'change_strategy');
  const projected = projectRecoveryTools(runtime, [
    { name: 'read_game_version' },
    { name: 'write_file' },
  ]);
  assert(projected.some((t) => t.name === 'read_game_version'));
  assert.deepEqual(runtime.verifiedEvidence, []);
});
