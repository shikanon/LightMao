import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { useProjectFiles } from './helpers/project-file-fixture.ts';
import { gatewayAgentModel, goalReviewRequest } from '../apps/agent/provider.ts';
import { buildGoalReviewPrompt } from '../apps/agent/goal-supervisor-protocol.ts';
import type { TraceEvent } from '../packages/shared/trace.ts';
import { goalEnvironment } from '../apps/agent/goal-observer.ts';
import {
  agentModelRouting,
  smartAgentModels,
  subagentModelRole,
} from '../packages/shared/agent-model-routing.ts';
import {
  COZE_TURBO_261215, DEEPSEEK_FLASH_261214, DEFAULT_AGENT_MODEL, DEFAULT_VISION_MODEL,
} from '../packages/shared/model-budget.ts';
import { GLM_5_4_MODEL_ID, KIMI_K3_1_PRO_MODEL_ID } from '../packages/shared/model-protocol.ts';
import type { CloudBootstrap } from '../packages/shared/types.ts';

const main = {
  alias: 'doubao',
  label: 'Configured Main',
  modelId: DEFAULT_AGENT_MODEL,
  enabled: true,
  revision: 3,
  contextWindowTokens: 1024000,
  maxOutputTokens: 128000,
};
test('smart routing keeps exact physical identities and model budgets, while configured/fixed choices remain explicit', () => {
  assert.deepEqual(agentModelRouting(main).roles.main, main);
  const smart = agentModelRouting(main, { mode: 'smart', revision: 4 });
  assert.equal(smart.roles.main.modelId, DEFAULT_AGENT_MODEL);
  assert.equal(smart.roles.coding.modelId, DEFAULT_AGENT_MODEL);
  assert.equal(smart.roles.art.modelId, KIMI_K3_1_PRO_MODEL_ID);
  assert.equal(smart.roles.review.modelId, DEFAULT_VISION_MODEL);
  assert.equal(smart.roles.coding.maxOutputTokens, 128000);
  assert.equal(smart.roles.coding.contextWindowTokens, 258000);
  const fixed = agentModelRouting(main, {
    mode: 'fixed',
    modelId: DEFAULT_VISION_MODEL,
    revision: 5,
  });
  assert(Object.values(fixed.roles).every((m) => m.modelId === DEFAULT_VISION_MODEL));
  const backend = { model: smart.roles.main, agentModelRouting: smart };
  const actual = gatewayAgentModel('http://localhost:1234', backend, 'art');
  assert.equal(actual.provider, 'lightmao:' + KIMI_K3_1_PRO_MODEL_ID);
  assert.equal(actual.headers?.['X-Lightmao-Agent-Role'], 'art');
  assert.equal(actual.headers?.['X-Lightmao-Expected-Selection-Revision'], '4');
  assert.equal(actual.maxTokens, 65536);
  assert.equal(subagentModelRole({ id: 'framework', kind: 'implementer' }), 'coding');
  assert.equal(subagentModelRole({ id: 'assets', kind: 'implementer' }), 'art');
  assert.equal(subagentModelRole({ id: 'custom-auditor', kind: 'reviewer' }), 'review');
  assert.equal(subagentModelRole({ id: 'boss-art', kind: 'implementer', capabilities: ['project', 'video'] }), 'art');
  assert.equal(subagentModelRole({ id: 'custom-coder', kind: 'implementer', capabilities: ['project'] }), 'main');
  const small = agentModelRouting(
    { ...main, contextWindowTokens: 32000, maxOutputTokens: 8000 },
    { mode: 'smart', revision: 1 },
  );
  assert(
    Object.values(small.roles).every(
      (m) => m.contextWindowTokens! <= 32000 && m.maxOutputTokens! <= 8000,
    ),
  );
});

test('changing role selection invalidates the Goal environment even if Main keeps the same physical model', () => {
  const bootstrap = {
    model: main,
    plugins: [],
    skills: [],
    agentModelRouting: agentModelRouting(main),
  } as unknown as CloudBootstrap;
  const before = goalEnvironment(bootstrap, 'local', 0);
  const smart = {
    ...bootstrap,
    agentModelRouting: agentModelRouting(main, { mode: 'smart', revision: 1 }),
  };
  assert.equal(smart.model.modelId, bootstrap.model.modelId);
  assert.notEqual(goalEnvironment(smart, 'local', 0), before);
});

