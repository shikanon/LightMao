import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { join, sep } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { Account, type Work } from '../apps/agent/personal/account.ts';
import { view } from '../apps/agent/personal/work.ts';
import { personalDisplayText } from '../apps/agent/personal/display.ts';
import { heldGoalSnapshot, fixture, board } from './helpers/task-board.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import type {
  PersonalSnapshot as Snapshot,
  PersonalSettings,
  PersonalInput,
  PersonalMessage,
  WorkAction,
  PersonalWorkView,
  PersonalSidebarActivity,
  PersonalSidebarFile,
  PersonalSidebarPage,
} from '../packages/shared/personal-agent.ts';
import type { SessionView, LocalBootstrap, Project } from '../packages/shared/types.ts';

const base = '/local/personal';
const assignment = (projectName: string, extra: object = {}) => ({
  intent: 'execute',
  title: '生成一份说明',
  objective: '完成说明文件',
  constraints: ['保持已有内容'],
  acceptance: ['可打开说明文件'],
  projectName,
  ...extra,
});
const plan = (...items: object[]) => ({ kind: 'plan', items, confirm: false });
const approvedPlan = (...items: object[]) => ({ ...plan(...items), confirm: true });
const request = (text: string): PersonalInput => ({
  requestId: randomUUID(),
  text,
  attachmentIds: [],
});
const reply = { kind: 'reply', text: '先从你最关心的事情开始。' };
const file = { name: 'write_file', args: { path: '说明.md', content: '# 委托交付' } };

test('only expose the currently bound failed attempt to the personal assistant', () => {
  const binding = { projectId: 'project', sessionId: 'session', taskId: 'task', laneId: 'lane', runId: 'latest' };
  const work: Work = {
    ...assignment('项目'), intent: 'execute', sourceIds: [], instructions: '', assets: [],
    projectId: binding.projectId, sessionId: binding.sessionId, id: 'work', requestId: 'request',
    planId: 'plan', revision: 2, version: 1, createdAt: '', updatedAt: '', state: 'blocked',
    previous: [{ ...binding, runId: 'prior' }], binding,
  };
  assert.equal(view(work).blockedRunId, 'latest');
  assert.equal(view({ ...work, binding: undefined }).blockedRunId, undefined);
  assert.equal(view({ ...work, projectId: 'different' }).blockedRunId, undefined);
  assert.equal(view({ ...work, sessionId: 'different' }).blockedRunId, undefined);
  assert.equal(view({ ...work, state: 'reported' }).blockedRunId, undefined);
  assert.equal(view({ ...work, state: 'running' }).blockedRunId, undefined);
});

// Linux lacks the native launcher. Run the built worker only for this fixed
// fixture so authorization, file writes and mutation receipts stay real.
function useFixtureWriter(t: TestContext, dir: string) {
  const worker = join(import.meta.dirname, '../dist/runtime/file-worker.cjs');
  t.mock.method(IsolatedExecutor.prototype, 'ready', async function (this: IsolatedExecutor) {
    assert.equal(this.dataDir, dir);
    return { ...this.status, available: true };
  });
  t.mock.method(
    IsolatedExecutor.prototype,
    'runJSON',
    async function (...params: Parameters<IsolatedExecutor['runJSON']>) {
      const [, , { root, writable }, input, signal] = params;
      signal?.throwIfAborted();
      assert.ok(root.startsWith(dir + sep));
      const { operation } = input as { operation: string };
      if (writable) assert.equal(operation, 'write_file');
      else assert.ok(operation === 'read_text_bases' || operation === 'hash_file');
      const path = file.args.path;
      const readArgs = operation === 'hash_file' ? { path } : { paths: [path] };
      assert.deepEqual(input, {
        root,
        operation,
        args: writable ? file.args : readArgs,
        expectedVersion: writable ? null : undefined,
        reuse: undefined,
      });
      return JSON.parse(
        execFileSync(process.execPath, [worker], {
          cwd: root,
          env: {},
          input: JSON.stringify(input),
          encoding: 'utf8',
          timeout: 8000,
        }),
      );
    },
  );
}

async function setup(t: TestContext, tool?: { name: string; args: object }) {
  let answer: unknown = reply;
  const prompts: string[] = [];
  const f = await fixture(t, tool, true, (body) => {
    prompts.push(JSON.stringify(body.messages));
    return Array.isArray(answer) ? answer.shift() : answer;
  });
  if (process.platform === 'linux' && tool === file) useFixtureWriter(t, f.dir);
  const state = () => f.good<Snapshot>(base);
  const bootstrap = () => f.good<LocalBootstrap>('/local/bootstrap');
  const control = (work: PersonalWorkView, action: WorkAction) =>
    f.good<Snapshot>(base + '/control', { id: work.id, version: work.version, action });
  const ack = (m: PersonalMessage) => ({ id: m.id, digest: m.planDigest, windowId: randomUUID() });
  const show = (m: PersonalMessage) => f.good<Snapshot>(base + '/presented', ack(m));
  const until = async (check: (s: Snapshot) => boolean) => {
    const deadline = Date.now() + 14000;
    for (;;) {
      const s = await state();
      if (check(s)) return s;
      if (Date.now() > deadline)
        assert.fail('Timeout ' + JSON.stringify([s.messages.slice(-2), s.works]));
      await wait(35);
    }
  };
  const submit = async (input: ReturnType<typeof request> | string, output?: unknown) => {
    answer = output ?? reply;
    await f.good(base + '/messages', typeof input === 'string' ? request(input) : input);
    return until((s) => !s.turn);
  };
  return { ...f, prompts, state, untilPersonal: until, submit, ack, show, control, bootstrap };
}

test('single global conversation does not create a project for a discussion, proposal waits for presentation, idempotent receipt dispatches a real session', async (t) => {
  const f = await setup(t, file);
  assert.equal((await f.state()).messages.length, 0);
  const projects = (await f.bootstrap()).projects;
  const chat = await f.submit('你好');
  assert.equal(chat.messages.at(-1)?.text, reply.text, JSON.stringify(chat.messages.at(-1)));
  const bad = await f.submit(
    '先给我一个方案，不要执行。',
    plan(assignment('空白文稿', { intent: 'discuss' })),
  );
  assert.equal(bad.works.length, 0);
  const input = request('帮我新建空白文稿项目，写一份说明.md。BOARD_CREATE');
  const proposal = await f.submit(input, plan(assignment('空白文稿')));
  assert.equal(proposal.works[0]?.state, 'planned', JSON.stringify(proposal.messages.slice(-2)));
  assert.equal((await f.bootstrap()).projects.length, projects.length);
  const message = proposal.messages.at(-1)!;
  assert.equal(message.kind, 'plan');
  const activity = () =>
    f.good<PersonalSidebarPage<PersonalSidebarActivity>>(base + '/sidebar?tab=activity');
  const prepared = await activity();
  assert.equal(prepared.items[0].messageId, message.id);
  assert.equal(prepared.items[0].state, 'planned');
  assert.equal(prepared.items[0].sessionId, undefined);
  assert.equal((await f.state()).works[0].state, 'planned', 'listing must not present a plan');
  const duplicate = await f.good<Snapshot>(base + '/messages', input);
  assert.equal(duplicate.next, proposal.next);
  assert.equal((await f.call(base + '/messages', { ...input, text: '其他请求' })).statusCode, 409);
  assert.equal(
    (await f.call(base + '/presented', { ...f.ack(message), digest: '0'.repeat(64) })).statusCode,
    409,
  );
  await f.restart();
  await f.bootstrap();
  assert.equal((await f.state()).works[0].state, 'planned');
  await Promise.all([f.show(message), f.show(message)]);
  const outcome = await f.untilPersonal((s) =>
    ['review', 'reported', 'completed', 'blocked'].includes(s.works[0].state),
  );
  const work = outcome.works[0];
  assert.equal(work.state, 'reported', JSON.stringify(outcome.messages.slice(-3)));
  assert.equal(outcome.pending, 0);
  assert.deepEqual(work.allowed, []);
  const created = (await f.bootstrap()).projects.filter((p) => p.name === '空白文稿');
  assert.equal(created.length, 1);
  assert.equal(await readFile(join(created[0].root, '说明.md'), 'utf8'), '# 委托交付');
  const lane = await f.good(board(created[0].id));
  assert.equal(lane.lanes.length, 1);
  assert.equal(lane.lanes[0].tasks.length, 1);
  const session = await f.good<SessionView>('/local/sessions/' + work.sessionId);
  assert.equal(session.messages[0].origin, 'personal-delegation');
  assert.equal(session.messages[0].text, input.text);
  assert.ok(f.requests.some((r) => r.history.includes('个人助手交接')));
  assert.ok(!f.requests.some((r) => r.history.includes('明确确认了本版开工计划')));
  assert.equal(outcome.messages.filter((m) => m.kind === 'result').length, 1);
  await f.restart();
  await f.bootstrap();
  const after = await f.show(message);
  assert.equal(after.messages.filter((m) => m.kind === 'result').length, 1);
  assert.equal(after.works[0].sessionId, work.sessionId);
  const receipt = after.messages.find((m) => m.kind === 'result')!;
  assert.equal(receipt.delivery?.runId, session.messages.at(-1)?.runId);
  const done = await activity();
  assert.deepEqual(done.items.map((w) => [w.state, w.messageId, w.sessionId]), [
    ['reported', receipt.id, work.sessionId],
  ]);
  const response = await f.call(base + '/sidebar?tab=files&limit=1');
  assert.equal(response.headers['cache-control'], 'no-store');
  const page = response.json<PersonalSidebarPage<PersonalSidebarFile>>();
  assert.equal(page.nextOffset, undefined);
  assert.deepEqual(page.items.map((entry) => [entry.path, entry.messageId, entry.runId]), [
    [join(created[0].root,'说明.md'), receipt.id, receipt.delivery?.runId],
  ]);
  assert.equal((await f.call(base + '/sidebar?tab=files&offset=-1')).statusCode, 400);
  assert.equal((await f.call(base + '/sidebar?tab=other')).statusCode, 400);
});

