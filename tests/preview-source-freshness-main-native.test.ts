import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { GamePreview, PlaytestJob, Project, Run, SessionView, ToolDetail } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const original = `<!doctype html><meta charset="utf-8"><title>Native preview source fixture</title>
<canvas width="320" height="240"></canvas><script type="application/json" data-lightmao-playtest></script>
<script>
let presses=0;
function publish(){
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({
state:{presses},actions:presses?[]:[{id:'start',label:'Start',key:'SPACE',holdMs:20}]});
const ctx=document.querySelector('canvas').getContext('2d');
ctx.fillStyle='#8f2038';ctx.fillRect(0,0,320,240);
ctx.fillStyle='#ffffff';ctx.fillRect(10,10,20+presses*100,20);
}
addEventListener('keydown',event=>{if(event.code==='Space'&&!event.repeat){presses++;publish();}});
publish();
</script>`;
const green = original.replace('#8f2038', '#208f58'), blue = green.replace('#208f58', '#20588f');
const monitored = [
  'apps/agent/server.ts', 'apps/agent/tool-context.ts', 'apps/agent/playtest-tools.ts',
  'apps/agent/preview-diagnostic-source.ts',
  'apps/agent/playtests.ts', 'apps/agent/source-mutation.ts', 'apps/agent/isolation.ts',
  'dist/runtime/file-worker.cjs', 'apps/desktop/playtest-worker.cjs',
  'tests/preview-source-freshness-main-native.test.ts',
];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));

