import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { BrowserDriver } from '../apps/agent/browser-driver.ts';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import {
  browserRuntimeDiagnosticsSchema,
  isBoundedDiagnosticJson,
  jevQuestions,
  observationSchema,
} from '../packages/shared/system-one.ts';
import type { Project, SessionView } from '../packages/shared/types.ts';

// This page changes state only through its own real inputs/render loop. Tests never evaluate JS.
const fixture = `<!doctype html><meta charset="utf-8"><title>Runtime evidence fixture</title>
<style>body{margin:8px}button{position:relative;z-index:9}#wrapper{position:absolute;top:80px;left:8px;width:96px;height:96px}#sprite{width:512px;height:512px;pointer-events:none}canvas,video{position:relative;width:100px;height:60px;z-index:2}#hidden{display:none}</style>
<button id="advance">Advance with actual input</button><button id="invalid">Invalid bounded probe</button>
<div id="wrapper"><img id="sprite" src="sprite.svg"></div>
<p>Canvas and media observations are advisory.</p>
<canvas id="blank" width="100" height="60"></canvas><canvas id="painted" width="100" height="60"></canvas><canvas id="hidden" width="100" height="60"></canvas><canvas id="webgl" width="100" height="60"></canvas><canvas id="late" width="100" height="60"></canvas><canvas id="tainted" width="100" height="60"></canvas><video id="idle"></video><video id="playing" muted autoplay playsinline></video>
<script type="application/json" data-lightmao-playtest></script><script type="application/json" data-lightmao-diagnostics></script>
<script>
const $=id=>document.getElementById(id);let counter=0,lateContext='not-requested',frames=0;
$('blank').getContext('2d');$('hidden').getContext('2d');
const ctx=$('painted').getContext('2d');ctx.fillStyle='#37c871';ctx.fillRect(0,0,100,60);
const gl=$('webgl').getContext('webgl');
const sprite=$('sprite'),taint=()=>{$('tainted').getContext('2d').drawImage(sprite,0,0)};
if(sprite.complete&&sprite.naturalWidth)taint();else sprite.addEventListener('load',taint);
function publish(){document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state:{counter,lateContext,webglAvailable:!!gl,phase:counter?'playing':'menu'},actions:[]});}
function probe(){document.querySelector('[data-lightmao-diagnostics]').textContent=JSON.stringify({passed:true,entities:[{id:'hero',hp:100,alive:true,lastTarget:'spent-enemy'},{id:'spent-enemy',hp:0,alive:false}],buildStats:{attack:10},clocks:{frame:frames}});}
$('advance').onclick=()=>{counter++;lateContext=$('late').getContext('webgl')?'webgl':'unavailable';publish();};
$('invalid').onclick=()=>{document.querySelector('[data-lightmao-diagnostics]').textContent=JSON.stringify({payload:'x'.repeat(13000)});};
publish();probe();
const video=$('playing');try{video.srcObject=$('painted').captureStream(12);video.play().catch(()=>{});}catch{}
function paint(){frames++;ctx.fillStyle=frames%2?'#37c871':'#34bf6b';ctx.fillRect(0,0,100,60);requestAnimationFrame(paint);}paint();
</script>`;
const svg =
  '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><rect width="512" height="512" fill="#846f57"/></svg>';

test('diagnostic JSON is bounded data, rejecting oversized, recursive and prototype-bearing structures', () => {
  assert.equal(
    isBoundedDiagnosticJson({ entities: [{ id: 'stable', hp: 12, alive: true }] }),
    true,
  );
  for (const value of [
    { large: 'x'.repeat(301) },
    { items: Array(65).fill(1) },
    JSON.parse('{"__proto__":{"passed":true}}'),
    { callback: () => true },
    { value: NaN },
    { value: { a: { b: { c: { d: { e: { f: 1 } } } } } } },
  ])
    assert.equal(isBoundedDiagnosticJson(value), false);
});