test('after a quota error the planner and delegated session receive the original user link', async (t) => {
  const f = await setup(t);
  const owner = f.api.store.list<{ id: string }>('user', 'system').find((u) =>
    f.api.store.list('billing-grant', u.id).length,
  )!.id;
  const [credit] = f.api.store.list<{ id: string }>('billing-grant', owner);
  f.api.store.put('billing-grant', owner, { ...credit, remaining: 0 });
  const link = 'https://huggingface.co/sand-ai/MAGI-2';
  const original = '在「' + f.project.name + '」介绍视频生成模型：\n' + link;
  const failed = await f.submit(original);
  assert.equal(failed.messages.at(-1)?.kind, 'error');
  assert.match(failed.messages.at(-1)!.text, /猫粮已用完/);
  assert.equal(failed.works.length, 0);
  assert.equal(f.prompts.length, 0);
  f.api.store.put('billing-grant', owner, credit);
  await f.restart();
  await f.bootstrap();
  const proposed = plan(assignment(f.project.name));
  const state = await f.submit('继续', [proposed, { ...proposed, retryOf: failed.messages[0].seq }]);
  assert.equal(f.prompts.length, 2);
  for (const prompt of f.prompts) {
    assert.ok(prompt.includes(link));
    assert.doesNotMatch(prompt, /<url removed>|猫粮已用完/);
  }
  const receipt = state.messages.at(-1)!;
  assert.equal(receipt.kind, 'plan', receipt.text);
  assert.ok(receipt.text.includes(link));
  await f.show(receipt);
  const done = await f.untilPersonal((s) => s.works[0].state === 'reported');
  const session = await f.good<SessionView>('/local/sessions/' + done.works[0].sessionId);
  assert.equal(session.messages[0].text, original + '\n\n用户补充\n继续');
});

test('plain replies need no acceptance and never claim verified execution', async (t) => {
  const f = await setup(t);
  const initial = await f.submit(
    '请在「' + f.project.name + '」整理说明。',
    plan(assignment(f.project.name)),
  );
  await f.show(initial.messages.at(-1)!);
  const done = await f.untilPersonal(s => s.messages.some(m => m.kind === 'result'));
  const [work] = done.works;
  assert.equal(work.state, 'reported');
  assert.equal(done.pending, 0);
  assert.deepEqual(work.allowed, []);
  assert.match(work.detail!, /未记录到实际执行/);
  assert.equal((await f.call(base + '/control', {
    id: work.id, version: work.version, action: 'accept',
  })).statusCode, 409);
  // Before this change, a plain text reply created a review gate. Reopen
  // such a database and verify that no acceptance or new run is recorded.
  const { Store } = await import('../packages/shared/store.ts');
  const store = new Store(join(f.dir, 'local.sqlite'));
  try {
    const changes = store.db.prepare(
      "UPDATE records SET data=json_set(data,'$.state','review') WHERE kind='personal-work' AND id=?",
    ).run(work.id);
    assert.equal(changes.changes, 1);
  } finally {
    store.close();
  }
  await f.restart();
  await f.bootstrap();
  const restored = await f.state();
  assert.equal(restored.pending, 0);
  assert.equal(restored.works[0].state, 'reported');
  assert.equal(restored.next, done.next);
  assert.equal(restored.works[0].sessionId, work.sessionId);
});

test('explicit approval must be newer than the displayed plan and cannot be repeated', async (t) => {
  const f = await setup(t);
  const prompt = '请给「' + f.project.name + '」增加导出功能，等我确认后再开始，交付后由我验收。';
  const state = await f.submit(prompt, approvedPlan(assignment(f.project.name, { review: true })));
  const work = state.works[0];
  assert.equal(work?.state, 'planned', JSON.stringify(state.messages.at(-1)));
  assert.equal(
    (await f.call(base + '/control', { id: work.id, version: work.version, action: 'confirm' }))
      .statusCode,
    409,
  );
  const shown = await f.show(state.messages.at(-1)!);
  assert.equal(shown.works[0].state, 'confirm');
  assert.equal(shown.works[0].sessionId, undefined);
  const confirm = shown.works[0];
  await f.control(confirm, 'confirm');
  assert.equal(
    (
      await f.call(base + '/control', {
        id: confirm.id,
        version: confirm.version,
        action: 'confirm',
      })
    ).statusCode,
    409,
  );
  const end = await f.untilPersonal((s) =>
    ['review', 'completed', 'blocked'].includes(s.works[0].state),
  );
  assert.equal(end.works[0].projectId, f.projectId);
  assert.notEqual(end.works[0].sessionId, f.sessionId);
  assert.equal(end.works[0].state, 'review', end.works[0].detail);
  const session = await f.good<SessionView>('/local/sessions/' + end.works[0].sessionId);
  assert.equal(session.messages[0].text, prompt);
  const dispatch = f.requests.find((r) => r.history.includes('个人助手交接'));
  assert.ok(dispatch);
  assert.match(dispatch.history, /明确确认了本版开工计划/);
  assert.match(dispatch.history, /不能替代对具体内容/);
  await f.restart();
  await f.bootstrap();
  assert.equal((await f.state()).works[0].state, 'review');
  const accepted = await f.control(end.works[0], 'accept');
  assert.equal(accepted.works[0].state, 'completed');
});

test('global soul survives restart and rejects stale editor changes, project soul never overrides it', async (t) => {
  const f = await setup(t);
  const read = () => f.good<PersonalSettings>(base + '/settings');
  const initial = await read();
  assert.equal(initial.preferences.history, false);
  assert.equal(initial.preferences.snapshots, false);
  assert.equal(initial.preferences.shareSummaries, false);
  assert.equal(initial.soul.path.startsWith(f.project.root + '/'), false);
  const { revision, fingerprint } = initial.soul;
  const update = { action: 'write', revision, fingerprint, content: '我喜欢短句。PERSONAL_VOICE' };
  await f.good(base + '/settings/soul', update);
  assert.equal((await f.call(base + '/settings/soul', update)).statusCode, 409);
  await writeFile(join(f.project.root, 'soul.md'), 'PROJECT_VOICE');
  await f.restart();
  await f.bootstrap();
  await f.submit('在吗');
  assert.match(f.prompts.at(-1)!, /PERSONAL_VOICE/);
  assert.doesNotMatch(f.prompts.at(-1)!, /PROJECT_VOICE/);
  await writeFile(initial.soul.path, 'EXTERNAL_VOICE');
  const changed = await read();
  assert.match(changed.soul.external!, /EXTERNAL_VOICE/);
  await f.submit('打个招呼');
  assert.doesNotMatch(f.prompts.at(-1)!, /EXTERNAL_VOICE/);
  await f.good(base + '/settings/soul', {
    action: 'adopt',
    revision: changed.soul.revision,
    fingerprint: changed.soul.fingerprint,
  });
  const adopted = await read();
  assert.match(adopted.soul.content, /EXTERNAL_VOICE/);
  await f.good(base + '/settings/soul', {
    action: 'undo',
    revision: adopted.soul.revision,
    fingerprint: adopted.soul.fingerprint,
  });
  assert.match((await read()).soul.content, /PERSONAL_VOICE/);
});

test('host rejects authority expansion and unsupported shared cost limits, control phrases are not feature names', async (t) => {
  const f = await setup(t);
  const noCharge = await f.submit('三个项目总共最多花 10 元，请安排测试。', {
    kind: 'unsupported',
    reason: 'budget',
  });
  assert.match(noCharge.messages.at(-1)!.text, /硬上限/);
  assert.equal(f.prompts.length, 1);
  const wrong = await f.submit(
    '为我新建月报项目，整理报告，禁止发布。',
    plan(assignment('月报', { objective: '整理后自动发布', externalActions: ['自动发布'] })),
  );
  assert.match(wrong.messages.at(-1)!.text, /没有要求/);
  const no = await f.submit(
    '我想练习开场，别替我写',
    plan(assignment('开场', { intent: 'discuss' })),
  );
  assert.equal(no.works.length, 0);
  const works = await f.submit(
    '帮我在「' + f.project.name + '」开发暂停按钮。',
    plan(assignment(f.project.name)),
  );
  assert.equal(works.works[0]?.state, 'planned');
  await f.control(works.works[0], 'cancel');
  const after = await f.show(works.messages.at(-1)!);
  assert.equal(after.works[0].state, 'stopped');
  assert.equal((await f.good(board(f.projectId))).lanes.length, 0);
});

