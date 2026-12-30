import { createMockApi } from '../scripts/mock-model.ts';
import { gameProductionTeamForEngine } from '../packages/shared/expert-teams.ts';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import type { AgentGoal, LocalBootstrap, Project, Run, SessionView } from '../packages/shared/types.ts';
import type { ReferenceMedia } from '../packages/shared/perception.ts';
import { referenceGamePromptForEngine } from '../scripts/reference-game-benchmark.ts';
import { readGoalAmendmentLineage, goalUserAmendmentKind } from '../apps/agent/goal-scoped-amendment.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';

const prompt = '请根据所附游戏录屏，完整复刻为可以直接游玩的浏览器游戏，并通过实际操作和录屏对照持续修正玩法、画面、动画与声音。';
async function fixture(interpret = false) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-game-admission-native-'));
  // The loopback upstream exercises the gateway and Pi/Goal lifecycle. No game or
  // perception output is fabricated as acceptance evidence.
  let makeApi = createApi, makeLocal = createLocalAgent;
  if (process.env.LIGHTMAO_ADMISSION_RUNTIME === 'dist') {
    makeApi = (await import(pathToFileURL(join(import.meta.dirname, '../dist/api/server.js')).href)).createApi;
    makeLocal = (await import(pathToFileURL(join(import.meta.dirname, '../dist/agent/server.js')).href)).createLocalAgent;
  } else assert(['source', undefined].includes(process.env.LIGHTMAO_ADMISSION_RUNTIME));
  const api = await createMockApi({ dataDir: join(dir, 'api'), demo: true }, makeApi, interpret ? {
    requirements(last) {
      const ordinary = '修复 report.json 文件直到测试通过';
      const scripts = [prompt, ...(['Web', 'Three.js', 'Godot'] as const).map(referenceGamePromptForEngine)];
      const quote = [ordinary, ...scripts].find(text => last.includes(JSON.stringify(text).slice(1, -1)));
      if (quote) return [{ action: quote === ordinary ? 'continuous' : 'playtest', value: 'require', quote }];
    },
  } : undefined);
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await makeLocal({
    dataDir: join(dir, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000,
  });
  const login = (await api.app.inject({
    method: 'POST', url: '/api/auth/demo', payload: {},
  })).json();
  const owner: string = login.user.id, headers = { authorization: 'Bearer ' + login.token };
  const call = (url: string, payload?: object) => local.app.inject({
    method: payload ? 'POST' : 'GET', url, headers, payload,
  });
  const bootstrap = (await call('/local/bootstrap')).json<LocalBootstrap>();
  const project = (await call('/local/projects', {
    name: 'Fresh admission fixture', engine: 'Web', expertTeamId: 'game-canvas-2d', description: '',
  })).json<Project>();
  const session = async (projectId = project.id) =>
    (await call('/local/sessions', { projectId })).json<SessionView>();
  const settled = async (id: string) => {
    const deadline = Date.now() + 16000;
    let run = (await call('/local/runs/' + id)).json<Run>();
    while (run.status === 'running' && Date.now() < deadline) {
      await delay(20);
      run = (await call('/local/runs/' + id)).json<Run>();
    }
    assert.notEqual(run.status, 'running', JSON.stringify(run));
    return run;
  };
  const close = async () => {
    await local.app.close();
    assert(api.store.list<{model: string}>('usage').every(row => !!row.model), 'gateway usage records identify the test model');
    assert.equal(api.store.list('generation').length, 0);
    await api.app.close();
    await rm(dir, { recursive: true, force: true });
  };
  return { api, local, owner, headers, call, project, session, settled, bootstrap, close, dir };
}

