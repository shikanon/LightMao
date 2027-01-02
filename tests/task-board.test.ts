import assert from 'node:assert/strict';
import { Store } from '../packages/shared/store.ts';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BoardResult } from '../packages/shared/task-board.ts';
import { skillAvailable } from '../packages/shared/expert-teams.ts';
import { DEFAULT_AGENT_MODEL } from '../packages/shared/model-budget.ts';
import { GLM_5_4_MODEL_ID, KIMI_K3_1_PRO_MODEL_ID } from '../packages/shared/model-protocol.ts';
import type {
  CloudBootstrap,
  Project,
  Run,
  RunEvent,
  SessionView,
  WorkflowView,
} from '../packages/shared/types.ts';
import { board, fixture } from './helpers/task-board.ts';

const lanes = '/local/board/lanes';
const tasks = '/local/board/tasks';

test('board runs one task at a time in a session, in parallel across lanes and projects', async (t) => {
  const { api, capacity, headers, projectId, sessionId, requests, release, good, until, call } =
    await fixture(t);
  const cloud = (await api.app.inject({ url: '/api/bootstrap', headers })).json<CloudBootstrap>();
  const skill = cloud.skills.find((s) => skillAvailable(s, projectId, null));
  assert(skill);
  const other = await good<Project>('/local/projects', { name: 'Second project' });
  await good(lanes, {
    projectId,
    name: 'Existing',
    sessionId,
    tasks: [
      { prompt: 'BOARD_HOLD_A', skillIds: [skill.id], modelId: KIMI_K3_1_PRO_MODEL_ID },
      { prompt: 'BOARD_AFTER' },
    ],
  });
  await good(lanes, {
    projectId,
    name: 'New',
    tasks: [{ prompt: 'BOARD_HOLD_B', modelId: GLM_5_4_MODEL_ID }],
  });
  await good(lanes, { projectId: other.id, name: 'Other', tasks: [{ prompt: 'BOARD_HOLD_C' }] });
  const active = await until((b) => b.stats.running === 2 && requests.length >= 3);
  assert.equal((await call(tasks + '/' + active.lanes[0].tasks[0].id + '/result')).statusCode, 409);
  assert.equal(active.stats.pending, 1);
  assert.deepEqual(requests.map((r) => r.prompt).sort(), [
    'BOARD_HOLD_A',
    'BOARD_HOLD_B',
    'BOARD_HOLD_C',
  ]);
  assert.equal(requests.find((r) => r.prompt === 'BOARD_HOLD_A')?.model, KIMI_K3_1_PRO_MODEL_ID);
  assert.equal(requests.find((r) => r.prompt === 'BOARD_HOLD_B')?.model, GLM_5_4_MODEL_ID);
  assert.equal(requests.find((r) => r.prompt === 'BOARD_HOLD_C')?.model, DEFAULT_AGENT_MODEL);
  const account = (await api.app.inject({ url: '/api/bootstrap', headers })).json<CloudBootstrap>();
  assert.deepEqual(account.agentModelRouting, cloud.agentModelRouting);
  assert.equal(new Set(active.lanes.map((l) => l.sessionId)).size, 2);
  assert(active.lanes.every((l) => l.projectId === projectId));
  assert.equal((await good(board(other.id))).stats.running, 1);
  // All three gateway slots are held. Another lane must survive backpressure.
  await good(lanes, {
    projectId: other.id,
    name: 'Fourth',
    tasks: [{ prompt: 'BOARD_FOURTH' }],
  });
  const fourth = await until((b) => b.stats.running === 2 && capacity.waits > 0, other.id);
  assert.equal(fourth.stats.blocked, 0);
  assert.equal(requests.length, 3);
  release();
  const done = await until((b) => b.stats.completed === 3);
  const otherDone = await until((b) => b.stats.completed === 2, other.id);
  assert.equal(done.stats.todayCompleted, 3);
  assert.equal(done.stats.daily.at(-1)?.count, 3);
  assert(done.stats.averageDurationMs > 0);
  assert.equal(otherDone.stats.todayCompleted, 2);
  const [first, second] = done.lanes.find((l) => l.sessionId === sessionId)!.tasks;
  assert(first.startedAt && first.endedAt && second.startedAt && second.endedAt);
  assert(Date.parse(first.endedAt) <= Date.parse(second.startedAt));
  assert.notEqual(first.runId, second.runId);
  for (const task of [first, second]) {
    const run = await good<Run>('/local/runs/' + task.runId);
    assert.equal(run.status, 'completed');
    assert.equal(run.sessionId, sessionId);
    assert.equal(run.projectId, projectId);
    assert.equal(run.prompt, task.prompt);
    const result = await good<BoardResult>(tasks + '/' + task.id + '/result');
    assert.deepEqual(task.result, { runId: task.runId, fileCount: 0 });
    assert.equal(result.runId, task.runId);
    assert.ok(result.messageId);
    assert.equal(result.text, 'Result of ' + task.prompt);
    assert.deepEqual(result.files, []);
  }
  const events = await good<RunEvent[]>(`/local/runs/${first.runId}/events`);
  assert.deepEqual(events.find((e) => e.type === 'context.loaded')?.data.selectedSkills, [
    skill.id,
  ]);
  const after = requests.find((r) => r.prompt === 'BOARD_AFTER');
  assert.equal(after?.model, DEFAULT_AGENT_MODEL);
  assert.match(after.history, /Result of BOARD_HOLD_A/);
  assert.doesNotMatch(after.history, /BOARD_HOLD_[BC]/);
  assert.equal(requests.length, 5);
});

