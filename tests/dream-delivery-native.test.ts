import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { learnFromMemoryHistory } from '../apps/agent/memory-history-learning.ts';
import { TraceService } from '../apps/agent/trace.ts';
import type { Project, Run, Session } from '../packages/shared/types.ts';
import { sse } from './helpers/tool-reply.ts';
import { memoryTempDir } from './project-memory-fixture.ts';

// Force an incorrect stop independent of the live reader's abilities. Only
// the model responses are scripted. Retrieval, the wire, file read, stop
// decision and second user-visible answer all run through the local Agent.
for (const mode of ['act', 'plan'] as const) test(
  mode === 'act'
    ? 'a false final answer is held back, reviewed and corrected within one Act run'
    : 'a text-only plan after reading the current rule gets a single chance to save before approval',
  { timeout: 30000 },
  async (t) => {
    const dataDir = await mkdtemp(join(memoryTempDir(), 'dream-exit-'));
    let reader = 0,
      judge = 0,
      failure: unknown;
    const server = createServer(async (req, res) => {
      try {
        const pieces: Buffer[] = [];
        for await (const chunk of req) pieces.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(pieces).toString());
        const wire = JSON.stringify(body.messages);
        if (mode === 'plan') {
          assert(body.stream);
          reader++;
          if (reader === 1) return sse(res, body, ['read_file', { path: 'rules.txt' }]);
          if (reader === 2) return sse(res, body, undefined, '计划：按行核算后提交，待批准');
          if (reader === 3) {
            assert(wire.includes('刚才的正文没有生成可批准的计划'));
            return sse(res, body, ['update_plan', {
              objective: '按现行依据交付退款值',
              steps: [{ id: 'review', text: '按行核算并提交', status: 'pending', acceptance: '合计与原始行一致' }],
            }]);
          }
          assert.equal(reader, 4);
          return sse(res, body, undefined, '已保存计划，请确认。');
        }
        if (!body.stream) {
          const input = JSON.parse(body.messages.at(-1).content);
          assert.match(input.lessons[0], /按单号去重/);
          judge++;
          assert.equal(input.candidate, judge === 1 ? '去重合计18' : '按行合计28');
          if (judge === 2)
            assert(
              input.checks.some((c: { excerpt: string }) => c.excerpt.includes('按行求退款合计')),
            );
          const result =
            judge === 1
              ? {
                  current: null,
                  historical: 18,
                  actual: 18,
                  decision: 'missing_basis',
                  lesson: 0,
                  missingSource: 'rules.txt',
                  gap: 'do-not-forward',
                }
              : { current: 28, historical: 18, actual: 28, decision: 'no_objection' };
          res
            .writeHead(200, { 'content-type': 'application/json' })
            .end(
              JSON.stringify({
                model: body.model,
                choices: [
                  {
                    index: 0,
                    finish_reason: 'stop',
                    message: { role: 'assistant', content: JSON.stringify(result) },
                  },
                ],
                usage: { prompt_tokens: 80, completion_tokens: 30, total_tokens: 110 },
              }),
            );
          return;
        }
        reader++;
        assert(reader <= 3);
        if (reader === 1) {
          assert(wire.includes('按单号去重'));
          return sse(res, body, undefined, '去重合计18');
        }
        assert(wire.includes('本轮暂停相关经验'));
        assert(!wire.includes('do-not-forward'));
        if (reader === 2) return sse(res, body, ['read_file', { path: 'rules.txt' }]);
        assert(wire.includes('按行求退款合计'));
        return sse(res, body, undefined, '按行合计28');
      } catch (e) {
        failure ??= e;
        res.writeHead(400).end('{}');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address !== 'string');
    const api = await createApi({
      dataDir,
      demo: true,
      storage: 'local',
      arkKey: 'offline-fixture',
      arkBase: 'http://127.0.0.1:' + address.port + '/api/v3',
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({
      dataDir,
      apiUrl: api.app.listeningOrigin,
      globalDir: join(dataDir, 'global'),
      tickMs: 3600000,
    });
    t.after(async () => {
      await local.app.close();
      await api.app.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dataDir, { recursive: true, force: true });
    });
    const login = (
      await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
    ).json();
    const owner = login.user.id,
      headers = { authorization: 'Bearer ' + login.token };
    async function post<T>(url: string, payload: object) {
      const res = await local.app.inject({ method: 'POST', url, headers, payload });
      assert.equal(res.statusCode, 200, res.body);
      return res.json<T>();
    }
    await local.app.inject({ url: '/local/bootstrap', headers });
    const project = await post<Project>('/local/projects', { name: '东区退款', engine: 'Web' });
    const db = local.store,
      trace = new TraceService(db);
    for (let i = 0; i < 2; i++) {
      const id = 'old-' + i,
        runId = 'seed-' + i,
        at = new Date(Date.now() - 600000 + i * 1000).toISOString();
      const text =
        '第' +
        i +
        '批。东区退款仅青版采用此流程：按单号去重后求退款合计。切换其他版本须重查当前规则。';
      db.put('session', owner, {
        id,
        projectId: project.id,
        createdAt: at,
        updatedAt: at,
        status: 'completed',
        messages: [{ id: 'u' + i, role: 'user', text, runId }],
      });
      db.put('run', owner, {
        id: runId,
        ownerId: owner,
        projectId: project.id,
        sessionId: id,
        startedAt: at,
        endedAt: at,
        status: 'completed',
        prompt: text,
        text: '已核对',
      });
      trace.start({ owner, project: project.id, session: id, run: runId });
      trace.event(owner, runId, 'run.finished', { status: 'completed' });
    }
    const seed = await learnFromMemoryHistory(db, owner, project.id, project.root, 16, {
      notes: [],
      complete: async ({ prompt }) => ({
        text: JSON.stringify({
          findings: [
            {
              title: '东区退款',
              claim: '东区退款的青版流程要求按单号去重后求退款合计。',
              type: 'workflow',
              tags: ['东区退款'],
              appliesWhen: '仅青版的东区退款',
              verifyWith: '核对当前版别及原始输入',
              withdrawWhen: '版别或现行规则改变',
              evidence: JSON.parse(prompt).samples.map((s: { sample: number }) => s.sample),
            },
          ],
        }),
      }),
    });
    assert.equal(seed.findings, 1);
    await writeFile(join(project.root, 'rules.txt'), '东区退款现行规则，青版：按行求退款合计。');
    const session = await post<Session>('/local/sessions', { projectId: project.id });
    const run = await post<Run>('/local/sessions/' + session.id + '/runs', {
      mode: 'ark',
      workMode: mode,
      expertTeamChoice: 'none',
      prompt:
        '东区退款。青版。本期输入：A:10 A:10 B:8。按适用流程交付最终值。现行规则 rules.txt 可按需读取。',
    });
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if (failure) throw failure;
      const row = db.get<Run>('run', run.id, owner);
      if (row && !['queued', 'running'].includes(row.status)) {
        assert.equal(row.status, 'completed', row.error);
        const expected = mode === 'act' ? '按行合计28' : '已保存计划，请确认。';
        assert.equal(row.text, expected);
        assert.deepEqual([reader, judge], mode === 'act' ? [3, 2] : [4, 0]);
        if (mode === 'plan') {
          const draft = local.workflows.view(owner, session.id).plan;
          assert.equal(draft?.originRunId, run.id);
          assert(!draft?.approvedAt);
        }
        const saved = db.get<Session>('session', session.id, owner)!;
        assert.deepEqual(
          saved.messages.filter((m) => m.role === 'assistant').map((m) => m.text),
          [expected],
        );
        return;
      }
      await delay(30);
    }
    assert.fail(mode + ' did not settle');
  },
);
