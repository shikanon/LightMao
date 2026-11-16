import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { BrowserDriver } from '../apps/agent/browser-driver.ts';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { decodePng } from '../packages/shared/rgba-png.ts';
import {
  browserRuntimeDiagnosticsSchema,
  observationSchema,
  playtestViewportReceiptSchema,
  type PlaytestViewportReceipt,
} from '../packages/shared/system-one.ts';
import type { Project, SessionView } from '../packages/shared/types.ts';

function page(width: number, height: number) {
  return `<!doctype html><meta charset="utf-8"><title>Full viewport input fixture</title>
<style>html,body{margin:0;padding:0;overflow:hidden}canvas{display:block;width:${width}px;height:${height}px}button{position:absolute;left:100px;top:${height - 100}px;width:240px;height:48px;background:#fff;color:#000}</style>
<canvas width="${width}" height="${height}"></canvas><button>Bottom actual input</button>
<script type="application/json" data-lightmao-playtest></script><script>
const canvas=document.querySelector('canvas'),ctx=canvas.getContext('2d');
ctx.fillStyle='#e02020';ctx.fillRect(0,0,${width},${height});
ctx.fillStyle='#20c040';ctx.fillRect(0,${height / 2},${width},${height / 2});
let clicked=0;function publish(){document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state:{clicked,phase:clicked?'won':'ready'},actions:[]})}
document.querySelector('button').onclick=()=>{clicked++;ctx.fillStyle='#2040e0';ctx.fillRect(0,${height - 32},${width},32);publish()};publish();</script>`;
}
const native = { skip: process.platform !== 'darwin', timeout: 45000 };
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function verifyCapture(bytes: Buffer, viewport: PlaytestViewportReceipt, clicked: boolean) {
  const image = decodePng(bytes);
  assert.equal(viewport.sizing, 'content-viewport');
  assert.equal(viewport.viewportMatchesRequest, true);
  assert.equal(viewport.innerWidth, viewport.requestedViewport.width);
  assert.equal(viewport.innerHeight, viewport.requestedViewport.height);
  assert.equal(viewport.contentBounds.width, viewport.innerWidth);
  assert.equal(viewport.contentBounds.height, viewport.innerHeight);
  assert.equal(viewport.capture?.width, image.width);
  assert.equal(viewport.capture?.height, image.height);
  assert.equal(viewport.capture?.viewportStable, true);
  assert.equal(viewport.capture?.matchesViewport, true);
  assert(Math.abs(image.width - viewport.innerWidth * viewport.devicePixelRatio) <= 1);
  assert(Math.abs(image.height - viewport.innerHeight * viewport.devicePixelRatio) <= 1);
  const pixel = (cssX: number, cssY: number) => {
    const x = Math.floor((cssX / viewport.innerWidth) * image.width),
      y = Math.floor((cssY / viewport.innerHeight) * image.height),
      i = (y * image.width + x) * 4;
    return Array.from(image.data.subarray(i, i + 4));
  };
  const dominant = (rgba: number[], channel: number, message: string) => {
    // Native macOS PNGs can be display-color-managed; verify distinct painted regions,
    // not an accidental assumption that display RGB equals the CSS sRGB triplet exactly.
    assert.equal(rgba[3], 255, message);
    assert(rgba[channel] > 150, message + ': ' + rgba.join(','));
    assert(
      rgba.slice(0, 3).every((value, i) => i === channel || rgba[channel] - value > 60),
      message + ': ' + rgba.join(','),
    );
  };
  dominant(pixel(20, 20), 0, 'Original top canvas pixels remain red');
  dominant(
    pixel(20, viewport.innerHeight - 10),
    clicked ? 2 : 1,
    'Actual bottom pixels retain green or the blue real-click effect; never stretch a crop',
  );
}
async function artifact(name: string, bytes: Buffer, receipt: unknown) {
  if (!process.env.LIGHTMAO_QA_ARTIFACT_DIR) return;
  await mkdir(process.env.LIGHTMAO_QA_ARTIFACT_DIR, { recursive: true });
  await writeFile(join(process.env.LIGHTMAO_QA_ARTIFACT_DIR, name + '.png'), bytes);
  await writeFile(
    join(process.env.LIGHTMAO_QA_ARTIFACT_DIR, name + '.json'),
    JSON.stringify({ pngSha256: hash(bytes), ...Object(receipt) }, null, 2),
  );
}