test('pause during an active run, resume only with a fresh plan and transfer the original session', async (t) => {
  const f = await setup(t);
  const original = await f.submit(
    '请在「' + f.project.name + '」整理分析报告 BOARD_HOLD_REPORT',
    plan(assignment(f.project.name)),
  );
  const queued = await f.show(original.messages.at(-1)!);
  const work = queued.works[0];
  const live = (await f.untilPersonal((s) => s.works[0].state === 'running')).works[0];
  const originalLane = (await f.good(board(f.projectId))).lanes[0];
  assert.equal(originalLane.personalWorkId, live.id);
  assert.equal(
    (await f.call('/local/board/lanes/' + originalLane.id, { paused: true }, 'PATCH')).statusCode,
    409,
  );
  const wrong = await f.submit('暂停隔壁项目');
  assert.equal(wrong.works[0].state, 'running');
  const paused = await f.control(live, 'pause');
  assert.equal(paused.works[0].state, 'paused');
  const resuming = await f.control(paused.works[0], 'resume');
  assert.equal(resuming.works[0].state, 'planned');
  assert.equal(resuming.works[0].revision, 2);
  const stale = await f.show(original.messages.at(-1)!);
  assert.equal(stale.works[0].state, 'planned');
  await f.show(resuming.messages.at(-1)!);
  const resumed = (await f.untilPersonal((s) => s.works[0].state === 'running')).works[0];
  assert.equal(resumed.sessionId, work.sessionId);
  const taken = await f.control(resumed, 'takeover');
  assert.equal(taken.works[0].state, 'taken');
  assert.deepEqual((await f.bootstrap()).assistant?.sessions, []);
  assert.equal((await f.good(board(f.projectId))).lanes[0].personalWorkId, undefined);
  assert.equal(
    (await f.call(base + '/control', { id: live.id, version: live.version, action: 'cancel' }))
      .statusCode,
    409,
  );
  f.release();
});

test('a held choice is answered once in the global conversation and the actual run continues', async (t) => {
  const f = await setup(t, {
    name: 'request_user_choice',
    args: { question: '用哪一个版本？', options: ['初稿', '修订稿'] },
  });
  const initial = await f.submit(
    '在「' + f.project.name + '」帮我确定采用哪一版，需要选择就问我。',
    plan(assignment(f.project.name)),
  );
  await f.show(initial.messages.at(-1)!);
  const waiting = await f.untilPersonal((s) =>
    ['review', 'blocked', 'decision'].includes(s.works[0].state),
  );
  const task = waiting.works[0];
  assert.equal(task.state, 'decision', JSON.stringify(waiting.messages.at(-1)));
  const body = { id: task.id, version: task.version, answer: { id: task.decision!.id, index: 1 } };
  assert.equal(
    (await f.call(base + '/answer', { ...body, answer: { id: randomUUID(), index: 1 } }))
      .statusCode,
    409,
  );
  await f.good(base + '/answer', body);
  assert.equal((await f.call(base + '/answer', body)).statusCode, 409);
  const result = await f.untilPersonal((s) => s.messages.some((m) => m.kind === 'result'));
  assert.equal(result.messages.filter((m) => m.kind === 'question').length, 1);
});

test('model cannot turn a read-only research delegation into a write', async (t) => {
  const f = await setup(t, file);
  const s = await f.submit(
    '请在「' + f.project.name + '」只调研，不要修改文件。BOARD_READ',
    plan(assignment(f.project.name, { intent: 'research' })),
  );
  assert.match(s.messages.at(-1)!.text, /只读调研/);
  const status = await f.show(s.messages.at(-1)!);
  assert.notEqual(status.works[0].state, 'confirm');
  const end = await f.untilPersonal((state) =>
    ['reported', 'blocked'].includes(state.works[0].state),
  );
  assert.ok(end.works[0].sessionId);
  await assert.rejects(readFile(join(f.project.root, '说明.md')), { code: 'ENOENT' });
  assert.ok(f.requests.some((r) => r.history.includes('本次仅限只读调研')));
});

test('two independent branches have separate user prompts and explicit stop names override the most recent status', async (t) => {
  const f = await setup(t);
  const a = '请在「' + f.project.name + '」整理甲的报告 BOARD_HOLD_ALPHA',
    b = '新建深海项目并整理乙的提纲 BOARD_HOLD_BETA';
  const s = await f.submit(
    a + '\n' + b,
    plan(
      assignment(f.project.name, { source: a }),
      assignment('深海', { source: b, title: '整理乙的提纲' }),
    ),
  );
  assert.equal(s.works.length, 2, JSON.stringify(s.messages.at(-1)));
  await f.show(s.messages.at(-1)!);
  const active = await f.untilPersonal((s) => s.works.every((w) => w.state === 'running'));
  for (const work of active.works) {
    const session = await f.good<SessionView>('/local/sessions/' + work.sessionId);
    assert.equal(session.messages[0].text, work.projectName === '深海' ? b : a);
  }
  const untouched = await f.submit('请统计全部已取消的订单');
  assert.equal(untouched.messages.at(-1)?.text, reply.text);
  assert(untouched.works.every((w) => w.state === 'running'));
  const staleControl = await f.submit('请统计全部已取消的订单', {
    kind: 'control',
    action: 'cancel',
    workId: active.works[0].id,
    quote: '取消',
  });
  assert(staleControl.works.every((w) => w.state === 'running'));
  const status = await f.submit('进度', { kind: 'progress' });
  assert.equal(status.messages.at(-1)?.workIds?.length, 2);
  const stopped = await f.submit('停掉深海项目', {
    kind: 'control',
    action: 'cancel',
    quote: '停掉深海项目',
    workId: active.works.find((w) => w.projectName === '深海')!.id,
  });
  assert.equal(stopped.works.find((w) => w.projectName === '深海')?.state, 'stopped');
  assert.equal(stopped.works.find((w) => w.projectId === f.projectId)?.state, 'running');
  await f.control(
    stopped.works.find((w) => w.projectId === f.projectId)!,
    'cancel',
  );
});

test('account exit invalidates presentations and activity requests, a later bootstrap restores only the pending plan', async (t) => {
  const f = await setup(t);
  const proposal = await f.submit(
    '请在「' + f.project.name + '」写一份说明。',
    plan(assignment(f.project.name)),
  );
  const msg = proposal.messages.at(-1)!;
  const overview = await f.good<{ pending: number }>(base + '/overview');
  assert.equal(overview.pending, 1);
  await f.good(base + '/leave', {});
  for (const [path, payload] of [
    ['/presented', f.ack(msg)],
    ['/activity/observe', {}],
    ['/return', {}],
  ] as const)
    assert.equal((await f.call(base + path, payload)).statusCode, 409);
  assert.equal((await f.good(board(f.projectId))).lanes.length, 0);
  await f.bootstrap();
  const state = await f.state();
  assert.equal(state.works[0].state, 'planned');
  await f.control(state.works[0], 'cancel');
});

test('same-project work is admitted in order. Cancelling paused and queued work releases managed lanes', async (t) => {
  const f = await setup(t);
  const a = '请在「' + f.project.name + '」写报告 BOARD_HOLD_ONE',
    b = '请在「' + f.project.name + '」做说明 BOARD_HOLD_TWO';
  const proposal = await f.submit(
    a + '\n' + b,
    plan(
      assignment(f.project.name, { source: a, title: '写报告' }),
      assignment(f.project.name, { source: b }),
    ),
  );
  const start = await f.show(proposal.messages.at(-1)!);
  assert.equal(start.works.length, 2);
  const state = await f.untilPersonal(
    (s) => s.works.some((w) => w.state === 'running') && s.works.some((w) => w.state === 'queued'),
  );
  const waiting = state.works.find((w) => w.state === 'queued')!;
  const live = state.works.find((w) => w.state === 'running')!;
  await wait(160);
  assert.equal((await f.state()).works.filter((w) => w.state === 'running').length, 1);
  const paused = await f.control(waiting, 'pause');
  await f.control(
    paused.works.find((w) => w.id === waiting.id)!,
    'cancel',
  );
  await f.control(live, 'cancel');
  const boardState = await f.good(board(f.projectId));
  assert.ok(!boardState.lanes.some((l) => l.personalWorkId));
  assert.deepEqual((await f.bootstrap()).assistant?.sessions, []);
  assert.equal(boardState.stats.running, 0);
  assert.equal(boardState.stats.pending, 0);
});

test('draft, sent attachment and delivered copy have independent lifetimes. Clear checks current versions and prevents replay', async (t) => {
  const f = await setup(t);
  const attachment = randomUUID();
  const upload = await f.inject().inject({
    method: 'POST',
    url: base + '/attachments',
    headers: {
      ...f.headers,
      'x-lightmao-upload-intent': attachment,
      'content-type': 'multipart/form-data; boundary=boundary42',
    },
    payload:
      '--boundary42\r\nContent-Disposition: form-data; name="file"; filename="input.md"\r\nContent-Type: text/markdown\r\n\r\n# Only in the test\r\n--boundary42--\r\n',
  });
  assert.equal(upload.statusCode, 200, upload.body);
  const input = {
    ...request('请在「' + f.project.name + '」按附件整理文稿，交付后由我验收。'),
    attachmentIds: [attachment],
    draftRevision: 1,
  };
  const save = { revision: 0, text: input.text, attachmentIds: input.attachmentIds };
  await f.good(base + '/draft', save, 'PUT');
  assert.equal((await f.call(base + '/draft', save, 'PUT')).statusCode, 409);
  assert.equal((await f.call(base + '/messages', { ...input, text: '替换要求' })).statusCode, 409);
  const asset = base + '/attachments/' + attachment;
  await f.good(asset, undefined, 'DELETE');
  assert.equal((await f.call(asset)).statusCode, 200);
  const proposal = await f.submit(input, plan(assignment(f.project.name, { review: true })));
  await f.good(asset, undefined, 'DELETE');
  assert.equal((await f.call(asset)).statusCode, 200);
  await f.show(proposal.messages.at(-1)!);
  const done = await f.untilPersonal((s) => s.works[0].state === 'review');
  const session = await f.good<SessionView>('/local/sessions/' + done.works[0].sessionId);
  const copy = session.messages[0].assetIds?.[0];
  assert.ok(copy && copy !== attachment);
  assert.equal(
    (await f.call(base + '/clear', { seq: done.next, draftRevision: 2 })).statusCode,
    409,
  );
  const accepted = await f.control(done.works[0], 'accept');
  assert.equal(
    (await f.call(base + '/clear', { seq: accepted.next, draftRevision: 1 })).statusCode,
    409,
  );
  await f.good(base + '/clear', { seq: accepted.next, draftRevision: 2 });
  assert.equal((await f.call(asset)).statusCode, 404);
  assert.equal(
    (await f.call('/local/projects/' + f.projectId + '/attachments/' + copy)).statusCode,
    200,
  );
  assert.equal((await f.good(board(f.projectId))).lanes[0].personalWorkId, undefined);
  assert.equal((await f.state()).messages.length, 0);
  assert.equal((await f.good<Snapshot>(base + '/messages', input)).works.length, 0);
});

