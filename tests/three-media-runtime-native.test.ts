import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { createGameAssetTools } from '../apps/agent/game-asset-tools.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { createFrontendEngineTools } from '../apps/agent/frontend-engine-tools.ts';
import { Store } from '../packages/shared/store.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { PlaytestService } from '../apps/agent/playtests.ts';
import { BrowserDriver } from '../apps/agent/browser-driver.ts';
import { decodePng } from '../apps/agent/game-asset-pixels.ts';
import { writeBrowserGamePackage } from '../apps/agent/browser-game-package.ts';
import { unzipSync } from 'fflate';

const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const value = (result: any) => JSON.parse(result.content[0].text);
async function pack(root: string, usage: 'tiles' | 'animation' = 'animation') {
  await mkdir(join(root, usage), { recursive: true });
  const atlases = [];
  for (let page = 0; page < 2; page++) {
    const data = Buffer.alloc(64 * 64 * 4);
    for (let y = 8; y < 32; y++) for (let x = 8; x < 24; x++) {
      if (x >= 20 && y < 18) continue; // Visible alpha notch, not only atlas padding.
      const offset = (y * 64 + x) * 4;
      data.set(y < 14 ? [20, 240, 20, 255] : page === 0
        ? [240, 30, 20, 255] : [20, 30, 240, 255], offset);
    }
    const bytes = encodePng({ width: 64, height: 64, data });
    const file = `atlas-${page}.png`;
    await writeFile(join(root, usage, file), bytes);
    atlases.push({ file, sha256: hash(bytes), width: 64, height: 64 });
  }
  const manifest = JSON.stringify({
    version: 1, pipelineVersion: 'game-assets-v1', kind: 'sprite_sheet', fps: 10,
    config: { usage }, atlases,
    frames: atlases.map(({ file }, index) => ({
      index, name: `frame-${index}`, atlas: file, durationMs: 100 + index * 50,
      rect: { x: 8, y: 8, width: 16, height: 24 }, pivot: { x: 8, y: 20 },
    })),
  });
  const sourcePath = usage + '/manifest.json';
  await writeFile(join(root, sourcePath), manifest);
  return { sourcePath, manifest, atlases, args: {
    mode: 'three-runtime', sourcePath, expectedSourceSha256: hash(manifest), outputDir: `runtime/${usage}`,
  } };
}

