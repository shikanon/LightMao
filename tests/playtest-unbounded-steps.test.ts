import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { decodePng } from '../packages/shared/rgba-png.ts';
import type { PlaytestDecisionImage } from '../packages/shared/system-one.ts';
import type { Project, SessionView, PlaytestJob } from '../packages/shared/types.ts';

type Scenario = 'normal' | 'wait' | 'close' | 'stale';
const staleGame = `<!doctype html><meta charset="utf-8"><title>Canvas with stale phase</title>
<style>body{margin:0}</style><canvas width="240" height="240"></canvas>
<script type="application/json" data-lightmao-playtest>{"state":{"phase":"menu"},"actions":[{"id":"start","label":"Start","key":"ENTER","holdMs":20},{"id":"pick","label":"Pick","key":"1","holdMs":20}]}</script>
<script>let step=0;const ctx=document.querySelector('canvas').getContext('2d');
function draw(){ctx.fillStyle=['#e02020','#20c040','#2040e0'][step];ctx.fillRect(0,0,240,240);}
addEventListener('keydown',e=>{if(e.isTrusted&&e.code===['Enter','Digit1'][step]){step++;draw();}});draw();</script>`;
const game = (scenario: Scenario) =>
  scenario === 'stale'
    ? staleGame
    : `<!doctype html><meta charset="utf-8"><title>Actual canvas playtest</title>
<canvas width="240" height="240"></canvas><script type="application/json" data-lightmao-playtest></script>
<script>const ctx=document.querySelector('canvas').getContext('2d');let inputs=0;
function publish(){document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state:{scenario:'${scenario}',phase:inputs>=70?'won':inputs?'battle':'menu',inputs},actions:${scenario === 'normal' || scenario === 'close' ? 'inputs<70' : 'inputs===0'}?[{id:'advance',label:'Advance actual game with space',key:'SPACE',holdMs:20}]:[]});}
addEventListener('keydown',event=>{if(event.key===' '&&!event.repeat){inputs++;publish();${scenario === 'close' ? 'window.close();' : ''}}});
let frame=0;function render(){frame++;ctx.fillStyle=frame%2?'#284467':'#294568';ctx.fillRect(0,0,240,240);ctx.fillStyle='#efbc62';ctx.fillRect(10,120,Math.max(4,inputs*3),10);requestAnimationFrame(render);}publish();render();</script>`;

