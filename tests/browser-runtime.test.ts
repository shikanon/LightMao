import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BrowserDriver } from '../apps/agent/browser-driver.ts';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { freezeAgentRuntime, FROZEN_RUNTIME_REQUIRED_FILES } from '../scripts/freeze-agent-runtime.mjs';
import { BROWSER_RUNTIME_FILES, browserWorkerEntrypoint } from '../apps/agent/browser-runtime.ts';
import { PlaytestService } from '../apps/agent/playtests.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { Store } from '../packages/shared/store.ts';

test(
  'actual frozen project preview loads its module and JSON manifest, accepts input, and still blocks external connections and writes',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'lm-preview-manifest-')),
      owner = 'native-manifest-fixture',
      store = new Store(join(root, 'local.sqlite')),
      executor = new IsolatedExecutor(root),
      projects = new ProjectService(store, root),
      service = new PlaytestService(store, root, executor, projects, 'http://unreachable.invalid');
    let externalRequests = 0;
    const external = createServer((_req, res) => {
      externalRequests++;
      res.writeHead(200).end('must stay unreachable from the preview');
    });
    await new Promise<void>((done) => external.listen(0, '127.0.0.1', done));
    let driver: BrowserDriver | undefined;
    try {
      assert((await executor.ready()).available);
      const project = await projects.create(owner, {
        name: 'Manifest fixture',
        engine: 'Web',
        description: '',
      });
      await mkdir(join(project.root, 'assets'));
      await writeFile(
        join(project.root, 'assets/manifest.json'),
        JSON.stringify({ initial: 0, tag: 'verified-local-module' }),
      );
      await writeFile(
        join(project.root, 'module.js'),
        'export const tag="verified-local-module";export const increment=x=>x+1;',
      );
      await writeFile(
        join(project.root, 'index.html'),
        `<!doctype html><meta charset="utf-8"><title>Actual preview manifest</title>
<style>button{margin:40px;width:240px;height:64px}</style><button>Probe manifest</button>
<script type="application/json" data-lightmao-playtest></script><script type="module">
const state={loaded:false,count:-1,externalBlocked:false,error:''};
function publish(){document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state,actions:[]})}publish();
try{const module=await import('./module.js');const manifest=await fetch('./assets/manifest.json').then(r=>r.json());
state.loaded=manifest.tag===module.tag;state.count=manifest.initial;
document.querySelector('button').onclick=()=>{state.count=module.increment(state.count);publish()};publish();
await fetch('http://127.0.0.1:${(external.address() as { port: number }).port}/blocked',{mode:'no-cors'}).catch(()=>{state.externalBlocked=true;publish()});
}catch(e){state.error=String(e);publish()}
</script>`,
      );
      const preview = await service.createPreview(owner, project.id, 'index.html', async () => {});
      const response = await fetch(preview.url);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-security-policy')!, /connect-src 'self';/);
      const manifestUrl = new URL('./assets/manifest.json', preview.url);
      assert.deepEqual(await (await fetch(manifestUrl)).json(), {
        initial: 0,
        tag: 'verified-local-module',
      });
      await writeFile(join(project.root, 'assets/manifest.json'), '{"initial":999}');
      assert.equal(
        (await (await fetch(manifestUrl)).json()).initial,
        0,
        'The preview consumes its frozen snapshot, not later source changes',
      );
      assert.equal((await fetch(preview.url, { method: 'POST' })).status, 403);
      assert.equal((await fetch(new URL('/assets/manifest.json', preview.url))).status, 404);
      driver = new BrowserDriver(join(root, 'profile'));
      await driver.init(preview.url);
      let observation = await driver.observe();
      for (
        let i = 0;
        i < 60 && !(observation.gameState?.loaded && observation.gameState?.externalBlocked);
        i++
      ) {
        await new Promise((done) => setTimeout(done, 50));
        observation = await driver.observe();
      }
      assert.equal(observation.gameState?.error, '');
      assert.equal(observation.gameState?.loaded, true);
      assert.equal(observation.gameState?.count, 0);
      assert.equal(observation.gameState?.externalBlocked, true);
      const button = observation.actions.find((a) => a.label === 'Probe manifest');
      assert(button);
      const after = await driver.act(observation.id, button.id);
      let afterObservation = after.observation;
      for (let i = 0; i < 20 && afterObservation.gameState?.count === 0; i++) {
        await new Promise((done) => setTimeout(done, 50));
        afterObservation = await driver.observe();
      }
      assert.equal(
        afterObservation.gameState?.count,
        1,
        JSON.stringify({
          action: button,
          executed: after.executed,
          state: afterObservation.gameState,
        }),
      );
      assert.equal(externalRequests, 0);
      const record = store.get<{ folder: string }>('game-preview', preview.id, owner)!;
      await writeFile(join(record.folder, 'project/assets/manifest.json'), '{"initial":888}');
      assert.equal(
        (await fetch(manifestUrl)).status,
        409,
        'Snapshot byte tampering is still rejected',
      );
    } finally {
      await driver?.close();
      await service.close();
      await executor.close();
      store.close();
      external.closeAllConnections();
      await new Promise<void>((done) => external.close(() => done()));
      await rm(root, { recursive: true, force: true });
    }
  },
);

