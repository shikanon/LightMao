import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { goalDigest, requiresExecution, reviewCheckpoint } from '../apps/agent/long-horizon.ts';
import { claimExecutionFocus, dispatchExecutionFocus, goalExecutionFocus, hasExecutionFocus, rejectExecutionFocusAnchor, rejectExecutionFocusRead } from '../apps/agent/goal-execution-focus.ts';
import { Store } from '../packages/shared/store.ts';
import type { GoalCheckpointInput, GoalRuntimeState } from '../packages/shared/long-horizon.ts';

const source = goalDigest('playable source'), environment = goalDigest('environment');
const options = (index: number) => ({
  checkpointId: 'checkpoint-' + index, at: new Date(1700000000000 + index * 1000).toISOString(),
  planRevision: 1, evidencePolicy: 'playtest' as const,
});
const read = (index: number): GoalCheckpointInput => ({
  phase: 'tool', sourceVersion: source, environmentVersion: environment,
  operation: { name: 'read_file', argsSha256: goalDigest(index), resultSha256: goalDigest('page-' + index), succeeded: true },
  inspection: { path: 'render.js', fileSha256: goalDigest('render'), offset: index * 200,
    end: (index + 1) * 200, totalChars: 80000 },
});

test('fresh coverage cannot hide 77 checkpoints without delivery on a same-source playable build', () => {
  let state = reviewCheckpoint(undefined, {
    phase: 'tool', sourceVersion: source, environmentVersion: environment,
    operation: { name: 'run_browser_playtest', argsSha256: goalDigest('method'), succeeded: true },
    verifiedEvidence: [{ kind: 'playtest', ref: 'baseline', sha256: source, sourceVersion: source, environmentVersion: environment }],
  }, options(0));
  for (let index = 1; index <= 77; index++) {
    state = reviewCheckpoint(state, read(index), options(index));
    assert.equal(state.noProgressCheckpoints, index);
    assert.equal(state.staleInvestigationCheckpoints, 0);
    assert.equal(requiresExecution(state), index >= 16);
    assert.equal(state.action, index >= 16 ? 'change_strategy' : 'continue');
  }
  assert.equal(state.lastProgressCheckpointId, 'checkpoint-0');
  const changed = reviewCheckpoint(state, {
    phase: 'tool', sourceVersion: goalDigest('actual edit'), environmentVersion: environment,
    operation: { name: 'edit_file', argsSha256: goalDigest('edit'), succeeded: true },
  }, options(78));
  assert.equal(requiresExecution(changed), false);
  assert.equal(changed.noProgressCheckpoints, 0);
  const drift = reviewCheckpoint(state, {
    phase: 'start', sourceVersion: source, environmentVersion: goalDigest('changed runtime'),
  }, options(79));
  assert.equal(drift.action, 'rebase');
  assert.equal(requiresExecution(drift), false);
});

test('initial investigation and stale playtest evidence do not force an execution transition', () => {
  for (const oldProof of [false, true]) {
    let state: GoalRuntimeState | undefined;
    for (let index = 0; index < 80; index++)
      state = reviewCheckpoint(state, {
        ...read(index),
        ...(oldProof ? { verifiedEvidence: [{ kind: 'playtest' as const, ref: 'stale',
          sha256: source, sourceVersion: goalDigest('old version'), environmentVersion: environment }] } : {}),
      }, options(index));
    assert.equal(state!.action, 'continue');
    assert.equal(requiresExecution(state), false);
  }
});

