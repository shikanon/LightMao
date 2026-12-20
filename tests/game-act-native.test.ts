import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import type { Run, Project, Session } from '../packages/shared/types.ts';

test(
  'Three.js Act retries a false completion, commits a fix and preserves it on regression',
  { skip: process.platform !== 'darwin', timeout: 120_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-game-act-'));
    const html = '<body style="background:linear-gradient(45deg,#000,#eef)"></body>';
    const black = '<body style="background:black"></body>';
    const calls = [
      { name: 'list_files', args: {} },
      { name: 'list_files', args: { path: '.' } },
      { name: 'list_files', args: {} },
      { name: 'write_file', args: { path: 'index.html', content: black } },
      undefined,
      { name: 'edit_file', args: { path: 'index.html', oldText: black, newText: html } },
      { name: 'write_file', args: { path: 'index.html', content: '<script>const = 1</script>' } },
      { name: 'edit_file', args: { path: 'index.html', oldText: '#eef', newText: '#fff' } },
    ];
    const requests: string[] = [];
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push(Buffer.concat(chunks).toString());
      const call = calls.shift();
      const delta = call
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'probe-' + requests.length,
                type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.args) },
              },
            ],
          }
        : { role: 'assistant', content: '已完成。' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const final of [false, true])
        res.write(
          'data: ' +
            JSON.stringify({
              id: 'fixture',
              object: 'chat.completion.chunk',
              created: 1,
              model: 'fixture',
              choices: [
                {
                  index: 0,
                  delta: final ? {} : delta,
                  finish_reason: final ? (call ? 'tool_calls' : 'stop') : null,
                },
              ],
              ...(final
                ? { usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } }
                : {}),
            }) +
            '\n\n',
        );
      res.end('data: [DONE]\n\n');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + (upstream.address() as { port: number }).port;
    const api = await createApi({
      dataDir: dir,
      demo: true,
      arkKey: 'fixture',
      arkBase: base + '/api/v3',
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({
      dataDir: dir,
      apiUrl: api.app.listeningOrigin,
      tickMs: 3600000,
    });
    try {
      const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      const headers = { authorization: 'Bearer ' + login.token };
      async function post<T>(
        url: string,
        payload: Record<string, unknown>,
        method: 'POST' | 'PATCH' = 'POST',
      ) {
        const response = await (url.startsWith('/api/') ? api : local).app.inject({
          method,
          url,
          payload,
          headers,
        });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<T>();
      }
      await local.app.inject({ url: '/local/bootstrap', headers });
      for (const plugin of ['writer', 'playtest'])
        await post('/api/plugins/' + plugin, { installed: true, enabled: true }, 'PATCH');
      const project = await post<Project>('/local/projects', {
        name: 'Three probe',
        engine: 'Three.js',
        expertTeamId: 'game-threejs-3d',
      });
      const session = await post<Session>('/local/sessions', { projectId: project.id });
      const run = await post<Run>('/local/sessions/' + session.id + '/runs', {
        prompt: '创建一个可玩的 3D 游戏，写入 index.html 并试玩修复。',
        mode: 'ark',
        workMode: 'act',
      });
      let current: Run;
      const deadline = Date.now() + 100000;
      do {
        await delay(50);
        current = local.store.get<Run>('run', run.id, login.user.id)!;
      } while (current.status === 'running' && Date.now() < deadline);
      assert.equal(current.status, 'completed', current.error);
      assert.equal(requests.length, 9);
      assert.ok(requests[3].includes('重复操作未带来新证据'));
      assert.ok(requests[5].includes('隔离预检仍有问题'));
      assert.ok(requests[7].includes('保留原版本'));
      assert.equal(
        await readFile(join(project.root, 'index.html'), 'utf8'),
        html.replace('#eef', '#fff'),
      );
    } finally {
      await local.app.close();
      await api.app.close();
      upstream.closeAllConnections();
      upstream.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
