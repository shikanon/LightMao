import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../packages/shared/store.ts';
import { EngineService } from '../apps/agent/engines.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { decodePng } from '../apps/agent/game-asset-pixels.ts';
import { engineDiagnostics } from '../apps/agent/engine-runner.ts';

const godot = resolve('.lightmao/tools/godot/4.7.2/Godot.app');
let nativeAvailable = process.platform === 'darwin';
try { await access(godot); } catch { nativeAvailable = false; }

test('actual Metal shader pipeline failure cannot masquerade as a successful engine stage', () => {
  const result = engineDiagnostics('', [
    'FALLBACK (log once): Fallback to SW vertex processing because buildPipelineState failed',
    'FALLBACK (log once): Fallback to SW fragment processing because buildPipelineState failed',
    'UNSUPPORTED (log once): UNEXPECTED/FATAL?: buildPipelineState failed to build fragment-fallback PSO, m_disable_code: 1001000',
  ].join('\n'));
  assert.equal(result.errorCount, 1);
  assert.equal(result.warningCount, 2);
  assert.equal(result.diagnostics.length, 3);
});

test('authorized native Godot uses a hardware renderer and preserves actual input and immutable source',
  { skip: !nativeAvailable, timeout: 45000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'lm-native-graphics-'));
    const store = new Store(join(root, 'test.sqlite'));
    const executor = new IsolatedExecutor(root);
    const projects = new ProjectService(store, root);
    const engines = new EngineService(store, root, executor, projects, godot);
    t.after(async () => {
      await engines.close(); await executor.close(); store.close();
      await rm(root, { recursive: true, force: true });
    });
    assert.equal((await executor.ready()).available, true, executor.status.error);
    const owner = randomUUID();
    const project = await projects.create(owner, {
      name: 'Hardware renderer diagnostic', engine: 'Godot', description: 'Authored diagnostic only',
    });
    const source = `extends Node2D
var pressed := 0
var ticks := 0
func _input(event):
\tif event is InputEventKey and event.pressed and not event.echo and event.keycode == KEY_SPACE:
\t\tpressed += 1
func _process(_delta):
\tticks += 1
\tqueue_redraw()
func _draw():
\tdraw_rect(Rect2(0,0,160,120),Color.GREEN if pressed == 1 else Color.RED)
func lightmao_observe():
\treturn {"pressed":pressed,"ticks":ticks}
func lightmao_actions():
\treturn [{"id":"start","key":"SPACE","frames":2}]
`;
    const files = {
      'main.gd': source,
      'main.tscn': '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="Graphics" type="Node2D"]\nscript = ExtResource("1")\n',
      'project.godot': '[application]\nconfig/name="Hardware diagnostic"\nrun/main_scene="res://main.tscn"\n[display]\nwindow/size/viewport_width=160\nwindow/size/viewport_height=120\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
    };
    for (const [name, contents] of Object.entries(files))
      await writeFile(join(project.root, name), contents);
    const grant = await engines.prepare(owner, project.id);
    await engines.confirm(owner, project.id, grant.grantId);
    const job = await engines.start(owner, project.id, {
      action: 'playtest', requestId: randomUUID(), visible: true, frames: 120, timeoutSeconds: 35,
    }, async () => {});
    let observed = await engines.godotObservation(owner, job.id);
    assert.equal(observed.state.pressed, 0);
    await engines.godotInput(owner, job.id, observed.id, 'start');
    observed = await engines.godotObservation(owner, job.id, observed.id);
    assert.equal(observed.state.pressed, 1);
    await engines.godotWait(owner, job.id, observed.id);
    observed = await engines.godotObservation(owner, job.id, observed.id);
    assert.equal(observed.state.pressed, 1);
    assert(Number(observed.state.ticks) >= 60);
    await engines.godotInput(owner, job.id, observed.id, undefined, true);
    const final = await engines.wait(owner, job.id);
    assert.equal(final.status, 'completed', final.error);
    const log = store.get<{ id: string; text: string }>('engine-log', job.id, owner)!.text;
    const renderer = log.split('\n').find(line => line.includes('Using Device:'));
    assert(renderer, 'Native engine must report its actual renderer');
    assert.doesNotMatch(renderer, /Software Renderer|llvmpipe|lavapipe|swiftshader/i);
    assert.doesNotMatch(log, /buildPipelineState failed|fragment-fallback PSO/i);
    const image = final.artifacts.find(a => a.path === 'native-playtest.png');
    assert(image);
    const pixels = await decodePng((await engines.artifact(owner, job.id, image.id)).bytes);
    const center = (Math.floor(pixels.height / 2) * pixels.width + Math.floor(pixels.width / 2)) * 4;
    assert(pixels.data[center + 1] > 200 && pixels.data[center] < 20,
      `Captured pixels must reflect the real Space input; ${pixels.width}x${pixels.height} center=${pixels.data.subarray(center, center + 4)}`);
    for (const [name, contents] of Object.entries(files))
      assert.equal(await readFile(join(project.root, name), 'utf8'), contents);
    t.diagnostic(renderer);
  });

test('graphics-enabled execution allows helpers while denying private files, external writes and TCP',
  { skip: process.platform !== 'darwin', timeout: 20000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'lm-graphics-boundaries-'));
    const project = join(root, 'project');
    await mkdir(project);
    await writeFile(join(project, 'visible.txt'), 'visible');
    await writeFile(join(project, '.env'), 'private-canary');
    await writeFile(join(root, 'outside.txt'), 'outside-canary');
    const executor = new IsolatedExecutor(join(root, 'runtime'));
    let received = 0;
    const server = createServer((_, response) => { received++; response.end('unexpected'); });
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    const port = (server.address() as { port: number }).port;
    t.after(async () => {
      await executor.close(); server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
      await rm(root, { recursive: true, force: true });
    });
    assert.equal((await executor.ready()).available, true, executor.status.error);
    const code = `const fs=require('node:fs'),cp=require('node:child_process'),net=require('node:net');
const result={visible:fs.readFileSync('visible.txt','utf8'),outside:false,hidden:false,outsideWrite:false,localWrite:false,fork:false,network:false};
for(const [key,path] of [['outside',${JSON.stringify(join(root, 'outside.txt'))}],['hidden','.env']])
try{fs.readFileSync(path);result[key]=true}catch{}
try{fs.writeFileSync(${JSON.stringify(join(root, 'escaped.txt'))},'no');result.outsideWrite=true}catch{}
try{fs.writeFileSync('local.txt','yes');result.localWrite=true}catch{}
result.fork=cp.execFileSync('/bin/cat',['visible.txt'],{encoding:'utf8'})==='visible';
const socket=net.connect(${port},'127.0.0.1');let finished=false;
function finish(connected){if(finished)return;finished=true;result.network=connected;socket.destroy();console.log(JSON.stringify(result))}
socket.on('connect',()=>finish(true));socket.on('error',()=>finish(false));socket.setTimeout(1000,()=>finish(false));`;
    for (const graphics of [false, true]) {
      const result = await executor.runJSON(executor.executable, ['-e', code], {
        root: project, writable: true, graphics, timeoutMs: 4000,
      });
      assert.deepEqual(result, { visible: 'visible', outside: false, hidden: false,
        outsideWrite: false, localWrite: true, fork: true, network: false });
    }
    assert.equal(received, 0);
    await assert.rejects(access(join(root, 'escaped.txt')), { code: 'ENOENT' });
  });
