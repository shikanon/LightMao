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
import type { PlaytestJob, Project, Run, SessionView, ToolDetail } from '../packages/shared/types.ts';

const godot = resolve('.lightmao/tools/godot/4.7.2/Godot.app');
let godotAvailable = process.platform === 'darwin';
try { await access(godot); } catch { godotAvailable = false; }
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const nativeSource = `extends Node2D
var presses := 0
var score := 0
func _input(event):
\tif event is InputEventKey and event.pressed and not event.echo:
\t\tpresses += 1
\t\tscore += 0
func lightmao_observe():
\treturn {"presses": presses, "score": score}
func lightmao_actions():
\treturn [] if presses else [{"id":"start","label":"Start","key":"SPACE","frames":2}]
`;
const webSource = `<!doctype html><meta charset="utf-8"><title>Actual source repair fixture</title>
<canvas width="320" height="240"></canvas><script type="application/json" data-lightmao-playtest></script>
<script>
let presses=0,score=0;
function publish(){
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({
state:{presses,score},actions:presses?[]:[{id:'start',label:'Start',key:'SPACE',holdMs:20}]});
const ctx=document.querySelector('canvas').getContext('2d');
ctx.fillStyle=score?'#208f58':'#8f2038';ctx.fillRect(0,0,320,240);
}
addEventListener('keydown',event=>{if(event.code==='Space'&&!event.repeat){presses++;score += 0;publish();}});
publish();
</script>`;
const sources = () => Promise.all([
  'apps/agent/server.ts', 'apps/agent/tool-context.ts', 'apps/agent/playtest-tools.ts',
  'apps/agent/playtest-diagnostic-source.ts', 'packages/shared/types.ts',
  'apps/agent/playtests.ts', 'apps/agent/browser-driver.ts', 'apps/agent/source-mutation.ts',
  'apps/agent/isolation.ts', 'dist/runtime/file-worker.cjs', 'apps/desktop/playtest-worker.cjs',
  'dist/agent/engine-worker.js', 'tests/playtest-diagnostic-freshness-main-native.test.ts',
].map(async path => ({ path, sha256: sha(await readFile(path)) })));

