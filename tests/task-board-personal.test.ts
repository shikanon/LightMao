import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ProjectService } from '../apps/agent/projects.ts';
import { TaskBoard } from '../apps/agent/task-board.ts';
import { Store } from '../packages/shared/store.ts';
import type { BoardLane } from '../packages/shared/task-board.ts';
import type { AgentGoal, Session } from '../packages/shared/types.ts';

test('the personal assistant may bind only an idle ordinary session and rechecks it when enqueuing', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-board-personal-'));
  const store = new Store(join(dir, 'local.sqlite'));
  let starting = false;
  const history = new Set<string>();
  const board = new TaskBoard({
    store,
    projects: new ProjectService(store, dir),
    session: (id, owner) => store.get<Session>('session', id, owner)!,
    goal: (owner, id) => store.get<AgentGoal>('agent-goal', id, owner),
    personal: {
      starting: () => starting,
      released: (lane) => lane.tasks.every((t) => history.has(t.id)),
      check() {},
      started() {},
    },
    createSession: () => assert.fail('must preserve the selected session'),
    resultFiles: () => [],
    busy: () => undefined,
    runWithModel: (_, __, work) => work(),
    async authorize() {},
    async dispatch() {},
    async stop() {},
  });
  t.after(async () => {
    await board.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const owner = 'owner',
    projectId = 'project',
    sessionId = 'session';
  const eligible = () => board.canDelegateSession(owner, projectId, sessionId);
  const args = {
    projectId,
    sessionId,
    name: 'follow up',
    prompt: 'continue',
    assetIds: [],
    work: { id: 'work', revision: 1, readOnly: false },
  };
  const reject = () => board.enqueuePersonal(owner, args, () => assert.fail('unexpected binding'));
  const project = { id: projectId, access: 'write' };
  const chat = { id: sessionId, projectId, status: 'completed', messages: [{ text: 'original' }] };
  store.put('project', owner, project);
  store.put('session', owner, chat);
  assert.equal(eligible(), true);
  assert.equal(board.canDelegateSession('other', projectId, sessionId), false);
  store.put('project', owner, { id: 'other', access: 'write' });
  assert.equal(board.canDelegateSession(owner, 'other', sessionId), false);
  store.put('project', owner, { ...project, access: 'read' });
  assert.equal(eligible(), false);
  store.put('project', owner, project);
  for (const field of [
    { archivedAt: 'past' },
    { activeRunId: 'run' },
    { status: 'running' },
    { browserParentId: 'parent' },
    { worktree: {} },
  ]) {
    store.put('session', owner, { ...chat, ...field });
    assert.equal(eligible(), false);
  }
  store.put('session', owner, chat);
  for (const kind of ['agent-goal', 'board-checkout']) {
    store.put(kind, owner, { id: sessionId, status: 'paused' });
    assert.equal(eligible(), false);
    store.remove(kind, sessionId, owner);
  }
  const manual = { id: 'manual', ownerId: owner, projectId, sessionId, tasks: [], paused: false };
  store.put('board-lane', owner, manual);
  assert.equal(eligible(), false);
  assert.throws(reject, /其他任务/);
  assert.deepEqual(store.list('board-lane', owner), [manual]);
  store.remove('board-lane', manual.id, owner);
  assert.equal(eligible(), true);
  starting = true;
  assert.throws(reject, /未派发/);
  assert.deepEqual(store.list('board-lane', owner), []);
  starting = false;
  const task = board.enqueuePersonal(owner, args, () => {});
  assert.equal(task.sessionId, sessionId);
  assert.deepEqual(store.get('session', sessionId, owner), chat);
  assert.equal(eligible(), false);
  assert.throws(reject, /其他任务/);
  assert.equal(board.pending(owner, sessionId), true);

  // A direct user reply releases the old assignment. Keep its receipts, but
  // acquire a new binding only if the lane still consists solely of handoffs.
  const lane = store.get<BoardLane>('board-lane', task.laneId, owner)!;
  lane.tasks[0].status = 'completed';
  store.put('board-lane', owner, lane);
  board.retirePersonal(owner, args.work.id, { ...task, taskId: task.id }, true);
  assert.equal(eligible(), false);
  history.add(task.id);
  assert.equal(eligible(), true);
  const released = store.get<BoardLane>('board-lane', task.laneId, owner)!;
  const additional = { ...released.tasks[0], id: 'manual-task' };
  store.put('board-lane', owner, { ...released, tasks: [...released.tasks, additional] });
  assert.equal(eligible(), false);
  assert.throws(reject, /其他任务/);
  store.put('board-lane', owner, released);
  const next = board.enqueuePersonal(
    owner,
    { ...args, work: { ...args.work, id: 'new' } },
    () => {},
  );
  assert.equal(next.laneId, task.laneId);
  const rebound = store.get<BoardLane>('board-lane', next.laneId, owner)!;
  assert.equal(rebound.personalWorkId, 'new');
  assert.deepEqual(
    rebound.tasks.map((t) => t.personalWork?.id),
    [undefined, 'new'],
  );
});
