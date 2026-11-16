import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { EngineService } from '../apps/agent/engines.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { createGameAssetTools } from '../apps/agent/game-asset-tools.ts';

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const godot = resolve('.lightmao/tools/godot/4.7.2/Godot.app');
const binary = await detectFfmpeg();
let available = process.platform === 'darwin' && !!binary;
try { await access(godot); } catch { available = false; }
const baseline = process.env.LIGHTMAO_GODOT_ANIMATION_BASELINE === '1';
const boundaryPaths = [
  'apps/agent/game-asset-tools.ts', 'apps/agent/game-asset-pixels.ts',
  'apps/agent/game-asset-bundle.ts', 'apps/agent/godot-playtest-harness.ts',
  'apps/agent/engine-runner.ts', 'apps/agent/engines.ts', 'apps/agent/godot-movie.ts',
  'apps/api/server.ts', 'packages/shared/catalog.ts', 'tests/godot-animation-guidance.test.ts',
  'dist/agent/engine-worker.js', 'dist/runtime/file-worker.cjs',
  'tests/godot-animation-consumption-native.test.ts',
];
async function sourceIdentity() {
  const files = [];
  for (const path of boundaryPaths) files.push({ path, sha256: hash(await readFile(path)) });
  try {
    const path = 'apps/agent/game-godot-animation.ts';
    files.push({ path, sha256: hash(await readFile(path)) });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return files;
}
const scene = `extends Node2D
var sprite: AnimatedSprite2D
var loader: Node
var starts := 0
func _ready():
\tsprite = AnimatedSprite2D.new()
\tsprite.position = Vector2(128,160)
\tsprite.visible = false
\tadd_child(sprite)
\tloader = load("res://assets/motion/godot-import.gd").new()
\tadd_child(loader)
func _input(event):
\tif event is InputEventKey and event.pressed and event.keycode == KEY_SPACE:
\t\tstarts += 1
\t\tsprite.visible = true
\t\tloader.load_animation(sprite, "res://assets/motion/manifest.json")
func lightmao_observe():
\treturn {"starts":starts,"visible":sprite.visible,"playing":sprite.is_playing(),"frame":sprite.frame,
\t\t"offsetX":sprite.offset.x,"offsetY":sprite.offset.y}
func lightmao_actions():
\treturn [{"id":"start","key":"SPACE","frames":2}]
`;
const eventScene = `extends Node2D
var sprite: AnimatedSprite2D
var other: AnimatedSprite2D
var loader: Node
var starts := 0
var active := false
var looping := false
var elapsed := 0.0
var other_elapsed := 0.0
var selected := -1
var other_selected := -1
func _ready():
\tloader = load("res://assets/motion/godot-import.gd").new()
\tadd_child(loader)
\tsprite = AnimatedSprite2D.new()
\tsprite.position = Vector2(128,160)
\tadd_child(sprite)
\tother = AnimatedSprite2D.new()
\tother.position = Vector2(240,160)
\tadd_child(other)
\tassert(loader.load_animation(sprite, "res://assets/motion/manifest.json", false))
\tassert(loader.load_animation(other, "res://assets/motion/manifest.json", false))
func _input(event):
\tif not event is InputEventKey or not event.pressed:
\t\treturn
\tif event.keycode == KEY_SPACE or event.keycode == KEY_R:
\t\tstarts += 1
\t\telapsed = 0.0
\t\tlooping = event.keycode == KEY_R
\t\tactive = true
\telif event.keycode == KEY_ENTER:
\t\tactive = not active
func _process(delta):
\tif active:
\t\telapsed += delta * 1000.0
\t\tselected = loader.update_animation(sprite, elapsed, 600.0 if looping else 900.0, looping)
\t\tif starts == 1:
\t\t\tother_elapsed += delta * 1000.0
\t\t\tother_selected = loader.update_animation(other, other_elapsed, 1800.0, false)
func lightmao_observe():
\treturn {"starts":starts,"active":active,"visible":sprite.visible,"playing":sprite.is_playing(),
\t\t"frame":sprite.frame,"selected":selected,"elapsed":elapsed,
\t\t"otherVisible":other.visible,"otherFrame":other.frame,"otherSelected":other_selected,
\t\t"otherElapsed":other_elapsed,"durationMs":loader.animation_duration_ms(sprite),
\t\t"offsetX":sprite.offset.x,"offsetY":sprite.offset.y,
\t\t"independentFrames":sprite.sprite_frames != other.sprite_frames}
func lightmao_actions():
\treturn [{"id":"start","key":"SPACE","frames":2},{"id":"pause","key":"ENTER","frames":2},{"id":"loop","key":"R","frames":2}]
`;
const failureScene = `extends Node2D
var results: Array = []
func _ready():
\tvar loader: Node = load("res://assets/motion/godot-import.gd").new()
\tadd_child(loader)
\tvar sprite := AnimatedSprite2D.new()
\tadd_child(sprite)
\tassert(loader.load_animation(sprite, "res://assets/motion/manifest.json", false))
\tassert(loader.update_animation(sprite, 550.0) == 1)
\tvar original := sprite.sprite_frames
\tfor name in ["missing-texture", "changed-pivot", "static-tiles"]:
\t\tvar loaded: bool = loader.load_animation(sprite, "res://source/" + name + ".json")
\t\tresults.append({"case":name,"loaded":loaded,"priorPreserved":sprite.sprite_frames == original,
\t\t\t"visible":sprite.visible,"frame":sprite.frame,"durationMs":loader.animation_duration_ms(sprite)})
\tfor elapsed in [-1.0, INF, NAN]:
\t\tvar selected: int = loader.update_animation(sprite, elapsed)
\t\tresults.append({"case":"invalid-clock","selected":selected,"priorPreserved":sprite.sprite_frames == original,
\t\t\t"visible":sprite.visible,"frame":sprite.frame})
func lightmao_observe():
\treturn {"results":results}
func lightmao_actions():
\treturn []
`;

for (const mode of ['native', 'event', 'negative'] as const) test('actual prepared Godot animation consumption: ' + mode, {
  skip: !available || (baseline && mode !== 'native'), timeout: 60000,
}, async t => {
  const root = await realpath(await mkdtemp('/tmp/lm-godot-animation-'));
  const sources = await sourceIdentity();
  const store = new Store(join(root, 'native.sqlite'));
  const executor = new IsolatedExecutor(join(root, 'runtime'));
  const projects = new ProjectService(store, root);
  const engines = new EngineService(store, root, executor, projects, godot);
  t.after(async () => { await engines.close(); await executor.close(); store.close(); });
  assert((await executor.ready()).available);
  const owner = randomUUID();
  const project = await projects.create(owner, {
    name: 'Independent Godot animation consumption', engine: 'Godot', description: 'Explicit unbilled probe',
  });
  await mkdir(join(project.root, 'source'));
  const sheet = new Uint8Array(192 * 64 * 4);
  for (const [i, color] of [[0, [255, 0, 0]], [1, [0, 0, 255]], [2, [255, 255, 0]]] as const) {
    const data = new Uint8Array(64 * 64 * 4);
    for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) {
      const pixel = x >= 20 && x < 44 && y >= 20 && y < 44 ? color : [0, 255, 0];
      data.set([...pixel, 255], (y * 64 + x) * 4);
      const shift = i === 1 ? 8 : i === 2 ? -8 : 0;
      if (x >= 20 + shift && x < 44 + shift && y >= 20 && y < 44)
        sheet.set([...color, 255], (y * 192 + i * 64 + x) * 4);
    }
    await writeFile(join(project.root, 'source', `frame-${i}.png`), encodePng({ width: 64, height: 64, data }));
  }
  if (mode === 'native') await runMediaProcess(executor, binary!, project.root, [
      '-framerate', '2', '-i', 'source/frame-%d.png', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-threads', '1', 'source/motion.mp4',
    ]);
  else await writeFile(join(project.root, 'source/motion.png'), encodePng({ width: 192, height: 64, data: sheet }));
  const [tool] = createGameAssetTools({ root: project.root, executor, allowed: ['prepare_game_asset'] });
  const sourcePath = mode === 'native' ? 'source/motion.mp4' : 'source/motion.png';
  const args = {
    sourcePath, expectedSourceSha256: hash(await readFile(join(project.root, sourcePath))),
    outputDir: 'assets/motion', kind: mode === 'native' ? 'ultimate_video' : 'sprite_sheet',
    usage: 'animation', fps: 2, background: mode === 'native' ? 'auto' : 'alpha',
    keyColor: '#00ff00', pivot: { x: 0.25, y: 0.75 },
    ...(mode !== 'native' ? { columns: 3, frameAnchors: [
      { x: 0.5, y: 0.5 }, { x: 0.625, y: 0.5 }, { x: 0.375, y: 0.5 },
    ] } : {}),
  };
  const toolResult = await tool.execute('native-prepare', args);
  const prepared = JSON.parse((toolResult.content[0] as { text: string }).text);
  assert.equal(prepared.technicalPassed, true, JSON.stringify(prepared));
  assert.equal(prepared.frameCount, 3);
  const negativeManifests: Record<string, unknown> = {};
  if (mode === 'negative') {
    const manifest = JSON.parse(await readFile(join(project.root, prepared.manifestPath), 'utf8'));
    for (const name of ['missing-texture', 'changed-pivot', 'static-tiles']) {
      const data = structuredClone(manifest);
      // Valid files resolve in each diagnostic manifest's own directory.
      for (const frame of data.frames) await writeFile(join(project.root, 'source', frame.file),
        await readFile(join(project.root, 'assets/motion', frame.file)));
      if (name === 'missing-texture') data.frames[1].file = 'absent.png';
      else if (name === 'changed-pivot') data.frames[1].pivot.x += 1;
      else data.config.usage = 'tiles';
      negativeManifests['source/' + name + '.json'] = data;
      await writeFile(join(project.root, 'source', name + '.json'), JSON.stringify(data));
    }
  }
  const files = {
    'main.gd': mode === 'native' ? scene : mode === 'event' ? eventScene : failureScene,
    'main.tscn': '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="AnimationProbe" type="Node2D"]\nscript=ExtResource("1")\n',
    'project.godot': '[application]\nconfig/name="Animation probe"\nrun/main_scene="res://main.tscn"\n[display]\nwindow/size/viewport_width=320\nwindow/size/viewport_height=240\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
  };
  for (const [path, text] of Object.entries(files)) await writeFile(join(project.root, path), text);
  const grant = await engines.prepare(owner, project.id);
  await engines.confirm(owner, project.id, grant.grantId);
  const run = await engines.start(owner, project.id, {
    action: 'playtest', requestId: randomUUID(), frames: 600, timeoutSeconds: 40, visible: true,
    movieCapture: { width: 320, height: 240 },
  }, async () => {});
  const observations = [await engines.godotObservation(owner, run.id)];
  const advance = async (action?: string) => {
    const current = observations.at(-1)!;
    if (action) await engines.godotInput(owner, run.id, current.id, action);
    else await engines.godotWait(owner, run.id, current.id);
    observations.push(await engines.godotObservation(owner, run.id, current.id));
  };
  if (mode !== 'negative') {
    await advance('start');
    await advance();
    if (mode === 'event') {
      await advance('pause');
      await advance();
      await advance('pause');
    }
    await advance();
    await advance('start');
    await advance();
    if (mode === 'event') { await advance('loop'); await advance(); }
  }
  await engines.godotInput(owner, run.id, observations.at(-1)!.id, undefined, true);
  const final = await engines.wait(owner, run.id);
  assert.equal(final.status, mode === 'negative' ? 'failed' : 'completed', final.error);
  if (mode === 'negative') {
    assert.equal(final.nativeMovie?.status, 'partial');
    const originalPath = join(root, 'engine-jobs', hash(owner), run.id, 'movie/original.avi');
    const original = await readFile(originalPath);
    const helper = await readFile(join(project.root, 'assets/motion/godot-import.gd'), 'utf8');
    const evidence = {
      protocol: 'lightmao-godot-animation-consumption-native-v1', baseline, mode, sources,
      exitSources: await sourceIdentity(), project, owner, args, toolResult, prepared, files, negativeManifests,
      helper: { path: 'assets/motion/godot-import.gd', sha256: hash(helper), text: helper },
      observations, final, engineLog: store.get('engine-log', final.id, owner),
      actual: { path: originalPath, bytes: original.length, sha256: hash(original) },
      paidCalls: 0, originalCaseWrites: 0, fullGoalComplete: false, grantsAcceptance: false,
    };
    const evidencePath = join(root, 'evidence.private.json');
    await writeFile(evidencePath, JSON.stringify(evidence, null, 2), { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ evidence: evidencePath, mode, observations: observations.map(v => v.state) }));
    assert.deepEqual(evidence.exitSources, sources);
    for (const file of prepared.committedFiles) {
      const bytes = await readFile(join(project.root, file.path));
      assert.equal(hash(bytes), file.sha256); assert.equal(bytes.length, file.bytes);
    }
    const results = observations[0].state.results as {
      case: string; loaded?: boolean; selected?: number; priorPreserved: boolean;
      visible: boolean; frame: number; durationMs?: number;
    }[];
    assert.equal(results.length, 6);
    for (const result of results) {
      assert.equal(result.priorPreserved, true); assert.equal(result.visible, true);
      assert.equal(result.frame, 1);
      if (result.case === 'invalid-clock') assert.equal(result.selected, -1);
      else { assert.equal(result.loaded, false); assert.equal(result.durationMs, 1500); }
    }
    assert(final.phases.reduce((sum, phase) => sum + phase.errorCount, 0) >= 6);
    assert.equal(final.verification, 'not_run');
    return;
  }
  assert.equal(final.nativeMovie?.status, 'available', JSON.stringify(final.nativeMovie));
  const movie = await engines.movie(owner, run.id);
  const moviePath = join(root, 'actual.avi');
  await writeFile(moviePath, movie.bytes, { flag: 'wx', mode: 0o600 });
  await runMediaProcess(executor, binary!, root, [
    '-xerror', '-i', 'actual.avi', '-map', '0:v:0', '-an',
    '-vf', mode === 'native' ? 'format=rgb24,crop=1:1:144:144' : 'format=rgb24,crop=192:1:96:160',
    '-vsync', '0', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'sample.rgb',
  ]);
  const samples = await readFile(join(root, 'sample.rgb'));
  const helper = await readFile(join(project.root, 'assets/motion/godot-import.gd'), 'utf8');
  const evidence = {
    protocol: 'lightmao-godot-animation-consumption-native-v1', baseline, mode, sources,
    exitSources: await sourceIdentity(), project, owner, args, toolResult, prepared, files, negativeManifests,
    helper: { path: 'assets/motion/godot-import.gd', sha256: hash(helper), text: helper },
    observations, final, movie: movie.metadata,
    actual: { path: moviePath, bytes: movie.bytes.length, sha256: hash(movie.bytes),
      samplePath: join(root, 'sample.rgb'), sampleSha256: hash(samples), sampleWidth: mode === 'native' ? 1 : 192,
      rgb: [...samples] },
    paidCalls: 0, originalCaseWrites: 0, fullGoalComplete: false, grantsAcceptance: false,
  };
  const evidencePath = join(root, 'evidence.private.json');
  await writeFile(evidencePath, JSON.stringify(evidence, null, 2), { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ evidence: evidencePath, baseline, mode, observations: observations.map(v => v.state) }));
  assert.deepEqual(evidence.exitSources, sources);
  for (const file of prepared.committedFiles) {
    const bytes = await readFile(join(project.root, file.path));
    assert.equal(hash(bytes), file.sha256); assert.equal(bytes.length, file.bytes);
  }
  const stride = (mode === 'native' ? 1 : 192) * 3;
  assert.equal(samples.length, movie.metadata.video.frameCount * stride);
  for (const observed of observations.slice(1)) {
    assert.equal(observed.state.offsetX, 16); assert.equal(observed.state.offsetY, -16);
  }
  if (mode === 'event') {
    const color = (frame: number, x: number) => {
      const [r, g, b] = samples.subarray(frame * stride + x * 3, frame * stride + x * 3 + 3);
      return r > 170 && g < 80 && b < 80 ? 'red'
        : b > 170 && r < 80 && g < 80 ? 'blue'
        : r > 170 && g > 170 && b < 80 ? 'yellow' : 'background';
    };
    const runs: { frame: number; primary: string; secondary: string }[] = [];
    for (let frame = 0; frame < movie.metadata.video.frameCount; frame++) {
      const primary = color(frame, 32), secondary = color(frame, 144);
      if (primary !== runs.at(-1)?.primary || secondary !== runs.at(-1)?.secondary)
        runs.push({ frame, primary, secondary });
      for (const [center, phase, expected] of [[32, primary, [20, 43]], [144, secondary, [132, 155]]] as const) {
        if (phase === 'background') continue;
        const pixels = Array.from({ length: 64 }, (_, x) => center - 32 + x).filter(x => color(frame, x) === phase);
        assert(Math.abs(pixels[0] - expected[0]) <= 2 && Math.abs(pixels.at(-1)! - expected[1]) <= 2,
          `actual frame ${frame} moved its registered subject`);
      }
    }
    assert.deepEqual(runs.map(v => [v.primary, v.secondary]), [
      ['background', 'background'], ['red', 'red'], ['blue', 'red'], ['yellow', 'blue'],
      ['background', 'blue'], ['background', 'yellow'], ['background', 'background'],
      ['red', 'background'], ['blue', 'background'], ['yellow', 'background'], ['background', 'background'],
      ['red', 'background'], ['blue', 'background'], ['yellow', 'background'],
      ['red', 'background'], ['blue', 'background'], ['yellow', 'background'],
    ]);
    assert(Math.abs(runs[4].frame - runs[1].frame - 900 / 1000 * 60) <= 1, 'actual one-shot duration');
    assert(Math.abs(runs[14].frame - runs[11].frame - 600 / 1000 * 60) <= 1, 'actual loop duration');
    for (const observed of observations) {
      assert.equal(observed.state.durationMs, 1500);
      assert.equal(observed.state.independentFrames, true);
      assert.equal(observed.state.playing, false, 'only the gameplay clock may advance frames');
    }
    assert.equal(observations[1].state.frame, 0);
    assert.equal(observations[2].state.selected, -1);
    assert.equal(observations[2].state.visible, false);
    assert.equal(observations[2].state.otherVisible, true);
    assert.equal(observations[2].state.otherFrame, 1);
    assert.equal(observations[3].state.active, false);
    assert.equal(observations[4].state.otherElapsed, observations[3].state.otherElapsed);
    assert.equal(observations[4].state.otherFrame, observations[3].state.otherFrame);
    assert.equal(observations[6].state.otherSelected, -1);
    assert.equal(observations[6].state.otherVisible, false);
    assert.equal(observations[7].state.frame, 0);
    assert.equal(observations[7].state.visible, true);
    assert.equal(observations[7].state.otherVisible, false);
    assert.equal(observations[8].state.selected, -1);
    assert.equal(observations[8].state.visible, false);
    assert.equal(observations[10].state.visible, true);
    assert.equal(observations[10].state.frame, 2);
    return;
  }
  assert.equal(observations[1].state.frame, 0);
  assert.equal(observations[2].state.frame, 2);
  assert.equal(observations[3].state.playing, false);
  assert.equal(observations[3].state.visible, baseline);
  assert.equal(observations[4].state.starts, 2);
  assert.equal(observations[4].state.frame, 0);
  assert.equal(observations[4].state.visible, true);
  assert.equal(observations[4].state.playing, true);
  assert.equal(typeof observations[3].engineFrame, 'number');
  assert.equal(typeof observations[0].engineFrame, 'number');
  const endFrame = observations[3].engineFrame! - observations[0].engineFrame! + 1;
  const last = samples.subarray((endFrame - 2) * 3, (endFrame - 1) * 3);
  if (baseline) assert(last[0] > 200 && last[1] > 200 && last[2] < 40, 'old helper retains yellow final pixels');
  else assert(last.every(v => v < 80), 'ended effect must no longer occupy those game pixels');
});
