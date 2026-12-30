import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { useProjectFiles } from './helpers/project-file-fixture.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import type { LocalBootstrap, Run, Session, SessionView } from '../packages/shared/types.ts';

test(
  'live instructions keep screenshots with their text, supersede stale tools and survive reload',
  { timeout: 50000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-live-steer-'));
    await useProjectFiles(t, dir);
    const requests: { users: string; release: (write?: boolean | 'plan' | 'batch') => void }[] = [];
    const upstream = createServer(async (req, res: ServerResponse) => {
      let raw = '';
      for await (const part of req) raw += part;
      const body = JSON.parse(raw);
      const users = JSON.stringify(
        body.messages.filter((m: { role: string }) => m.role === 'user'),
      );
      const id = randomUUID();
      const chunk = (delta: object, finish_reason: string | null = null) =>
        'data: ' +
        JSON.stringify({
          id,
          model: body.model,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta, finish_reason }],
          ...(finish_reason && {
            usage: { prompt_tokens: 50, completion_tokens: 12, total_tokens: 62 },
          }),
        }) +
        '\n\n';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (body.response_format?.type === 'json_object') {
        // Simulate structured routing without leaking the images being decided on.
        assert(!users.includes('image_url'));
        const output = users.includes('再加一份验收用的 result.csv')
          ? {action:'amend', quote:'再加一份验收用的 result.csv'}
          : users.includes('DELTA') ? {sendImages:'forbid',quote:'不要上传图片'} : {sendImages:'unspecified'};
        res.end(chunk({role:'assistant',content:JSON.stringify(output)},'stop')+'data: [DONE]\n\n');
        return;
      }
      res.write(chunk({ role: 'assistant', content: '正在核对' }));
      requests.push({
        users,
        release: (write = false) => {
          if (res.destroyed || res.writableEnded) return;
          const interpreted = users.includes('ITERATE_UNTIL_READY');
          if (interpreted)
            res.write(
              chunk({
                tool_calls: [
                  {
                    index: 0,
                    id: 'structured',
                    type: 'function',
                    function: {
                      name: 'load_capabilities',
                      arguments: JSON.stringify({
                        requirements: [
                          {
                            quote: '完成后再验证，有问题就从头走一遍',
                            action: 'continuous',
                            value: 'require',
                          },
                          { quote: '不要推送', action: 'push', value: 'forbid' },
                        ],
                      }),
                    },
                  },
                ],
              }),
            );
          else if (write === 'batch')
            res.write(
              chunk({
                tool_calls: [
                  {
                    index: 0,
                    id: 'sibling',
                    type: 'function',
                    function: {
                      name: 'write_file',
                      arguments: JSON.stringify({ path: 'premature.txt', content: 'obsolete' }),
                    },
                  },
                  {
                    index: 1,
                    id: 'register',
                    type: 'function',
                    function: {
                      name: 'load_capabilities',
                      arguments: JSON.stringify({
                        requirements: [{ action: 'deploy', value: 'forbid', quote: '不上线' }],
                      }),
                    },
                  },
                ],
              }),
            );
          else if (write === 'plan')
            res.write(
              chunk({
                tool_calls: [
                  {
                    index: 0,
                    id: 'save_original_plan',
                    type: 'function',
                    function: {
                      name: 'update_plan',
                      arguments: JSON.stringify({
                        objective: '根据附件撰写说明',
                        steps: [
                          {
                            id: 'describe',
                            text: '对照原始图片撰写说明',
                            status: 'pending',
                            acceptance: '说明对应附件内容',
                          },
                        ],
                      }),
                    },
                  },
                ],
              }),
            );
          else if (write)
            res.write(
              chunk({
                tool_calls: [
                  {
                    index: 0,
                    id: 'write-old',
                    type: 'function',
                    function: {
                      name: 'write_file',
                      arguments: JSON.stringify({ path: 'stale.txt', content: 'obsolete' }),
                    },
                  },
                ],
              }),
            );
          else res.write(chunk({ content: '，已完成。' }));
          res.end(chunk({}, write || interpreted ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
        },
      });
    });
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
    const api = await createApi({
      dataDir: dir,
      demo: true,
      arkKey: 'fixture',
      arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port,
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({
      dataDir: dir,
      tickMs: 3600000,
      apiUrl: api.app.listeningOrigin!,
    });
    await local.app.listen({ host: '127.0.0.1', port: 0 });
    t.after(async () => {
      for (const r of requests) r.release();
      upstream.closeAllConnections();
      await local.app.close();
      await api.app.close();
      upstream.close();
      await rm(dir, { recursive: true, force: true });
    });
    const login = (
      await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
    ).json();
    const headers = { authorization: 'Bearer ' + login.token };
    const get = (url: string) => local.app.inject({ method: 'GET', url, headers });
    const post = (url: string, payload: Record<string, unknown>) =>
      local.app.inject({ method: 'POST', url, headers, payload });
    const project = (await get('/local/bootstrap')).json<LocalBootstrap>().projects[0];
    const attachments = '/local/projects/' + project.id + '/attachments';
    const upload = async (value: number) => {
      const id = randomUUID();
      const body = new FormData();
      const png = encodePng({ width: 32, height: 32, data: Buffer.alloc(32 * 32 * 4, value) });
      body.append('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'screenshot.png');
      const response = await fetch(local.app.listeningOrigin + attachments, {
        method: 'POST',
        headers: { ...headers, 'x-lightmao-upload-intent': id },
        body,
      });
      assert.equal(response.status, 200, await response.text());
      return id;
    };
    const initialImage = await upload(255);
    const screenshot = await upload(128);
    const s = (await post('/local/sessions', { projectId: project.id })).json<SessionView>();
    const start = async (prompt: string, assetIds: string[] = []) => {
      const r = await post('/local/sessions/' + s.id + '/runs', {
        mode: 'ark',
        prompt,
        assetIds,
        workMode: 'act',
        expertTeamChoice: 'none',
      });
      assert.equal(r.statusCode, 200, r.body);
      return r.json<Run>();
    };
    async function until(check: () => boolean) {
      const end = Date.now() + 10000;
      while (!check() && Date.now() < end) await delay(25);
      assert(
        check(),
        JSON.stringify(local.store.list<Run>('run', login.user.id).map((r) => [r.status, r.error])),
      );
    }
    const running = await start('初始任务 ALPHA', [initialImage]);
    const url = '/local/runs/' + running.id + '/steer';
    const first = {
      sessionId: s.id,
      requestId: randomUUID(),
      prompt: '更新要求 BETA',
      assetIds: [screenshot],
    };
    await until(() => requests.length === 1);
    assert.equal((await post(url, { ...first, sessionId: randomUUID() })).statusCode, 404);
    assert.equal((await post(url, { ...first, prompt: ' ' })).statusCode, 400);
    assert.equal((await post(url, { ...first, role: 'system' })).statusCode, 400);
    assert.equal(
      (await post(url, { ...first, assetIds: [screenshot, randomUUID()] })).statusCode,
      400,
    );
    assert.equal(
      (await get(attachments)).json().some((a: { id: string }) => a.id === screenshot),
      false,
    );
    const result = await post(url, first);
    assert.equal(result.statusCode, 200, result.body);
    assert.deepEqual((await post(url, first)).json(), result.json());
    assert.equal((await post(url, { ...first, prompt: '不同的请求' })).statusCode, 409);
    assert.equal((await post(url, { ...first, assetIds: [initialImage] })).statusCode, 409);
    assert.equal(
      (await get(attachments)).json().some((a: { id: string }) => a.id === screenshot),
      true,
    );
    const second = await post(url, {
      sessionId: s.id,
      requestId: randomUUID(),
      prompt: '补充细节 GAMMA',
    });
    assert.equal(second.statusCode, 200, second.body);
    const read = () => local.store.get<Session>('session', s.id, login.user.id)!;
    assert.equal(read().activeRunId, running.id);
    assert.deepEqual(
      read().messages.map((m) => m.text),
      [running.prompt, first.prompt, '补充细节 GAMMA'],
    );
    assert.equal(requests.length, 1);
    requests[0].release();
    await until(() => requests.length === 2);
    assert.match(requests[1].users, /ALPHA.*BETA.*GAMMA/);
    assert.equal(requests[1].users.split('BETA').length, 2);
    const wireUsers: { content: string | { type: string }[] }[] = JSON.parse(requests[1].users);
    const wire = (tag: string) =>
      JSON.stringify(wireUsers.find((m) => JSON.stringify(m).includes(tag)));
    assert(wire('ALPHA').includes(initialImage));
    assert(!wire('ALPHA').includes(screenshot));
    assert(wire('BETA').includes(screenshot));
    assert(!wire('BETA').includes(initialImage));
    assert.match(wire('BETA'), /data:image\/jpeg;base64,/);
    assert.doesNotMatch(wire('GAMMA'), /data:image/);
    const changed = await post(url, {
      sessionId: s.id,
      requestId: randomUUID(),
      prompt: '不要写文件，不要上传图片 DELTA',
    });
    assert.equal(changed.statusCode, 200, changed.body);
    requests[1].release(true);
    await until(() => requests.length === 3);
    assert.match(requests[2].users, /BETA.*GAMMA.*DELTA/);
    assert.doesNotMatch(requests[2].users, /data:image/);
    requests[2].release();
    await until(() => !read().activeRunId);
    assert.equal(read().status, 'completed');
    await assert.rejects(access(join(project.root, 'stale.txt')), { code: 'ENOENT' });
    assert.equal(local.store.list('run', login.user.id).length, 1);
    const saved = (await get('/local/sessions/' + s.id)).json<SessionView>();
    const users = saved.messages.filter((m) => m.role === 'user');
    assert.equal(users.length, 4);
    assert.deepEqual(users[1].assetIds, [screenshot]);
    assert.equal(users[2].assetIds, undefined);
    assert(!JSON.stringify(read().transcript).includes('base64,'));
    assert(users.slice(1).every((m) => m.steering?.applied && m.runId === running.id));
    const transcript = read().transcript as { role: string; lightmaoMessageId?: string }[];
    assert.deepEqual(
      transcript.filter((m) => m.role === 'user').map((m) => m.lightmaoMessageId),
      users.map((m) => m.id),
    );
    const requirements = local.store.get<Run>('run', running.id, login.user.id)!.requirements!;
    assert.deepEqual(
      requirements.messageIds,
      users.map((m) => m.id),
    );
    assert.equal(requirements.revision, users.length + 1);
    assert.deepEqual(requirements.constraints, [
      {action:'sendImages',value:'forbid',quote:'不要上传图片',messageId:users[3].id},
    ]);
    assert(users.slice(1).every((m) => m.steering?.acknowledgedAt && m.steering.includedAt));
    assert.deepEqual((await post(url, first)).json(), result.json());
    const later = await start('继续任务 EPSILON');
    await until(() => requests.length === 4);
    assert.match(requests[3].users, /ALPHA.*BETA.*GAMMA.*DELTA.*EPSILON/);
    assert.doesNotMatch(requests[3].users, /data:image/);
    assert.equal((await post(url, { ...first, requestId: randomUUID() })).statusCode, 409);
    const late = { sessionId: s.id, requestId: randomUUID(), prompt: '排队后取消 ZETA' };
    const nextUrl = '/local/runs/' + later.id;
    assert.equal((await post(nextUrl + '/steer', late)).statusCode, 200);
    assert.equal((await post(nextUrl + '/stop', {})).statusCode, 200);
    assert.equal(read().status, 'cancelled');
    assert.equal(read().messages.find((m) => m.text === late.prompt)?.steering?.applied, false);
    assert.equal(requests.length, 4);
    assert.equal(
      (
        await post('/local/sessions/' + s.id + '/runs', {
          mode: 'ark',
          workMode: 'act',
          prompt: '',
        })
      ).statusCode,
      400,
    );
    await start('', [screenshot]);
    await until(() => requests.length === 5);
    assert.doesNotMatch(requests[4].users, /ZETA/);
    assert.match(requests[4].users, /请描述所附图片的可见内容/);
    assert.match(requests[4].users, /data:image\/jpeg;base64,/);
    const imageOnly = read().messages.findLast((m) => m.role === 'user');
    assert.equal(imageOnly?.text, '');
    assert.deepEqual(imageOnly?.assetIds, [screenshot]);
    requests[4].release();
    await until(() => !read().activeRunId);
    const reloaded = (await get('/local/sessions/' + s.id)).json<SessionView>();
    assert.equal(reloaded.messages.findLast((m) => m.role === 'user')?.text, '');
    const turn = await post('/local/sessions/' + s.id + '/runs', {
      mode: 'ark',
      expertTeamChoice: 'none',
      prompt: 'ITERATE_UNTIL_READY 完成后再验证，有问题就从头走一遍，不要推送',
    });
    assert.equal(turn.statusCode, 200, turn.body);
    await until(() => requests.length === 6);
    requests[5].release();
    await until(
      () =>
        !!local.workflows.goal(login.user.id, s.id) || requests.length > 6 || !read().activeRunId,
    );
    const promoted = local.store.get<Run>('run', turn.json<Run>().id, login.user.id)!;
    assert.equal(promoted.workMode, 'goal', JSON.stringify(promoted));
    assert.equal(promoted.requirements?.constraints[1].action, 'push');
    const goal = local.workflows.goal(login.user.id, s.id)!;
    assert.equal(goal.objective, promoted.prompt);
    assert.equal(goal.lastRunId, promoted.id);
    assert.equal(goal.supervision?.enabled, true);
    const sibling = (await post('/local/sessions', { projectId: project.id })).json<SessionView>();
    const ongoing = await post('/local/sessions/' + sibling.id + '/runs', {
      mode: 'ark',
      expertTeamChoice: 'none',
      prompt: '开发项目，持续执行直到完成，不要推送', workMode:'goal',
    });
    assert.equal(ongoing.statusCode, 200, ongoing.body);
    const liveGoal = ongoing.json<Run>();
    assert.equal(liveGoal.workMode, 'goal');
    await until(() => requests.length === 7);
    const nextRequirement = {
      sessionId: sibling.id,
      requestId: randomUUID(),
      prompt: '再加一份验收用的 result.csv',
    };
    const update = await post('/local/runs/' + liveGoal.id + '/steer', nextRequirement);
    assert.equal(update.statusCode, 200, update.body);
    requests[6].release();
    await until(
      () =>
        requests.length === 8 ||
        !local.store.get<Session>('session', sibling.id, login.user.id)!.activeRunId,
    );
    const updated = local.workflows.goal(login.user.id, sibling.id);
    assert.equal(
      updated?.userConstraints?.at(-1)?.text,
      nextRequirement.prompt,
      local.store.get<Run>('run', liveGoal.id, login.user.id)?.error,
    );
    assert.equal(updated?.userConstraints?.at(-1)?.sourceMessageId, update.json().messageId);
    assert(requests[7], local.store.get<Run>('run', liveGoal.id, login.user.id)?.error);
    assert.match(requests[7].users, /result.csv/);
    await post('/local/runs/' + liveGoal.id + '/stop', {});
    await t.test(
      'plan approval inherits the actual source run, even with stale browser defaults',
      async () => {
        const planned = (
          await post('/local/sessions', { projectId: project.id })
        ).json<SessionView>();
        const route = '/local/sessions/' + planned.id;
        const created = await api.app.inject({
          method: 'POST',
          url: '/api/skills',
          headers,
          payload: {
            name: 'Plan instructions',
            description: 'Plan source fixture',
            category: '测试',
            content: '# Plan source\nRead the original screenshot',
            enabled: true,
            scope: { kind: 'global' },
          },
        });
        assert(created.statusCode < 300, created.body);
        const skill = created.json().id;
        const initial = await post(route + '/runs', {
          mode: 'ark',
          workMode: 'plan',
          expertTeamChoice: 'none',
          prompt: 'PLAN_ALPHA 先拟定计划，确认后再按这张图片撰写说明',
          assetIds: [initialImage],
          skillIds: [skill],
          browserPreference: 'system',
        });
        assert.equal(initial.statusCode, 200, initial.body);
        const source = initial.json<Run>();
        const sent = () => requests.filter((r) => r.users.includes('PLAN_ALPHA'));
        await until(() => sent().length === 1);
        sent()[0].release('plan');
        await until(() => sent().length === 2);
        sent()[1].release();
        await until(
          () => local.store.get<Run>('run', source.id, login.user.id)?.status !== 'running',
        );
        const original = local.store.get<Run>('run', source.id, login.user.id)!;
        const plan = local.workflows.view(login.user.id, planned.id).plan;
        assert.equal(plan?.originRunId, source.id, original.error);
        // Simulate a second planning turn without replacing the stored plan.
        local.store.put('run', login.user.id, {
          ...original,
          id: randomUUID(),
          assetIds: [screenshot],
          skillIds: [],
          browserPreference: 'panel',
          startedAt: new Date().toISOString(),
        });
        const payload = { revision: plan!.revision, execute: true, browserPreference: 'panel' };
        const approve = () => post(route + '/plan/approve', payload);
        const execution = await approve();
        assert.equal(execution.statusCode, 200, execution.body);
        const started = execution.json<{ run: Run }>().run;
        assert.equal(started.browserPreference, 'system');
        assert.deepEqual(started.assetIds, [initialImage]);
        assert.deepEqual(started.skillIds, [skill]);
        assert.equal(started.expertTeamId, null);
        assert.equal(started.requirements?.sourceRunId, source.id);
        assert.deepEqual(started.requirements?.messageIds, original.requirements?.messageIds);
        const duplicate = await approve();
        assert.equal(duplicate.statusCode, 200, duplicate.body);
        assert.equal(duplicate.json().run.id, started.id);
        await until(() => sent().length === 3);
        assert.match(sent()[2].users, new RegExp(initialImage));
        assert.doesNotMatch(sent()[2].users, new RegExp(screenshot));
        await post('/local/runs/' + started.id + '/stop', {});
      },
    );
    await t.test('a parallel dispatch cannot race a new user restriction', async () => {
      const session = (
        await post('/local/sessions', { projectId: project.id })
      ).json<SessionView>();
      const response = await post('/local/sessions/' + session.id + '/runs', {
        mode: 'ark',
        workMode: 'act',
        expertTeamChoice: 'none',
        prompt: 'POLICY_TEST 本地核验，不上线',
      });
      assert.equal(response.statusCode, 200, response.body);
      const id = response.json<Run>().id;
      const sent = () => requests.filter((r) => r.users.includes('POLICY_TEST'));
      await until(() => sent().length === 1);
      sent()[0].release('batch');
      await until(() => sent().length === 2);
      await assert.rejects(access(join(project.root, 'premature.txt')), { code: 'ENOENT' });
      const latest = local.store.get<Run>('run', id, login.user.id)!;
      assert.equal(latest.requirements?.constraints[0]?.action, 'deploy');
      await post('/local/runs/' + id + '/stop', {});
    });
  },
);
