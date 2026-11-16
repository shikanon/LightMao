import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Run } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const monitored = ['apps/agent/playtest-conditions.ts', 'apps/agent/playtest-tools.ts',
  'apps/agent/playtest-assertion-sampling.ts', 'packages/shared/types.ts',
  'apps/agent/playtests.ts', 'apps/agent/browser-driver.ts', 'apps/desktop/playtest-worker.cjs',
  'tests/playtest-array-state-main-native.test.ts'];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));
const source = `<!doctype html><meta charset="utf-8"><title>Unpaid per-unit state fixture</title>
<canvas width="320" height="240"></canvas><script type="application/json" data-lightmao-playtest></script>
<script>
const units=[{id:'hero-a',hp:100,energy:100},{id:'enemy-b',hp:100,energy:0}];
const lineup=['hero-a',null,null,null,null];let phase='ready',inputs=0;
const c=document.querySelector('canvas').getContext('2d');
function publish(){document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({
state:{phase,inputs,units,lineup},actions:phase==='ready'?
[{id:'attack',label:'Spend energy to attack',key:'SPACE',holdMs:20}]:
phase==='hit'?[{id:'move',label:'Move hero into slot 3',key:'ENTER',holdMs:20}]:[]});
c.fillStyle='#000';c.fillRect(0,0,320,240);c.fillStyle='#f00';c.fillRect(10,20,units[1].hp,20);
c.fillStyle='#0f0';c.fillRect(10,60,units[0].energy,20);
lineup.forEach((id,i)=>{if(id){c.fillStyle='#00f';c.fillRect(10+i*50,120,30,30)}})}
addEventListener('keydown',e=>{if(e.repeat)return;
if(e.code==='Space'&&phase==='ready'){units[0].energy=0;units[1].hp-=11;phase='hit';inputs++}
else if(e.code==='Enter'&&phase==='hit'){lineup[3]=lineup[0];lineup[0]=null;phase='done';inputs++}publish()});
publish();
</script>`;
type Call = { id: string; name: string; args: any };
function toolText(body: any, id: string) {
  const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === id);
  assert(m, 'Required original Main tool result ' + id); return text(m.content);
}
function firstJson(s: string): any {
  for (const line of s.split('\n')) { try { return JSON.parse(line); } catch {} }
}
function archivePage(s: string) {
  const m = /\{\n  "ref": "[a-f0-9]{64}",[\s\S]*?\n\}/u.exec(s); assert(m);
  const header = JSON.parse(m[0]), fragment = s.slice(m.index + m[0].length + 1);
  assert.equal(fragment.length, (header.nextOffset ?? header.totalChars) - header.offset);
  return { header, fragment };
}
function tracePage(s: string) {
  const header = firstJson(s);
  const m = /<playtest_trace untrusted="true">\n([\s\S]*)\n<\/playtest_trace>/u.exec(s); assert(m, s);
  assert.equal(header.view, 'raw');
  assert.equal(m[1].length, (header.nextOffset ?? header.totalChars) - header.offset);
  return { header, fragment: m[1] };
}

