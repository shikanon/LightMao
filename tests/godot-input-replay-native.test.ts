import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { EngineService } from '../apps/agent/engines.ts';
import { PlaytestService } from '../apps/agent/playtests.ts';
import { createPlaytestTools } from '../apps/agent/playtest-tools.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';

const godot = resolve('.lightmao/tools/godot/4.7.2/Godot.app');
let available = process.platform === 'darwin';
try { await access(godot); } catch { available = false; }
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const source = `extends Node2D
var phase := "lineup"
var level := 1
var elapsed := 0.0
var physical_presses := 0
func _input(event):
\tif event is InputEventKey and event.pressed and not event.echo:
\t\tphysical_presses += 1
\t\tif event.keycode == KEY_SPACE and phase == "lineup":
\t\t\tphase = "versus"
\t\telif event.keycode == KEY_R and phase == "result":
\t\t\tlevel += 1
\t\t\tphase = "lineup"
func _process(delta):
\tif phase == "versus":
\t\telapsed += delta
\t\tif elapsed >= 2.2:
\t\t\tphase = "result"
func lightmao_observe():
\treturn {"phase":phase,"level":level,"physical_presses":physical_presses}
func lightmao_actions():
\tif phase == "lineup":
\t\treturn [{"id":"start","label":"Start","key":"SPACE","frames":2}]
\tif phase == "result":
\t\treturn [{"id":"next","label":"Next","key":"R","frames":2}]
\treturn []
`;
const files = {
  'project.godot': '[application]\nconfig/name="Native replay fixture"\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
  'main.tscn': '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="ReplayFixture" type="Node2D"]\nscript = ExtResource("1")\n',
  'main.gd': source,
};
const value = (r: any) => JSON.parse(r.content[0].text);

