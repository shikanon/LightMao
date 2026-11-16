import assert from 'node:assert/strict';
import { test } from 'node:test';
import { previewNonExecution } from '../apps/agent/preview-resource-policy.ts';

test('only known unstarted preview capacity or an actual evidence-preserving close is a non-execution bridge', () => {
  for (const code of [
    'PREVIEW_CAPACITY',
    'PREVIEW_IN_USE',
    'PREVIEW_PREPARING_LIMIT',
    'PLAYTEST_BUSY',
    'PLAYTEST_PREPARING_LIMIT',
  ])
    assert.equal(
      previewNonExecution('run_browser_playtest', {
        code,
        outcome: 'not_started',
        notStarted: true,
      }),
      true,
    );
  assert.equal(
    previewNonExecution('close_game_preview', {
      closed: true,
      closedNow: true,
      evidencePreserved: true,
    }),
    true,
  );
  for (const value of [
    { code: 'PREVIEW_CAPACITY' },
    { code: 'PREVIEW_CAPACITY', outcome: 'unknown', notStarted: true },
    { code: 'PREVIEW_CAPACITY', outcome: 'not_started', notStarted: true, id: 'an-actual-job' },
    { code: 'PREVIEW_SCOPE_MISMATCH', outcome: 'not_started', notStarted: true },
    { code: 'PERMISSION_DENIED', outcome: 'not_started', notStarted: true },
    { error: 'capacity', status: 'failed' },
    { closed: true, closedNow: false, evidencePreserved: true },
    { closed: true, closedNow: true, evidencePreserved: false },
  ])
    assert.equal(previewNonExecution('run_browser_playtest', value), false);
  assert.equal(
    previewNonExecution('close_game_preview', {
      closed: true,
      closedNow: false,
      evidencePreserved: true,
    }),
    false,
  );
  assert.equal(
    previewNonExecution('run_godot_playtest', {
      code: 'PLAYTEST_BUSY',
      outcome: 'not_started',
      notStarted: true,
    }),
    false,
  );
});
