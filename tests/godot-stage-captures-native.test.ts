import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { access, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { EngineService } from '../apps/agent/engines.ts';
import { PlaytestService } from '../apps/agent/playtests.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { createPlaytestTools } from '../apps/agent/playtest-tools.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';

const godot = resolve('.lightmao/tools/godot/4.7.2/Godot.app');
let available = process.platform === 'darwin';
try { await access(godot); } catch { available = false; }
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const value = (r: any) => JSON.parse(r.content[0].text);
const source = `extends Node2D
var phase := "lineup"
var level := 1
var elapsed := 0.0
var physical_presses := 0
func _input(event):
\tif event is InputEventKey and event.pressed and not event.echo:
\t\tphysical_presses += 1
\t\tif event.keycode == KEY_SPACE and phase == "lineup":
\t\t\tphase = "battle"
\t\telif event.keycode == KEY_R and phase == "result":
\t\t\tphase = "lineup"
\t\t\tlevel += 1
func _process(delta):
\tif phase == "battle":
\t\telapsed += delta
\t\tif elapsed >= 1.2:
\t\t\tphase = "result"
\tqueue_redraw()
func _draw():
\tvar color = Color.RED if phase == "lineup" else (Color.GREEN if phase == "battle" else Color.BLUE)
\tdraw_rect(Rect2(0,0,320,240), color)
\tvar frame = Engine.get_process_frames()
\tfor bit in range(12):
\t\tdraw_rect(Rect2(8 + bit * 24, 8, 16, 16), Color.WHITE if (frame & (1 << bit)) else Color.BLACK)
func lightmao_observe():
\treturn {"phase":phase,"level":level,"physical_presses":physical_presses}
func lightmao_actions():
\tif phase == "lineup":
\t\treturn [{"id":"start","key":"SPACE","frames":2}]
\tif phase == "result":
\t\treturn [{"id":"next","key":"R","frames":2}]
\treturn []
`;
const files = {
  'project.godot': '[application]\nconfig/name="Stage evidence diagnostic"\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
  'main.tscn': '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="StageDiagnostic" type="Node2D"]\nscript = ExtResource("1")\n',
  'main.gd': source,
};

test('native stages bind actual original movie JPEGs to rendered observations and fixed input',
  { skip: !available, timeout: 120000 }, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'lm-godot-stage-captures-')));
    const owner = randomUUID(), session = randomUUID(), run = randomUUID();
    const store = new Store(join(root, 'test.sqlite')), projects = new ProjectService(store, root);
    const executor = new IsolatedExecutor(root); assert((await executor.ready()).available);
    const engines = new EngineService(store, root, executor, projects, godot);
    const traces = new TraceService(store), requests: any[] = [], reads: any[] = [];
    let project: any, baseline: any, replay: any, retained: any, passed = false, pixels: any, calibration: any;
    const cases: any[] = [], tampering: any[] = [];
    const runtime = { mode: 'working-tree', sources: await Promise.all([
      'apps/agent/godot-stage-captures.ts', 'apps/agent/godot-playtest-harness.ts',
      'apps/agent/engines.ts', 'apps/agent/playtests.ts', 'apps/agent/playtest-tools.ts',
      'apps/agent/godot-playtest-replay.ts', 'packages/shared/types.ts',
      'tests/godot-stage-captures-native.test.ts', 'dist/agent/engine-worker.js', 'dist/runtime/file-worker.cjs',
    ].map(async path => ({ path: resolve(path), sha256: sha(await readFile(resolve(path))) }))) };
    const backend = createServer(async (req, res) => {
      const parts: Buffer[] = []; for await (const part of req) parts.push(Buffer.from(part));
      const raw = Buffer.concat(parts).toString('utf8');
      const request = JSON.parse(raw); requests.push({ raw, sha256: sha(raw) });
      const operation = request.state.game_state.phase === 'battle' ? 'WAIT' : 'PRESS_KEY';
      const answers = Object.fromEntries(Object.entries(request.questions).map(([id, q]: any) => {
        const keys = Object.keys(q.criteria), choice = id === 'operation' ? operation : keys[0];
        return [id, { type: 'choice', choice, confidence: 1,
          probabilities: Object.fromEntries(keys.map(key => [key, key === choice ? 1 : 0])) }];
      }));
      const reply = JSON.stringify({
        model: 'local-unbilled-protocol', requestId: 'stage-decision-' + requests.length, answers,
      });
      requests.at(-1).reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
      res.writeHead(200, { 'content-type': 'application/json' }).end(reply);
    });
    await new Promise<void>(done => backend.listen(0, '127.0.0.1', done));
    const service = new PlaytestService(store, root, executor, projects,
      `http://127.0.0.1:${(backend.address() as { port: number }).port}`, undefined, engines);
    service.observe = (owner, job, name, payload) => {
      traces.start({ owner, project: job.projectId, session: job.sessionId, run: job.runId || job.id },
        { kind: 'playtest' });
      traces.observation(owner, job.runId || job.id, name, payload);
    };
    try {
      project = await projects.create(owner, { name: 'Native stage evidence', engine: 'Godot', description: 'Unbilled protocol diagnostic' });
      for (const [path, text] of Object.entries(files)) await writeFile(join(project.root, path), text);
      const grant = await engines.prepare(owner, project.id); await engines.confirm(owner, project.id, grant.grantId);
      const tools = createPlaytestTools({ service, owner, project: project.id, session, run,
        token: 'unbilled-loopback-only', runs: new Set([run]),
        allowed: ['run_godot_playtest', 'read_playtest_log'],
        authorize: async () => {}, authorizeGodot: async () => {},
      });
      const play = tools.find(t => t.name === 'run_godot_playtest')!;
      baseline = value(await play.execute('baseline', {
        goal: 'Start, wait until result, then return to lineup level2', maxSteps: 6,
        maxDurationSeconds: 30, visible: true, viewport: { width: 320, height: 240 },
        captureTargets: [
          { id: 'opening', all: [{ field: 'phase', op: 'eq', value: 'lineup' }, { field: 'level', op: 'eq', value: 1 }] },
          { id: 'combat', all: [{ field: 'phase', op: 'eq', value: 'battle' }] },
          { id: 'settlement', all: [{ field: 'phase', op: 'eq', value: 'result' }] },
          { id: 'unseen', all: [{ field: 'phase', op: 'eq', value: 'draft' }] },
        ],
        stopWhen: { after: [{ field: 'phase', op: 'eq', value: 'result' }],
          all: [{ field: 'phase', op: 'eq', value: 'lineup' }, { field: 'level', op: 'eq', value: 2 }] },
        assertions: [{ field: 'phase', op: 'eq', value: 'result', timing: 'ever' },
          { field: 'level', op: 'eq', value: 2 }, { field: 'physical_presses', op: 'eq', value: 2 }],
      }));
      assert.equal(baseline.status, 'passed', JSON.stringify(baseline));
      assert.equal(baseline.nativeMedia?.status, 'available');
      assert.equal(requests.length, 4);
      const movie = await engines.movie(owner, baseline.engineJobId);
      const binary = await detectFfmpeg(); assert(binary);
      await writeFile(join(root, 'pixel-probe.avi'), movie.bytes, { flag: 'wx' });
      await runMediaProcess(executor, binary, root, [
        '-xerror', '-i', 'pixel-probe.avi', '-map', '0:v:0', '-vsync', '0',
        '-an', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pixels.rgb',
      ]);
      const rgb = await readFile(join(root, 'pixels.rgb'));
      const point = (frame: number, x: number, y: number) => {
        const start = (frame * 320 * 240 + y * 320 + x) * 3;
        return [...rgb.subarray(start, start + 3)];
      };
      calibration = store.list<any>('godot-playtest-observation', owner)
        .filter(o => o.jobId === baseline.engineJobId).map(o => ({
          observation: o,
          frames: [-1, 0, 1].map(delta => {
            const frameIndex = o.renderedFrame + delta;
            let encoded = 0;
            for (let bit = 0; bit < 12; bit++) if (point(frameIndex, 16 + bit * 24, 16)[0] > 200) encoded |= 1 << bit;
            return { frameIndex, color: point(frameIndex, 160, 120), encoded };
          }),
        }));
      console.log('Rendered frame calibration: ' + JSON.stringify(calibration));
      assert((baseline.captures?.length || 0) >= 4,
        'actual native process stages are missing; the final PNG cannot replace result or battle');
      pixels = baseline.captures.map((c: any) => {
        const frame = c.nativeFrame.frameIndex;
        const color = point(frame, 160, 120);
        let encoded = 0;
        for (let bit = 0; bit < 12; bit++) if (point(frame, 16 + bit * 24, 16)[0] > 200) encoded |= 1 << bit;
        return { captureId: c.id, frameIndex: frame, color, encoded, engineFrame: c.nativeFrame.engineFrame };
      });
      for (const [i, capture] of baseline.captures.entries()) {
        const read = await service.capture(owner, baseline.id, capture.id);
        reads.push({ captureId: capture.id, sha256: sha(read.bytes), bytes: read.bytes.length });
        assert.equal(sha(read.bytes), capture.sha256);
        assert.equal(pixels[i].encoded, capture.nativeFrame.engineFrame);
        const dominant = capture.phase === 'lineup' ? 0 : capture.phase === 'battle' ? 1 : 2;
        assert(pixels[i].color[dominant] > 200, JSON.stringify({ capture, pixels: pixels[i] }));
      }
      const stop = await service.stageCapture(owner, baseline.id);
      assert.equal(stop.captureId, baseline.captures.at(-1).id);
      assert.equal(stop.mimeType, 'image/jpeg');
      const settlement = await service.targetCapture(owner, baseline.id, 'settlement');
      assert.equal(settlement.captureId, baseline.assertions[0].evidence.captureId);
      const denied = async (name: string, operation: () => Promise<unknown>, pattern?: RegExp,
        playtestId = baseline.id) => {
        let error = '';
        try { await operation(); } catch (e) { error = String(e); }
        assert(error, name); if (pattern) assert.match(error, pattern);
        cases.push({ name, error, playtestId });
      };
      reads.push({ selector: 'stop', captureId: stop.captureId, sha256: sha(stop.bytes) },
        { selector: 'target:settlement', captureId: settlement.captureId, sha256: sha(settlement.bytes) });
      await denied('missing-stage', () => service.targetCapture(owner, baseline.id, 'unseen'), /没有已封存截图/);
      await denied('foreign-owner', () => service.targetCapture(randomUUID(), baseline.id, 'settlement'));
      for (const [name, target, visible] of [
        ['headless-target', { id: 'x', all: [{ field: 'phase', op: 'truthy' }] }, false],
        ['wallclock-dwell', { id: 'x', all: [{ field: 'phase', op: 'truthy' }], afterMs: 100 }, true],
        ['browser-action-barrier', { id: 'x', all: [{ field: 'phase', op: 'truthy' }], beforeActionId: 'start' }, true],
      ] as const) {
        const before = store.list('playtest', owner).length;
        const result = value(await play.execute(name, { goal: 'diagnostic', visible,
          captureTargets: [target], assertions: [{ field: 'phase', op: 'truthy' }] }));
        cases.push({ name, result }); assert(result.error);
        assert.equal(store.list('playtest', owner).length, before);
      }
      const fingerprint = () => executor.file<any>(project.root, false, 'fingerprint_project', {});
      const changed = source.replace('Color.GREEN if phase', 'Color.YELLOW if phase');
      await writeFile(join(project.root, 'main.gd'), changed);
      const snapshot = await fingerprint();
      replay = value(await play.execute('replay-rendering', { replayOf: baseline.id, expectedSourceSha256: snapshot.sha256 }));
      assert.equal(replay.status, 'passed', JSON.stringify(replay));
      assert.equal(replay.nativeReplay.confirmedCommands, 4);
      assert.equal(requests.length, 4, 'rendering replay must not choose new inputs');
      const oldCombat = await service.targetCapture(owner, baseline.id, 'combat');
      const newCombat = await service.targetCapture(owner, replay.id, 'combat');
      assert.notEqual(sha(oldCombat.bytes), sha(newCombat.bytes));
      assert.notEqual(baseline.sourceSha256, replay.sourceSha256);
      await denied('source-changed', () => service.verifyVersion(owner, baseline.id, project.root), /版本|变化/);
      cases.push({ name: 'changed-rendering', snapshot, oldCombatSha256: sha(oldCombat.bytes),
        newCombatSha256: sha(newCombat.bytes), changedSource: changed });
      const folder = join(root, 'playtests', owner, replay.id);
      const engineFolder = join(root, 'engine-jobs', sha(owner), replay.engineJobId);
      for (const [name, path] of [
        ['jpeg', join(folder, newCombat.captureId + '.jpg')],
        ['capture-manifest', join(folder, 'native-captures.json')],
        ['parent-movie', join(engineFolder, 'movie/original.avi')],
        ['native-observations', join(engineFolder, 'artifacts',
          engines.get(owner, replay.engineJobId).artifacts.find(a => a.path === 'playtest-observations.json')!.sha256)],
      ]) {
        const original = await readFile(path), changed = Buffer.from(original);
        changed[changed.length - 2] ^= 1;
        const retainedPath = join(root, 'tamper-' + name + '.bin');
        await writeFile(retainedPath, changed); await writeFile(path, changed);
        let error = '';
        try { await service.targetCapture(owner, replay.id, 'combat'); } catch (e) { error = String(e); }
        await writeFile(path, original);
        assert(error, name);
        tampering.push({ name, path, retainedPath, originalSha256: sha(original), changedSha256: sha(changed), error });
      }
      const saved = store.get<any>('playtest', replay.id, owner)!;
      const forged = structuredClone(saved);
      forged.captures.find((c: any) => c.id === newCombat.captureId).nativeFrame.frameIndex++;
      store.put('playtest', owner, forged);
      try {
        await denied('forged-frame-index', () => service.targetCapture(owner, replay.id, 'combat'), /清单|变化/, replay.id);
      } finally { store.put('playtest', owner, saved); }
      const downgraded = structuredClone(saved);
      downgraded.rendering = 'headless';
      store.put('playtest', owner, downgraded);
      try {
        await denied('rendering-downgrade', () => service.targetCapture(owner, replay.id, 'combat'), /渲染|来源|类型/, replay.id);
      } finally { store.put('playtest', owner, saved); }
      retained = value(await play.execute('retention', {
        goal: 'Repeat actual start and next keys until lineup level22', maxSteps: 50,
        maxDurationSeconds: 30, visible: true, viewport: { width: 320, height: 240 },
        captureTargets: [{ id: 'level5', all: [{ field: 'level', op: 'eq', value: 5 },
          { field: 'phase', op: 'eq', value: 'lineup' }] }],
        stopWhen: { all: [{ field: 'level', op: 'eq', value: 22 }, { field: 'phase', op: 'eq', value: 'lineup' }] },
        assertions: [{ field: 'phase', op: 'eq', value: 'result', timing: 'ever' },
          { field: 'physical_presses', op: 'eq', value: 42 }],
      }));
      assert.equal(retained.status, 'passed', JSON.stringify(retained));
      assert(retained.captures.length <= 19);
      assert(store.list<any>('godot-playtest-observation', owner)
        .filter(o => o.jobId === retained.engineJobId).length > retained.captures.length);
      assert((await service.targetCapture(owner, retained.id, 'level5')).captureId);
      passed = true;
    } finally {
      await service.close(); await engines.close(); await executor.close();
      const evidence = { protocol: 'godot-stage-captures-native-v1', root, owner, session, run, project,
        files, baseline, replay, retained, plays: store.list('playtest', owner), requests, reads, pixels, calibration,
        cases, tampering, runtime,
        paidCalls: 0, fullGoalComplete: false, passed };
      store.close(); backend.closeAllConnections();
      await new Promise<void>(done => backend.close(() => done()));
      await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
      console.log('Native stage evidence: ' + join(root, 'evidence.json'));
    }
  });
