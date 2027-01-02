import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { DEFAULT_AGENT_MODEL, DEFAULT_VISION_MODEL } from '../packages/shared/model-budget.ts';
import type { LocalBootstrap, Run, Session, SessionView } from '../packages/shared/types.ts';

test(
  'a live Main switches SDK identity, context budget and reasoning at the same request boundary; stale configuration never dispatches',
  { skip: process.platform !== 'darwin', timeout: 25000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-model-hot-switch-'));
    const requests: any[] = [];
    const bindings: { model?: string | string[]; revision?: string | string[] }[] = [];
    const errors: string[] = [];
    const privateReasoning = 'PRIVATE_OLD_DEEPSEEK_REASONING_MUST_NOT_REACH_SEED';
    let api!: Awaited<ReturnType<typeof createApi>>;
    let headers: { authorization: string };
    const upstream = createServer(async (req, res) => {
      try {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw);
        requests.push(body);
        if (requests.length === 1) {
          const changed = await api.app.inject({
            method: 'PATCH',
            url: '/api/admin/model',
            headers,
            payload: {
              modelId: DEFAULT_VISION_MODEL,
              contextWindowTokens: 128000,
              maxOutputTokens: 4096,
              revision: 0,
            },
          });
          assert.equal(changed.statusCode, 200, changed.body);
        }
        const delta =
          requests.length === 1
            ? {
                role: 'assistant',
                reasoning_content: privateReasoning,
                tool_calls: [
                  {
                    index: 0,
                    id: 'read-current-project',
                    type: 'function',
                    function: { name: 'list_files', arguments: '{}' },
                  },
                ],
              }
            : { role: 'assistant', content: 'Current project inspected with the new model.' };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const [part, finish] of [
          [delta, null],
          [{}, delta.tool_calls ? 'tool_calls' : 'stop'],
        ])
          res.write(
            'data: ' +
              JSON.stringify({
                id: 'hot-switch-native-stream',
                model: body.model,
                choices: [{ index: 0, delta: part, finish_reason: finish }],
              }) +
              '\n\n',
          );
        res.end(
          'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20,"total_tokens":120}}\n\ndata: [DONE]\n\n',
        );
      } catch (error) {
        errors.push(String(error));
        res.writeHead(500);
        res.end('fixture error');
      }
    });
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
    api = await createApi({
      dataDir: dir,
      arkKey: 'unbilled-fixture',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
      modelId: DEFAULT_AGENT_MODEL,
      contextWindowTokens: 1024000,
      maxOutputTokens: 128000,
      adminEmail: 'switch@example.test',
      adminPassword: 'Switch-fixture-password-2026',
    });
    api.app.addHook('preHandler', async (request) => {
      if (request.url === '/api/v1/chat/completions')
        bindings.push({
          model: request.headers['x-lightmao-expected-model'],
          revision: request.headers['x-lightmao-expected-model-revision'],
        });
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const apiUrl = `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`;
    const local = await createLocalAgent({ dataDir: dir, apiUrl, tickMs: 100 });
    try {
      const login = (
        await api.app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { email: 'switch@example.test', password: 'Switch-fixture-password-2026' },
        })
      ).json();
      headers = { authorization: 'Bearer ' + login.token };
      const bootstrap = (
        await local.app.inject({ method: 'GET', url: '/local/bootstrap', headers })
      ).json<LocalBootstrap>();
      const session = (
        await local.app.inject({
          method: 'POST',
          url: '/local/sessions',
          headers,
          payload: { projectId: bootstrap.projects[0].id },
        })
      ).json<SessionView>();
      const started = await local.app.inject({
        method: 'POST',
        url: `/local/sessions/${session.id}/runs`,
        headers,
        payload: { prompt: '用list_files读取当前项目结构并汇报实际文件。', mode: 'ark', expertTeamChoice: 'none' },
      });
      assert.equal(started.statusCode, 200, started.body);
      const runId = started.json<Run>().id;
      const deadline = Date.now() + 15000;
      let run: Run | undefined;
      while (Date.now() < deadline) {
        run = local.store.get<Run>('run', runId, login.user.id);
        if (run && !['queued', 'running'].includes(run.status)) break;
        await delay(20);
      }
      assert.deepEqual(errors, []);
      assert.equal(run?.status, 'completed', run?.error || run?.text);
      assert.equal(requests.length, 2);
      assert.equal(requests[0].model, DEFAULT_AGENT_MODEL);
      assert.equal(requests[1].model, DEFAULT_VISION_MODEL);
      assert.deepEqual(bindings.slice(0, 2), [
        { model: DEFAULT_AGENT_MODEL, revision: '0' },
        { model: DEFAULT_VISION_MODEL, revision: '1' },
      ]);
      assert.equal(requests[1].max_tokens, 4096);
      assert.equal(requests[1].thinking.type, 'disabled');
      assert(!JSON.stringify(requests[1]).includes(privateReasoning));
      assert.equal(run!.historyContext?.budgetTokens, 128000);
      const saved = local.store.get<Session>('session', session.id, login.user.id)!;
      const last = (saved.transcript as AgentMessage[]).findLast(
        (message) => message.role === 'assistant',
      );
      assert.equal(last?.role === 'assistant' && last.provider, 'lightmao:' + DEFAULT_VISION_MODEL);
      const chargedBefore = api.store.list('usage').length;
      const stale = await api.app.inject({
        method: 'POST',
        url: '/api/v1/chat/completions',
        headers: {
          ...headers,
          'x-lightmao-expected-model': DEFAULT_AGENT_MODEL,
          'x-lightmao-expected-model-revision': '0',
        },
        payload: {
          model: 'doubao',
          messages: [{ role: 'user', content: 'Must not dispatch stale identity.' }],
          max_tokens: 32,
        },
      });
      assert.equal(stale.statusCode, 409);
      assert.equal(stale.json().code, 'MODEL_CONFIGURATION_CHANGED');
      assert.equal(stale.json().submission, 'not_started');
      assert.equal(requests.length, 2);
      assert.equal(api.store.list('usage').length, chargedBefore);
    } finally {
      await local.app.close();
      await api.app.close();
      await new Promise<void>((done) => upstream.close(() => done()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);
