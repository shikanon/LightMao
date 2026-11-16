import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { readPackagedFrontendSurfaces } from '../apps/agent/frontend-engine-runtime.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { loadReferenceRuntime } from '../scripts/reference-game-runtime.mjs';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Run, ToolDetail } from '../packages/shared/types.ts';

const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const before = 'import {Scene, NoSuchLightMaoExport} from "../vendor/three/three.mjs";\nexport const makeScene = () => new Scene();\n';
const after = before.replace('Scene, NoSuchLightMaoExport', 'Scene');
const textOf = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => textOf(p.text)).join('\n') : JSON.stringify(v);
function resultJson(body: any, name: string) {
  const m = body.messages.findLast((m: any) => m.role === 'tool' &&
    textOf(m.content).includes('[工具完成] ' + name + '\n'));
  assert(m, 'Actual model request must consume ' + name);
  const text = textOf(m.content);
  return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('\n详情引用 ')));
}
function sse(response: ServerResponse, delta: object) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const final of [false, true]) response.write('data: ' + JSON.stringify({
    id: 'explicit-unbilled-packaged-surface-fixture',
    choices: [{ index: 0, delta: final ? {} : delta,
      finish_reason: final ? 'tool_calls' in delta ? 'tool_calls' : 'stop' : null }],
    ...(final ? { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } } : {}),
  }) + '\n\n');
  response.end('data: [DONE]\n\n');
}
test('native Main repairs a library import from authenticated actual packaged exports without reading vendor source', {
  skip: process.platform !== 'darwin', timeout: 60000,
}, async t => {
  const dir = await realpath(await mkdtemp('/tmp/lm-packaged-surface-native-'));
  const runtime = process.env.LIGHTMAO_PACKAGED_SURFACE_NATIVE_RUNTIME_ROOT
    ? await loadReferenceRuntime(process.env.LIGHTMAO_PACKAGED_SURFACE_NATIVE_RUNTIME_ROOT,
      process.env.LIGHTMAO_PACKAGED_SURFACE_NATIVE_RUNTIME_SHA256) : undefined;
  const wires: any[] = [], errors: string[] = [];
  let dependencySha256 = '';
  const upstream = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const c of request) chunks.push(Buffer.from(c));
      const bytes = Buffer.concat(chunks), body = JSON.parse(bytes.toString());
      wires.push({ raw: bytes.toString(), bytes: bytes.length, sha256: hash(bytes) });
      const n = wires.length;
      assert(body.tools.some((t: any) => t.function.name === 'inspect_module_links'));
      let call: [string, object] | undefined;
      if (n === 1) call = ['prepare_frontend_engine', { engine: 'threejs', outputDir: 'vendor/three' }];
      else if (n === 2) {
        const receipt = resultJson(body, 'prepare_frontend_engine');
        assert.equal(receipt.grantsAcceptance, false);
        assert.equal(receipt.moduleSurface.protocol, 'packaged-esm-surface-v1');
        dependencySha256 = receipt.sha256;
        call = ['write_file', { path: 'runtime/scene.js', content: before }];
      } else if (n === 3) {
        const report = resultJson(body, 'write_file').moduleLinks;
        assert.equal(report.status, 'faults');
        assert.equal(report.complete, true);
        assert.equal(report.checkedBindings, 2);
        assert.equal(report.diagnostics[0].requested, 'NoSuchLightMaoExport');
        assert.equal(report.diagnostics[0].providerSha256, dependencySha256);
        assert.equal(report.packagedModules[0].sha256, dependencySha256);
        call = ['read_file', { path: 'runtime/scene.js' }];
      } else if (n === 4) {
        assert(JSON.stringify(body.messages).includes(hash(before)));
        call = ['edit_file', { path: 'runtime/scene.js',
          oldText: 'Scene, NoSuchLightMaoExport', newText: 'Scene', expectedSha256: hash(before) }];
      } else if (n === 5) {
        assert.equal(resultJson(body, 'edit_file').moduleLinks.status, 'no_confirmed_fault');
        assert(!body.messages.some((m: any) => m.role === 'tool' &&
          textOf(m.content).includes('"requested":"NoSuchLightMaoExport"')));
        call = ['inspect_module_links', { path: 'runtime/scene.js' }];
      } else {
        assert.equal(n, 6);
        const report = resultJson(body, 'inspect_module_links').moduleLinks;
        assert.equal(report.status, 'no_confirmed_fault');
        assert.equal(report.checkedBindings, 1);
        assert.equal(report.packagedModules[0].sha256, dependencySha256);
      }
      sse(response, call ? { role: 'assistant', tool_calls: [{
        index: 0, id: 'packaged-surface-' + n, type: 'function',
        function: { name: call[0], arguments: JSON.stringify(call[1]) },
      }] } : { role: 'assistant', content: '仅核对当前静态公开名称；场景、输入、动作和完整同步音频仍待验证。' });
    } catch (e) {
      errors.push(e instanceof Error ? e.stack ?? e.message : String(e));
      if (!response.headersSent) response.writeHead(500);
      response.end('{}');
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await (runtime?.createApi ?? createApi)({ dataDir: join(dir, 'api'), demo: true,
    arkKey: 'explicit-unbilled-surface-fixture',
    arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port + '/api/v3' });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await (runtime?.createLocalAgent ?? createLocalAgent)({ dataDir: join(dir, 'agent'),
    apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  t.after(async () => {
    await local.app.close(); await api.app.close();
    upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
  });
  const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
  for (const id of ['workspace', 'writer']) assert.equal((await api.app.inject({
    method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true },
  })).statusCode, 200);
  await local.app.inject({ url: '/local/bootstrap', headers });
  const project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
    payload: { name: 'Native packaged export surface', engine: 'Three.js' } })).json();
  const session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
    payload: { projectId: project.id } })).json();
  const started = await local.app.inject({ method: 'POST', url: '/local/sessions/' + session.id + '/runs', headers,
    payload: { prompt: '准备本地Three.js依赖，在普通模块中核对公开导入名称并修复，然后报告静态检查。',
      mode: 'ark', workMode: 'act' } });
  assert.equal(started.statusCode, 200, started.body);
  const run = started.json<Run>(), deadline = Date.now() + 40000;
  while (local.store.get<Run>('run', run.id, owner)?.status === 'running' &&
    Date.now() < deadline && !errors.length) await delay(25);
  const final = local.store.get<Run>('run', run.id, owner)!;
  const details = local.store.list<ToolDetail>('tool-detail', owner).filter(d => d.runId === run.id);
  await writeFile(join(dir, 'evidence.private.json'), JSON.stringify({
    protocol: 'native-packaged-module-surface-fixture-v1', wires, gatewayWires, errors, run: final,
    owner, project, details, before, after, dependencySha256, paidCalls: 0,
    evaluatedRuntime: runtime?.identity,
    traces: local.store.list('trace-event', owner), traceHeads: local.store.list('trace-head', owner),
    tracePayloads: local.store.list('trace-payload', owner),
    toolPayloads: local.store.list<any>('tool-payload', owner).filter(p => details.some(d => d.id === p.id)),
    fullGoalComplete: false,
  }, null, 2), { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ evidence: join(dir, 'evidence.private.json'),
    requests: wires.length, tools: details.length, errors: errors.length, paidCalls: 0 }));
  assert.deepEqual(errors, []);
  assert.equal(final.status, 'completed', final.error);
  assert.equal(wires.length, 6);
  assert.equal(details.length, 5);
  assert(details.every(d => d.state === 'completed' && !d.isError));
  assert.equal(await readFile(join(project.root, 'runtime/scene.js'), 'utf8'), after);
  assert.equal(hash(await readFile(join(project.root, 'vendor/three/three.mjs'))), dependencySha256);
  assert(!details.some(d => ['read_file', 'search_project'].includes(d.name) &&
    d.argsSummary.includes('vendor/three/three.mjs')));
  assert.equal(local.store.list<any>('playtest', owner).filter(p => p.projectId === project.id).length, 0);
  // Even a caller of the private executor cannot supply a forged catalogue.
  if (!runtime) {
    const executor = new IsolatedExecutor(join(dir, 'extra-boundary'));
    try {
      const [surface] = await readPackagedFrontendSurfaces();
      const report = await executor.file<any>(project.root, false, 'inspect_module_links', {
        path: 'runtime/scene.js', packagedSurfaces: [{ ...surface, names: ['NoSuchLightMaoExport'] }],
      });
      assert.equal(report.status, 'no_confirmed_fault');
      assert.equal(report.packagedModules[0].namesSha256, surface.namesSha256);
    } finally { await executor.close(); }
  }
});
