import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { authenticateReferenceRuntime, loadReferenceRuntime } from '../scripts/reference-game-runtime.mjs';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Run, ToolDetail } from '../packages/shared/types.ts';

const control = process.env.LIGHTMAO_SINGLETON_NATIVE_CONTROL === '1';
const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const before = '{"viewport":{"width":720,"height":1280},"rules":"original"}\n';
const after = before.replace('"height":1280', '"height":1440');
const path = 'docs/game-contract.json';
const text = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => text(p.text)).join('\n') : JSON.stringify(v);
function sse(res: ServerResponse, delta: object) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const finish of [false, true]) res.write('data: ' + JSON.stringify({
    id: 'explicit-unbilled-singleton-edit-fixture',
    choices: [{ index: 0, delta: finish ? {} : delta,
      finish_reason: finish ? 'tool_calls' in delta ? 'tool_calls' : 'stop' : null }],
    ...(finish ? { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } } : {}),
  }) + '\n\n');
  res.end('data: [DONE]\n\n');
}

for (const boundary of ['normal', 'stale-sha', 'missing-sha', 'mixed-form'] as const) {
  test('native Main singleton edit: ' + boundary, {
    skip: process.platform !== 'darwin' || control && boundary !== 'normal', timeout: 60000,
  }, async t => {
    const dir = await realpath(await mkdtemp('/tmp/lm-native-singleton-edit-'));
    const runtime = await loadReferenceRuntime(process.env.LIGHTMAO_SINGLETON_NATIVE_RUNTIME_ROOT,
      process.env.LIGHTMAO_SINGLETON_NATIVE_RUNTIME_SHA256);
    const wires: any[] = [], errors: string[] = [];
    const args: Record<string, unknown> = {
      path, expectedSha256: hash(before),
      edits: [{ oldText: '"height":1280', newText: '"height":1440' }],
    };
    if (boundary === 'stale-sha') args.expectedSha256 = hash('a different current version');
    if (boundary === 'missing-sha') delete args.expectedSha256;
    if (boundary === 'mixed-form') Object.assign(args, {
      oldText: '"height":1280', newText: '"height":1440',
    });
    const expected = !control && boundary === 'normal' ? after : before;
    const upstream = createServer(async (request, response) => {
      try {
        const chunks: Buffer[] = [];
        for await (const c of request) chunks.push(Buffer.from(c));
        const bytes = Buffer.concat(chunks), body = JSON.parse(bytes.toString());
        wires.push({ bytes: bytes.length, sha256: hash(bytes), raw: bytes.toString() });
        const count = wires.length;
        let call: [string, object] | undefined;
        if (count === 1) {
          assert.equal(body.tools.find((v: any) => v.function.name === 'edit_file')
            .function.parameters.properties.edits.minItems, control ? 2 : 1);
          call = ['read_file', { path, offset: 0, limit: 1000 }];
        } else if (count === 2) {
          assert(body.messages.some((m: any) => m.role === 'tool' && text(m.content).includes(before)));
          call = ['edit_file', args];
        } else if (count === 3) {
          const receipt = body.messages.findLast((m: any) => m.role === 'tool' &&
            text(m.content).includes('edit_file'));
          assert(receipt, 'Next actual request must consume the original edit result');
          const raw = text(receipt.content);
          if (expected === after) {
            assert(raw.includes('[工具完成] edit_file\n'), raw);
            const result = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('\n详情引用 ')));
            assert.deepEqual(result, { path, bytes: Buffer.byteLength(after),
              previousSha256: hash(before), editCount: 1, sha256: hash(after) });
          } else {
            assert(raw.includes('[工具失败]'), raw);
            if (control) assert(raw.includes('must not have fewer than 2 items'), raw);
          }
          call = ['read_file', { path, offset: 0, limit: 1000 }];
        } else {
          assert.equal(count, 4);
          assert(body.messages.some((m: any) => m.role === 'tool' && text(m.content).includes(expected)));
        }
        sse(response, call ? { role: 'assistant', tool_calls: [{
          index: 0, id: 'singleton-edit-' + count, type: 'function',
          function: { name: call[0], arguments: JSON.stringify(call[1]) },
        }] } : { role: 'assistant', content: '已回读实际文件；这里仅验证编辑执行，不授予游戏验收。' });
      } catch (e) {
        errors.push(e instanceof Error ? e.stack ?? e.message : String(e));
        if (!response.headersSent) response.writeHead(500);
        response.end('{}');
      }
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const api = await runtime.createApi({ dataDir: join(dir, 'api'), demo: true,
      arkKey: 'explicit-unbilled-singleton-fixture',
      arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port + '/api/v3' });
    const gatewayWires = captureNativeGatewayBodies(api.app);
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await runtime.createLocalAgent({ dataDir: join(dir, 'agent'),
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
    const created = await local.app.inject({ method: 'POST', url: '/local/projects', headers,
      payload: { name: '独立单项编辑执行验证' } });
    assert.equal(created.statusCode, 200, created.body);
    const project = created.json();
    await mkdir(join(project.root, 'docs'), { recursive: true });
    await writeFile(join(project.root, path), before, { flag: 'wx' });
    const session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
      payload: { projectId: project.id } })).json();
    const started = await local.app.inject({ method: 'POST', url: '/local/sessions/' + session.id + '/runs', headers,
      payload: { prompt: '只核验一次编辑及其回执，参数校验拒绝属于预期失败，不要重试。' +
          '读取并精确修改 docs/game-contract.json 的高度，再回读报告实际编辑结果。',
        mode: 'ark', workMode: 'act' } });
    assert.equal(started.statusCode, 200, started.body);
    const run = started.json<Run>(), deadline = Date.now() + 40000;
    while (local.store.get<Run>('run', run.id, owner)?.status === 'running' &&
      Date.now() < deadline && !errors.length) await delay(25);
    const final = local.store.get<Run>('run', run.id, owner)!;
    const actual = await readFile(join(project.root, path), 'utf8');
    const details = local.store.list<ToolDetail>('tool-detail', owner).filter(d => d.runId === run.id);
    const toolPayloads = local.store.list<any>('tool-payload', owner).filter(p => details.some(d => d.id === p.id));
    const exitAuthentication = runtime.identity.mode === 'frozen-release'
      ? await authenticateReferenceRuntime(runtime.identity.root, runtime.identity.sha256) : undefined;
    await writeFile(join(dir, 'evidence.private.json'), JSON.stringify({
      protocol: 'lightmao-native-singleton-edit-fixture-v1', control, boundary, wires, gatewayWires,
      errors, final, actual, original: before, expected, args, owner, project, sessionId: session.id,
      details, toolPayloads, evaluatedRuntime: runtime.identity, exitAuthentication,
      traces: local.store.list('trace-event', owner), traceHeads: local.store.list('trace-head', owner),
      tracePayloads: local.store.list('trace-payload', owner),
      paidCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false, grantsAcceptance: false,
    }, null, 2), { mode: 0o600, flag: 'wx' });
    console.log(JSON.stringify({ evidence: join(dir, 'evidence.private.json'), control, boundary,
      requests: wires.length, edited: actual !== before }));
    assert.deepEqual(errors, []);
    assert.equal(final.status, 'completed', final.error);
    assert.equal(wires.length, 4);
    assert.equal(actual, expected);
    assert.equal(details.filter(d => d.name === 'edit_file').length, 1);
    assert.equal(details.find(d => d.name === 'edit_file')!.isError, expected !== after);
    for (const detail of details)
      assert.equal(detail.sha256, hash(toolPayloads.find(p => p.id === detail.id)!.text));
    assert.equal(local.store.list('playtest', owner).length, 0);
    assert.equal(api.store.list('generation', owner).length, 0);
  });
}
