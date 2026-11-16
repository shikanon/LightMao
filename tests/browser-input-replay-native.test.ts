import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { createPlaytestTools } from '../apps/agent/playtest-tools.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const value = (r: any) => JSON.parse(r.content[0].text);
const operations = ['TYPE_TEXT', 'SELECT', 'CLICK', 'PRESS_KEY', 'SCROLL_DOWN', 'SCROLL_UP', 'WAIT'];
const monitored = ['apps/agent/playtests.ts', 'apps/agent/playtest-tools.ts', 'apps/agent/browser-driver.ts',
  'apps/agent/tool-context.ts', 'apps/agent/playtest-diagnostic-source.ts',
  'apps/agent/browser-playtest-replay.ts', 'packages/shared/browser-input-replay.ts',
  'apps/desktop/playtest-worker.cjs', 'apps/desktop/browser-input-command.cjs',
  'dist/agent/server.js', 'dist/api/server.js', 'dist/runtime/file-worker.cjs',
  'tests/browser-input-replay-native.test.ts'];
const pins = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));
const source = `<!doctype html><meta charset="utf-8"><title>Actual browser command fixture</title>
<style>body{margin:0;height:1800px;background:#eee}header{position:fixed;left:20px;top:20px;background:white;padding:20px}
button{width:100px;height:40px}input{width:140px}select{width:120px}</style>
<header><input aria-label="Name"><select aria-label="Choice"><option value="a">Alpha</option><option value="b">Beta</option></select><button>Start</button></header>
<script type="application/json" data-lightmao-playtest></script><script>
const state={phase:'form',name:'',choice:'a',clicks:0,keys:0,scrollDowns:0,scrollUps:0};
const p=document.querySelector('[data-lightmao-playtest]');
function publish(){p.textContent=JSON.stringify({state,actions:[{id:'advance',label:'Advance',key:'SPACE',holdMs:40}]})}
function report(kind){fetch('report-'+kind+'.png',{cache:'no-store'})}
document.querySelector('input').addEventListener('input',e=>{state.name=e.target.value;state.phase='select';publish();report('type')});
document.querySelector('select').addEventListener('change',e=>{state.choice=e.target.value;state.phase='click';publish();report('select')});
document.querySelector('button').addEventListener('click',()=>{state.clicks++;state.phase='key';publish();report('click')});
addEventListener('keydown',e=>{if(e.isTrusted&&e.key===' '){e.preventDefault();state.keys++;state.phase='scroll';publish();report('key')}});
addEventListener('scroll',()=>{if(state.phase==='scroll'&&scrollY>0){state.scrollDowns++;state.phase='back';publish();report('down')}
else if(state.phase==='back'&&scrollY===0){state.scrollUps++;state.phase='waiting';publish();report('up');setTimeout(()=>{state.phase='done';publish()},500)}});
publish();</script>`;

