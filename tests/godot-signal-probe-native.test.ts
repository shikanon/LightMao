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
import { godotSignalProbeSchema, type GodotSignalProbe } from '../packages/shared/godot-signal-probe.ts';
import { producerSource, consumerSource, badAdapter, goodAdapter, probeCase } from './fixtures/godot-signal-probe.ts';

const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
test('signal probes require explicit current source, JSON input, bounded observation and no window', () => {
  const base = { action: 'probe_signal', signalProbe: { ...probeCase, sourceSha256: hash('source') }, requestId: 'probe' };
  assert.equal(engineRunSchema.parse(base).action, 'probe_signal');
  for (const change of [{ signalProbe: undefined }, { script: 'tests/smoke.gd' }, { visible: true },
    { frames: 2 }, { action: 'validate' }, { movieCapture: { width: 240, height: 240 } }])
    assert.throws(() => engineRunSchema.parse({ ...base, ...change }));
  for (const change of [{ producer: '../foreign.gd' }, { consumer: '/tmp/a.gd' },
    { consumer: 'docs/password.gd' }, { consumer: 'a\\b.gd' }, { signal: 'impact;quit()' },
    { assertions: [] }, { assertions: [{ path: '/a~2b', equals: null }] },
    { args: [Infinity] }, { args: ['x'.repeat(4001)] }, { args: Array(9).fill(0) },
    { settleFrames: 121 }, { args: [{ value: 2 ** 54 }] }, { untrustedOverride: true }])
    assert.throws(() => godotSignalProbeSchema.parse({ ...base.signalProbe, ...change }));
});

