import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, realpath, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Project, Run, SessionView } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const html = `<!doctype html><meta charset="utf-8"><title>Explicit unpaid state selector fixture</title>
<canvas width="320" height="240"></canvas><script type="application/json" data-lightmao-playtest></script>
<script>
const state={phase:'ready',overlay:{kind:'none'},units:[{animation:'idle'}],presses:0};
function publish(){
const key=state.phase==='ready'?'SPACE':state.overlay.kind==='choice'?'1':
state.overlay.kind==='cutin'?'ENTER':null;
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state,
actions:key?[{id:'advance',label:'Advance observed stage',key,holdMs:20}]:[]});
const c=document.querySelector('canvas').getContext('2d');
c.fillStyle=state.phase==='ready'?'black':state.overlay.kind==='choice'?'red':
state.overlay.kind==='cutin'?'blue':'white';c.fillRect(0,0,320,240);}
addEventListener('keydown',event=>{if(!event.isTrusted||event.repeat)return;
if(event.code==='Space'&&state.phase==='ready'){state.phase='battle';state.overlay.kind='choice';}
else if(event.code==='Digit1'&&state.overlay.kind==='choice'){
state.overlay.kind='cutin';state.units[0].animation='attack';}
else if(event.code==='Enter'&&state.overlay.kind==='cutin'){state.phase='result';state.overlay.kind='none';}
else return;state.presses++;publish();});publish();
</script>`;
const jpeg = Buffer.from('/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYxLjE5LjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAABgcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAACAAIDASIAAhEAAxEA/9oADAMBAAIRAxEAPwCLAFF/f//Z', 'base64');
const monitored = ['apps/agent/playtest-state-selection.ts', 'apps/agent/assessment-sampling.ts',
  'apps/agent/reference-score-stages.ts', 'apps/agent/reference-media.ts', 'apps/agent/perception-tools.ts',
  'apps/agent/tool-context.ts', 'packages/shared/model-budget.ts', 'packages/shared/agent-model-routing.ts',
  'dist/agent/server.js', 'dist/api/server.js', 'tests/playtest-state-selection-main-native.test.ts'];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));

