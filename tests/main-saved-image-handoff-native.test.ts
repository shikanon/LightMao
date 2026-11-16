import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { PerceptionJob } from '../packages/shared/perception.ts';
import type { PlaytestJob, Project, Run, SessionView, ToolDetail } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const original = `<!doctype html><meta charset="utf-8"><title>Saved image handoff fixture</title>
<canvas width="960" height="540"></canvas><script type="application/json" data-lightmao-playtest></script>
<script>
let presses=0;
const noise=new ImageData(960,400);let seed=9;
for(let i=0;i<noise.data.length;i++){seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;noise.data[i]=i%4===3?255:seed&255;}
function paint(){
const ctx=document.querySelector('canvas').getContext('2d');
ctx.fillStyle='#8f2038';ctx.fillRect(0,0,960,540);
ctx.putImageData(noise,0,140);
ctx.fillStyle='#ffffff';ctx.fillRect(10,10,20+presses*100,20);
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({
state:{presses,phase:presses?'done':'ready'},actions:presses?[]:[{id:'start',label:'Start',key:'SPACE',holdMs:20}]});
}
addEventListener('keydown',event=>{if(event.code==='Space'&&!event.repeat){presses++;paint();}});
paint();
</script>`;
const repaired = original.replace('#8f2038', '#208f58');
const monitored = [
  'apps/agent/server.ts', 'apps/agent/main-progress-context.ts', 'apps/agent/perception-tools.ts',
  'apps/agent/reference-media.ts', 'apps/agent/playtests.ts', 'apps/agent/tool-context.ts',
  'apps/agent/saved-image-capture.ts',
  'dist/runtime/file-worker.cjs', 'apps/desktop/playtest-worker.cjs',
  'tests/main-saved-image-handoff-native.test.ts',
];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));

