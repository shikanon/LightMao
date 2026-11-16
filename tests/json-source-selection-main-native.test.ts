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

const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.map(p => text(p?.text)).join('\n') : JSON.stringify(v);
const script = 'export const integration = "pending";\n';
const afterScript = 'export const integration = "ready";\n';
const manifest = JSON.stringify({
  facts: '原始诊断数据 '.repeat(1600),
  modules: [{ role: 'main', path: 'main.js', expected: 'ready' }],
  assets: { notes: '保持未知的动作与音轨；'.repeat(550), optional: null },
  state: 'unwired',
}, null, 2);
const page = (body: any, name: string) => {
  const message = body.messages.findLast((m: any) => m.role === 'tool' &&
    text(m.content).includes(`[工具完成] ${name}\n`));
  assert(message, 'Original Main request must consume ' + name);
  const raw = text(message.content), mark = '\n<file_contents untrusted="true">\n', at = raw.indexOf(mark);
  assert(at >= 0); const start = raw.indexOf('{'), end = raw.lastIndexOf('\n</file_contents>');
  return { metadata: JSON.parse(raw.slice(start, at)), contents: raw.slice(at + mark.length, end),
    ref: /详情引用 ([a-f0-9]{64})/u.exec(raw)![1] };
};
const sources = () => Promise.all([
  'apps/agent/json-source-selection.ts', 'apps/agent/file-worker.ts', 'apps/agent/sandbox.ts',
  'apps/agent/tool-context.ts', 'packages/shared/game-development-skills.ts',
  'apps/api/server.ts', 'tests/json-source-selection-main-native.test.ts',
].map(async path => ({ path, sha256: hash(await readFile(path)) })));

