import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Store } from '../packages/shared/store.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { EngineService } from '../apps/agent/engines.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import { godotSignalProbeSchema, type GodotSignalProbe } from '../packages/shared/godot-signal-probe.ts';
import { engineExecution } from '../apps/agent/execution-observation.ts';
import { engineRunSchema } from '../apps/agent/engine-runner.ts';
import { producer, consumer, bad, good, producedCase } from './fixtures/godot-produced-signal-probe.ts';

const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');

test('produced event specifications reject injection mixing, ambiguous comparisons and unbounded calls', () => {
  const base = { ...producedCase, sourceSha256: hash('source') };
  assert.equal(engineRunSchema.parse({ action: 'probe_signal', signalProbe: base, requestId: 'actual' }).action, 'probe_signal');
  for (const change of [{ args: [] }, { emission: undefined }, { assertions: [] },
    { emission: { calls: [] } }, { emission: { calls: [{ method: 'cast', args: [], repeat: 121 }] } },
    { emission: { calls: Array(3).fill({ method: 'cast', args: [], repeat: 81 }) } },
    { emission: { calls: [{ method: 'cast', args: [] }], minEvents: 2, maxEvents: 1 } },
    { assertions: [{ path: '/x', equals: null, equalsEvent: '/0/0/x' }] },
    { assertions: [{ path: '/x', equalsEvent: '/0/~2x' }] }])
    assert.throws(() => godotSignalProbeSchema.parse({ ...base, ...change }));
});