test('ordinary Main discovers state paths in native actions and diagnoses their exact saved frames',
  { skip: process.platform !== 'darwin', timeout: 120000 }, async () => {
    const runtime = process.env.LIGHTMAO_BUILT_STATE_SELECTION_TEST === '1' ? 'dist' : 'source';
    const createApi: typeof sourceApi = runtime === 'dist'
      ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
    const createLocalAgent: typeof sourceAgent = runtime === 'dist'
      ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
    const root = await realpath(await mkdtemp('/tmp/lm-state-selection-main-'));
    const sourceAtStart = await sources(), wires: any[] = [], perceptions: any[] = [], pages: any[] = [];
    const errors: string[] = [], selections: any[] = [];
    let project: Project, session: SessionView, run: Run, owner = '', passed = false, jobId = '', scoreId = '';
    const referenceId = randomUUID(); let phase = 'load', serial = 0, lastPage = '', cursor: any = { offset: 0 };
    let resolved: any[] = [];
    const message = (body: any, id: string) => {
      const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === id);
      assert(m, 'Actual Main request lacks ' + id); return text(m.content);
    };
    const value = (body: any, id: string) => {
      const s = message(body, id), end = s.lastIndexOf('\n详情引用 ');
      return JSON.parse(s.slice(s.indexOf('{'), end < 0 ? undefined : end));
    };
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
        if (!body.stream) {
          const prompt = JSON.parse(body.messages.at(-1).content[0].text);
          assert.equal(prompt.evidence.length, 6);
          assert.equal(perceptions.length, 0, 'Only one resolved diagnostic provider request');
          const reply = JSON.stringify({ id: 'explicit-unpaid-state-vision', choices: [{
            finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({
              summary: 'Explicit unbilled fixture: selected evidence transport verified, visual fidelity unverified.',
              observations: prompt.evidence.map((row: any) => ({
                evidenceId: row.id, text: 'Protocol fixture; this response does not judge game fidelity.', confidence: .5,
              })),
              unknowns: ['Full game, actual visual fidelity, continuous motion and audio remain unverified.'],
            }) },
          }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
          perceptions.push({ body: raw, sha256: sha(raw), reply, replySha256: sha(reply) });
          res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
        }
        assert(wires.length < 12, 'Existing ordinary run budget');
        const wire: any = { phase, body: raw, bytes: Buffer.byteLength(raw), sha256: sha(raw) }; wires.push(wire);
        let calls: [string, string, object][] = [];
        if (phase === 'load') {
          calls = [['load', 'load_capabilities', { groups: ['game', 'perception'] }]]; phase = 'play';
        } else if (phase === 'play') {
          const declared = body.tools.find((t: any) => t.function.name === 'evaluate_game_visuals');
          assert(JSON.stringify(declared).includes('actualWhen'));
          assert(declared.function.description.includes('units.0.animation'));
          calls = [['play', 'run_browser_playtest', {
            goal: 'Use three trusted native inputs through ready, choice, cutin and result',
            maxDurationSeconds: 30, audioSampleSeconds: 0, viewport: { width: 320, height: 240 },
            actionRules: [{ when: [{ field: 'presses', op: 'lte', value: 2 }], actionId: 'advance' }],
            captureTargets: [
              { id: 'choice', all: [{ field: 'overlay.kind', op: 'eq', value: 'choice' }] },
              { id: 'cutin', all: [{ field: 'overlay.kind', op: 'eq', value: 'cutin' }] },
              { id: 'result', all: [{ field: 'phase', op: 'eq', value: 'result' }] },
            ],
            stopWhen: { all: [{ field: 'phase', op: 'eq', value: 'result' }] },
            assertions: [{ field: 'presses', op: 'eq', value: 3 }],
          }]]; phase = 'first';
        } else if (phase === 'first') {
          const s = message(body, 'play'); jobId = s.match(/\n([a-f0-9-]{36}) · passed · 版本 /)![1];
          lastPage = 'page-' + serial++;
          calls = [[lastPage, 'read_playtest_log', { jobId, view: 'actions', limit: 8, offset: 0 }]];
          phase = 'pages';
        } else if (phase === 'pages') {
          const page = value(body, lastPage); pages.push(page); assert.equal(page.offset, cursor.offset);
          cursor = page.nextCursor;
          if (cursor) {
            lastPage = 'page-' + serial++;
            calls = [[lastPage, 'read_playtest_log', { jobId, view: 'actions', limit: 8, ...cursor }]];
          } else {
            const states = pages.flatMap(p => p.rows.flatMap((r: any) => [r.before, r.after].filter(Boolean)));
            const stage = (kind: string) => states.find((s: any) =>
              s.state.complete && (kind === 'result' ? s.state.value.phase === kind :
                s.state.value.overlay?.kind === kind) && s.capture.status === 'available');
            for (const kind of ['choice', 'cutin', 'result']) assert(stage(kind), kind);
            assert.equal(stage('cutin').state.value.units[0].animation, 'attack');
            resolved = ['choice', 'cutin', 'result'].map((kind, i) => ({
              referenceFrameId: 'frame-' + i, actualCaptureId: stage(kind).capture.id,
            }));
            const selection = { referenceId, playtestId: jobId, stagePairs: [
              { referenceFrameId: 'frame-0', actualWhen: { all: [{ field: 'overlay.kind', op: 'eq', value: 'choice' }] } },
              { referenceFrameId: 'frame-1', actualWhen: { all: [
                { field: 'overlay.kind', op: 'eq', value: 'cutin' },
                { field: 'units.0.animation', op: 'eq', value: 'attack' },
              ] } },
              { referenceFrameId: 'frame-2', actualWhen: { all: [{ field: 'phase', op: 'eq', value: 'result' }] } },
            ] };
            selections.push(selection); calls = [['select', 'evaluate_game_visuals', selection]]; phase = 'read';
          }
        } else if (phase === 'read') {
          const s = message(body, 'select'); assert(s.includes('不授予整局验收'));
          scoreId = s.match(/任务 ([a-f0-9-]{36})/)![1];
          for (const pair of resolved) assert(s.includes('actual-' + pair.actualCaptureId));
          calls = [['result', 'get_perception_result', { jobId: scoreId, waitSeconds: 25 }]]; phase = 'reuse';
        } else if (phase === 'reuse') {
          const s = message(body, 'result'); assert(s.includes('completed'));
          assert(s.includes('visual fidelity unverified'));
          calls = [['reuse', 'evaluate_game_visuals', { referenceId, playtestId: jobId, pairs: resolved }]];
          phase = 'missing';
        } else if (phase === 'missing') {
          assert(message(body, 'reuse').includes(scoreId)); assert.equal(perceptions.length, 1);
          calls = [['missing', 'evaluate_game_visuals', { referenceId, playtestId: jobId, stagePairs: [
            { referenceFrameId: 'frame-0', actualWhen: { all: [{ field: 'missing', op: 'ne', value: 1 }] } },
          ] }]]; phase = 'done';
        } else {
          assert.equal(phase, 'done'); assert(message(body, 'missing').includes('未回退'));
          assert.equal(perceptions.length, 1);
        }
        for (const [, name] of calls) assert(body.tools.some((t: any) => t.function.name === name), name);
        const delta = calls.length ? { role: 'assistant', tool_calls: calls.map(([id, name, args], index) => ({
          index, id, type: 'function', function: { name, arguments: JSON.stringify(args) },
        })) } : { role: 'assistant', content: '已核对指定帧诊断与缺失条件；完整游戏复刻仍未验收。' };
        const frame = (d: object, finish: string | null) => 'data: ' + JSON.stringify({
          id: 'explicit-unpaid-state-main', choices: [{ index: 0, delta: d, finish_reason: finish }],
        }) + '\n\n';
        const reply = frame(delta, null) + frame({}, calls.length ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
        wire.reply = { body: reply, sha256: sha(reply) };
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
      } catch (error) {
        errors.push(error instanceof Error ? error.stack! : String(error));
        if (!res.headersSent) res.writeHead(500); res.end('Explicit unpaid state fixture rejected request');
      }
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'explicit-unpaid-state-selector',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3` });
    const gatewayWires = captureNativeGatewayBodies(api.app);
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
    try {
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
      owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
      for (const id of ['workspace', 'writer', 'playtest', 'perception']) assert.equal((await api.app.inject({
        method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true },
      })).statusCode, 200);
      await local.app.inject({ url: '/local/bootstrap', headers });
      project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
        payload: { name: 'Explicit unpaid observed state selector', engine: 'Web' } })).json<Project>();
      await writeFile(join(project.root, 'index.html'), html);
      const refs = join(root, 'agent/reference-media', sha(owner), referenceId);
      await mkdir(refs, { recursive: true });
      const frames = [];
      for (let i = 0; i < 3; i++) {
        const bytes = Buffer.concat([jpeg, Buffer.from('explicit-unpaid-reference-' + i)]);
        const id = 'frame-' + i; await writeFile(join(refs, id + '.jpg'), bytes);
        frames.push({ id, seconds: i, bytes: bytes.length, sha256: sha(bytes) });
      }
      local.store.put('reference-media', owner, {
        id: referenceId, ownerId: owner, projectId: project.id, name: 'Explicit unpaid reference fixture',
        mime: 'video/mp4', bytes: 1, sha256: sha(JSON.stringify(frames)), status: 'ready',
        createdAt: new Date().toISOString(), frames, audios: [],
      });
      session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
        payload: { projectId: project.id } })).json<SessionView>();
      const started = await local.app.inject({ method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
        payload: { mode: 'ark', workMode: 'act', referenceIds: [referenceId],
          prompt: '试玩当前工程，回读已保存动作里的状态字段，再对参考做指定事件画面诊断；核对复用和缺失条件。' } });
      assert.equal(started.statusCode, 200, started.body); run = started.json<Run>();
      const deadline = Date.now() + 75000;
      while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', run.id, owner)?.status === 'running')
        await delay(25);
      assert.deepEqual(errors, []); run = local.store.get<Run>('run', run.id, owner)!;
      assert.equal(run.status, 'completed', run.error);
      const job = local.playtests.get(owner, jobId);
      assert.equal(job.inputActions, 3); assert.equal(job.lastObservedState!.presses, 3);
      assert.equal(api.store.list('perception-job', owner).length, 1);
      assert.equal(api.store.list('generation', owner).length, 0);
      assert.equal(local.store.list('visual-comparison', owner).length, 1);
      assert.equal(local.store.list('visual-assessment', owner).length, 0);
      assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), html); passed = true;
    } finally {
      const playtests = local.store.list('playtest', owner);
      await local.app.close(); await api.app.close(); upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
      const sourceAtEnd = await sources(), evidence = join(root, 'evidence.private.json');
      await writeFile(evidence, JSON.stringify({
        protocol: 'native-observed-state-selection-v1', runtime, root, owner, passed,
        project: project!, sessionId: session!?.id, run: run!, referenceId, jobId, scoreId,
        wires, gatewayWires, perceptions, pages, selections, resolved, errors, playtests, html,
        sourceAtStart, sourceAtEnd, fixtureAuthored: true, realProviderCalls: 0,
        localPerceptionSubmissions: perceptions.length, evaluatedCaseWrites: 0,
        grantsAcceptance: false, fullGoalComplete: false,
      }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ evidence, passed, requests: wires.length, errors }));
      assert.deepEqual(sourceAtEnd, sourceAtStart);
    }
  });
