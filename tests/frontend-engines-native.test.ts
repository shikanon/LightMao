import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, mkdir, symlink, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { unzipSync } from 'fflate';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { createFrontendEngineTools } from '../apps/agent/frontend-engine-tools.ts';
import { createWebGuidanceTools } from '../apps/agent/web-guidance-tools.ts';
import { BrowserDriver } from '../apps/agent/browser-driver.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { PlaytestService } from '../apps/agent/playtests.ts';
import { Store } from '../packages/shared/store.ts';
import { decodePng } from '../apps/agent/game-asset-pixels.ts';
import { writeBrowserGamePackage } from './helpers/browser-game-package.ts';
import { createApi } from '../apps/api/server.ts';
import type { Skill } from '../packages/shared/types.ts';
import { frontendDevelopmentSkills } from '../packages/shared/frontend-development-skills.ts';
import { parseSkill } from '../packages/skills/format.ts';
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const data = (result: any) => JSON.parse(result.content[0].text);

test('native frontend library import is immutable, scoped and separate from asset JS writes',
  { skip: process.platform !== 'darwin', timeout: 30000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-frontend-package-'));
    const root = join(dir, 'project'), executor = new IsolatedExecutor(dir);
    await mkdir(root);
    let permitted = true;
    let queuedPrecheck: (() => void) | undefined;
    try {
      const [tool] = createFrontendEngineTools({ root, executor, allowed: ['prepare_frontend_engine'],
        beforeCommit: async path => {
          if (!permitted || !path.startsWith('runtime/')) throw Error('write scope revoked');
          if (path === 'runtime/queued') queuedPrecheck?.();
        } });
      assert.equal(createFrontendEngineTools({ root, executor, allowed: [], beforeCommit: async () => {} }).length, 0);
      const args = { engine: 'threejs', outputDir: 'runtime/three' };
      const first = data(await tool.execute('first', args));
      assert.equal(first.reused, false);
      assert.equal(first.grantsAcceptance, false);
      assert.equal(first.version, '0.187.0');
      assert.equal(hash(await readFile(join(root, first.path))), first.sha256);
      assert.equal(data(await tool.execute('again', args)).reused, true);
      await writeFile(join(root, first.path), 'user-owned-different-bytes');
      await assert.rejects(() => tool.execute('overwrite', args), /不同素材|新.*outputDir/);
      assert.equal(await readFile(join(root, first.path), 'utf8'), 'user-owned-different-bytes');
      await mkdir(join(root, 'runtime/partial'));
      await assert.rejects(() => tool.execute('partial', { ...args, outputDir: 'runtime/partial' }), /未完成/);
      await symlink(dir, join(root, 'runtime/escape'));
      await assert.rejects(() => tool.execute('escape', { ...args, outputDir: 'runtime/escape/lib' }));
      await assert.rejects(() => tool.execute('traverse', { ...args, outputDir: '../outside' }));
      permitted = false;
      await assert.rejects(() => tool.execute('revoked', { ...args, outputDir: 'runtime/revoked' }), /revoked/);
      assert(!(await readdir(join(root, 'runtime'))).includes('revoked'));
      permitted = true;
      let release!: () => void;
      const queue = executor.exclusive(root, () => new Promise<void>(done => { release = done; }));
      const prechecked = new Promise<void>(done => { queuedPrecheck = done; });
      const queued = tool.execute('queued', { ...args, outputDir: 'runtime/queued' });
      await prechecked;
      permitted = false; release(); await queue;
      await assert.rejects(() => queued, /revoked/);
      assert(!(await readdir(join(root, 'runtime'))).includes('queued'));
      await assert.rejects(() => executor.file(root, true, 'commit_game_asset_bundle', {
        outputDir: 'runtime/asset-abuse',
        files: ['three.mjs', 'manifest.json', 'license.txt'].map(path => ({
          path, base64: Buffer.from('forbidden').toString('base64'), sha256: hash(Buffer.from('forbidden')),
        })),
      }), /文件名/);
    } finally { await executor.close(); await rm(dir, { recursive: true, force: true }); }
  });

