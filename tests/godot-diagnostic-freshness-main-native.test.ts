import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, realpath, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { EngineJob, Project, Run, SessionView, ToolDetail } from '../packages/shared/types.ts';

const godot = resolve('.lightmao/tools/godot/4.7.2/Godot.app');
let available = process.platform === 'darwin';
try { await access(godot); } catch { available = false; }
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const bad = 'extends RefCounted\nvar value: int = "broken"\n';
const good = 'extends RefCounted\nvar value: int = 2\n';
const sources = () => Promise.all([
  'apps/agent/server.ts', 'apps/agent/engines.ts', 'apps/agent/engine-tools.ts',
  'apps/agent/tool-context.ts', 'apps/agent/source-mutation.ts', 'apps/agent/isolation.ts',
  'dist/runtime/file-worker.cjs', 'dist/agent/engine-worker.js',
  'tests/godot-diagnostic-freshness-main-native.test.ts',
].map(async path => ({ path, sha256: sha(await readFile(path)) })));

for (const action of ['check_script', 'validate', 'run', 'script'] as const) test(
  `ordinary native Main retires ${action} diagnostics and logs after real source changes, including archive rereads`, {
  skip: !available, timeout: 120000,
}, async () => {
  const root = await realpath(await mkdtemp(`/tmp/lm-godot-diagnostic-freshness-main-${action}-`));
  const wires: any[] = [], errors: string[] = [], violations: string[] = [], sourceAtStart = await sources();
  let passed = false, owner = '', requests = 0;
  let project: Project | undefined, session: SessionView | undefined, run: Run | undefined;
  let local: Awaited<ReturnType<typeof createLocalAgent>>;
  const refs: Record<string, string> = {}, jobIds: Record<string, string> = {};
  const message = (body: any, id: string) => body.messages.find((m: any) =>
    m.role === 'tool' && m.tool_call_id === id);
  const check = (condition: boolean, label: string) => { if (!condition) violations.push(label); };
  const detail = (id: string) => local.store.list<ToolDetail>('tool-detail', owner).find(d => d.toolCallId === id)!;
  const upstream = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString('utf8'), body = JSON.parse(raw);
      const wire: any = { body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) };
      wires.push(wire);
      const count = requests++;
      let calls: [string, string, object][] = [];
      const compile = (id: string): [string, string, object] =>
        [id, 'run_godot', { action, ...(['check_script', 'script'].includes(action)
          ? { script: action === 'script' ? 'runner.gd' : 'module.gd' } : {}), frames: 2, timeoutSeconds: 30 }];
      const archive = (id: string, ref: string): [string, string, object] =>
        [id, 'read_tool_result', { ref, view: 'result', offset: 0, limit: 4000 }];
      if (count === 0) calls = [compile('failed-original')];
      else if (count === 1) {
        assert(text(message(body, 'failed-original')?.content).includes('[工具失败] run_godot'));
        refs.failed = detail('failed-original').id;
        const p = JSON.parse(local.store.get<any>('tool-payload', refs.failed, owner)!.text);
        jobIds.failed = JSON.parse(text(p.result.content)).id;
        calls = [['failed-log', 'read_engine_log', { jobId: jobIds.failed, offset: 0, limit: 4000 }],
          archive('failed-archive-before', refs.failed)];
      } else if (count === 2) {
        assert(text(message(body, 'failed-log')?.content).includes('Parse Error'));
        refs.failedLog = detail('failed-log').id;
        assert(message(body, 'failed-original') && message(body, 'failed-log') && message(body, 'failed-archive-before'));
        calls = [['repair', 'edit_file', { path: 'module.gd', expectedSha256: sha(bad),
          oldText: 'var value: int = "broken"', newText: 'var value: int = 2' }]];
      } else if (count === 3) {
        assert.equal(await readFile(join(project!.root, 'module.gd'), 'utf8'), good);
        for (const id of ['failed-original', 'failed-log', 'failed-archive-before'])
          check(!message(body, id), 'old failed diagnostic remains after repair: ' + id);
        calls = [archive('failed-archive-after', refs.failed),
          ['failed-log-after', 'read_engine_log', { jobId: jobIds.failed, offset: 0, limit: 4000 }]];
      } else if (count === 4) {
        check(!message(body, 'failed-archive-after'), 'archive reread refreshes old failed diagnostic');
        check(!message(body, 'failed-log-after'), 'new log read refreshes old failed source snapshot');
        calls = [compile('successful-current')];
      } else if (count === 5) {
        assert(text(message(body, 'successful-current')?.content).includes('completed'));
        refs.success = detail('successful-current').id;
        const p = JSON.parse(local.store.get<any>('tool-payload', refs.success, owner)!.text);
        jobIds.success = JSON.parse(text(p.result.content)).id;
        calls = [['rejected-write', 'write_file', { path: 'docs/password.md', content: 'fixture-only' }]];
      } else if (count === 6) {
        assert(detail('rejected-write').isError);
        check(!!message(body, 'successful-current'), 'rejected write retires unchanged successful diagnostic');
        calls = [['directory-only', 'write_file', { path: 'scratch/nested/' + 'x'.repeat(256) + '.gd', content: good }]];
      } else if (count === 7) {
        assert(detail('directory-only').isError);
        assert.deepEqual(await readdir(join(project!.root, 'scratch/nested')), []);
        check(!!message(body, 'successful-current'), 'directory-only mutation retires unchanged successful diagnostic');
        calls = [['success-log', 'read_engine_log', { jobId: jobIds.success, offset: 0, limit: 4000 }]];
      } else if (count === 8) {
        assert(message(body, 'success-log'));
        refs.successLog = detail('success-log').id;
        calls = [['break-again', 'edit_file', { path: 'module.gd', expectedSha256: sha(good),
          oldText: 'var value: int = 2', newText: 'var value: int = "broken"' }],
          archive('success-archive-after', refs.success)];
      } else if (count === 9) {
        assert.equal(await readFile(join(project!.root, 'module.gd'), 'utf8'), bad);
        for (const id of ['successful-current', 'success-log'])
          check(!message(body, id), 'old successful diagnostic remains after corruption: ' + id);
        check(!message(body, 'success-archive-after'), 'archive reread refreshes old successful diagnostic');
        calls = [compile('failed-current')];
      } else {
        assert.equal(count, 10);
        assert(text(message(body, 'failed-current')?.content).includes('[工具失败] run_godot'));
      }
      for (const [, name] of calls) assert(body.tools.some((t: any) => t.function.name === name), name);
      const delta = calls.length ? { role: 'assistant', tool_calls: calls.map(([id, name, args], index) => ({
        index, id, type: 'function', function: { name, arguments: JSON.stringify(args) },
      })) } : { role: 'assistant', content: '当前脚本仍有真实编译错误；完整游戏复刻尚未证明。' };
      const frame = (value: object, finish: string | null) => 'data: ' + JSON.stringify({
        id: 'explicit-unbilled-godot-diagnostic-freshness', object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: value, finish_reason: finish }],
      }) + '\n\n';
      const reply = frame(delta, null) + frame({}, calls.length ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      wire.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
      response.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!response.headersSent) response.writeHead(500);
      response.end('Explicit unbilled Godot diagnostic freshness fixture rejected request');
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: root, demo: true, arkKey: 'explicit-unbilled-godot-diagnostic',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await createLocalAgent({ dataDir: root, tickMs: 3600000, apiUrl: api.app.listeningOrigin, godotPath: godot });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'writer', 'godot']) assert.equal((await api.app.inject({
      method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true },
    })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    const call = async (url: string, payload: object) => {
      const response = await local.app.inject({ method: 'POST', url, headers, payload });
      assert.equal(response.statusCode, 200, response.body); return response.json();
    };
    project = await call('/local/projects', { name: '普通Main原生诊断时效', engine: 'Godot' });
    await writeFile(join(project!.root, 'module.gd'), bad);
    await writeFile(join(project!.root, 'project.godot'),
      '[application]\nconfig/name="Native diagnostic freshness"\nrun/main_scene="res://main.tscn"\n' +
      '[rendering]\nrenderer/rendering_method="gl_compatibility"\n');
    await writeFile(join(project!.root, 'main.gd'), 'extends Node2D\nconst Module = preload("res://module.gd")\n');
    await writeFile(join(project!.root, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n' +
      '[node name="Main" type="Node2D"]\nscript = ExtResource("1")\n');
    await writeFile(join(project!.root, 'runner.gd'),
      'extends SceneTree\nconst Module = preload("res://module.gd")\nfunc _initialize() -> void:\n\tquit()\n');
    const grant = await call(`/local/projects/${project!.id}/engine/prepare`, {});
    await call(`/local/projects/${project!.id}/engine`, { grantId: grant.grantId });
    session = await call('/local/sessions', { projectId: project!.id });
    run = await call(`/local/sessions/${session!.id}/runs`, { prompt:
      '使用Godot检查module.gd，修复后重新检查，再核对旧诊断和引擎日志；不能把旧版本编译结果作为当前工程验证。',
      mode: 'ark', workMode: 'act' });
    const deadline = Date.now() + 90000;
    while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', run!.id, owner)?.status === 'running')
      await delay(25);
    assert.deepEqual(errors, []); run = local.store.get<Run>('run', run!.id, owner)!;
    assert.equal(run.status, 'completed', run.error); assert.equal(run.goalId, undefined); assert.equal(requests, 11);
    const jobs = local.store.list<EngineJob>('engine-job', owner);
    assert.deepEqual(jobs.map(j => j.status), ['failed', 'completed', 'failed']);
    assert(jobs.every(j => j.action === action && j.snapshot && j.phases.length > 0));
    assert.deepEqual(jobs[1].phases.map(p => p.name), action === 'check_script' ? ['check_script'] :
      action === 'validate' ? ['import'] : ['import', action]);
    assert.equal(jobs[0].snapshot!.sha256, jobs[2].snapshot!.sha256);
    assert.notEqual(jobs[0].snapshot!.sha256, jobs[1].snapshot!.sha256);
    assert.equal(await readFile(join(project!.root, 'module.gd'), 'utf8'), bad);
    for (const [store, kind] of [[local.store, 'agent-goal'], [local.store, 'playtest'],
      [api.store, 'generation'], [api.store, 'perception-job']] as const) assert.equal(store.list(kind, owner).length, 0);
    assert.deepEqual(violations, []); passed = true;
  } finally {
    await local.app.close(); await api.app.close();
    upstream.closeAllConnections(); await new Promise<void>(done => upstream.close(() => done()));
    const sourceAtEnd = await sources();
    await writeFile(join(root, 'evidence.json'), JSON.stringify({
      protocol: 'native-godot-diagnostic-freshness-main-v1', action, passed, root, owner, project, sessionId: session?.id, run,
      refs, jobIds, wires, gatewayWires, requests, errors, violations, sourceAtStart, sourceAtEnd,
      fixtureAuthored: true, realProviderCalls: 0, generationSubmissions: 0, perceptionSubmissions: 0,
      evaluatedCaseWrites: 0, productionBudgetsChanged: false, grantsAcceptance: false,
    }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ evidence: join(root, 'evidence.json'), passed, requests, errors, violations }));
    assert.deepEqual(sourceAtEnd, sourceAtStart);
  }
});
