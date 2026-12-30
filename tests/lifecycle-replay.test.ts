import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { Project, Schedule } from '../packages/shared/types.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { Account } from '../apps/agent/personal/account.ts';
import { resolveTarget } from '../apps/agent/personal/intent.ts';
import { fixture, board } from './helpers/task-board.ts';

test('adding historical rows is invisible to a live target and never redirects an old id', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-reuse-'));
  const store = new Store(join(dir, 'data', 'db.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const projects = new ProjectService(store, join(dir, 'data'));
  const owner = randomUUID(),
    account = new Account(store, owner, dir, 'http://localhost');
  const create = async (root: string, name: string) => {
    await mkdir(root, { recursive: true });
    const { grantId } = await projects.grant(owner, root, 'write');
    return projects.create(owner, { grantId, name, engine: '通用', description: '' });
  };
  const target = (rows: Project[], p: Project, text: string, fresh = false) =>
    resolveTarget(
      account,
      rows,
      {
        title: '整理文件',
        objective: '整理文件',
        intent: 'execute',
        destination: fresh ? 'new' : 'existing',
        projectName: p.name,
        projectId: fresh ? undefined : p.id,
        constraints: [],
        acceptance: [],
        dependsOn: [],
      },
      text,
    );
  let checks = 0;
  for (const patch of [{ status: 'archived' }, { access: 'revoked' }] as const)
    for (const sameName of [true, false])
      for (const sameDirectory of [true, false]) {
        const root = join(dir, 'case' + checks);
        const first = await create(root, '历史项目');
        const old = projects.patch(owner, first.id, patch);
        assert.ok(target([old], old, old.name, true).reservedId);
        const live = await create(
          sameDirectory ? root : root + '-new',
          sameName ? old.name : '新项目',
        );
        for (const rows of [
          [old, live],
          [live, old],
        ])
          for (const usePath of [true, false]) {
            const source = usePath ? live.root : live.name;
            const baseline = target([live], live, source);
            assert.equal(baseline.projectId, live.id);
            assert.deepEqual(target(rows, live, source), baseline);
            assert.throws(() => target(rows, old, usePath ? old.root : old.name), {
              statusCode: 409,
            });
            checks++;
          }
      }
  assert.equal(checks, 32);
  const a = await create(join(dir, 'unit'), '项目甲'),
    b = await create(join(dir, 'unit-new'), '项目乙');
  assert.equal(target([a, b], b, b.root).projectId, b.id);
  assert.throws(() => target([a, b], b, a.root + ' ' + b.root), { statusCode: 409 });
});

test('a paused schedule keeps its old project until an explicit move with a current revision', async (t) => {
  const { call, good, projectId, requests } = await fixture(t);
  const old = await good<Project>('/local/projects', { name: '旧项目' });
  const task = await good<Schedule>('/local/schedules', {
    name: '例行检查',
    prompt: 'BOARD_TASK',
    enabled: true,
    mode: 'ark',
    frequency: 'daily',
    time: '09:00',
    timezone: 'UTC',
    intervalMinutes: 60,
    projectId: old.id,
  });
  const path = '/local/schedules/' + task.id;
  await good('/local/projects/' + old.id, { status: 'archived' }, 'PATCH');
  const current = (await good<Schedule[]>('/local/schedules')).find((x) => x.id === task.id)!;
  assert.equal(current.enabled, false);
  const edited = await good<Schedule>(
    path,
    { name: '改名', expectedRevision: current.revision },
    'PATCH',
  );
  assert.equal(edited.projectId, old.id);
  assert.equal(edited.enabled, false);
  assert.equal((await call(path, { enabled: true }, 'PATCH')).statusCode, 409);
  assert.equal((await call(path, { projectId }, 'PATCH')).statusCode, 409);
  assert.equal(
    (await call(path, { projectId, expectedRevision: current.revision }, 'PATCH')).statusCode,
    409,
  );
  const moved = await good<Schedule>(
    path,
    { projectId, expectedRevision: edited.revision },
    'PATCH',
  );
  assert.equal(moved.projectId, projectId);
  assert.equal(moved.enabled, false);
  assert.equal(
    (await call(path, { name: 'stale', expectedRevision: edited.revision }, 'PATCH')).statusCode,
    409,
  );
  const actual = (await good<Schedule[]>('/local/schedules')).find((x) => x.id === task.id)!;
  assert.equal(actual.name, '改名');
  assert.equal(actual.projectId, projectId);
  const authorization = await good<unknown>('/local/authorization');
  assert.equal(
    (await call(path + '/authorize', { enabled: true, expectedRevision: edited.revision }))
      .statusCode,
    409,
  );
  assert.deepEqual(await good<unknown>('/local/authorization'), authorization);
  assert.equal((await call(path + '/run', { expectedRevision: edited.revision })).statusCode, 409);
  assert.equal(
    (await call(path, { enabled: true, expectedRevision: edited.revision }, 'PATCH')).statusCode,
    409,
  );
  assert.equal(requests.length, 0);
  const started = await good<{ session: { projectId: string } }>(path + '/run', {
    expectedRevision: moved.revision,
  });
  assert.equal(started.session.projectId, projectId);
});

test('archived bindings reject enqueue and resume, preserve the pending head across restart and dispatch once', async (t) => {
  const { call, good, projectId, sessionId, requests, restart, until } = await fixture(t);
  const lanes = '/local/board/lanes',
    session = '/local/sessions/' + sessionId;
  const batch = { tasks: [{ prompt: 'BOARD_ARCHIVE' }] };
  const lane = (await good(lanes, { name: '归档', projectId, sessionId, paused: true, ...batch }))
    .lanes[0];
  const path = lanes + '/' + lane.id;
  await good(session, { archived: true }, 'PATCH');
  await restart();
  const hidden = (await good(board(projectId))).lanes[0];
  assert.equal(hidden.unavailable, true);
  assert.match(hidden.waitingReason!, /归档/);
  assert.equal((await call(path + '/tasks', batch)).statusCode, 409);
  assert.equal((await call(path, { paused: false }, 'PATCH')).statusCode, 409);
  await good(session, { archived: false }, 'PATCH');
  const restored = (await good(board(projectId))).lanes[0];
  assert.equal(restored.unavailable, undefined);
  assert.equal(restored.paused, true);
  assert.deepEqual(restored.tasks, lane.tasks);
  await good(path, { paused: false }, 'PATCH');
  const done = await until((b) => b.stats.completed === 1);
  assert.equal(done.lanes[0].tasks[0].attempts, 1);
  assert.equal(requests.filter((r) => r.prompt === 'BOARD_ARCHIVE').length, 1);
  await good(session, { archived: true }, 'PATCH');
  assert.equal((await call(path + '/tasks', batch)).statusCode, 409);
  await good(session, { archived: false }, 'PATCH');
  assert.equal((await good(board(projectId))).stats.completed, 1);
});