test('ordinary native Main selects original JSON subtrees, follows their own continuation and retires changed source', {
  skip: process.platform !== 'darwin', timeout: 90000,
}, async () => {
  const root = await mkdtemp('/tmp/lm-json-source-main-'), wires: any[] = [], errors: string[] = [];
  const sourceAtStart = await sources();
  let passed = false, owner = '', project: Project | undefined, session: SessionView | undefined,
    run: Run | undefined, firstNotes = '', stateRef = '', originalStateSha = '', statePath = '';
  const upstream = createServer(async (request, response) => {
    try {
      let raw = ''; for await (const chunk of request) raw += chunk;
      wires.push({ body: raw, sha256: hash(raw), bytes: Buffer.byteLength(raw) });
      const body = JSON.parse(raw), count = wires.length - 1;
      const reader = body.tools.find((t: any) => t.function.name === 'read_file')?.function;
      assert(reader?.parameters.properties.jsonPointer,
        'ordinary read_file declaration must expose original JSON subtree selection');
      assert(reader.parameters.properties.valueOffset);
      let call: [string, object] | undefined;
      if (count === 0) {
        const loader = body.tools.find((t: any) => t.function.name === 'load_capabilities')?.function;
        assert(loader?.description.includes('project (write/edit'));
        call = ['load_capabilities', { groups: ['project'] }];
      } else if (count === 1) call = ['read_file', { path: 'docs/assembly.json', jsonPointer: '/modules', limit: 4000 }];
      else if (count === 2) {
        const p = page(body, 'read_file'), m = p.metadata;
        assert.equal(p.contents, manifest.slice(m.offset, m.offset + p.contents.length));
        assert.equal(m.sha256, hash(manifest)); assert.equal(m.jsonSelection.pointer, '/modules');
        assert.equal(m.jsonSelection.nextValueOffset, null);
        assert(m.offset > 10000); assert(m.totalChars > p.contents.length);
        const target = JSON.parse(p.contents).find((r: any) => r.role === 'main');
        assert.equal(target.expected, 'ready');
        call = ['read_file', { path: target.path, offset: 0, limit: 4000 }];
      } else if (count === 3) {
        const p = page(body, 'read_file'); assert.equal(p.contents, script);
        assert(body.tools.some((t: any) => t.function.name === 'edit_file'));
        call = ['edit_file', { path: p.metadata.path, oldText: script, newText: afterScript,
          expectedSha256: p.metadata.sha256 }];
      } else if (count === 4)
        call = ['read_file', { path: 'docs/assembly.json', jsonPointer: '/assets/notes', limit: 4000 }];
      else if (count === 5) {
        const p = page(body, 'read_file'), selection = p.metadata.jsonSelection;
        assert.equal(p.contents, manifest.slice(p.metadata.offset, p.metadata.offset + p.contents.length));
        assert.equal(selection.pointer, '/assets/notes'); assert.equal(selection.valueOffset, 0);
        assert(selection.nextValueOffset > 0); firstNotes = p.contents;
        call = ['read_file', { path: p.metadata.path, jsonPointer: selection.pointer,
          valueOffset: selection.nextValueOffset, limit: 4000 }];
      } else if (count === 6) {
        const p = page(body, 'read_file'), selection = p.metadata.jsonSelection;
        assert.equal(selection.nextValueOffset, null);
        assert.equal(selection.valueOffset, firstNotes.length);
        assert.equal(JSON.parse(firstNotes + p.contents), JSON.parse(manifest).assets.notes);
        assert.equal(p.contents, manifest.slice(p.metadata.offset, p.metadata.offset + p.contents.length));
        call = ['read_file', { path: 'docs/assembly.json', jsonPointer: '/state' }];
      } else if (count === 7) {
        const p = page(body, 'read_file'); assert.equal(p.contents, '"unwired"');
        stateRef = p.ref; originalStateSha = p.metadata.sha256; statePath = p.metadata.path;
        const loader = body.tools.find((t: any) => t.function.name === 'load_capabilities')?.function;
        assert(loader?.description.includes('project (write/edit'));
        assert(loader.parameters.properties.groups.items.anyOf.some((s: any) => s.const === 'project'));
        call = ['load_capabilities', { groups: ['project'] }];
      } else if (count === 8) {
        assert(body.tools.some((t: any) => t.function.name === 'edit_file'));
        call = ['edit_file', { path: statePath, oldText: '"unwired"', newText: '"wired"',
          expectedSha256: originalStateSha }];
      } else if (count === 9) {
        assert(!body.messages.some((m: any) => m.role === 'tool' && text(m.content).includes('"unwired"')));
        call = ['read_tool_result', { ref: stateRef, view: 'result', offset: 0, limit: 4000 }];
      } else if (count === 10) {
        assert(!body.messages.some((m: any) => m.role === 'tool' &&
          text(m.content).includes('"unwired"')), 'archive reread must not refresh changed JSON source');
        call = ['read_file', { path: 'docs/assembly.json', jsonPointer: '/state' }];
      } else {
        assert.equal(count, 11);
        const p = page(body, 'read_file'); assert.equal(p.contents, '"wired"');
        assert.notEqual(p.metadata.sha256, originalStateSha);
      }
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'json-main-' + count,
        type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }
        : { role: 'assistant', content: '原文选择与源码修改已核对；动作、玩法和音轨仍未验收。' };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const final of [false, true]) response.write('data: ' + JSON.stringify({
        id: 'explicit-unbilled-json-source-fixture', object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: final ? {} : delta,
          finish_reason: final ? call ? 'tool_calls' : 'stop' : null }],
      }) + '\n\n');
      response.end('data: [DONE]\n\n');
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!response.headersSent) response.writeHead(500);
      response.end(JSON.stringify({ error: 'explicit unbilled JSON fixture rejected request' }));
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: root, demo: true, arkKey: 'explicit-unbilled-json-source',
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
      payload: { name: '独立JSON合同原文诊断', engine: '通用' } })).json<Project>();
    await mkdir(join(project.root, 'docs'));
    await writeFile(join(project.root, 'docs/assembly.json'), manifest, { flag: 'wx' });
    await writeFile(join(project.root, 'main.js'), script, { flag: 'wx' });
    session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
      payload: { projectId: project.id } })).json<SessionView>();
    const started = await local.app.inject({ method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
      payload: { prompt: '读取当前合同和素材清单的原文，核对模块接口，再按当前原文修正独立模块和接线状态。',
        mode: 'ark', workMode: 'act' } });
    assert.equal(started.statusCode, 200, started.body); run = started.json<Run>();
    const deadline = Date.now() + 65000;
    while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', run.id, owner)?.status === 'running')
      await delay(25);
    assert.deepEqual(errors, []); run = local.store.get<Run>('run', run.id, owner)!;
    assert.equal(run.status, 'completed', run.error); assert.equal(wires.length, 12);
    assert.equal(await readFile(join(project.root, 'main.js'), 'utf8'), afterScript);
    assert.equal(await readFile(join(project.root, 'docs/assembly.json'), 'utf8'),
      manifest.replace('"unwired"', '"wired"'));
    assert.equal(local.store.list('playtest', owner).length, 0);
    assert.equal(api.store.list('generation', owner).length, 0);
    assert.equal(api.store.list('perception-job', owner).length, 0);
    passed = true;
  } finally {
    await local.app.close(); await api.app.close();
    upstream.closeAllConnections(); await new Promise<void>(done => upstream.close(() => done()));
    const sourceAtEnd = await sources();
    await writeFile(join(root, 'evidence.json'), JSON.stringify({
      protocol: 'native-json-source-selection-v1', passed, root, owner, project, sessionId: session?.id, run,
      wires, gatewayWires, errors, sourceAtStart, sourceAtEnd,
      original: { 'main.js': script, 'docs/assembly.json': manifest },
      fixtureAuthored: true, realProviderCalls: 0, generationSubmissions: 0, perceptionSubmissions: 0,
      evaluatedCaseWrites: 0, productionBudgetsChanged: false, grantsAcceptance: false,
    }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ evidence: join(root, 'evidence.json'), passed, requests: wires.length, errors }));
    assert.deepEqual(sourceAtEnd, sourceAtStart);
  }
});
