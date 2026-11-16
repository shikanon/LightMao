import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Project, Run, SessionView } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const original = `<!doctype html><meta charset="utf-8"><title>Unpaid action page fixture</title>
<canvas width="320" height="240"></canvas><script type="application/json" data-lightmao-playtest></script>
<script>
const state={phase:'ready',presses:0,build:['perkA','perkB'],selected:''};
function publish(){
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state,
actions:state.phase==='ready'?[{id:'start',label:'Start',key:'SPACE',holdMs:20}]:
state.phase==='draft'?[{id:'pick',label:'Choose perk',key:'1',holdMs:20}]:[]});
const c=document.querySelector('canvas').getContext('2d');c.fillStyle=state.phase==='result'?'white':'black';
c.fillRect(0,0,320,240);}
addEventListener('keydown',event=>{if(!event.isTrusted||event.repeat)return;
if(event.code==='Space'&&state.phase==='ready'){state.presses++;state.phase='battle';
setTimeout(()=>{state.phase='draft';publish()},7800);}
else if(event.code==='Digit1'&&state.phase==='draft'){state.presses++;state.selected='perkC';
state.build.push(state.selected);state.phase='result';}publish();});
publish();
</script>`;
const changed = original.replace('Unpaid action page fixture', 'Historical action page fixture');
const monitored = ['apps/agent/playtest-action-pages.ts', 'apps/agent/playtest-trace.ts',
  'apps/agent/playtests.ts', 'apps/agent/playtest-tools.ts', 'apps/agent/tool-context.ts',
  'apps/agent/playtest-diagnostic-source.ts', 'packages/shared/game-development-skills.ts',
  'apps/api/server.ts', 'apps/desktop/playtest-worker.cjs', 'packages/shared/model-budget.ts',
  'packages/shared/agent-model-routing.ts', 'dist/agent/server.js', 'dist/api/server.js',
  'dist/runtime/file-worker.cjs', 'tests/playtest-action-pages-main-native.test.ts'];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));