// Exercise the receipt and file lookup on every host, plus the native writer on macOS.
for (const native of process.platform === 'darwin' ? [false, true] : [false])
test(`completed file results survive restart and respect project and file scope (${native ? 'native' : 'receipt'})`, async (t) => {
  const path = '分镜表.md';
  const { api, project, headers, good, until, restart, requests, release, dir } = await fixture(t, native ? {
    name: 'write_file', args: { path, content: '# 分镜表' },
  } : undefined);
  const writer = await api.app.inject({
    method: 'PATCH', url: '/api/plugins/writer', headers, payload: { installed: true, enabled: true },
  });
  assert.equal(writer.statusCode, 200);
  await good(lanes, { projectId: project.id, name: '内容创作',
    tasks: [{ prompt: native ? 'BOARD_FILE 请创建分镜表.md，内容 # 分镜表' : 'BOARD_HOLD_FILE' }] });
  if (!native) {
    const running = await until(b => b.stats.running === 1 && requests.length > 0);
    const { sessionId, runId } = running.lanes[0].tasks[0];
    const { user } = (await api.app.inject({ url: '/api/bootstrap', headers })).json<CloudBootstrap>();
    await writeFile(join(project.root, path), '# 分镜表');
    const store = new Store(join(dir, 'local.sqlite'));
    try {
      store.put('tool-detail', user.id, {
        id: 'fixture-write', ownerId: user.id, projectId: project.id, sessionId, runId,
        name: 'write_file', toolCallId: 'fixture-write', state: 'completed', isError: false,
        at: new Date().toISOString(), argsSummary: JSON.stringify({ path }), summary: 'written',
      });
    } finally {
      store.close();
      release();
    }
  }
  const done = await until(b => !!(b.stats.completed || b.stats.blocked));
  const task = done.lanes[0].tasks[0];
  const absolute = join(project.root, path);
  assert.deepEqual(task.result, { runId: task.runId, firstFile: absolute, fileCount: 1 });
  await restart();
  const result = await good<BoardResult>(tasks + '/' + task.id + '/result');
  assert.deepEqual(result.files, [absolute]);
  const empty = await good<SessionView>('/local/sessions', { projectId: project.id });
  const recent = (id: string) => good<{ path?: string }>('/local/sessions/' + id + '/recent-result');
  assert.deepEqual(await recent(empty.id), { path: absolute });
  const specialized = await good<SessionView>('/local/sessions', {
    projectId: project.id, expertTeamChoice: 'content-creation',
  });
  assert.deepEqual(await recent(specialized.id), {});
  assert.deepEqual(await recent(task.sessionId), {});
  const other = await good<Project>('/local/projects', { name: 'Other project' });
  const unrelated = await good<SessionView>('/local/sessions', { projectId: other.id });
  assert.deepEqual(await recent(unrelated.id), {});
  await rm(join(project.root, path));
  assert.deepEqual(await recent(empty.id), {});
});