test('native recipe replays confirmed key and wait commands with source and scope binding',
  { skip: !available, timeout: 180000 }, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'lm-godot-input-replay-')));
    const store = new Store(join(root, 'test.sqlite')), projects = new ProjectService(store, root);
    const executor = new IsolatedExecutor(root); await executor.ready();
    const owner = randomUUID(), session = randomUUID(), run = randomUUID(), requests: any[] = [];
    let passed = false, baseline: any, recipe: any, same: any;
    const cases: any[] = [], tampering: any[] = [];
    const runtime = { mode: 'working-tree', sources: await Promise.all([
      'apps/agent/godot-playtest-replay.ts', 'apps/agent/engines.ts', 'apps/agent/playtests.ts',
      'apps/agent/playtest-tools.ts', 'packages/shared/types.ts', 'tests/godot-input-replay-native.test.ts',
      'dist/agent/engine-worker.js', 'dist/runtime/file-worker.cjs',
    ].map(async path => ({ path: resolve(path), sha256: sha(await readFile(resolve(path))) }))) };
    const backend = createServer(async (req, res) => {
      let raw = ''; for await (const part of req) raw += part;
      const request = JSON.parse(raw); requests.push({ raw, sha256: sha(raw) });
      const operation = request.state.game_state.phase === 'versus' ? 'WAIT' : 'PRESS_KEY';
      const answers = Object.fromEntries(Object.entries(request.questions).map(([id, q]: any) => {
        const keys = Object.keys(q.criteria), choice = id === 'operation' ? operation : keys[0];
        return [id, { type: 'choice', choice, confidence: 1,
          probabilities: Object.fromEntries(keys.map(key => [key, key === choice ? 1 : 0])) }];
      }));
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        requestId: 'unbilled-native-replay-' + requests.length, model: 'local-protocol-fixture', answers,
      }));
    });
    await new Promise<void>(done => backend.listen(0, '127.0.0.1', done));
    const engines = new EngineService(store, root, executor, projects, godot);
    const service = new PlaytestService(store, root, executor, projects,
      `http://127.0.0.1:${(backend.address() as { port: number }).port}`, undefined, engines);
    let project: any;
    try {
      project = await projects.create(owner, { name: 'Native replay', description: 'Unbilled protocol fixture', engine: 'Godot' });
      for (const [path, text] of Object.entries(files)) await writeFile(join(project.root, path), text);
      const grant = await engines.prepare(owner, project.id);
      await engines.confirm(owner, project.id, grant.grantId);
      const tools = createPlaytestTools({ service, owner, project: project.id, session,
        run, runs: new Set([run]), token: 'unbilled-loopback-only',
        allowed: ['run_godot_playtest', 'read_playtest_log'],
        authorize: async () => {}, authorizeGodot: async () => {},
      });
      const play = tools.find(t => t.name === 'run_godot_playtest')!;
      const read = tools.find(t => t.name === 'read_playtest_log')!;
      baseline = value(await play.execute('baseline', {
        goal: 'Start, wait for result, then enter the next lineup',
        maxSteps: 7, maxDurationSeconds: 30,
        stopWhen: { after: [{ field: 'phase', op: 'eq', value: 'result' }],
          all: [{ field: 'phase', op: 'eq', value: 'lineup' }, { field: 'level', op: 'eq', value: 2 }] },
        assertions: [{ field: 'phase', op: 'eq', value: 'result', timing: 'ever' },
          { field: 'level', op: 'eq', value: 2 }, { field: 'physical_presses', op: 'eq', value: 2 }],
      }));
      assert.equal(baseline.status, 'passed', JSON.stringify(baseline));
      assert.equal(baseline.inputActions, 2); assert.equal(requests.length, 5);
      recipe = value(await read.execute('recipe', { jobId: baseline.id, view: 'recipe' }));
      assert.equal(recipe.engine, 'Godot', JSON.stringify(recipe));
      assert.equal(recipe.acceptance, false);
      assert.deepEqual(recipe.commands.map((c: any) => c.operation), ['PRESS_KEY', 'WAIT', 'WAIT', 'WAIT', 'PRESS_KEY']);
      assert.equal(recipe.commands[0].key, 'SPACE'); assert.equal(recipe.commands[0].frames, 2);
      same = value(await play.execute('same', { replayOf: baseline.id, expectedSourceSha256: baseline.sourceSha256 }));
      assert.equal(same.status, 'passed', JSON.stringify(same));
      assert.equal(same.inputActions, 2); assert.equal(same.nativeReplay.confirmedCommands, 5);
      assert.equal(requests.length, 5, 'replay must not request new decisions');
      const fingerprint = () => executor.file<EngineSnapshot>(project.root, false, 'fingerprint_project', {});
      const execute = async (name: string, text: string, expected?: string) => {
        await writeFile(join(project.root, 'main.gd'), text);
        const snapshot = await fingerprint();
        const args = { replayOf: baseline.id, expectedSourceSha256: expected || snapshot.sha256 };
        const result = value(await play.execute(name, args));
        cases.push({ name, text, snapshot, args, result });
        return result;
      };
      const modified = await execute('source-comment', source + '\n# local rendering change\n');
      assert.equal(modified.status, 'passed', JSON.stringify(modified));
      assert.notEqual(modified.sourceSha256, baseline.sourceSha256);
      assert.equal(modified.nativeReplay.change, 'source-changed');
      const repeated = value(await play.execute('source-comment', cases.at(-1).args));
      assert.equal(repeated.id, modified.id); assert.equal(repeated.inputActions, 2);
      const drift = await execute('source-drift', source + '\n# changed after the selected SHA\n', baseline.sourceSha256);
      assert.equal(drift.status, 'failed'); assert.equal(drift.inputActions, 0);
      assert.deepEqual(engines.get(owner, drift.engineJobId).phases, []);
      for (const [name, text, confirmed] of [
        ['first-key', source.replace('"key":"SPACE"', '"key":"ENTER"'), 0],
        ['first-frames', source.replace('"frames":2', '"frames":4'), 0],
        ['last-key', source.replace('"key":"R"', '"key":"E"'), 4],
      ] as const) {
        const result = await execute(name, text);
        assert.equal(result.status, 'failed'); assert.match(result.error, /物理键或持续帧/);
        assert.equal(result.nativeReplay.confirmedCommands, confirmed);
        assert.equal(result.inputActions, confirmed ? 1 : 0);
      }
      const wrong = await execute('assertion-regression', source.replace('physical_presses += 1', 'physical_presses += 2'));
      assert.equal(wrong.status, 'failed'); assert.equal(wrong.nativeReplay.confirmedCommands, 5);
      assert.equal(wrong.assertions[2].passed, false); assert.equal(wrong.assertions[2].observed, 4);
      assert.equal(wrong.nativeInputRecipe, undefined);
      const earlySource = source.replace('elapsed >= 2.2', 'elapsed >= 0.2').replace(
        '\t\t\tphase = "result"\nfunc lightmao_observe():',
        '\t\t\tphase = "result"\n\telif phase == "result":\n\t\telapsed += delta\n\t\tif elapsed >= 1.2:\n\t\t\tlevel = 2\n\t\t\tphase = "lineup"\nfunc lightmao_observe():');
      const early = await execute('early-stop', earlySource);
      assert.equal(early.status, 'failed'); assert.match(early.error, /提前命中/);
      assert(early.nativeReplay.confirmedCommands < 5);
      const exhausted = await execute('sequence-exhausted', source.replace('level += 1', 'level += 0'));
      assert.equal(exhausted.status, 'failed'); assert.match(exhausted.error, /耗尽/);
      assert.equal(exhausted.nativeReplay.confirmedCommands, 5); assert.equal(exhausted.inputActions, 2);
      assert.equal(exhausted.assertions[1].observed, 1);
      await writeFile(join(project.root, 'main.gd'), source);
      const count = store.list('playtest', owner).length;
      for (const [name, changes] of [
        ['foreign-session', { session: randomUUID() }], ['foreign-run', { run: randomUUID(), runs: new Set<string>() }],
        ['foreign-owner', { owner: randomUUID() }],
      ] as const) {
        const baseOptions = { service, owner, project: project.id, session,
          run, runs: new Set([run]), token: 'unbilled-loopback-only',
          allowed: ['run_godot_playtest', 'read_playtest_log'], authorize: async () => {},
          authorizeGodot: async () => {} };
        const scoped = createPlaytestTools({ ...baseOptions, ...changes });
        const result = value(await scoped.find(t => t.name === 'run_godot_playtest')!.execute(name,
          { replayOf: baseline.id, expectedSourceSha256: baseline.sourceSha256 }));
        assert(result.error); cases.push({ name, result });
      }
      for (const extra of [{ assertions: [] }, { visible: true }, { maxSteps: 90 }, { actionRules: [] }]) {
        const result = value(await play.execute('intent-' + Object.keys(extra)[0],
          { replayOf: baseline.id, expectedSourceSha256: baseline.sourceSha256, ...extra }));
        assert(result.error); cases.push({ name: 'intent-' + Object.keys(extra)[0], result });
      }
      for (const [name, path] of [
        ['recipe-bytes', join(root, 'playtests', owner, baseline.id, 'native-recipe.json')],
        ['observations-bytes', join(root, 'engine-jobs', sha(owner), baseline.engineJobId, 'artifacts',
          engines.get(owner, baseline.engineJobId).artifacts.find(a => a.path === 'playtest-observations.json')!.sha256)],
      ]) {
        const original = await readFile(path), changed = Buffer.from(original);
        changed[0] ^= 1; await writeFile(path, changed);
        const result = value(await play.execute('corrupt-' + name,
          { replayOf: baseline.id, expectedSourceSha256: baseline.sourceSha256 }));
        assert(result.error); assert.equal(store.list('playtest', owner).length, count);
        const retained = join(root, 'tamper-' + name + '.bin'); await writeFile(retained, changed);
        tampering.push({ name, path, retained, originalSha256: sha(original), changedSha256: sha(changed), result });
        await writeFile(path, original);
      }
      assert.equal(store.list('playtest', owner).length, count);
      assert.equal(value(await read.execute('read-again', { jobId: baseline.id, view: 'recipe' })).recipeSha256,
        recipe.recipeSha256);
      assert.equal(requests.length, 5, 'all replays and failures must preserve the original five decisions');
      for (const [path, text] of Object.entries(files))
        assert.equal(await readFile(join(project.root, path), 'utf8'), text);
      passed = true;
    } finally {
      const evidence = { protocol: 'godot-input-replay-service-fixture-v1', root, passed, owner,
        session, run, project, files, baseline, recipe, same, requests, cases, tampering, runtime,
        paidCalls: 0, fullGoalComplete: false };
      await service.close(); await engines.close(); await executor.close();
      backend.closeAllConnections(); await new Promise<void>(done => backend.close(() => done()));
      store.close(); await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
      console.log('Native input replay evidence: ' + join(root, 'evidence.json'));
    }
  });