// Main sees actual upstream HTTP only. The loopback provider is an explicit
// unpaid protocol fixture; native state, controls, key events and pixels are real.
test('ordinary Main uses observed unit arrays for real inputs, evidence and unchanged recipe replay', {
  skip: process.platform !== 'darwin', timeout: 300000,
}, async () => {
  const root = await realpath(await mkdtemp('/tmp/lm-playtest-array-main-'));
  const before = await sources(), wires: any[] = [], decisions: any[] = [], errors: string[] = [], runs: Run[] = [];
  const archives: any[] = [], traces: any[] = [], pages: any[] = [], selections: any[] = [];
  let stage = 'scout', round = 0, calls = 0, serial = 0, last: Call | undefined, passed = false;
  let playtestId = '', scout = '', baseline = '', replay = '', previewSha = '', recipe: any;
  let ref = '', offset: number | null = 0, archive = '', archiveKind = '', initial: any;
  const beginArchive = (kind: string, s: string) => {
    ref = /详情引用 ([a-f0-9]{64})/u.exec(s)?.[1] || ''; assert(ref, s);
    offset = 0; archive = ''; archiveKind = kind; stage = 'archive';
  };
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
      assert.equal(body.stream, true, 'No decision, perception or generation model needed');
      const wire: any = { stage, round, body: raw, sha256: sha(raw) }; wires.push(wire);
      if (last) {
        const s = toolText(body, last.id), p = firstJson(s);
        if (last.name === 'run_browser_playtest') {
          if (stage !== 'scout') assert(!s.includes('工具失败'), 'Array rules rejected: ' + s);
          beginArchive(stage === 'scout' ? 'scout' : stage === 'act' ? 'act' : 'replay', s);
        } else if (last.name === 'read_tool_result') {
          const page = archivePage(s); assert.equal(page.header.offset, archive.length);
          archive += page.fragment; offset = page.header.nextOffset;
          pages.push({ kind: archiveKind, callId: last.id, wireSha256: wire.sha256, ...page.header });
          if (offset === null) {
            const job = JSON.parse(archive);
            assert.equal(job.status, archiveKind === 'scout' ? 'failed' : 'passed', job.error);
            if (archiveKind === 'scout') assert.equal(job.error, '未取得实际输入证据');
            playtestId = job.id; archives.push({ kind: archiveKind, ref, sha256: sha(archive), value: job });
            if (archiveKind === 'scout') scout = job.id;
            else if (archiveKind === 'act') baseline = job.id;
            else replay = job.id;
            offset = 0; archive = ''; stage = 'trace';
          }
        } else if (last.name === 'read_playtest_log') {
          const page = tracePage(s); assert.equal(page.header.offset, archive.length);
          archive += page.fragment; offset = page.header.nextOffset;
          pages.push({ kind: archiveKind + '-trace', callId: last.id, wireSha256: wire.sha256, ...page.header });
          if (offset === null) {
            const records = JSON.parse(archive); traces.push({ kind: archiveKind, playtestId,
              snapshot: page.header.snapshot, sha256: sha(archive), records });
            if (archiveKind === 'scout') {
              const observation = records.map((r: any) => r.stopMatch ?? r.observation ?? r.finalObservation)
                .find((o: any) => o?.gameState?.units?.length === 2); assert(observation);
              initial = observation;
              const state = observation.gameState, attack = observation.actions.find((a: any) => a.operation === 'PRESS_KEY');
              assert(attack); assert.equal(state.units[0].energy, 100);
              const hero = state.units[0].id, target = state.units[1].id;
              // Later action id is visible in source as an explicit control.
              // Read that current source rather than giving Main a private id.
              selections.push({ callId: last.id, wireSha256: wire.sha256, observationId: observation.id,
                hero, target, attackId: attack.id, energy: state.units[0].energy });
              stage = 'source';
            } else if (archiveKind === 'act') {
              const after = records.filter((r: any) => r.after).map((r: any) => r.after);
              assert.equal(after.length, 2);
              assert.equal(after[0].gameState.units[1].hp, recipe.assertions[0].value);
              assert.equal(after[1].gameState.lineup[3], initial.gameState.units[0].id);
              stage = 'preview';
            } else stage = 'done';
          }
        } else if (last.name === 'read_file') {
          const m = /\bid:'([^']+)',label:'Move hero into slot 3',key:'ENTER'/u.exec(s); assert(m, s);
          const selected = selections[0], hero = selected.hero, target = selected.target;
          const identity = [{ field: 'units.0.id', op: 'eq', value: hero }, { field: 'units.1.id', op: 'eq', value: target }];
          recipe = {
            goal: 'Exercise observed per-unit state and formation controls', maxDurationSeconds: 30,
            viewport: { width: 320, height: 240 }, audioSampleSeconds: 0,
            actionRules: [
              { when: [...identity, { field: 'units.0.energy', op: 'eq', value: selected.energy }], actionId: selected.attackId },
              { when: [...identity, { field: 'units.1.hp', op: 'eq', value: initial.gameState.units[1].hp - 11 }],
                actionId: 'game:' + m[1] },
            ],
            assertions: [
              { field: 'units.1.hp', op: 'eq', value: initial.gameState.units[1].hp - 11, timing: 'ever' },
              { field: 'units.0.energy', op: 'eq', value: 0 },
              { field: 'lineup.3', op: 'eq', value: hero },
              { field: 'lineup.0', op: 'eq', value: null },
            ],
            stopWhen: { all: [{ field: 'lineup.3', op: 'eq', value: hero }, { field: 'inputs', op: 'eq', value: 2 }] },
          };
          selections.push({ callId: last.id, wireSha256: wire.sha256, moveId: m[1], recipe }); stage = 'act';
        } else if (last.name === 'start_game_preview') {
          assert(p?.sourceSha256, s); previewSha = p.sourceSha256; stage = 'replay';
        }
      }
      let call: Call | undefined;
      const emit = (name: string, args: any) => { call = { id: 'wire-array-' + ++serial, name, args }; };
      if (!calls) emit('load_capabilities', { groups: ['game', 'project'] });
      else if (calls >= 8 || stage === 'done') {}
      else if (stage === 'scout') emit('run_browser_playtest', {
        goal: 'Read the current unit and formation state without input', maxDurationSeconds: 30,
        viewport: { width: 320, height: 240 }, audioSampleSeconds: 0,
        assertions: [{ field: 'phase', op: 'eq', value: 'ready' }],
        stopWhen: { all: [{ field: 'phase', op: 'eq', value: 'ready' }] },
      });
      else if (stage === 'archive') emit('read_tool_result', { ref, view: 'result', offset, limit: 4000 });
      else if (stage === 'trace') emit('read_playtest_log', { jobId: playtestId, view: 'raw', offset });
      else if (stage === 'source') emit('read_file', { path: 'index.html', limit: 4000 });
      else if (stage === 'act') emit('run_browser_playtest', recipe);
      else if (stage === 'preview') emit('start_game_preview', {});
      else if (stage === 'replay') emit('run_browser_playtest', { replayOf: baseline, expectedSourceSha256: previewSha });
      else assert.fail(stage);
      if (call) { assert(body.tools.some((t: any) => t.function.name === call!.name), call.name); calls++; }
      decisions.push({ call, stage, wireSha256: wire.sha256 }); last = call;
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: call.id, type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
        : { role: 'assistant', content: '继续原数组状态与输入核验。测试协议不证明完整游戏保真。' };
      const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
        id: 'explicit-unpaid-array-main', choices: [{ index: 0, delta, finish_reason: finish }],
        ...(finish ? { usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 } } : {}),
      }) + '\n\n';
      const reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      wire.reply = { body: reply, sha256: sha(reply) };
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!res.headersSent) res.writeHead(500); res.end('Explicit unpaid array fixture failed');
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: root, demo: true, arkKey: 'explicit-unpaid-array-main',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({ dataDir: root, tickMs: 3600000, apiUrl: api.app.listeningOrigin });
  await local.app.listen({ host: '127.0.0.1', port: 0 });
  let owner = '', project: any, session: any;
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'writer', 'playtest']) assert.equal((await api.app.inject({
      method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true },
    })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    const call = async (url: string, payload: object) => {
      const r = await local.app.inject({ method: 'POST', url, headers, payload }); assert.equal(r.statusCode, 200, r.body); return r.json();
    };
    project = await call('/local/projects', { name: 'Observed arrays native Main fixture', engine: 'Web' });
    await writeFile(join(project.root, 'index.html'), source);
    session = await call('/local/sessions', { projectId: project.id });
    while (stage !== 'done') {
      calls = 0; last = undefined; assert(++round <= 10);
      const started = await call(`/local/sessions/${session.id}/runs`, { mode: 'ark', workMode: 'act',
        prompt: '读取当前工程真实数组状态及原生观测控制，按角色身份、血量和能量验证技能与阵位，完成后按原配方重放；只核验诊断夹具。' });
      const deadline = Date.now() + 65000;
      while (local.store.get<Run>('run', started.id, owner)?.status === 'running' &&
        !errors.length && Date.now() < deadline) await delay(20);
      assert.deepEqual(errors, []);
      const run = local.store.get<Run>('run', started.id, owner)!; runs.push(run);
      assert.equal(run.status, 'completed', run.error);
    }
    assert(scout && baseline && replay); assert.equal(archives.length, 3);
    const plays = local.store.list<any>('playtest', owner); assert.equal(plays.length, 3);
    assert.equal(plays.find(p => p.id === scout).inputActions, 0);
    const a = plays.find(p => p.id === baseline), b = plays.find(p => p.id === replay);
    for (const p of [a, b]) {
      assert.equal(p.inputActions, 2); assert(p.assertions.every((v: any) => v.passed === true));
      const evidenceDir = join(root, 'playtests', owner, p.id);
      const temporal = JSON.parse(await readFile(join(evidenceDir, p.assertions[0].evidence.evidenceRef), 'utf8'));
      const stop = JSON.parse(await readFile(join(evidenceDir, p.stopEvidence.match.evidenceRef), 'utf8'));
      assert.equal(temporal.state.units[1].hp, 89);
      assert.equal(stop.state.lineup[3], initial.gameState.units[0].id);
      assert.equal(p.assertions[3].observed, null);
      assert.equal(p.assertions[3].observedMissing, false);
      assert.equal(p.assertions[3].sampledObservations.last.value, null);
    }
    assert.deepEqual(b.actionRules, a.actionRules); assert.deepEqual(b.replay,
      { baselinePlaytestId: baseline, baselineSourceSha256: a.sourceSha256, change: 'same-source' });
    assert.equal(api.store.list('perception-job', owner).length, 0);
    assert.equal(api.store.list('generation', owner).length, 0);
    assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), source);
    assert.deepEqual(await sources(), before); passed = true;
  } finally {
    const evidence = { protocol: 'playtest-array-state-main-native-v1', root, ownerId: owner, passed, project, session,
      stage, scout, baseline, replay, previewSha, initial, recipe, selections, archives, traces, pages,
      wires, gatewayWires, decisions, runs, errors, source, sourceAtStart: before, sourceAtEnd: await sources(),
      playtests: local.store.list('playtest', owner), tools: local.store.list('tool-detail', owner),
      paidCalls: 0, fullGoalComplete: false, grantsAcceptance: false };
    await local.app.close(); await api.app.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
    console.log('Array state Main evidence: ' + join(root, 'evidence.json'));
  }
});