test('native admission validates reference ownership before creation or amendment', { timeout: 45000 }, async () => {
  const f = await fixture();
  try {
    const s = await f.session(), foreign = randomUUID();
    // Synthetic metadata tests ownership only, never media understanding.
    const metadata: ReferenceMedia = {
      id: foreign, projectId: randomUUID(), name: 'Ownership fixture',
      mime: 'video/mp4', bytes: 1, sha256: 'a'.repeat(64),
      createdAt: new Date().toISOString(), status: 'ready', frames: [], audios: [],
    };
    f.local.store.put('reference-media', f.owner, metadata);
    for (const referenceIds of [[randomUUID()], [foreign]]) {
      const before = ['agent-goal', 'goal-contract', 'goal-outline', 'run']
        .map((kind) => f.local.store.list(kind, f.owner).length);
      const response = await f.call('/local/sessions/' + s.id + '/runs', {
        prompt, mode: 'ark', referenceIds,
      });
      assert.equal(response.statusCode, referenceIds[0] === foreign ? 403 : 404, response.body);
      assert.deepEqual(['agent-goal', 'goal-contract', 'goal-outline', 'run']
        .map((kind) => f.local.store.list(kind, f.owner).length), before);
      assert.equal(f.local.workflows.goal(f.owner, s.id), undefined);
    }
    const goal = f.local.workflows.create(f.owner, s.id, f.project.id, prompt, 'ark', {});
    const before = structuredClone(f.local.workflows.goal(f.owner, s.id));
    const badAmendment = await f.call('/local/sessions/' + s.id + '/runs', {
      prompt: '创建完整游戏，新增不可见参考', mode: 'ark', referenceIds: [foreign],
    });
    assert.equal(badAmendment.statusCode, 403, badAmendment.body);
    assert.deepEqual(f.local.workflows.goal(f.owner, s.id), before);
    assert.equal(f.local.workflows.goal(f.owner, s.id)?.id, goal.id);
    const otherOwner = randomUUID(), invisible = randomUUID();
    f.local.store.put('reference-media', otherOwner, { ...metadata, id: invisible, projectId: f.project.id });
    const hidden = await f.call('/local/sessions/' + s.id + '/runs', {
      prompt, mode: 'ark', referenceIds: [invisible],
    });
    assert.equal(hidden.statusCode, 404);
    assert.deepEqual(f.local.workflows.goal(f.owner, s.id), before);
  } finally { await f.close(); }
});

test('ordinary deliverables keep artifact verification with or without an expert team', { timeout: 45000 }, async () => {
  const f = await fixture(true);
  try {
    for (const expertTeamChoice of ['none', 'project'] as const) {
      const session = await f.session();
      const response = await f.call('/local/sessions/' + session.id + '/runs', {
        prompt: '修复 report.json 文件直到测试通过', mode: 'ark', expertTeamChoice,
      });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.json<Run>().workMode, 'act');
      const run = await f.settled(response.json<Run>().id);
      assert.equal(run.expertTeamId, expertTeamChoice === 'none' ? null : 'game-canvas-2d');
      assert.equal(run.workMode, 'goal');
      const goal = f.local.workflows.goal(f.owner, session.id);
      assert.equal(run.goalId, goal?.id);
      assert.equal(goal?.evidencePolicy, 'artifact');
      const current = f.local.workflows.goal(f.owner, session.id)!;
      f.local.workflows.control(f.owner, session.id, 'pause', current.revision);
    }
  } finally { await f.close(); }
});

test('ordinary engine-specific recording prompts enter the same strict native Goal', { timeout: 60000 }, async () => {
  const f = await fixture(true);
  try {
    for (const engine of ['Web', 'Three.js', 'Godot'] as const) {
      const project = (await f.call('/local/projects', {
        name: engine + ' admission', engine, expertTeamId: gameProductionTeamForEngine(engine)?.id, description: '',
      })).json<Project>();
      const session = await f.session(project.id), referenceId = randomUUID();
      // Ownership metadata only; this test makes no fidelity or perception claim.
      f.local.store.put('reference-media', f.owner, {
        id: referenceId, projectId: project.id, name: 'Admission only',
        mime: 'video/mp4', bytes: 1, sha256: 'c'.repeat(64),
        createdAt: new Date().toISOString(), status: 'ready', frames: [], audios: [],
      } satisfies ReferenceMedia);
      const request = { prompt: referenceGamePromptForEngine(engine), referenceIds: [referenceId], mode: 'ark' };
      const response = await f.call('/local/sessions/' + session.id + '/runs', request);
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.json<Run>().workMode, 'act');
      const run = await f.settled(response.json<Run>().id), goal = f.local.workflows.goal(f.owner, session.id);
      assert.equal(run.workMode, 'goal', engine);
      assert.equal(run.goalId, goal?.id);
      assert.equal(goal?.objective, request.prompt);
      assert.equal(goal?.visualMinScore, 90);
      assert.equal(goal?.evidencePolicy, 'playtest');
      assert.deepEqual(run.referenceIds, request.referenceIds);
      const current = f.local.workflows.goal(f.owner, session.id)!;
      f.local.workflows.control(f.owner, session.id, 'pause', current.revision);
    }
  } finally { await f.close(); }
});

