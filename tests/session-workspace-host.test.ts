import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import type {
  WorkspaceRef,
  WorkspaceRequest,
  WorkspaceResponse,
} from '../packages/shared/session-workspace.ts';
import type { Run } from '../packages/shared/types.ts';

type Wire = {
  messages: { role: string; content: string }[];
  tools: { function: { name: string; parameters: { properties: Record<string, unknown> } } }[];
};
type Call = { name: string; args: object };
type Scenario = (body: Wire, child: boolean) => Promise<Call | string> | Call | string;
const action = (args: WorkspaceRequest): Call => ({ name: 'session_files', args });
const declaration = (body: Wire) =>
  body.tools.find((t) => t.function.name === 'session_files')?.function;
function result(body: Wire): WorkspaceResponse {
  const content = body.messages.findLast((m) => m.role === 'tool')?.content ?? '';
  assert(content.includes('[工具完成] session_files'), content);
  return JSON.parse(content.slice(content.indexOf('{'), content.lastIndexOf('}') + 1));
}

// The upstream is the only scripted component. The declarations, tool guard,
// Agent dispatch, session storage, API and delivery all use the real host.
async function host(t: TestContext, reply: Scenario) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-session-host-'));
  const errors: unknown[] = [];
  let sequence = 0;
  const upstream = createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw) as Wire;
      const child = body.messages.some(
        (m) => m.role === 'system' && m.content.includes('你是 LightMao 的独立子 Agent'),
      );
      const answer = await reply(body, child);
      const call = typeof answer === 'string' ? undefined :
        ['plan_subagents', 'delegate_subagent'].includes(answer.name)
          ? { name: 'invoke_capability', args: { tool: answer.name, arguments: answer.args } }
          : answer;
      if (call)
        assert(
          body.tools.some((t) => t.function.name === call.name),
          'tool not declared: ' + call.name,
        );
      const id = 'workspace-' + ++sequence;
      const delta = call
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id,
                type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.args) },
              },
            ],
          }
        : { role: 'assistant', content: answer };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const end of [false, true])
        res.write(
          'data: ' +
            JSON.stringify({
              id,
              model: 'fixture',
              object: 'chat.completion.chunk',
              created: 1,
              choices: [
                {
                  index: 0,
                  delta: end ? {} : delta,
                  finish_reason: end ? (call ? 'tool_calls' : 'stop') : null,
                },
              ],
            }) +
            '\n\n',
        );
      res.end('data: [DONE]\n\n');
    } catch (error) {
      errors.push(error);
      res.writeHead(400).end('unexpected local test request');
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  const address = upstream.address();
  assert(address && typeof address === 'object');
  const api = await createApi({
    dataDir: join(dir, 'api'),
    demo: true,
    arkKey: 'unpaid-test-only',
    arkBase: 'http://127.0.0.1:' + address.port + '/api/v3',
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({
    dataDir: join(dir, 'agent'),
    apiUrl: api.app.listeningOrigin,
    tickMs: 3600000,
  });
  t.after(async () => {
    await local.app.close();
    await api.app.close();
  });
  const login = (
    await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
  ).json();
  const headers = { authorization: 'Bearer ' + login.token };
  const plugin = await api.app.inject({
    method: 'PATCH',
    url: '/api/plugins/collaboration',
    headers,
    payload: { installed: true, enabled: true },
  });
  assert.equal(plugin.statusCode, 200, plugin.body);
  async function send(url: string, payload?: object) {
    const response = await local.app.inject({
      method: payload ? 'POST' : 'GET',
      url,
      headers,
      payload,
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  }
  const project = (await send('/local/bootstrap')).projects[0];
  const session = await send('/local/sessions', { projectId: project.id });
  const url = '/local/sessions/' + session.id;
  const run = async (prompt: string) => {
    const { id } = await send(url + '/runs', {
      prompt,
      mode: 'ark',
      workMode: 'act',
      expertTeamChoice: 'none',
    });
    const end = Date.now() + 30000;
    while (Date.now() < end) {
      if (errors.length) throw errors[0];
      const current = local.store.get<Run>('run', id, login.user.id);
      if (current?.endedAt) {
        assert.equal(current.status, 'completed', current.error);
        return current;
      }
      await delay(20);
    }
    assert.fail('host did not finish');
  };
  return {
    run,
    files: (input: WorkspaceRequest): Promise<WorkspaceResponse> => send(url + '/workspace', input),
    tasks: () => local.collaboration.tasks(login.user.id, session.id),
  };
}

test(
  'a real SDK request carries one rebuilt workspace and delivers the exact revised document',
  { timeout: 45000 },
  async (t) => {
    let step = 0;
    let id = '';
    const full = '# 完整报告\n\n已核验的内容。';
    const { run, files } = await host(t, (body, child) => {
      assert.equal(child, false);
      assert(declaration(body));
      assert(body.tools.length <= 64);
      switch (++step) {
        case 1:
          return action({
            action: 'create',
            path: '报告.md',
            text: '# 完整报告\n\n待核验的内容。',
          });
        case 2:
          id = result(body).item!.id;
          return action({ action: 'edit', id, version: 1, oldText: '待核验', text: '已核验' });
        case 3:
          assert.equal(result(body).item?.version, 2);
          return action({ action: 'rebuild', id, version: 2, summary: '只核对报告中的结论' });
        case 4: {
          const note = body.messages.find(
            (m) => m.role === 'assistant' && m.content?.includes('会话工作资料'),
          );
          assert(note);
          assert.match(note.content, /已核验的内容/);
          assert.match(note.content, /只核对报告中的结论/);
          assert.match(note.content, /本轮保留标题/);
          assert.doesNotMatch(body.messages[0].content, /已核验的内容/);
          return action({ action: 'read', id, version: 2 });
        }
        case 5:
          assert(
            !body.messages.some(
              (m) => m.role === 'assistant' && m.content?.includes('会话工作资料'),
            ),
          );
          assert.equal(result(body).text, full);
          return action({ action: 'submit', id, version: 2 });
        case 6:
          return action({ action: 'read', id, version: 2 });
        case 7:
          assert.equal(result(body).text, full);
          return '上次交付的是第二版。';
        default:
          assert.fail('unexpected provider request ' + step);
      }
    });
    const completed = await run('本轮保留标题，用会话文件写一份报告，提交修订版。');
    assert.equal(step, 5);
    assert.equal(completed.text, full);
    const item = (await files({ action: 'read', id, version: 2 })).item!;
    assert.equal(item.review?.outcome, 'accepted');
    assert.equal(item.review?.runId, completed.id);
    assert(item.deliveredAt);
    assert.equal(item.renderedAt, undefined);
    assert.deepEqual(completed.workspaceDelivery, { id, version: 2 });
    await files({ action: 'rendered', id, version: 2 });
    const firstDisplay = (await files({ action: 'read', id, version: 2 })).item?.renderedAt;
    assert.ok(firstDisplay);
    await files({ action: 'rendered', id, version: 2 });
    assert.equal((await files({ action: 'read', id, version: 2 })).item?.renderedAt, firstDisplay);
    assert(!(await files({ action: 'read', id, version: 1 })).item?.deliveredAt);
    assert.equal((await run('继续核对上次报告。')).text, '上次交付的是第二版。');
  },
);

test(
  'a real delegated reviewer can hand off a candidate but only the parent sees and merges it',
  {
    // Delegation snapshots the project through the native isolated executor.
    skip: process.platform !== 'darwin' && 'requires the macOS isolation runner',
    timeout: 45000,
  },
  async (t) => {
    let main = 0,
      worker = 0;
    let candidate: WorkspaceRef;
    const { run, files, tasks } = await host(t, async (body, child) => {
      if (child) {
        const entry = declaration(body);
        assert(entry);
        assert.deepEqual(Object.keys(entry.parameters.properties).sort(), [
          'action',
          'path',
          'text',
        ]);
        assert(!body.messages.some((m) => m.content?.includes('PRIVATE_PARENT_ONLY')));
        if (++worker === 1)
          return action({ action: 'candidate', path: '子任务.md', text: '独立资料' });
        assert.equal(worker, 2);
        const content = body.messages.findLast((m) => m.role === 'tool')?.content ?? '';
        assert(content.includes('session_files'), content);
        const row = JSON.parse(content.slice(content.indexOf('{'), content.lastIndexOf('}') + 1));
        candidate = { id: row.id, version: row.version };
        return '候选资料已交接。';
      }
      switch (++main) {
        case 1:
          return action({ action: 'create', path: '内部资料.md', text: 'PRIVATE_PARENT_ONLY' });
        case 2:
          return { name: 'load_capabilities', args: { groups: ['collaboration'] } };
        case 3:
          return {
            name: 'plan_subagents',
            args: {
              objective: '检查资料交接',
              milestones: ['整理候选文件'],
              roles: [{ id: 'review', name: '资料复查', kind: 'reviewer', writePaths: [] }],
            },
          };
        case 4:
          return {
            name: 'delegate_subagent',
            args: {
              roleId: 'review',
              objective: '整理一份会话候选资料',
              acceptance: '仅提交候选文件',
              writePaths: [],
            },
          };
        case 5: {
          const deadline = Date.now() + 15000;
          while (Date.now() < deadline && !['reported', 'interrupted'].includes(tasks()[0]?.status ?? ''))
            await delay(35);
          const task = tasks()[0];
          assert.equal(task?.status, 'reported', task?.summary);
          assert(candidate);
          return action({ action: 'list' });
        }
        case 6: {
          assert(result(body).items?.some((i) => i.kind === 'candidate' && i.id === candidate.id));
          return action({ action: 'read', ...candidate });
        }
        case 7:
          assert.equal(result(body).text, '独立资料');
          return action({ action: 'merge', ...candidate });
        case 8:
          assert.equal(result(body).item?.kind, 'file');
          return '已合并候选资料。';
        default:
          assert.fail('unexpected parent request ' + main);
      }
    });
    const current = await run('委派一个资料复查角色整理一份候选资料，主流程接收。');
    assert.equal(current.text, '已合并候选资料。');
    assert.equal(worker, 2);
    const active = await files({ action: 'list' });
    assert(active.items?.some((i) => i.kind === 'file' && i.path === '子任务.md'));
    assert(!active.items?.some((i) => i.kind === 'candidate'));
  },
);

test(
  'an explicit record_progress in a short session creates a readable stage file',
  { timeout: 45000 },
  async (t) => {
    let step = 0;
    const { run, files } = await host(t, (body) => {
      switch (++step) {
        case 1:
          assert(!body.tools.some((t) => t.function.name === 'record_progress'));
          return { name: 'load_capabilities', args: { groups: ['progress'] } };
        case 2:
          return {
            name: 'record_progress',
            args: { summary: '已找到原始资料', gaps: ['核对第二份'] },
          };
        case 3:
          assert(body.messages.findLast((m) => m.role === 'tool')?.content.includes('progress.md'));
          return { name: 'read_progress', args: {} };
        case 4: {
          const note = body.messages.findLast((m) => m.role === 'tool')?.content;
          assert.match(note ?? '', /已找到原始资料/);
          assert.match(note ?? '', /核对第二份/);
          return '已保存进度。';
        }
        default:
          assert.fail('unexpected provider request ' + step);
      }
    });
    const current = await run('记下资料整理进度。');
    const progress = (await files({ action: 'list' })).items?.find((i) => i.kind === 'progress');
    assert(progress);
    assert.equal(progress.runId, current.id);
    const content = await files({ action: 'read', id: progress.id, version: progress.version });
    assert.match(content.text ?? '', /已找到原始资料/);
    assert.equal(progress.deliveredAt, undefined);
  },
);

test(
  'disabling automatic copies keeps chat output usable without creating extra workspace files',
  { timeout: 30000 },
  async (t) => {
    const { run, files } = await host(t, () => '仅保留聊天原文');
    await files({ action: 'autoSave', value: false });
    const answer = await run('请直接回答。');
    assert.equal(answer.text, '仅保留聊天原文');
    const list = await files({ action: 'list', scope: 'all' });
    assert.equal(list.autoSave, false);
    assert.deepEqual(list.items, []);
    await files({ action: 'autoSave', value: true });
    await run('再回答一次。');
    const visible = await files({ action: 'list', scope: 'delivered' });
    assert.equal(visible.items?.length, 1);
    assert.equal(visible.items![0].kind, 'answer');
  },
);