test('real browser seals and replays all supported operations, stopping on drift, early stop, exhaustion, tamper and unknown input',
  { skip: process.platform !== 'darwin', timeout: 180000 }, async () => {
    const runtime = process.env.LIGHTMAO_BUILT_BROWSER_REPLAY_TEST === '1' ? 'dist' : 'source';
    const createApi: typeof sourceApi = runtime === 'dist' ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
    const createLocalAgent: typeof sourceAgent = runtime === 'dist' ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
    const root = await realpath(await mkdtemp('/tmp/lm-browser-input-replay-'));
    const sourceAtStart = await pins(), requests: any[] = [], cases: any[] = [], tampering: any[] = [];
    let baseline: any, recipe: any, replayed: any, passed = false, owner = '', project: any, session: any, run = randomUUID();
    const flag = join(root, 'unknown-input.flag'), bootstrap = join(root, 'host-fault.cjs'), executable = join(root, 'electron.sh');
    await writeFile(bootstrap, `
const {app}=require('electron');const {existsSync}=require('node:fs');
app.on('browser-window-created',(_event,w)=>{
  let unknown=existsSync(${JSON.stringify(flag)}),keyDispatched=false;
  const send=w.webContents.sendInputEvent.bind(w.webContents);
  w.webContents.sendInputEvent=event=>{if(event.type==='keyDown')keyDispatched=true;return send(event)};
  const real=w.webContents.executeJavaScriptInIsolatedWorld.bind(w.webContents);
  w.webContents.executeJavaScriptInIsolatedWorld=async(world,scripts,...args)=>{
    const result=await real(world,scripts,...args);
    if(unknown&&keyDispatched&&scripts[0].code.includes('new Promise(resolve=>{let n=0;const end=')){
      unknown=false;throw Error('private-host-input-result-unknown');
    }return result;
  };
});require(${JSON.stringify(resolve('apps/desktop/playtest-worker.cjs'))});
`, { mode: 0o600 });
    const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
    await writeFile(executable, '#!/bin/sh\nexec ' + quote(createRequire(import.meta.url)('electron')) +
      ' ' + quote(bootstrap) + ' "$@"\n', { mode: 0o700 });
    const backend = createServer(async (req, res) => {
      let raw = ''; for await (const b of req) raw += b;
      const body = JSON.parse(raw), wire: any = { path: req.url, raw, sha256: sha(raw) }; requests.push(wire);
      let reply: string;
      if (req.url === '/api/v1/systemone') {
        const index = requests.filter(r => r.path === req.url).length - 1, operation = operations[index];
        assert(operation, 'Replay cannot request another decision');
        const answers = Object.fromEntries(Object.entries(body.questions).map(([id, q]: any) => {
          const entries = Object.entries(q.criteria) as [string, any][];
          const choice = id === 'operation' ? operation : id === 'select_target'
            ? entries.find(([, c]) => c.value === 'b')![0] : entries[0][0];
          return [id, { type: 'choice', choice, confidence: 1,
            probabilities: Object.fromEntries(entries.map(([k]) => [k, Number(k === choice)])) }];
        }));
        reply = JSON.stringify({ requestId: 'unpaid-browser-input-' + index, model: 'local-fixture', answers });
      } else {
        assert.equal(req.url, '/chat/completions');
        reply = JSON.stringify({ choices: [{ message: { content: '{"text":"LightMao"}' } }] });
      }
      wire.reply = reply; wire.replySha256 = sha(reply);
      res.writeHead(200, { 'content-type': 'application/json' }).end(reply);
    });
    await new Promise<void>(done => backend.listen(0, '127.0.0.1', done));
    const api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'unpaid-browser-replay-fixture',
      arkBase: `http://127.0.0.1:${(backend.address() as any).port}` });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin,
      electronPath: executable, tickMs: 3600000 });
    try {
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
      owner = login.user.id;
      // Project service is local; no upstream calls, goal resumes or case writes.
      const response = await local.app.inject({ method: 'POST', url: '/local/projects',
        headers: { authorization: 'Bearer ' + login.token },
        payload: { name: 'Browser replay fixture', description: 'unpaid protocol fixture', engine: 'Web' } });
      assert.equal(response.statusCode, 200, response.body); project = response.json();
      session = { id: randomUUID() };
      await writeFile(join(project.root, 'index.html'), source);
      for (const kind of ['type', 'select', 'click', 'key', 'down', 'up']) await writeFile(
        join(project.root, 'report-' + kind + '.png'), encodePng({ width: 1, height: 1, data: Buffer.from([1, 2, 3, 255]) }));
      const options = { service: local.playtests, owner, project: project.id, session: session.id, run,
        runs: new Set([run]), token: login.token, allowed: ['run_browser_playtest', 'read_playtest_log'],
        authorize: async () => {}, authorizeGodot: async () => {} };
      const tools = createPlaytestTools(options), play = tools.find(t => t.name === 'run_browser_playtest')!;
      const read = tools.find(t => t.name === 'read_playtest_log')!;
      baseline = value(await play.execute('baseline', {
        goal: 'Fill, select, click, press, scroll down/up, then wait', maxSteps: 10, maxDurationSeconds: 30,
        audioSampleSeconds: 0, viewport: { width: 800, height: 600 },
        stopWhen: { after: [{ field: 'choice', op: 'eq', value: 'b' }], all: [{ field: 'phase', op: 'eq', value: 'done' }] },
        assertions: [{ field: 'phase', op: 'eq', value: 'click', timing: 'ever' },
          { field: 'name', op: 'eq', value: 'LightMao' }, { field: 'keys', op: 'eq', value: 1 },
          { field: 'scrollDowns', op: 'eq', value: 1 }, { field: 'scrollUps', op: 'eq', value: 1 }],
      }));
      assert.equal(baseline.status, 'passed', baseline.error);
      assert.equal(baseline.inputActions, 4);
      recipe = value(await read.execute('recipe', { jobId: baseline.id, view: 'recipe' }));
      assert.equal(recipe.inputScope, 'same-browser-input-commands', JSON.stringify(recipe));
      assert.deepEqual(recipe.commands.map((c: any) => c.operation), operations);
      assert.equal(recipe.commands[0].text, 'LightMao'); assert.equal(recipe.commands[1].value, 'b');
      assert.equal(recipe.commands[3].key, 'Space'); assert.equal(recipe.commands[3].holdMs, 40);
      const snapshot = () => snapshotEngineProject(project.root, false, false);
      const execute = async (name: string, text: string, expected?: string, selection: Record<string, unknown> = {}) => {
        await writeFile(join(project.root, 'index.html'), text);
        const current = await snapshot(), args = { replayOf: baseline.id,
          expectedSourceSha256: expected || current.sha256, expectedRecipeSha256: recipe.recipeSha256, ...selection };
        const result = value(await play.execute(name, args));
        cases.push({ name, source: text, snapshot: current, args, result }); return result;
      };
      replayed = await execute('source-changed', source + '\n<!-- actual source edit -->\n', undefined, {
        captureTargets: [{ id: 'before-start', all: [{ field: 'phase', op: 'eq', value: 'click' }],
          beforeActionId: recipe.commands[2].actionId, afterMs: 50 }],
      });
      assert.equal(replayed.status, 'passed', replayed.error);
      assert.equal(replayed.inputReplay.confirmedCommands, 7); assert.equal(replayed.requestIds.length, 0);
      assert.notEqual(replayed.sourceSha256, baseline.sourceSha256);
      assert(replayed.captureTargets[0].evidence?.captureId);
      assert.equal(value(await play.execute('source-changed', cases.at(-1).args)).id, replayed.id);
      const replayRecipe = await local.playtests.browserRecipe(owner, replayed.id);
      assert.deepEqual(replayRecipe!.commands, recipe.commands);
      const rejectedSha = await execute('source-drift', source + '\n<!-- drift -->', baseline.sourceSha256);
      assert(rejectedSha.error); assert.equal(rejectedSha.id, undefined);
      for (const [name, changed, expectedConfirmed] of [
        ['key-drift', source.replace("key:'SPACE'", "key:'ENTER'"), 3],
        ['hold-drift', source.replace('holdMs:40', 'holdMs:80'), 3],
        ['coordinate-drift', source.replace('left:20px', 'left:30px'), 2],
      ] as const) {
        const result = await execute(name, changed);
        assert.equal(result.status, 'failed', result.error);
        assert.equal(result.inputReplay.confirmedCommands, expectedConfirmed);
        assert.equal(result.browserInputRecipe, undefined);
        if (name === 'coordinate-drift') {
          assert.equal(result.browserFailures[0].reason, 'browser-replay-command-mismatch');
          assert.equal(result.browserFailures[0].outcome, 'not_executed');
        }
      }
      const early = await execute('early-stop', source.replace("state.clicks++;state.phase='key'", "state.clicks++;state.phase='done'"));
      assert.equal(early.status, 'failed'); assert.match(early.error, /尚未完成即命中/u);
      assert.equal(early.inputReplay.confirmedCommands, 3);
      const exhausted = await execute('exhausted', source.replace("state.phase='done';publish()", "state.phase='never-done';publish()"));
      assert.equal(exhausted.status, 'failed'); assert.match(exhausted.error, /耗尽/u);
      assert.equal(exhausted.inputReplay.confirmedCommands, 7);
      const assertion = await execute('assertion-drift', source.replace('state.keys++', 'state.keys+=2'));
      assert.equal(assertion.status, 'failed'); assert.equal(assertion.inputReplay.confirmedCommands, 7);
      assert.equal(assertion.assertions[2].observed, 2);
      await writeFile(flag, 'host-fault', { mode: 0o600 });
      const unknown = await execute('unknown-input', source + '\n<!-- unknown result fixture -->');
      assert.equal(unknown.status, 'interrupted'); assert.equal(unknown.inputReplay.confirmedCommands, 3);
      assert.equal(unknown.inputActions, 3); assert.match(unknown.error, /未自动重复/u);
      assert.equal(unknown.resourceLoads.entries.find((v: any) => v.path === 'report-key.png')?.requests, 1);
      assert.equal(unknown.browserFailures[0].outcome, 'unknown');
      const count = local.store.list('playtest', owner).length;
      for (const [name, changes, args] of [
        ['foreign-session', { session: randomUUID() }, {}], ['foreign-run', { run: randomUUID(), runs: new Set<string>() }, {}],
        ['recipe-sha', {}, { expectedRecipeSha256: sha('wrong') }], ['intent-override', {}, { assertions: [] }],
      ] as const) {
        const tool = createPlaytestTools({ ...options, ...changes }).find(t => t.name === 'run_browser_playtest')!;
        const result = value(await tool.execute(name, { replayOf: baseline.id,
          expectedSourceSha256: baseline.sourceSha256, ...args }));
        assert(result.error); cases.push({ name, result });
        assert.equal(local.store.list('playtest', owner).length, count);
      }
      for (const name of ['browser-recipe.json', 'browser-inputs.json', 'trace.json', 'stop-match.json', 'assertion-0.json']) {
        const path = join(root, 'agent/playtests', owner, baseline.id, name), original = await readFile(path);
        const changed = Buffer.from(original); changed[0] ^= 1; await writeFile(path, changed);
        const result = value(await play.execute('tamper-' + name, { replayOf: baseline.id,
          expectedSourceSha256: baseline.sourceSha256 }));
        assert(result.error, name); assert.equal(local.store.list('playtest', owner).length, count);
        const retained = join(root, 'tamper-' + name); await writeFile(retained, changed, { mode: 0o600 });
        tampering.push({ name, path, retained, originalSha256: sha(original), changedSha256: sha(changed), result });
        await writeFile(path, original);
      }
      assert.equal(requests.filter(r => r.path === '/api/v1/systemone').length, 7);
      assert.equal(requests.filter(r => r.path === '/chat/completions').length, 1);
      assert.equal(api.store.list('generation').length, 0);
      assert.equal(api.store.list('perception-job').length, 0);
      assert.equal((await local.playtests.browserRecipe(owner, baseline.id))!.recipeSha256, recipe.recipeSha256);
      passed = true;
    } finally {
      const records = Object.fromEntries(['project', 'playtest', 'game-preview', 'browser-playtest-request', 'trace-event', 'trace-head', 'trace-payload']
        .map(kind => [kind, local.store.list(kind, owner)]));
      await local.app.close(); await api.app.close(); backend.closeAllConnections();
      await new Promise<void>(done => backend.close(() => done()));
      const sourceAtEnd = await pins();
      const evidence = join(root, 'evidence.private.json');
      await writeFile(evidence, JSON.stringify({ protocol: 'browser-input-replay-native-v1', root, runtime, owner, project, session, run,
        sourceAtStart, sourceAtEnd, requests, baseline, recipe, replayed, cases, tampering, records, passed,
        fixtureAuthored: true, evaluatedCaseWrites: 0, paidCalls: 0, fullGoalComplete: false }, null, 2), { mode: 0o600, flag: 'wx' });
      console.log(JSON.stringify({ evidence, runtime, passed }));
      assert.deepEqual(sourceAtStart, sourceAtEnd);
    }
  });
