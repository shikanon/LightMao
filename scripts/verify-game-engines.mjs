import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, symlink, link, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { Store } from '../packages/shared/store.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { PlaytestService } from '../apps/agent/playtests.ts';
import { EngineService } from '../apps/agent/engines.ts';
import { BrowserDriver } from '../apps/agent/browser-driver.ts';
import { createFrontendEngineTools } from '../apps/agent/frontend-engine-tools.ts';
import { detectProjectEngine } from '../apps/agent/project-engine-detection.ts';
import { newVerificationRun } from './verification-output.mjs';
import { decodePng } from '../apps/agent/game-asset-pixels.ts';

// An authored diagnostic fixture, never supplied to an Agent's recording task.
// This verifies engine capabilities, not autonomous generation or visual fidelity.
const { values } = parseArgs({ options: { output: { type: 'string' }, godot: { type: 'string' } } });
const output = values.output ? resolve(values.output) : await newVerificationRun('game-engines');
if (values.output) await mkdir(output, { mode: 0o700 });
const working = await mkdtemp(join(tmpdir(), 'lm-engine-comparison-state-'));
const owner = 'engine-diagnostic', store = new Store(join(working, 'local.sqlite'));
const executor = new IsolatedExecutor(working), projects = new ProjectService(store, working);
const browserService = new PlaytestService(store, working, executor, projects, 'http://unreachable.invalid');
const engines = new EngineService(store, working, executor, projects);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const receipt = {
  protocol: 'lightmao-3d-engine-capability-comparison-v1', at: new Date().toISOString(),
  output, fixture: { viewport: [640, 360], boxSize: 1.5, cameraFovDegrees: 45,
    cameraPosition: [0, 1, 5], moveX: 0.6, orbitRadians: 0.25,
    stages: ['initial', 'move', 'camera', 'restart'], activeFrameSamples: 100 },
  timingDefinition: 'Wall-clock intervals between active render-loop callbacks after warmup; excludes input observation pauses. Not GPU throughput or recording fidelity.',
  authoredDiagnosticOnly: true, fidelityAcceptance: false, engines: {}, passed: false,
};
function timing(values) {
  assert(values.length === 100 && values.every(v => Number.isFinite(v) && v > 0));
  const sorted = [...values].sort((a, b) => a - b);
  return { samples: values, medianMs: sorted[49], p95Ms: sorted[94],
    meanMs: values.reduce((sum, value) => sum + value, 0) / values.length };
}
async function saveImage(name, bytes) {
  const image = await decodePng(bytes);
  let colored = 0;
  for (let i = 0; i < image.data.length; i += 4)
    if (image.data[i] > 180 && image.data[i + 1] > 40 && image.data[i + 1] < 190 && image.data[i + 2] < 120) colored++;
  assert(colored > 1000, name + ': visible orange geometry required');
  await writeFile(join(output, name), bytes);
  return { path: name, sha256: sha(bytes), width: image.width, height: image.height, coloredPixels: colored };
}
const threeSource = `<!doctype html><meta charset="utf-8"><style>body{margin:0}canvas{display:block}</style>
<script type="application/json" data-lightmao-playtest></script><script type="module">
import * as THREE from './runtime/three/three.mjs';
let x=0,angle=0,frames=0,previous=performance.now(),times=[],error='';
const node=document.querySelector('[data-lightmao-playtest]');
let renderer,scene,camera,cube;
function publish(){node.textContent=JSON.stringify({state:{x,angle,frames,error,frameMs:times.slice(-100),
renderer:renderer?.getContext().getParameter(renderer.getContext().VERSION),triangles:renderer?.info.render.triangles},
actions:[{id:'idle',label:'Observe active frames',key:'0',holdMs:500},
{id:'move',label:'Move cube',key:'RIGHT',holdMs:40},{id:'camera',label:'Orbit camera',key:'E',holdMs:40},
{id:'restart',label:'Restart',key:'R',holdMs:40}]})}
publish();
try{
renderer=new THREE.WebGLRenderer({antialias:true});renderer.setPixelRatio(1);renderer.setSize(640,360);document.body.append(renderer.domElement);
scene=new THREE.Scene();scene.background=new THREE.Color('#10141e');
camera=new THREE.PerspectiveCamera(45,640/360,0.1,100);
cube=new THREE.Mesh(new THREE.BoxGeometry(1.5,1.5,1.5),new THREE.MeshBasicMaterial({color:0xff7028}));
cube.rotation.set(0.35,0.4,0);scene.add(cube);
function place(){cube.position.x=x;camera.position.set(5*Math.sin(angle),1,5*Math.cos(angle));camera.lookAt(0,0,0)}
place();addEventListener('keydown',e=>{if(e.repeat)return;if(e.key==='ArrowRight')x+=0.6;if(e.key==='e')angle+=0.25;
if(e.key==='r'){x=0;angle=0}place()});
renderer.setAnimationLoop(()=>{const now=performance.now();times.push(now-previous);times=times.slice(-100);
previous=now;frames++;renderer.render(scene,camera);publish()});
}catch(e){error=String(e);publish()}
</script>`;
const godotSource = `extends Node3D
var x := 0.0
var angle := 0.0
var frames := 0
var previous := Time.get_ticks_usec()
var times: Array = []
var cube: MeshInstance3D
var camera: Camera3D
func _ready() -> void:
\tcube = MeshInstance3D.new()
\tvar box = BoxMesh.new()
\tbox.size = Vector3(1.5,1.5,1.5)
\tcube.mesh = box
\tvar material = StandardMaterial3D.new()
\tmaterial.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
\tmaterial.albedo_color = Color("#ff7028")
\tcube.material_override = material
\tcube.rotation = Vector3(0.35,0.4,0)
\tadd_child(cube)
\tcamera = Camera3D.new()
\tcamera.fov = 45
\tcamera.keep_aspect = Camera3D.KEEP_HEIGHT
\tcamera.near = 0.1
\tcamera.far = 100
\tadd_child(camera)
\tcamera.current = true
\tplace()
func place() -> void:
\tcube.position.x = x
\tcamera.position = Vector3(5*sin(angle),1,5*cos(angle))
\tcamera.look_at(Vector3.ZERO)
func _input(event: InputEvent) -> void:
\tif event is InputEventKey and event.pressed and not event.echo:
\t\tif event.keycode == KEY_RIGHT: x += 0.6
\t\tif event.keycode == KEY_E: angle += 0.25
\t\tif event.keycode == KEY_R:
\t\t\tx = 0
\t\t\tangle = 0
\t\tplace()
func _process(_delta: float) -> void:
\tvar tick = Time.get_ticks_usec()
\ttimes.append(float(tick-previous)/1000.0)
\tprevious = tick
\tif times.size() > 100: times.pop_front()
\tframes += 1
func lightmao_observe() -> Dictionary:
\treturn {"x":x,"angle":angle,"frames":frames,"frameMs":times,
\t"renderer":RenderingServer.get_current_rendering_method()}
func lightmao_actions() -> Array:
\treturn [{"id":"idle","label":"Observe active frames","key":"0","frames":120},
\t{"id":"move","label":"Move cube","key":"RIGHT","frames":12},
\t{"id":"camera","label":"Orbit camera","key":"E","frames":12},
\t{"id":"restart","label":"Restart","key":"R","frames":12}]
`;
async function imports() {
  const root = join(working, 'import-metadata'); await mkdir(root);
  const marker = join(root, 'script-executed');
  await writeFile(join(root, 'package.json'), JSON.stringify({
    dependencies: { three: '0.187.0' }, scripts: { postinstall: `touch "${marker}"` },
  }));
  assert.equal(await detectProjectEngine(root, ['index.html', 'package.json'], []), 'Three.js');
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  await writeFile(join(root, 'package.json'), ' '.repeat(65537) + '{"dependencies":{"three":"0.187.0"}}');
  assert.equal(await detectProjectEngine(root, ['index.html', 'package.json'], []), 'Web');
  await writeFile(join(root, 'package.json'), '{invalid');
  assert.equal(await detectProjectEngine(root, ['index.html', 'package.json'], []), 'Web');
  await writeFile(join(working, 'outside.json'), '{"engine":"Three.js"}');
  await symlink(join(working, 'outside.json'), join(root, 'lightmao-engine.json'));
  assert.equal(await detectProjectEngine(root, ['index.html', 'lightmao-engine.json'], []), 'Web');
  await rm(join(root, 'lightmao-engine.json'));
  await link(join(working, 'outside.json'), join(root, 'lightmao-engine.json'));
  assert.equal(await detectProjectEngine(root, ['index.html', 'lightmao-engine.json'], []), 'Web');
  await rm(join(root, 'lightmao-engine.json'));
  await writeFile(join(root, 'lightmao-engine.json'), '{"engine":"Three.js"}');
  assert.equal(await detectProjectEngine(root, ['lightmao-engine.json'], []), 'Three.js');
  receipt.importMetadata = { bounded: true, invalidFallsBack: true, linksRejected: true, scriptExecuted: false };
}
async function three() {
  const project = await projects.create(owner, { name: 'Three.js diagnostic', engine: 'Three.js', description: '' });
  const [prepare] = createFrontendEngineTools({ root: project.root, executor,
    allowed: ['prepare_frontend_engine'], beforeCommit: async () => {} });
  const library = JSON.parse((await prepare.execute('prepare', { engine: 'threejs', outputDir: 'runtime/three' })).content[0].text);
  await writeFile(join(project.root, 'index.html'), threeSource);
  const preview = await browserService.createPreview(owner, project.id, 'index.html', async () => {});
  const driver = new BrowserDriver(join(working, 'browser-profile'));
  const result = receipt.engines.three = { engine: 'Three.js', version: library.version,
    runtimeSha256: library.sha256, fixtureSha256: sha(threeSource), stages: [], passed: false };
  try {
    let observation = (await driver.init(preview.url, false, { width: 640, height: 360 })).observation;
    async function act(id) {
      const action = observation.actions.find(action => action.id === 'game:' + id);
      assert(action, 'Observed browser action required: ' + id);
      const before = observation.id;
      observation = (await driver.act(before, action.id)).observation;
      return { observationId: before, actionId: action.id, nextObservationId: observation.id };
    }
    for (const stage of receipt.fixture.stages) {
      const input = stage === 'initial' ? null : await act(stage);
      const startFrames = Number(observation.gameState?.frames || 0), warmup = [];
      for (let attempts = 0; Number(observation.gameState?.frames || 0) < startFrames + 120; attempts++) {
        assert(attempts < 16, 'Browser render loop did not advance by 120 active frames');
        warmup.push(await act('idle'));
      }
      const state = observation.gameState;
      assert.equal(state.error, ''); assert.match(state.renderer, /WebGL/); assert(state.triangles >= 12);
      assert.equal(state.x, stage === 'move' || stage === 'camera' ? 0.6 : 0);
      assert.equal(state.angle, stage === 'camera' ? 0.25 : 0);
      const screenshot = await driver.screenshot();
      assert.deepEqual(screenshot.errors, []);
      result.stages.push({ stage, input, warmup, state, timing: timing(state.frameMs),
        screenshot: await saveImage('three-' + stage + '.png', Buffer.from(screenshot.base64, 'base64')) });
    }
    result.passed = true;
  } finally { await driver.close(); }
}
async function godot() {
  const project = await projects.create(owner, { name: 'Godot diagnostic', engine: 'Godot', description: '' });
  const projectSource = `config_version=5\n[application]\nconfig/name="LightMao 3D diagnostic"\nrun/main_scene="res://main.tscn"\n[display]\nwindow/size/viewport_width=640\nwindow/size/viewport_height=360\nwindow/size/window_width_override=640\nwindow/size/window_height_override=360\n[rendering]\nrenderer/rendering_method="gl_compatibility"\nenvironment/defaults/default_clear_color=Color(0.063,0.078,0.118,1)\n`;
  const sceneSource = `[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="Diagnostic3D" type="Node3D"]\nscript = ExtResource("1")\n`;
  await writeFile(join(project.root, 'project.godot'), projectSource);
  await writeFile(join(project.root, 'main.gd'), godotSource);
  await writeFile(join(project.root, 'main.tscn'), sceneSource);
  const grant = await engines.prepare(owner, project.id, resolve(values.godot ||
    process.env.LIGHTMAO_TEST_GODOT_PATH || '.lightmao/tools/godot/4.7.2/Godot.app'));
  const connection = await engines.confirm(owner, project.id, grant.grantId);
  const result = receipt.engines.godot = { engine: 'Godot', version: connection.version,
    runtimeSha256: connection.sha256, fixtureSha256: sha(projectSource + sceneSource + godotSource),
    stages: [], passed: false };
  for (const stage of receipt.fixture.stages) {
    const job = await engines.start(owner, project.id, { action: 'playtest',
      requestId: randomUUID(), timeoutSeconds: 120, visible: true }, async () => {});
    let observation = await engines.godotObservation(owner, job.id);
    const inputs = [];
    async function act(id) {
      assert(observation.actions.some(action => action.id === id), 'Observed native action required: ' + id);
      const before = observation.id;
      await engines.godotInput(owner, job.id, before, id);
      observation = await engines.godotObservation(owner, job.id, before);
      inputs.push({ observationId: before, actionId: id, nextObservationId: observation.id });
    }
    if (stage !== 'initial') await act('move');
    if (stage === 'camera' || stage === 'restart') await act('camera');
    if (stage === 'restart') await act('restart');
    await act('idle');
    const state = observation.state;
    assert(Math.abs(Number(state.x) - (stage === 'move' || stage === 'camera' ? 0.6 : 0)) < 1e-6);
    assert(Math.abs(Number(state.angle) - (stage === 'camera' ? 0.25 : 0)) < 1e-6);
    const frameTiming = timing(state.frameMs);
    await engines.godotInput(owner, job.id, observation.id, undefined, true);
    const final = await engines.wait(owner, job.id);
    assert.equal(final.status, 'completed', final.error);
    assert(final.phases.every(phase => phase.code === 0 && phase.errorCount === 0));
    const screenshot = final.artifacts.find(artifact => artifact.path === 'native-playtest.png');
    assert(screenshot, 'Fixed native driver screenshot required');
    const trace = final.artifacts.find(artifact => artifact.path === 'playtest-observations.json');
    assert(trace);
    const traceBytes = (await engines.artifact(owner, final.id, trace.id)).bytes;
    await writeFile(join(output, 'godot-' + stage + '-observations.json'), traceBytes);
    const fullLog = store.get('engine-log', final.id, owner).text;
    const logPath = 'godot-' + stage + '.log';
    await writeFile(join(output, logPath), fullLog, { mode: 0o600 });
    result.stages.push({ stage, jobId: job.id, inputs, state, timing: frameTiming,
      snapshot: final.snapshot, phases: final.phases, diagnostics: final.diagnostics,
      logs: engines.logs(owner, final.id, { offset: 0, limit: 12000 }),
      fullLog: { path: logPath, sha256: sha(fullLog), chars: fullLog.length },
      rendererDevice: fullLog.match(/^OpenGL API .+$/m)?.[0] || null,
      screenshot: await saveImage('godot-' + stage + '.png', (await engines.artifact(owner, final.id, screenshot.id)).bytes) });
  }
  result.passed = true;
}
try {
  await executor.ready(); assert(executor.status.available);
  await imports(); await three(); await godot();
  for (const result of Object.values(receipt.engines)) {
    const images = result.stages.map(stage => stage.screenshot.sha256);
    assert.notEqual(images[0], images[1], 'Movement changes visible pixels');
    assert.notEqual(images[1], images[2], 'Camera changes visible pixels');
    assert.equal(images[0], images[3], 'Restart restores deterministic rendered scene');
  }
  receipt.passed = true;
} catch (error) {
  receipt.error = error.message; receipt.errorStack = error.stack; process.exitCode = 1;
} finally {
  await browserService.close(); await engines.close(); await executor.close(); store.close();
  await rm(working, { recursive: true, force: true });
  receipt.endedAt = new Date().toISOString();
  await writeFile(join(output, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify({ receipt: join(output, 'receipt.json'), passed: receipt.passed, error: receipt.error }));
}
