import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Project, Run, SessionView } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const moduleText = 'export const unit = { state: "ready" };\n';
const configBefore = '{"unit":{"revision":"before"}}\n';
const configAfter = '{"unit":{"revision":"after"}}\n';
const sources = () => Promise.all([
  'apps/agent/server.ts', 'apps/agent/isolation.ts', 'apps/agent/file-worker.ts',
  'apps/agent/tool-context.ts', 'apps/agent/collaboration.ts', 'apps/agent/collaboration-tools.ts',
  'apps/agent/source-mutation.ts', 'apps/agent/sandbox.ts', 'apps/agent/shared-file-changes.ts',
  'apps/agent/game-asset-bundle.ts', 'packages/shared/source-mutation.ts', 'packages/shared/types.ts',
  'dist/runtime/file-worker.cjs', 'tests/source-mutation-native.test.ts', 'tests/source-mutation-freshness.test.ts',
  'tests/source-mutation-main-native.test.ts',
].map(async path => ({ path, sha256: sha(await readFile(path)) })));

test('native Act Main with explicit collaboration scope retires original source observations after real private-source CAS and rollback', {
  skip: process.platform !== 'darwin', timeout: 90000,
}, async () => {
  const root = await mkdtemp('/tmp/lm-source-mutation-main-'), wires: any[] = [],
    errors: string[] = [], violations: string[] = [], sourceAtStart = await sources();
  let passed = false, owner = '', missingRef = '', taskId = '', checkpointId = '',
    mainRequests = 0, childRequests = 0, project: Project | undefined,
    session: SessionView | undefined, run: Run | undefined;
  const message = (body: any, id: string) => body.messages.find((m: any) =>
    m.role === 'tool' && m.tool_call_id === id);
  const check = (condition: boolean, label: string) => { if (!condition) violations.push(label); };
  const upstream = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString('utf8'), body = JSON.parse(raw);
      const child = text(body.messages.filter((m: any) => m.role === 'system')
        .map((m: any) => ({ type: 'text', text: text(m.content) }))).includes('你是 LightMao 的独立子 Agent');
      wires.push({ child, body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) });
      let call: [string, object] | undefined, batch: [string, string, object][] | undefined;
      const count = child ? childRequests++ : mainRequests++;
      if (child) {
        if (count === 0) call = ['write_file', { path: 'gameplay/units/index.js', content: moduleText }];
        else if (count === 1) call = ['write_file', { path: 'gameplay/state.json', content: configAfter }];
        else assert.equal(count, 2);
      } else {
        if (count === 0) batch = [
          ['old-missing', 'list_files', { path: './gameplay//units' }],
          ['old-list', 'list_files', { path: 'gameplay' }],
          ['old-module', 'inspect_module_links', { path: 'index.js' }],
          ['old-json', 'read_file', { path: 'gameplay/state.json', jsonPointer: '/unit' }],
        ];
        else if (count === 1) {
          const original = text(message(body, 'old-missing')?.content);
          assert(original.includes('[工具失败] list_files') && original.includes('PROJECT_DIRECTORY_MISSING'));
          missingRef = /详情引用 ([a-f0-9]{64})/u.exec(original)![1];
          call = ['plan_subagents', {
          objective: '核对主工程原始观察和真实协作源码合并、回滚',
          milestones: ['读主工程', '审阅私有源码', '核验并合并', '核对回滚'],
          roles: [{ id: 'builder', name: '模块实现', kind: 'implementer',
            writePaths: ['gameplay/'], capabilities: ['project'] }],
          }];
        } else if (count === 2) call = ['delegate_subagent', { roleId: 'builder',
          objective: '修改私有源码，创建gameplay/units/index.js并更新gameplay/state.json。',
          acceptance: '主Agent阅读实际私有diff后核验CAS；仍未证明游戏质量。',
          writePaths: ['gameplay/'], maxTurns: 4 }];
        else if (count === 3) {
          taskId = local.collaboration.tasks(owner, session!.id)[0].id;
          call = ['get_subagent_result', { taskId, waitSeconds: 25 }];
        } else if (count === 4) {
          assert.equal(local.collaboration.get(owner, project!.id, taskId).status, 'reported');
          check(!!message(body, 'old-missing'), 'private writes incorrectly retire Main missing directory');
          batch = [
            ['private-unit', 'read_subagent_changes', { taskId, path: 'gameplay/units/index.js', view: 'after' }],
            ['private-state', 'read_subagent_changes', { taskId, path: 'gameplay/state.json', view: 'after' }],
          ];
        } else if (count === 5) call = ['verify_subagent_result', { taskId }];
        else if (count === 6) call = ['apply_subagent_changes', { taskId }];
        else if (count === 7) {
          const task = local.collaboration.get(owner, project!.id, taskId);
          assert.equal(task.status, 'merged'); checkpointId = task.checkpointId!;
          for (const id of ['old-missing', 'old-list', 'old-module', 'old-json']) check(!message(body, id),
            'pre-CAS Main source observation remains: ' + id);
          call = ['read_tool_result', { ref: missingRef, view: 'result', offset: 0, limit: 4000 }];
        } else if (count === 8) {
          check(!message(body, 'source-main-7'), 'archive reread refreshes pre-CAS directory failure');
          batch = [
            ['fresh-list', 'list_files', { path: 'gameplay/units' }],
            ['fresh-json', 'read_file', { path: 'gameplay/state.json', jsonPointer: '/unit' }],
          ];
        } else if (count === 9) {
          assert(text(message(body, 'fresh-list')?.content).includes('index.js'));
          assert(text(message(body, 'fresh-json')?.content).includes('after'));
          call = ['rollback_shared_changes', { checkpointId }];
        } else if (count === 10) {
          assert.equal(local.collaboration.view(owner, session!.id, project!.id).checkpoints[0].status,
            'rolled_back');
          check(!message(body, 'fresh-list'), 'pre-rollback successful directory listing remains');
          check(!message(body, 'fresh-json'), 'pre-rollback JSON selection remains');
          call = ['read_file', { path: 'gameplay/state.json', jsonPointer: '/unit' }];
        } else {
          assert.equal(count, 11);
          assert(text(message(body, 'source-main-10')?.content).includes('before'));
        }
      }
      const calls = batch ?? (call ? [[`source-${child ? 'child' : 'main'}-${count}`, ...call]] as [string, string, object][] : []);
      for (const [, name] of calls) assert(body.tools.some((t: any) => t.function.name === name), 'Tool must be available: ' + name);
      const delta = calls.length ? { role: 'assistant', tool_calls: calls.map(([id, name, args], index) => ({
        index, id, type: 'function', function: { name, arguments: JSON.stringify(args) },
      })) }
        : { role: 'assistant', content: child ? '私有源码已修改，请主Agent读源码并核验。'
          : '真实协作合并与回滚已核对，完整游戏验收仍未知。' };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const final of [false, true]) response.write('data: ' + JSON.stringify({
        id: 'explicit-unbilled-source-mutation-fixture', object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: final ? {} : delta,
          finish_reason: final ? calls.length ? 'tool_calls' : 'stop' : null }],
      }) + '\n\n');
      response.end('data: [DONE]\n\n');
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!response.headersSent) response.writeHead(500);
      response.end(JSON.stringify({ error: 'explicit unbilled source mutation fixture rejected request' }));
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: root, demo: true, arkKey: 'explicit-unbilled-source-mutation',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3` });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({ dataDir: root, tickMs: 25, apiUrl: api.app.listeningOrigin });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'writer', 'collaboration']) assert.equal((await api.app.inject({
      method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true },
    })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
      payload: { name: '协作Main宿主源码写入诊断', engine: 'Web' } })).json<Project>();
    await mkdir(join(project.root, 'gameplay'));
    await writeFile(join(project.root, 'index.js'), 'import { unit } from "./gameplay/units/index.js";\n');
    await writeFile(join(project.root, 'gameplay/state.json'), configBefore);
    session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
      payload: { projectId: project.id } })).json<SessionView>();
    const started = await local.app.inject({ method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
      payload: { prompt: '用协作子任务修改模块，主Agent读源码并核验合并、回滚；核对原始目录与JSON观察。',
        // Installing the plugin alone cannot grant collaboration to an ordinary project.
        mode: 'ark', workMode: 'act', expertTeamChoice: 'game-canvas-2d' } });
    assert.equal(started.statusCode, 200, started.body); run = started.json<Run>();
    const deadline = Date.now() + 65000;
    while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', run.id, owner)?.status === 'running')
      await delay(25);
    assert.deepEqual(errors, []); run = local.store.get<Run>('run', run.id, owner)!;
    assert.equal(run.status, 'completed', run.error);
    assert.equal(run.expertTeamId, 'game-canvas-2d');
    assert.equal(run.workMode, 'act');
    assert.equal(run.goalId, undefined); assert.equal(mainRequests, 12); assert.equal(childRequests, 3);
    assert.equal(await readFile(join(project.root, 'gameplay/state.json'), 'utf8'), configBefore);
    await assert.rejects(readFile(join(project.root, 'gameplay/units/index.js')), { code: 'ENOENT' });
    for (const [store, kind] of [[local.store, 'playtest'], [api.store, 'generation'], [api.store, 'perception-job']] as const)
      assert.equal(store.list(kind, owner).length, 0);
    assert.deepEqual(violations, []); passed = true;
  } finally {
    const tasks = local.collaboration.tasks(owner, session?.id ?? ''), checkpoints = project
      ? local.collaboration.view(owner, session?.id ?? '', project.id).checkpoints : [];
    await local.app.close(); await api.app.close();
    upstream.closeAllConnections(); await new Promise<void>(done => upstream.close(() => done()));
    const sourceAtEnd = await sources();
    await writeFile(join(root, 'evidence.json'), JSON.stringify({
      protocol: 'native-source-mutation-main-v1', passed, root, owner, project, sessionId: session?.id, run,
      missingRef, taskId, checkpointId, tasks, checkpoints, configBefore, configAfter, moduleText,
      wires, gatewayWires, mainRequests, childRequests, errors, violations, sourceAtStart, sourceAtEnd,
      fixtureAuthored: true, realProviderCalls: 0, generationSubmissions: 0, perceptionSubmissions: 0,
      evaluatedCaseWrites: 0, productionBudgetsChanged: false, grantsAcceptance: false,
    }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ evidence: join(root, 'evidence.json'), passed, mainRequests, childRequests, errors, violations }));
    assert.deepEqual(sourceAtEnd, sourceAtStart);
  }
});
