import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import type { Run, ToolDetail, Plugin } from '../packages/shared/types.ts';
import { loadReferenceRuntime } from '../scripts/reference-game-runtime.mjs';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';

const control = process.env.LIGHTMAO_GODOT_INTEGRATION_NATIVE_CONTROL === '1';
const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const mainBefore = 'extends Node2D\nconst Sim = preload("res://gameplay/sim.gd")\nvar sim = Sim.new()\n';
const mainAfter = mainBefore + 'const View = preload("res://runtime/view.gd")\n' +
  'func _ready():\n\tadd_child(View.new())\n';
const view = 'extends Node2D\nclass_name BattleView\n' +
  'var picture = load("res://assets/hero.png")\nvar music = load("res://audio/bgm.wav")\n';
const files = {
  'project.godot': '[application]\nrun/main_scene="res://scenes/Main.tscn"\n',
  'scenes/Main.tscn': '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://scripts/main.gd" id="1"]\n[node name="Main" type="Node2D"]\nscript=ExtResource("1")\n',
  'scripts/main.gd': mainBefore,
  'gameplay/sim.gd': 'extends RefCounted\n',
  'runtime/view.gd': view,
};
const text = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => text(p.text)).join('\n') : JSON.stringify(v);
function toolResult(body: any, name: string) {
  const m = body.messages.findLast((m: any) => m.role === 'tool' &&
    text(m.content).includes('[工具完成] ' + name + '\n'));
  assert(m, 'Actual HTTP request must consume ' + name);
  const raw = text(m.content);
  return JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('\n详情引用 ')));
}
function sse(res: ServerResponse, delta: object) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const final of [false, true]) res.write('data: ' + JSON.stringify({
    id: 'explicit-unbilled-godot-integration-fixture',
    choices: [{ index: 0, delta: final ? {} : delta,
      finish_reason: final ? 'tool_calls' in delta ? 'tool_calls' : 'stop' : null }],
    ...(final ? { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } } : {}),
  }) + '\n\n');
  res.end('data: [DONE]\n\n');
}
test('native Main receives source-bound Godot entry gaps and authors its own integration edit', {
  skip: process.platform !== 'darwin', timeout: 60000,
}, async t => {
  const dir = await realpath(await mkdtemp('/tmp/lm-native-godot-integration-'));
  const runtime = process.env.LIGHTMAO_GODOT_INTEGRATION_NATIVE_RUNTIME_ROOT
    ? await loadReferenceRuntime(process.env.LIGHTMAO_GODOT_INTEGRATION_NATIVE_RUNTIME_ROOT,
      process.env.LIGHTMAO_GODOT_INTEGRATION_NATIVE_RUNTIME_SHA256) : undefined;
  const wires: any[] = [], errors: string[] = [];
  let originalRef = '';
  const upstream = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const c of request) chunks.push(Buffer.from(c));
      const bytes = Buffer.concat(chunks), body = JSON.parse(bytes.toString());
      wires.push({ bytes: bytes.length, sha256: hash(bytes), raw: bytes.toString() });
      const count = wires.length, tools = body.tools.map((t: any) => t.function.name);
      assert.equal(tools.includes('inspect_godot_integration'), !control);
      let call: [string, object] | undefined;
      if (control) {
        if (count === 1) call = ['read_file', { path: 'scripts/main.gd', offset: 0, limit: 1000 }];
        else {
          assert.equal(count, 2);
          assert(body.messages.some((m: any) => m.role === 'tool' && text(m.content).includes(mainBefore)));
        }
      } else if (count === 1) call = ['inspect_godot_integration', {}];
      else if (count === 2) {
        const report = toolResult(body, 'inspect_godot_integration');
        assert.equal(report.protocol, 'godot-entry-integration-v1');
        assert.equal(report.executed, false);
        assert.equal(report.grantsAcceptance, false);
        assert.equal(report.modules.find((m: any) => m.path === 'runtime/view.gd').staticEntryReachable, false);
        assert.equal(report.modules.find((m: any) => m.path === 'gameplay/sim.gd').staticEntryReachable, true);
        assert.equal(report.modules.find((m: any) => m.path === 'scripts/main.gd').sha256, hash(mainBefore));
        assert.equal(report.resources.find((r: any) => r.target === 'assets/hero.png').exists, false);
        assert.equal(report.resources.find((r: any) => r.target === 'audio/bgm.wav').exists, false);
        const m = body.messages.findLast((m: any) => m.role === 'tool' &&
          text(m.content).includes('[工具完成] inspect_godot_integration\n'));
        originalRef = /详情引用 ([a-f0-9]{64})/u.exec(text(m.content))![1];
        call = ['read_file', { path: 'scripts/main.gd', offset: 0, limit: 1000 }];
      } else if (count === 3) {
        assert(body.messages.some((m: any) => m.role === 'tool' && text(m.content).includes(mainBefore)));
        call = ['read_file', { path: 'runtime/view.gd', offset: 0, limit: 1000 }];
      } else if (count === 4) {
        assert(body.messages.some((m: any) => m.role === 'tool' && text(m.content).includes(view)));
        call = ['edit_file', { path: 'scripts/main.gd', oldText: mainBefore,
          newText: mainAfter, expectedSha256: hash(mainBefore) }];
      } else if (count === 5) {
        assert.equal(toolResult(body, 'edit_file').sha256, hash(mainAfter));
        assert(!body.messages.some((m: any) => m.role === 'tool' &&
          text(m.content).includes('"staticEntryReachable":false')));
        call = ['read_tool_result', { ref: originalRef, offset: 0, limit: 4000 }];
      } else if (count === 6) {
        assert(!body.messages.some((m: any) => m.role === 'tool' &&
          text(m.content).includes('"staticEntryReachable":false')));
        call = ['inspect_godot_integration', {}];
      } else {
        assert.equal(count, 7);
        const report = toolResult(body, 'inspect_godot_integration');
        assert.equal(report.modules.find((m: any) => m.path === 'runtime/view.gd').staticEntryReachable, true);
        assert.equal(report.modules.find((m: any) => m.path === 'scripts/main.gd').sha256, hash(mainAfter));
        assert.equal(report.resources.find((r: any) => r.target === 'audio/bgm.wav').exists, false);
        assert.equal(report.grantsAcceptance, false);
      }
      sse(response, call ? { role: 'assistant', tool_calls: [{
        index: 0, id: 'godot-integration-' + count, type: 'function',
        function: { name: call[0], arguments: JSON.stringify(call[1]) },
      }] } : { role: 'assistant', content: '仅核对当前入口静态引用；资源、真实显示与声音尚待验证。' });
    } catch (e) {
      errors.push(e instanceof Error ? e.stack ?? e.message : String(e));
      if (!response.headersSent) response.writeHead(500);
      response.end('{}');
    }
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const api = await (runtime?.createApi ?? createApi)({ dataDir: join(dir, 'api'), demo: true,
    arkKey: 'explicit-unbilled-integration-fixture',
    arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port + '/api/v3' });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await (runtime?.createLocalAgent ?? createLocalAgent)({ dataDir: join(dir, 'agent'),
    apiUrl: api.app.listeningOrigin, tickMs: 25 });
  t.after(async () => {
    await local.app.close(); await api.app.close();
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
  });
  const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
  for (const id of ['workspace', 'writer']) assert.equal((await api.app.inject({
    method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true },
  })).statusCode, 200);
  await local.app.inject({ url: '/local/bootstrap', headers });
  const project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
    payload: { name: '明确独立 Godot 接线诊断', engine: 'Godot' } })).json();
  for (const [path, contents] of Object.entries(files)) {
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.';
    await mkdir(join(project.root, parent), { recursive: true });
    await writeFile(join(project.root, path), contents, { flag: 'wx' });
  }
  const session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
    payload: { projectId: project.id } })).json();
  const started = await local.app.inject({ method: 'POST', url: '/local/sessions/' + session.id + '/runs', headers,
    payload: { prompt: '检查并修改 Godot 当前入口 scripts/main.gd，按实际模块和资源证据接入渲染模块，然后报告静态证据范围。',
      mode: 'ark', workMode: 'act' } });
  assert.equal(started.statusCode, 200, started.body);
  const run = started.json<Run>(), deadline = Date.now() + 40000;
  while (local.store.get<Run>('run', run.id, owner)?.status === 'running' &&
    Date.now() < deadline && !errors.length) await delay(25);
  const final = local.store.get<Run>('run', run.id, owner)!;
  const details = local.store.list<ToolDetail>('tool-detail', owner).filter(d => d.runId === run.id);
  const actual: Record<string, string> = {};
  for (const path of Object.keys(files)) actual[path] = await readFile(join(project.root, path), 'utf8');
  await writeFile(join(dir, 'evidence.private.json'), JSON.stringify({
    protocol: 'native-godot-integration-fixture-v1', control, wires, gatewayWires, errors, final, actual,
    original: files, owner, project, sessionId: session.id, details,
    evaluatedRuntime: runtime?.identity,
    toolPayloads: local.store.list<any>('tool-payload', owner).filter(p => details.some(d => d.id === p.id)),
    traces: local.store.list('trace-event', owner), traceHeads: local.store.list('trace-head', owner),
    tracePayloads: local.store.list('trace-payload', owner),
    paidCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false, grantsAcceptance: false,
  }, null, 2), { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ evidence: join(dir, 'evidence.private.json'), control, requests: wires.length }));
  assert.deepEqual(errors, []);
  assert.equal(final.status, 'completed', final.error);
  assert.equal(actual['scripts/main.gd'], control ? mainBefore : mainAfter);
  for (const detail of details) {
    assert.equal(detail.isError, false);
    assert.equal(detail.sha256, hash(local.store.get<{ text: string }>('tool-payload', detail.id, owner)!.text));
  }
  assert.equal(local.store.list('playtest', owner).length, 0);
  assert.equal(api.store.list('generation', owner).length, 0);
  if (!control) {
    const workspace = api.store.get<Plugin>('plugin', owner + ':workspace', owner)!;
    api.store.put('plugin', owner, { ...workspace, installed: false, enabled: false,
      tools: workspace.tools.filter(n => n !== 'inspect_godot_integration') });
    api.store.remove('plugin-upgrade', owner + ':workspace-godot-integration-v1', owner);
    await api.app.inject({ url: '/api/bootstrap', headers });
    const upgraded = api.store.get<Plugin>('plugin', workspace.id, owner)!;
    assert.equal(upgraded.installed, false); assert.equal(upgraded.enabled, false);
    assert(upgraded.tools.includes('inspect_godot_integration'));
  }
});
