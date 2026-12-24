import assert from 'node:assert/strict';
import test from 'node:test';
import { sessionRunning, updateCompletions } from '../apps/web/src/features/session-notifications';

const empty = () => ({ seen: new Map(), unread: new Map() });
const done = (id: string, completionId = 'r-' + id) => ({ id, status: 'completed' as const, completionId });
const running = (id: string) => ({ id, status: 'running' as const, activeRunId: 'r-' + id });

test('startup is silent, each completed background conversation counts once, viewing clears only that one', () => {
  const start = updateCompletions(empty(), [done('old'), running('a'), running('b')]);
  assert.equal(start.finished.size, 0);
  const sessions = [done('old'), done('a'), done('b')];
  const next = updateCompletions(start, sessions);
  assert.deepEqual([...next.finished], ['a', 'b']);
  assert.deepEqual([...next.unread.keys()], ['a', 'b']);
  const viewing = updateCompletions(next, sessions, 'a');
  assert.equal(viewing.finished.size, 0);
  assert.deepEqual([...viewing.unread.keys()], ['b']);
  const restored = updateCompletions({ ...empty(), unread: viewing.unread }, sessions);
  assert.deepEqual([...restored.unread.keys()], ['b']);
  assert.equal(restored.finished.size, 0);
  assert.equal(updateCompletions(restored, sessions, 'b').unread.size, 0);
});

test('fast runs sound even when already viewed, repeats and non-success results do not', () => {
  const initial = updateCompletions(empty(), [done('a')]);
  const fresh = updateCompletions(initial, [done('a', 'new')], 'a');
  assert.equal(fresh.finished.size, 1);
  assert.equal(fresh.unread.size, 0);
  assert.equal(updateCompletions(fresh, [done('a', 'new')]).finished.size, 0);
  for (const status of ['cancelled', 'interrupted', 'failed'] as const)
    assert.equal(updateCompletions(initial, [{ id: 'a', status }]).finished.size, 0);
});

test('queues and goals keep spinning between turns, archive, removal and rerun clear the badge', () => {
  for (const flag of ['boardPending', 'goalPending'] as const) {
    const pending = { ...done('a'), [flag]: true };
    assert.equal(sessionRunning(pending), true);
    const mid = updateCompletions(updateCompletions(empty(), [running('a')]), [pending]);
    assert.equal(mid.finished.size, 0);
    const finished = updateCompletions(mid, [done('a')]);
    assert.equal(finished.unread.size, 1);
    assert.equal(updateCompletions(finished, [running('a')]).unread.size, 0);
    assert.equal(updateCompletions(finished, [{ ...done('a'), archivedAt: 'now' }]).unread.size, 0);
    assert.equal(updateCompletions(finished, []).unread.size, 0);
  }
});