test('a rejected pre-dispatch edit recovers only with new verified pages, at most twice', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-rejected-focus-'));
  const store = new Store(join(dir, 'local.sqlite'));
  try {
    const owner = 'owner', key = 'same-source-focus';
    const makeFocus = (index: number) => {
      const contents = `export const value${index} = "before";`;
      return goalExecutionFocus({
        key, tools: ['edit_file', 'record_progress'], canEdit: (path) => path === 'render.js',
        workingSet: { sourceVersion: source, entries: [{
          key: 'page-' + index, ref: 'archive-' + index, name: 'read_file', path: 'render.js',
          fileSha256: goalDigest('same file'), offset: index * 100, end: index * 100 + contents.length,
          contents, currentFileVerified: true,
        }] },
        plannedRepairs: [{ step: '修复 render.js', editTarget: { path: 'render.js' }, planRevision: 1 }],
      })!;
    };
    const first = makeFocus(0);
    assert(first.editBinding);
    assert(claimExecutionFocus(store, owner, 'run-1', first));
    assert(hasExecutionFocus(store, owner, first.key));
    rejectExecutionFocusAnchor(store, owner, 'wrong-run', first);
    assert(hasExecutionFocus(store, owner, first.key));
    rejectExecutionFocusAnchor(store, owner, 'run-1', first);
    assert(!hasExecutionFocus(store, owner, first.key));
    assert(!claimExecutionFocus(store, owner, 'run-2', first), 'new run is not new editable evidence');
    const same = { ...first, editable: first.editable.map((page) => ({ ...page, ref: 'new-archive' })) };
    assert(!claimExecutionFocus(store, owner, 'run-2', same));
    for (let index = 1; index <= 2; index++) {
      const focus = makeFocus(index);
      assert.equal(focus.key, first.key);
      assert(claimExecutionFocus(store, owner, 'run-' + (index + 1), focus));
      rejectExecutionFocusAnchor(store, owner, 'run-' + (index + 1), focus);
    }
    assert(hasExecutionFocus(store, owner, first.key));
    assert(!claimExecutionFocus(store, owner, 'run-4', makeFocus(3)));
    const dispatched = { ...first, key: 'executed' };
    assert(claimExecutionFocus(store, owner, 'run-5', dispatched));
    dispatchExecutionFocus(store, owner, 'run-5', dispatched.key);
    rejectExecutionFocusAnchor(store, owner, 'run-5', dispatched);
    assert(hasExecutionFocus(store, owner, dispatched.key), 'an executed edit must never be replayed by this recovery');
    const score = { ...first, key: 'external-score', tools: ['evaluate_game_visuals'] };
    assert(claimExecutionFocus(store, owner, 'run-6', score));
    rejectExecutionFocusAnchor(store, owner, 'run-6', score);
    assert(hasExecutionFocus(store, owner, score.key));
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a host-rejected read retries once without reopening dispatched or foreign claims', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-rejected-read-'));
  const store = new Store(join(dir, 'local.sqlite'));
  try {
    const owner = 'owner';
    const focus = {
      key: 'read-window', sourceVersion: source, tools: ['read_file'], editable: [], contextPages: [],
      read: { path: 'render.js', offset: 6958, limit: 4000 }, text: 'host-bound read',
    };
    assert(claimExecutionFocus(store, owner, 'run-1', focus));
    assert(!rejectExecutionFocusRead(store, 'other-owner', 'run-1', focus, 'failure'));
    assert(!rejectExecutionFocusRead(store, owner, 'other-run', focus, 'failure'));
    assert(!rejectExecutionFocusRead(store, owner, 'run-1',
      { ...focus, read: { ...focus.read, path: 'other.js' } }, 'failure'));
    assert(hasExecutionFocus(store, owner, focus.key), 'unknown outcome stays claimed');
    assert(rejectExecutionFocusRead(store, owner, 'run-1', focus, 'failed-schema-archive'));
    assert(!hasExecutionFocus(store, owner, focus.key));
    assert(!claimExecutionFocus(store, owner, 'run-1',
      { ...focus, read: { ...focus.read, limit: 5000 } }), 'retry preserves the bound operation');
    assert(claimExecutionFocus(store, owner, 'run-1', focus), 'same-run known rejection may retry');
    assert(rejectExecutionFocusRead(store, owner, 'run-1', focus, 'failed-again-archive'));
    assert(hasExecutionFocus(store, owner, focus.key));
    assert(!claimExecutionFocus(store, owner, 'run-2', focus), 'restarts retain the two-attempt cap');
    const dispatched = { ...focus, key: 'dispatched' };
    assert(claimExecutionFocus(store, owner, 'run-3', dispatched));
    dispatchExecutionFocus(store, owner, 'run-3', dispatched.key);
    assert(!rejectExecutionFocusRead(store, owner, 'run-3', dispatched, 'runtime-error'));
    assert(hasExecutionFocus(store, owner, dispatched.key));
    const effect = { ...focus, key: 'external', tools: ['evaluate_game_visuals'] };
    assert(claimExecutionFocus(store, owner, 'run-4', effect));
    assert(!rejectExecutionFocusRead(store, owner, 'run-4', effect, 'failed-effect'));
    assert(hasExecutionFocus(store, owner, effect.key));
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
