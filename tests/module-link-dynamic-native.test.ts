import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Project, Run, SessionView } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const consumer = 'export async function boot() { return import("../runtime/renderer.js"); }\n';
const provider = 'export { draw } from "./drawing.js";\n';
const drawing = 'export function draw() { return "authored fixture"; }\n';
const monitored = ['apps/agent/module-link-analysis.ts', 'apps/agent/project-module-links.ts',
  'apps/agent/module-link-context.ts', 'apps/agent/tool-context.ts', 'apps/agent/sandbox.ts',
  'dist/runtime/file-worker.cjs', 'dist/api/server.js', 'dist/agent/server.js',
  'tests/module-link-dynamic-native.test.ts'];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));
function receipt(body: any, id: string) {
  const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === id);
  assert(m, `actual next Main request must retain ${id}`);
  const t = text(m.content);
  return JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('\n详情引用 ')));
}

// Authored local responses test real native transmission, not model reasoning.
test('native Main observes a literal dynamic missing target, repairs its static closure, and retains dynamic unknown semantics', {
  skip: process.platform !== 'darwin', timeout: 90000,
}, async () => {
  const runtime = process.env.LIGHTMAO_BUILT_DYNAMIC_MODULE_TEST === '1' ? 'dist' : 'source';
  const createApi: typeof sourceApi = runtime === 'dist'
    ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
  const createLocalAgent: typeof sourceAgent = runtime === 'dist'
    ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
  const root = await realpath(await mkdtemp('/tmp/lm-module-dynamic-'));
  const retain = process.env.LIGHTMAO_DYNAMIC_MODULE_EVIDENCE === '1', before = await sources();
  const wires: any[] = [], errors: string[] = [];
  let passed = false, owner = '', project: Project | undefined, session: SessionView | undefined, run: Run | undefined;
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw), count = wires.length + 1;
      wires.push({ body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) });
      assert.equal(body.stream, true);
      assert(body.tools.some((t: any) => t.function.name === 'invoke_capability'));
      assert(!body.tools.some((t: any) => t.function.name === 'inspect_module_links'));
      let call: { name: string; args: any } | undefined;
      if (count === 1) {
        assert(body.tools.some((t: any) => t.function.name === 'write_file'));
        call = { name: 'write_file', args: { path: 'src/main.js', content: consumer } };
      }
      else if (count === 2 || count === 3) {
        const shown = receipt(body, 'dynamic-native-' + (count - 1));
        if (count === 2) assert.equal(shown.writeApplied, true);
        assert.equal(shown.moduleLinks.status, 'unknown'); assert.equal(shown.moduleLinks.complete, false);
        assert(shown.moduleLinks.scopeIssues.some((i: any) =>
          i.path === 'runtime/renderer.js' && i.reason === 'missing_relative_file'),
        'actual next Main request must contain the exact missing literal dynamic target');
        assert(shown.moduleLinks.scopeIssues.some((i: any) =>
          i.path === 'src/main.js' && i.reason === 'dynamic_import_not_checked' &&
          i.specifier === '../runtime/renderer.js'));
        call = count === 2 ? { name: 'invoke_capability', args: { tool: 'inspect_module_links', arguments: { path: 'src/main.js' } } }
          : { name: 'write_file', args: { path: 'runtime/renderer.js', content: provider } };
      } else if (count === 4) {
        assert(!body.messages.some((m: any) => m.role === 'tool' &&
          text(m.content).includes('"path":"runtime/renderer.js","reason":"missing_relative_file"')),
        'creation retires original dynamic absence observations');
        assert(receipt(body, 'dynamic-native-3').moduleLinks.scopeIssues.some((i: any) =>
          i.path === 'runtime/drawing.js' && i.reason === 'missing_relative_file'));
        call = { name: 'invoke_capability', args: { tool: 'inspect_module_links', arguments: { path: 'src/main.js' } } };
      } else if (count === 5) {
        const current = receipt(body, 'dynamic-native-4').moduleLinks;
        assert.equal(current.status, 'unknown');
        assert(current.scopeIssues.some((i: any) => i.path === 'runtime/drawing.js' && i.reason === 'missing_relative_file'));
        assert(current.scopeIssues.some((i: any) =>
          i.path === 'runtime/renderer.js' && i.reason === 'unresolved_relative_file' && i.specifier === './drawing.js'));
        assert(current.scopeIssues.some((i: any) => i.reason === 'dynamic_import_not_checked'));
        call = { name: 'write_file', args: { path: 'runtime/drawing.js', content: drawing } };
      } else if (count === 6) {
        assert(!body.messages.some((m: any) => m.role === 'tool' && text(m.content).includes('"missing_relative_file"')));
        assert.equal(receipt(body, 'dynamic-native-5').moduleLinks.status, 'no_confirmed_fault');
        call = { name: 'invoke_capability', args: { tool: 'inspect_module_links', arguments: { path: 'src/main.js' } } };
      } else {
        assert.equal(count, 7);
        const current = receipt(body, 'dynamic-native-6').moduleLinks;
        assert.equal(current.status, 'unknown'); assert.equal(current.complete, false);
        assert.equal(current.checkedBindings, 1); assert.equal(current.staticLinks, 1);
        assert.deepEqual(current.diagnostics, []);
        assert.deepEqual(current.scopeIssues, [{
          path: 'src/main.js', reason: 'dynamic_import_not_checked', specifier: '../runtime/renderer.js',
        }]);
      }
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'dynamic-native-' + count,
        type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
        : { role: 'assistant', content: '当前字面量动态模块路径已核对；动态运行与完整游戏复刻仍未验收。' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const final of [false, true]) res.write('data: ' + JSON.stringify({
        id: 'explicit-unbilled-dynamic-module', object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: final ? {} : delta, finish_reason: final ? call ? 'tool_calls' : 'stop' : null }],
        ...(final ? { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } } : {}),
      }) + '\n\n');
      res.end('data: [DONE]\n\n');
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!res.headersSent) res.writeHead(500);
      res.end(JSON.stringify({ error: 'explicit unbilled dynamic-module fixture rejected request' }));
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: root, demo: true, arkKey: 'explicit-unbilled-dynamic-module',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3` });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({ dataDir: root, tickMs: 25,
    apiUrl: `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}` });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'writer']) assert.equal((await api.app.inject({
      method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true },
    })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    const created = await local.app.inject({ method: 'POST', url: '/local/projects', headers,
      payload: { name: 'Unpaid literal dynamic module fixture', engine: '通用' } });
    assert.equal(created.statusCode, 200, created.body); project = created.json<Project>();
    session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
      payload: { projectId: project.id } })).json<SessionView>();
    const started = await local.app.inject({ method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
      payload: { prompt: '编写 JavaScript 代码，创建并检查入口模块的动态文件路径及静态依赖，按具体缺失路径修复代码。', mode: 'ark', workMode: 'act' } });
    assert.equal(started.statusCode, 200, started.body); run = started.json<Run>();
    const deadline = Date.now() + 60000;
    while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', run.id, owner)?.status === 'running')
      await delay(25);
    assert.deepEqual(errors, []); run = local.store.get<Run>('run', run.id, owner)!;
    assert.equal(run.status, 'completed', run.error); assert.equal(wires.length, 7);
    for (const [path, expected] of [['src/main.js', consumer], ['runtime/renderer.js', provider], ['runtime/drawing.js', drawing]])
      assert.equal(await readFile(join(project.root, path), 'utf8'), expected);
    assert.equal(api.store.list('generation', owner).length, 0);
    assert.equal(api.store.list('perception-job', owner).length, 0);
    assert.equal(local.store.list('playtest', owner).length, 0);
    passed = true;
  } finally {
    await local.app.close(); await api.app.close();
    upstream.closeAllConnections(); await new Promise<void>(done => upstream.close(() => done()));
    const after = await sources();
    if (retain) {
      const evidence = join(root, 'evidence.private.json');
      await writeFile(evidence, JSON.stringify({
        protocol: 'native-literal-dynamic-module-v1', passed, runtime, root, owner, project,
        sessionId: session?.id, run, wires, gatewayWires, errors, sourceAtStart: before, sourceAtEnd: after,
        fixtureAuthored: true, realProviderCalls: 0, generationSubmissions: 0, perceptionSubmissions: 0,
        evaluatedCaseWrites: 0, productionBudgetsChanged: false, grantsAcceptance: false,
      }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ evidence, passed, requests: wires.length, errors }));
    }
    assert.deepEqual(after, before);
    if (!retain) await rm(root, { recursive: true, force: true });
  }
});