for (const engine of ['Web', 'Godot'] as const) test(
  `ordinary native ${engine} Main retires obsolete playtest diagnostics while retaining explicit historical recipes`, {
  skip: process.platform !== 'darwin' || (engine === 'Godot' && !godotAvailable), timeout: 150000,
}, async () => {
  const root = await realpath(await mkdtemp(`/tmp/lm-playtest-diagnostic-freshness-main-${engine}-`));
  const wires: any[] = [], decisions: any[] = [], errors: string[] = [], violations: string[] = [];
  const sourceAtStart = await sources(), bad = engine === 'Godot' ? nativeSource : webSource;
  const good = bad.replace('score += 0', 'score += 1'), entry = engine === 'Godot' ? 'main.gd' : 'index.html';
  let passed = false, owner = '', requests = 0;
  let project: Project | undefined, session: SessionView | undefined, run: Run | undefined;
  let local: Awaited<ReturnType<typeof createLocalAgent>>;
  const refs: Record<string, string> = {}, jobIds: Record<string, string> = {};
  const message = (body: any, id: string) => body.messages.find((m: any) =>
    m.role === 'tool' && m.tool_call_id === id);
  const check = (condition: boolean, label: string) => { if (!condition) violations.push(label); };
  const detail = (id: string) => local.store.list<ToolDetail>('tool-detail', owner).find(d => d.toolCallId === id)!;
  const remember = (id: string, key: string) => {
    refs[key] = detail(id).id;
    const p = JSON.parse(local.store.get<any>('tool-payload', refs[key], owner)!.text);
    jobIds[key] = JSON.parse(text(p.result.content)).id;
  };
  const upstream = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString('utf8'), body = JSON.parse(raw);
      const wire: any = { body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) };
      if (request.url === '/api/v1/systemone') {
        assert.equal(engine, 'Godot');
        decisions.push(wire);
        const answers = Object.fromEntries(Object.entries(body.questions).map(([id, q]: [string, any]) => {
          const keys = Object.keys(q.criteria), choice = id === 'operation' ? 'PRESS_KEY' : keys[0];
          return [id, { type: 'choice', choice, confidence: 1,
            probabilities: Object.fromEntries(keys.map(k => [k, k === choice ? 1 : 0])) }];
        }));
        const reply = JSON.stringify({ model: 'explicit-unbilled-decision', answers });
        wire.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
        response.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
      }
      assert.equal(request.url, '/chat/completions');
      wires.push(wire);
      const count = requests++;
      let calls: [string, string, object][] = [];
      const play = (id: string): [string, string, object] =>
        [id, engine === 'Godot' ? 'run_godot_playtest' : 'run_browser_playtest', {
          goal: 'Exercise one actual Space input and verify score after the source repair',
          maxSteps: 3, maxDurationSeconds: 30,
          stopWhen: { all: [{ field: 'presses', op: 'eq', value: 1 }] },
          assertions: [{ field: 'score', op: 'eq', value: 1 }],
          ...(engine === 'Web' ? { audioSampleSeconds: 0,
            actionRules: [{ when: [{ field: 'presses', op: 'eq', value: 0 }], actionId: 'start' }] } : {}),
        }];
      const archive = (id: string, ref: string): [string, string, object] =>
        [id, 'read_tool_result', { ref, view: 'result', offset: 0, limit: 4000 }];
      const log = (id: string, key: string): [string, string, object] =>
        [id, 'read_playtest_log', { jobId: jobIds[key] }];
      if (count === 0) calls = [play('failed-original')];
      else if (count === 1) {
        assert(detail('failed-original').isError); remember('failed-original', 'failed');
        assert.equal(local.playtests.get(owner, jobIds.failed).assertions[0].observed, 0);
        calls = [log('failed-log', 'failed'), archive('failed-archive-before', refs.failed)];
      } else if (count === 2) {
        assert(message(body, 'failed-original') && message(body, 'failed-log') && message(body, 'failed-archive-before'));
        refs.failedLog = detail('failed-log').id;
        calls = [['repair', 'edit_file', { path: entry, expectedSha256: sha(bad),
          oldText: 'score += 0', newText: 'score += 1' }]];
      } else if (count === 3) {
        assert.equal(await readFile(join(project!.root, entry), 'utf8'), good);
        for (const id of ['failed-original', 'failed-log', 'failed-archive-before'])
          check(!message(body, id), 'old failed diagnostic remains after repair: ' + id);
        calls = [archive('failed-archive-after', refs.failed), log('failed-log-after', 'failed')];
      } else if (count === 4) {
        check(!message(body, 'failed-archive-after'), 'archive reread refreshes old failed diagnostic');
        check(!message(body, 'failed-log-after'), 'late log refreshes old failed source snapshot');
        calls = [play('successful-current')];
      } else if (count === 5) {
        assert(!detail('successful-current').isError); remember('successful-current', 'success');
        assert.equal(local.playtests.get(owner, jobIds.success).assertions[0].observed, 1);
        calls = [['rejected-write', 'write_file', { path: 'docs/password.md', content: 'fixture-only' }]];
      } else if (count === 6) {
        assert(detail('rejected-write').isError);
        check(!!message(body, 'successful-current'), 'rejected write retires unchanged successful diagnostic');
        calls = [['directory-only', 'write_file', { path: 'scratch/nested/' + 'x'.repeat(256) + '.txt', content: good }]];
      } else if (count === 7) {
        assert(detail('directory-only').isError); assert.deepEqual(await readdir(join(project!.root, 'scratch/nested')), []);
        check(!!message(body, 'successful-current'), 'directory-only mutation retires unchanged successful diagnostic');
        calls = [log('success-log', 'success')];
      } else if (count === 8) {
        assert(message(body, 'success-log')); refs.successLog = detail('success-log').id;
        calls = [['success-recipe', 'read_playtest_log', { jobId: jobIds.success, view: 'recipe' }]];
      } else if (count === 9) {
        assert(!detail('success-recipe').isError); assert(message(body, 'success-recipe'));
        calls = [['break-again', 'edit_file', { path: entry, expectedSha256: sha(good),
          oldText: 'score += 1', newText: 'score += 0' }], archive('success-archive-after', refs.success)];
      } else if (count === 10) {
        assert.equal(await readFile(join(project!.root, entry), 'utf8'), bad);
        for (const id of ['successful-current', 'success-log', 'success-archive-after'])
          check(!message(body, id), 'old successful diagnostic remains after corruption: ' + id);
        check(!!message(body, 'success-recipe'), 'explicit historical input recipe lost after source change');
        calls = [play('failed-current')];
      } else {
        assert.equal(count, 11);
        assert(detail('failed-current').isError);
        assert(message(body, 'failed-current'));
        check(!!message(body, 'success-recipe'), 'historical recipe unavailable beside current failure');
      }
      for (const [, name] of calls) assert(body.tools.some((t: any) => t.function.name === name), name);
      const delta = calls.length ? { role: 'assistant', tool_calls: calls.map(([id, name, args], index) => ({
        index, id, type: 'function', function: { name, arguments: JSON.stringify(args) },
      })) } : { role: 'assistant', content: '当前源码的实际输入仍未通过原断言；完整复刻尚未证明。' };
      const frame = (value: object, finish: string | null) => 'data: ' + JSON.stringify({
        id: 'explicit-unbilled-playtest-diagnostic-freshness', object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: value, finish_reason: finish }],
      }) + '\n\n';
      const reply = frame(delta, null) + frame({}, calls.length ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      wire.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
      response.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!response.headersSent) response.writeHead(500);
      response.end('Explicit unbilled playtest freshness fixture rejected request');
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: root, demo: true, arkKey: 'explicit-unbilled-playtest-diagnostic',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await createLocalAgent({ dataDir: root, tickMs: 3600000, apiUrl: api.app.listeningOrigin, godotPath: godot });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'writer', 'playtest', ...(engine === 'Godot' ? ['godot'] : [])]) assert.equal((await api.app.inject({
      method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true },
    })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    const call = async (url: string, payload: object) => {
      const response = await local.app.inject({ method: 'POST', url, headers, payload });
      assert.equal(response.statusCode, 200, response.body); return response.json();
    };
    project = await call('/local/projects', { name: '普通Main实际试玩诊断时效', engine });
    await writeFile(join(project!.root, entry), bad);
    if (engine === 'Godot') {
      await writeFile(join(project!.root, 'project.godot'),
        '[application]\nconfig/name="Diagnostic source fixture"\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n');
      await writeFile(join(project!.root, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="ActualInput" type="Node2D"]\nscript = ExtResource("1")\n');
      const grant = await local.engines.prepare(owner, project!.id);
      await local.engines.confirm(owner, project!.id, grant.grantId);
    }
    session = await call('/local/sessions', { projectId: project!.id });
    const started = await call(`/local/sessions/${session!.id}/runs`,
      { mode: 'ark', workMode: 'act', prompt: `使用${engine === 'Godot' ? 'Godot' : '浏览器'}试玩现有游戏，检查实际输入，修复源码后复验并保留原失败和输入配方。` });
    const deadline = Date.now() + 115000;
    while (Date.now() < deadline && !errors.length &&
      local.store.get<Run>('run', started.id, owner)?.status === 'running') await delay(20);
    run = local.store.get<Run>('run', started.id, owner)!;
    assert.deepEqual(errors, []); assert.equal(run.status, 'completed', JSON.stringify(run));
    assert.equal(requests, 12);
    const jobs = local.store.list<PlaytestJob>('playtest', owner);
    assert.equal(jobs.length, 3);
    for (const [id, score, status] of [['failed-original', 0, 'failed'],
      ['successful-current', 1, 'passed'], ['failed-current', 0, 'failed']] as const) {
      const p = JSON.parse(local.store.get<any>('tool-payload', detail(id).id, owner)!.text);
      const value = JSON.parse(text(p.result.content)), job = local.playtests.get(owner, value.id);
      assert.equal(job.status, status); assert.equal(job.inputActions, 1);
      assert.equal(job.lastObservedState!.presses, 1); assert.equal(job.assertions[0].observed, score);
      assert.equal(job.sourceSha256, value.sourceSha256);
    }
    assert.equal(decisions.length, engine === 'Godot' ? 3 : 0);
    assert.equal(local.store.list('agent-goal', owner).length, 0);
    assert.equal(api.store.list('generation', owner).length, 0);
    assert.equal(api.store.list('perception-job', owner).length, 0);
    assert.equal(await readFile(join(project!.root, entry), 'utf8'), bad);
    assert.deepEqual(await sources(), sourceAtStart);
    assert.deepEqual(violations, []); passed = true;
  } finally {
    const evidence = {
      protocol: 'playtest-diagnostic-freshness-main-v1', engine, root, passed, ownerId: owner,
      project, session, run, requests: wires, decisions, gatewayRequests: gatewayWires,
      refs, jobIds, errors, violations, paidCalls: 0, fullGoalComplete: false, grantsAcceptance: false,
      sourceAtStart, sourceAtEnd: await sources(), sourceEntry: entry, badSource: bad, goodSource: good,
      playtests: local.store.list('playtest', owner), previews: local.store.list('game-preview', owner),
      jobs: local.store.list('engine-job', owner), tools: local.store.list('tool-detail', owner),
    };
    await local.app.close(); await api.app.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
    console.log('Playtest diagnostic freshness evidence: ' + join(root, 'evidence.json'));
  }
});