for (const viewport of [
  { width: 640, height: 480 },
  { width: 720, height: 1558 },
])
  test(
    `real Electron preserves the full ${viewport.width}x${viewport.height} CSS viewport and bottom native input`,
    native,
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'lm-viewport-')),
        prefix = '/' + randomBytes(24).toString('hex') + '/';
      const server = createServer((_req, res) =>
        res
          .writeHead(200, { 'content-type': 'text/html' })
          .end(page(viewport.width, viewport.height)),
      );
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      const driver = new BrowserDriver(join(root, 'profile'));
      try {
        const ready = await driver.init(
          `http://127.0.0.1:${(server.address() as { port: number }).port}${prefix}index.html`,
          false,
          viewport,
        );
        assert(ready.sandbox && ready.contextIsolation && !ready.nodeIntegration);
        let observation = observationSchema.parse(ready.observation);
        assert.deepEqual(
          observation.runtimeDiagnostics!.viewportReceipt!.requestedViewport,
          viewport,
        );
        const legacy = { ...observation.runtimeDiagnostics };
        delete legacy.viewportReceipt;
        browserRuntimeDiagnosticsSchema.parse(legacy);
        const before = await driver.screenshot();
        verifyCapture(
          Buffer.from(before.base64, 'base64'),
          playtestViewportReceiptSchema.parse(before.viewportReceipt),
          false,
        );
        const button = observation.actions.find((a) => a.label === 'Bottom actual input');
        assert(button, 'Bottom button must be observed inside the real viewport');
        await assert.rejects(
          () => driver.act(observation.id, 'unobserved:eval'),
          (e: any) => e.outcome === 'not_executed',
        );
        await assert.rejects(
          () => driver.request('eval', { code: 'document.body.remove()' }),
          (e: any) => e.outcome === 'not_executed',
        );
        const previous = observation.id;
        observation = observationSchema.parse(
          (await driver.act(observation.id, button.id)).observation,
        );
        assert.equal(observation.gameState?.clicked, 1);
        assert.equal(observation.recentActions?.at(-1)?.operation, 'CLICK');
        await assert.rejects(
          () => driver.act(previous, button.id),
          (e: any) => e.outcome === 'not_executed',
        );
        const after = await driver.screenshot(),
          bytes = Buffer.from(after.base64, 'base64');
        const receipt = playtestViewportReceiptSchema.parse(after.viewportReceipt);
        verifyCapture(bytes, receipt, true);
        assert.deepEqual(after.errors, []);
        await artifact(`viewport-${viewport.width}x${viewport.height}`, bytes, {
          viewportReceipt: receipt,
          state: observation.gameState,
          nativeInput: observation.recentActions,
        });
      } finally {
        await driver.close();
        await new Promise<void>((done) => server.close(() => done()));
        await rm(root, { recursive: true, force: true });
      }
    },
  );

