import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { detectFfmpeg } from '../apps/agent/media-runtime.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Project, Run, SessionView } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const source = `<!doctype html><meta charset="utf-8"><title>Wire image decision fixture</title>
<canvas width="320" height="180"></canvas><script type="application/json" data-lightmao-playtest></script>
<script>
let presses=0;
function paint(){
const ctx=document.querySelector('canvas').getContext('2d');
ctx.fillStyle='#8f2038';ctx.fillRect(0,0,320,180);
ctx.fillStyle='#ffffff';ctx.fillRect(8,8,20+presses*40,20);
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({
state:{presses,phase:presses?'done':'ready'},actions:presses?[]:[{id:'start',label:'Start',key:'SPACE',holdMs:20}]});
}
addEventListener('keydown',event=>{if(event.code==='Space'&&!event.repeat){presses++;paint();}});
paint();
</script>`;
const monitored = [
  'apps/agent/server.ts', 'apps/agent/tool-context.ts', 'apps/agent/perception-tools.ts',
  'apps/agent/reference-media.ts', 'apps/agent/main-progress-context.ts',
  'apps/agent/saved-image-capture.ts', 'apps/desktop/playtest-worker.cjs',
  'apps/agent/saved-image-observation-context.ts',
  'dist/runtime/file-worker.cjs', 'tests/main-image-decision-native.test.ts',
];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));

/** These selectors only see the actual model request. Never query Store,
 * captured API traffic or saved jobs to choose Main tool arguments. */
function toolText(body: any, id: string) {
  const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === id);
  assert(m, 'Main did not receive ' + id); return text(m.content);
}
function valueInWire(s: string, predicate: (v: any) => boolean): any {
  for (let at = s.indexOf('{'); at >= 0; at = s.indexOf('{', at + 1)) {
    for (const end of [s.length, s.indexOf('\n详情引用', at)]) {
      if (end < 0) continue;
      try { const v = JSON.parse(s.slice(at, end)); if (predicate(v)) return v; } catch {}
    }
  }
  assert.fail('Required JSON was not present in actual Main wire');
}

test('ordinary Main recovers saved vision only from its wire and repairs from the recovered observation', {
  skip: process.platform !== 'darwin', timeout: 180000,
}, async () => {
  const root = await realpath(await mkdtemp('/tmp/lm-main-image-decision-'));
  const decoder = await detectFfmpeg(); assert(decoder);
  const wires: any[] = [], apiWires: any[] = [], decisions: any[] = [], reports: any[] = [];
  const errors: string[] = [], sourceAtStart = await sources();
  let owner = '', phase = 1, turns = 0, baseline = '', current = '', passed = false;
  const originalJobs: Record<string, string> = {};
  const recovered: Record<string, any> = {};
  const archiveReads: any[] = [], initialObservations: any[] = [];
  let fileSha = '', oldText = '', newText = '';
  let project: Project | undefined, session: SessionView | undefined;
  let local: Awaited<ReturnType<typeof createLocalAgent>>;
  const runs: Run[] = [];
  const upstream = createServer(async (request, response) => {
    try {
      assert.equal(request.url, '/chat/completions');
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString('utf8'), body = JSON.parse(raw);
      const images = body.messages.flatMap((m: any) => Array.isArray(m.content)
        ? m.content.filter((p: any) => p.type === 'image_url') : []);
      const report = body.messages.some((m: any) => m.role === 'system' &&
        text(m.content).includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1'));
      const wire: any = { kind: images.length ? 'vision' : report ? 'report' : body.stream ? 'main' : 'review',
        phase, body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) };
      wires.push(wire);
      const finishJson = (content: object) => {
        const reply = JSON.stringify({ choices: [{ message: { role: 'assistant',
          content: JSON.stringify(content) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } });
        wire.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
        response.writeHead(200, { 'content-type': 'application/json' }).end(reply);
      };
      if (images.length) {
        assert.equal(images.length, 1); assert.equal(body.stream, false);
        const bytes = Buffer.from(images[0].image_url.url.split(',')[1], 'base64');
        const decoded = spawnSync(decoder.path, ['-v', 'error', '-i', 'pipe:0',
          '-vf', 'scale=64:64', '-frames:v', '1',
          '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { input: bytes, timeout: 10000 });
        assert.equal(decoded.status, 0, decoded.stderr.toString());
        assert.equal(decoded.stdout.length, 64 * 64 * 3);
        let red = 0, green = 0;
        for (let i = 0; i < decoded.stdout.length; i += 3) {
          const r = decoded.stdout[i], g = decoded.stdout[i + 1];
          if (r > g + 30) red++;
          if (g > r + 30) green++;
        }
        const color = red > green && red > 16 ? 'red' : green > red && green > 16 ? 'green' : 'unknown';
        assert.notEqual(color, 'unknown');
        wire.pixelProbe = { encodedSha256: sha(bytes), redPixels: red, greenPixels: green, color };
        finishJson({
          summary: 'Explicit unbilled deterministic pixel-probe fixture. '.repeat(20),
          observations: [{ evidenceId: 'actual-frame', text: 'fixture-visible-background=' + color, confidence: 1 }],
          unknowns: ['Only a still was inspected; real-model decisions, continuous motion and all audio remain unverified.'],
        });
        return;
      }
      if (body.stream === false) {
        finishJson({ action: 'continue', summary: '继续图像事实驱动的修复验证；完整目标未通过。',
          newAttempts: [{ hypothesis: 'Main可从实际回执恢复已保存观察并修复。',
            steps: ['从当前模型输入选择原始归档，再对当前源码复验。'], successSignal: '实际观察进入修复决策。' }],
          completionAssessment: { status: 'not_ready', explanation: '完整游戏未验收。', missingEvidence: ['完整游戏'] } });
        return;
      }
      assert.equal(body.stream, true);
      let calls: [string, string, object][] = [];
      const turn = report ? turns : ++turns;
      const decision: any = { phase, turn, wireSha256: wire.sha256, inputs: [] };
      if (report) {
        assert.equal(body.tools?.length ?? 0, 0);
        const receipt = body.messages.map((m: any) => {
          try { return JSON.parse(text(m.content)); } catch { return undefined; }
        }).find((v: any) => v?.protocol === 'LIGHTMAO_MAIN_PROGRESS_RECEIPT_V1');
        assert(receipt); reports.push({ phase, receipt });
        if (phase === 2) for (const kind of ['stop', 'target', 'final']) {
          const fact = receipt.receipt.operations.map((o: any) => o.visualObservation).find((f: any) =>
            f?.capture?.playtestId === current &&
            (kind === 'final' ? f.capture.id === 'final' :
              f.capture.requestedSelector === (kind === 'stop' ? 'stop' : 'target:done')));
          assert(fact, 'Missing new-source report observation ' + kind);
          assert.equal(fact.sourceRelation, 'matches_current'); assert.equal(fact.grantsAcceptance, false);
        }
      } else if (phase === 1 && turn === 1) {
        calls = [['load-images', 'load_capabilities', { groups: ['game', 'perception'] }]];
      } else if (phase === 1 && turn === 2) {
        calls = [['baseline-play', 'run_browser_playtest', {
          goal: 'Observe background after actual Space input', maxSteps: 3, maxDurationSeconds: 30,
          audioSampleSeconds: 0,
          actionRules: [{ when: [{ field: 'presses', op: 'eq', value: 0 }], actionId: 'start' }],
          captureTargets: [{ id: 'done', all: [{ field: 'presses', op: 'eq', value: 1 }] }],
          stopWhen: { all: [{ field: 'presses', op: 'eq', value: 1 }] },
          assertions: [{ field: 'presses', op: 'eq', value: 1 }],
        }]];
      } else if (phase === 1 && turn === 3) {
        const s = toolText(body, 'baseline-play');
        baseline = s.match(/([a-f0-9-]{36}) · passed · 版本 [a-f0-9]{64}/u)?.[1]!;
        assert(baseline); decision.inputs.push({ callId: 'baseline-play', playtestId: baseline });
        calls = [['original-stop', 'inspect_playtest_capture', { playtestId: baseline, captureId: 'stop' }],
          ['original-target', 'inspect_playtest_capture', { playtestId: baseline, captureId: 'target:done' }],
          ['original-final', 'inspect_playtest_capture', { playtestId: baseline }]];
      } else if (phase === 1 && turn === 4) {
        for (const kind of ['stop', 'target', 'final']) {
          const s = toolText(body, 'original-' + kind);
          const ref = s.match(/详情引用 ([a-f0-9]{64})/u)?.[1]; assert(ref);
          let initial: any;
          try { initial = valueInWire(s, v => v.playtestId === baseline && v.observation?.id); } catch {}
          initialObservations.push({ kind, hasJob: !!initial, ref, wireSha256: wire.sha256 });
          if (initial) recovered[kind] = { ...initial, fromInitial: true };
          else archiveReads.push({ kind, ref, wireSha256: wire.sha256 });
          decision.inputs.push({ callId: 'original-' + kind, ref });
        }
        // The fourth action reaches the native report boundary. The next
        // ordinary Main round reads any original observation still needed.
        calls = [['read-original-source', 'read_file', { path: 'index.html', limit: 4000 }]];
      } else if (phase === 2 && turn === 1) {
        calls = [...archiveReads.map((r): [string, string, object] =>
          ['recover-' + r.kind, 'read_tool_result', { ref: r.ref, view: 'result', limit: 4000 }]),
          ['repair-read', 'read_file', { path: 'index.html', limit: 4000 }],
          ['reload-images', 'load_capabilities', { groups: ['game', 'perception'] }]];
        decision.inputs.push(...archiveReads.map(r => ({ callId: 'original-' + r.kind, ref: r.ref })));
      } else if (phase === 2 && turn === 2) {
        for (const kind of ['stop', 'target', 'final']) {
          if (!recovered[kind]) recovered[kind] = valueInWire(toolText(body, 'recover-' + kind),
            v => v.playtestId === baseline && v.observation?.id);
          const observation = recovered[kind].observation;
          assert.equal(observation.status, 'completed');
          assert.equal(observation.result.observations[0].text, 'fixture-visible-background=red');
          originalJobs[kind] = observation.id;
          decision.inputs.push({ callId: recovered[kind].fromInitial ? 'original-' + kind : 'recover-' + kind,
            jobId: observation.id, evidenceId: 'actual-frame', text: observation.result.observations[0].text });
        }
        const s = toolText(body, 'repair-read');
        const header = valueInWire(s.slice(0, s.indexOf('\n<file_contents')), v => v.path === 'index.html' && v.sha256);
        fileSha = header.sha256;
        const code = s.split('\n<file_contents untrusted="true">\n')[1]?.split('\n</file_contents>')[0];
        assert(code); assert.equal(sha(code), fileSha);
        assert.equal(recovered.stop.observation.result.observations[0].text, 'fixture-visible-background=red');
        oldText = code.match(/ctx\.fillStyle='(#[a-f0-9]{6})';ctx\.fillRect\(0,0,320,180\)/u)?.[1]!;
        assert(oldText); newText = '#208f58';
        decision.inputs.push({ callId: 'repair-read', fileSha256: fileSha },
          { callId: recovered.stop.fromInitial ? 'original-stop' : 'recover-stop',
            jobId: originalJobs.stop, text: recovered.stop.observation.result.observations[0].text });
        calls = [['repair', 'edit_file', { path: 'index.html', expectedSha256: fileSha, oldText, newText }],
          ['current-preview', 'start_game_preview', {}],
          ['historical-get', 'get_perception_result', { jobId: originalJobs.stop }]];
      } else if (phase === 2 && turn === 3) {
        const preview = valueInWire(toolText(body, 'current-preview'), v => v.sourceSha256);
        assert.notEqual(preview.sourceSha256, fileSha);
        decision.inputs.push({ callId: 'current-preview', sourceSha256: preview.sourceSha256 });
        calls = [['current-play', 'run_browser_playtest', {
          replayOf: baseline, expectedSourceSha256: preview.sourceSha256,
        }]];
      } else if (phase === 2 && turn === 4) {
        current = toolText(body, 'current-play').match(/([a-f0-9-]{36}) · passed · 版本 [a-f0-9]{64}/u)?.[1]!;
        assert(current); decision.inputs.push({ callId: 'current-play', playtestId: current });
        calls = [['current-stop', 'inspect_playtest_capture', { playtestId: current, captureId: 'stop' }],
          ['current-target', 'inspect_playtest_capture', { playtestId: current, captureId: 'target:done' }],
          ['current-final', 'inspect_playtest_capture', { playtestId: current }]];
      } else assert.fail('Unexpected ordinary Main turn ' + phase + ':' + turn);
      for (const [, name] of calls) assert(body.tools.some((t: any) => t.function.name === name), name);
      decision.calls = calls; decisions.push(decision);
      const delta = report ? { role: 'assistant', content: JSON.stringify({
        summary: '已按实际模型输入恢复保存图像，继续验证源码修复。完整游戏和真实模型决策未验收。',
      }) } : { role: 'assistant', tool_calls: calls.map(([id, name, args], index) => ({
        index, id, type: 'function', function: { name, arguments: JSON.stringify(args) },
      })) };
      const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
        id: 'explicit-unbilled-wire-image', choices: [{ index: 0, delta, finish_reason: finish }],
        ...(finish ? { usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 } } : {}),
      }) + '\n\n';
      const reply = frame(delta, null) + frame({}, report ? 'stop' : 'tool_calls') + 'data: [DONE]\n\n';
      wire.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
      response.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!response.headersSent) response.writeHead(500);
      response.end('Explicit unbilled wire image decision fixture rejected request');
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: root, demo: true, arkKey: 'explicit-unbilled-wire-image',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  api.app.addHook('onSend', async (req, reply, payload) => {
    if (/^\/api\/perception(?:\/|$)/u.test(req.url)) apiWires.push({
      method: req.method, url: req.url, request: req.body, status: reply.statusCode,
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
    project = await call('/local/projects', { name: '普通Main图像事实修复决策', engine: 'Web' });
    await writeFile(join(project!.root, 'index.html'), source);
    session = await call('/local/sessions', { projectId: project!.id });
    const started = await call(`/local/sessions/${session!.id}/runs`, {
      mode: 'ark', workMode: 'goal',
      prompt: '检查现有交互页面，真实输入一次Space，查看停点、命名帧和最后图像。从实际收到的回执读取原图像观察；下一轮修改源码，将观察到的红背景改为绿背景，按原输入配方复验并回读原观察。原观察只用于诊断。',
      goalOptions: { evidencePolicy: 'playtest', visualMinScore: 90 },
    });
    await until(() => local.store.get<Run>('run', started.id, owner)?.status !== 'running');
    runs.push(local.store.get<Run>('run', started.id, owner)!); assert.equal(reports.length, 1);
    await local.tick(); await until(() => local.workflows.goal(owner, session!.id)?.status === 'active');
    phase = 2; turns = 0;
    const continued = await call(`/local/sessions/${session!.id}/runs`, {
      mode: 'ark', workMode: 'goal', prompt: '继续',
    });
    assert.equal(continued.goalId, started.goalId);
    await until(() => local.store.get<Run>('run', continued.id, owner)?.status !== 'running');
    runs.push(local.store.get<Run>('run', continued.id, owner)!);
    assert.equal(originalJobs.stop, originalJobs.target);
    assert.equal(reports.length, 2); assert(runs.every(r => r.status === 'completed'));
    assert.equal(api.store.list('perception-job', owner).length, 4);
    assert.equal(wires.filter(w => w.kind === 'vision').length, 4);
    assert.equal(api.store.list('generation', owner).length, 0);
    const plays = local.store.list<any>('playtest', owner);
    assert.equal(plays.length, 2); assert(plays.every(p => p.inputActions === 1 && p.assertions[0].passed));
    assert.notEqual(plays[0].sourceSha256, plays[1].sourceSha256);
    assert.notEqual(local.workflows.goal(owner, session!.id)?.status, 'completed');
    assert.equal(await readFile(join(project!.root, 'index.html'), 'utf8'), source.replace(oldText, newText));
    assert.deepEqual(await sources(), sourceAtStart); passed = true;
  } finally {
    const evidence = {
      protocol: 'main-image-decision-native-v1', root, ownerId: owner, passed,
      project, session, runs, baseline, current, originalJobs, recovered,
      archiveReads, initialObservations, decisions, reports, wires, gatewayWires, apiWires,
      decoder, errors, source, oldText, newText, fileSha,
      sourceAtStart, sourceAtEnd: await sources(),
      playtests: local.store.list('playtest', owner), tools: local.store.list('tool-detail', owner),
      jobs: api.store.list('perception-job', owner), intents: local.store.list('image-observation-intent', owner),
      paidCalls: 0, fullGoalComplete: false, grantsAcceptance: false,
    };
    await local.app.close(); await api.app.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
    console.log('Main wire image decision evidence: ' + join(root, 'evidence.json'));
  }
});