test('actual WebGL atlas pixels keep orientation, pivot, independent instances and real input; export preserves source bytes',
  { skip: process.platform !== 'darwin', timeout: 45000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-three-atlas-render-')), owner = 'three-atlas-native';
    const store = new Store(join(dir, 'local.sqlite')), executor = new IsolatedExecutor(dir);
    const projects = new ProjectService(store, dir);
    const service = new PlaytestService(store, dir, executor, projects, 'http://unreachable.invalid');
    let driver: BrowserDriver | undefined;
    try {
      const project = await projects.create(owner, { name: 'Atlas native fixture', engine: 'Three.js', description: '' });
      const animation = await pack(project.root), staticPack = await pack(project.root, 'tiles');
      const [assetTool] = createGameAssetTools({ root: project.root, executor, allowed: ['prepare_game_asset'] });
      const installed = value(await assetTool.execute('atlas', animation.args));
      const staticReceipt = value(await assetTool.execute('static', staticPack.args));
      const [engineTool] = createFrontendEngineTools({ root: project.root, executor, allowed: ['prepare_frontend_engine'],
        beforeCommit: async () => {} });
      const library = value(await engineTool.execute('library', { engine: 'threejs', outputDir: 'vendor/three' }));
      const wrongDim = JSON.parse(animation.manifest);
      wrongDim.atlases.forEach((page: any) => { page.width = 128; });
      await mkdir(join(project.root, 'wrong-dim'));
      for (const page of animation.atlases)
        await writeFile(join(project.root, 'wrong-dim', page.file), await readFile(join(project.root, 'animation', page.file)));
      const wrongText = JSON.stringify(wrongDim);
      await writeFile(join(project.root, 'wrong-dim/manifest.json'), wrongText);
      const dimReceipt = value(await assetTool.execute('dimensions', {
        mode: 'three-runtime', sourcePath: 'wrong-dim/manifest.json', expectedSourceSha256: hash(wrongText),
        outputDir: 'runtime/wrong-dim',
      }));
      assert(dimReceipt.path);
      const moduleText = await readFile(join(project.root, installed.path), 'utf8');
      await writeFile(join(project.root, 'runtime/animation/bad-sha.mjs'),
        moduleText.replace(animation.atlases[0].sha256, '0'.repeat(64)));
      await writeFile(join(project.root, 'index.html'), `<!doctype html><meta charset="utf-8">
<style>body{margin:0;background:#10141e}canvas{display:block}button{position:absolute;top:490px}</style>
<button>Restart atlas</button><script type="application/json" data-lightmao-playtest></script>
<script type="module">
import * as THREE from './${library.path}';
import {loadThreeAtlas} from './${installed.path}';
import {loadThreeAtlas as loadStatic} from './${staticReceipt.path}';
import {loadThreeAtlas as loadBadDim} from './${dimReceipt.path}';
import {loadThreeAtlas as loadBadSha} from './runtime/animation/bad-sha.mjs';
let ready=false,error='',leftFrame=0,rightFrame=1,ended=false,frames=0,staticError='',dimensionError='',shaError='';
let renderer,atlas,left,right,camera,scene;
function publish(){document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({
state:{ready,error,leftFrame,rightFrame,ended,frames,staticError,dimensionError,shaError,
renderer:renderer?.getContext().getParameter(renderer.getContext().VERSION),
leftCenter:left?.sprite.center.toArray(),rightCenter:right?.sprite.center.toArray()},
actions:[{id:'phase',label:'Select second animation phase',key:'RIGHT'},
{id:'end',label:'End one-shot animation',key:'2'}]})}
publish();
try {
atlas=await loadThreeAtlas(THREE);
const tiles=await loadStatic(THREE),tile=tiles.createSprite({width:1,height:1,frame:1});
try{tile.update(0)}catch(e){staticError=String(e)}tiles.dispose();
try{await loadBadDim(THREE)}catch(e){dimensionError=String(e)}
try{await loadBadSha(THREE)}catch(e){shaError=String(e)}
renderer=new THREE.WebGLRenderer({antialias:false});renderer.setPixelRatio(1);renderer.setSize(640,480);
document.body.append(renderer.domElement);scene=new THREE.Scene();scene.background=new THREE.Color('#10141e');
camera=new THREE.OrthographicCamera(-4,4,3,-3,0.1,20);camera.position.set(0,0,5);camera.lookAt(0,0,0);
left=atlas.createSprite({width:1.6,height:2.4,frame:0});right=atlas.createSprite({width:1.6,height:2.4,frame:1});
left.sprite.position.set(-1.5,-1.5,0);right.sprite.position.set(1.5,-1.5,0);scene.add(left.sprite,right.sprite);
function draw(){renderer.render(scene,camera);frames++;publish()}
addEventListener('keydown',e=>{
if(e.key==='ArrowRight'){leftFrame=left.update(100);ended=false;draw()}
if(e.key==='2'){leftFrame=left.update(250);ended=true;draw()}
});
document.querySelector('button').onclick=()=>{leftFrame=left.setFrame(0);ended=false;draw()};
ready=true;renderer.setAnimationLoop(draw);
}catch(e){error=String(e);publish()}
</script>`);
      const preview = await service.createPreview(owner, project.id, 'index.html', async () => {});
      driver = new BrowserDriver(join(dir, 'profile'));
      let observation = (await driver.init(preview.url, false, { width: 640, height: 540 })).observation;
      // Each observation RPC performs a real renderer read; bounded by a real ready state.
      for (let attempt = 0; attempt < 30 && !observation.gameState?.ready && !observation.gameState?.error; attempt++)
        observation = await driver.observe();
      assert.equal(observation.gameState?.ready, true, JSON.stringify(observation.gameState));
      assert.equal(observation.gameState?.error, '');
      assert.match(String(observation.gameState?.renderer), /WebGL/);
      assert.match(String(observation.gameState?.staticError), /Static tiles/);
      assert.match(String(observation.gameState?.dimensionError), /dimensions changed/);
      assert.match(String(observation.gameState?.shaError), /SHA changed/);
      assert.deepEqual(observation.gameState?.leftCenter, [0.5, 1 - 20 / 24]);
      const initial = await driver.screenshot();
      assert.deepEqual(initial.errors, []);
      if (process.env.LIGHTMAO_THREE_MEDIA_ARTIFACT_DIR) {
        await mkdir(process.env.LIGHTMAO_THREE_MEDIA_ARTIFACT_DIR, { recursive: true });
        await writeFile(join(process.env.LIGHTMAO_THREE_MEDIA_ARTIFACT_DIR, 'initial.png'), Buffer.from(initial.base64, 'base64'));
      }
      const pixels = await decodePng(Buffer.from(initial.base64, 'base64'));
      assert(initial.viewportReceipt?.capture?.matchesViewport);
      const scaleX = pixels.width / initial.viewportReceipt.innerWidth;
      const scaleY = pixels.height / initial.viewportReceipt.innerHeight;
      const regions = { red: [] as number[][], blue: [] as number[][], green: [] as number[][] };
      for (let y = 0; y < pixels.height; y++) for (let x = 0; x < pixels.width; x++) {
        const i = (y * pixels.width + x) * 4, [r,g,b] = pixels.data.slice(i, i + 3);
        if (r > 180 && g < 80 && b < 80) regions.red.push([x/scaleX,y/scaleY]);
        if (b > 180 && r < 80 && g < 80) regions.blue.push([x/scaleX,y/scaleY]);
        if (g > 180 && r < 150 && b < 130) regions.green.push([x/scaleX,y/scaleY]);
      }
      assert(regions.red.length > 1000 && regions.blue.length > 1000 && regions.green.length > 500,
        JSON.stringify({ pixels: { width: pixels.width, height: pixels.height },
          counts: Object.fromEntries(Object.entries(regions).map(([key, points]) => [key, points.length])) }));
      assert(regions.red.every(([x]) => x < 640));
      const meanY = (points: number[][]) => points.reduce((sum, [,y]) => sum + y, 0) / points.length;
      assert(meanY(regions.green) < meanY(regions.red), 'Top cap must not be vertically flipped');
      const leftRed = regions.red.map(([x]) => x), rightBlue = regions.blue.map(([x]) => x);
      assert(Math.max(...leftRed) < Math.min(...rightBlue), 'The two actual material instances keep independent pages');
      assert(Math.abs(Math.max(...regions.red.map(([,y]) => y)) - 391) <= 2,
        'Manifest pivot must place the full-frame bottom at the expected world coordinate');
      const notch = (Math.floor(225 * scaleY) * pixels.width + Math.floor(250 * scaleX)) * 4;
      assert(pixels.data[notch] < 40 && pixels.data[notch + 1] < 40 && pixels.data[notch + 2] < 50,
        'The alpha notch must reveal the scene background');
      const phase = observation.actions.find(action => action.id === 'game:phase')!;
      assert(phase);
      observation = (await driver.act(observation.id, phase.id)).observation;
      assert.equal(observation.gameState?.leftFrame, 1);
      assert.equal(observation.gameState?.rightFrame, 1);
      const switched = await driver.screenshot();
      assert.notEqual(hash(Buffer.from(switched.base64, 'base64')), hash(Buffer.from(initial.base64, 'base64')));
      const switchedPixels = await decodePng(Buffer.from(switched.base64, 'base64'));
      let redAfter = 0, blueAfter = 0;
      for (let i = 0; i < switchedPixels.data.length; i += 4) {
        const [r,g,b] = switchedPixels.data.slice(i, i + 3);
        if (r > 180 && g < 80 && b < 80) redAfter++;
        if (b > 180 && r < 80 && g < 80) blueAfter++;
      }
      assert.equal(redAfter, 0);
      assert(blueAfter > regions.blue.length * 1.9);
      const end = observation.actions.find(action => action.id === 'game:end');
      assert(end, JSON.stringify(observation.actions));
      observation = (await driver.act(observation.id, end.id)).observation;
      assert.equal(observation.gameState?.ended, true);
      const ended = await driver.screenshot();
      observation = (await driver.act(observation.id, observation.actions.find(action => action.label === 'Restart atlas')!.id)).observation;
      assert.equal(observation.gameState?.leftFrame, 0);
      const restarted = await driver.screenshot();
      const restartedPixels = await decodePng(Buffer.from(restarted.base64, 'base64'));
      const canvasDigest = (image: typeof pixels) => {
        const width = Math.round(640 * scaleX), height = Math.round(480 * scaleY);
        const rows = Array.from({ length: height }, (_, y) =>
          image.data.slice(y * image.width * 4, (y * image.width + width) * 4));
        return hash(Buffer.concat(rows));
      };
      assert.equal(canvasDigest(restartedPixels), canvasDigest(pixels),
        'Actual game canvas must restore; clicked button focus is outside the game canvas');
      const previewRecord = store.get<{ folder: string }>('game-preview', preview.id, owner)!;
      const snapshotRoot = join(previewRecord.folder, 'project');
      const snapshot = await executor.file<{ sha256: string; files: any[] }>(snapshotRoot, false, 'fingerprint_project', {});
      for (const page of animation.atlases)
        assert.equal(hash(Buffer.from(await (await fetch(new URL('animation/' + page.file, preview.url))).arrayBuffer())), page.sha256);
      const zipPath = join(dir, 'atlas.zip');
      await writeBrowserGamePackage(zipPath, snapshot.files, file => readFile(join(snapshotRoot, file.path)), new AbortController().signal);
      const zip = unzipSync(await readFile(zipPath));
      for (const path of [installed.path, library.path, 'animation/atlas-0.png', 'animation/atlas-1.png'])
        assert.equal(hash(Buffer.from(zip[path])), hash(await readFile(join(snapshotRoot, path))));
      if (process.env.LIGHTMAO_THREE_MEDIA_ARTIFACT_DIR) {
        const output = process.env.LIGHTMAO_THREE_MEDIA_ARTIFACT_DIR;
        await mkdir(output, { recursive: true });
        for (const [name, shot] of [['initial', initial], ['phase', switched], ['ended', ended], ['restart', restarted]] as const)
          await writeFile(join(output, name + '.png'), Buffer.from(shot.base64, 'base64'));
        await writeFile(join(output, 'render-receipt.json'), JSON.stringify({
          dir, owner, projectId: project.id, projectRoot: project.root, previewId: preview.id, snapshotRoot, zipPath,
          sourceSha256: snapshot.sha256, module: installed, library,
          nativeInputs: 3, state: observation.gameState,
          pixelCounts: Object.fromEntries(Object.entries(regions).map(([key, points]) => [key, points.length])),
          viewportReceipt: initial.viewportReceipt,
          canvas: { initialSha256: canvasDigest(pixels), restartSha256: canvasDigest(restartedPixels) },
          images: Object.fromEntries([['initial', initial], ['phase', switched], ['ended', ended], ['restart', restarted]]
            .map(([name, shot]) => [name, hash(Buffer.from((shot as typeof initial).base64, 'base64'))])),
          exportByteMatched: true, syntheticFixture: true, fidelityAcceptance: false,
        }, null, 2));
      }
    } finally {
      await driver?.close(); await service.close(); await executor.close(); store.close();
      if (!process.env.LIGHTMAO_THREE_MEDIA_ARTIFACT_DIR) await rm(dir, { recursive: true, force: true });
    }
  });
