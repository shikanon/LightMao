import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { Store } from '../packages/shared/store.ts';
import { now, type Project, type SessionView } from '../packages/shared/types.ts';
import type { PersonalSnapshot } from '../packages/shared/personal-agent.ts';
import { Account, setupIndex } from '../apps/agent/personal/account.ts';
import { materials, recallReport, sessionCandidates } from '../apps/agent/personal/context.ts';
import { proposal } from '../apps/agent/personal/model.ts';
import { preparePlan, publish } from '../apps/agent/personal/plan.ts';
import { reportReceipt } from '../apps/agent/personal/reports.ts';
import { fixture } from './helpers/task-board.ts';

function plan(extra: object = {}) {
  const parsed = proposal.parse({
    kind: 'plan',
    confirm: false,
    items: [{ intent: 'execute', title: '整理文稿', objective: '补充文稿', ...extra }],
  });
  assert.equal(parsed.kind, 'plan');
  return parsed;
}

test('model routing binds a shown existing chat, continues its delivery, or opens a fresh chat', async (t) => {
  const outputs: unknown[] = [];
  const prompts: string[] = [];
  const f = await fixture(t, undefined, true, (body) => {
    prompts.push(JSON.stringify(body.messages.at(-1)?.content));
    return outputs.shift();
  });
  const base = '/local/personal';
  const promptMaterials = () => {
    const content = JSON.parse(prompts.at(-1)!);
    return JSON.parse(typeof content === 'string' ? content : content[0].text).materials;
  };
  const until = async (ready: (s: PersonalSnapshot) => boolean) => {
    const deadline = Date.now() + 14000;
    for (;;) {
      const state = await f.good<PersonalSnapshot>(base);
      if (ready(state)) return state;
      if (Date.now() > deadline) assert.fail(JSON.stringify(state.messages.slice(-2)));
      await wait(30);
    }
  };
  const send = async (text: string, ...responses: unknown[]) => {
    outputs.push(...responses);
    await f.good(base + '/messages', { requestId: randomUUID(), text, attachmentIds: [] });
    return until((s) => !s.turn);
  };
  const run = async (state: PersonalSnapshot) => {
    const m = state.messages.at(-1)!;
    assert.equal(m.kind, 'plan', m.text);
    await f.good(base + '/presented', { id: m.id, digest: m.planDigest, windowId: randomUUID() });
    return until((s) => s.messages.some((v) => v.seq > m.seq && v.kind === 'result'));
  };
  const projectName = f.project.name;
  const old = await send(
    '请在「' + projectName + '」接着之前的文稿继续写。',
    plan({
      sessionId: f.sessionId,
      constraints: ['保留原有标题'],
    }),
  );
  assert.match(prompts.at(-1)!, new RegExp(f.sessionId));
  const first = await run(old);
  const work = first.works[0];
  assert.equal(work.sessionId, f.sessionId);
  assert.equal(work.state, 'reported');
  const next = await send('再加两段。', plan({ workId: work.id }));
  assert.deepEqual(promptMaterials().replyTo.workIds, [work.id]);
  assert.match(next.messages.at(-1)!.text, /保留原有标题/);
  const second = await run(next);
  assert.equal(second.works[0].id, work.id);
  assert.equal(second.works[0].sessionId, f.sessionId);
  assert.equal(second.works[0].revision, work.revision + 1);
  const path = '/local/sessions/' + f.sessionId;
  await f.good(path);
  const current = async () =>
    (await f.good<PersonalSnapshot>(base)).works.find((w) => w.id === work.id);
  assert.equal((await current())?.state, 'reported');
  await f.good(path + '/runs', { mode: 'ark', prompt: '我直接补一段。' });
  const deadline = Date.now() + 12000;
  while ((await f.good<SessionView>(path)).activeRunId) {
    if (Date.now() > deadline) assert.fail('Manual follow-up did not finish');
    await wait(30);
  }
  assert.equal((await current())?.state, 'taken');
  const resumed = await run(
    await send('接着原来的文稿整理新的提纲。', plan({ sessionId: f.sessionId })),
  );
  assert.equal(
    promptMaterials().sessionCandidates.find(
      (c: { sessionId: string }) => c.sessionId === f.sessionId,
    )?.related,
    true,
  );
  const rebound = resumed.works.find((w) => w.sessionId === f.sessionId && w.id !== work.id);
  assert.equal(rebound?.state, 'reported');
  assert.equal((await current())?.state, 'taken');
  const explanation = await send(
    '提纲第二节具体讲什么？',
    { kind: 'lookup', workId: rebound.id, query: '第二节' },
    { kind: 'reply', text: '这里补充解释。' },
  );
  assert.equal(explanation.messages.at(-1)?.projectSessionId, f.sessionId);
  assert.equal(promptMaterials().lookup.report.workId, rebound.id);
  const revision = await run(await send('继续做。', plan({ workId: rebound.id })));
  assert.deepEqual(promptMaterials().replyTo.workIds, [rebound.id]);
  assert.equal(revision.works.find((w) => w.id === rebound.id)?.revision, rebound.revision + 1);
  const independent = await run(await send('另起一个任务，写首短诗。', plan()));
  const fresh = independent.works.find((w) => w.id !== work.id && w.id !== rebound.id);
  assert.ok(fresh?.sessionId);
  assert.notEqual(fresh.sessionId, f.sessionId);
  const forged = await send(
    '在「' + projectName + '」另写一篇。',
    plan({ sessionId: f.sessionId }),
  );
  assert.match(forged.messages.at(-1)!.text, /历史会话/);
  const unrelated = await f.good<SessionView>('/local/sessions', {
    projectId: f.projectId,
    title: '北极星独立稿',
  });
  const found = await send(
    '北极星独立稿之前在哪个会话？',
    { kind: 'lookup', query: '北极星独立稿' },
    { kind: 'reply', text: '已找到之前的文稿会话。' },
  );
  assert.equal(found.messages.at(-1)?.projectSessionId, unrelated.id);
  const separate = await run(await send('继续改这篇。', plan({ sessionId: unrelated.id })));
  assert.ok(separate.works.some((w) => w.sessionId === unrelated.id && w.state === 'reported'));
});

