import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, writeFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { loadReferenceRuntime, authenticateReferenceRuntime } from '../scripts/reference-game-runtime.mjs';
import { playtestBrowserFailureSchema } from '../packages/shared/system-one.ts';
import { playtestTraceContext } from '../apps/agent/playtest-trace.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';

// Trusted host fault instrumentation around real Electron/isolated evaluation.
// No game/model gets code injection, a retry option or a fabricated successful RPC.
for (const boundary of ['observer-exception', 'capture-failure', 'input-unknown', 'input-disconnected', 'viewport-failure'] as const) {
  test('native browser failure retains source and execution boundary: ' + boundary,
    { skip: process.platform !== 'darwin', timeout: 60000 }, async () => {
      const dir = await realpath(await mkdtemp('/tmp/lm-browser-failure-native-'));
      const runtime = await loadReferenceRuntime(process.env.LIGHTMAO_BROWSER_FAILURE_RUNTIME_ROOT,
        process.env.LIGHTMAO_BROWSER_FAILURE_RUNTIME_SHA256);
      const worker = join(runtime.identity.mode === 'frozen-release' ? runtime.identity.root : resolve('.'),
        'apps/desktop/playtest-worker.cjs');
      const sentinel = 'STALE_OBSERVATION private-host-fault-' + randomUUID();
      const bootstrap = join(dir, 'host-fault.cjs'), executable = join(dir, 'electron-fixture.sh');
      // Observer exception executes inside the native isolated world and uses the
      // real worker catch. A matching error message cannot acquire WeakMap provenance.
      await writeFile(bootstrap, `
const {app}=require('electron');let armed=true;
app.on('browser-window-created',(_event,w)=>{
  const real=w.webContents.executeJavaScriptInIsolatedWorld.bind(w.webContents);
  w.webContents.executeJavaScriptInIsolatedWorld=async(world,scripts,...args)=>{
    if(armed&&${JSON.stringify(boundary)}==='observer-exception'&&scripts[0].code.includes('globalThis.__lightmaoObserved.observe(')){
      armed=false;
      scripts=scripts.map(s=>({...s,code:s.code.replace('globalThis.__lightmaoObserved.observe',
        ${JSON.stringify('(()=>{throw Error(' + JSON.stringify(sentinel) + ')})')})}));
    }
    const result=await real(world,scripts,...args);
    if(armed&&${JSON.stringify(boundary)}==='input-unknown'&&scripts[0].code.includes('new Promise(resolve=>{let n=0;const end=')){
      armed=false;throw Error(${JSON.stringify(sentinel)});
    }
    if(armed&&${JSON.stringify(boundary)}==='input-disconnected'&&scripts[0].code.includes('new Promise(resolve=>{let n=0;const end=')){
      armed=false;w.destroy();await new Promise(()=>{});
    }
    return result;
  };
  const capture=w.webContents.capturePage.bind(w.webContents);
  w.webContents.capturePage=(...args)=>{
    if(armed&&${JSON.stringify(boundary)}==='capture-failure'){armed=false;throw Error(${JSON.stringify(sentinel)})}
    return capture(...args);
  };
  if(${JSON.stringify(boundary)}==='viewport-failure')
    w.webContents.once('did-finish-load',()=>w.setContentSize(320,240));
});require(${JSON.stringify(worker)});
`, { mode: 0o600 });
      const shellQuote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
      await writeFile(executable, '#!/bin/sh\nexec ' + shellQuote(createRequire(import.meta.url)('electron')) +
        ' ' + shellQuote(bootstrap) + ' "$@"\n', { mode: 0o700 });
      let providerRequests = 0;
      const upstream = createServer((_req, res) => {
        providerRequests++; res.writeHead(500).end('Unexpected provider call');
      });
      await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
      const api = await runtime.createApi({
        dataDir: join(dir, 'api'), demo: true, arkKey: 'unpaid-native-browser-failure',
        arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
      });
      await api.app.listen({ host: '127.0.0.1', port: 0 });
      const local = await runtime.createLocalAgent({
        dataDir: join(dir, 'agent'), apiUrl: api.app.listeningOrigin, electronPath: executable,
      });
      let evidence: Record<string, unknown> = { boundary, dir, runtime: runtime.identity };
      try {
        const auth = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
        const headers = { authorization: 'Bearer ' + auth.token };
        const project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
          payload: { name: 'Native failure diagnostic', engine: 'Web', description: '' } })).json();
        const session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
          payload: { projectId: project.id } })).json();
        // Each real key also requests a scoped resource, independently counted by
        // the host HTTP observer. No declared passed flag or model drives the result.
        const source = `<!doctype html><title>Host failure fixture</title><canvas></canvas>
<script type="application/json" data-lightmao-playtest></script><script>
let counter=0;const p=document.querySelector('[data-lightmao-playtest]');
function report(){p.textContent=JSON.stringify({state:{counter},actions:[{id:'advance',label:'Advance once',key:'SPACE',holdMs:20}]})}
addEventListener('keydown',e=>{if(e.key===' '&&e.isTrusted){counter++;report();fetch('key-report.png',{cache:'no-store'})}});report();</script>`;
        await writeFile(join(project.root, 'index.html'), source);
        await writeFile(join(project.root, 'key-report.png'),
          encodePng({ width: 1, height: 1, data: Buffer.from([255, 0, 0, 255]) }));
        const initial = await local.playtests.start(auth.user.id, project.id, session.id, {
          entry: 'index.html', goal: 'Advance exactly once', requestId: randomUUID(),
          maxSteps: 3, maxDurationSeconds: 30, audioSampleSeconds: 0,
          actionRules: [{ when: [{ field: 'counter', op: 'eq', value: 0 }], actionId: 'game:advance' }],
          stopWhen: { all: [{ field: 'counter', op: 'eq', value: 1 }] },
          assertions: [{ field: 'counter', op: 'eq', value: 1 }],
        }, auth.token, async () => {});
        const final = await local.playtests.wait(auth.user.id, initial.id);
        evidence = { ...evidence, owner: auth.user.id, projectId: project.id, sessionId: session.id,
          playtest: final, sourceSha256: createHash('sha256').update(source).digest('hex') };
        const inputUnconfirmed = boundary === 'input-unknown' || boundary === 'input-disconnected';
        assert.equal(final.status, inputUnconfirmed ? 'interrupted' : 'failed', final.error);
        assert.equal(final.inputActions, 0, 'No unacknowledged or rejected input counts as a confirmed input');
        assert(final.browserFailures?.length);
        const failure = playtestBrowserFailureSchema.parse(final.browserFailures[0]);
        assert.equal(failure.playtestId, final.id);
        assert.equal(failure.sourceSha256, final.sourceSha256);
        assert.equal(failure.disposition, 'stopped');
        assert.equal(failure.acceptance, false);
        const expected = {
          'observer-exception': ['init', 'observer-observe', 'observer-exception', 'not_executed'],
          'capture-failure': ['screenshot', 'capture-page', 'capture-failed', 'not_executed'],
          'input-unknown': ['act', 'action-settle', 'renderer-evaluation-failed', 'unknown'],
          'input-disconnected': ['act', 'rpc-response', 'worker-ended', 'unknown'],
          'viewport-failure': ['init', 'viewport-readback', 'viewport-size-mismatch', 'not_executed'],
        }[boundary];
        assert.deepEqual([failure.operation, failure.stage, failure.reason, failure.outcome], expected);
        assert.equal(final.lastObservedState?.counter, boundary === 'input-unknown' ? 1 :
          boundary === 'viewport-failure' ? undefined : 0);
        assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), source);
        const page = await local.playtests.trace(auth.user.id, final.id, 0);
        const diagnostic = await local.playtests.traceDiagnostic(auth.user.id, final.id);
        assert.equal(page.summary.browserFailures?.[0].reason, failure.reason);
        assert.equal(diagnostic.diagnostic.recentBrowserFailures![0].failure.reason, failure.reason);
        const context = playtestTraceContext(diagnostic)!;
        assert(context && context.length <= 4800);
        assert.equal(JSON.parse(context).recentBrowserFailures[0].failure.sourceSha256, final.sourceSha256);
        const tracePath = join(dir, 'agent/playtests', auth.user.id, final.id, 'trace.json');
        const trace = await readFile(tracePath, 'utf8');
        assert(!trace.includes(sentinel));
        assert(!JSON.stringify(final).includes(sentinel));
        const records = JSON.parse(trace);
        assert.equal(records.filter((r: any) => r.browserFailure).length, final.browserFailureCount);
        assert.equal(records.filter((r: any) => r.executed).length, 0);
        assert.equal(providerRequests, 0);
        assert.equal(api.store.list('usage').length, 0);
        const keyReports = final.resourceLoads?.entries.filter(f => f.path === 'key-report.png');
        const inputRequests = keyReports?.reduce((sum, row) => sum + row.requests, 0) || 0;
        assert.equal(inputRequests, inputUnconfirmed ? 1 : 0,
          'Native input report requests prove that the unknown input was never replayed');
        evidence = { ...evidence, tracePath, traceSha256: createHash('sha256').update(trace).digest('hex'),
          trace: records, keyReports, inputRequests, providerRequests, paidCalls: 0,
          fidelityAcceptance: false, fullGoalComplete: false };
      } finally {
        if (runtime.identity.mode === 'frozen-release')
          evidence.exitAuthentication = await authenticateReferenceRuntime(runtime.identity.root, runtime.identity.sha256);
        await writeFile(join(dir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        console.log(JSON.stringify({ evidence: join(dir, 'evidence.json') }));
        await local.app.close();
        await api.app.close();
        upstream.closeAllConnections();
        await new Promise<void>(done => upstream.close(() => done()));
      }
    });
}
