import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { memoryTempDir } from './project-memory-fixture.ts';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { historySnapshots } from '../apps/agent/memory-history-learning.ts';

test(
  'idle review goes through the authenticated gateway and accounts for both calls',
  { timeout: 30000 },
  async (t) => {
    const root = await mkdtemp(join(memoryTempDir(), 'lm-idle-wire-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const requests: { model: string; tools?: unknown }[] = [];
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requests.push(body);
      const task = JSON.parse(body.messages.at(-1).content);
      const answer = task.claims
        ? {
            verdicts: [
              {
                index: 0,
                entailed: true,
                scopePreserved: true,
                noContradiction: true,
                noCausalLeap: true,
              },
            ],
          }
        : {
            findings: [
              {
                title: '对账清单',
                claim: '对账清单仅红版按订单号去重。',
                type: 'workflow',
                appliesWhen: '仅红版',
                verifyWith: '对照订单号',
                withdrawWhen: '版本变化',
                tags: ['对账'],
                evidence: [0, 1],
              },
            ],
          };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: JSON.stringify(answer) },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        }),
      );
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    });
    const api = await createApi({
      dataDir: root,
      demo: true,
      arkKey: 'fixture',
      arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port + '/api/v3',
    });
    t.after(() => api.app.close());
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({
      dataDir: root,
      apiUrl: api.app.listeningOrigin,
      tickMs: 3600000,
    });
    t.after(() => local.app.close());
    const login = (
      await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
    ).json();
    const headers = { authorization: 'Bearer ' + login.token };
    async function post(url: string, payload: Record<string, unknown> = {}) {
      const result = await local.app.inject({ method: 'POST', url, headers, payload });
      assert.equal(result.statusCode, 200, result.body);
      return result.json();
    }
    const project = await post('/local/projects', { name: 'Idle-test', engine: 'Web' });
    const owner = login.user.id;
    for (const id of ['one', 'two'])
      local.store.put('session', owner, {
        id,
        projectId: project.id,
        status: 'completed',
        updatedAt: new Date(Date.now() - 600000).toISOString(),
        messages: [{ id: 'm', role: 'user', text: id + '对账清单仅红版按订单号去重。' }],
      });
    const path = '/local/projects/' + project.id + '/memory/idle-review';
    assert.equal((await post(path + '/tick')).ran, false);
    assert.equal(requests.length, 0);
    await post(path, { dailyRuns: 1 });
    assert.equal((await post(path + '/tick')).ran, true);
    assert.equal((await post(path + '/tick')).ran, false);
    assert.equal(requests.length, 2);
    assert.ok(requests.every((r) => r.model && !r.tools));
    const spent = (await local.app.inject({ method: 'GET', url: path, headers })).json();
    assert.equal(spent.tokens, 60);
    assert.equal(spent.calls, 2);
    assert.equal(spent.runs, 1);
    const [snapshot] = historySnapshots(local.store, owner, project.id);
    assert.equal(snapshot.status, 'accepted');
    assert.deepEqual(
      snapshot.findings[0].sources.map((s) => s.role),
      ['user', 'user'],
    );
  },
);
