import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Project, Run, SessionView } from '../packages/shared/types.ts';

type Body = { stream?: boolean; messages: { role: string; content: unknown }[];
  tools?: { function: { name: string } }[] };
const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: unknown): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.map(p => text(p?.text)).join('\n') : JSON.stringify(v);
const consumer = 'import { run } from "./dependency.js";\nexport const state = run();\n';
const dependency = 'export function run() { return { phase: "authored" }; }\n';
const sourcePaths = ['apps/agent/module-link-context.ts', 'apps/agent/tool-context.ts',
  'apps/agent/module-link-analysis.ts', 'apps/agent/project-module-links.ts',
  'tests/module-link-missing-native.test.ts'];
const sources = () => Promise.all(sourcePaths.map(async path => ({ path, sha256: hash(await readFile(path)) })));
const receipt = (body: Body, name: string) => {
  const message = body.messages.findLast(m => m.role === 'tool' && text(m.content).includes(`[工具完成] ${name}\n`));
  assert(message);
  const raw = text(message.content);
  return JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('\n详情引用 ')));
};

test('native Main receives original missing module paths before its next request and retires them after a fresh dependency write', {
  skip: process.platform !== 'darwin', timeout: 60000,
}, async () => {
  const root = await mkdtemp('/tmp/lm-module-missing-native-');
  const retain = process.env.LIGHTMAO_MODULE_MISSING_NATIVE_EVIDENCE === '1';
  const sourceAtStart = await sources(), wires: { body: string; sha256: string; bytes: number }[] = [],
    errors: string[] = [];
  let passed = false, owner = '', project: Project | undefined, session: SessionView | undefined, run: Run | undefined;
  const upstream = createServer(async (request, response) => {
    try {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      wires.push({ body: raw, sha256: hash(raw), bytes: Buffer.byteLength(raw) });
      const body = JSON.parse(raw) as Body, count = wires.length;
      assert.equal(body.stream, true);
      assert(body.tools?.some(t => t.function.name === 'invoke_capability'));
      assert(!body.tools?.some(t => t.function.name === 'inspect_module_links'));
      let call: { name: string; args: Record<string, unknown> } | undefined;
      if (count === 1) call = { name: 'write_file', args: { path: 'main.js', content: consumer } };
      else if (count === 2) {
        const observed = receipt(body, 'write_file');
        assert.equal(observed.writeApplied, true);
        assert.equal(observed.moduleLinks.status, 'unknown');
        assert.equal(observed.moduleLinks.complete, false);
        assert(observed.moduleLinks.scopeIssues?.some((row: any) =>
          row.path === 'dependency.js' && row.reason === 'missing_relative_file'),
        'actual next Main request must retain the original missing dependency path');
        assert(observed.moduleLinks.scopeIssues.some((row: any) =>
          row.path === 'main.js' && row.reason === 'unresolved_relative_file' && row.specifier === './dependency.js'));
        call = { name: 'invoke_capability', args: { tool: 'inspect_module_links', arguments: { path: 'main.js' } } };
      } else if (count === 3) {
        assert(receipt(body, 'inspect_module_links').moduleLinks.scopeIssues.some((row: any) =>
          row.path === 'dependency.js' && row.reason === 'missing_relative_file'));
        call = { name: 'write_file', args: { path: 'dependency.js', content: dependency } };
      } else if (count === 4) {
        assert.equal(receipt(body, 'write_file').moduleLinks.status, 'no_confirmed_fault');
        assert(!body.messages.some(m => m.role === 'tool' && text(m.content).includes('"missing_relative_file"')),
          'a later dependency write must retire both original negative observations');
        call = { name: 'invoke_capability', args: { tool: 'inspect_module_links', arguments: { path: 'main.js' } } };
      } else {
        assert.equal(count, 5);
        const current = receipt(body, 'inspect_module_links').moduleLinks;
        assert.equal(current.status, 'no_confirmed_fault'); assert.equal(current.complete, true);
        assert.equal(current.checkedBindings, 1); assert.deepEqual(current.scopeIssues, []);
      }
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'missing-native-' + count,
        type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
        : { role: 'assistant', content: '已核对当前静态模块链接；游戏运行及完整复刻仍未验收。' };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const final of [false, true]) response.write('data: ' + JSON.stringify({
        id: 'explicit-unbilled-missing-module', object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: final ? {} : delta,
          finish_reason: final ? call ? 'tool_calls' : 'stop' : null }],
        ...(final ? { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } } : {}),
      }) + '\n\n');
      response.end('data: [DONE]\n\n');
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!response.headersSent) response.writeHead(500);
      response.end(JSON.stringify({ error: 'explicit unbilled missing-module fixture rejected request' }));
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: root, demo: true, arkKey: 'explicit-unbilled-missing-module',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3` });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({ dataDir: root, tickMs: 25,
    apiUrl: `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}` });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id;
    const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'writer']) assert.equal((await api.app.inject({
      method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true },
    })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    const created = await local.app.inject({ method: 'POST', url: '/local/projects', headers,
      payload: { name: 'Native module context', engine: '通用' } });
    assert.equal(created.statusCode, 200, created.body); project = created.json<Project>();
    session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
      payload: { projectId: project.id } })).json<SessionView>();
    const started = await local.app.inject({ method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
      payload: { prompt: '创建并检查两个模块的当前静态依赖，保留具体未解决路径并核对修复后的结果。', mode: 'ark', workMode: 'act' } });
    assert.equal(started.statusCode, 200, started.body); run = started.json<Run>();
    const deadline = Date.now() + 40000;
    while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', run.id, owner)?.status === 'running')
      await delay(25);
    assert.deepEqual(errors, []);
    run = local.store.get<Run>('run', run.id, owner)!;
    assert.equal(run.status, 'completed', run.error); assert.equal(wires.length, 5);
    assert.equal(await readFile(join(project.root, 'main.js'), 'utf8'), consumer);
    assert.equal(await readFile(join(project.root, 'dependency.js'), 'utf8'), dependency);
    assert.equal(api.store.list('generation', owner).length, 0);
    assert.equal(api.store.list('perception-job', owner).length, 0);
    assert.equal(local.store.list('playtest', owner).length, 0);
    passed = true;
  } finally {
    await local.app.close(); await api.app.close();
    upstream.closeAllConnections(); await new Promise<void>(done => upstream.close(() => done()));
    const sourceAtEnd = await sources();
    if (retain) {
      const evidence = join(root, 'evidence.private.json');
      await writeFile(evidence, JSON.stringify({
        protocol: 'native-missing-module-context-v1', passed, root, owner, project, sessionId: session?.id, run,
        wires, gatewayWires, errors, sourceAtStart, sourceAtEnd,
        fixtureAuthored: true, realProviderCalls: 0, generationSubmissions: 0, perceptionSubmissions: 0,
        evaluatedCaseWrites: 0, productionBudgetsChanged: false, grantsAcceptance: false,
      }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ evidence, passed, upstreamRequests: wires.length, errors }));
    }
    assert.deepEqual(sourceAtEnd, sourceAtStart);
    if (!retain) await rm(root, { recursive: true, force: true });
  }
});