test('fixed native signal driver detects envelope loss, rechecks actual source and refuses incomplete probes', {
  timeout: 120000,
}, async t => {
  assert.equal(process.platform, 'darwin');
  const dir = await realpath(await mkdtemp('/tmp/lm-godot-signal-probe-'));
  const store = new Store(join(dir, 'local.sqlite')), executor = new IsolatedExecutor(dir);
  assert.equal((await executor.ready()).available, true);
  const projects = new ProjectService(store, dir);
  const engines = new EngineService(store, dir, executor, projects, resolve('.lightmao/tools/godot/4.7.2/Godot.app'));
  const owner = randomUUID(), project = await projects.create(owner, {
    name: 'Native signal contract diagnostics', engine: 'Godot', description: '',
  });
  const scalarProducer = producerSource + 'signal scalar(actor: String, target: String, damage: int, critical: bool)\n';
  const scalarConsumer = consumerSource.replace(badAdapter, goodAdapter) +
    'func scalar_hit(actor: String, target: String, damage: int, critical: bool):\n' +
    '\tlast = {"actor":actor,"target":target,"damage":damage,"critical":critical}\n';
  const runId = randomUUID(), jobs: any[] = [];
  let passed = false;
  t.after(async () => {
    await engines.close(); await executor.close();
    const records = Object.fromEntries(['engine-job', 'engine-input', 'engine-log', 'engine-request',
      'engine-signal-probe-driver'].map(k => [k, store.list(k, owner)]));
    store.close();
    const evidence = join(dir, 'evidence.json');
    await writeFile(evidence, JSON.stringify({
      protocol: 'unbilled-native-godot-signal-probe-v1', owner, project, runId, passed,
      sources: { producerSource, consumerSource, repairedConsumer: consumerSource.replace(badAdapter, goodAdapter),
        scalarProducer, scalarConsumer },
      jobs, records, database: { path: join(dir, 'local.sqlite'), sha256: hash(await readFile(join(dir, 'local.sqlite'))) },
      paidCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false, grantsAcceptance: false,
    }, null, 2), { mode: 0o600, flag: 'wx' });
    console.log(JSON.stringify({ evidence, passed }));
  });
  await mkdir(join(project.root, 'gameplay'));
  await mkdir(join(project.root, 'runtime'));
  await writeFile(join(project.root, probeCase.producer), producerSource);
  await writeFile(join(project.root, probeCase.consumer), consumerSource);
  await writeFile(join(project.root, 'project.godot'), '[application]\nconfig/name="Signal probes"\n');
  await engines.useConfiguredEngine(owner, project.id);
  const snapshot = () => executor.file<EngineSnapshot>(project.root, false, 'fingerprint_project', {});
  const execute = async (input: GodotSignalProbe) => {
    const started = await engines.start(owner, project.id, { action: 'probe_signal',
      signalProbe: input, timeoutSeconds: 30, requestId: randomUUID() }, async () => {}, runId);
    const job = await engines.wait(owner, started.id);
    jobs.push(job);
    assert.equal(engineExecution(job), undefined);
    return job;
  };
  const first = godotSignalProbeSchema.parse({ ...probeCase, sourceSha256: (await snapshot()).sha256 });
  const mismatch = await execute(first);
  assert.equal(mismatch.code, 'ENGINE_SIGNAL_PROBE_ASSERTIONS_FAILED', JSON.stringify(mismatch));
  assert.equal(mismatch.signalProbeReport!.status, 'mismatch');
  assert.equal(mismatch.signalProbeReport!.signature[0].name, 'payload');
  assert.equal(mismatch.signalProbeReport!.signature[0].type, 27);
  assert.deepEqual(mismatch.signalProbeReport!.capturedArgs, [first.args]);
  assert(mismatch.signalProbeReport!.assertions.every(a => !a.passed && !a.observedMissing));
  assert.equal(mismatch.signalProbeReport!.after && (mismatch.signalProbeReport!.after as any).damage, 0);
  await writeFile(join(project.root, probeCase.consumer), consumerSource.replace(badAdapter, goodAdapter));
  const stale = await execute(first);
  assert.equal(stale.code, 'ENGINE_SIGNAL_PROBE_SOURCE_MISMATCH');
  assert.equal(stale.phases.length, 0);
  const current = godotSignalProbeSchema.parse({ ...probeCase, sourceSha256: (await snapshot()).sha256 });
  const good = await execute(current);
  assert.equal(good.status, 'completed', JSON.stringify(good));
  assert.equal(good.verification, 'process_only');
  assert.equal(good.signalProbeReport!.status, 'passed');
  assert.equal(good.signalProbeReport!.grantsAcceptance, false);
  assert(good.signalProbeReport!.assertions.every(a => a.passed));
  const missing = await execute({ ...current, assertions: [{ path: '/missing', equals: null }] });
  assert.equal(missing.signalProbeReport!.status, 'mismatch');
  assert.equal(missing.signalProbeReport!.assertions[0].observedMissing, true);
  assert(!Object.hasOwn(missing.signalProbeReport!.assertions[0], 'observed'));
  const arity = await execute({ ...current, args: [] });
  assert.equal(arity.signalProbeReport!.status, 'unavailable');
  assert.equal(arity.signalProbeReport!.reason, 'signal_arity_mismatch');
  const observer = await execute({ ...current, observeMethod: 'absent' });
  assert.equal(observer.signalProbeReport!.reason, 'signal_or_observer_missing');
  assert.equal(await readFile(join(project.root, probeCase.producer), 'utf8'), producerSource);
  assert.equal(await readFile(join(project.root, probeCase.consumer), 'utf8'), consumerSource.replace(badAdapter, goodAdapter));
  await writeFile(join(project.root, probeCase.producer), scalarProducer);
  await writeFile(join(project.root, probeCase.consumer), scalarConsumer);
  const scalar = await execute({ ...current, sourceSha256: (await snapshot()).sha256, signal: 'scalar',
    args: ['unit-alpha', 'unit-beta', 37, true], binding: { mode: 'direct', method: 'scalar_hit' } });
  assert.equal(scalar.status, 'completed', JSON.stringify(scalar));
  assert.deepEqual(scalar.signalProbeReport!.signature.map(a => a.name), ['actor', 'target', 'damage', 'critical']);
  assert.equal(scalar.signalProbeReport!.assertions.every(a => a.passed), true);
  const noBinding = scalarConsumer.replace('source.impact.connect(func(value): _accept(["payload"], [value]))', 'pass');
  await writeFile(join(project.root, probeCase.consumer), noBinding);
  const unconnected = await execute({ ...current, sourceSha256: (await snapshot()).sha256 });
  assert.equal(unconnected.signalProbeReport!.reason, 'consumer_signal_connection_missing');
  await writeFile(join(project.root, probeCase.consumer), scalarConsumer.replace('func observe(): return last',
    'func observe(): return Vector2.ONE'));
  const nonJson = await execute({ ...current, sourceSha256: (await snapshot()).sha256 });
  assert.equal(nonJson.signalProbeReport!.reason, 'non_json_observation');
  await writeFile(join(project.root, probeCase.consumer), scalarConsumer);
  await writeFile(join(project.root, 'lightmao_signal_probe.gd'), 'SOURCE_COLLISION_CANARY');
  const collision = await execute({ ...current, sourceSha256: (await snapshot()).sha256 });
  assert.equal(collision.status, 'failed');
  assert.equal(collision.phases.length, 0);
  assert.equal(collision.code, 'EEXIST');
  assert.equal(await readFile(join(project.root, 'lightmao_signal_probe.gd'), 'utf8'), 'SOURCE_COLLISION_CANARY');
  assert.equal(store.list('playtest', owner).length, 0);
  passed = true;
});