test('ordinary Main reads all chronological native input pages and byte-verified captures without renewing old-source diagnostics',
  { skip: process.platform !== 'darwin', timeout: 120000 }, async () => {
    const runtime = process.env.LIGHTMAO_BUILT_ACTION_PAGES_TEST === '1' ? 'dist' : 'source';
    const createApi: typeof sourceApi = runtime === 'dist'
      ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
    const createLocalAgent: typeof sourceAgent = runtime === 'dist'
      ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
    const root = await realpath(await mkdtemp('/tmp/lm-action-pages-main-'));
    const sourceAtStart = await sources(), wires: any[] = [], pages: any[] = [], errors: string[] = [];
    let stage = 'play', serial = 0, passed = false, owner = '', playtestId = '', oldSha = '';
    let project: Project, session: SessionView, run: Run;
    let lastPageCall = '', next: any = { offset: 0 }, rawPage: any, previewSha = '', latePage: any;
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
        assert.equal(req.url, '/api/v3/chat/completions'); assert.equal(body.stream, true);
        assert(wires.length < 30, 'bounded unpaid fixture');
        const wire: any = { stage, body: raw, bytes: Buffer.byteLength(raw), sha256: sha(raw) }; wires.push(wire);
        let calls: [string, string, object][] = [];
        if (stage === 'play') {
          calls = [['play', 'run_browser_playtest', {
            goal: 'Verify two trusted inputs and preserve build across the observed stages',
            maxDurationSeconds: 30, audioSampleSeconds: 0,
            viewport: { width: 320, height: 240 },
            actionRules: [
              { when: [{ field: 'phase', op: 'eq', value: 'ready' }], actionId: 'start' },
              { when: [{ field: 'phase', op: 'eq', value: 'draft' }], actionId: 'pick' },
            ],
            captureTargets: ['ready', 'battle', 'draft', 'result'].map(id => ({
              id, all: [{ field: 'phase', op: 'eq', value: id }],
            })),
            stopWhen: { all: [{ field: 'phase', op: 'eq', value: 'result' }] },
            assertions: [
              { field: 'presses', op: 'eq', value: 2 },
              { field: 'build.0', op: 'eq', value: 'perkA' },
              { field: 'build.2', op: 'eq', value: 'perkC' },
            ],
          }]]; stage = 'first';
        } else if (stage === 'first') {
          const s = message(body, 'play'); assert(s.includes(' · passed · 版本 '));
          playtestId = s.match(/\n([a-f0-9-]{36}) · passed · 版本 /)![1];
          lastPageCall = 'page-' + serial++;
          calls = [
            ['tail', 'read_playtest_log', { jobId: playtestId }],
            [lastPageCall, 'read_playtest_log', { jobId: playtestId, view: 'actions', limit: 2, offset: 0 }],
          ]; stage = 'pages';
        } else if (stage === 'pages') {
          if (pages.length === 0) {
            const tail = value(body, 'tail');
            assert(tail.omittedDecisions > 0);
            assert(!tail.recentDecisions.some((row: any) => row.proposed?.value?.action?.id === 'game:start'));
            assert.equal(tail.actionsRead.offset, 0);
          }
          {
            const page = value(body, lastPageCall); pages.push({ callId: lastPageCall, page });
            assert.equal(page.view, 'actions'); assert.equal(page.acceptance, false);
            assert(Buffer.byteLength(JSON.stringify(page)) <= 4000);
            assert.equal(page.offset, next.offset);
            if (pages.length === 1) oldSha = page.sourceSha256;
            assert.equal(page.sourceSha256, oldSha);
            next = page.nextCursor;
            if (!next) {
              const rows = pages.flatMap(p => p.page.rows);
              assert.equal(rows.length, page.total); assert(rows.length > 6);
              assert.deepEqual(rows.map((r: any) => r.index), rows.map((_: any, i: number) => i));
              const inputs = rows.filter((r: any) => r.execution?.operation === 'PRESS_KEY');
              assert.equal(inputs.length, 2);
              assert.equal(inputs[0].proposed.value.action.key, 'SPACE');
              assert.equal(inputs[0].before.state.value.phase, 'ready');
              assert.equal(inputs[0].after.state.value.phase, 'battle');
              assert.deepEqual(inputs[1].before.state.value.build, ['perkA', 'perkB']);
              assert.deepEqual(inputs[1].after.state.value.build, ['perkA', 'perkB', 'perkC']);
              assert.equal(inputs[1].before.capture.status, 'available');
              assert.equal(inputs[1].after.capture.status, 'available');
              calls = [['raw-first', 'read_playtest_log', { jobId: playtestId, view: 'raw',
                offset: rows[0].record.offset, snapshot: page.snapshot }]]; stage = 'raw';
            }
          }
          if (next) {
            lastPageCall = 'page-' + serial++;
            calls = [[lastPageCall, 'read_playtest_log', { jobId: playtestId, view: 'actions', limit: 2, ...next }]];
            stage = 'pages';
          }
        } else if (stage === 'raw') {
          const s = message(body, 'raw-first');
          rawPage = { projected: s };
          assert(s.includes(pages[0].page.rows[0].before.observationId.value));
          calls = [['change', 'edit_file', { path: 'index.html', expectedSha256: sha(original),
            oldText: 'Unpaid action page fixture', newText: 'Historical action page fixture' }]]; stage = 'changed';
        } else if (stage === 'changed') {
          const changedReceipt = value(body, 'change');
          assert.equal(changedReceipt.previousSha256, sha(original));
          assert.equal(changedReceipt.sha256, sha(changed));
          for (const id of ['play', 'tail', 'raw-first', ...pages.map(p => p.callId)])
            assert(!body.messages.some((m: any) => m.role === 'tool' && m.tool_call_id === id), 'obsolete page ' + id);
          calls = [['late-old', 'read_playtest_log', { jobId: playtestId, view: 'actions', limit: 2 }]];
          stage = 'late';
        } else if (stage === 'late') {
          assert(!body.messages.some((m: any) => m.role === 'tool' && m.tool_call_id === 'late-old'));
          calls = [['new-preview', 'start_game_preview', { entry: 'index.html' }]]; stage = 'done';
        } else {
          assert.equal(stage, 'done');
          const s = message(body, 'new-preview');
          assert(s.includes('http://127.0.0.1:'));
          previewSha = local.store.list<any>('game-preview', owner).find(p => p.sourceSha256 !== oldSha)!.sourceSha256;
          assert.notEqual(previewSha, oldSha);
        }
        for (const [, name] of calls) assert(body.tools.some((t: any) => t.function.name === name), name);
        const delta = calls.length ? { role: 'assistant', tool_calls: calls.map(([id, name, args], index) => ({
          index, id, type: 'function', function: { name, arguments: JSON.stringify(args) },
        })) } : { role: 'assistant', content: '已读取完整实测输入过程；旧页保留原源码身份，完整游戏复刻尚未验收。' };
        const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
          id: 'explicit-unpaid-action-page', choices: [{ index: 0, delta, finish_reason: finish }],
        }) + '\n\n';
        const reply = frame(delta, null) + frame({}, calls.length ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
        wire.reply = { body: reply, bytes: Buffer.byteLength(reply), sha256: sha(reply) };
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
      } catch (error) {
        errors.push(error instanceof Error ? error.stack! : String(error));
        if (!res.headersSent) res.writeHead(500); res.end('Unpaid action fixture rejected request');
      }
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const api = await createApi({ dataDir: root, demo: true, arkKey: 'explicit-unpaid-action-page',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3` });
    const gatewayWires = captureNativeGatewayBodies(api.app);
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({ dataDir: root, apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
    try {
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
      owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
      for (const id of ['workspace', 'writer', 'playtest']) assert.equal((await api.app.inject({
        method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true },
      })).statusCode, 200);
      await local.app.inject({ url: '/local/bootstrap', headers });
      project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
        payload: { name: 'Unpaid chronological action fixture', engine: 'Web' } })).json<Project>();
      await writeFile(join(project.root, 'index.html'), original);
      session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
        payload: { projectId: project.id } })).json<SessionView>();
      const started = await local.app.inject({ method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
        payload: { mode: 'ark', workMode: 'act', prompt: '试玩现有游戏并逐页核对完整输入、阶段和构筑状态；修改页面标题后核对旧源码证据。' } });
      assert.equal(started.statusCode, 200, started.body); run = started.json<Run>();
      const deadline = Date.now() + 70000;
      while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', run.id, owner)?.status === 'running')
        await delay(25);
      assert.deepEqual(errors, []); run = local.store.get<Run>('run', run.id, owner)!;
      assert.equal(run.status, 'completed', run.error);
      assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), changed);
      const job = local.playtests.get(owner, playtestId);
      assert.equal(job.inputActions, 2); assert.equal(job.status, 'passed');
      assert.deepEqual(job.lastObservedState!.build, ['perkA', 'perkB', 'perkC']);
      latePage = await local.playtests.traceActions(owner, playtestId, { limit: 2 });
      assert.deepEqual(latePage, pages[0].page);
      const capture = job.captures![0], path = join(root, 'playtests', owner, job.id, capture.id + '.jpg');
      const bytes = await readFile(path);
      await writeFile(path, Buffer.from('changed-native-capture'));
      try {
        await assert.rejects(local.playtests.traceActions(owner, playtestId, { limit: 2 }), /产物文件校验失败/u);
      } finally { await writeFile(path, bytes); }
      assert.equal(api.store.list('generation', owner).length, 0);
      assert.equal(api.store.list('perception-job', owner).length, 0); passed = true;
    } finally {
      const playtests = local.store.list('playtest', owner);
      await local.app.close(); await api.app.close(); upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
      const sourceAtEnd = await sources(), evidence = join(root, 'evidence.private.json');
      await writeFile(evidence, JSON.stringify({
        protocol: 'native-playtest-action-pages-v1', runtime, root, owner, passed,
        project: project!, sessionId: session!?.id, run: run!, wires, gatewayWires, errors, playtests,
        playtestId, oldSha, previewSha, pages, rawPage, latePage, original, changed,
        sourceAtStart, sourceAtEnd, fixtureAuthored: true, realProviderCalls: 0,
        generationSubmissions: 0, perceptionSubmissions: 0, evaluatedCaseWrites: 0,
        grantsAcceptance: false, fullGoalComplete: false,
      }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ evidence, passed, requests: wires.length, errors }));
      assert.deepEqual(sourceAtEnd, sourceAtStart);
    }
  });
