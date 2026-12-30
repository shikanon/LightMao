import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../packages/shared/store.ts';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { coordinatedDesktop, desktopContext, observeDesktopOnly } from '../apps/agent/desktop-runtime.ts';
import { researchTool } from '../apps/agent/personal/work.ts';
import { subagentToolNames } from '../apps/agent/collaboration-policy.ts';
import type { PanelTarget } from '../apps/agent/panel-browser.ts';
import type { ComputerHost } from '../apps/agent/computer/host.ts';
import type { Run, Schedule, Session, LocalBootstrap } from '../packages/shared/types.ts';
import type { PersonalSnapshot } from '../packages/shared/personal-agent.ts';

const unused = async (): Promise<never> => { throw Error('Unexpected live desktop request'); };
const host = (ask: ComputerHost['ask']): ComputerHost => ({
  ask, end() {}, chooseFile: unused, preview: unused, platform: { nativeWindows: true, browsers: ['chrome'] },
});

test('desktop waiters are FIFO and cancellable, a login wait keeps ownership, rejection wakes the next task', async () => {
  const log: string[] = [];
  let resume!: (value: boolean) => void;
  const answer = new Promise<boolean>(resolve => { resume = resolve; });
  const queue = coordinatedDesktop(host(async (run, request) => {
    log.push(run + '-' + request.kind);
    if (request.kind === 'handoff') return answer;
    return run !== 'denied';
  }));
  const ask = (id: string, signal = new AbortController().signal) =>
    queue.ask(id, { kind: 'open', target: 'fixture', detail: '' }, signal, () => {});
  assert(await ask('main'));
  const pending = queue.ask('main', { kind: 'handoff', resume: 'panel', target: 'fixture', detail: '' },
    new AbortController().signal, () => {});
  const cancelled = new AbortController();
  const skip = ask('aborted', cancelled.signal);
  const second = ask('denied');
  const third = ask('next');
  cancelled.abort();
  await assert.rejects(skip, { name: 'AbortError' });
  assert(queue.contended('main'));
  assert.deepEqual(log, ['main-open', 'main-handoff']);
  resume(true);
  assert(await pending);
  assert.deepEqual(log, ['main-open', 'main-handoff']);
  queue.end('main');
  assert.equal(await second, false);
  assert(await third);
  queue.end('next');
  assert.deepEqual(log, ['main-open', 'main-handoff', 'denied-open', 'next-open']);
});

test('parent and worker share one preview destination but can never end the other input lease', async () => {
  const log: string[] = [];
  const queue = coordinatedDesktop({
    ...host(async run => { log.push('ask:' + run); return true; }),
    end: run => log.push('end:' + run),
  });
  const child = queue.worker('attempt');
  const ask = (agent: ComputerHost) => agent.ask('parent', { kind: 'open', target: 'test', detail: '' },
    new AbortController().signal, () => {});
  assert(await ask(queue));
  child.end('parent');
  const ready = ask(child);
  assert(queue.contended('parent'));
  assert.deepEqual(log, ['ask:parent']);
  queue.end('parent');
  assert(await ready);
  queue.end('parent');
  assert.deepEqual(log, ['ask:parent', 'end:parent', 'ask:parent']);
  child.end('parent');
  assert.equal(log.at(-1), 'end:parent');
});

test('the same goal inherits its own profile, browser choice and window without sharing views across scopes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-scope-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'scope.sqlite'));
  try {
    const session = { id: 'session', projectId: 'project' };
    const profile = { id: randomUUID(), name: 'Team', userAgent: '' };
    const id = JSON.stringify(['owner', 'project', 'session']);
    store.put('browser-profile', 'owner', { id, profile });
    store.put('browser-preference', 'owner', { id: 'owner', mode: 'system' });
    const window = { app: 'Fixture', windowId: '42' };
    const first = desktopContext(store, 'owner', session, 'goal');
    first.onWindow(window);
    assert.equal(first.preference, 'system');
    const next = desktopContext(store, 'owner', { ...session, browserPreference: 'panel' }, 'goal');
    assert.equal(next.preference, 'panel');
    assert.deepEqual(next.profile, profile);
    assert.deepEqual(next.window, window);
    assert.equal(desktopContext(store, 'other', session, 'goal').window, undefined);
    assert.equal(desktopContext(store, 'owner', session, 'other').window, undefined);
    assert.equal(desktopContext(store, 'owner', { ...session, id: 'other' }, 'goal').window, undefined);
    const isolated = desktopContext(store, 'owner', { ...session, browserMode: 'isolated' });
    assert.equal(isolated.preference, 'panel');
    assert.equal(isolated.profile?.id, 'isolated');
  } finally { store.close(); }
});