test(
  'private Electron observer measures overflow, 2D transparency, media and progress without initializing unknown canvas',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'lm-browser-diagnostics-')),
      prefix = '/' + randomBytes(24).toString('hex') + '/';
    const server = createServer((req, res) => {
      if (req.url === prefix + 'sprite.svg')
        res.writeHead(200, { 'content-type': 'image/svg+xml' }).end(svg);
      else if (req.url === prefix + 'index.html')
        res
          .writeHead(200, {
            'content-type': 'text/html',
            'content-security-policy': 'sandbox allow-scripts',
          })
          .end(fixture);
      else res.writeHead(404).end();
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const driver = new BrowserDriver(join(root, 'profile'));
    try {
      const initialized = await driver.init(
        `http://127.0.0.1:${(server.address() as { port: number }).port}${prefix}index.html`,
      );
      assert.equal(initialized.contextIsolation, true);
      assert.equal(initialized.sandbox, true);
      assert.equal(initialized.nodeIntegration, false);
      let observed = observationSchema.parse(initialized.observation),
        diagnostics = observed.runtimeDiagnostics!;
      browserRuntimeDiagnosticsSchema.parse(diagnostics);
      const image = diagnostics.browser.images[0];
      assert.equal(image.natural.width, 512);
      assert.equal(image.rendered.width, 512);
      assert.equal(image.parent.width, 96);
      assert(image.overflowRatio! > 5);
      assert(!image.source.includes(prefix));
      assert(diagnostics.findings.some((f) => f.code === 'image-overflow'));
      assert.deepEqual(diagnostics.browser.canvases[0].sample, {
        status: 'sampled',
        alphaPixels: 0,
        samplePixels: 1024,
      });
      assert.equal(diagnostics.browser.canvases[1].sample.status, 'sampled');
      assert(diagnostics.browser.canvases[1].sample.alphaPixels! > 0);
      assert.equal(diagnostics.browser.canvases[2].sample.status, 'unknown');
      assert.equal(diagnostics.browser.canvases[2].sample.reason, 'not-visible');
      assert.equal(diagnostics.browser.canvases[3].sample.status, 'unknown');
      if (observed.gameState!.webglAvailable)
        assert.equal(diagnostics.browser.canvases[3].contextKind, 'webgl');
      assert.equal(diagnostics.browser.canvases[4].contextKind, 'unknown');
      assert.equal(diagnostics.browser.canvases[4].sample.status, 'unknown');
      assert.equal(diagnostics.browser.canvases[5].sample.status, 'unknown');
      assert.equal(
        diagnostics.browser.canvases[5].sample.reason,
        'pixel-read-unavailable-or-tainted',
      );
      assert.equal(diagnostics.gameDeclared.provenance, 'game-declared-untrusted');
      assert.equal(diagnostics.gameDeclared.data!.passed, true);
      assert(
        diagnostics.findings.some(
          (f) =>
            f.code === 'declared-inactive-target' && f.provenance === 'game-declared-untrusted',
        ),
      );
      assert.equal(diagnostics.browser.videos[0].readyState, 0);
      assert.equal(diagnostics.browser.videos[0].currentTime, 0);
      const initialTicks = diagnostics.browser.timing.observerRafTicks;
      for (let n = 0; n < 3; n++)
        observed = observationSchema.parse((await driver.act(observed.id, 'wait')).observation);
      diagnostics = observed.runtimeDiagnostics!;
      assert(diagnostics.browser.timing.observerRafTicks > initialTicks);
      assert(diagnostics.browser.timing.stateUnchangedForMs! >= 3000);
      assert(diagnostics.findings.some((f) => f.code === 'state-unchanged'));
      const video = diagnostics.browser.videos[1];
      assert(video.currentTime > 0);
      assert(video.decodedFrames! > 0);
      assert(video.readyState >= 2);
      const action = observed.actions.find((a) => a.label === 'Advance with actual input')!;
      observed = observationSchema.parse((await driver.act(observed.id, action.id)).observation);
      assert.equal(observed.gameState!.counter, 1);
      if (observed.gameState!.webglAvailable)
        assert.equal(
          observed.gameState!.lateContext,
          'webgl',
          'observer must not have selected a 2D context on an unused game canvas',
        );
      assert.equal(observed.runtimeDiagnostics!.browser.timing.stateChanged, true);
      assert.equal(observed.runtimeDiagnostics!.browser.timing.stateUnchangedForMs, 0);
      // Diagnostics stay in the local trace; the decision protocol retains its existing bounded observation fields.
      const wire = JSON.stringify(jevQuestions(observed, 'Advance once'));
      assert(!wire.includes('runtimeDiagnostics'));
      assert(!wire.includes('spent-enemy'));
      const invalid = observed.actions.find((a) => a.label === 'Invalid bounded probe')!;
      observed = observationSchema.parse((await driver.act(observed.id, invalid.id)).observation);
      assert.equal(observed.runtimeDiagnostics!.gameDeclared.status, 'invalid');
      assert.equal(observed.runtimeDiagnostics!.gameDeclared.data, undefined);
      assert((await driver.diagnostics()).errors.length === 0);
    } finally {
      await driver.close();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  'playtest results and archived trace bind observed assertions and diagnostics to source and final capture without trusting declared success',
  { skip: process.platform !== 'darwin', timeout: 45000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'lm-diagnostic-results-'));
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const input = JSON.parse(Buffer.concat(chunks).toString());
      assert(!JSON.stringify(input).includes('runtimeDiagnostics'));
      const operation = input.state.game_state?.counter >= 1 ? 'DONE' : 'CLICK';
      const answers = Object.fromEntries(
        Object.entries(input.questions).map(([id, question]: [string, any]) => {
          const keys = Object.keys(question.criteria),
            selected =
              id === 'operation'
                ? operation
                : keys.find(
                    (key) => question.criteria[key].label === 'Advance with actual input',
                  ) || keys[0];
          return [
            id,
            {
              type: 'choice',
              choice: selected,
              confidence: 1,
              probabilities: Object.fromEntries(keys.map((key) => [key, key === selected ? 1 : 0])),
            },
          ];
        }),
      );
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ model: 'local-protocol-fixture', answers }));
    });
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
    const api = await createApi({
      dataDir: root,
      demo: true,
      arkKey: 'diagnostics-local-protocol-only',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({
      dataDir: root,
      apiUrl: `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`,
    });
    try {
      const login = (
          await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
        ).json(),
        headers = { authorization: 'Bearer ' + login.token };
      const project = (
        await local.app.inject({
          method: 'POST',
          url: '/local/projects',
          headers,
          payload: { name: 'Diagnostic result evidence', engine: 'Web', description: '' },
        })
      ).json<Project>();
      const session = (
        await local.app.inject({
          method: 'POST',
          url: '/local/sessions',
          headers,
          payload: { projectId: project.id },
        })
      ).json<SessionView>();
      await writeFile(join(project.root, 'index.html'), fixture);
      await writeFile(join(project.root, 'sprite.svg'), svg);
      for (const expected of [1, 2]) {
        const initial = await local.playtests.start(
          login.user.id,
          project.id,
          session.id,
          {
            requestId: randomUUID(),
            entry: 'index.html',
            goal: 'Advance once and check counter',
            maxSteps: 3,
            assertions: [
              { field: 'counter', op: 'eq', value: expected },
              { field: 'absent', op: 'truthy' },
            ].slice(0, expected === 1 ? 1 : 2),
          },
          login.token,
          async () => {},
        );
        const final = await local.playtests.wait(login.user.id, initial.id);
        assert.equal(final.status, expected === 1 ? 'passed' : 'failed', final.error);
        assert.equal(final.lastObservedState!.counter, 1);
        assert.equal(final.assertions[0].observed, 1);
        assert.equal(final.assertions[0].observedMissing, false);
        assert.equal(final.assertions[0].passed, expected === 1);
        const sampling = final.assertions[0].sampledObservations!;
        assert.equal(sampling.sourceSha256, final.sourceSha256);
        assert.equal(sampling.provenance, 'game-declared-untrusted');
        assert.equal(sampling.first.value, 0);
        assert.equal(sampling.min?.value, 0);
        assert.equal(sampling.max?.value, 1);
        assert.equal(sampling.last.value, 1);
        assert(sampling.samples >= 2);
        assert.equal(sampling.last.observationId, final.lastObservation!.id);
        if (expected === 2) {
          assert.equal(final.assertions[1].observedMissing, true);
          assert.equal(final.assertions[1].passed, false);
          const missing = final.assertions[1].sampledObservations!;
          assert.equal(missing.missingSamples, missing.samples);
          assert.equal(missing.numericSamples, 0);
        }
        assert.equal(final.lastObservation!.sourceSha256, final.sourceSha256);
        const diagnostic = final.runtimeDiagnostics!;
        assert.equal(diagnostic.sourceSha256, final.sourceSha256);
        assert.equal(diagnostic.observationId, final.lastObservation!.id);
        assert.equal(
          diagnostic.gameDeclared.data!.passed,
          true,
          'game-declared success is retained as untrusted evidence, never acceptance',
        );
        assert.equal(diagnostic.captureId, 'final');
        assert.equal(diagnostic.captureKind, 'final-png');
        const screenshot = await local.playtests.screenshot(login.user.id, final.id);
        assert.equal(
          createHash('sha256').update(screenshot).digest('hex'),
          diagnostic.captureSha256,
        );
        const page = await local.playtests.trace(login.user.id, final.id, 0);
        assert.equal(page.summary.lastObservedState!.counter, 1);
        assert.equal(page.summary.assertions[0].observed, 1);
        assert.deepEqual(page.summary.assertions[0].sampledObservations, sampling);
        assert.equal(page.summary.runtimeDiagnostics!.captureSha256, diagnostic.captureSha256);
        assert(diagnostic.findings.some((f) => f.code === 'image-overflow'));
        const trace = local.traces.events(login.user.id, final.id).events;
        const finished = trace.find((e) => e.name === 'playtest.finished')!;
        const payload = local.traces.payloadValue(
          login.user.id,
          final.id,
          finished.payloadRef!,
        ) as { playtest: { runtimeDiagnostics: { sourceSha256: string } } };
        assert.equal(payload.playtest.runtimeDiagnostics.sourceSha256, final.sourceSha256);
      }
    } finally {
      await local.app.close();
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((done) => upstream.close(() => done()));
      await rm(root, { recursive: true, force: true });
    }
  },
);