test('amendments preserve constraints and approval boundaries. A stale approval cannot start the newer plan', async (t) => {
  const f = await setup(t);
  const first = await f.submit(
    '请在「' + f.project.name + '」写说明，禁止发布。等我确认。',
    approvedPlan(assignment(f.project.name, { constraints: ['禁止发布'] })),
  );
  const shown = await f.show(first.messages.at(-1)!);
  const old = shown.works[0];
  assert.equal(old.state, 'confirm');
  const next = await f.submit(
    { ...request('补充一下，改成三页。'), replyTo: old.planId },
    plan(assignment(f.project.name, { workId: old.id, objective: '写三页说明' })),
  );
  const latest = next.messages.at(-1)!;
  assert.equal(latest.kind, 'plan', latest.text);
  assert.match(latest.text, /禁止发布/);
  assert.equal(next.works[0].revision, 2);
  assert.equal(
    (await f.call(base + '/control', { id: old.id, version: old.version, action: 'confirm' }))
      .statusCode,
    409,
  );
  const shownNext = await f.show(latest);
  assert.equal(shownNext.works[0].state, 'confirm');
  const stale = await f.submit(
    { ...request('好'), replyTo: old.planId },
    { kind: 'approval', quote: '好' },
  );
  assert.equal(stale.works[0].state, 'confirm');
  assert.equal((await f.good(board(f.projectId))).lanes.length, 0);
  await f.control(stale.works[0], 'confirm');
  const end = await f.untilPersonal((s) => s.works[0].state === 'reported');
  const session = await f.good<SessionView>('/local/sessions/' + end.works[0].sessionId);
  assert.equal(session.messages.filter((m) => m.role === 'user').length, 1);
  assert.match(session.messages[0].text, /禁止发布/);
  assert.match(session.messages[0].text, /三页/);
});

test('feature names and project mixups cannot transfer a delegation or grant permission', async (t) => {
  const f = await setup(t);
  const name = f.project.name;
  const wrong = await f.submit(
    '帮我在「' + name + '」整理项目材料。',
    plan(assignment('捏造的项目')),
  );
  assert.equal(wrong.works.length, 0);
  assert.match(wrong.messages.at(-1)!.text, /项目不一致/);
  const proposal = await f.submit(
    '请在「' + name + '」开发文件上传按钮和 payload 预览，等我确认。',
    approvedPlan(
      assignment(name, { objective: '开发上传按钮和 payload 预览', constraints: ['禁止部署'] }),
    ),
  );
  assert.equal(proposal.messages.at(-1)!.kind, 'plan', proposal.messages.at(-1)?.text);
  const first = (await f.show(proposal.messages.at(-1)!)).works[0];
  const second = await f.submit(
    '帮我新建蓝鲸项目，写一份说明，等我确认。',
    approvedPlan(assignment('蓝鲸')),
  );
  const other = second.works.find((w) => w.id !== first.id)!;
  const mismatch = await f.submit(
    { ...request('补充一下，改成红色。'), replyTo: other.planId },
    plan(assignment(name, { workId: first.id })),
  );
  assert.match(mismatch.messages.at(-1)!.text, /引用的工作/);
  assert.equal(mismatch.works.find((w) => w.id === first.id)?.version, first.version);
  assert.equal((await f.good(board(f.projectId))).lanes.length, 0);
});

test('returning to a relevant completed project produces one grounded suggestion, never a new run. Suppression and access are separate', async (t) => {
  const f = await setup(t);
  const settings = () => f.good<PersonalSettings>(base + '/settings');
  const update = async (patch: object) =>
    f.good<PersonalSettings>(
      base + '/settings',
      { ...(await settings()).preferences, ...patch },
      'PUT',
    );
  await update({ quietStart: 0, quietEnd: 0 });
  const quote = '我在等「' + f.project.name + '」的演示文稿。';
  const watched = await f.submit(quote, {
    ...reply,
    follow: { projectId: f.projectId, enabled: true, quote },
  });
  assert.equal('interest' in watched.messages[0], false);
  assert.equal((await settings()).preferences.focus, '');
  assert.equal(f.prompts.length, 1);
  const prompt = '演示提纲调整方案 BOARD_OUTLINE';
  await f.good('/local/board/lanes', {
    projectId: f.projectId,
    name: '演示提纲',
    sessionId: f.sessionId,
    tasks: [{ prompt }],
  });
  await f.until((b) => b.stats.completed === 1);
  const count = f.requests.length;
  const returns = await Promise.all([1, 2, 3].map(() => f.good<Snapshot>(base + '/return', {})));
  const tips = returns.at(-1)!.messages.filter((m) => m.kind === 'suggestion');
  assert.equal(tips.length, 1, JSON.stringify(returns.at(-1)?.messages.slice(-2)));
  assert.equal(tips[0].suggestionProjectId, f.projectId);
  assert.equal(tips[0].projectSessionId, f.sessionId);
  assert.match(tips[0].text, /BOARD_OUTLINE/);
  assert.equal(f.requests.length, count);
  const state = await f.good<Snapshot>(base + '/dismiss', { id: tips[0].id, mute: true });
  assert.equal(state.messages.at(-1)?.dismissed, true);
  assert.deepEqual((await settings()).preferences.mutedProjects, [f.projectId]);
  const ask = { kind: 'lookup', query: '演示提纲调整方案', projectId: f.projectId };
  await f.submit('我上次改了什么？', ask);
  assert.match(f.prompts.at(-1)!, /BOARD_OUTLINE/);
  await update({ excludedProjects: [f.projectId] });
  await f.submit('还有什么材料？', ask);
  assert.doesNotMatch(f.prompts.at(-1)!, /BOARD_OUTLINE/);
  assert.equal((await f.good(board(f.projectId))).lanes.length, 1);
});

test('private preferences are corrected atomically. Forgotten or sensitive instructions are never replayed as memory', async (t) => {
  const f = await setup(t);
  const settings = () => f.good<PersonalSettings>(base + '/settings');
  await f.submit('记住我做介绍习惯用铅笔画', {
    kind: 'preference',
    quote: '记住我做介绍习惯用铅笔画',
    action: 'remember',
    value: '我做介绍习惯用铅笔画',
  });
  const first = (await settings()).memories[0];
  assert.ok(first);
  const path = base + '/settings/memory';
  const result = await f.call(path, { action: 'save', id: first.id, text: '这是我的登录密码' });
  assert.equal(result.statusCode, 400);
  assert.deepEqual((await settings()).memories, [first]);
  await f.submit('之后聊什么？');
  assert.match(f.prompts.at(-1)!, /铅笔画/);
  await f.submit('忘掉铅笔画', {
    kind: 'preference',
    quote: '忘掉铅笔画',
    action: 'forget',
    value: '铅笔画',
  });
  await f.submit('记住我的验证码是测试值', {
    kind: 'preference',
    quote: '记住我的验证码是测试值',
    action: 'remember',
    value: '我的验证码是测试值',
  });
  await f.submit('下次再聊');
  assert.doesNotMatch(f.prompts.at(-1)!, /铅笔画|验证码是测试值/);
  assert.equal((await settings()).memories.length, 0);
});

test('retrieve a session beyond the bootstrap page and earlier user wording, with a real source for each answer', async (t) => {
  const f = await setup(t);
  await f.good('/local/board/lanes', {
    projectId: f.projectId,
    name: '北极星',
    sessionId: f.sessionId,
    tasks: [{ prompt: '星球研讨课的结论 BOARD_TRAINING' }],
  });
  await f.until((b) => b.stats.completed === 1);
  for (let i = 0; i < 52; i++)
    await f.good('/local/sessions', { projectId: f.projectId, title: '普通会话' + i });
  assert.equal(
    (await f.bootstrap()).sessions.some((s) => s.id === f.sessionId),
    false,
  );
  const history = await f.submit('原来星球研讨课怎么定的？', [
    { kind: 'lookup', query: '星球研讨课', projectId: f.projectId },
    reply,
  ]);
  assert.equal(history.messages.at(-1)?.projectSessionId, f.sessionId);
  assert.match(f.prompts.at(-1)!, /BOARD_TRAINING/);
  const historyWriter = t.mock.method(Account.prototype, 'say');
  const where = await f.submit('青枝计划的演示时间是周四');
  const seq = where.messages.find((m) => m.text.includes('青枝计划'))!.seq;
  // Advance the real local history beyond one page without consuming the
  // server's model request quota to manufacture irrelevant conversations.
  const account = historyWriter.mock.calls[0].this as Account;
  historyWriter.mock.restore();
  for (let i = 0; i < 32; i++) {
    account.say('进度', { role: 'user' });
    account.say('暂无进展。');
  }
  const earlier = await f.submit('青枝计划是什么时候演示？', [
    { kind: 'lookup', query: '青枝计划' },
    reply,
  ]);
  assert.doesNotMatch(f.prompts.at(-2)!, /周四/);
  assert.match(f.prompts.at(-1)!, /青枝计划的演示时间是周四/);
  assert.equal(earlier.messages.at(-1)?.personalSource, seq);
  assert.equal(earlier.hasEarlier, true);
  const page = await f.good<Snapshot>(base + '?before=' + earlier.messages[0].seq);
  assert.equal(page.messages.find((m) => m.seq === seq)?.text, '青枝计划的演示时间是周四');
  assert.equal(earlier.works.length, 0);
});