test('read-only research and delegated roles get observation tools without action authority', () => {
  const role = { id: 'qa', name: 'QA', kind: 'tester' as const, writePaths: [] };
  const scope = { gameTeamActive: false };
  assert(!subagentToolNames(role, scope).includes('computer_session'));
  const capabilities = ['computer', 'browser'] as const;
  const observe = subagentToolNames({ ...role, capabilities: [...capabilities] }, scope);
  const implementation = subagentToolNames({ ...role, kind: 'implementer', capabilities: [...capabilities] }, scope);
  for (const name of ['computer_session', 'computer_observe', 'browser_open', 'browser_observe']) {
    assert(researchTool(name) && observe.includes(name));
  }
  for (const name of ['computer_action', 'browser_action']) {
    assert(!researchTool(name) && !observe.includes(name));
    assert(implementation.includes(name));
  }
  assert(observeDesktopOnly(false, false, true, { global: 'read-only' }));
  assert(observeDesktopOnly(true, false, true, 'normal'));
  assert(observeDesktopOnly(false, true, true, 'normal'));
  assert(observeDesktopOnly(false, false, false, 'normal'));
  assert(!observeDesktopOnly(false, false, true, 'normal'));
});

test('scheduled, board and goal continuations reach a background panel; plans and personal research only observe', { timeout: 45_000 }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'lm-desktop-entry-'));
  const history: string[][] = [], tabs: PanelTarget[] = [], privateText: boolean[] = [];
  let step = 0, plan = false, projectName = '', reviews = 0, resumed = false;
  let continuation: { run?: string; background?: boolean; tools: string[] } | undefined;
  const provider = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (body.stream === false) {
      const content = JSON.stringify(++reviews === 1 ? {
        action: 'continue', summary: '需要复查网页状态。',
        newAttempts: [{ hypothesis: '网页处理可能尚未完成', steps: ['观察原标签页。'], successSignal: '看到最新状态。' }],
        completionAssessment: { status: 'not_ready', explanation: '尚未核实。', missingEvidence: ['最新状态'] },
      } : {
        action: 'needs_user', summary: '已完成观察，停止测试。', newAttempts: [], question: '是否结束这里的测试？',
        completionAssessment: { status: 'unknown', explanation: '还需用户判断。', missingEvidence: ['用户选择'] },
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'review', object: 'chat.completion', choices: [
        { message: { role: 'assistant', content }, finish_reason: 'stop' },
      ], usage: { prompt_tokens: 50, completion_tokens: 30, total_tokens: 80 } }));
      return;
    }
    if (JSON.stringify(body.messages.at(-1)?.content).includes('currentUser')) {
      const content = JSON.stringify({ kind: 'plan', confirm: false, items: [{
        title: '核对网页', projectName, objective: '核对网页', intent: 'research', acceptance: ['看到网页内容'],
      }] });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const last of [false, true]) {
        const data = { id: 'personal', model: body.model, choices: [
          { index: 0, delta: last ? {} : { role: 'assistant', content }, finish_reason: last ? 'stop' : null },
        ] };
        res.write('data: ' + JSON.stringify(data) + '\n\n');
      }
      res.end('data: [DONE]\n\n');
      return;
    }
    const tools = (body.tools ?? []).map((t: { function: { name: string } }) => t.function.name);
    history.push(tools);
    privateText.push(JSON.stringify(body.messages).includes('private-page-ready'));
    const call = reviews === 1 && !resumed ? { name: 'browser_observe', args: {} } : [
      ...plan ? [] : [{ name: 'load_capabilities', args: { groups: ['browser', 'computer'] } }],
      { name: 'browser_open', args: { url: 'https://example.org/fixture' } },
    ][step++];
    const delta = call ? {
      role: 'assistant', tool_calls: [{ index: 0, id: randomUUID(), type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) } }],
    } : { role: 'assistant', content: '已读取网页。' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const last of [false, true]) {
      const data = { id: 'fixture', model: body.model, choices: [
        { index: 0, delta: last ? {} : delta, finish_reason: last ? call ? 'tool_calls' : 'stop' : null },
      ] };
      res.write('data: ' + JSON.stringify(data) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>(done => provider.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir, demo: true, arkKey: 'fixture',
    arkBase: 'http://127.0.0.1:' + (provider.address() as { port: number }).port });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({ dataDir, apiUrl: api.app.listeningOrigin, tickMs: 80,
    computerHost: host(async () => true),
    panelBrowser: target => {
      tabs.push(target);
      return {
        initBrowser: async url => ({
          visible: !target.background, background: !!target.background, sandbox: true,
          contextIsolation: true, nodeIntegration: false, viewport: { width: 1000, height: 800 },
          canGoBack: false, canGoForward: false,
          observation: { id: 'one', url, title: 'Fixture', text: 'private-page-ready', actions: [] },
        }),
        browserVisible: async () => true, idle() {},
        browserObserve: async () => {
          resumed = true;
          return { visible: false, background: true, sandbox: true, contextIsolation: true, nodeIntegration: false,
            viewport: { width: 1000, height: 800 }, canGoBack: false, canGoForward: false,
            observation: { id: 'two', url: 'https://example.org/fixture', title: 'Fixture', text: 'reconnected', actions: [] } };
        },
        browserInput: unused, screenshot: unused,
        reveal: async (_handoff, run, background) => {
          if (reviews && run !== target.run) continuation = { run, background, tools: history.at(-1)! };
        },
        close: async () => {}, done: new Promise<void>(() => {}),
      };
    },
  });
  t.after(async () => {
    await local.app.close();
    await api.app.close();
    provider.closeAllConnections();
    provider.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  async function request<T>(url: string, payload?: object) {
    const response = await local.app.inject({ url, headers: { authorization: 'Bearer ' + login.token },
      method: payload ? 'POST' : 'GET', payload });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<T>();
  }
  const project = (await request<LocalBootstrap>('/local/bootstrap')).projects[0];
  const projectId = project.id;
  projectName = project.name;
  const prompt = '检查当前站点的任务进度。';
  const session = () => request<Session>('/local/sessions', { projectId });
  const settle = async (sessionId: string) => {
    for (let i = 0; i < 250; i++) {
      const run = local.store.list<Run>('run', login.user.id).find(r => r.sessionId === sessionId);
      if (run && run.status !== 'running') return run;
      await delay(45);
    }
    assert.fail('run did not finish');
  };
  for (const kind of ['scheduled', 'board', 'plan', 'personal']) {
    step = 0;
    history.length = 0;
    privateText.length = 0;
    plan = kind === 'plan';
    let sessionId: string;
    if (kind === 'scheduled') {
      const task = await request<Schedule>('/local/schedules', {
        projectId, name: 'fixture', prompt, mode: 'ark', enabled: true, timezone: 'UTC',
        frequency: 'interval', intervalMinutes: 60, time: '09:00',
      });
      sessionId = (await request<{ run: Run }>('/local/schedules/' + task.id + '/run', {})).run.sessionId;
    } else if (kind === 'personal') {
      const state = async (ready: (s: PersonalSnapshot) => boolean) => {
        for (let i = 0; i < 160; i++) {
          const snapshot = await request<PersonalSnapshot>('/local/personal');
          if (ready(snapshot)) return snapshot;
          await delay(40);
        }
        assert.fail('personal dispatch stalled');
      };
      await request('/local/personal/messages', { requestId: randomUUID(), attachmentIds: [],
        text: '请在「' + projectName + '」项目用内置浏览器只读查看 https://example.org/fixture 并核对网页内容。' });
      const message = (await state(s => !s.turn)).messages.at(-1)!;
      assert.equal(message.kind, 'plan', message.text);
      await request('/local/personal/presented', { id: message.id, digest: message.planDigest, windowId: randomUUID() });
      sessionId = (await state(s => !!s.works[0]?.sessionId)).works[0].sessionId!;
    } else {
      sessionId = (await session()).id;
      if (plan) await request('/local/sessions/' + sessionId + '/runs', { prompt, mode: 'ark', workMode: 'plan' });
      else {
        await request('/local/browser-preference', {
          project: projectId, session: sessionId, profile: { id: randomUUID(), name: 'Fixture', userAgent: '' },
        });
        await request('/local/board/lanes', { projectId, name: 'Fixture', sessionId, tasks: [{ prompt }] });
      }
    }
    const run = await settle(sessionId);
    const reason = JSON.stringify({ kind, error: run.error, history, privateText });
    assert(history.some(names => names.includes('computer_session') && names.includes('browser_open')), reason);
    assert.equal(tabs.at(-1)?.session, sessionId, reason);
    assert.equal(tabs.at(-1)?.background, !plan);
    if (kind === 'board') assert.equal(tabs.at(-1)?.profile?.name, 'Fixture');
    assert(privateText.includes(true), reason);
    const readOnly = plan || kind === 'personal';
    assert.equal(history.some(names => names.includes('browser_action')), !readOnly, reason);
    if (readOnly) assert(!history.some(names => names.includes('computer_action')));
  }
  const goalSession = await session();
  step = 0;
  resumed = false;
  history.length = 0;
  const total = tabs.length;
  await request('/local/sessions/' + goalSession.id + '/runs', {
    prompt: '使用 https://example.org/fixture 核对页面任务状态并给出报告。', mode: 'ark', workMode: 'goal',
  });
  for (let i = 0; i < 240 && !resumed; i++) await delay(40);
  const state = local.workflows.goal(login.user.id, goalSession.id);
  assert(resumed, JSON.stringify({ reviews, history: history.slice(-5), status: state?.status, reason: state?.reason }));
  assert.equal(tabs.length, total + 1, 'continuation must observe the existing tab instead of opening another');
  assert(reviews > 0 && continuation?.run && continuation.background);
  assert(continuation.tools.includes('computer_session') && continuation.tools.includes('browser_observe'));
});
