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
import { engineRunSchema } from '../apps/agent/engine-runner.ts';
import { engineExecution } from '../apps/agent/execution-observation.ts';
import { godotStateProbeSchema, type GodotStateProbe } from '../packages/shared/godot-state-probe.ts';
import { stateProducer, stateConsumer, stateBad, stateGood, stateCase } from './fixtures/godot-state-probe.ts';

const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');

test('state transfer rejects missing consumption, mixed probes and insufficient total settle frames', () => {
  const base = { ...stateCase, sourceSha256: hash('source') };
  assert.equal(engineRunSchema.parse({ action: 'probe_state', stateProbe: base, requestId: 'native-state' }).action, 'probe_state');
  for (const change of [{ steps: [] }, { assertions: [] }, { steps: [{ method: 'snapshot', args: [] }] },
    { steps: Array(9).fill(stateCase.steps[0]) }, { settleFrames: 121 },
    { assertions: [{ path: '/0/x', equals: 1, equalsResult: '/0/x' }] },
    { assertions: [{ path: '/0/~2x', equals: null }] }, { producer: '../outside.gd' }])
    assert.throws(() => godotStateProbeSchema.parse({ ...base, ...change }));
  for (const change of [{ visible: true }, { action: 'validate' }, { script: 'test.gd' },
    { frames: 8, stateProbe: { ...base, steps: [stateCase.steps[0], stateCase.steps[0]], settleFrames: 3 } },
    { signalProbe: {} }])
    assert.throws(() => engineRunSchema.parse({ action: 'probe_state', stateProbe: base, requestId: 'bad-state', ...change }));
});