test('explicit downstream work stays unstarted until the exact upstream revision was accepted', async (t) => {
  const f = await setup(t, file);
  const a = '请在「' + f.project.name + '」写说明文档 BOARD_FIRST',
    b = '新建临港项目并整理更详细的补充说明 BOARD_DEPENDENT';
  const request = await f.submit(
    a + '\n' + b,
    plan(
      assignment(f.project.name, { source: a }),
      assignment('临港', { source: b, title: '补充说明', dependsOn: [1] }),
    ),
  );
  await f.show(request.messages.at(-1)!);
  const partial = await f.untilPersonal((s) => s.works.some((w) => w.state === 'review'));
  const first = partial.works.find((w) => w.projectId === f.projectId)!;
  const later = partial.works.find((w) => w.projectName === '临港')!;
  assert.equal(later.sessionId, undefined);
  assert.ok(!(await f.bootstrap()).projects.some((p) => p.name === '临港'));
  assert.match(first.detail!, /等你验收/);
  await f.restart();
  await f.bootstrap();
  assert.equal((await f.state()).works.find(w => w.id === first.id)?.state, 'review');
  await f.control(first, 'accept');
  const final = await f.untilPersonal(
    (s) => s.works.find((w) => w.id === later.id)?.state === 'reported',
  );
  const delivered = final.works.find((w) => w.id === later.id)!;
  assert.ok(delivered.sessionId);
  assert.notEqual(first.sessionId, delivered.sessionId);
  const next = await f.good<SessionView>('/local/sessions/' + delivered.sessionId);
  assert.equal(next.messages[0].text, b);
  assert.equal(next.messages[0].assetIds?.length ?? 0, 0);
  assert.doesNotMatch(next.messages[0].text, /BOARD_FIRST/);
});

test('plan-only discussion can be adopted explicitly. Only the referenced design is attached after the new approval', async (t) => {
  const f = await setup(t);
  const name = f.project.name;
  const noWork = await f.submit(
    '先给我一个设计方案，不要直接开发。',
    plan(assignment(name, { intent: 'discuss' })),
  );
  assert.equal(noWork.works.length, 0);
  assert.match(noWork.messages.at(-1)!.text, /先看方案/);
  assert.equal((await f.submit('好')).works.length, 0);
  await f.submit('另一个客户的私人材料不要交出去。');
  const topic = '设计稿第七版。导出页面分组，键盘可操作，导出后保留标注。';
  const discussion = await f.submit('我想听听分组导出和标注的设计方案。', {
    kind: 'reply',
    text: topic,
  });
  const prompt = '按这个设计方案去开发和完善「' + name + '」的导出界面。';
  const draft = await f.submit(prompt, plan(assignment(name, { adoptDiscussion: true })));
  assert.equal(draft.messages.at(-1)?.personalSource, discussion.next, draft.messages.at(-1)?.text);
  assert.match(draft.messages.at(-1)!.text, /参考附件/);
  const shown = await f.show(draft.messages.at(-1)!);
  assert.equal(shown.works[0].state, 'confirm');
  assert.equal((await f.good(board(f.projectId))).lanes.length, 0);
  await f.control(shown.works[0], 'confirm');
  const result = await f.untilPersonal((s) => s.works[0].state === 'reported');
  const session = await f.good<SessionView>('/local/sessions/' + result.works[0].sessionId);
  const user = session.messages[0];
  assert.equal(user.text, prompt);
  assert.equal(user.assetIds?.length, 1);
  const material = await readFile(
    join(f.dir, 'conversation-files', user.assetIds![0], 'snapshot'),
    'utf8',
  );
  assert.match(material, /设计稿第七版/);
  assert.doesNotMatch(material, /私人材料|先给我一个设计/);
});

test('conflicting, archived, and renamed projects require an unambiguous current destination before dispatch', async (t) => {
  const f = await setup(t);
  const name = '重名资料';
  const create = () => f.good<Project>('/local/projects', { name });
  const a = await create(),
    b = await create();
  const ambiguous = await f.submit(
    '请给「' + name + '」整理资料。',
    plan(assignment(name, { projectId: a.id })),
  );
  assert.equal(ambiguous.works.length, 0);
  assert.match(ambiguous.messages.at(-1)!.text, /同名项目/);
  assert.ok(ambiguous.messages.at(-1)!.text.includes(a.root));
  assert.ok(ambiguous.messages.at(-1)!.text.includes(b.root));
  const patch = (project: Project, body: object) =>
    f.good<Project>('/local/projects/' + project.id, body, 'PATCH');
  await patch(a, { status: 'archived' });
  const archived = await f.submit(
    '请在「' + name + '」的 ' + a.root + ' 整理材料。',
    plan(assignment(name)),
  );
  assert.equal(archived.works.length, 0);
  assert.match(archived.messages.at(-1)!.text, /已经归档/);
  const pinned = await f.submit(
    '请在「' + name + '」的 ' + b.root + ' 整理材料。',
    plan(assignment(name)),
  );
  assert.equal(pinned.works[0].projectId, b.id);
  const newName = '改名后的资料';
  await patch(b, { name: newName });
  const blocked = await f.show(pinned.messages.at(-1)!);
  assert.equal(blocked.works[0].state, 'blocked');
  assert.equal((await f.good(board(b.id))).lanes.length, 0);
  const retry = await f.control(blocked.works[0], 'retry');
  const newPlan = retry.messages.at(-1)!;
  assert.equal(newPlan.kind, 'plan', newPlan.text);
  assert.ok(newPlan.text.includes(newName));
  const confirm = await f.show(newPlan);
  assert.equal(confirm.works[0].state, 'confirm');
  await f.control(confirm.works[0], 'confirm');
  const end = await f.untilPersonal((s) => s.works[0].state === 'reported');
  assert.equal(end.works[0].projectId, b.id);
  assert.equal((await f.bootstrap()).projects.length, 3);
});

test('an explicit new assignment can reserve and dispatch a name held only by an archive', async (t) => {
  const f = await setup(t);
  const name = '文稿重建';
  const old = await f.good<Project>('/local/projects', { name });
  await f.good('/local/projects/' + old.id, { status: 'archived' }, 'PATCH');
  const draft = await f.submit(
    '请新建「文稿重建」项目，整理说明。BOARD_RECREATE',
    plan(assignment(name, { destination: 'new' })),
  );
  assert.equal(draft.messages.at(-1)?.kind, 'plan');
  await f.show(draft.messages.at(-1)!);
  const result = await f.untilPersonal((s) => !!s.works[0]?.sessionId || s.works[0]?.state === 'blocked');
  const work = result.works[0];
  assert.notEqual(work.state, 'blocked', work.detail);
  assert.ok(work.projectId && work.projectId !== old.id);
  assert.equal((await f.good<SessionView>('/local/sessions/' + work.sessionId)).projectId, work.projectId);
  assert.equal((await f.bootstrap()).projects.find(p => p.id === old.id)?.status, 'archived');
});

test('missing user source following a restart cannot start a managed task', async (t) => {
  const f = await setup(t);
  const sent = await f.submit('帮我新建长河项目整理资料。', plan(assignment('长河')));
  const planMessage = sent.messages.at(-1)!;
  const id = sent.messages.at(-2)!.id;
  const { Store } = await import('../packages/shared/store.ts');
  const store = new Store(join(f.dir, 'local.sqlite'));
  try {
    store.db.prepare("DELETE FROM records WHERE kind='personal-message' AND id=?").run(id);
  } finally {
    store.close();
  }
  await f.restart();
  await f.bootstrap();
  const attempt = await f.show(planMessage);
  assert.equal(attempt.works[0].state, 'blocked');
  assert.match(attempt.works[0].detail!, /原要求/);
  assert.equal((await f.bootstrap()).projects.length, 1);
});

test('a temporary focus only sorts the relevant decisions. Ambiguous assent cannot approve another window’s plan', async (t) => {
  const f = await setup(t);
  for (const name of ['海湾演示', '松林周报']) {
    const queued = await f.submit(
      '请新建「' + name + '」项目，写一份说明。等我确认。',
      approvedPlan(assignment(name)),
    );
    await f.show(queued.messages.at(-1)!);
  }
  const latest = await f.state();
  const first = latest.works.find((w) => w.projectName === '海湾演示')!;
  const second = latest.works.find((w) => w.projectName === '松林周报')!;
  const initial = f.prompts.length;
  const guarded = await f.submit(
    { ...request('好'), visibleSeq: latest.next },
    { kind: 'approval', quote: '好' },
  );
  assert.ok(guarded.works.every((w) => w.state === 'confirm'));
  assert.match(guarded.messages.at(-1)!.text, /多份计划/);
  await f.submit('我今天最关注海湾演示。', {
    kind: 'preference',
    quote: '我今天最关注海湾演示。',
    action: 'focus',
    value: '海湾演示',
    period: 'day',
  });
  const prefs = (await f.good<PersonalSettings>(base + '/settings')).preferences;
  assert.equal(prefs.focus, '海湾演示');
  const midnight = new Date();
  midnight.setHours(24, 0, 0, 0);
  assert.equal(prefs.focusUntil, midnight.toISOString());
  const priority = await f.submit('都到哪了？', { kind: 'progress' });
  assert.deepEqual(priority.messages.at(-1)!.workIds, [first.id, second.id]);
  const targeted = await f.submit('松林周报的进度怎么样？', {
    kind: 'progress',
    workIds: [second.id],
  });
  assert.deepEqual(targeted.messages.at(-1)!.workIds, [second.id]);
  const pause = await f.submit(
    {
      ...request('第二个停一下'),
      replyTo: priority.messages.at(-1)!.id,
    },
    { kind: 'control', workId: second.id, action: 'pause', quote: '第二个停一下' },
  );
  assert.equal(pause.works.find((w) => w.id === second.id)?.state, 'paused');
  const pending = await f.submit('帮我看看哪些事卡住了？', { kind: 'progress', filter: 'pending' });
  assert.deepEqual(pending.messages.at(-1)!.workIds, [first.id]);
  const gone = await f.submit('取消当前关注', {
    kind: 'preference',
    quote: '取消当前关注',
    action: 'clearFocus',
  });
  assert.equal(gone.works.find((w) => w.id === first.id)?.state, 'confirm');
  assert.equal(
    (await f.good<PersonalSettings>(base + '/settings')).preferences.focusUntil,
    undefined,
  );
  assert.equal(f.prompts.length, initial + 7);
  const only = await f.submit(
    { ...request('好'), replyTo: first.planId },
    { kind: 'approval', quote: '好' },
  );
  assert.ok(only.works.find((w) => w.id === first.id)?.sessionId);
  assert.equal(only.works.find((w) => w.id === second.id)?.state, 'paused');
  assert.equal(
    (await f.bootstrap()).projects.some((p) => p.name === '松林周报'),
    false,
  );
});