test('Goal holds its lane through review and continuation; stop targets the live round', async (t) => {
  const { projectId, sessionId, requests, release, good, until } = await fixture(t);
  const workflow = () => good<WorkflowView>('/local/sessions/' + sessionId + '/workflow');
  await good(lanes, {
    projectId,
    sessionId,
    name: 'Goal',
    tasks: [
      {
        prompt: 'BOARD_GOAL 请整理项目说明，保存为 report.md 并验证。',
        workMode: 'goal',
        modelId: KIMI_K3_1_PRO_MODEL_ID,
      },
      { prompt: 'BOARD_NEXT' },
    ],
  });
  // Goal review requires the native project isolation runner. On unsupported
  // hosts the queue must preserve the failed head and never dispatch its tail.
  if (process.platform !== 'darwin') {
    const blocked = await until((b) => b.stats.blocked === 1);
    const [goalTask, queued] = blocked.lanes[0].tasks;
    assert.equal(goalTask.status, 'blocked');
    assert.match(
      goalTask.error ?? '',
      process.platform === 'win32' ? /需要系统隔离的外部程序暂不可用/ : /隔离执行尚未开放/,
    );
    assert.equal(queued.status, 'pending');
    assert.equal(queued.attempts, 0);
    assert(!requests.some((r) => r.prompt === 'BOARD_NEXT'));
    return;
  }
  const reviewing = await until(() => requests.length >= 2);
  const [task, next] = reviewing.lanes[0].tasks;
  const first = await good<Run>('/local/runs/' + task.runId);
  assert.equal(first.status, 'completed');
  assert.equal((await workflow()).goal?.status, 'reviewing');
  assert.equal(task.status, 'running');
  assert.equal(next.status, 'pending');
  release();
  const continued = await until(() => requests.length >= 3);
  const { goal } = await workflow();
  assert(goal?.currentRunId);
  assert.equal(goal.status, 'active');
  assert.equal(goal.id, first.goalId);
  assert.notEqual(goal.currentRunId, first.id);
  assert.equal((await good<Run>('/local/runs/' + goal.currentRunId)).status, 'running');
  assert.equal(continued.stats.completed, 0);
  assert.equal(continued.stats.running, 1);
  assert.equal(continued.stats.pending, 1);
  assert(requests.every((r) => r.model === KIMI_K3_1_PRO_MODEL_ID));
  await good(tasks + '/' + task.id, { action: 'stop' }, 'PATCH');
  const stopped = await until((b) => b.stats.blocked === 1);
  assert.equal(stopped.stats.pending, 1);
  const paused = (await workflow()).goal;
  assert(paused && paused.status === 'paused');
  assert.equal((await good<Run>('/local/runs/' + goal.currentRunId)).status, 'cancelled');
  assert(!requests.some((r) => r.prompt === 'BOARD_NEXT'));
  await good('/local/sessions/' + sessionId + '/goal/control', {
    action: 'resume',
    revision: paused.revision,
  });
  const resumed = await until((b) => b.stats.running === 1);
  assert.equal(resumed.lanes[0].tasks[0].id, task.id);
  assert(!resumed.lanes[0].tasks[0].endedAt);
  assert(!resumed.lanes[0].tasks[0].error);
  assert.equal(resumed.stats.pending, 1);
});

test('failure and cancellation block later tasks until retry or explicit removal', async (t) => {
  const { projectId, requests, good, until } = await fixture(t);
  await good(lanes, {
    projectId,
    name: 'Recovery',
    tasks: [
      { prompt: 'BOARD_FAIL', workMode: 'plan' },
      { prompt: 'BOARD_HOLD_STOP' },
      { prompt: 'BOARD_LAST' },
    ],
  });
  const failed = await until((b) => b.stats.blocked === 1);
  const [first, second] = failed.lanes[0].tasks;
  assert(first.error && first.endedAt);
  const run = await good<Run>('/local/runs/' + first.runId);
  assert.equal(run.status, 'failed');
  assert.equal(run.workMode, 'plan');
  assert.equal(failed.stats.pending, 2);
  assert.equal(failed.stats.completed, 0);
  assert.deepEqual(
    requests.map((r) => r.prompt),
    ['BOARD_FAIL'],
  );
  await good(
    tasks + '/' + first.id,
    { action: 'edit', task: { prompt: 'BOARD_FIXED', workMode: 'act' } },
    'PATCH',
  );
  await good(tasks + '/' + first.id, { action: 'retry' }, 'PATCH');
  const restarted = await until(
    (b) => b.stats.completed === 1 && requests.at(-1)?.prompt === 'BOARD_HOLD_STOP',
  );
  const fixed = restarted.lanes[0].tasks[0];
  assert.equal(fixed.attempts, 2);
  assert.notEqual(fixed.runId, first.runId);
  assert.equal((await good<Run>('/local/runs/' + fixed.runId)).workMode, 'act');
  await good(tasks + '/' + second.id, { action: 'stop' }, 'PATCH');
  const stopped = await until((b) => b.stats.blocked === 1);
  assert.equal(stopped.stats.pending, 1);
  assert(!requests.some((r) => r.prompt === 'BOARD_LAST'));
  await good(tasks + '/' + second.id, undefined, 'DELETE');
  const done = await until((b) => b.stats.completed === 2);
  assert.equal(done.stats.blocked, 0);
  assert.equal(requests.at(-1)?.prompt, 'BOARD_LAST');
});