test('session selection is scoped, reports can be queried without replaying whole chats, and released work stays retired', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'personal-routing-'));
  const store = new Store(join(dir, 'local.sqlite'));
  setupIndex(store);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const a = new Account(store, 'first', dir, 'https://test.invalid');
  const project: Project = {
    id: 'project',
    name: '文档',
    description: '',
    engine: 'general',
    root: dir,
    createdAt: now(),
  };
  store.put('project', a.owner, project);
  const hidden = { ...project, id: 'excluded', name: '私人' };
  const projects = [project, hidden];
  a.configure({ excludedProjects: [hidden.id] }, a.preferences().revision);
  const session = {
    id: 'first-chat',
    title: '草稿 密码：fake-secret',
    projectId: project.id,
    updatedAt: now(),
  };
  const body = '开篇'.repeat(1200) + '第二节 变更范围 密码：sample-value\n结论';
  store.put('session', a.owner, {
    ...session,
    messages: [{ id: 'source', role: 'assistant', text: body, runId: 'run' }],
  });
  store.put('run', a.owner, {
    id: 'run',
    status: 'completed',
    sessionId: session.id,
    projectId: project.id,
  });
  store.put('session', a.owner, { ...session, id: 'archived', archivedAt: now() });
  store.put('session', a.owner, { ...session, id: 'hidden', projectId: hidden.id });
  store.put('session', a.owner, { ...session, id: 'busy' });
  store.put('session', 'someone-else', { ...session, id: 'foreign' });
  const board = {
    canDelegateSession: (_owner: string, _projectId: string, id: string) => id !== 'busy',
  };
  const msg = a.say('请继续整理「文档」项目的方案。', { role: 'user' });
  const choices = sessionCandidates(a, projects, msg, undefined, board, [
    'foreign',
    'hidden',
    'archived',
    'busy',
  ]);
  assert.deepEqual(
    choices.map((c) => c.sessionId),
    [session.id],
  );
  assert.doesNotMatch(JSON.stringify(choices), /fake-secret|第二节/);
  const prepare = (extra: object) =>
    preparePlan(a, projects, plan(extra), msg, new Map(), undefined, choices);
  assert.throws(() => prepare({ sessionId: 'foreign' }), /历史会话/);
  assert.throws(() => prepare({ sessionId: session.id, projectId: hidden.id }), /历史会话/);
  const draft = prepare({ sessionId: session.id });
  const original = draft.work[0];
  publish(a, draft.work, false);
  const done = a.update(a.work(original.id), { state: 'completed' });
  const delivery = { sessionId: session.id, projectId: project.id, taskId: 'task', title: '提纲' };
  const receipt = reportReceipt(body);
  const result = a.say(receipt.text, {
    kind: 'result',
    source: 'source',
    delivery,
    workIds: [done.id],
    reportHash: receipt.reportHash,
  });
  const follow = a.say('展开第二节。', { role: 'user' });
  const { visible, context } = materials(a, projects, follow, result);
  assert.doesNotMatch(JSON.stringify(context), /变更范围|sample-value/);
  const report = recallReport(a, done.id, '第二节', visible, result);
  assert.match(report!.text, /变更范围/);
  assert.doesNotMatch(report!.text, /sample-value/);
  assert.equal(report!.partial, true);
  const paraphrase = recallReport(a, done.id, '第二点', visible, result);
  assert.equal(paraphrase?.matched, false);
  assert.equal(paraphrase?.partial, false);
  assert.match(paraphrase!.text, /变更范围/);
  assert.doesNotMatch(paraphrase!.text, /sample-value/);
  assert.equal(recallReport(a, done.id, '第二节', new Map(), result), undefined);
  assert.equal(recallReport(a, done.id, '第二节', visible, result, hidden.id), undefined);
  assert.deepEqual(sessionCandidates(a, projects, follow, result, board), []);
  const explanation = a.say('解释了第二节。');
  const revise = a.say('把这部分再扩写。', { role: 'user' });
  const revision = preparePlan(
    a,
    projects,
    plan({ workId: done.id }),
    revise,
    visible,
    explanation,
  );
  assert.equal(revision.work[0].sessionId, session.id);
  assert.deepEqual(revision.work[0].sourceTexts, [msg.text, revise.text]);
  const retired = a.update(done, { state: 'taken' });
  assert.equal(recallReport(a, done.id, '第二节', visible, result), undefined);
  const newMsg = a.say('请沿用这个会话制作新提纲。', { role: 'user', replyTo: result.id });
  const available = sessionCandidates(a, projects, newMsg, result, board);
  assert.equal(available[0]?.sessionId, session.id);
  const latest = new Map([[done.id, retired.version]]);
  assert.throws(
    () => preparePlan(a, projects, plan({ workId: done.id }), newMsg, latest, result),
    /接管/,
  );
  const resumed = preparePlan(
    a,
    projects,
    plan({ sessionId: session.id }),
    newMsg,
    latest,
    result,
    available,
  );
  assert.notEqual(resumed.work[0].id, done.id);
  assert.equal(resumed.work[0].instructions, newMsg.text);
  assert.equal(a.work(done.id).state, 'taken');
});