test('native production calls compare actual event fields, reject missing emission and retain original per-target evidence', {
  timeout: 180000,
}, async t => {
  assert.equal(process.platform, 'darwin');
  const dir = await realpath(await mkdtemp('/tmp/lm-godot-produced-probe-'));
  const store = new Store(join(dir, 'local.sqlite')), executor = new IsolatedExecutor(dir);
  assert.equal((await executor.ready()).available, true);
  const projects = new ProjectService(store, dir), owner = randomUUID(), runId = randomUUID();
  const project = await projects.create(owner, { name: 'Produced signal native diagnostics', engine: 'Godot', description: '' });
  const engines = new EngineService(store, dir, executor, projects, resolve('.lightmao/tools/godot/4.7.2/Godot.app'));
  const jobs: any[] = [], originals: any[] = [];
  let passed = false;
  t.after(async () => {
    await engines.close(); await executor.close();
    const records = Object.fromEntries(['engine-job', 'engine-input', 'engine-log', 'engine-request',
      'engine-signal-probe-driver'].map(k => [k, store.list(k, owner)]));
    store.close();
    const evidence = join(dir, 'evidence.json');
    await writeFile(evidence, JSON.stringify({
      protocol: 'unbilled-native-godot-produced-signal-probe-v1', owner, project, runId, passed,
      sources: { producer, consumer, repairedConsumer: consumer.replace(bad, good) }, originals,
      jobs, records, database: { path: join(dir, 'local.sqlite'), sha256: hash(await readFile(join(dir, 'local.sqlite'))) },
      paidCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false, grantsAcceptance: false,
    }, null, 2), { mode: 0o600, flag: 'wx' });
    console.log(JSON.stringify({ evidence, passed, jobs: jobs.map(j => ({
      id: j.id, status: j.status, code: j.code, reason: j.signalProbeReport?.reason,
      assertions: j.signalProbeReport?.assertions,
    })) }));
  });
  await mkdir(join(project.root, 'gameplay')); await mkdir(join(project.root, 'runtime'));
  await writeFile(join(project.root, producedCase.producer), producer);
  await writeFile(join(project.root, producedCase.consumer), consumer);
  await writeFile(join(project.root, 'project.godot'), '[application]\nconfig/name="Produced signal probes"\n');
  await engines.useConfiguredEngine(owner, project.id);
  const snapshot = () => executor.file<EngineSnapshot>(project.root, false, 'fingerprint_project', {});
  const current = async (change: object = {}) => godotSignalProbeSchema.parse({
    ...producedCase, sourceSha256: (await snapshot()).sha256, ...change,
  });
  const execute = async (input: GodotSignalProbe) => {
    const started = await engines.start(owner, project.id, { action: 'probe_signal',
      signalProbe: input, timeoutSeconds: 30, requestId: randomUUID() }, async () => {}, runId);
    const job = await engines.wait(owner, started.id);
    jobs.push(job); assert.equal(engineExecution(job), undefined);
    return job;
  };
  const oldInput = await current(), mismatch = await execute(oldInput);
  assert.equal(mismatch.code, 'ENGINE_SIGNAL_PROBE_ASSERTIONS_FAILED', JSON.stringify(mismatch));
  const report = mismatch.signalProbeReport!;
  assert.equal(report.protocol, 'godot-produced-signal-probe-v1');
  assert.equal(report.inputOrigin, 'host-called-producer-methods');
  assert.equal(Object.hasOwn(report, 'injectedArgs'), false);
  assert.deepEqual(report.methodCalls, [{ index: 0, iteration: 0, result: { count: 1 } }]);
  assert.deepEqual(report.assertions[1].expected, [{ unit_id: 'foe-1', amount: 37 }]);
  assert.deepEqual(report.assertions[1].observed, []);
  await writeFile(join(project.root, producedCase.consumer), consumer.replace(bad, good));
  const stale = await execute(oldInput);
  assert.equal(stale.code, 'ENGINE_SIGNAL_PROBE_SOURCE_MISMATCH');
  assert.equal(stale.phases.length, 0);
  const repaired = await execute(await current());
  assert.equal(repaired.status, 'completed', JSON.stringify(repaired));
  assert.equal(repaired.verification, 'process_only');
  assert.equal(repaired.signalProbeReport!.grantsAcceptance, false);
  assert(repaired.signalProbeReport!.assertions.every(a => a.passed));
  const missing = await execute(await current({ assertions: [{ path: '/absent', equalsEvent: '/0/0/absent' }] }));
  assert.equal(missing.signalProbeReport!.status, 'mismatch');
  assert.equal(missing.signalProbeReport!.assertions[0].expectedMissing, true);
  assert.equal(missing.signalProbeReport!.assertions[0].observedMissing, true);
  const silent = await execute(await current({ emission: { calls: [{ method: 'silent', args: [] }] } }));
  assert.equal(silent.code, 'ENGINE_SIGNAL_PROBE_UNAVAILABLE');
  assert.equal(silent.signalProbeReport!.reason, 'produced_signal_event_count_mismatch');
  const overflow = await execute(await current({
    emission: { calls: [{ method: 'cast', args: [36], repeat: 3 }], maxEvents: 2 },
  }));
  assert.equal(overflow.code, 'ENGINE_SIGNAL_PROBE_UNAVAILABLE');
  assert.equal(overflow.signalProbeReport!.reason, 'event_or_result_budget');
  const nativeInjection = await execute(await current({
    emission: { calls: [{ method: 'emit_signal', args: ['skill', { caster: 'manual', damages: [] }] }] },
  }));
  assert.equal(nativeInjection.signalProbeReport!.reason, 'trigger_method_missing');
  const repeated = await execute(await current({
    emission: { calls: [{ method: 'cast', args: [36], repeat: 3 }], minEvents: 3, maxEvents: 3 },
    assertions: [{ path: '/damages', equalsEvent: '/2/0/damages' }],
  }));
  assert.equal(repeated.status, 'completed', JSON.stringify(repeated));
  assert.deepEqual(repeated.signalProbeReport!.methodCalls?.map(c => c.iteration), [0, 1, 2]);
  assert.deepEqual(repeated.signalProbeReport!.assertions[0].expected, [{ unit_id: 'foe-3', amount: 39 }]);
  await writeFile(join(project.root, producedCase.consumer), consumer.replace(bad, good)
    .replace('func observe(): return last', 'func observe(): return Vector2.ONE'));
  const nonJson = await execute(await current());
  assert.equal(nonJson.code, 'ENGINE_SIGNAL_PROBE_UNAVAILABLE');
  await writeFile(join(project.root, producedCase.consumer),
    consumer.replace(bad, 'call_deferred("_consume", payload)')
      .replace('func observe():', `func _consume(payload):\n\t${good}\nfunc observe():`));
  const asynchronous = await execute(await current({ settleFrames: 2 }));
  assert.equal(asynchronous.status, 'completed', JSON.stringify(asynchronous));
  assert.equal(asynchronous.signalProbeReport!.assertions[1].passed, true);

  // Execute the real stopped producer in a separate diagnostic copy. The sink
  // contains verbatim on_event/_arg only; no original drawing or audio executes.
  const originalRoot = '/private/tmp/lightmao-engine-evaluation-tools/godot-recording-11/agent/workspaces/5d1e0eea-2285-42d8-a3bd-b1de6e3dfac4/18a0e27c-fa27-4bd1-9ec5-663b28aa93aa';
  const logic = await readFile(join(originalRoot, 'gameplay/battle_sim.gd'), 'utf8');
  const view = await readFile(join(originalRoot, 'runtime/battle_view.gd'), 'utf8');
  const functions = ['on_event', '_arg'].map(name => {
    const match = new RegExp(`^func ${name}\\([^]*?(?=^func |^# =|$(?![^]))`, 'mu').exec(view);
    assert(match); return { name, text: match[0].trimEnd() + '\n' };
  });
  const decoder = `extends RefCounted
var last = {}
var _numbers = []
var _effects = []
func queue_redraw(): pass
func set_phase(_value): pass
func play_bgm(): pass
func stop_bgm(): pass
func play_sfx(_value): pass
func _do_hit(_a, _b, _c, _d, _e): pass
func _do_death(_a): pass
func _do_skill(caster, target, skill, value):
\tlast = {"caster":caster,"target":target,"skill":skill,"value":value}
func accept(payload): on_event("skill_cast",payload)
func observe(): return last
${functions.map(f => f.text).join('\n')}`;
  originals.push({ originalRoot, producer: logic, producerSha256: hash(logic),
    viewSha256: hash(view), functions, decoder, decoderSha256: hash(decoder) });
  await writeFile(join(project.root, producedCase.producer), logic);
  await writeFile(join(project.root, producedCase.consumer), decoder);
  const actual = await execute(await current({
    signal: 'skill_cast',
    emission: { calls: [{ method: 'start_battle', args: [] }, { method: 'simulate', args: [4.0] }],
      minEvents: 1, maxEvents: 1 },
    assertions: [{ path: '/value', equalsEvent: '/0/0/damages/0/amount' },
      { path: '/target', equalsEvent: '/0/0/damages/0/unit_id' }],
  }));
  assert.equal(actual.code, 'ENGINE_SIGNAL_PROBE_ASSERTIONS_FAILED', JSON.stringify(actual));
  assert.equal(actual.signalProbeReport!.assertions[0].observed, 0);
  assert.equal(actual.signalProbeReport!.assertions[0].expected, 1000);
  assert.equal((actual.signalProbeReport!.capturedArgs[0][0] as any).damages.length, 4);
  assert.equal(actual.signalProbeReport!.assertions[1].expected, 'enemy_enemy_b_1');
  assert.equal(actual.signalProbeReport!.assertions[1].observed, '');
  assert.equal(hash(await readFile(join(originalRoot, 'gameplay/battle_sim.gd'))), hash(logic));
  assert.equal(hash(await readFile(join(originalRoot, 'runtime/battle_view.gd'))), hash(view));
  assert.equal(store.list('playtest', owner).length, 0);
  passed = true;
});