test('a lane waits for chat, and a restart cannot replay an interrupted task or advance past it', async (t) => {
  const { projectId, sessionId, requests, release, good, until, restart } = await fixture(t);
  await good<Run>('/local/sessions/' + sessionId + '/runs', {
    prompt: 'BOARD_HOLD_CHAT',
    mode: 'ark',
  });
  await until(() => requests.length > 0);
  await good(lanes, {
    projectId,
    sessionId,
    name: 'In progress',
    tasks: [{ prompt: 'BOARD_HOLD_INTERRUPTED' }, { prompt: 'BOARD_NEXT' }],
  });
  const waiting = await until((b) => Boolean(b.lanes[0]?.waitingReason));
  assert.equal(waiting.stats.pending, 2);
  assert.equal(requests.length, 1);
  release();
  const active = await until((b) => b.stats.running === 1 && requests.length === 2);
  assert.equal(requests[1].prompt, 'BOARD_HOLD_INTERRUPTED');
  assert.match(requests[1].history, /Result of BOARD_HOLD_CHAT/);
  await restart();
  const recovered = await until((b) => b.stats.blocked === 1);
  const interrupted = recovered.lanes[0].tasks[0];
  assert.equal(interrupted.runId, active.lanes[0].tasks[0].runId);
  assert.equal(recovered.stats.pending, 1);
  assert.equal(requests.length, 2);
  await good(tasks + '/' + interrupted.id, undefined, 'DELETE');
  await until((b) => b.stats.completed === 1);
  assert.deepEqual(
    requests.map((r) => r.prompt),
    ['BOARD_HOLD_CHAT', 'BOARD_HOLD_INTERRUPTED', 'BOARD_NEXT'],
  );
});

test('paused queue validates ownership and batches, persists edits, and preserves its session on removal', async (t) => {
  const { api, projectId, sessionId, requests, call, good, until, restart } = await fixture(t);
  const other = await good<Project>('/local/projects', { name: 'Unrelated' });
  const input = { projectId, sessionId, name: 'Draft', paused: true };
  assert.equal((await call(lanes, { ...input, projectId: other.id })).statusCode, 400);
  const lane = (await good(lanes, input)).lanes[0];
  const path = lanes + '/' + lane.id;
  assert.equal((await call(lanes, input)).statusCode, 409);
  assert.equal((await call(lanes, { name: 'No project' })).statusCode, 400);
  assert.equal(
    (await call(path + '/tasks', { tasks: [{ prompt: 'BOARD_PARTIAL' }, { prompt: ' ' }] }))
      .statusCode,
    400,
  );
  assert.deepEqual((await good(board(projectId))).lanes[0].tasks, []);
  const batch = await good(path + '/tasks', {
    tasks: [{ prompt: 'BOARD_FIRST' }, { prompt: 'BOARD_SECOND' }, { prompt: 'BOARD_DELETE' }],
  });
  const [one, two, three] = batch.lanes[0].tasks;
  assert.equal((await call(path, undefined, 'DELETE')).statusCode, 409);
  const user = await api.app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { name: 'Other', email: 'board-other@example.test', password: 'board-fixture-2026' },
  });
  const { token } = user.json<{ token: string }>();
  assert(token);
  for (const response of [
    await call(board(projectId), undefined, undefined, token),
    await call(path + '/tasks', { tasks: [{ prompt: 'BOARD_OTHER' }] }, 'POST', token),
    await call(tasks + '/' + one.id, undefined, 'DELETE', token),
    await call(path, { paused: false }, 'PATCH', token),
  ])
    assert([403, 404].includes(response.statusCode), response.body);
  await good(tasks + '/' + two.id, { action: 'up' }, 'PATCH');
  await good(tasks + '/' + three.id, undefined, 'DELETE');
  await good(path, { name: 'Ready' }, 'PATCH');
  await restart();
  const restored = (await good(board(projectId))).lanes[0];
  assert.equal(restored.name, 'Ready');
  assert.equal(restored.paused, true);
  assert.deepEqual(
    restored.tasks.map((task) => task.id),
    [two.id, one.id],
  );
  assert.equal(requests.length, 0);
  await good(path, { paused: false }, 'PATCH');
  await until((b) => b.stats.completed === 2);
  assert.deepEqual(
    requests.map((r) => r.prompt),
    ['BOARD_SECOND', 'BOARD_FIRST'],
  );
  assert.deepEqual((await good(path, undefined, 'DELETE')).lanes, []);
  assert.equal((await good<SessionView>('/local/sessions/' + sessionId)).messages.length, 4);
});

