import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Account, type RecordMessage } from '../apps/agent/personal/account.ts';
import { personalReport, reportPresenter, reportReceipt } from '../apps/agent/personal/reports.ts';
import type { PersonalSnapshot } from '../packages/shared/personal-agent.ts';
import { Store } from '../packages/shared/store.ts';
import { SessionWorkspace } from '../apps/agent/session-workspace.ts';
import { fixture } from './helpers/task-board.ts';

const header = '「汇总」已交回 1 个文件。\n\n';
const delivery = { projectId: 'project', sessionId: 'session', taskId: 'task', title: '汇总' };
const project = { id: delivery.projectId, status: 'active', access: 'read' };
const run = {
  id: 'run',
  status: 'completed',
  projectId: project.id,
  sessionId: delivery.sessionId,
};
const message = { id: 'original', role: 'assistant', runId: run.id };
const fields = { kind: 'result' as const, source: message.id, delivery, files: ['报告/汇总.md'] };

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-reports-'));
  const store = new Store(join(dir, 'local.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return new Account(store, 'owner', dir, 'fixture');
}

function seed(a: Account, text: string) {
  a.store.put('project', a.owner, project);
  a.store.put('run', a.owner, { ...run, text });
  return a.store.put('session', a.owner, {
    id: delivery.sessionId,
    projectId: project.id,
    messages: [
      { ...message, text },
      { id: 'later', role: 'assistant', runId: 'later-run', text: '后续独立发言' },
    ],
  });
}

function receipt(a: Account, full: string) {
  seed(a, full);
  const { text, ...extra } = reportReceipt(full);
  return a.say(header + text, { ...fields, ...extra });
}

test('ordinary reports are shown in full without copying them into personal history', async (t) => {
  const a = await setup(t);
  const body =
    '分析。'.repeat(700) + '\n密码：synthetic-value\n中间的完整推导\n' + '证据。'.repeat(700);
  const m = receipt(a, body);
  const shown = reportPresenter(a)(m);
  assert.equal(shown.text, header + body.replace('synthetic-value', '••••••'));
  assert.equal(shown.report?.more, false);
  assert.deepEqual(shown.files, ['报告/汇总.md']);
  assert.equal(personalReport(a, m), shown.text);
  const saved = a.get<RecordMessage>('message', m.id)!;
  assert.ok(saved.text.length < 1100);
  assert.doesNotMatch(saved.text, /中间的完整推导|synthetic-value/);
  assert.equal(saved.text, m.text);
  const short = receipt(a, 'password: synthetic-value');
  assert.equal(short.text, header + 'password: ••••••');
  assert.equal(personalReport(a, short), short.text);
});

test('legacy receipts retain their own prefix and recover code after handoff and later chat', async (t) => {
  const a = await setup(t);
  a.put('work', { id: 'work', revision: 1, state: 'taken' });
  const prefix = '「汇总」已完成，请核对。\n\n';
  const code = '~~~text\n' + '例子\n'.repeat(150) + '~~~';
  const short = '描述\n' + code + '\n结论';
  seed(a, short);
  const compact = a.say(prefix + '描述\n（完整代码见项目会话）\n结论', {
    ...fields,
    workIds: ['work'],
  });
  assert.equal(personalReport(a, compact), prefix + short);
  const body = '前'.repeat(700) + '\n' + code + '\n关键推导\n' + '后'.repeat(700);
  const session = seed(a, body);
  const legacy = a.say(
    prefix + '前'.repeat(690) + '\n\n…（详见项目会话）…\n\n' + '后'.repeat(260),
    { ...fields, workIds: ['work'] },
  );
  assert.equal(reportPresenter(a)(legacy).text, prefix + body);
  a.store.put('session', a.owner, {
    ...session,
    messages: [{ ...message, text: body.replace('关键推导', '改写后的推导') }],
  });
  assert.equal(personalReport(a, legacy), undefined);
  seed(a, '后续独立发言' + body);
  assert.equal(personalReport(a, legacy), undefined);
});

test('source lookup refuses invalid scope, message identity and stale or edited results', async (t) => {
  const a = await setup(t);
  const body = '内容'.repeat(900);
  const m = receipt(a, body);
  const session = seed(a, body);
  const other = new Account(a.store, 'other', a.globalDir, 'fixture');
  assert.equal(personalReport(other, m), undefined);
  for (const change of [
    { role: 'user' as const },
    { hidden: true },
    { localOnly: true },
    { source: 'later' },
    { delivery: { ...delivery, projectId: 'other' } },
  ]) {
    assert.equal(personalReport(a, { ...m, ...change }), undefined);
  }
  for (const change of [
    { archivedAt: 'now' },
    { projectId: 'other' },
    { messages: [{ ...message, role: 'user', text: body }] },
    { messages: [session.messages[0], session.messages[0]] },
    { messages: [session.messages[0], { ...message, role: 'user', text: body }] },
    { messages: [{ ...message, text: body + '新内容' }] },
  ]) {
    a.store.put('session', a.owner, { ...session, ...change });
    assert.equal(personalReport(a, m), undefined);
  }
  a.store.put('session', a.owner, session);
  for (const change of [{ projectId: 'other' }, { status: 'failed' }, { sessionId: 'other' }]) {
    a.store.put('run', a.owner, { ...run, ...change });
    assert.equal(personalReport(a, m), undefined);
  }
  a.store.put('run', a.owner, run);
  for (const change of [{ access: 'revoked' }, { status: 'archived' }]) {
    a.store.put('project', a.owner, { ...project, ...change });
    assert.equal(personalReport(a, m), undefined);
  }
  a.store.put('project', a.owner, project);
  a.configure({ excludedProjects: [project.id] }, 0);
  assert.equal(personalReport(a, m), undefined);
  assert.equal(reportPresenter(a)(m).text, m.text);
});

test('large pages defer excess content to explicit reads', async (t) => {
  const a = await setup(t);
  const m = receipt(a, '段落'.repeat(6000));
  const present = reportPresenter(a);
  const page = Array.from({ length: 12 }, () => present(m));
  assert.equal(page[0].report?.more, false);
  assert.equal(page.at(-1)?.report?.more, true);
  assert.ok(page.reduce((n, item) => n + item.text.length - m.text.length, 0) <= 96000);
});

test('the private report endpoint expands a large report, rechecking access on every read', async (t) => {
  const f = await fixture(t);
  const store = new Store(join(f.dir, 'local.sqlite'));
  try {
    const owner = store.db
      .prepare("SELECT owner FROM records WHERE kind='project' AND id=?")
      .get(f.projectId)?.owner;
    assert.equal(typeof owner, 'string');
    const a = new Account(store, String(owner), f.dir, f.api.app.listeningOrigin);
    const name = '报告/试用记录.md';
    const other = '报告/另一次试用.md';
    const body =
      '说明'.repeat(9000) + '\n密码：synthetic-value\n完整结论见 ' + name + '（v3）。' + other;
    const m = receipt(a, body);
    const docs = (sessionId: string) =>
      new SessionWorkspace(store, f.dir, {
        ownerId: a.owner,
        projectId: project.id,
        sessionId,
        runId: run.id,
      });
    docs(delivery.sessionId).capture('report', name, '核对原始记录');
    docs(delivery.sessionId).capture('report', '未提及.md', '不会随报告发出');
    docs('another').capture('report', other, '其他会话');
    const short = a.say('见 ' + name, fields);
    const page = await f.good<PersonalSnapshot>('/local/personal');
    assert.deepEqual(page.messages.find((item) => item.id === short.id)?.sessionPaths, [name]);
    const shown = page.messages.find((item) => item.id === m.id)!;
    assert.ok(shown.report?.more);
    assert.ok(!('reportHash' in shown));
    assert.doesNotMatch(shown.text, /完整结论/);
    assert.equal(shown.sessionPaths, undefined);
    const url = '/local/personal/messages/' + m.id + '/report';
    const response = await f.call(url);
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.json().text, header + body.replace('synthetic-value', '••••••'));
    assert.deepEqual(response.json().sessionPaths, [name]);
    store.put('project', a.owner, { ...project, access: 'revoked' });
    assert.equal((await f.call(url)).statusCode, 404);
  } finally {
    store.close();
  }
});