test('a typed choice only resolves the visible question, with a single structured model decision', async (t) => {
  const f = await setup(t, {
    name: 'request_user_choice',
    args: { question: '这次演示采用哪一版？', options: ['简洁版', '完整版'] },
  });
  const planMessage = await f.submit(
    '请在「' + f.project.name + '」整理演示。',
    plan(assignment(f.project.name)),
  );
  await f.show(planMessage.messages.at(-1)!);
  const state = await f.untilPersonal((s) => s.works[0].state === 'decision');
  const question = state.messages.at(-1)!;
  const before = f.prompts.length;
  const answer = await f.submit(
    { ...request('我选第二个'), visibleSeq: question.seq },
    { kind: 'choice', index: 1, quote: '我选第二个' },
  );
  assert.equal(f.prompts.length, before + 1);
  assert.notEqual(answer.works[0].state, 'decision');
  assert.ok(answer.messages.some((m) => m.kind === 'note' && /把你的选择/.test(m.text)));
  await f.untilPersonal((s) => s.messages.some((m) => m.kind === 'result'));
  assert.ok(
    f.toolResults.some((value) => value.includes('完整版') && value.includes('selection')),
    JSON.stringify(f.toolResults).slice(0, 350),
  );
});

test('personal display preserves ordinary questions and quoted text around credential fields', () => {
  const explanation = '登录密码是什么？请解释 password reset 的流程。';
  assert.equal(personalDisplayText(explanation), explanation);
  assert.equal(
    personalDisplayText('样例（密码 "Example Only!"），保留原稿。\nAPI_KEY=sample123'),
    '样例（密码 ••••••），保留原稿。\nAPI_KEY=••••••',
  );
});

test('personal chat masks credentials in messages, plans, search and quotes without changing a plan receipt', async (t) => {
  const f = await setup(t);
  const example = 'Example-Only*42&9';
  const original = '新建白桦项目整理演示稿。BOARD_CREATE\n样例密码：' + example;
  const page = await f.submit(
    original,
    approvedPlan(assignment('白桦', { constraints: ['样例密码 ' + example + '，保留原稿'] })),
  );
  const [source, proposal] = page.messages;
  assert.equal(proposal.kind, 'plan');
  assert.ok(!JSON.stringify(page).includes(example));
  assert.match(source.text, /样例密码：••••••/);
  assert.match(proposal.text, /样例密码 ••••••，保留原稿/);
  const hits = await f.good<{ preview: string }[]>(base + '/search', { query: '样例密码' });
  assert.equal(hits.length, 2);
  assert.ok(hits.every((hit) => !hit.preview.includes(example)));
  await f.good(
    base + '/draft',
    { revision: 0, text: '', attachmentIds: [], replyTo: source.id },
    'PUT',
  );
  assert.equal((await f.state()).draft?.replyPreview, source.text);
  assert.equal((await f.show(proposal)).works[0].state, 'confirm');
  assert.ok(f.prompts.some((text) => text.includes(example)));
});

test('local search locates old messages and dates but cannot read personal notes. Draft citations survive restart and cannot be swapped at send time', async (t) => {
  const f = await setup(t);
  const historyWriter = t.mock.method(Account.prototype, 'say');
  const original = await f.submit('青藤样例的名称改成林间小路。');
  const source = original.messages[0];
  await f.submit('记住我喜欢显眼的蓝色图标', {
    kind: 'preference',
    quote: '记住我喜欢显眼的蓝色图标',
    action: 'remember',
    value: '我喜欢显眼的蓝色图标',
  });
  // Advance the real local history beyond one page without consuming the
  // server's model request quota to manufacture irrelevant conversations.
  const account = historyWriter.mock.calls[0].this as Account;
  historyWriter.mock.restore();
  for (let i = 0; i < 35; i++) {
    account.say('进度', { role: 'user' });
    account.say('暂无进展。');
  }
  assert.equal(
    (await f.state()).messages.some((m) => m.id === source.id),
    false,
  );
  const search = (query: string) =>
    f.good<{ id: string; preview: string }[]>(base + '/search', { query });
  assert.deepEqual(await search('蓝色图标'), []);
  const hits = await search('林间小路');
  assert.equal(hits[0]?.id, source.id);
  const today = new Date(source.at);
  const date = [
    today.getFullYear(),
    String(today.getMonth() + 1).padStart(2, '0'),
    String(today.getDate()).padStart(2, '0'),
  ].join('-');
  assert.ok((await search(date)).length);
  const result = await f.good<{ id: string; page: Snapshot }>(base + '/locate', { id: source.id });
  assert.equal(result.page.messages[0].id, source.id);
  assert.equal(result.page.messages.at(-1)!.seq, source.seq + 20);
  assert.equal((await f.call(base + '/locate', { id: randomUUID() })).statusCode, 404);
  const input = { ...request('再多说一点'), replyTo: source.id, draftRevision: 1 };
  await f.good(
    base + '/draft',
    { revision: 0, text: input.text, attachmentIds: [], replyTo: source.id },
    'PUT',
  );
  await f.restart();
  await f.bootstrap();
  const draft = (await f.state()).draft!;
  assert.equal(draft.replyPreview, source.text);
  assert.equal(
    (await f.call(base + '/messages', { ...input, replyTo: original.messages[1].id })).statusCode,
    409,
  );
  const sent = await f.submit(input);
  assert.equal(sent.draft?.replyTo, undefined);
  assert.match(f.prompts.at(-1)!, /林间小路/);
  await f.good(base + '/clear', { seq: sent.next, draftRevision: sent.draft?.revision });
  assert.deepEqual(await search('林间小路'), []);
  assert.equal((await f.call(base + '/locate', { id: source.id })).statusCode, 404);
});

test('model distinguishes a spending query from a request for an unsupported cost cap before dispatch', async (t) => {
  const f = await setup(t);
  for (const text of [
    '广告项目总共预算不超过5000元，请写投放方案。',
    '请制定猫粮采购预算不超过300元。',
    '买猫粮最多300元，帮我列选项。',
    '把“模型费用最多 10 元”翻译成英文。',
    '请分析上月 API 成本是否超过预算 1000 元',
  ]) {
    const message = await f.submit(text);
    assert.equal(message.messages.at(-1)?.text, reply.text);
  }
  assert.equal(f.prompts.length, 5);
  for (const text of [
    '本次模型调用费用上限 5 元，请开始。',
    '最多用 5,000 tokens，请研究。',
    '本次任务最多花10元，帮我写文档。',
    '三个项目总共最多花 10 元，请安排测试。',
  ]) {
    const message = await f.submit(text, { kind: 'unsupported', reason: 'budget' });
    assert.equal(message.works.length, 0);
    assert.match(message.messages.at(-1)!.text, /硬上限/);
  }
  assert.equal(f.prompts.length, 9);
});

test('scoped restrictions and ordered first steps keep the original executable brief', async (t) => {
  const f = await setup(t);
  const name = f.project.name;
  const phrases = [
    '请把按钮改为“提醒我”',
    '先检查登录页，再修复按钮并运行测试',
    '写部署脚本，不要执行部署',
    '先做计划，随后直接实施',
    '不要修改源代码，生成一份说明文件',
  ];
  for (const phrase of phrases) {
    const message = await f.submit(
      '请在「' + name + '」' + phrase,
      plan(assignment(name, { intent: 'execute', objective: phrase })),
    );
    assert.equal(message.messages.at(-1)!.kind, 'plan', message.messages.at(-1)!.text);
    assert.doesNotMatch(message.messages.at(-1)!.text, /只读调研/);
  }
  const denied = await f.submit(
    '请在「' + name + '」写部署脚本，不要执行部署',
    plan(
      assignment(name, {
        intent: 'execute',
        objective: '自动部署到线上',
        externalActions: ['部署到线上'],
      }),
    ),
  );
  assert.match(denied.messages.at(-1)!.text, /没有要求/);
});

test('multi-project confirmation follows the model decision for the current plan', async (t) => {
  const f = await setup(t);
  const a = '「' + f.project.name + '」项目：压缩海报',
    b = '「星球」项目：翻译文案';
  const result = await f.submit(
    a + '；' + b,
    approvedPlan(
      assignment(f.project.name, { source: a, title: '压缩海报', objective: '压缩海报' }),
      assignment('星球', { source: b, title: '翻译文案', objective: '翻译文案' }),
    ),
  );
  assert.equal(result.messages.at(-1)?.kind, 'plan', result.messages.at(-1)?.text);
  assert.equal(result.works.length, 2);
  assert.match(result.messages.at(-1)!.text, /等你确认/);
  assert(result.works.every((w) => !w.sessionId));
});