test('a dist-only bundle fails before spawning a renderer and reports a host packaging defect rather than a game timeout', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-browser-runtime-missing-'));
  try {
    const moduleDir = join(root, 'dist/agent');
    await mkdir(moduleDir, { recursive: true });
    assert.throws(
      () => new BrowserDriver(join(root, 'profile'), process.execPath, moduleDir),
      (e: any) => {
        assert.equal(e.code, 'BROWSER_RUNTIME_INCOMPLETE');
        assert.equal(e.outcome, 'not_started');
        assert.deepEqual(e.missingComponents, Object.values(BROWSER_RUNTIME_FILES));
        assert.match(e.message, /不是游戏源码/);
        return true;
      },
    );
    await assert.rejects(import('node:fs/promises').then((fs) => fs.stat(join(root, 'profile'))));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('source and installed layouts resolve the same complete desktop helper set; a symlink cannot masquerade as a packaged component', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-browser-runtime-layout-'));
  try {
    for (const path of Object.values(BROWSER_RUNTIME_FILES)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), 'explicit runtime layout fixture\n');
    }
    const expected = join(root, BROWSER_RUNTIME_FILES.desktopMain);
    assert.equal(browserWorkerEntrypoint(join(root, 'apps/agent')), expected);
    assert.equal(browserWorkerEntrypoint(join(root, 'dist/agent')), expected);
    const path = join(root, BROWSER_RUNTIME_FILES.playtestPreload);
    await rm(path);
    await symlink(expected, path);
    assert.throws(
      () => browserWorkerEntrypoint(join(root, 'dist/agent')),
      (e: any) =>
        e.code === 'BROWSER_RUNTIME_INCOMPLETE' &&
        e.missingComponents.includes(BROWSER_RUNTIME_FILES.playtestPreload),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test(
  'a framework-only frozen copy includes the actual desktop worker and really renders and accepts input without any Agent model or private data',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const temp = await mkdtemp(join(tmpdir(), 'lm-frozen-runtime-smoke-')),
      target = join(temp, 'release');
    const manifest = freezeAgentRuntime(process.cwd(), target);
    const prefix = '/' + randomBytes(24).toString('hex') + '/';
    const server = createServer((_req, res) =>
      res.end(
        '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Runtime smoke fixture</title><style>button{margin:40px;width:200px;height:64px}</style><button>Probe</button><script type="application/json" data-lightmao-playtest></script><script>let probes=0;function sync(){document.querySelector("[data-lightmao-playtest]").textContent=JSON.stringify({state:{probes},actions:[]})}document.querySelector("button").onclick=()=>{probes++;sync()};sync()</script>',
      ),
    );
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    let driver: BrowserDriver | undefined;
    try {
      for (const path of Object.values(BROWSER_RUNTIME_FILES))
        assert(manifest.files.some((f) => f.path === path));
      assert(
        manifest.files.every(
          (f) => f.path.startsWith('dist/') || f.path.startsWith('apps/desktop/'),
        ),
      );
      assert.equal(manifest.dataCopied, false);
      driver = new BrowserDriver(join(temp, 'profile'), undefined, join(target, 'dist/agent'));
      const ready = await driver.init(
        `http://127.0.0.1:${(server.address() as { port: number }).port}${prefix}index.html`,
      );
      assert.equal(ready.observation.gameState?.probes, 0);
      const observation = await driver.observe();
      const action = observation.actions.find((a) => a.label === 'Probe')!;
      assert(action);
      assert.equal((await driver.act(observation.id, action.id)).observation.gameState?.probes, 1);
      assert.throws(() => freezeAgentRuntime(process.cwd(), target), /already exists/);
    } finally {
      await driver?.close();
      await new Promise<void>((done) => server.close(() => done()));
      await rm(temp, { recursive: true, force: true });
    }
  },
);

test('freezing refuses recursive destinations and does not import source secrets, data or workspaces', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'lm-freeze-source-')),
    source = join(temp, 'source'),
    target = join(temp, 'release');
  try {
    for (const path of FROZEN_RUNTIME_REQUIRED_FILES) {
      await mkdir(dirname(join(source, path)), { recursive: true });
      await writeFile(join(source, path), 'fixture runtime source');
    }
    await mkdir(join(source, 'node_modules'));
    for (const path of [
      '.env',
      'docs/password.md',
      '.lightmao/local.sqlite',
      'workspaces/old-game.js',
    ]) {
      await mkdir(dirname(join(source, path)), { recursive: true });
      await writeFile(join(source, path), 'private fixture excluded from runtime');
    }
    assert.throws(
      () => freezeAgentRuntime(source, join(source, 'dist/recurse')),
      /copied runtime inputs/,
    );
    const manifest = freezeAgentRuntime(source, target);
    assert.equal(manifest.files.length, FROZEN_RUNTIME_REQUIRED_FILES.length);
    for (const path of [
      '.env',
      'docs/password.md',
      '.lightmao/local.sqlite',
      'workspaces/old-game.js',
    ])
      await assert.rejects(import('node:fs/promises').then((fs) => fs.stat(join(target, path))));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
