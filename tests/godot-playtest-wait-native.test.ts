import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../packages/shared/store.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { EngineService } from '../apps/agent/engines.ts';
import { PlaytestService } from '../apps/agent/playtests.ts';
import { godotDecisionObservation, godotPlaytestCommand } from '../apps/agent/godot-playtest-protocol.ts';
import type { DecisionRequest } from '../packages/shared/system-one.ts';

const godot = resolve('.lightmao/tools/godot/4.7.2/Godot.app');
let available = process.platform === 'darwin';
try { await access(godot); } catch { available = false; }

// Authored diagnostic only: no recording-specific game logic or paid inference.
const scene = `extends Node2D
var phase := "lineup"
var level := 1
var elapsed := 0.0
var physical_presses := 0
var held_during_transition := false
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
\t\tif elapsed > 0.2 and Input.is_physical_key_pressed(KEY_SPACE):
\t\t\theld_during_transition = true
\t\tif elapsed >= 2.2:
\t\t\tphase = "result"
func lightmao_observe():
\treturn {"phase":phase,"level":level,"elapsed":elapsed,"physical_presses":physical_presses,"held_during_transition":held_during_transition}
func lightmao_actions():
\tif phase == "lineup":
\t\treturn [{"id":"start","label":"Start","key":"SPACE","frames":2}]
\tif phase == "result":
\t\treturn [{"id":"next","label":"Next level","key":"R","frames":2}]
\treturn []
`;