test('a greeting stays in the personal conversation without allocating a goal, reviewer, project or session', async (t) => {
  const f = await setup(t);
  const before = await f.bootstrap();
  const reply = await f.submit('你好啊', { kind: 'reply', text: '你好，今天过得怎么样？' });
  assert.equal(reply.messages.at(-1)?.kind, 'chat');
  assert.equal(reply.works.length, 0);
  assert.equal(f.reviews.length, 0);
  const after = await f.bootstrap();
  assert.deepEqual(
    after.projects.map((p) => p.id),
    before.projects.map((p) => p.id),
  );
  assert.deepEqual(
    after.sessions.map((s) => s.id),
    before.sessions.map((s) => s.id),
  );
  assert.equal(f.requests.length, 1);
});

test('the assistant owns an independent Goal even for Act, requests a correction, rechecks, and reports once', async (t) => {
  const f = await setup(t);
  const original = '请在「' + f.project.name + '」写一个一句话摘要 BOARD_RETURN';
  const planMessage = await f.submit(
    original,
    plan(
      assignment(f.project.name, {
        objective: '一句话摘要',
        textOnly: true,
        acceptance: ['内容准确'],
      }),
    ),
  );
  const goal = planMessage.works[0].personalGoalId;
  assert.ok(goal);
  f.judgments.push(
    { verdict: 'repair', reason: '缺少摘要中的时间。', refs: ['report'] },
    { verdict: 'complete', reason: '原要求的一句话摘要已核对。', refs: ['report'] },
  );
  await f.show(planMessage.messages.at(-1)!);
  const end = await f.untilPersonal((s) => ['completed', 'blocked'].includes(s.works[0].state));
  const work = end.works[0];
  assert.equal(work.state, 'completed', JSON.stringify(end.messages.slice(-1)));
  assert.equal(work.personalGoalId, goal);
  assert.equal(work.repairRound, 1);
  assert.equal(work.workMode, 'act');
  assert.equal(f.reviews.length, 2);
  for (const body of f.reviews) {
    assert.equal(body.tools?.length ?? 0, 0);
    assert.ok(JSON.stringify(body.messages).includes(original));
    assert.ok(!JSON.stringify(body.messages).includes('个人助手交接'));
  }
  assert.ok(f.requests.some((r) => r.history.includes('缺少摘要中的时间')));
  const lanes = (await f.good(board(f.projectId))).lanes;
  assert.equal(lanes.length, 1);
  assert.equal(lanes[0].tasks.length, 2);
  assert.equal(end.messages.filter((m) => m.kind === 'result').length, 1);
  await f.restart();
  await f.bootstrap();
  assert.equal((await f.state()).works[0].state, 'completed');
  assert.equal(f.reviews.length, 2);
});

test('an unsupported approval cannot accept a missing file, and repeating the same gap has a finite budget', async (t) => {
  const f = await setup(t);
  f.judgments.push({ verdict: 'complete', reason: '看似完成', refs: ['report'] });
  const first = await f.submit(
    '请在「' + f.project.name + '」写一份说明 BOARD_ABSENT',
    plan(assignment(f.project.name, { expectFiles: true })),
  );
  await f.show(first.messages.at(-1)!);
  const incomplete = await f.untilPersonal((s) => s.works[0].state === 'reported');
  assert.match(incomplete.works[0].detail!, /未找到/);
  const again = { verdict: 'repair', reason: '同一个缺口', refs: ['report'] };
  f.judgments.push(again, again);
  const second = await f.submit(
    '请在「' + f.project.name + '」整理介绍 BOARD_BOUNDED',
    plan(assignment(f.project.name)),
  );
  await f.show(second.messages.at(-1)!);
  const stopped = await f.untilPersonal(
    (s) => s.works.length === 2 && s.works.every((w) => w.state === 'reported'),
  );
  assert.equal(f.reviews.length, 3);
  assert.equal(stopped.works.find((w) => w.repairRound)?.repairRound, 1);
});

test(
  'personal Goal stays bound across project rounds, project supervisor and a separate assistant assessment',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const f = await setup(t);
    f.goalFixture.active = true;
    f.goalFixture.initialGap = true;
    f.judgments.push({
      verdict: 'complete',
      reason: '文件与原要求相符。',
      refs: ['goal', 'file-0'],
    });
    const request = await f.submit(
      '请在「' +
        f.project.name +
        '」实际写入 evidence.txt，内容为 verified，然后检查文件。BOARD_TRACK',
      plan(
        assignment(f.project.name, {
          workMode: 'goal',
          expectFiles: true,
          objective: '写入 evidence.txt',
          acceptance: ['文件内容是 verified'],
        }),
      ),
    );
    const first = request.works[0];
    assert.equal(first.workMode, 'goal');
    await f.show(request.messages.at(-1)!);
    const result = await f.untilPersonal((s) =>
      ['completed', 'blocked', 'reported'].includes(s.works[0].state),
    );
    const last = result.works[0];
    assert.equal(
      last.state,
      'completed',
      JSON.stringify([last, f.goalFixture, f.toolResults.slice(-2).map((s) => s.slice(-450))]),
    );
    assert.ok(last.goalId && last.personalGoalId && last.goalId !== last.personalGoalId);
    assert.equal(last.personalGoalId, first.personalGoalId);
    assert.ok(
      f.toolResults.some((text) => text.includes('verified') && text.includes('file_contents')),
      JSON.stringify(f.toolResults.slice(-4)),
    );
    assert.ok(!f.toolResults.some((text) => text.includes('Invalid project inspection path')));
    assert.equal(f.reviews.length, 1);
    assert.ok(f.goalFixture.reviews >= 2);
    assert.equal((await f.good(board(f.projectId))).lanes[0].tasks.length, 1);
    assert.equal(await readFile(join(f.project.root, 'evidence.txt'), 'utf8'), 'verified');
    assert.ok(result.messages.at(-1)?.files?.includes(join(f.project.root, 'evidence.txt')));
  },
);

test('pausing the assistant reviewer discards a late answer and only rechecks the same receipt on resume', async (t) => {
  const f = await setup(t);
  f.goalFixture.holdAssessment = true;
  f.judgments.push(
    { verdict: 'repair', reason: '不应发生', refs: ['report'] },
    { verdict: 'complete', reason: '已核对', refs: ['report'] },
  );
  const proposal = await f.submit(
    '请在「' + f.project.name + '」整理一段文字 BOARD_CHECK',
    plan(assignment(f.project.name, { textOnly: true })),
  );
  await f.show(proposal.messages.at(-1)!);
  const live = await f.untilPersonal(
    (s) => s.works[0].state === 'assessing' && f.reviews.length === 1,
  );
  const paused = await f.control(live.works[0], 'pause');
  f.goalFixture.holdAssessment = false;
  f.release();
  assert.equal(paused.works[0].state, 'paused');
  await f.control(paused.works[0], 'resume');
  await f.untilPersonal((s) => s.works[0].state === 'completed');
  assert.equal((await f.good(board(f.projectId))).lanes[0].tasks.length, 1);
});

test('pausing, resuming and cancelling a live Goal use the existing assignment even after a restart', async (t) => {
  const f = await setup(t);
  heldGoalSnapshot(t, f.project.root);
  const start = await f.submit(
    '请在「' + f.project.name + '」持续整理原提纲 BOARD_HOLD_MAIN',
    plan(assignment(f.project.name, { workMode: 'goal' })),
  );
  await f.show(start.messages.at(-1)!);
  const running = await f.untilPersonal(
    (s) =>
      s.works[0].state === 'running' &&
      f.requests.some(
        (req) => req.prompt === 'BOARD_HOLD_MAIN' && req.history.includes('个人助手交接'),
      ),
  );
  const work = running.works[0];
  assert.ok(work.goalId);
  const paused = await f.control(work, 'pause');
  assert.equal(paused.works[0].state, 'paused');
  await f.restart();
  await f.bootstrap();
  const current = (await f.state()).works[0];
  assert.equal(current.goalId, work.goalId);
  assert.equal(current.state, 'paused');
  await f.control(current, 'resume');
  const again = await f.untilPersonal((s) => s.works[0].state === 'running');
  assert.equal(again.works[0].goalId, work.goalId);
  assert.equal(again.works[0].sessionId, work.sessionId);
  assert.equal(again.messages.filter((m) => m.kind === 'plan').length, 1);
  const stopped = await f.control(again.works[0], 'cancel');
  assert.equal(stopped.works[0].state, 'stopped');
  assert.equal(f.reviews.length, 0);
});

test('a correction from the user updates the same paused project Goal before continuation', async (t) => {
  const f = await setup(t);
  heldGoalSnapshot(t, f.project.root);
  const request1 = await f.submit(
    '请在「' + f.project.name + '」持续整理原提纲 BOARD_HOLD_MAIN',
    plan(assignment(f.project.name, { workMode: 'goal' })),
  );
  await f.show(request1.messages.at(-1)!);
  const running = await f.untilPersonal((s) => s.works[0].state === 'running');
  const first = running.works[0];
  const changed = await f.submit(
    { ...request('补充，标题改为云朵。'), replyTo: first.planId },
    plan(
      assignment(f.project.name, {
        workId: first.id,
        workMode: 'goal',
        constraints: ['标题改为云朵'],
      }),
    ),
  );
  const next = changed.messages.at(-1)!;
  assert.equal(next.kind, 'plan', next.text);
  await f.show(next);
  const response = await f.untilPersonal((s) => ['blocked', 'running'].includes(s.works[0].state));
  const last = response.works[0];
  assert.equal(last.state, 'running', last.detail);
  assert.equal(last.goalId, first.goalId);
  assert.equal(last.sessionId, first.sessionId);
  assert.equal(last.revision, first.revision + 1);
  assert.equal((await f.good(board(f.projectId))).lanes[0].tasks.length, 1);
  await f.control(last, 'cancel');
});