test('account-scoped model choice CAS rejects stale or arbitrary routes before billing, and preserves other users and global configuration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-model-policy-'));
  const requests: any[] = [];
  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    requests.push(JSON.parse(raw));
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        choices: [{ message: { content: 'fixture' }, finish_reason: 'stop' }],
        usage: { total_tokens: 3 },
      }),
    );
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const api = await createApi({
    dataDir: root,
    demo: true,
    arkKey: 'unbilled-local-fixture',
    arkBase: 'http://127.0.0.1:' + (upstream.address() as any).port,
    maxOutputTokens: 128000,
  });
  try {
    const login = (
      await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
    ).json();
    const headers = { authorization: 'Bearer ' + login.token };
    // Preserve the earlier owner's preference while migrating future writes to
    // unique account IDs: records uses a global (kind,id) primary key.
    api.store.put('agent-model-selection', login.user.id, {
      id: 'current',
      selection: { mode: 'configured', revision: 0 },
    });
    const original = structuredClone(api.store.get('config', 'model', 'system'));
    const smart = await api.app.inject({
      method: 'PATCH',
      url: '/api/model-selection',
      headers,
      payload: { mode: 'smart', revision: 0 },
    });
    assert.equal(smart.statusCode, 200, smart.body);
    assert.equal(smart.json().revision, 1);
    const stale = await api.app.inject({
      method: 'PATCH',
      url: '/api/model-selection',
      headers,
      payload: { mode: 'fixed', modelId: KIMI_K3_1_PRO_MODEL_ID, revision: 0 },
    });
    assert.equal(stale.statusCode, 409);
    for (const payload of [
      { mode: 'fixed', modelId: 'arbitrary-private-provider', revision: 1 },
      { mode: 'smart', revision: 1, roles: { main: 'bad' } },
    ])
      assert.equal(
        (await api.app.inject({ method: 'PATCH', url: '/api/model-selection', headers, payload }))
          .statusCode,
        400,
      );
    const call = (
      role: string,
      selectionRevision = '1',
      modelId = smartAgentModels[role as keyof typeof smartAgentModels],
    ) =>
      api.app.inject({
        method: 'POST',
        url: '/api/v1/chat/completions',
        headers: {
          ...headers,
          'x-lightmao-agent-role': role,
          'x-lightmao-expected-model': encodeURIComponent(modelId || ''),
          'x-lightmao-expected-model-revision': '0',
          'x-lightmao-expected-selection-revision': selectionRevision,
        },
        payload: {
          model: 'doubao',
          messages: [{ role: 'user', content: 'unbilled fixture' }],
          stream: false,
          max_tokens: 4096,
        },
      });
    assert.equal((await call('coding', '0')).statusCode, 409);
    assert.equal((await call('art', '1', DEFAULT_AGENT_MODEL)).statusCode, 409);
    assert.equal((await call('unregistered')).statusCode, 400);
    assert.equal(requests.length, 0);
    assert.equal(api.store.list('usage', 'system').length, 0);
    for (const role of ['main', 'coding', 'art', 'review']) {
      const response = await call(role);
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.headers['x-lightmao-model-role'], 'agent:' + role);
      assert.equal(response.headers['x-lightmao-selection-revision'], '1');
      assert.equal(
        decodeURIComponent(String(response.headers['x-lightmao-model-id'])),
        smartAgentModels[role as keyof typeof smartAgentModels],
      );
    }
    assert.deepEqual(
      requests.map((r) => r.model),
      Object.values(smartAgentModels),
    );
    assert(
      api.store
        .list<any>('usage', 'system')
        .every((u) => u.agentModelRole && u.modelSelectionRevision === 1),
    );
    assert.deepEqual(api.store.get('config', 'model', 'system'), original);
    await api.auth.createUser(
      'Other',
      'other-policy@example.test',
      'Other-policy-password-2026',
      'member',
    );
    const other = (
      await api.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'other-policy@example.test', password: 'Other-policy-password-2026' },
      })
    ).json();
    const independent = (
      await api.app.inject({
        method: 'GET',
        url: '/api/model-selection',
        headers: { authorization: 'Bearer ' + other.token },
      })
    ).json();
    assert.equal(independent.mode, 'configured');
    assert.equal(independent.revision, 0);
    const otherHeaders = { authorization: 'Bearer ' + other.token };
    const otherFixed = await api.app.inject({
      method: 'PATCH',
      url: '/api/model-selection',
      headers: otherHeaders,
      payload: { mode: 'fixed', modelId: DEFAULT_VISION_MODEL, revision: 0 },
    });
    assert.equal(otherFixed.statusCode, 200, otherFixed.body);
    assert.equal(otherFixed.json().mode, 'fixed');
    const readChoice = async (auth: Record<string, string>) =>
      (await api.app.inject({ method: 'GET', url: '/api/model-selection', headers: auth })).json();
    assert.equal((await readChoice(headers)).mode, 'smart');
    assert.equal((await readChoice(otherHeaders)).modelId, DEFAULT_VISION_MODEL);
    const auditBefore = api.store.list('audit', 'system').length;
    const fixed = await api.app.inject({
      method: 'PATCH',
      url: '/api/model-selection',
      headers,
      payload: { mode: 'fixed', modelId: KIMI_K3_1_PRO_MODEL_ID, revision: 1 },
    });
    assert.equal(fixed.statusCode, 200);
    assert(
      Object.values(fixed.json().roles).every((r: any) => r.modelId === KIMI_K3_1_PRO_MODEL_ID),
    );
    assert.equal(api.store.list('audit', 'system').length, auditBefore + 1);
    assert.equal((await readChoice(otherHeaders)).modelId, DEFAULT_VISION_MODEL);
    assert.equal((await readChoice(otherHeaders)).revision, 1);
    assert.equal((await readChoice(headers)).modelId, KIMI_K3_1_PRO_MODEL_ID);
    const setImage = (imageInput: string, revision: number, modelId = KIMI_K3_1_PRO_MODEL_ID) =>
      api.app.inject({
        method: 'PATCH', url: '/api/model-selection', headers,
        payload: { mode: 'image-input', modelId, imageInput, revision },
      });
    const disabled = await setImage('off', 2);
    assert.equal(disabled.statusCode, 200, disabled.body);
    assert.equal(disabled.json().mode, 'fixed');
    assert.equal(disabled.json().roles.main.imageInput, 'off');
    assert.equal((await setImage('on', 2)).statusCode, 409);
    assert.equal((await setImage('on', 3, 'bad-route')).statusCode, 409);
    assert.equal((await readChoice(otherHeaders)).imageInputs, undefined);
    assert.equal((await readChoice(headers)).roles.art.imageInput, 'off');
    const beforeBlocked = requests.length;
    const blocked = await api.app.inject({
      method: 'POST', url: '/api/v1/chat/completions',
      headers: { ...headers, 'x-lightmao-task-model': KIMI_K3_1_PRO_MODEL_ID },
      payload: {
        model: 'doubao',
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AA==' } }] }],
      },
    });
    assert.equal(blocked.statusCode, 409, blocked.body);
    assert.equal(requests.length, beforeBlocked);
    const reset = await setImage('auto', 3);
    assert.equal(reset.statusCode, 200, reset.body);
    assert.equal(reset.json().roles.main.imageInput, undefined);
    const patchChoice = async (payload: object, status = 200) => {
      const response = await api.app.inject({ method: 'PATCH', url: '/api/model-selection', headers, payload });
      assert.equal(response.statusCode, status, response.body);
      return response.json();
    };
    assert.deepEqual(fixed.json().reasoning.levels, ['low', 'high', 'max']);
    await patchChoice({ modelId: KIMI_K3_1_PRO_MODEL_ID, reasoningEffort: 'none', revision: 4 }, 400);
    await patchChoice({ modelId: GLM_5_4_MODEL_ID, reasoningEffort: 'low', revision: 4 }, 409);
    const coze = await patchChoice({ mode: 'fixed', modelId: COZE_TURBO_261215, revision: 4 });
    assert.deepEqual(coze.reasoning.levels, ['none', 'low', 'high', 'max']);
    assert.equal(coze.reasoning.effort, 'high');
    await patchChoice({ modelId: COZE_TURBO_261215, reasoningEffort: 'ultra', revision: 5 }, 400);
    await patchChoice({ modelId: COZE_TURBO_261215, reasoningEffort: 'none', revision: 5 });
    await patchChoice({ modelId: COZE_TURBO_261215, reasoningEffort: 'low', revision: 5 }, 409);
    const deepseek = await patchChoice({ mode: 'fixed', modelId: DEEPSEEK_FLASH_261214, revision: 6 });
    assert.equal(deepseek.reasoning.effort, 'high');
    await patchChoice({ modelId: DEEPSEEK_FLASH_261214, reasoningEffort: 'max', revision: 7 });
    assert.equal((await readChoice(headers)).reasoning.effort, 'max');
    const restored = await patchChoice({ mode: 'fixed', modelId: COZE_TURBO_261215, revision: 8 });
    assert.equal(restored.reasoning.effort, 'none');
    const glm = await patchChoice({ mode: 'fixed', modelId: GLM_5_4_MODEL_ID, revision: 9 });
    assert.deepEqual(glm.reasoning.levels, ['low', 'high', 'max']);
    await patchChoice({ modelId: GLM_5_4_MODEL_ID, reasoningEffort: 'none', revision: 10 }, 400);
    await patchChoice({ mode: 'smart', revision: 10 });
    const smartDepth = await patchChoice({ modelId: DEFAULT_AGENT_MODEL, reasoningEffort: 'low', revision: 11 });
    assert.equal(smartDepth.mode, 'smart');
    assert.equal(smartDepth.roles.art.modelId, KIMI_K3_1_PRO_MODEL_ID);
    assert.equal((await readChoice(otherHeaders)).revision, 1);
    assert.deepEqual(api.store.get('config', 'model', 'system'), original);
  } finally {
    await api.app.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test(
  'actual Main and private Pi workers use their selected roles without sharing role memory or merging private output',
  { timeout: 40000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'lm-smart-private-pi-'));
    await useProjectFiles(t, root);
    const requests: { role: string; model: string }[] = [],
      errors: string[] = [];
    const counts = new Map<string, number>();
    let api: Awaited<ReturnType<typeof createApi>>,
      local: Awaited<ReturnType<typeof createLocalAgent>>,
      owner: string,
      session: any,
      project: any;
    const sse = (res: ServerResponse, delta: object, calls: boolean) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [d, f] of [
        [delta, null],
        [{}, calls ? 'tool_calls' : 'stop'],
      ] as const)
        res.write(
          'data: ' +
            JSON.stringify({
              id: 'unbilled-role-fixture',
              choices: [{ index: 0, delta: d, finish_reason: f }],
              ...(f
                ? { usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 } }
                : {}),
            }) +
            '\n\n',
        );
      res.end('data: [DONE]\n\n');
    };
    const call = (res: ServerResponse, entries: [string, object][]) =>
      sse(
        res,
        {
          role: 'assistant',
          tool_calls: entries.map(([name, args], index) => ({
            index,
            id: randomUUID(),
            type: 'function',
            function: { name, arguments: JSON.stringify(args) },
          })),
        },
        true,
      );
    const upstream = createServer(async (req, res) => {
      try {
        let raw = '';
        for await (const c of req) raw += c;
        const body = JSON.parse(raw),
          text = JSON.stringify(body.messages);
        const assignment = body.messages
          .map((m: any) =>
            typeof m.content === 'string'
              ? m.content
              : Array.isArray(m.content)
                ? m.content.map((c: any) => c.text || '').join('\n')
                : '',
          )
          .find((s: string) => s.includes('全局任务中的角色：'));
        const childRole = assignment?.match(/全局任务中的角色：(\{[^\n]*\})\n当前任务：/)?.[1];
        const role = childRole ? JSON.parse(childRole).id : 'main';
        requests.push({ role, model: body.model });
        const n = (counts.get(role) || 0) + 1;
        counts.set(role, n);
        assert.equal(body.stream, true);
        if (role === 'main') {
          assert.equal(body.model, DEFAULT_AGENT_MODEL);
          if (n === 1)
            call(res, [
              [
                'plan_subagents',
                {
                  objective: '独立协作路由验证',
                  milestones: ['交付三个独立报告'],
                  roles: [
                    {
                      id: 'framework',
                      name: 'Code',
                      kind: 'implementer',
                      writePaths: ['runtime/proof.txt'],
                    },
                    {
                      id: 'assets',
                      name: 'Art',
                      kind: 'implementer',
                      writePaths: ['handoffs/proof.txt'],
                    },
                    { id: 'auditor', name: 'Review', kind: 'reviewer', writePaths: [] },
                  ],
                },
              ],
            ]);
          else if (n === 2)
            call(
              res,
              ['framework', 'assets', 'auditor'].map((id) => [
                'delegate_subagent',
                {
                  roleId: id,
                  objective: '仅交付本角色隔离测试报告，不改主工程',
                  acceptance: '真实私有交付或只读报告',
                  writePaths:
                    id === 'framework'
                      ? ['runtime/proof.txt']
                      : id === 'assets'
                        ? ['handoffs/proof.txt']
                        : [],
                },
              ]),
            );
          else if (n <= 5) {
            const id = ['framework', 'assets', 'auditor'][n - 3];
            const task = local.collaboration
              .tasks(owner, session.id)
              .find((t) => t.role.id === id);
            assert(task);
            call(res, [['get_subagent_result', { taskId: task!.id, waitSeconds: 25 }]]);
          } else
            sse(res, { role: 'assistant', content: '独立角色已汇报；尚未合并或验收。' }, false);
        } else {
          assert.equal(
            body.model,
            role === 'auditor'
              ? DEFAULT_VISION_MODEL
              : role === 'assets'
                ? KIMI_K3_1_PRO_MODEL_ID
                : DEFAULT_AGENT_MODEL,
          );
          for (const other of ['framework', 'assets'].filter((id) => id !== role))
            assert(
              !text.includes('OTHER_ROLE_PRIVATE_CONTENT:' + other),
              'role output must not be copied into another private context',
            );
          if (n === 1 && role !== 'auditor')
            call(res, [
              [
                'write_file',
                {
                  path: role === 'framework' ? 'runtime/proof.txt' : 'handoffs/proof.txt',
                  content: 'OTHER_ROLE_PRIVATE_CONTENT:' + role,
                },
              ],
            ]);
          else
            sse(
              res,
              { role: 'assistant', content: '本角色隔离交付完成，等待主 Agent 核验。' },
              false,
            );
        }
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
        res.writeHead(500).end('{}');
      }
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    try {
      api = await createApi({
        dataDir: join(root, 'api'),
        demo: true,
        arkKey: 'unbilled-private-role-fixture',
        arkBase: 'http://127.0.0.1:' + (upstream.address() as any).port,
        permissionMode: 'full',
        maxOutputTokens: 128000,
      });
      await api.app.listen({ host: '127.0.0.1', port: 0 });
      const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      owner = login.user.id;
      const headers = { authorization: 'Bearer ' + login.token };
      assert.equal(
        (
          await api.app.inject({
            method: 'PATCH',
            url: '/api/model-selection',
            headers,
            payload: { mode: 'smart', revision: 0 },
          })
        ).statusCode,
        200,
      );
      local = await createLocalAgent({
        dataDir: join(root, 'agent'),
        apiUrl: api.app.listeningOrigin,
        tickMs: 3600000,
      });
      const request = async (method: 'GET' | 'POST', url: string, payload?: object) => {
        const r = await local.app.inject({ method, url, headers, payload });
        assert.equal(r.statusCode, 200, r.body);
        return r.json();
      };
      project = (await request('GET', '/local/bootstrap')).projects[0];
      session = await request('POST', '/local/sessions', {
        projectId: project.id,
        title: '原生智能角色路由',
      });
      const run = await request('POST', '/local/sessions/' + session.id + '/runs', {
        mode: 'ark',
        workMode: 'act',
        expertTeamChoice: 'game-development',
        prompt:
          '使用协作 subagent，plan_subagents 并 delegate_subagent 验证三个独立角色；只做路由验证，不开发游戏。',
      });
      let current;
      const deadline = Date.now() + 28000;
      do {
        current = await request('GET', '/local/runs/' + run.id);
        if (current.status !== 'running') break;
        await delay(30);
      } while (Date.now() < deadline);
      assert.deepEqual(errors, []);
      assert.equal(current.status, 'completed', current.error);
      const tasks = local.collaboration.tasks(owner, session.id);
      assert.equal(tasks.length, 3);
      for (const task of tasks) assert.equal(task.status, 'reported', task.summary);
      assert(requests.some((r) => r.role === 'auditor' && r.model === DEFAULT_VISION_MODEL));
      for (const role of ['framework', 'assets']) {
        const task = tasks.find((t) => t.role.id === role)!;
        const path = role === 'framework' ? 'runtime/proof.txt' : 'handoffs/proof.txt';
        const branch = local.store.get<any>('project', task.id, owner)!;
        assert.equal(
          await readFile(join(branch.root, path), 'utf8'),
          'OTHER_ROLE_PRIVATE_CONTENT:' + role,
        );
        await assert.rejects(access(join(project.root, path)));
        const method = local.store
          .list<any>('trace-event', owner)
          .find((e) => e.traceId === task.id && e.kind === 'subagent.execution_method');
        const payload = local.store.get<any>('trace-payload', method.payloadRef, owner)!;
        assert.equal(
          JSON.parse(payload.text).modelId,
          role === 'assets' ? KIMI_K3_1_PRO_MODEL_ID : DEFAULT_AGENT_MODEL,
        );
      }
    } finally {
      await local!?.app.close();
      await api!?.app.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  process.platform === 'darwin'
    ? 'the independent Goal watchdog uses the selected review model while Main keeps its own model'
    : 'Goal blocks unsandboxed review and its archived prompt routes independently of Main at the test gateway',
  { timeout: 30000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'lm-smart-watchdog-'));
    await useProjectFiles(t, root);
    const errors: string[] = [];
    let api: Awaited<ReturnType<typeof createApi>>,
      local: Awaited<ReturnType<typeof createLocalAgent>>,
      owner: string,
      session: any;
    let mainRequests = 0,
      reviewed = false;
    const upstream = createServer(async (req, res) => {
      try {
        let raw = '';
        for await (const c of req) raw += c;
        const body = JSON.parse(raw);
        if (!body.stream) {
          assert.equal(body.model, DEFAULT_VISION_MODEL);
          assert(JSON.stringify(body.messages).includes('review_snapshot'));
          reviewed = true;
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      action: 'needs_user',
                      summary: '仅验证独立监护模型；目标未完成。',
                      newAttempts: [],
                      completionAssessment: {
                        status: 'not_ready',
                        explanation: '未制作实际产物。',
                        missingEvidence: ['实际交付'],
                      },
                      question: '独立测试已取得路由证据。',
                    }),
                  },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
            }),
          );
          return;
        }
        assert.equal(body.model, DEFAULT_AGENT_MODEL);
        mainRequests++;
        const g = local.workflows.goal(owner, session.id)!;
        const delta =
          mainRequests === 1
            ? {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'plan-' + randomUUID(),
                    type: 'function',
                    function: {
                      name: 'update_plan',
                      arguments: JSON.stringify({
                        contractHash: g.contractHash,
                        steps: [
                          {
                            id: 'first',
                            text: '准备可核验说明',
                            status: 'in_progress',
                            acceptance: '说明真实保存并可回读',
                          },
                        ],
                      }),
                    },
                  },
                ],
              }
            : { role: 'assistant', content: '已保存计划，尚未制作交付，原目标未完成。' };
        res.setHeader('content-type', 'text/event-stream');
        res.write(
          'data: ' +
            JSON.stringify({
              id: 'unbilled-watchdog-fixture',
              choices: [{ index: 0, delta, finish_reason: null }],
            }) +
            '\n\n',
        );
        res.write(
          'data: ' +
            JSON.stringify({
              id: 'unbilled-watchdog-fixture',
              choices: [
                { index: 0, delta: {}, finish_reason: mainRequests === 1 ? 'tool_calls' : 'stop' },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
            }) +
            '\n\n',
        );
        res.end('data: [DONE]\n\n');
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
        res.writeHead(500).end('{}');
      }
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    try {
      api = await createApi({
        dataDir: join(root, 'api'),
        demo: true,
        arkKey: 'unbilled-watchdog-role-fixture',
        arkBase: 'http://127.0.0.1:' + (upstream.address() as any).port,
      });
      await api.app.listen({ host: '127.0.0.1', port: 0 });
      const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      owner = login.user.id;
      const headers = { authorization: 'Bearer ' + login.token };
      await api.app.inject({
        method: 'PATCH',
        url: '/api/model-selection',
        headers,
        payload: { mode: 'smart', revision: 0 },
      });
      local = await createLocalAgent({
        dataDir: join(root, 'agent'),
        apiUrl: api.app.listeningOrigin,
        tickMs: 20,
      });
      const request = async (method: 'GET' | 'POST', url: string, payload?: object) => {
        const r = await local.app.inject({ method, url, headers, payload });
        assert.equal(r.statusCode, 200, r.body);
        return r.json();
      };
      const project = (await request('GET', '/local/bootstrap')).projects[0];
      session = await request('POST', '/local/sessions', {
        projectId: project.id,
        title: '独立监护角色路由',
      });
      await request('POST', '/local/sessions/' + session.id + '/runs', {
        mode: 'ark',
        workMode: 'goal',
        prompt: '准备可核验的说明文档；当前测试仅核对模型路由，仍保留实际交付验收。',
      });
      const deadline = Date.now() + 15000;
      const lastReview = () => local.workflows.goal(owner, session.id)?.supervision?.lastReview;
      while (!lastReview() && !errors.length && Date.now() < deadline) await delay(25);
      assert.deepEqual(errors, []);
      const attempt = lastReview();
      assert(attempt, 'Goal did not finish a review attempt');
      if (process.platform === 'darwin') {
        assert.equal(attempt.outcome, 'completed', attempt.summary);
      } else {
        assert.equal(attempt.outcome, 'failed');
        assert.match(attempt.summary, process.platform === 'win32' ? /需要系统隔离的外部程序暂不可用/ : /隔离执行尚未开放/);
        assert.equal(reviewed, false);
        const failure = local.store.list<TraceEvent>('trace-event', owner)
          .find(e => e.spanId === attempt.id && e.kind === 'goal.review.failed');
        assert(failure?.payloadRef);
        const detail = local.traces.payloadValue(owner, failure.traceId, failure.payloadRef) as {
          audit: { invokeStatus: string };
        };
        assert.equal(detail.audit.invokeStatus, 'not_started');
        assert.equal(local.store.get('goal-review-submission', attempt.id, owner), undefined);

        // Exercise the same request builder against the local fixture only.
        // Never feed the response back to Goal as a verified review.
        const archive = local.store.get<{ text: string }>('goal-review-input', attempt.id, owner);
        assert(archive);
        const bootstrap = await api.app.inject({ method: 'GET', url: '/api/bootstrap', headers });
        assert.equal(bootstrap.statusCode, 200);
        const review = goalReviewRequest(
          api.app.listeningOrigin,
          bootstrap.json<CloudBootstrap>(),
          buildGoalReviewPrompt(JSON.parse(archive.text)),
          2048,
        );
        const response = await api.app.inject({
          method: 'POST',
          url: '/api/v1/chat/completions',
          headers: { ...headers, ...review.headers },
          payload: review.payload,
        });
        assert.equal(response.statusCode, 200, response.body);
        assert.equal(lastReview()?.outcome, 'failed');
      }
      assert.deepEqual(errors, []);
      assert(reviewed, 'the gateway must route review separately from Main');
      assert(mainRequests >= 2);
      const uses = api.store.list<any>('usage', 'system').filter((u) => u.userId === owner);
      assert(uses.some((u) => u.agentModelRole === 'review' && u.model === DEFAULT_VISION_MODEL));
      assert(uses.some((u) => u.agentModelRole === 'main' && u.model === DEFAULT_AGENT_MODEL));
      assert.notEqual(local.workflows.goal(owner, session.id)?.status, 'completed');
    } finally {
      await local!?.app.close();
      await api!?.app.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  },
);