test('native source returns expose lost identities and intermediate state; original game remains untouched', {
  timeout: 180000,
}, async t => {
  assert.equal(process.platform, 'darwin');
  const root = await realpath(await mkdtemp('/tmp/lm-godot-state-probe-'));
  const store = new Store(join(root, 'local.sqlite')), executor = new IsolatedExecutor(root);
  assert.equal((await executor.ready()).available, true);
  const projects = new ProjectService(store, root), owner = randomUUID(), runId = randomUUID();
  const project = await projects.create(owner, { name: 'Native state transfer diagnostics', engine: 'Godot', description: '' });
  const engines = new EngineService(store, root, executor, projects, resolve('.lightmao/tools/godot/4.7.2/Godot.app'));
  const jobs: any[] = [], originals: any[] = [];
  let passed = false;
  t.after(async () => {
    await engines.close(); await executor.close();
    const records = Object.fromEntries(['engine-job', 'engine-input', 'engine-log', 'engine-request',
      'engine-state-probe-driver'].map(k => [k, store.list(k, owner)]));
    store.close();
    const evidence = join(root, 'evidence.json');
    await writeFile(evidence, JSON.stringify({
      protocol: 'unbilled-native-godot-state-probe-v1', owner, project, runId, passed,
      sources: { stateProducer, stateConsumer, repairedConsumer: stateConsumer.replace(stateBad, stateGood) },
      originals, jobs, records,
      database: { path: join(root, 'local.sqlite'), sha256: hash(await readFile(join(root, 'local.sqlite'))) },
      paidCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false, grantsAcceptance: false,
    }, null, 2), { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ evidence, passed, jobs: jobs.map(j => ({
      id: j.id, status: j.status, code: j.code, reason: j.stateProbeReport?.reason,
      assertions: j.stateProbeReport?.assertions,
    })) }));
  });
  await mkdir(join(project.root, 'gameplay')); await mkdir(join(project.root, 'runtime'));
  await writeFile(join(project.root, stateCase.producer), stateProducer);
  await writeFile(join(project.root, stateCase.consumer), stateConsumer);
  await writeFile(join(project.root, 'project.godot'), '[application]\nconfig/name="State transfer probes"\n');
  await engines.useConfiguredEngine(owner, project.id);
  const snapshot = () => executor.file<EngineSnapshot>(project.root, false, 'fingerprint_project', {});
  const current = async (change: object = {}) => godotStateProbeSchema.parse({
    ...stateCase, sourceSha256: (await snapshot()).sha256, ...change,
  });
  const execute = async (stateProbe: GodotStateProbe) => {
    const started = await engines.start(owner, project.id, { action: 'probe_state', stateProbe,
      timeoutSeconds: 30, requestId: randomUUID() }, async () => {}, runId);
    const job = await engines.wait(owner, started.id);
    jobs.push(job); assert.equal(engineExecution(job), undefined);
    return job;
  };
  const oldInput = await current(), broken = await execute(oldInput);
  assert.equal(broken.code, 'ENGINE_STATE_PROBE_ASSERTIONS_FAILED', JSON.stringify(broken));
  assert.equal(broken.stateProbeReport!.assertions[0].observed, 'goblin');
  const brokenIdentity = broken.stateProbeReport!.assertions[0];
  assert('equalsResult' in brokenIdentity); assert.equal(brokenIdentity.expected, 'monk');
  await writeFile(join(project.root, stateCase.consumer), stateConsumer.replace(stateBad, stateGood));
  const stale = await execute(oldInput);
  assert.equal(stale.code, 'ENGINE_STATE_PROBE_SOURCE_MISMATCH');
  assert.equal(stale.phases.length, 0);
  const repaired = await execute(await current());
  assert.equal(repaired.status, 'completed', JSON.stringify(repaired));
  assert.equal(repaired.verification, 'process_only');
  assert.equal(repaired.stateProbeReport!.grantsAcceptance, false);
  const missing = await execute(await current({
    assertions: [{ path: '/0/absent', equalsResult: '/0/absent' }],
  }));
  const missingField = missing.stateProbeReport!.assertions[0];
  assert('equalsResult' in missingField);
  assert.equal(missingField.expectedMissing, true); assert.equal(missingField.observedMissing, true);
  assert.equal(missing.stateProbeReport!.status, 'mismatch');
  // Final state agrees, but a stale first transfer must still be visible.
  const intermittent = stateConsumer.replace(stateBad, stateGood.replace('"hp":u.hp', '"hp":100 if state.tick == 1 else u.hp'));
  await writeFile(join(project.root, stateCase.consumer), intermittent);
  const steps = [stateCase.steps[0], stateCase.steps[0]];
  const intermediate = await execute(await current({ steps, assertions: [
    { path: '/0/units/0/hp', equalsResult: '/0/units/0/hp' },
    { path: '/1/units/0/hp', equalsResult: '/1/units/0/hp' },
  ] }));
  assert.equal(intermediate.stateProbeReport!.assertions[0].passed, false);
  assert.equal(intermediate.stateProbeReport!.assertions[1].passed, true);
  // A consumer can mutate the actual dictionary; archived production return
  // must remain the pre-consumption value, not that mutation.
  await writeFile(join(project.root, stateCase.consumer),
    stateConsumer.replace(stateBad, stateGood + '\n\tstate.units[0].hp = 0'));
  const mutating = await execute(await current());
  assert.equal(mutating.status, 'completed', JSON.stringify(mutating));
  assert.equal((mutating.stateProbeReport!.steps[0].result as any).units[0].hp, 99);
  const nonJson = await execute(await current({
    steps: [{ method: 'invalid', args: [], consumeMethod: 'accept' }],
  }));
  assert.equal(nonJson.code, 'ENGINE_STATE_PROBE_UNAVAILABLE');
  assert.equal(nonJson.stateProbeReport!.reason, 'non_json_producer_return');
  const inherited = await execute(await current({
    steps: [{ method: 'get_instance_id', args: [], consumeMethod: 'accept' }],
  }));
  assert.equal(inherited.stateProbeReport!.reason, 'producer_method_missing');
  const missingConsumer = await execute(await current({
    steps: [{ method: 'snapshot', args: [], consumeMethod: 'missing' }],
  }));
  assert.equal(missingConsumer.stateProbeReport!.reason, 'consumer_method_missing');
  await writeFile(join(project.root, stateCase.consumer), stateConsumer
    .replace('func accept(state):', 'func accept(state):\n\tcall_deferred("_consume", state)\nfunc _consume(state):')
    .replace(stateBad, stateGood));
  const asynchronous = await execute(await current({ settleFrames: 2 }));
  assert.equal(asynchronous.status, 'completed', JSON.stringify(asynchronous));

  // Original producer and decoder methods run only in this independent copy.
  // Custom JSON observer reports decoded fields, never pixels/audio/original UI.
  const originalRoot = '/private/tmp/lightmao-engine-evaluation-tools/godot-recording-11/agent/workspaces/5d1e0eea-2285-42d8-a3bd-b1de6e3dfac4/18a0e27c-fa27-4bd1-9ec5-663b28aa93aa';
  const logic = await readFile(join(originalRoot, 'gameplay/battle_sim.gd'), 'utf8');
  const view = await readFile(join(originalRoot, 'runtime/battle_view.gd'), 'utf8');
  const functions = ['set_units', '_assign_formation', '_formation_pos', '_kind_label'].map(name => {
    const match = new RegExp(`^func ${name}\\([^]*?(?=^func |^# =|$(?![^]))`, 'mu').exec(view);
    assert(match); return { name, text: match[0].trimEnd() + '\n' };
  });
  const decoder = `extends RefCounted
var _units = {}
var _order = []
func observe():
\tvar units = []
\tfor id in _order:
\t\tvar e = _units[id]
\t\tunits.append({"id":id,"kind":e.kind,"hp":e.hp,"alive":e.alive})
\treturn {"units":units}
${functions.map(f => f.text).join('\n')}`;
  originals.push({ originalRoot, producer: logic, producerSha256: hash(logic), viewSha256: hash(view),
    functions, decoder, decoderSha256: hash(decoder) });
  await writeFile(join(project.root, stateCase.producer), logic);
  await writeFile(join(project.root, stateCase.consumer), decoder);
  const actualInput = await current({
    setup: [{ target: 'producer', method: 'start_battle', args: [] }],
    steps: [{ method: 'get_units', args: [], consumeMethod: 'set_units' }],
    assertions: Array.from({ length: 8 }, (_, i) => ({
      path: `/0/units/${i}/kind`, equalsResult: `/0/${i}/key`,
    })),
  });
  const actual = await execute(actualInput);
  assert.equal(actual.code, 'ENGINE_STATE_PROBE_ASSERTIONS_FAILED', JSON.stringify(actual));
  assert.equal(actual.stateProbeReport!.steps.length, 1);
  assert.equal(actual.stateProbeReport!.assertions.filter(a => !a.passed).length, 5);
  assert(actual.stateProbeReport!.assertions.every(a => a.observed === 'goblin'));
  // Repair this copy's decoder only. Original source remains byte-identical.
  await writeFile(join(project.root, stateCase.consumer), decoder.replace(
    'str(d.get("kind", "goblin"))', 'str(d.get("kind", d.get("key", "goblin")))'));
  const actualRepaired = await execute(await current({
    ...actualInput, sourceSha256: (await snapshot()).sha256,
  }));
  assert.equal(actualRepaired.status, 'completed', JSON.stringify(actualRepaired));
  assert(actualRepaired.stateProbeReport!.assertions.every(a => a.passed));
  assert.equal(hash(await readFile(join(originalRoot, 'gameplay/battle_sim.gd'))), hash(logic));
  assert.equal(hash(await readFile(join(originalRoot, 'runtime/battle_view.gd'))), hash(view));
  assert.equal(store.list('playtest', owner).length, 0);
  passed = true;
});