async function fixture(t: TestContext, source = scene) {
  const root = await mkdtemp(join(tmpdir(), 'lm-godot-wait-'));
  const store = new Store(join(root, 'test.sqlite'));
  const projects = new ProjectService(store, root);
  const executor = new IsolatedExecutor(root);
  await executor.ready();
  const owner = randomUUID(), session = randomUUID();
  const requests: DecisionRequest[] = [];
  const backend = createServer(async (req, res) => {
    assert.equal(req.url, '/api/v1/systemone');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw) as DecisionRequest;
    requests.push(request);
    const evidence = request.state as { game_state: { phase: string; level: number } };
    const operations = request.questions.operation;
    assert.equal(operations.type, 'choice');
    const operation = evidence.game_state.phase === 'versus'
      ? ('WAIT' in operations.criteria ? 'WAIT' : 'DONE') : 'PRESS_KEY';
    const answers = Object.fromEntries(Object.entries(request.questions).map(([id, question]) => {
      assert.equal(question.type, 'choice');
      const keys = Object.keys(question.criteria);
      const choice = id === 'operation' ? operation : keys[0];
      return [id, { type: 'choice', choice, confidence: 1,
        probabilities: Object.fromEntries(keys.map(key => [key, key === choice ? 1 : 0])) }];
    }));
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      requestId: 'unbilled-native-wait-' + requests.length,
      model: 'fixed-local-protocol-stub', answers,
    }));
  });
  await new Promise<void>(done => backend.listen(0, '127.0.0.1', done));
  const engines = new EngineService(store, root, executor, projects, godot);
  const service = new PlaytestService(store, root, executor, projects,
    'http://127.0.0.1:' + (backend.address() as { port: number }).port, undefined, engines);
  t.after(async () => {
    await service.close();
    await engines.close();
    await executor.close();
    backend.closeAllConnections();
    await new Promise<void>(done => backend.close(() => done()));
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const project = await projects.create(owner, { name: 'Native automatic transition',
    description: 'Unbilled driver fixture', engine: 'Godot' });
  await writeFile(join(project.root, 'project.godot'),
    '[application]\nconfig/name="Native wait"\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n');
  await writeFile(join(project.root, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="WaitFixture" type="Node2D"]\nscript = ExtResource("1")\n');
  await writeFile(join(project.root, 'main.gd'), source);
  const grant = await engines.prepare(owner, project.id);
  await engines.confirm(owner, project.id, grant.grantId);
  return { root, store, engines, service, project, owner, session, requests };
}

test('native waits have a fixed strict command and a distinct host target, never inferred from game state', () => {
  for (const value of [{ waitFrames: 60 }, { actionId: 'start' }, { quit: true }])
    assert.equal(godotPlaytestCommand.safeParse(value).success, true);
  for (const value of [
    {}, { waitFrames: 0 }, { waitFrames: 120 }, { waitFrames: '60' }, { quit: false },
    { waitFrames: 60, actionId: 'start' }, { waitFrames: 60, quit: true },
    { actionId: 'start', script: 'pass' }, { actionId: 'start;quit' },
  ]) assert.equal(godotPlaytestCommand.safeParse(value).success, false);
  const legacy = { id: 'job:0', state: { waitFrames: 60 },
    actions: [{ id: 'wait', label: 'Game input', key: 'SPACE', frames: 1 }] };
  assert.deepEqual(godotDecisionObservation('project', legacy).actions.map(a => a.operation), ['PRESS_KEY']);
  assert.deepEqual(godotDecisionObservation('project', { ...legacy, waitFrames: 60 }).actions.map(a => a.id),
    ['godot:wait', 'godot-host:wait']);
});

test('real Godot WAIT traverses an actionless timed transition without another key and reaches next level',
  { skip: !available, timeout: 30000 }, async t => {
    const f = await fixture(t);
    const initial = await f.service.startGodot(f.owner, f.project.id, f.session, {
      requestId: randomUUID(), goal: 'Start, wait for result, then enter the next lineup',
      maxSteps: 7, maxDurationSeconds: 30,
      stopWhen: {
        after: [{ field: 'phase', op: 'eq', value: 'result' }],
        all: [{ field: 'phase', op: 'eq', value: 'lineup' }, { field: 'level', op: 'eq', value: 2 }],
      },
      assertions: [
        { field: 'phase', op: 'eq', value: 'result', timing: 'ever' },
        { field: 'level', op: 'eq', value: 2 },
        { field: 'physical_presses', op: 'eq', value: 2 },
        { field: 'held_during_transition', op: 'eq', value: false },
      ],
    }, 'local-stub-only', async () => {});
    const job = await f.service.wait(f.owner, initial.id);
    assert.equal(job.status, 'passed', job.error);
    assert.equal(job.completionReason, 'stop-when');
    assert.equal(job.inputActions, 2);
    assert.equal(new Set(job.inputProfile?.actions).size, 2, 'WAIT and elapsed frames do not count as new inputs');
    assert.equal(job.lastObservedState?.driver_inputs, 2);
    assert.equal(job.lastObservedState?.driver_waits, 3);
    assert.equal(job.lastObservedState?.driver_steps, 5);
    assert(job.stopAfterEvidence);
    assert.notEqual(job.stopAfterEvidence.observationId, job.stopEvidence?.match.observationId);
    const waiting = f.requests.filter(request =>
      (request.state as { game_state: { phase: string } }).game_state.phase === 'versus');
    assert.equal(waiting.length, 3);
    for (const request of waiting) {
      assert('wait_target' in request.questions);
      assert(!('press_key_target' in request.questions));
    }
    assert.equal(await readFile(join(f.project.root, 'main.gd'), 'utf8'), scene);
  });

test('native wait consumes one current observation, advances real frames, rejects stale and foreign commands',
  { skip: !available, timeout: 30000 }, async t => {
    const f = await fixture(t);
    const job = await f.engines.start(f.owner, f.project.id, {
      action: 'playtest', requestId: randomUUID(), frames: 3600, timeoutSeconds: 20,
    }, async () => {});
    const initial = await f.engines.godotObservation(f.owner, job.id);
    assert.equal(initial.waitFrames, 60);
    const before = f.store.list('godot-playtest-input', f.owner).length;
    await assert.rejects(f.engines.godotWait(randomUUID(), job.id, initial.id));
    await assert.rejects(f.engines.godotInput(f.owner, job.id, initial.id, 'unobserved'));
    await assert.rejects(f.engines.godotInput(f.owner, job.id, initial.id, 'start', true));
    assert.equal(f.store.list('godot-playtest-input', f.owner).length, before);
    await f.engines.godotInput(f.owner, job.id, initial.id, 'start');
    const started = await f.engines.godotObservation(f.owner, job.id, initial.id);
    assert.equal(started.state.phase, 'versus');
    assert.deepEqual(started.actions, []);
    await f.engines.godotWait(f.owner, job.id, started.id);
    await assert.rejects(f.engines.godotWait(f.owner, job.id, started.id), /已过期/);
    const next = await f.engines.godotObservation(f.owner, job.id, started.id);
    assert(Number(next.state.elapsed) > Number(started.state.elapsed) + 0.9);
    assert.equal(next.state.physical_presses, 1);
    assert.equal(next.state.driver_inputs, 1);
    assert.equal(next.state.driver_waits, 1);
    const commands = f.store.list<{ id: string; waitFrames?: number; actionId?: string; state: string }>(
      'godot-playtest-input', f.owner);
    const waits = commands.filter(c => c.waitFrames);
    assert.equal(waits.length, 1);
    assert.equal(waits[0].state, 'completed');
    assert.equal(waits[0].actionId, undefined);
    assert.equal(waits[0].waitFrames, 60);
    await f.engines.godotInput(f.owner, job.id, next.id, undefined, true);
    assert.equal((await f.engines.wait(f.owner, job.id)).status, 'completed');
    await assert.rejects(f.engines.godotWait(f.owner, job.id, next.id));
    assert.equal(await readFile(join(f.project.root, 'main.gd'), 'utf8'), scene);
  });

test('native WAIT respects explicit experiment steps and cannot satisfy required physical input by waiting alone',
  { skip: !available, timeout: 45000 }, async t => {
    const f = await fixture(t);
    const start = async (maxSteps: number) => {
      const initial = await f.service.startGodot(f.owner, f.project.id, f.session, {
        requestId: randomUUID(), goal: 'Wait for the actual timed result',
        maxSteps, maxDurationSeconds: 30,
        stopWhen: { all: [{ field: 'phase', op: 'eq', value: 'result' }] },
        assertions: [{ field: 'phase', op: 'eq', value: 'result' }],
      }, 'local-stub-only', async () => {});
      return f.service.wait(f.owner, initial.id);
    };
    const limited = await start(2);
    assert.equal(limited.status, 'failed');
    assert.match(limited.error!, /步数预算/);
    assert.equal(limited.inputActions, 1);
    assert.equal(limited.steps, 2);
    assert.equal(limited.lastObservedState?.driver_waits, 1);
    assert.equal(limited.lastObservedState?.phase, 'versus');
    assert.equal(limited.stopEvidence, undefined);
    const automatic = scene.replace('var phase := "lineup"', 'var phase := "versus"');
    await writeFile(join(f.project.root, 'main.gd'), automatic);
    const waitOnly = await start(5);
    assert.equal(waitOnly.status, 'failed');
    assert.equal(waitOnly.completionReason, 'stop-when');
    assert.equal(waitOnly.stopEvidence?.satisfied, true);
    assert.equal(waitOnly.assertions[0].passed, true);
    assert.equal(waitOnly.inputActions, 0);
    assert.equal(waitOnly.lastObservedState?.physical_presses, 0);
    assert.equal(waitOnly.lastObservedState?.driver_waits, 3);
    assert.equal(await readFile(join(f.project.root, 'main.gd'), 'utf8'), automatic);
  });

test('native WAIT shares the existing 64-command limit with keys and is unavailable at the boundary',
  { skip: !available, timeout: 30000 }, async t => {
    const f = await fixture(t, `extends Node2D
func lightmao_observe():
\treturn {}
func lightmao_actions():
\treturn [{"id":"advance","label":"Observed input","key":"SPACE","frames":1}]
`);
    const job = await f.engines.start(f.owner, f.project.id, {
      action: 'playtest', requestId: randomUUID(), frames: 3600, timeoutSeconds: 20,
    }, async () => {});
    let observed = await f.engines.godotObservation(f.owner, job.id);
    for (let i = 0; i < 63; i++) {
      await f.engines.godotInput(f.owner, job.id, observed.id, 'advance');
      observed = await f.engines.godotObservation(f.owner, job.id, observed.id);
    }
    assert.equal(observed.waitFrames, 60);
    await f.engines.godotWait(f.owner, job.id, observed.id);
    const final = await f.engines.godotObservation(f.owner, job.id, observed.id);
    assert.equal(final.state.driver_steps, 64);
    assert.equal(final.state.driver_inputs, 63);
    assert.equal(final.state.driver_waits, 1);
    assert.deepEqual(final.actions, []);
    assert.equal(final.waitFrames, undefined);
    await assert.rejects(f.engines.godotWait(f.owner, job.id, final.id), /未提供/);
    await assert.rejects(f.engines.godotInput(f.owner, job.id, final.id, 'advance'), /已观察动作/);
    assert.equal(f.store.list('godot-playtest-input', f.owner).length, 64);
    await f.engines.godotInput(f.owner, job.id, final.id, undefined, true);
    assert.equal((await f.engines.wait(f.owner, job.id)).status, 'completed');
  });