test(
  'registered monitor captures retain outer-window sizing and report actual content dimensions without claiming a game viewport',
  native,
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'lm-monitor-viewport-'));
    const server = createServer((_req, res) =>
      res.writeHead(200, { 'content-type': 'text/html' }).end(page(640, 480)),
    );
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const driver = new BrowserDriver(join(root, 'profile'));
    try {
      await driver.initMonitor(
        `http://127.0.0.1:${(server.address() as { port: number }).port}/monitor`,
      );
      const observation = observationSchema.parse(await driver.observe());
      const shot = await driver.monitorScreenshot(),
        receipt = playtestViewportReceiptSchema.parse(shot.viewportReceipt),
        image = decodePng(Buffer.from(shot.base64, 'base64'));
      assert.equal(receipt.sizing, 'outer-window');
      assert.deepEqual(receipt.requestedViewport, { width: 1040, height: 760 });
      assert.equal(receipt.windowBounds.width, 1040);
      assert.equal(receipt.windowBounds.height, 760);
      assert.equal(receipt.innerWidth, receipt.contentBounds.width);
      assert.equal(receipt.innerHeight, receipt.contentBounds.height);
      assert(
        receipt.innerHeight < receipt.requestedViewport.height,
        'Native frame remains outside monitor content, preserving existing semantics',
      );
      assert.equal(receipt.viewportMatchesRequest, false);
      assert.equal(receipt.capture!.width, image.width);
      assert.equal(receipt.capture!.height, image.height);
      assert.equal(receipt.capture!.matchesViewport, true);
      const button = observation.actions.find((a) => a.label === 'Bottom actual input')!;
      assert(button);
      await assert.rejects(
        () => driver.act(observation.id, button.id),
        (e: any) => e.outcome === 'not_executed',
      );
    } finally {
      await driver.close();
      await new Promise<void>((done) => server.close(() => done()));
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  'a real host-constrained game window fails explicitly with measured dimensions instead of returning a clipped success',
  native,
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'lm-viewport-constrained-')),
      prefix = '/' + randomBytes(24).toString('hex') + '/';
    const server = createServer((_req, res) =>
      res.writeHead(200, { 'content-type': 'text/html' }).end(page(720, 1558)),
    );
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const bootstrap = join(root, 'constraint.cjs');
    // Host-only fixture: reproduce a platform/window constraint through an actual native resize.
    // No renderer evaluation or model-supplied code is accepted by the worker.
    await writeFile(
      bootstrap,
      `const {app}=require('electron');app.once('browser-window-created',(_e,w)=>w.webContents.once('did-finish-load',()=>w.setContentSize(320,240)));require(${JSON.stringify(resolve('apps/desktop/playtest-worker.cjs'))});`,
    );
    const require = createRequire(import.meta.url);
    const child = spawn(
      require('electron'),
      [bootstrap, '--lightmao-playtest-profile=' + join(root, 'profile')],
      {
        env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    const exited = once(child, 'exit');
    child.stderr.resume();
    const lines = createInterface({ input: child.stdout });
    try {
      const reply = once(lines, 'line', { signal: AbortSignal.timeout(20000) });
      child.stdin.write(
        JSON.stringify({
          id: 1,
          op: 'init',
          url: `http://127.0.0.1:${(server.address() as { port: number }).port}${prefix}index.html`,
          viewport: { width: 720, height: 1558 },
        }) + '\n',
      );
      const response = JSON.parse((await reply)[0]);
      assert.equal(response.ok, false);
      assert.equal(response.outcome, 'not_executed');
      assert.match(response.error, /^VIEWPORT_SIZE_MISMATCH/);
      const receipt = playtestViewportReceiptSchema.parse(response.viewportReceipt);
      assert.equal(receipt.viewportMatchesRequest, false);
      assert.deepEqual(receipt.requestedViewport, { width: 720, height: 1558 });
      assert.equal(receipt.innerWidth, 320);
      assert.equal(receipt.innerHeight, 240);
      assert.equal(
        response.result,
        undefined,
        'No clipped screenshot or successful observation is returned',
      );
    } finally {
      child.stdin.end();
      await exited;
      lines.close();
      await new Promise<void>((done) => server.close(() => done()));
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  'portrait viewport receipts persist with source/capture SHA in actual PlaytestJob, summary and Trace',
  native,
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'lm-viewport-trace-'));
    const upstream = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { state, questions } = JSON.parse(body),
        done = state.game_state?.clicked === 1;
      const answers = Object.fromEntries(
        Object.entries(questions).map(([id, q]) => {
          const criteria = (q as { criteria: Record<string, any> }).criteria,
            keys = Object.keys(criteria),
            selected =
              id === 'operation'
                ? done
                  ? 'DONE'
                  : 'CLICK'
                : keys.find((key) => criteria[key].label === 'Bottom actual input') || keys[0];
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
        .end(JSON.stringify({ model: 'local-viewport-protocol-fixture', answers }));
    });
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
    const api = await createApi({
      dataDir: root,
      demo: true,
      arkKey: 'local-viewport-fixture-only',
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
          payload: { name: 'Viewport evidence fixture', engine: 'Web', description: '' },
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
      await writeFile(join(project.root, 'index.html'), page(720, 1558));
      const initial = await local.playtests.start(
        login.user.id,
        project.id,
        session.id,
        {
          requestId: randomUUID(),
          entry: 'index.html',
          goal: 'Click the bottom button in the full portrait viewport',
          maxSteps: 3,
          viewport: { width: 720, height: 1558 },
          assertions: [{ field: 'clicked', op: 'eq', value: 1 }],
        },
        login.token,
        async () => {},
      );
      const final = await local.playtests.wait(login.user.id, initial.id);
      assert.equal(final.status, 'passed', final.error);
      assert.equal(final.inputActions, 1);
      const diagnostics = final.runtimeDiagnostics!,
        receipt = playtestViewportReceiptSchema.parse(diagnostics.viewportReceipt),
        screenshot = await local.playtests.screenshot(login.user.id, final.id);
      verifyCapture(screenshot, receipt, true);
      assert.equal(diagnostics.sourceSha256, final.sourceSha256);
      assert.equal(diagnostics.captureId, 'final');
      assert.equal(diagnostics.captureSha256, hash(screenshot));
      assert.equal(final.screenshotSha256, hash(screenshot));
      const trace = await local.playtests.trace(login.user.id, final.id, 0);
      assert.deepEqual(trace.summary.runtimeDiagnostics?.viewportReceipt, receipt);
      const events = local.traces.events(login.user.id, final.id).events;
      const finished = events.find((event) => event.name === 'playtest.finished')!;
      const payload = local.traces.payloadValue(login.user.id, final.id, finished.payloadRef!) as {
        playtest: { runtimeDiagnostics: typeof diagnostics };
      };
      assert.deepEqual(payload.playtest.runtimeDiagnostics.viewportReceipt, receipt);
      assert.equal(payload.playtest.runtimeDiagnostics.sourceSha256, final.sourceSha256);
      const captureEvent = events.find((event) => event.name === '浏览器实际观测')!;
      const capturePayload = local.traces.payloadValue(
        login.user.id,
        final.id,
        captureEvent.payloadRef!,
      ) as { viewportReceipt: PlaytestViewportReceipt; sourceVersion: string };
      assert.equal(capturePayload.viewportReceipt.capture?.matchesViewport, true);
      assert.equal(capturePayload.sourceVersion, final.sourceSha256);
      await artifact('viewport-playtest-trace', screenshot, {
        viewportReceipt: receipt,
        playtestId: final.id,
        sourceSha256: final.sourceSha256,
        screenshotSha256: final.screenshotSha256,
        captureId: diagnostics.captureId,
        status: final.status,
      });
    } finally {
      await local.app.close();
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((done) => upstream.close(() => done()));
      await rm(root, { recursive: true, force: true });
    }
  },
);
