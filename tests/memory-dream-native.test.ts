import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { memoryTempDir } from './project-memory-fixture.ts';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { historySnapshots } from '../apps/agent/memory-history-learning.ts';
import { ProjectMemoryFiles } from '../apps/agent/project-memory-files.ts';
import { memoryContentSha } from '../apps/agent/memory-evidence.ts';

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
      const prompt = body.messages.at(-1).content;
      const task = prompt.startsWith('【记忆笔记标题】') ? {} : JSON.parse(prompt);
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
        : !task.samples
          ? {
              candidates: [
                {
                  replaceText: '按姓名去重',
                  proposedText: '对账清单仅红版按订单号去重。',
                  evidenceQuote: '对账清单仅红版按订单号去重。',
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
    const personalPulse = '/local/memory/idle-review/tick';
    assert.equal((await post(personalPulse)).ran, false);
    assert.equal((await post(path + '/tick')).ran, false);
    assert.equal(requests.length, 0);
    await post(path, { dailyRuns: 1 });
    assert.equal((await post(personalPulse)).ran, true);
    assert.equal((await post(personalPulse)).ran, false);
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
    const other = await post('/local/projects', { name: 'Idle-correction', engine: 'Web' });
    const otherPath = '/local/projects/' + other.id + '/memory/idle-review';
    const quote = '对账清单仅红版按订单号去重。';
    for (const id of ['third', 'fourth'])
      local.store.put('session', owner, {
        id,
        projectId: other.id,
        status: 'completed',
        updatedAt: new Date(Date.now() - 600000).toISOString(),
        messages: [{ id: 'msg', role: 'user', text: quote }],
      });
    const notes = new ProjectMemoryFiles(local.store, other.root);
    const id = await notes.createIntakeDraft(owner, other.id, 'sample.md', {
      title: '对账清单',
      category: 'decisions',
      body: '按姓名去重',
      source: {
        sessionId: 'third',
        ref: 'msg',
        quote,
        sha256: memoryContentSha(quote),
        kind: 'message',
      },
    });
    await notes.review(owner, other.id, id, 1, 'approved');
    await post(otherPath, { dailyRuns: 1, reviewNotes: true });
    assert.equal((await post(otherPath + '/tick')).ran, true);
    assert.equal(requests.length, 4);
    assert.equal(notes.listDreamCandidates(owner, other.id, 'pending').length, 1);
    assert.equal((await notes.entry(owner, other.id, id)).text, '按姓名去重');
    assert.deepEqual(historySnapshots(local.store, owner, other.id), []);
    assert.equal(notes.listDreamCandidates(owner, project.id).length, 0);
    const correction = (await local.app.inject({ method: 'GET', url: otherPath, headers })).json();
    assert.equal(correction.lastKind, 'notes');
    assert.equal(correction.calls, 2);
    assert.equal(correction.tokens, 60);
    assert.equal((await post(otherPath + '/tick')).ran, false);

    // Bootstrap once, then wake the local host with no selected chat and
    // without a renderer pulse. Only the due project can spend a batch.
    const auth = await local.app.inject({ method: 'GET', url: '/local/bootstrap', headers });
    assert.equal(auth.statusCode, 200, auth.body);
    const personalPath = '/local/personal/dream';
    const settings = (await local.app.inject({ method: 'GET', url: personalPath, headers })).json();
    assert.equal(settings.budget.intervalHours, 0);
    assert.deepEqual(settings.items, []);
    assert.equal((await post(personalPath, { intervalHours: 24 })).budget.dailyRuns, 1);
    assert.equal((await post(path, { intervalHours: 3 })).dailyRuns, 8);
    assert.equal((await post(personalPulse)).ran, false);
    const stamp = new Date(Date.now() - 600000).toISOString();
    for (const sessionId of ['three', 'four']) {
      local.store.put('session', owner, {
        id: sessionId,
        projectId: project.id,
        status: 'completed',
        createdAt: stamp,
        updatedAt: stamp,
        messages: [{ id: 'msg', role: 'user', text: sessionId + quote, runId: 'run-' + sessionId }],
      });
      local.store.put('run', owner, {
        id: 'run-' + sessionId,
        sessionId,
        projectId: project.id,
        status: 'completed',
        endedAt: stamp,
      });
    }
    local.store.db
      .prepare(
        `UPDATE records SET data=json_set(data,'$.nextAt',0,'$.since',?,'$.lastAt',0)
      WHERE owner=? AND kind='memory-idle-dream' AND json_extract(data,'$.projectId')=?`,
      )
      .run(Date.now() - 3600000, owner, project.id);
    const key = (await readFile(join(root, 'desktop-control.key'))).toString('hex');
    const wake = () =>
      local.app.inject({
        method: 'POST',
        url: '/local/native/wake',
        payload: {},
        headers: { 'x-lightmao-desktop-key': key },
      });
    const response = await wake();
    assert.equal(response.statusCode, 200, response.body);
    let final;
    for (let n = 0; n < 120; n++) {
      await delay(25);
      final = (await local.app.inject({ method: 'GET', url: path, headers })).json();
      if (final.lastResult !== 'running' && final.lastAt) break;
    }
    assert.equal(final.lastResult, 'ok', JSON.stringify(final));
    assert.equal(final.runs, 2);
    assert.equal(final.calls, 4);
    assert.equal(requests.length, 6);
    await wake();
    assert.equal((await post(personalPath, { intervalHours: 0 })).budget.runs, 0);
    assert.equal(requests.length, 6);
  },
);