async function setup(scenario: Scenario) {
  const root = await mkdtemp(join(tmpdir(), 'lm-unbounded-playtest-'));
  let decisions = 0;
  const frames: { capture: PlaytestDecisionImage['capture']; bytes: Buffer; phase: string }[] = [];
  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const input = JSON.parse(raw);
    decisions++;
    const multimodal = Array.isArray(input.state),
      evidence = multimodal ? input.state[0].text : input.state,
      state = evidence.game_state || {};
    if (scenario === 'stale' && multimodal) {
      const image = input.state[1];
      if (image?.type === 'image' && image.image_url.startsWith('data:image/jpeg;base64,'))
        frames.push({
          capture: evidence.screen_capture,
          bytes: Buffer.from(image.image_url.slice('data:image/jpeg;base64,'.length), 'base64'),
          phase: state.phase,
        });
    }
    const distinctFrames = new Set(frames.map((frame) => frame.capture.sha256)).size,
      operation =
        state.inputs >= 70 || (scenario === 'stale' && distinctFrames >= 3)
          ? 'DONE'
          : scenario === 'wait' && state.inputs >= 1
            ? 'WAIT'
            : 'PRESS_KEY';
    const answers = Object.fromEntries(
      Object.entries(input.questions).map(([id, question]: [string, any]) => {
        const keys = Object.keys(question.criteria),
          selected =
            id === 'operation'
              ? operation
              : id === 'press_key_target' && scenario === 'stale' && distinctFrames === 2
                ? 'game:pick'
                : keys[0];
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
      .end(JSON.stringify({ model: 'local-system-one-canvas-fixture', answers }));
  });
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({
    dataDir: root,
    demo: true,
    arkKey: 'unbilled-protocol-only',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3`,
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({
    dataDir: root,
    apiUrl: `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`,
  });
  const login = (
      await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
    ).json(),
    headers = { authorization: 'Bearer ' + login.token };
  const project = (
    await local.app.inject({
      method: 'POST',
      url: '/local/projects',
      headers,
      payload: { name: 'Canvas ' + scenario, engine: 'Web', description: '' },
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
  await writeFile(join(project.root, 'index.html'), game(scenario));
  const input = {
    requestId: randomUUID(),
    entry: 'index.html',
    goal: 'Reach the real 70th input and win',
    assertions: [{ field: 'inputs', op: 'eq', value: 70 }],
  };
  const start = (options: Record<string, unknown> = {}) =>
    local.playtests.start(
      login.user.id,
      project.id,
      session.id,
      { ...input, ...options },
      login.token,
      async () => {},
    );
  const wait = (id: string) => local.playtests.wait(login.user.id, id);
  return {
    local,
    owner: login.user.id,
    frames,
    start,
    wait,
    decisions: () => decisions,
    async close() {
      await local.app.close();
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((done) => upstream.close(() => done()));
      await rm(root, { recursive: true, force: true });
    },
  };
}
const darwin = { skip: process.platform !== 'darwin' };

test(
  'the Canvas decision receives the actual current frame even when the game publishes a stale phase',
  { ...darwin, timeout: 30000 },
  async () => {
    const f = await setup('stale');
    try {
      const started = await f.start({
        goal: 'Start and pick once using the actual controls',
        maxSteps: 4,
        viewport: { width: 240, height: 240 },
        audioSampleSeconds: 0,
        assertions: [{ field: 'phase', op: 'eq', value: 'won' }],
      });
      const final = await f.wait(started.id);
      assert.equal(final.inputActions, 2);
      assert.equal(f.frames.length, 3);
      assert.equal(new Set(f.frames.map((frame) => frame.capture.observationId)).size, 3);
      for (const { capture, bytes, phase } of f.frames) {
        assert.equal(phase, 'menu');
        assert.equal(capture.sourceSha256, final.sourceSha256);
        assert.equal(bytes.length, capture.bytes);
        assert.equal(createHash('sha256').update(bytes).digest('hex'), capture.sha256);
        assert.deepEqual(
          (await f.local.playtests.capture(f.owner, final.id, capture.id)).bytes,
          bytes,
        );
      }
      const png = decodePng(await f.local.playtests.screenshot(f.owner, final.id));
      const [red, green, blue] = png.data.subarray(0, 3);
      assert(blue > 150 && blue - Math.max(red, green) > 60, 'the real Digit1 effect is blue');
      assert.equal(final.completionReason, 'model-done');
      assert.equal(final.status, 'failed');
      assert.equal(final.assertions[0].observed, 'menu');
      assert.equal(final.assertions[0].passed, false);
      const page = await f.local.playtests.trace(f.owner, final.id, 0);
      const decision = page.diagnostic!.recentDecisions.at(-1)!;
      assert.deepEqual(decision.decisionImage, {
        present: true,
        complete: true,
        value: { status: 'sent', capture: f.frames[2].capture },
      });
      const trace = f.local.traces.events(f.owner, final.id).events;
      const request = trace.find((event) => event.kind === 'model.decision.request')!;
      const payload = f.local.traces.payloadValue(f.owner, final.id, request.payloadRef!);
      const archived = JSON.stringify(payload);
      assert(archived.includes(f.frames[0].capture.sha256));
      assert(!archived.includes('data:image/jpeg;base64,'));
    } finally {
      await f.close();
    }
  },
);

test(
  'omitting maxSteps completes 70 real Canvas game inputs; explicit short experiments remain bounded and idempotent',
  { ...darwin, timeout: 30000 },
  async () => {
    const f = await setup('normal');
    try {
      const start = await f.start(),
        passed = await f.wait(start.id);
      assert.equal(passed.status, 'passed', passed.error);
      assert.equal(passed.steps, 71);
      assert.equal(passed.inputActions, 70);
      assert.equal(passed.lastObservedState!.inputs, 70);
      assert.equal(passed.assertions[0].observed, 70);
      assert.equal(passed.assertions[0].passed, true);
      assert.equal(passed.limits!.maxSteps, undefined);
      assert.equal(passed.limits!.maxDurationSeconds, 180);
      assert.equal(passed.runtimeDiagnostics!.browser.canvases[0].sample.status, 'sampled');
      assert(passed.runtimeDiagnostics!.browser.canvases[0].sample.alphaPixels! > 0);
      const before = f.decisions();
      assert.equal((await f.start()).id, start.id);
      assert.equal(f.decisions(), before);
      const limitedInput = { requestId: randomUUID(), maxSteps: 3 },
        limited = await f.start(limitedInput),
        failed = await f.wait(limited.id);
      assert.equal(failed.status, 'failed');
      assert.match(failed.error!, /步数/);
      assert.equal(failed.steps, 3);
      assert.equal(failed.inputActions, 3);
      assert.equal(failed.lastObservedState!.inputs, 3);
      assert.equal(failed.assertions[0].observed, 3);
      assert.equal(failed.limits!.maxSteps, 3);
      const limitedDecisions = f.decisions();
      assert.equal((await f.start(limitedInput)).id, limited.id);
      assert.equal(f.decisions(), limitedDecisions);
    } finally {
      await f.close();
    }
  },
);

test(
  'cancelling an unlimited actual playtest preserves confirmed state and never replays its settled intent',
  { ...darwin, timeout: 12000 },
  async () => {
    const f = await setup('wait');
    try {
      const start = await f.start();
      let running: PlaytestJob | undefined;
      const until = Date.now() + 7000;
      while (Date.now() < until) {
        running = f.local.playtests.get(f.owner, start.id);
        if (running.inputActions === 1 && running.steps >= 3) break;
        await delay(20);
      }
      assert.equal(running!.inputActions, 1);
      f.local.playtests.stop(f.owner, start.id);
      const stopped = await f.wait(start.id);
      assert.equal(stopped.status, 'interrupted');
      assert.equal(stopped.lastObservedState!.inputs, 1);
      assert.equal(stopped.assertions[0].observed, 1);
      const before = f.decisions();
      assert.equal((await f.start()).id, start.id);
      await delay(40);
      assert.equal(f.decisions(), before);
    } finally {
      await f.close();
    }
  },
);

test(
  'an unknown native input outcome is interrupted and never automatically replayed',
  { ...darwin, timeout: 15000 },
  async () => {
    const f = await setup('close');
    try {
      const start = await f.start(),
        unknown = await f.wait(start.id);
      assert.equal(unknown.status, 'interrupted', unknown.error);
      assert.match(unknown.error!, /结果未确认/);
      assert.equal(unknown.inputActions, 0, 'unconfirmed input cannot be counted as verified');
      assert.equal(f.decisions(), 1);
      const before = f.decisions();
      assert.equal((await f.start()).id, start.id);
      await delay(40);
      assert.equal(f.decisions(), before);
    } finally {
      await f.close();
    }
  },
);

test(
  'a 30-second experiment timeout retains last actual evidence without treating animation ticks as gameplay progress',
  { ...darwin, timeout: 45000 },
  async () => {
    const f = await setup('wait');
    try {
      const began = Date.now(),
        start = await f.start({ maxDurationSeconds: 30 }),
        timedOut = await f.wait(start.id);
      assert.equal(timedOut.status, 'interrupted', timedOut.error);
      assert.match(timedOut.error!, /实验时长/);
      assert(Date.now() - began >= 29000);
      assert.equal(timedOut.inputActions, 1);
      assert.equal(timedOut.lastObservedState!.inputs, 1);
      assert.equal(timedOut.assertions[0].observed, 1);
      assert(
        timedOut.steps > 15,
        'constant declared state during a real animation must not introduce an arbitrary no-progress cutoff',
      );
      assert(timedOut.runtimeDiagnostics!.browser.timing.observerRafTicks > 0);
      assert(timedOut.runtimeDiagnostics!.findings.some((f) => f.code === 'state-unchanged'));
      const before = f.decisions();
      assert.equal((await f.start({ maxDurationSeconds: 30 })).id, start.id);
      await delay(40);
      assert.equal(f.decisions(), before);
    } finally {
      await f.close();
    }
  },
);