test('ordinary Goal Main retains genuine final, stop and target vision facts across source repair and input replay', {
  skip: process.platform !== 'darwin', timeout: 180000,
}, async () => {
  const root = await realpath(await mkdtemp('/tmp/lm-main-saved-image-handoff-'));
  const wires: any[] = [], apiWires: any[] = [], reports: any[] = [];
  const errors: string[] = [], violations: string[] = [], originals: Record<string, string> = {};
  const sourceAtStart = await sources();
  let owner = '', phase = 1, turns = 0, baseline = '', current = '', passed = false;
  let project: Project | undefined, session: SessionView | undefined;
  let local: Awaited<ReturnType<typeof createLocalAgent>>;
  const runs: Run[] = [];
  const detail = (id: string) => local.store.list<ToolDetail>('tool-detail', owner).find(d => d.toolCallId === id)!;
  const value = (id: string) => JSON.parse(text(JSON.parse(
    local.store.get<any>('tool-payload', detail(id).id, owner)!.text).result.content));
  const check = (condition: boolean, label: string) => { if (!condition) violations.push(label); };
  const imageCalls = (prefix: string, playtestId: string): [string, string, object][] => [
    [prefix + '-stop', 'inspect_playtest_capture', { playtestId, captureId: 'stop' }],
    [prefix + '-target', 'inspect_playtest_capture', { playtestId, captureKind: 'image', captureId: 'target:done' }],
    [prefix + '-final', 'inspect_playtest_capture', { playtestId }],
  ];
  const getCalls = (): [string, string, object][] => ['stop', 'final'].map(kind =>
    ['original-get-' + phase + '-' + kind, 'get_perception_result', { jobId: originals[kind] }]);
  const upstream = createServer(async (request, response) => {
    try {
      assert.equal(request.url, '/chat/completions');
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString('utf8'), body = JSON.parse(raw);
      const image = body.messages?.some((m: any) => Array.isArray(m.content) &&
        m.content.some((p: any) => p.type === 'image_url'));
      const report = body.messages?.some((m: any) => m.role === 'system' &&
        text(m.content).includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1'));
      const wire: any = { kind: image ? 'vision' : report ? 'report' : body.stream ? 'main' : 'review',
        phase, body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) };
      wires.push(wire);
      const finishJson = (content: object) => {
        const reply = JSON.stringify({ choices: [{ message: {
          role: 'assistant', content: JSON.stringify(content),
        }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } });
        wire.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
        response.writeHead(200, { 'content-type': 'application/json' }).end(reply);
      };
      if (image) {
        assert.notEqual(body.stream, true);
        finishJson({ summary: 'Only the transmitted still image is in this explicit loopback fixture.',
          observations: [{ evidenceId: 'actual-frame', text: 'One supplied still image; game fidelity is unverified.', confidence: 1 }],
          unknowns: ['Real model understanding, full game, continuous animation and audio remain unverified.'] });
        return;
      }
      if (body.stream === false) {
        finishJson({ action: 'continue', summary: '继续当前源码的独立图像交接检查；完整目标未通过。',
          newAttempts: [{ hypothesis: '已保存图像观察可沿原始来源传递到报告。',
            steps: ['核对当前源码与原始图像回执。'], successSignal: '同阶段图像事实到达原生报告。' }],
          completionAssessment: { status: 'not_ready', explanation: '完整游戏未验收。', missingEvidence: ['完整游戏'] } });
        return;
      }
      assert.equal(body.stream, true);
      let calls: [string, string, object][] = [];
      if (report) {
        assert.equal(body.tools?.length ?? 0, 0);
        const receipt = body.messages.map((m: any) => {
          try { return JSON.parse(text(m.content)); } catch { return undefined; }
        }).find((v: any) => v?.protocol === 'LIGHTMAO_MAIN_PROGRESS_RECEIPT_V1');
        assert(receipt); reports.push({ phase, receipt });
        const ops = receipt.receipt.operations;
        const expected = phase === 1
          ? ['original-stop', 'original-target', 'original-final']
          : ['current-stop', 'current-target', 'current-final', 'original-get-2-stop', 'original-get-2-final'];
        for (const callId of expected) {
          const d = detail(callId), op = ops.find((o: any) => o.ref === d.id || o.archiveRef === d.id ||
            o.toolCallId === callId);
          const fact = op?.visualObservation;
          check(!!fact, 'missing native image report fact: ' + callId);
          if (fact) {
            check(fact.jobId === (callId.startsWith('original-get') ? value(callId).id : value(callId).observation.id),
              'wrong native job: ' + callId);
            check(fact.sourceRelation === (callId.startsWith('original-get') ? 'different_source' : 'matches_current'),
              'wrong source relationship: ' + callId);
            check(fact.grantsAcceptance === false && fact.visualScore === undefined, 'image promoted into score: ' + callId);
          }
        }
        if (phase === 1) {
          for (const kind of ['stop', 'final']) originals[kind] = value('original-' + kind).observation.id;
          assert.equal(value('original-target').observation.id, originals.stop);
        } else {
          for (const kind of ['stop', 'target', 'final']) {
            assert(!detail('current-' + kind).isError);
            assert.equal(value('current-' + kind).observation.status, 'completed');
          }
        }
      } else {
        const turn = ++turns;
        if (phase === 1 && turn === 1) calls = [['load-images', 'load_capabilities', { groups: ['game', 'perception'] }]];
        else if (phase === 1 && turn === 2) calls = [['baseline-play', 'run_browser_playtest', {
          goal: 'Observe saved still output after a real Space key input', maxSteps: 3, maxDurationSeconds: 30,
          audioSampleSeconds: 0,
          actionRules: [{ when: [{ field: 'presses', op: 'eq', value: 0 }], actionId: 'start' }],
          captureTargets: [{ id: 'done', all: [{ field: 'presses', op: 'eq', value: 1 }] }],
          stopWhen: { all: [{ field: 'presses', op: 'eq', value: 1 }] },
          assertions: [{ field: 'presses', op: 'eq', value: 1 }],
        }]];
        else if (phase === 1 && turn === 3) {
          assert(!detail('baseline-play').isError); baseline = value('baseline-play').id;
          assert.equal(local.playtests.get(owner, baseline).inputActions, 1);
          calls = imageCalls('original', baseline);
        } else if (phase === 1 && turn === 4) {
          for (const kind of ['stop', 'target', 'final']) {
            assert(!detail('original-' + kind).isError);
            assert.equal(value('original-' + kind).observation.status, 'completed');
          }
          for (const kind of ['stop', 'final']) originals[kind] = value('original-' + kind).observation.id;
          calls = getCalls();
        } else if (phase === 2 && turn === 1) calls = [
          ['repair-read', 'read_file', { path: 'index.html' }],
          ['reload-images', 'load_capabilities', { groups: ['game', 'perception'] }],
        ];
        else if (phase === 2 && turn === 2) calls = [
          ['repair', 'edit_file', { path: 'index.html',
            expectedSha256: sha(original), oldText: '#8f2038', newText: '#208f58' }],
          ['current-preview', 'start_game_preview', {}],
        ];
        else if (phase === 2 && turn === 3) {
          assert(!detail('repair').isError);
          calls = [['current-play', 'run_browser_playtest', {
            replayOf: baseline, expectedSourceSha256: value('current-preview').sourceSha256,
          }]];
        } else if (phase === 2 && turn === 4) {
          assert(!detail('current-play').isError); current = value('current-play').id;
          const job = local.playtests.get(owner, current);
          assert.equal(job.inputActions, 1); assert.equal(job.assertions[0].passed, true);
          assert.notEqual(job.sourceSha256, local.playtests.get(owner, baseline).sourceSha256);
          calls = [...getCalls(), ...imageCalls('current', current)];
        } else assert.fail('Unexpected Main turn ' + phase + ':' + turn);
        for (const [, name] of calls) assert(body.tools.some((t: any) => t.function.name === name), name);
      }
      const delta = report ? { role: 'assistant', content: JSON.stringify({
        summary: '已检查实际保存图像与原任务来源。完整游戏和真实模型保真仍未验收。',
      }) } : { role: 'assistant', tool_calls: calls.map(([id, name, args], index) => ({
        index, id, type: 'function', function: { name, arguments: JSON.stringify(args) },
      })) };
      const frame = (v: object, finish: string | null) => 'data: ' + JSON.stringify({
        id: 'explicit-unbilled-main-image', choices: [{ index: 0, delta: v, finish_reason: finish }],
        ...(finish ? { usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 } } : {}),
      }) + '\n\n';
      const reply = frame(delta, null) + frame({}, report ? 'stop' : 'tool_calls') + 'data: [DONE]\n\n';
      wire.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
      response.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!response.headersSent) response.writeHead(500);
      response.end('Explicit unbilled image handoff fixture rejected request');
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: root, demo: true, arkKey: 'explicit-unbilled-main-image',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  api.app.addHook('onSend', async (req, _reply, payload) => {
    if (/^\/api\/perception(?:\/|$)/u.test(req.url)) apiWires.push({
      method: req.method, url: req.url, request: req.body, status: _reply.statusCode,
      response: typeof payload === 'string' ? payload : String(payload),
    });
    return payload;
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await createLocalAgent({ dataDir: root, tickMs: 3600000, apiUrl: api.app.listeningOrigin });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'writer', 'playtest', 'perception']) assert.equal((await api.app.inject({
      method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true },
    })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    const call = async (url: string, payload: object) => {
      const response = await local.app.inject({ method: 'POST', url, headers, payload });
      assert.equal(response.statusCode, 200, response.body); return response.json();
    };
    const until = async (check: () => boolean) => {
      const deadline = Date.now() + 60000;
      while (!check() && !errors.length && Date.now() < deadline) await delay(20);
      assert.deepEqual(errors, []); assert(check(), 'Native Goal boundary did not finish');
    };
    project = await call('/local/projects', { name: '普通Main保存图像交接', engine: 'Web' });
    await writeFile(join(project!.root, 'index.html'), original);
    session = await call('/local/sessions', { projectId: project!.id });
    const started = await call(`/local/sessions/${session!.id}/runs`, {
      mode: 'ark', workMode: 'goal',
      prompt: '检查现有交互页面的保存图像观察与报告交接，实际输入一次Space后查看停点、命名帧和最后图像。下一轮修改背景后沿原配方复验并回读原观察；原观察只用于诊断。',
      goalOptions: { evidencePolicy: 'playtest', visualMinScore: 90 },
    });
    await until(() => local.store.get<Run>('run', started.id, owner)?.status !== 'running');
    runs.push(local.store.get<Run>('run', started.id, owner)!);
    assert.equal(reports.length, 1);
    await local.tick();
    await until(() => local.workflows.goal(owner, session!.id)?.status === 'active');
    phase = 2; turns = 0;
    const continued = await call(`/local/sessions/${session!.id}/runs`, {
      mode: 'ark', workMode: 'goal',
      prompt: '继续',
    });
    assert.equal(continued.goalId, started.goalId);
    await until(() => local.store.get<Run>('run', continued.id, owner)?.status !== 'running');
    runs.push(local.store.get<Run>('run', continued.id, owner)!);
    assert.equal(reports.length, 2);
    assert.equal(api.store.list<PerceptionJob>('perception-job', owner).length, 4);
    assert.equal(wires.filter(w => w.kind === 'vision').length, 4);
    const intents = local.store.list<any>('image-observation-intent', owner);
    assert(intents.some(i => i.transport.original.bytes !== i.transport.encoded.bytes),
      'Actual oversized native PNG must exercise original/encoded byte separation');
    assert.equal(api.store.list('generation', owner).length, 0);
    assert.notEqual(local.workflows.goal(owner, session!.id)?.status, 'completed');
    assert.equal(await readFile(join(project!.root, 'index.html'), 'utf8'), repaired);
    assert.deepEqual(await sources(), sourceAtStart);
    assert.deepEqual(violations, []); passed = true;
  } finally {
    const evidence = {
      protocol: 'main-saved-image-handoff-native-v1', root, ownerId: owner, passed,
      project, session, runs, baseline, current, originals, reports, wires, gatewayWires, apiWires,
      errors, violations, original, repaired, sourceAtStart, sourceAtEnd: await sources(),
      playtests: local.store.list('playtest', owner), tools: local.store.list('tool-detail', owner),
      jobs: api.store.list('perception-job', owner), intents: local.store.list('image-observation-intent', owner),
      paidCalls: 0, fullGoalComplete: false, grantsAcceptance: false,
    };
    await local.app.close(); await api.app.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
    console.log('Main saved image handoff evidence: ' + join(root, 'evidence.json'));
  }
});
