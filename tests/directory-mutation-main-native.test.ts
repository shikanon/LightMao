import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Project, Run, SessionView } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const sources = () => Promise.all([
  'apps/agent/server.ts', 'apps/agent/isolation.ts', 'apps/agent/file-worker.ts',
  'apps/agent/tool-context.ts', 'apps/agent/source-mutation.ts', 'apps/agent/sandbox.ts',
  'apps/agent/game-asset-bundle.ts', 'packages/shared/source-mutation.ts',
  'dist/runtime/file-worker.cjs', 'tests/directory-mutation-main-native.test.ts',
].map(async path => ({ path, sha256: sha(await readFile(path)) })));

test('ordinary native Main retires directory observations after mkdir and a failed file write without retiring file evidence', {
  skip: process.platform !== 'darwin', timeout: 60000,
}, async () => {
  const root = await mkdtemp('/tmp/lm-directory-mutation-main-'), wires: any[] = [],
    errors: string[] = [], violations: string[] = [], sourceAtStart = await sources();
  const failedPath = 'scratch/nested/' + 'x'.repeat(256) + '.js';
  let passed = false, owner = '', missingRef = '', requests = 0;
  const preservedRefs: Record<string, string> = {};
  let project: Project | undefined, session: SessionView | undefined, run: Run | undefined;
  const message = (body: any, id: string) => body.messages.find((m: any) =>
    m.role === 'tool' && m.tool_call_id === id);
  const check = (condition: boolean, label: string) => { if (!condition) violations.push(label); };
  const upstream = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString('utf8'), body = JSON.parse(raw);
      wires.push({ body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) });
      const count = requests++;
      let calls: [string, string, object][] = [];
      if (count === 0) calls = [
        ['missing-parent', 'list_files', { path: './scratch//nested' }],
        ['root-before', 'list_files', { path: '.' }],
        ['other-before', 'list_files', { path: 'other' }],
        ['search-before', 'search_project', { path: '.', query: 'unit', glob: '*.js' }],
        ['module-before', 'inspect_module_links', { path: 'index.js' }],
      ];
      else if (count === 1) {
        const original = text(message(body, 'missing-parent')?.content);
        assert(original.includes('[工具失败] list_files') && original.includes('PROJECT_DIRECTORY_MISSING'));
        missingRef = /详情引用 ([a-f0-9]{64})/u.exec(original)![1];
        for (const id of ['other-before', 'search-before', 'module-before'])
          preservedRefs[id] = /详情引用 ([a-f0-9]{64})/u.exec(text(message(body, id)?.content))![1];
        calls = [['failed-write', 'write_file', { path: failedPath, content: 'export const unit = 1;\n' }]];
      } else if (count === 2) {
        assert(text(message(body, 'failed-write')?.content).includes('ENAMETOOLONG'));
        assert.deepEqual(await readdir(join(project!.root, 'scratch/nested')), []);
        check(!message(body, 'missing-parent'), 'original missing-directory failure remains after actual mkdir');
        check(!message(body, 'root-before'), 'old root listing remains after actual mkdir');
        // The mixed original SDK call/result group is atomic. Inspect each
        // unrelated original archive in its own new group below, rather than
        // treating safe removal of the mixed group as a changed file fact.
        calls = [['archive-missing', 'read_tool_result', { ref: missingRef, view: 'result', offset: 0, limit: 4000 }]];
      } else if (count === 3) {
        check(!message(body, 'archive-missing'), 'archive reread refreshes original missing-directory failure');
        calls = Object.entries(preservedRefs).map(([id, ref]) =>
          ['archive-' + id, 'read_tool_result', { ref, view: 'result', offset: 0, limit: 4000 }]);
      } else if (count === 4) {
        for (const id of Object.keys(preservedRefs))
          check(!!message(body, 'archive-' + id), 'directory-only mutation retires original unrelated/file archive: ' + id);
        calls = [
          ['fresh-directory', 'list_files', { path: 'scratch/nested' }],
          ['fresh-root', 'list_files', { path: '.' }],
          ['fresh-module', 'inspect_module_links', { path: 'index.js' }],
        ];
      } else {
        assert.equal(count, 5);
        assert(text(message(body, 'fresh-directory')?.content).includes('[]'));
        assert(text(message(body, 'fresh-root')?.content).includes('scratch'));
        const value = text(message(body, 'fresh-module')?.content);
        assert(value.includes('scratch/nested/unit.js') && value.includes('unresolved'));
      }
      for (const [, name] of calls) assert(body.tools.some((t: any) => t.function.name === name));
      const delta = calls.length ? { role: 'assistant', tool_calls: calls.map(([id, name, args], index) => ({
        index, id, type: 'function', function: { name, arguments: JSON.stringify(args) },
      })) } : { role: 'assistant', content: '目录已创建，文件写入失败；源码与完整游戏质量仍未证明。' };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const final of [false, true]) response.write('data: ' + JSON.stringify({
        id: 'explicit-unbilled-directory-mutation-fixture', object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: final ? {} : delta,
          finish_reason: final ? calls.length ? 'tool_calls' : 'stop' : null }],
      }) + '\n\n');
      response.end('data: [DONE]\n\n');
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!response.headersSent) response.writeHead(500);
      response.end(JSON.stringify({ error: 'explicit unbilled directory mutation fixture rejected request' }));
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: root, demo: true, arkKey: 'explicit-unbilled-directory-mutation',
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
      payload: { name: '普通Main目录副作用诊断', engine: '通用' } })).json<Project>();
    await mkdir(join(project.root, 'other'));
    await writeFile(join(project.root, 'index.js'), 'import { unit } from "./scratch/nested/unit.js";\n');
    session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
      payload: { projectId: project.id } })).json<SessionView>();
    const started = await local.app.inject({ method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
      payload: { prompt: '核对失败写入是否创建父目录；实际回读目录和模块，不能把文件失败说成成功。',
        mode: 'ark', workMode: 'act' } });
    assert.equal(started.statusCode, 200, started.body); run = started.json<Run>();
    const deadline = Date.now() + 45000;
    while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', run.id, owner)?.status === 'running')
      await delay(25);
    assert.deepEqual(errors, []); run = local.store.get<Run>('run', run.id, owner)!;
    assert.equal(run.status, 'completed', run.error); assert.equal(run.goalId, undefined); assert.equal(requests, 6);
    assert.deepEqual(await readdir(join(project.root, 'scratch/nested')), []);
    assert.equal(await readFile(join(project.root, 'index.js'), 'utf8'),
      'import { unit } from "./scratch/nested/unit.js";\n');
    for (const [store, kind] of [[local.store, 'playtest'], [api.store, 'generation'], [api.store, 'perception-job']] as const)
      assert.equal(store.list(kind, owner).length, 0);
    assert.deepEqual(violations, []); passed = true;
  } finally {
    await local.app.close(); await api.app.close();
    upstream.closeAllConnections(); await new Promise<void>(done => upstream.close(() => done()));
    const sourceAtEnd = await sources();
    await writeFile(join(root, 'evidence.json'), JSON.stringify({
      protocol: 'native-directory-mutation-main-v1', passed, root, owner, project, sessionId: session?.id, run,
      failedPath, missingRef, preservedRefs, wires, gatewayWires, requests, errors, violations, sourceAtStart, sourceAtEnd,
      fixtureAuthored: true, realProviderCalls: 0, generationSubmissions: 0, perceptionSubmissions: 0,
      evaluatedCaseWrites: 0, productionBudgetsChanged: false, grantsAcceptance: false,
    }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ evidence: join(root, 'evidence.json'), passed, requests, errors, violations }));
    assert.deepEqual(sourceAtEnd, sourceAtStart);
  }
});
