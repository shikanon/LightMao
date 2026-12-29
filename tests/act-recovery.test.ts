import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { ActRecovery, type PlanApproval } from '../apps/agent/act-recovery.ts';
import { Store } from '../packages/shared/store.ts';
import type { AgentPlan, Project, Run, Session } from '../packages/shared/types.ts';

test('Act slots carry applied input only, reject stale starts and never take over managed work', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-act-recovery-'));
  const store = new Store(join(dir, 'db.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const recovery = new ActRecovery(store);
  const original: Run = {
    id: 'run',
    sessionId: 'session',
    projectId: 'project',
    mode: 'ark',
    workMode: 'act',
    status: 'interrupted',
    prompt: 'original',
    text: '',
    startedAt: new Date().toISOString(),
    assetIds: ['a'],
    referenceIds: ['r'],
    skillIds: ['sk'],
    browserPreference: 'system',
    expertTeamId: null,
  };
  const session = {
    id: 'session',
    projectId: 'project',
    projectRevision: 2,
    messages: [
      { role: 'user', runId: 'run', text: 'original', assetIds: ['a'] },
      { role: 'user', runId: 'run', text: 'applied', assetIds: ['b'], steering: { applied: true } },
      {
        role: 'user',
        runId: 'run',
        text: 'waiting',
        assetIds: ['c'],
        steering: { applied: false },
      },
      { role: 'assistant', runId: 'run', text: 'interrupted' },
    ],
  } as Session;
  store.put('run', 'o', original);
  for (const changes of [
    { workMode: 'plan' as const },
    { goalId: 'goal' },
    { taskOccurrenceId: 'schedule' },
  ]) {
    recovery.start('o', session, { ...original, ...changes }, true);
    assert.equal(recovery.pending().length, 0);
  }
  recovery.start('o', session, original, false);
  assert.equal(recovery.pending().length, 0);
  recovery.start('o', session, original, true);
  const [ticket] = recovery.pending();
  store.put('run', 'o', { ...original, assetIds: ['a', 'b', 'c'] });
  const input = recovery.input(ticket, session)!;
  assert.equal(input.prompt, 'original\n\napplied');
  assert.deepEqual(input.assetIds, ['a', 'b']);
  assert.deepEqual(input.referenceIds, ['r']);
  assert.deepEqual(input.skillIds, ['sk']);
  assert.equal(input.browserPreference, 'system');
  assert.equal(input.boundExpertTeamId, null);
  assert.equal(recovery.input(ticket, { ...session, projectRevision: 3 }), undefined);
  assert.equal(recovery.input(ticket, { ...session, activeRunId: 'fresh' }), undefined);
  assert.equal(recovery.input(ticket, { ...session, archivedAt: '2020' }), undefined);
  const next = { ...original, id: 'new', resumeFromRunId: original.id };
  assert.deepEqual(recovery.start('o', session, next, true), [original.id]);
  const plan: AgentPlan = {
    id: session.id,
    sessionId: session.id,
    projectId: session.projectId,
    objective: 'internal progress',
    steps: [],
    updatedAt: 'now',
    revision: 1,
    originRunId: 'run',
  };
  store.put('agent-plan', 'o', { ...plan, originRunId: 'unrelated' });
  assert.equal(recovery.resumePlan('o', next), undefined);
  store.put('agent-plan', 'o', { ...plan, approvedAt: 'unrelated approval' });
  assert.equal(recovery.resumePlan('o', next), undefined);
  store.put('agent-plan', 'o', plan);
  assert.deepEqual(recovery.resumePlan('o', next), { ...plan, originRunId: next.id });
  assert.deepEqual(store.list('plan-execution'), []);
  assert.throws(() => recovery.start('o', session, next, true));
  recovery.cancel('o', session.id, original.id);
  assert.equal(recovery.pending()[0].runId, next.id);
  recovery.cancel('o', session.id, next.id);
  assert.equal(recovery.pending().length, 0);
});

for (const stop of ['host', 'crash', 'user', 'approved-plan'] as const) {
  test(
    'ordinary Act restart after ' + stop + ' exit respects the original stop reason',
    { timeout: 30000 },
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'lm-act-restart-'));
      const requests: string[] = [];
      const upstream = createServer(async (req, res) => {
        let body = '';
        for await (const data of req) body += data;
        requests.push(body);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (delta: object, finish_reason: string | null) =>
          res.write(
            'data: ' +
              JSON.stringify({
                id: 'restart-fixture',
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta, finish_reason }],
                usage: { prompt_tokens: 50, completion_tokens: 8, total_tokens: 58 },
              }) +
              '\n\n',
          );
        send(
          {
            role: 'assistant',
            content: requests.length === 1 ? 'in flight' : 'finished after restart',
          },
          null,
        );
        if (requests.length <= (stop === 'approved-plan' ? 2 : 1)) return;
        send({}, 'stop');
        res.end('data: [DONE]\n\n');
      });
      await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
      const api = await createApi({
        dataDir: join(root, 'api'),
        demo: true,
        arkKey: 'loopback-test-only',
        arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
      });
      await api.app.listen({ host: '127.0.0.1', port: 0 });
      const config = { dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 40 };
      let local = await createLocalAgent(config);
      const wait = async (ready: () => boolean) => {
        for (let i = 0; i < 250 && !ready(); i++) await delay(25);
        assert(ready(), 'unexpected lifecycle: ' + JSON.stringify(local.store.list<Run>('run')));
      };
      try {
        const login = (
          await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
        ).json();
        const owner = login.user.id,
          headers = { authorization: 'Bearer ' + login.token };
        const project = (
          await local.app.inject({ method: 'GET', url: '/local/bootstrap', headers })
        ).json<{ projects: Project[] }>().projects[0];
        const session = (
          await local.app.inject({
            method: 'POST',
            url: '/local/sessions',
            headers,
            payload: { projectId: project.id },
          })
        ).json<Session>();
        const approve = () =>
          local.app.inject({
            method: 'POST',
            url: '/local/sessions/' + session.id + '/plan/approve',
            headers,
            payload: { revision: 1, execute: true },
          });
        const prompt = 'CHECK_ACT_RESTART answer in one sentence';
        if (stop === 'approved-plan') {
          const source = local.store.put<Run>('run', owner, {
            id: 'plan-source',
            mode: 'ark',
            workMode: 'plan',
            sessionId: session.id,
            projectId: project.id,
            prompt,
            text: 'planned',
            status: 'completed',
            startedAt: new Date().toISOString(),
          });
          local.workflows.plan(
            owner,
            session.id,
            project.id,
            {
              objective: prompt,
              steps: [
                {
                  id: 'first',
                  text: 'Write one sentence',
                  acceptance: 'one sentence',
                  status: 'pending',
                },
              ],
            },
            true,
            undefined,
            source.id,
          );
        }
        const start =
          stop === 'approved-plan'
            ? await approve()
            : await local.app.inject({
                method: 'POST',
                url: '/local/sessions/' + session.id + '/runs',
                headers,
                payload: { prompt, mode: 'ark', workMode: 'act' },
              });
        assert.equal(start.statusCode, 200, start.body);
        const runId =
          stop === 'approved-plan' ? start.json<{ run: Run }>().run.id : start.json<Run>().id;
        await wait(() => requests.length === 1);
        const steering = {
          sessionId: session.id,
          requestId: randomUUID(),
          prompt: 'KEEP_STEERING_ACROSS_TWO_RESTARTS',
        };
        if (stop === 'approved-plan') {
          const steer = await local.app.inject({
            method: 'POST',
            url: '/local/runs/' + runId + '/steer',
            headers,
            payload: steering,
          });
          assert.equal(steer.statusCode, 200, steer.body);
        }
        if (stop === 'user') {
          const result = await local.app.inject({
            method: 'POST',
            url: '/local/runs/' + runId + '/stop',
            headers,
            payload: {},
          });
          assert.equal(result.statusCode, 200, result.body);
        }
        await local.app.close();
        if (stop === 'crash') {
          // Restore the pre-finalization lifecycle on disk to exercise the cold
          // recovery sweep as well as the graceful host-shutdown path.
          const db = new Store(join(config.dataDir, 'local.sqlite'));
          const run = db.get<Run>('run', runId, owner)!;
          db.put('run', owner, { ...run, status: 'running', endedAt: undefined });
          db.close();
        }
        local = await createLocalAgent(config);
        const runs = () =>
          local.store
            .list<Run>('run', owner)
            .filter((r) => r.sessionId === session.id && r.workMode === 'act');
        if (stop === 'approved-plan') {
          await wait(() => requests.length === 2);
          assert.equal(local.workflows.view(owner, session.id).plan?.originRunId, runs()[1].id);
          await local.app.close();
          local = await createLocalAgent(config);
        }
        if (stop !== 'user')
          await wait(() => runs().some((r) => r.resumeFromRunId && r.status === 'completed'));
        await delay(220);
        assert.equal(runs().length, stop === 'user' ? 1 : stop === 'approved-plan' ? 3 : 2);
        assert.equal(requests.length, runs().length);
        assert.equal(runs()[0].status, stop === 'user' ? 'cancelled' : 'interrupted');
        if (stop !== 'user') {
          const continued = runs().at(-1)!;
          assert.equal(continued.status, 'completed', continued.error);
          assert.equal(continued.text, 'finished after restart');
          assert.equal(continued.resumeFromRunId, runs().at(-2)!.id);
          assert.match(requests[1], /CHECK_ACT_RESTART/);
          assert.match(requests[1], /宿主中断后自动接续原任务/);
          if (stop === 'approved-plan') {
            const [approval] = local.store.list<PlanApproval>('plan-execution', owner);
            assert.equal(approval.runId, runId);
            assert.equal(approval.resumedRunId, continued.id);
            const plan = local.workflows.view(owner, session.id).plan!;
            assert.equal(plan.originRunId, continued.id);
            assert(plan.approvedAt);
            assert.equal(plan.revision, approval.planRevision);
            for (const raw of requests.slice(1)) {
              const wire = JSON.parse(raw).messages as { role: string; content: unknown }[];
              const actual = wire.filter(
                (m) => m.role === 'user' && JSON.stringify(m.content).includes(steering.prompt),
              );
              assert.equal(
                actual.length,
                1,
                'one unacknowledged steering message per recovery request',
              );
            }
            const sent = local.store
              .get<Session>('session', session.id, owner)!
              .messages.filter((m) => m.steering?.requestId === steering.requestId);
            assert.equal(sent.length, 1);
            assert.equal(sent[0].steering?.resumedBy, continued.id);
            assert.equal(sent[0].steering?.applied, true);
            assert.equal(
              continued.requirements?.messageIds.filter((id) => id === sent[0].id).length,
              1,
            );
            const duplicate = await approve();
            assert.equal(duplicate.statusCode, 200, duplicate.body);
            assert.equal(duplicate.json<{ run: Run }>().run.id, continued.id);
            assert.equal(runs().length, 3);
          }
        }
        assert.deepEqual(new ActRecovery(local.store).pending(), []);
      } finally {
        upstream.closeAllConnections();
        await local.app.close();
        await api.app.close();
        await new Promise<void>((done) => upstream.close(() => done()));
        await rm(root, { recursive: true, force: true });
      }
    },
  );
}
