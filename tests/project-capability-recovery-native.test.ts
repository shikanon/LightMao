import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import type { Run } from '../packages/shared/types.ts';

test('project preview and next-turn writer recovery through the local agent and gateway', {
  skip: !['win32', 'darwin'].includes(process.platform), timeout: 60000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-project-recovery-'));
  const requests: { names: string[]; messages: string }[] = [];
  const page = '<!doctype html><body style="background:linear-gradient(120deg,#114477,#abcdef);height:100vh">authorized retry</body>';
  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const n = requests.push({
      names: body.tools.map((tool: { function: { name: string } }) => tool.function.name),
      messages: JSON.stringify(body.messages),
    });
    const call = n === 1 ? { name: 'load_capabilities', args: { groups: ['code'] } }
      : n <= 3 ? { name: 'write_file', args: {
        path: 'index.html', content: n === 2 ? 'must never run' : page, createOnly: true,
      } } : undefined;
    const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'recovery-' + n,
      type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
      : { role: 'assistant', content: '已完成。' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const final of [false, true]) res.write('data: ' + JSON.stringify({
      id: 'local-test', object: 'chat.completion.chunk', created: 1, model: 'local-fixture',
      choices: [{ index: 0, delta: final ? {} : delta, finish_reason: final ? call ? 'tool_calls' : 'stop' : null }],
      ...(final ? { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } } : {}),
    }) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  t.after(async () => {
    upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    await rm(dir, { recursive: true, force: true });
  });
  const api = await createApi({ dataDir: join(dir, 'api'), demo: true, arkKey: 'explicit-unpaid-fixture',
    arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port + '/api/v3' });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({ dataDir: join(dir, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'writer'])
      assert.equal((await api.app.inject({ method: 'PATCH', url: '/api/plugins/' + id, headers,
        payload: { installed: true, enabled: true } })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    const post = async (url: string, payload: object) => {
      const res = await local.app.inject({ method: 'POST', url, headers, payload });
      assert.equal(res.statusCode, 200, res.body);
      return res.json();
    };
    const project = await post('/local/projects', { name: '项目工具测试', engine: 'Three.js', description: '' });
    const session = await post('/local/sessions', { projectId: project.id });
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><circle r="5"/></svg>';
    await writeFile(join(project.root, 'ui-main.svg'), svg);
    const item = await post('/local/projects/' + project.id + '/artifacts', { path: 'ui-main.svg', sessionId: session.id });
    const preview = await local.app.inject({ url: '/local/artifacts/' + item.id + '/content', headers });
    assert.equal(preview.statusCode, 200);
    assert.equal(preview.headers['content-type'], 'image/svg+xml');
    assert.equal(preview.body, svg);
    const run = await post('/local/sessions/' + session.id + '/runs', {
      prompt: '请在当前目录放一个 index.html 入口页。', mode: 'ark', workMode: 'act', skillIds: [],
    });
    const current = () => local.store.get<Run>('run', run.id, login.user.id)!;
    const deadline = Date.now() + 35000;
    while (current().status === 'running' && Date.now() < deadline) await delay(25);
    assert.equal(current().status, 'completed', current().error);
    assert.equal(requests.length, 5);
    assert(!requests[1].names.includes('write_file'));
    assert(requests[2].names.includes('write_file'));
    assert(requests[2].messages.includes('已按需加载 project'));
    assert(requests[4].messages.includes('提交前已在本地采集实际输出'));
    assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), page);
  } finally {
    await local.app.close();
    await api.app.close();
  }
});