test('ordinary Main renews current-preview source receipts and preserves historical versions through actual input replay', {
  skip: process.platform !== 'darwin', timeout: 150000,
}, async () => {
  const root = await realpath(await mkdtemp('/tmp/lm-preview-source-freshness-main-'));
  const wires: any[] = [], served: any[] = [], errors: string[] = [], violations: string[] = [];
  const sourceAtStart = await sources(), refs: Record<string, string> = {};
  const previews: Record<string, GamePreview> = {};
  let owner = '', requests = 0, passed = false, baseline = '', current = '';
  let project: Project | undefined, session: SessionView | undefined, run: Run | undefined;
  let local: Awaited<ReturnType<typeof createLocalAgent>>;
  const detail = (id: string) => local.store.list<ToolDetail>('tool-detail', owner).find(d => d.toolCallId === id)!;
  const value = (id: string) => JSON.parse(text(JSON.parse(
    local.store.get<any>('tool-payload', detail(id).id, owner)!.text).result.content));
  const message = (body: any, id: string) => body.messages.find((m: any) =>
    m.role === 'tool' && m.tool_call_id === id);
  const check = (condition: boolean, label: string) => { if (!condition) violations.push(label); };
  const preview = (id: string): [string, string, object] => [id, 'start_game_preview', {}];
  const archived = (id: string, ref: string): [string, string, object] =>
    [id, 'read_tool_result', { ref, view: 'result', offset: 0, limit: 4000 }];
  const readHistory = (id: string): [string, string, object] =>
    [id, 'read_game_version', { playtestId: baseline, path: 'index.html' }];
  const fetchPreview = async (id: string, expected: string) => {
    assert(!detail(id).isError); refs[id] = detail(id).id;
    const receipt = value(id) as GamePreview; previews[id] = receipt;
    const response = await fetch(receipt.url), body = await response.text();
    served.push({ callId: id, previewId: receipt.id, url: receipt.url,
      status: response.status, body, sha256: sha(body), bytes: Buffer.byteLength(body) });
    assert.equal(response.status, 200); assert.equal(body, expected);
    return receipt;
  };
  const upstream = createServer(async (request, response) => {
    try {
      assert.equal(request.url, '/chat/completions');
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString('utf8'), body = JSON.parse(raw);
      const wire: any = { body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) };
      wires.push(wire); const count = requests++;
      let calls: [string, string, object][] = [];
      if (count === 0) calls = [preview('original-preview')];
      else if (count === 1) {
        await fetchPreview('original-preview', original);
        assert(message(body, 'original-preview'));
        calls = [['baseline-play', 'run_browser_playtest', {
          goal: 'Exercise actual Space input for preview version replay', maxSteps: 3,
          maxDurationSeconds: 30, audioSampleSeconds: 0,
          actionRules: [{ when: [{ field: 'presses', op: 'eq', value: 0 }], actionId: 'start' }],
          stopWhen: { all: [{ field: 'presses', op: 'eq', value: 1 }] },
          assertions: [{ field: 'presses', op: 'eq', value: 1 }],
        }]];
      } else if (count === 2) {
        assert(!detail('baseline-play').isError); baseline = value('baseline-play').id;
        assert.equal(local.playtests.get(owner, baseline).inputActions, 1);
        calls = [readHistory('original-history'), ['green-edit', 'edit_file', { path: 'index.html', expectedSha256: sha(original),
          oldText: '#8f2038', newText: '#208f58' }]];
      } else if (count === 3) {
        assert(value('original-history').referenceOnly && value('original-history').acceptance === false);
        assert.equal(await readFile(join(project!.root, 'index.html'), 'utf8'), green);
        check(!message(body, 'original-preview'), 'obsolete original current-preview receipt remains after edit');
        check(!!message(body, 'original-history'), 'explicit historical source reference removed by edit');
        calls = [archived('original-preview-reread', refs['original-preview'])];
      } else if (count === 4) {
        check(!message(body, 'original-preview-reread'), 'archive reread renews obsolete current-preview source');
        calls = [preview('green-preview')];
      } else if (count === 5) {
        await fetchPreview('green-preview', green); assert(message(body, 'green-preview'));
        assert.notEqual(previews['green-preview'].sourceSha256, previews['original-preview'].sourceSha256);
        assert.equal(local.playtests.preview(owner, previews['original-preview'].id).active, false);
        calls = [['private-denied', 'write_file', { path: 'docs/password.md', content: 'fixture-only' }],
          ['directory-only', 'write_file', { path: 'scratch/nested/' + 'x'.repeat(256), content: green }]];
      } else if (count === 6) {
        assert(detail('private-denied').isError);
        check(!!message(body, 'green-preview'), 'denied write retires current preview');
        assert(detail('directory-only').isError);
        assert.deepEqual(await readdir(join(project!.root, 'scratch/nested')), []);
        check(!!message(body, 'green-preview'), 'directory-only effect retires current preview');
        calls = [preview('green-reused')];
      } else if (count === 7) {
        await fetchPreview('green-reused', green);
        assert.equal(previews['green-reused'].id, previews['green-preview'].id);
        assert.equal(previews['green-reused'].sourceSha256, previews['green-preview'].sourceSha256);
        check(!!message(body, 'green-preview') && !!message(body, 'green-reused'), 'fresh reused source receipt unavailable');
        calls = [['blue-edit', 'edit_file', { path: 'index.html', expectedSha256: sha(green),
          oldText: '#208f58', newText: '#20588f' }]];
      } else if (count === 8) {
        assert.equal(await readFile(join(project!.root, 'index.html'), 'utf8'), blue);
        for (const id of ['green-preview', 'green-reused'])
          check(!message(body, id), 'obsolete green current-preview receipt remains: ' + id);
        calls = [archived('reused-preview-reread', refs['green-reused'])];
      } else if (count === 9) {
        check(!message(body, 'reused-preview-reread'), 'reused preview archive refreshes obsolete source');
        calls = [preview('blue-preview')];
      } else if (count === 10) {
        await fetchPreview('blue-preview', blue); assert(message(body, 'blue-preview'));
        calls = [['current-replay', 'run_browser_playtest', {
          replayOf: baseline, expectedSourceSha256: previews['blue-preview'].sourceSha256,
        }], readHistory('historical-after-replay')];
      } else {
        assert.equal(count, 11);
        assert(!detail('current-replay').isError); current = value('current-replay').id;
        const job = local.playtests.get(owner, current);
        assert.equal(job.sourceSha256, previews['blue-preview'].sourceSha256);
        assert.equal(job.inputActions, 1); assert.equal(job.lastObservedState!.presses, 1);
        assert.equal(job.assertions[0].passed, true);
        assert(message(body, 'historical-after-replay'));
        const history = value('historical-after-replay');
        assert.equal(history.text, original); assert.equal(history.sourceRelation, 'different_source');
        assert(history.referenceOnly && history.acceptance === false);
      }
      for (const [, name] of calls) assert(body.tools.some((t: any) => t.function.name === name), name);
      const delta = calls.length ? { role: 'assistant', tool_calls: calls.map(([id, name, args], index) => ({
        index, id, type: 'function', function: { name, arguments: JSON.stringify(args) },
      })) } : { role: 'assistant', content: '当前预览复验完成；历史版本仅作参考，完整游戏复刻尚未证明。' };
      const frame = (v: object, finish: string | null) => 'data: ' + JSON.stringify({
        id: 'explicit-unbilled-preview-source', object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: v, finish_reason: finish }],
      }) + '\n\n';
      const reply = frame(delta, null) + frame({}, calls.length ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      wire.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
      response.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!response.headersSent) response.writeHead(500);
      response.end('Explicit unbilled preview freshness fixture rejected request');
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: root, demo: true, arkKey: 'explicit-unbilled-preview-source',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await createLocalAgent({ dataDir: root, tickMs: 3600000, apiUrl: api.app.listeningOrigin });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'writer', 'playtest']) assert.equal((await api.app.inject({
      method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true },
    })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    const call = async (url: string, payload: object) => {
      const response = await local.app.inject({ method: 'POST', url, headers, payload });
      assert.equal(response.statusCode, 200, response.body); return response.json();
    };
    project = await call('/local/projects', { name: '普通Main预览源码时效', engine: 'Web' });
    await writeFile(join(project!.root, 'index.html'), original);
    session = await call('/local/sessions', { projectId: project!.id });
    const started = await call(`/local/sessions/${session!.id}/runs`, { mode: 'ark', workMode: 'act',
      prompt: '打开现有游戏预览，实际试玩。修改画面后刷新预览并用原输入配方复验，保留历史源码供比较。' });
    const deadline = Date.now() + 115000;
    while (Date.now() < deadline && !errors.length &&
      local.store.get<Run>('run', started.id, owner)?.status === 'running') await delay(20);
    run = local.store.get<Run>('run', started.id, owner)!;
    assert.deepEqual(errors, []); assert.equal(run.status, 'completed', JSON.stringify(run));
    assert.equal(requests, 12); assert.equal(served.length, 4);
    assert.equal(local.store.list<PlaytestJob>('playtest', owner).length, 2);
    assert.equal(local.store.list('agent-goal', owner).length, 0);
    assert.equal(api.store.list('generation', owner).length, 0);
    assert.equal(api.store.list('perception-job', owner).length, 0);
    assert.equal(await readFile(join(project!.root, 'index.html'), 'utf8'), blue);
    assert.deepEqual(await sources(), sourceAtStart);
    assert.deepEqual(violations, []); passed = true;
  } finally {
    const evidence = {
      protocol: 'preview-source-freshness-main-v1', root, passed, ownerId: owner, project, session, run,
      requests: wires, gatewayRequests: gatewayWires, served, refs, previews, baseline, current,
      errors, violations, paidCalls: 0, fullGoalComplete: false, grantsAcceptance: false,
      sourceAtStart, sourceAtEnd: await sources(), original, green, blue,
      playtests: local.store.list('playtest', owner), storedPreviews: local.store.list('game-preview', owner),
      tools: local.store.list('tool-detail', owner),
    };
    await local.app.close(); await api.app.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
    console.log('Preview source freshness evidence: ' + join(root, 'evidence.json'));
  }
});