test('completed goal returns all its rounds and only surviving verified files', async (t) => {
  const { api, projectId, headers, good, dir } = await fixture(t);
  const { user } = (await api.app.inject({ url: '/api/bootstrap', headers })).json<CloudBootstrap>();
  const { lanes: [lane] } = await good(lanes, {
    projectId, name: '多轮交付', paused: true, tasks: [{ prompt: '整合材料', workMode: 'goal' }],
  });
  const { sessionId } = lane;
  const task = lane.tasks[0];
  const scope = { projectId, sessionId, goalId: 'goal-receipt' };
  const store = new Store(join(dir, 'local.sqlite'));
  try {
    const first = { ...scope, id: 'start', status: 'completed', outputPaths: ['命令.xlsx', '旧图.png'] };
    store.put('run', user.id, { ...first, id: 'before', outputPaths: ['before.md'] });
    store.put('run', user.id, first);
    for (const field of ['projectId', 'sessionId', 'goalId'])
      store.put('run', user.id, { ...first, id: field, [field]: 'other', outputPaths: [field + '.md'] });
    store.put('run', 'other', { ...first, id: 'foreign', outputPaths: ['foreign.md'] });
    store.put('run', user.id, { ...first, id: 'middle', outputPaths: ['命令.xlsx', '../bad.md'] });
    store.put('run', user.id, { ...scope, id: 'last', status: 'completed', mode: 'ark', text: '交付完成' });
    store.put('run', user.id, { ...first, id: 'later', outputPaths: ['later.md'] });
    store.put('run', user.id, first);
    for (const [runId, name, path] of [
      ['start', 'write_file', '初稿.md'], ['middle', 'import_generated_asset', '图.png'],
      ['middle', 'import_reference_frame', '帧.jpg'], ['middle', 'export_video_clip', '片段.mp4'],
      ['last', 'delete_file', '旧图.png'], ['last', 'delete_file', '初稿.md'],
    ]) {
      store.put('tool-detail', user.id, {
        ...scope, id: name + path, ownerId: user.id, runId, name, toolCallId: name + path,
        state: 'completed', isError: false, at: new Date().toISOString(), argsSummary: JSON.stringify({ path }),
      });
    }
    const proof = {
      kind: 'file', ref: '检查表.json', sha256: 'a'.repeat(64), verifiedAt: new Date().toISOString(), runId: 'last',
    };
    store.put('agent-goal', user.id, {
      ...scope, id: scope.goalId, status: 'completed', lastRunId: 'last', contractHash: 'contract',
      completion: { contractHash: 'contract', at: new Date().toISOString() },
      evidence: [proof, { ...proof, ref: '待核实.md', verifiedAt: undefined },
        { ...proof, ref: '其他轮.md', runId: 'later' }, { ...proof, ref: '本地.md', goalReport: 'local' }],
    });
    store.put('board-lane', user.id, {
      ...lane, ownerId: user.id, tasks: [{ ...task, status: 'running', runId: first.id }],
    });
  } finally {
    store.close();
  }
  const settled = (await good(board(projectId))).lanes[0].tasks[0];
  assert.equal(settled.status, 'completed');
  const result = await good<BoardResult>(tasks + '/' + task.id + '/result');
  assert.equal(result.text, '交付完成');
  assert.deepEqual(result.runIds, ['start', 'middle', 'last']);
  assert.deepEqual(result.files.sort(), ['检查表.json', '命令.xlsx', '图.png', '帧.jpg', '片段.mp4'].sort());
  assert.deepEqual(settled.result, { runId: 'last', firstFile: '检查表.json', fileCount: 5 });
});