test('native ordinary request retains references and strict Goal across real mock model windows and user pause', { timeout: 60000 }, async () => {
  const f = await fixture(true);
  try {
    assert.equal(f.bootstrap.runtime.automaticGameGoals, true);
    assert.equal((await f.call('/local/health')).json().features.automaticGameGoals, true);
    const s = await f.session(), referenceId = randomUUID();
    const reference: ReferenceMedia = {
      id: referenceId, projectId: f.project.id, name: 'Reference ownership fixture',
      mime: 'video/mp4', bytes: 1, sha256: 'b'.repeat(64),
      createdAt: new Date().toISOString(), status: 'ready', frames: [], audios: [],
    };
    f.local.store.put('reference-media', f.owner, reference);
    const response = await f.call('/local/sessions/' + s.id + '/runs', {
      prompt, mode: 'ark', referenceIds: [referenceId],
      // Intentionally no workMode, goalOptions or skill IDs.
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json<Run>().workMode, 'act');
      const run = await f.settled(response.json<Run>().id), goal = f.local.workflows.goal(f.owner, s.id)!;
    assert.equal(run.workMode, 'goal');
    assert.equal(run.goalId, goal.id);
    assert.equal(goal.objective, prompt);
    assert.equal(goal.evidencePolicy, 'playtest');
    assert.equal(goal.visualMinScore, 90);
    assert.equal(goal.executionPolicy, 'continuous-v1');
    assert.equal(goal.supervision?.enabled, true);
    assert.deepEqual(run.referenceIds, [referenceId]);
    const first = await f.settled(run.id);
    assert.equal(first.status, 'completed', JSON.stringify(first));
    const deadline = Date.now() + 18000;
    while (f.local.workflows.goal(f.owner, s.id)!.rounds < 2 && Date.now() < deadline) {
      await f.local.tick();
      await delay(30);
    }
    const continued = f.local.workflows.goal(f.owner, s.id)!;
    assert(continued.rounds >= 2, JSON.stringify(continued));
    assert.equal(continued.id, goal.id);
    assert.equal(continued.contractHash, goal.contractHash);
    assert.equal(continued.objective, prompt);
    assert.equal(continued.visualMinScore, 90);
    const runs = f.local.store.list<Run>('run', f.owner).filter((r) => r.sessionId === s.id);
    assert(runs.length >= 2);
    for (const next of runs) {
      assert.equal(next.goalId, goal.id);
      assert.equal(next.workMode, 'goal');
      assert.deepEqual(next.referenceIds, [referenceId]);
    }
    const pause = await f.call('/local/sessions/' + s.id + '/goal/control', {
      action: 'pause', revision: continued.revision,
    });
    assert.equal(pause.statusCode, 200, pause.body);
    if (continued.currentRunId) await f.settled(continued.currentRunId);
    const paused = f.local.workflows.goal(f.owner, s.id)!;
    assert.equal(paused.status, 'paused');
    const count = f.local.store.list('run', f.owner).length;
    await f.local.tick();
    assert.equal(f.local.store.list('run', f.owner).length, count);
    assert.equal(f.local.workflows.goal(f.owner, s.id)?.status, 'paused');
    assert.equal(paused.completion, undefined);
    assert.notEqual(paused.status, 'completed', 'mock model windows do not grant full-game acceptance');
  } finally { await f.close(); }
});

test('ordinary authenticated HTTP amendment binds the same genuine user message and immutable global receipt',
  { timeout: 60000 }, async () => {
    const f = await fixture();
    try {
      const session = await f.session();
      const original = f.local.workflows.create(f.owner, session.id, f.project.id,
        '完整复刻游戏录屏，保留全部玩法、像素、角色身份、连续动作与完整同步音轨。', 'ark',
        { evidencePolicy: 'playtest', visualMinScore: 90 });
      const text = 'Only fix gameplay damage; assets can continue. 终验仍需全部玩法、像素、动作和完整同步音轨。';
      const response = await f.call('/local/sessions/' + session.id + '/runs', {
        prompt: text, mode: 'ark', goalIntent: 'amend',
      });
      assert.equal(response.statusCode, 200, response.body);
      const run = response.json<Run>();
      await f.settled(run.id);
      const current = f.local.workflows.goal(f.owner, session.id)!;
      const saved = f.local.store.get<any>('session', session.id, f.owner)!;
      const message = saved.messages.find((value: any) => value.role === 'user' && value.runId === run.id);
      assert(message); assert.equal(message.text, text);
      assert.equal(current.objective, original.objective);
      assert.equal(current.userConstraints!.at(-1)!.sourceMessageId, message.id);
      assert.equal(current.userConstraints!.at(-1)!.text, text);
      const read = readGoalAmendmentLineage(f.local.store, f.owner, current.id, session.id, f.project.id,
        original.contractHash!, current.contractHash!);
      assert.equal(read.entirelyLocal, false, 'prose alone cannot authenticate local scope');
      assert.equal(read.receipts.length, 1);
      assert.equal(read.receipts[0].request.messageId, message.id);
      assert.deepEqual(read.receipts[0].request.scope, { kind: 'global' });
      assert.equal(f.local.store.list(goalUserAmendmentKind, f.owner).length, 1);
      assert.equal(current.completion, undefined);
      f.local.workflows.control(f.owner, session.id, 'pause', current.revision);
    } finally { await f.close(); }
  });

test('ordinary authenticated HTTP local scope requires complete expected identities and preserves its full user message',
  { timeout: 60000 }, async () => {
    const f = await fixture(), executor = new IsolatedExecutor(join(f.dir, 'agent'));
    try {
      const session = await f.session();
      const contract = JSON.stringify({ entry: 'index.html', observedFacts: ['HTTP scope admission fixture only'],
        timeUnit: 'seconds', modules: {
          entry: { path: 'index.html', owner: 'main' },
          rules: { path: 'gameplay/rules.js', owner: 'gameplay' },
          swatch: { path: 'assets/swatch.png', owner: 'assets' },
        } });
      for (const [path, content] of Object.entries({
        'index.html': '<!doctype html><canvas></canvas>',
        'gameplay/rules.js': 'export const damage=2;\n',
        'assets/swatch.png': 'free HTTP resource fixture',
        'docs/game-contract.json': contract,
      })) await executor.file(f.project.root, true, 'write_file', { path, content });
      const source = await executor.file<EngineSnapshot>(f.project.root, false, 'fingerprint_project', {});
      const original = f.local.workflows.create(f.owner, session.id, f.project.id,
        '完整复刻全部玩法、像素、身份、连续动作及完整同步音轨。', 'ark',
        { evidencePolicy: 'playtest', visualMinScore: 90 });
      const scope = { kind: 'local', expectedGoalContractHash: original.contractHash,
        expectedGameContractSha256: createHash('sha256').update(contract).digest('hex'),
        expectedMainSourceSha256: source.sha256, moduleIds: ['rules'], eventIds: [] };
      const before = ['agent-goal', 'goal-contract', goalUserAmendmentKind, 'run', 'session']
        .map(kind => f.local.store.list(kind, f.owner));
      for (const payload of [
        { goalIntent: 'continue', goalAmendmentScope: scope },
        { goalIntent: 'amend', goalAmendmentScope: { ...scope, moduleIds: ['undeclared'] } },
        { goalIntent: 'amend', goalAmendmentScope: { ...scope, expectedMainSourceSha256: 'a'.repeat(64) } },
        { goalIntent: 'amend', goalAmendmentScope: { ...scope, eventIds: ['hit', 'hit'] } },
      ]) {
        const refused = await f.call('/local/sessions/' + session.id + '/runs',
          { prompt: '保留完整要求，新增技能约束', mode: 'ark', ...payload });
        assert([400, 409].includes(refused.statusCode), refused.body);
        assert.deepEqual(['agent-goal', 'goal-contract', goalUserAmendmentKind, 'run', 'session']
          .map(kind => f.local.store.list(kind, f.owner)), before);
      }
      const text = '技能伤害必须与原片一致；终验仍须保留全部玩法、完整音轨、角色身份、连续动作与音画同步。';
      const response = await f.call('/local/sessions/' + session.id + '/runs',
        { prompt: text, mode: 'ark', goalIntent: 'amend', goalAmendmentScope: scope });
      assert.equal(response.statusCode, 200, response.body);
      const run = response.json<Run>();
      await f.settled(run.id);
      const current = f.local.workflows.goal(f.owner, session.id)!;
      const saved = f.local.store.get<any>('session', session.id, f.owner);
      const message = saved.messages.find((value: any) => value.role === 'user' && value.runId === run.id);
      const read = readGoalAmendmentLineage(f.local.store, f.owner, current.id, session.id, f.project.id,
        original.contractHash!, current.contractHash!);
      assert.equal(read.entirelyLocal, true);
      assert.deepEqual(read.receipts[0].request.scope, scope);
      assert.equal(read.receipts[0].request.text, text);
      assert.equal(read.receipts[0].request.messageId, message.id);
      assert.equal(current.userConstraints!.at(-1)!.sourceMessageId, message.id);
      assert.equal(current.objective, original.objective);
      assert.equal(current.completion, undefined);
      f.local.workflows.control(f.owner, session.id, 'pause', current.revision);
    } finally { await executor.close(); await f.close(); }
  });

test('native explicit modes, read access and ordinary fixes keep their admission behavior', { timeout: 60000 }, async () => {
  const f = await fixture();
  try {
    for (const workMode of ['act', 'plan', 'goal'] as const) {
      const s = await f.session();
      const response = await f.call('/local/sessions/' + s.id + '/runs', {
        prompt, mode: 'ark', workMode,
        ...(workMode === 'goal' ? { goalOptions: { evidencePolicy: 'artifact', visualMinScore: 81 } } : {}),
      });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.json<Run>().workMode, workMode);
      const goal = f.local.workflows.goal(f.owner, s.id);
      if (workMode === 'goal') {
        assert.equal(goal?.evidencePolicy, 'artifact');
        assert.equal(goal?.visualMinScore, 81);
      } else assert.equal(goal, undefined);
      await f.settled(response.json<Run>().id);
      if (goal) f.local.workflows.control(f.owner, s.id, 'pause', f.local.workflows.goal(f.owner, s.id)!.revision);
    }
    for (const ordinary of ['只分析这个游戏录屏，不要实现', '生成游戏技能图标', '修复游戏动画加载错误']) {
      const s = await f.session();
      const response = await f.call('/local/sessions/' + s.id + '/runs', { prompt: ordinary, mode: 'ark' });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.json<Run>().workMode, 'act');
      assert.equal(f.local.workflows.goal(f.owner, s.id), undefined);
      await f.settled(response.json<Run>().id);
    }
    await f.api.app.inject({
      method: 'PATCH', url: '/api/permissions', headers: f.headers,
      payload: { mode: 'custom', revision: 0 },
    });
    f.local.store.put('project', f.owner, { ...f.project, access: 'read' });
    const readSession = await f.session();
    const readonly = await f.call('/local/sessions/' + readSession.id + '/runs', { prompt, mode: 'ark' });
    assert.equal(readonly.statusCode, 200, readonly.body);
    assert.equal(readonly.json<Run>().workMode, 'act');
    assert.equal(f.local.workflows.goal(f.owner, readSession.id), undefined);
    await f.settled(readonly.json<Run>().id);
    assert.equal(f.local.store.get<Project>('project', f.project.id, f.owner)?.access, 'read');
  } finally { await f.close(); }
});

