import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Project, Run, SessionView } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const path = './gameplay//units', canonical = 'gameplay/units';
const moduleText = 'export const unit = { state: "ready" };\n';
const sources = () => Promise.all([
  'apps/agent/sandbox.ts', 'apps/agent/file-worker.ts', 'apps/agent/isolation.ts',
  'apps/agent/tool-context.ts', 'tests/missing-directory-main-native.test.ts',
  'apps/agent/missing-directory-observation.ts',
].map(async path => ({ path, sha256: sha(await readFile(path)) })));

test('ordinary native Main retires an authenticated missing-directory failure and its archive after creating a module', {
  skip: process.platform !== 'darwin', timeout: 90000,
}, async () => {
  const root = await mkdtemp('/tmp/lm-missing-directory-main-'), wires: any[] = [],
    errors: string[] = [], violations: string[] = [], sourceAtStart = await sources();
  let passed = false, owner = '', ref = '', project: Project | undefined,
    session: SessionView | undefined, run: Run | undefined;
  const message = (body: any, id: string) => body.messages.find((m: any) =>
    m.role === 'tool' && m.tool_call_id === id);
  const check = (condition: boolean, label: string) => { if (!condition) violations.push(label); };
  const upstream = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString('utf8');
      wires.push({ body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) });
      const body = JSON.parse(raw), count = wires.length - 1;
      assert(body.tools.some((t: any) => t.function.name === 'list_files'));
      let call: [string, object] | undefined;
      if (count === 0) {
        const loader = body.tools.find((t: any) => t.function.name === 'load_capabilities')?.function;
        assert(loader?.parameters?.properties?.groups?.items?.enum?.includes('project'));
        call = ['load_capabilities', { groups: ['project'] }];
      } else if (count === 1) {
        assert(body.tools.some((t: any) => t.function.name === 'write_file'));
        call = ['list_files', { path }];
      } else if (count === 2) {
        const original = text(message(body, 'missing-main-1')?.content);
        assert(original.includes('[工具失败] list_files'));
        ref = /详情引用 ([a-f0-9]{64})/u.exec(original)![1];
        check(original.includes('PROJECT_DIRECTORY_MISSING') && original.includes(canonical),
          'missing directory has no explicit bounded identity');
        call = ['read_tool_result', { ref, view: 'result', offset: 0, limit: 4000 }];
      } else if (count === 3) {
        const reread = text(message(body, 'missing-main-2')?.content);
        assert(reread.includes('原始状态：失败') && reread.includes(ref));
        assert(body.tools.some((t: any) => t.function.name === 'write_file'));
        call = ['write_file', { path: canonical + '/index.js', content: moduleText, createOnly: true }];
      } else if (count === 4) {
        check(!message(body, 'missing-main-1'), 'old negative directory observation remains after write');
        check(!message(body, 'missing-main-2'), 'pre-write archive reread remains after write');
        call = ['read_tool_result', { ref, view: 'result', offset: 0, limit: 4000 }];
      } else if (count === 5) {
        check(!message(body, 'missing-main-4'), 'post-write archive reread refreshes the old failure');
        check(!message(body, 'missing-main-1'), 'original negative observation returned after reread');
        call = ['list_files', { path }];
      } else {
        assert.equal(count, 6);
        const listing = text(message(body, 'missing-main-5')?.content);
        assert(listing.includes('[工具完成] list_files') && listing.includes('index.js'));
      }
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'missing-main-' + count,
        type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }
        : { role: 'assistant', content: '目录形成与原始失败归档已核对，游戏验收仍未知。' };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const final of [false, true]) response.write('data: ' + JSON.stringify({
        id: 'explicit-unbilled-missing-directory-fixture', object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: final ? {} : delta,
          finish_reason: final ? call ? 'tool_calls' : 'stop' : null }],
      }) + '\n\n');
      response.end('data: [DONE]\n\n');
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!response.headersSent) response.writeHead(500);
      response.end(JSON.stringify({ error: 'explicit unbilled missing-directory fixture rejected request' }));
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: root, demo: true, arkKey: 'explicit-unbilled-missing-directory',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3` });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({ dataDir: root, tickMs: 25, apiUrl: api.app.listeningOrigin });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'writer']) assert.equal((await api.app.inject({
      method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true },
    })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
      payload: { name: '普通Main目录观察诊断', engine: '通用' } })).json<Project>();
    session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
      payload: { projectId: project.id } })).json<SessionView>();
    const started = await local.app.inject({ method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
      payload: { prompt: '检查 gameplay/units 目录和原始失败回执，创建 index.js 模块，再核对当前实际目录。',
        mode: 'ark', workMode: 'act' } });
    assert.equal(started.statusCode, 200, started.body); run = started.json<Run>();
    const deadline = Date.now() + 65000;
    while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', run.id, owner)?.status === 'running')
      await delay(25);
    assert.deepEqual(errors, []); run = local.store.get<Run>('run', run.id, owner)!;
    assert.equal(run.status, 'completed', run.error); assert.equal(wires.length, 7);
    assert.equal(run.goalId, undefined);
    assert.equal(await readFile(join(project.root, canonical, 'index.js'), 'utf8'), moduleText);
    for (const [store, kind] of [[local.store, 'playtest'], [api.store, 'generation'], [api.store, 'perception-job']] as const)
      assert.equal(store.list(kind, owner).length, 0);
    assert.deepEqual(violations, []); passed = true;
  } finally {
    await local.app.close(); await api.app.close();
    upstream.closeAllConnections(); await new Promise<void>(done => upstream.close(() => done()));
    const sourceAtEnd = await sources();
    await writeFile(join(root, 'evidence.json'), JSON.stringify({
      protocol: 'native-missing-directory-main-v1', passed, root, owner, project, sessionId: session?.id, run,
      originalRef: ref, path, canonical, moduleText, wires, gatewayWires, errors, violations, sourceAtStart, sourceAtEnd,
      fixtureAuthored: true, realProviderCalls: 0, generationSubmissions: 0, perceptionSubmissions: 0,
      evaluatedCaseWrites: 0, productionBudgetsChanged: false, grantsAcceptance: false,
    }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ evidence: join(root, 'evidence.json'), passed, requests: wires.length, errors, violations }));
    assert.deepEqual(sourceAtEnd, sourceAtStart);
  }
});