test('native Three atlas installer binds all pages and rejects mutation, overwrite, path escape and queued revocation',
  { skip: process.platform !== 'darwin', timeout: 30000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-three-atlas-install-')), root = join(dir, 'project');
    await mkdir(root);
    const executor = new IsolatedExecutor(dir);
    let permitted = true, checked: (() => void) | undefined;
    try {
      const animation = await pack(root);
      const [tool] = createGameAssetTools({ root, executor, allowed: ['prepare_game_asset'],
        beforeCommit: async (path) => {
          if (!permitted || !path.startsWith('runtime/')) throw Error('scope revoked');
          if (path === 'runtime/queued') checked?.();
        } });
      const execute = async (args = animation.args) => value(await tool.execute('native-three', args));
      const receipt = await execute();
      assert.equal(receipt.protocol, 'lightmao-three-atlas-v1');
      assert.equal(receipt.usage, 'animation');
      assert.equal(receipt.sourceDurationMs, 250);
      assert.equal(receipt.atlasPages, 2);
      assert.equal(receipt.grantsAcceptance, false);
      assert.equal(hash(await readFile(join(root, receipt.path))), receipt.sha256);
      assert.deepEqual(await execute(), receipt);
      assert.match((await execute({ ...animation.args, expectedSourceSha256: '0'.repeat(64) })).error, /SHA/);
      await writeFile(join(root, receipt.path), 'user-owned');
      assert.match((await execute()).error, /不同内容/);
      assert.equal(await readFile(join(root, receipt.path), 'utf8'), 'user-owned');
      await writeFile(join(root, 'animation/atlas-1.png'), 'changed-atlas');
      assert.match((await execute({ ...animation.args, outputDir: 'runtime/changed' })).error, /图集SHA/);
      await assert.rejects(access(join(root, 'runtime/changed')));
      const staticPack = await pack(root, 'tiles');
      const staticReceipt = await execute(staticPack.args);
      assert.equal(staticReceipt.usage, 'tiles');
      assert.equal(staticReceipt.sourceDurationMs, null);
      assert.match((await execute({ ...staticPack.args, outputDir: '../outside' })).error, /路径|目录/);
      const malformed = JSON.parse(staticPack.manifest);
      malformed.frames[1].index = 0;
      const bad = JSON.stringify(malformed);
      await writeFile(join(root, staticPack.sourcePath), bad);
      assert.match((await execute({ ...staticPack.args, expectedSourceSha256: hash(bad), outputDir: 'runtime/bad' })).error,
        /帧|唯一/);
      await writeFile(join(root, staticPack.sourcePath), staticPack.manifest);
      let release!: () => void;
      let acquired!: () => void;
      const ready = new Promise<void>(done => { acquired = done; });
      const locked = executor.exclusive(root, () => new Promise<void>(done => { release = done; acquired(); }));
      await ready;
      const prechecked = new Promise<void>(done => { checked = done; });
      const queued = execute({ ...staticPack.args, outputDir: 'runtime/queued' });
      await prechecked;
      permitted = false; release(); await locked;
      assert.match((await queued).error, /revoked/);
      await assert.rejects(access(join(root, 'runtime/queued')));
    } finally { await executor.close(); await rm(dir, { recursive: true, force: true }); }
  });