test('a reviewer result for a replaced local file is ignored and cannot unblock a downstream project', async (t) => {
  const f = await setup(t, file);
  f.goalFixture.holdAssessment = true;
  f.judgments.push({ verdict: 'complete', reason: '已完成', refs: ['file-0'] });
  const proposal = await f.submit(
    '请在「' + f.project.name + '」写一份说明.md 文件 BOARD_CHECK_FILE',
    plan(assignment(f.project.name, { expectFiles: true })),
  );
  await f.show(proposal.messages.at(-1)!);
  await f.untilPersonal((s) => s.works[0].state === 'assessing' && f.reviews.length === 1);
  await writeFile(join(f.project.root, '说明.md'), 'replaced');
  f.release();
  const final = await f.untilPersonal((s) => s.works[0].state === 'blocked');
  assert.match(final.works[0].detail!, /凭据发生了变化/);
  assert.equal(final.messages.filter((m) => m.kind === 'result').length, 0);
});

test('sequential undispatched amendments keep a single paused goal through another pause', async (t) => {
  const f = await setup(t);
  heldGoalSnapshot(t, f.project.root);
  const start = await f.submit(
    '请在「' + f.project.name + '」整理原提纲 BOARD_HOLD_MAIN',
    plan(assignment(f.project.name, { workMode: 'goal' })),
  );
  await f.show(start.messages.at(-1)!);
  const active = (await f.untilPersonal((s) => s.works[0].state === 'running')).works[0];
  const revision = (text: string, id: string) =>
    f.submit(
      { ...request(text), replyTo: id },
      plan(assignment(f.project.name, { workId: active.id, workMode: 'goal' })),
    );
  const first = await revision('标题改为云朵。', active.planId);
  const paused = await f.control(first.works[0], 'pause');
  const next = await revision('副标题写夏天。', paused.works[0].planId);
  const msg = next.messages.at(-1)!;
  assert.equal(msg.kind, 'plan', msg.text);
  await f.show(msg);
  const last = (await f.untilPersonal((s) => ['blocked', 'running'].includes(s.works[0].state)))
    .works[0];
  assert.equal(last.state, 'running', last.detail);
  assert.equal(last.goalId, active.goalId);
  const lane = (await f.good(board(f.projectId))).lanes[0];
  assert.equal(lane.tasks.length, 1);
  assert.match(lane.tasks[0].prompt, /标题改为云朵。[^]+副标题写夏天。/);
  await f.control(last, 'cancel');
});

test('a malformed plan has one opportunity to repair its schema, never to issue a control', async (t) => {
  const f = await setup(t);
  const broken = plan(assignment(f.project.name, { workMode: 'loop' }));
  const repaired = await f.submit('请在「' + f.project.name + '」写说明。', [
    broken,
    plan(assignment(f.project.name)),
  ]);
  assert.equal(repaired.messages.at(-1)?.kind, 'plan');
  assert.equal(repaired.works[0].state, 'planned');
  assert.equal(f.prompts.length, 2);
  const refused = await f.submit('请在「' + f.project.name + '」写提纲。', [
    broken,
    { kind: 'approval', quote: '请在「' + f.project.name + '」写提纲。' },
  ]);
  assert.equal(refused.messages.at(-1)?.kind, 'error');
  assert.equal(refused.works[0].state, 'planned');
  assert.equal(f.prompts.length, 4);
  assert.equal((await f.good(board(f.projectId))).lanes.length, 0);
});

test('an execution claim alone cannot be independently accepted as a real change', async (t) => {
  const f = await setup(t);
  f.judgments.push({ verdict: 'complete', reason: '声称做过', refs: ['report'] });
  const proposal = await f.submit(
    '请在「' + f.project.name + '」修改排版 BOARD_FALSE',
    plan(assignment(f.project.name)),
  );
  await f.show(proposal.messages.at(-1)!);
  const end = await f.untilPersonal((s) => s.works[0].state === 'reported');
  assert.match(end.works[0].detail!, /未记录到实际执行/);
});

test(
  'listing files alone cannot substantiate an execution claim',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const f = await setup(t, { name: 'list_files', args: { path: '.' } });
    f.judgments.push({ verdict: 'complete', reason: '声称完成', refs: ['report'] });
    const proposal = await f.submit(
      '请在「' + f.project.name + '」修改排版 BOARD_LIST_ONLY',
      plan(assignment(f.project.name)),
    );
    await f.show(proposal.messages.at(-1)!);
    const end = await f.untilPersonal((s) => s.works[0].state === 'reported');
    assert.ok(f.toolResults.length);
    assert.match(end.works[0].detail!, /未记录到实际执行/);
  },
);

for (const verdict of ['complete', 'repair'])
  test(
    'an external quantity discovered only in review cannot trigger ' +
      verdict +
      ' without receipts',
    async (t) => {
      const f = await setup(t, file);
      f.judgments.push({ verdict, reason: '8 条待查', expectedExternalCount: 8, refs: ['file-0'] });
      const proposal = await f.submit(
        '请在「' + f.project.name + '」整理说明并提交八条 BOARD_MISSING',
        plan(assignment(f.project.name)),
      );
      await f.show(proposal.messages.at(-1)!);
      const end = await f.untilPersonal((s) => s.works[0].state === 'reported');
      assert.equal(end.works[0].repairRound, 0);
      assert.equal(f.reviews.length, 1);
      assert.equal((await f.good(board(f.projectId))).lanes[0].tasks.length, 1);
    },
  );

for (const repeat of [false, true])
  test(
    'malformed personal assessment gets one read-only retry, repeated failure ' + repeat,
    async (t) => {
      const f = await setup(t);
      const malformed = { verdict: 'complete', reason: '缺少回执编号' };
      f.judgments.push(
        malformed,
        repeat ? malformed : { verdict: 'complete', reason: '核对完毕', refs: ['report'] },
      );
      const proposal = await f.submit(
        '请在「' + f.project.name + '」写提纲 BOARD_REVIEW',
        plan(assignment(f.project.name, { textOnly: true })),
      );
      await f.show(proposal.messages.at(-1)!);
      const end = await f.untilPersonal((s) => ['completed', 'blocked'].includes(s.works[0].state));
      assert.equal(end.works[0].state, repeat ? 'blocked' : 'completed');
      assert.equal(f.reviews.length, 2);
      if (repeat) {
        f.judgments.push({ verdict: 'complete', reason: '已核对原提纲。', refs: ['report'] });
        await f.control(end.works[0], 'retry');
        await f.untilPersonal((s) => s.works[0].state === 'completed');
        assert.equal(f.reviews.length, 3);
      }
      assert.equal((await f.good(board(f.projectId))).lanes[0].tasks.length, 1);
    },
  );

test('projects downstream of an independently accepted work continue without a manual gate', async (t) => {
  const f = await setup(t);
  f.judgments.push(
    { verdict: 'complete', reason: '提纲已核对', refs: ['report'] },
    { verdict: 'complete', reason: '说明已核对', refs: ['report'] },
  );
  const a = '请在「' + f.project.name + '」写提纲 BOARD_OUTLINE',
    b = '新建深海项目并整理说明 BOARD_RETURN';
  const proposal = await f.submit(
    a + '，' + b,
    plan(
      assignment(f.project.name, { textOnly: true, source: a, title: '提纲' }),
      assignment('深海', { textOnly: true, source: b, title: '说明', dependsOn: [1] }),
    ),
  );
  assert.equal(proposal.messages.at(-1)?.kind, 'plan');
  await f.show(proposal.messages.at(-1)!);
  const done = await f.untilPersonal(
    (s) => s.works.length === 2 && s.works.every((w) => w.state === 'completed'),
  );
  assert.equal(done.pending, 0);
  assert.equal(f.reviews.length, 2);
  assert.ok(!JSON.stringify(f.reviews[0].messages).includes('深海'));
  assert.ok(!JSON.stringify(f.reviews[1].messages).includes('BOARD_OUTLINE'));
});

for (const omissions of [1, 2])
  test(
    'a project reviewer omitting the candidate ID ' +
      omissions +
      ' time(s) gets only one independent recheck, never an execution replay',
    { skip: process.platform !== 'darwin' },
    async (t) => {
      const f = await setup(t);
      f.goalFixture.active = true;
      f.goalFixture.missingIds = omissions;
      f.judgments.push({ verdict: 'complete', reason: '已独立核对。', refs: ['file-0', 'goal'] });
      const proposal = await f.submit(
        '在「' + f.project.name + '」写入 evidence.txt 并回读核对内容 BOARD_VALIDATE',
        plan(assignment(f.project.name, { workMode: 'goal', expectFiles: true })),
      );
      await f.show(proposal.messages.at(-1)!);
      const end = await f.untilPersonal((s) =>
        ['blocked', 'completed', 'reported'].includes(s.works[0].state),
      );
      assert.equal(
        end.works[0].state,
        omissions === 1 ? 'completed' : 'blocked',
        JSON.stringify([end.works[0], f.goalFixture]),
      );
      assert.equal(f.goalFixture.calls, 2);
      assert.equal(f.goalFixture.reviews, 2);
      if (omissions === 2) assert.match(end.works[0].detail ?? '', /交付编号/);
      assert.equal(f.reviews.length, omissions === 1 ? 1 : 0);
      assert.equal((await f.good(board(f.projectId))).lanes[0].tasks.length, 1);
    },
  );