test('actual isolated Three.js scene renders colored geometry, accepts movement and restart, freezes and exports exact library bytes',
  { skip: process.platform !== 'darwin', timeout: 45000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-three-render-')), owner = 'native-three';
    const store = new Store(join(dir, 'local.sqlite')), executor = new IsolatedExecutor(dir);
    const projects = new ProjectService(store, dir);
    const service = new PlaytestService(store, dir, executor, projects, 'http://unreachable.invalid');
    let driver: BrowserDriver | undefined;
    try {
      const project = await projects.create(owner, { name: 'Three renderer fixture', engine: 'Three.js', description: '' });
      const [tool] = createFrontendEngineTools({ root: project.root, executor,
        allowed: ['prepare_frontend_engine'], beforeCommit: async () => {} });
      const library = data(await tool.execute('prepare', { engine: 'threejs', outputDir: 'runtime/three' }));
      await writeFile(join(project.root, 'index.html'), `<!doctype html><meta charset="utf-8">
<style>body{margin:0;background:#10141e}canvas{display:block}button{position:absolute;top:8px}</style>
<button>Restart 3D</button><script type="application/json" data-lightmao-playtest></script>
<script type="module">
import * as THREE from './runtime/three/three.mjs';
let renderer,mesh,scene,camera,x=0,frames=0,error='',previous=performance.now(),times=[];
function publish(){document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({
state:{x,frames,error,renderer:renderer?.getContext().getParameter(renderer.getContext().VERSION),calls:renderer?.info.render.calls,
triangles:renderer?.info.render.triangles,frameMs:times.slice(-30)},
actions:[{id:'move',label:'Move cube right',key:'RIGHT',holdMs:40}]})}
publish();
try{
renderer=new THREE.WebGLRenderer({antialias:true});renderer.setSize(640,360);renderer.setPixelRatio(1);
document.body.append(renderer.domElement);scene=new THREE.Scene();scene.background=new THREE.Color('#10141e');
camera=new THREE.PerspectiveCamera(45,640/360,0.1,100);camera.position.set(0,1,5);camera.lookAt(0,0,0);
mesh=new THREE.Mesh(new THREE.BoxGeometry(1.5,1.5,1.5),new THREE.MeshBasicMaterial({color:0xff7028}));mesh.rotation.set(0.35,0.4,0);scene.add(mesh);
addEventListener('keydown',e=>{if(e.key==='ArrowRight'){x+=0.6;mesh.position.x=x;publish()}});
document.querySelector('button').onclick=()=>{x=0;mesh.position.x=0;publish()};
renderer.setAnimationLoop(()=>{const now=performance.now();times.push(now-previous);previous=now;frames++;renderer.render(scene,camera);publish()});
}catch(e){error=String(e);publish()}
</script>`);
      const preview = await service.createPreview(owner, project.id, 'index.html', async () => {});
      const libraryUrl = new URL(library.path, preview.url);
      assert.equal(hash(Buffer.from(await (await fetch(libraryUrl)).arrayBuffer())), library.sha256);
      driver = new BrowserDriver(join(dir, 'profile'));
      let observation = (await driver.init(preview.url)).observation;
      for (let i = 0; i < 40 && Number(observation.gameState?.frames ?? 0) < 3; i++) {
        await new Promise(done => setTimeout(done, 50)); observation = await driver.observe();
      }
      assert.equal(observation.gameState?.error, '');
      assert.match(String(observation.gameState?.renderer), /WebGL/);
      assert(Number(observation.gameState?.triangles) >= 12);
      const screenshot = await driver.screenshot();
      assert.deepEqual(screenshot.errors, []);
      const pixels = await decodePng(Buffer.from(screenshot.base64, 'base64'));
      let orange = 0;
      for (let i = 0; i < pixels.data.length; i += 4)
        if (pixels.data[i] > 180 && pixels.data[i + 1] > 40 && pixels.data[i + 1] < 180 && pixels.data[i + 2] < 100) orange++;
      assert(orange > 1000, 'Actual rendered geometry must be visible in the screenshot');
      const move = observation.actions.find(a => a.id === 'game:move')!;
      assert(move);
      observation = (await driver.act(observation.id, move.id)).observation;
      assert(Number(observation.gameState?.x) >= 0.6);
      const moved = await driver.screenshot();
      assert.notEqual(hash(Buffer.from(moved.base64, 'base64')), hash(Buffer.from(screenshot.base64, 'base64')));
      const reset = observation.actions.find(a => a.label === 'Restart 3D')!;
      observation = (await driver.act(observation.id, reset.id)).observation;
      assert.equal(observation.gameState?.x, 0);
      await writeFile(join(project.root, library.path), 'changed-source');
      assert.equal(hash(Buffer.from(await (await fetch(libraryUrl)).arrayBuffer())), library.sha256);
      const record = store.get<{ folder: string; source: { files: any[] } }>('game-preview', preview.id, owner)!;
      const snapshot = await executor.file<{ files: any[] }>(join(record.folder, 'project'), false, 'fingerprint_project', {});
      const zipPath = join(dir, 'three-fixture.zip');
      await writeBrowserGamePackage(zipPath, snapshot.files, async file => {
        const bytes = await readFile(join(record.folder, 'project', file.path));
        assert.equal(hash(bytes), file.sha256); return bytes;
      }, new AbortController().signal);
      const zip = unzipSync(await readFile(zipPath));
      assert.equal(hash(Buffer.from(zip[library.path])), library.sha256);
      assert(zip['runtime/three/license.txt']);
      await writeFile(join(record.folder, 'project', library.path), 'tampered-snapshot');
      assert.equal((await fetch(libraryUrl)).status, 409);
      if (process.env.LIGHTMAO_QA_ARTIFACT_DIR) {
        const output = process.env.LIGHTMAO_QA_ARTIFACT_DIR;
        await mkdir(output, { recursive: true });
        await writeFile(join(output, 'three-native.png'), Buffer.from(screenshot.base64, 'base64'));
        await writeFile(join(output, 'three-moved.png'), Buffer.from(moved.base64, 'base64'));
        await writeFile(join(output, 'three-receipt.json'), JSON.stringify({
          engine: 'Three.js', version: library.version, librarySha256: library.sha256,
          renderedOrangePixels: orange, state: observation.gameState,
          nativeInput: true, exportLibrarySha256: hash(Buffer.from(zip[library.path])),
          snapshotTamperingRejected: true, fidelityAcceptance: false,
        }, null, 2));
      }
    } finally {
      await driver?.close(); await service.close(); await executor.close(); store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

test('official native Web guidance searches offline, pages full originals and preserves feature refusal and revocation',
  { skip: process.platform !== 'darwin', timeout: 30000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-web-guides-')), executor = new IsolatedExecutor(dir);
    let permitted = true;
    try {
      const tools = createWebGuidanceTools({ executor, allowed: ['search_web_guidance', 'read_web_guidance'],
        authorize: async () => { if (!permitted) throw Error('plugin revoked'); } });
      const search = tools.find(tool => tool.name === 'search_web_guidance')!;
      const reader = tools.find(tool => tool.name === 'read_web_guidance')!;
      const result = data(await search.execute('search', { query: 'resize canvas pixels' }));
      assert(result.guides.some((guide: any) => guide.id === 'responsive-design'));
      assert.equal(result.source.version, '1.0.0');
      assert.equal(result.source.telemetry, false);
      const first = data(await reader.execute('read', { id: 'responsive-design', limit: 600 }));
      assert.equal(first.text.length, 600);
      let text = first.text, offset = first.nextOffset;
      while (offset !== null) {
        const page = data(await reader.execute('next', { id: first.id, offset, limit: 600, expectedSha256: first.sha256 }));
        assert.equal(page.sha256, first.sha256); text += page.text; offset = page.nextOffset;
      }
      assert.equal(hash(Buffer.from(text)), first.sha256);
      assert.equal(text.length, first.totalChars);
      const long = data(await reader.execute('long', { id: 'accessibility', limit: 4000 }));
      assert(long.totalChars > 9500, 'Verify upstream scratch-file output is preserved');
      assert.equal(long.text.length, 4000);
      const declined = await reader.execute('refused', { id: 'interactive-content-in-3d-scenes' });
      const refusal = data(declined);
      assert.equal(refusal.refused, true);
      assert.match(refusal.reason, /Origin Trial/);
      assert(!refusal.text);
      assert.equal(refusal.grantsPermissions, false);
      assert(!(declined.details as { failed?: boolean }).failed);
      const missing = await reader.execute('missing', { id: 'lightmao-no-such-guide' });
      assert.equal((missing.details as { failed?: boolean }).failed, true);
      assert.match(data(missing).error, /No guide found/);
      assert(!data(missing).refused);
      assert.equal(data(missing).nextOffset, null);
      await assert.rejects(() => reader.execute('stale', { id: first.id, expectedSha256: '0'.repeat(64) }), /SHA/);
      await assert.rejects(() => reader.execute('escape', { id: '../secrets' }));
      permitted = false;
      await assert.rejects(() => search.execute('revoked', { query: 'audio' }), /revoked/);
    } finally { await executor.close(); await rm(dir, { recursive: true, force: true }); }
  });

test('frontend skills and plugin seed once through native bootstrap and retain customized disabled records', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-frontend-skills-'));
  const api = await createApi({ dataDir: dir, demo: true });
  try {
    for (const skill of frontendDevelopmentSkills) assert.equal(parseSkill(skill.content).name, skill.slug);
    const auth = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = auth.user.id, headers = { authorization: 'Bearer ' + auth.token };
    await api.app.inject({ url: '/api/bootstrap', headers });
    const stock = api.store.list<Skill>('skill', owner).find(s => s.slug === 'frontend-game-development')!;
    assert(stock);
    const custom = { ...stock, content: stock.content + '\ncustom-user-rule', enabled: false };
    api.store.put('skill', owner, custom);
    api.store.remove('skill-upgrade', owner + ':frontend-development-v1', owner);
    await api.app.inject({ url: '/api/bootstrap', headers });
    assert.deepEqual(api.store.get('skill', stock.id, owner), custom);
    assert.equal(api.store.list<Skill>('skill', owner).filter(s => s.slug === stock.slug).length, 1);
    const boot = (await api.app.inject({ url: '/api/bootstrap', headers })).json();
    assert(boot.plugins.some((p: any) => p.id === 'frontend-engine' && p.tools.includes('prepare_frontend_engine')));
  } finally { await api.app.close(); await rm(dir, { recursive: true, force: true }); }
});
