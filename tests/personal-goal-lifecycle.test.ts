import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WorkflowService } from '../apps/agent/workflows.ts';
import type { PersonalSnapshot, PersonalWorkView } from '../packages/shared/personal-agent.ts';
import { Store } from '../packages/shared/store.ts';
import type { Run } from '../packages/shared/types.ts';
import { heldGoalSnapshot, fixture } from './helpers/task-board.ts';

const base = '/local/personal';
async function heldWork(t: TestContext, workMode: 'goal' | 'act' = 'goal') {
  const tool = workMode === 'act' ? { name: 'list_files', args: { path: '.' } } : undefined;
  const f = await fixture(t, tool, true, (): unknown => ({
    kind: 'plan', confirm: false, items: [{
      projectName: f.project.name, workMode, intent: 'execute',
      title: '整理提纲', objective: '完成提纲', constraints: ['保留原有段落'], acceptance: ['核对提纲'],
    }],
  }));
  if (workMode === 'goal') heldGoalSnapshot(t, f.project.root);
  // Initialize the secondary test connection before any Goal exists. Opening
  // WorkflowService during a live run would invoke host-restart recovery.
  const store = new Store(join(f.dir, 'local.sqlite'));
  t.after(() => store.close());
  const service = new WorkflowService(store);
  const earlier = new WorkflowService(store, () => Date.now() - 180_000);
  const state = () => f.good<PersonalSnapshot>(base);
  const until = async (ready: () => boolean | Promise<boolean>) => {
    const deadline = Date.now() + 10_000;
    while (!await ready()) {
      assert.ok(Date.now() < deadline, 'the held Goal did not reach the expected state');
      await delay(30);
    }
  };
  await f.good(base + '/messages', {
    requestId: randomUUID(), attachmentIds: [],
    text: '请在「' + f.project.name + '」持续整理提纲 BOARD_HOLD_LIFECYCLE',
  });
  await until(async () => !(await state()).turn);
  const plan = (await state()).messages.at(-1)!;
  assert.equal(plan.kind, 'plan', plan.text);
  await f.good(base + '/presented', { id: plan.id, digest: plan.planDigest, windowId: randomUUID() });
  await until(() => f.requests.some(r => r.prompt === 'BOARD_HOLD_LIFECYCLE' && r.history.includes('个人助手交接')));
  const [work] = (await state()).works;
  assert.ok(work.sessionId);
  assert.equal(work.workMode, workMode);
  assert.equal(Boolean(work.goalId), workMode === 'goal');
  assert.equal(work.state, 'running');
  const owner = store.list<Run & { ownerId: string }>('run').find(r => r.sessionId === work.sessionId)!.ownerId;
  assert.ok(owner);
  const session = work.sessionId;
  const goal = () => service.goal(owner, session)!;
  const control = async (w: PersonalWorkView, action: 'pause' | 'cancel') =>
    (await f.good<PersonalSnapshot>(base + '/control', { id: w.id, version: w.version, action })).works[0];
  const runs = () => store.list<Run>('run', owner).filter(r => r.sessionId === session && r.goalId === work.goalId);
  return { ...f, state, until, work, owner, session, service, earlier, goal, control, runs };
}

test('a late capability approval cannot reactivate a cancelled personal Goal', async t => {
  const f = await heldWork(t);
  const request = f.service.request(f.owner, f.session, f.projectId, 'workspace', '需要文件工具');
  assert.equal(f.goal().status, 'waiting_permission');
  assert.equal((await f.control(f.work, 'cancel')).state, 'stopped');
  f.service.resolve(f.owner, f.session, request.id, true);
  assert.equal(f.goal().status, 'paused');
  assert.equal(f.goal().currentRunId, undefined);
  assert.equal(f.service.due().length, 0);
  assert.equal(f.runs().length, 1);
});

test('navigation keeps the Goal running, sign-out pauses its actual session before another dispatch', async t => {
  const f = await heldWork(t);
  const original = f.goal().currentRunId;
  assert.ok(original);
  await f.good('/local/bootstrap');
  await f.good(base + '/return', {});
  assert.equal(f.goal().currentRunId, original);
  assert.equal(f.goal().status, 'active');
  await f.good(base + '/leave', {});
  await f.until(() => !f.goal().currentRunId);
  f.release();
  assert.equal(f.goal().status, 'paused');
  assert.equal(f.runs()[0].status, 'cancelled');
  assert.equal(f.service.due().length, 0);
  await f.good('/local/bootstrap');
  const [paused] = (await f.state()).works;
  assert.equal(paused.state, 'paused');
  assert.equal(paused.goalId, f.work.goalId);
  assert.equal(f.runs().length, 1);
});

test('sign-out stops a live Act delegation before a late model reply can run a tool', async t => {
  const f = await heldWork(t, 'act');
  await f.good(base + '/leave', {});
  await f.until(() => f.runs()[0].status === 'cancelled');
  f.release();
  assert.equal(f.runs().length, 1);
  assert.equal(f.runs()[0].toolCount ?? 0, 0);
});

test('switching local accounts without a leave request pauses the previous owner only', async t => {
  const f = await heldWork(t);
  const login = await f.api.app.inject({
    method: 'POST', url: '/api/auth/register',
    payload: { name: 'Second', email: 'second@example.test', password: randomUUID() },
  });
  assert.equal(login.statusCode, 200);
  const { token, user } = login.json();
  assert.notEqual(user.id, f.owner);
  const switched = await f.call('/local/bootstrap', undefined, undefined, token);
  assert.equal(switched.statusCode, 200);
  await f.until(() => !f.goal().currentRunId);
  assert.equal(f.goal().status, 'paused');
  assert.equal(f.runs()[0].status, 'cancelled');
  const other = await f.call(base, undefined, undefined, token);
  assert.equal(other.statusCode, 200);
  assert.deepEqual(other.json<PersonalSnapshot>().works, []);
  assert.equal((await f.call(base + '/control', {
    id: f.work.id, version: f.work.version, action: 'resume',
  })).statusCode, 409);
});

test('a signed-out account cannot claim pending failure recovery or restart its Goal', async t => {
  const f = await heldWork(t);
  await f.control(f.work, 'pause');
  await f.good(base + '/leave', {});
  // Make a real journal entry due using the workflow clock. Keep the regular
  // host scheduler running so a missing account check would claim it.
  const { earlier } = f;
  const resumed = earlier.control(f.owner, f.session, 'resume', f.goal().revision);
  earlier.scheduleFailureRecovery(f.owner, f.session, resumed.revision, { kind: 'network' });
  assert.equal(f.service.failureRecoveryDue().length, 1);
  await delay(400);
  assert.equal(f.service.failureRecovery(f.owner, f.session)?.status, 'waiting');
  assert.equal(f.goal().status, 'interrupted');
  assert.equal(f.runs().length, 1);
});

test('cancelling an interrupted Goal retires its pending retry as well as its board row', async t => {
  const f = await heldWork(t);
  const paused = await f.control(f.work, 'pause');
  const resumed = f.service.control(f.owner, f.session, 'resume', f.goal().revision);
  f.service.scheduleFailureRecovery(f.owner, f.session, resumed.revision, { kind: 'network' });
  assert.equal(f.service.failureRecovery(f.owner, f.session)?.status, 'waiting');
  assert.equal((await f.control(paused, 'cancel')).state, 'stopped');
  assert.equal(f.goal().status, 'paused');
  assert.equal(f.service.failureRecovery(f.owner, f.session)?.status, 'cancelled');
  assert.equal(f.service.failureRecoveryDue().length, 0);
});