// Run with a fresh gateway account so the model request rate limit from the
// admission matrix cannot affect the held-goal scenarios.
test('held Goals survive new requests without implicit promotion', { timeout: 60000 }, async () => {
  const f = await fixture();
  try {
    const permission = await f.api.app.inject({
      method: 'PATCH', url: '/api/permissions', headers: f.headers,
      payload: { mode: 'custom', revision: 0 },
    });
    assert.equal(permission.statusCode, 200, permission.body);
    for (const status of ['paused', 'interrupted', 'waiting_permission', 'blocked', 'budget_limited', 'credit_limited'] as const) {
      const s = await f.session();
      const goal = f.local.workflows.create(f.owner, s.id, f.project.id, 'Original held fixture goal', 'ark', {});
      // These are explicit lifecycle-state fixtures, not invented production
      // failure/budget evidence. Verify admission cannot erase any held record.
      f.local.store.put('agent-goal', f.owner, { ...goal, status, nextRunAt: undefined });
      const before = structuredClone(f.local.workflows.goal(f.owner, s.id));
      const response = await f.call('/local/sessions/' + s.id + '/runs', { prompt, mode: 'ark' });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.json<Run>().workMode, 'act', status);
      assert.equal(response.json<Run>().goalId, undefined, status);
      await f.settled(response.json<Run>().id);
      assert.deepEqual(f.local.workflows.goal(f.owner, s.id), before, status);
    }
  } finally { await f.close(); }
});
