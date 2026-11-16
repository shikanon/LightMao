import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Store } from '../packages/shared/store.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { EngineService } from '../apps/agent/engines.ts';

const originalRoot = '/private/tmp/lightmao-engine-evaluation-tools/godot-recording-11/agent/workspaces/5d1e0eea-2285-42d8-a3bd-b1de6e3dfac4/18a0e27c-fa27-4bd1-9ec5-663b28aa93aa';
const paths = ['gameplay/battle_sim.gd', 'runtime/battle_view.gd', 'runtime/ui_kit.gd'];
const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const functionText = (text: string, name: string) => {
  const match = new RegExp(`^func ${name}\\([^]*?(?=^func |^# =|$(?![^]))`, 'mu').exec(text);
  assert(match, 'Original function must exist: ' + name);
  return match[0].trimEnd() + '\n';
};
const script = `extends SceneTree
func _initialize():
\tvar sim = load("res://gameplay/battle_sim.gd").new()
\tvar bound = load("res://runtime/battle_view.gd").new()
\tvar direct = load("res://runtime/battle_view.gd").new()
\tvar payload = {"attacker_id":"a","target_id":"b","damage":37,"crit":true,"kind":"normal"}
\tvar state = {"units":[{"id":"a","side":"ally","kind":"monk","hp":100,"max_hp":100},{"id":"b","side":"enemy","kind":"goblin","hp":100,"max_hp":100}]}
\tbound.apply_state(state)
\tdirect.apply_state(state)
\tvar connected = bound.bind_sim(sim)
\tvar captured = []
\tsim.attack_hit.connect(func(value): captured.append(value.duplicate(true)))
\tsim.emit_signal("attack_hit", payload)
\tdirect.on_event("attack_hit", payload)
\tprint("LIGHTMAO_SIGNAL_ENVELOPE_REPRODUCTION:" + JSON.stringify({"connected":connected,"injected":payload,"captured":captured,"bound":bound.observe(),"direct":direct.observe()}))
\tbound.unbind_sim()
\tquit()
`;

test('verbatim pair11 Godot event functions lose a Dictionary through the binder in an independent fixture', {
  skip: process.platform !== 'darwin', timeout: 60000,
}, async t => {
  const dir = await realpath(await mkdtemp('/tmp/lm-godot-signal-envelope-'));
  const originals = await Promise.all(paths.map(async path => ({ path,
    bytes: await readFile(join(originalRoot, path)) })));
  const viewText = originals.find(f => f.path === 'runtime/battle_view.gd')!.bytes.toString();
  const functions = ['on_event', '_arg', 'bind_sim', 'unbind_sim', '_make_adapter', '_pack']
    .map(name => ({ name, text: functionText(viewText, name) }));
  const eventNames = /^const EVENT_NAMES := \[[^]*?^\]/mu.exec(viewText)![0];
  const consumer = `extends RefCounted
${eventNames}
var _sim = null
var _bound = []
var _numbers = []
var _effects = []
var last_hit = {}
func queue_redraw(): pass
func set_phase(_value): pass
func play_bgm(): pass
func stop_bgm(): pass
func play_sfx(_value): pass
func _do_skill(_a, _b, _c, _d): pass
func _do_death(_a): pass
func _do_hit(src: String, dst: String, dmg: float, kind: String, crit: bool):
\tlast_hit = {"src":src,"dst":dst,"damage":dmg,"kind":kind,"crit":crit}
func apply_state(_value): pass
func observe(): return last_hit
${functions.map(f => f.text).join('\n')}`;
  const store = new Store(join(dir, 'store'));
  const executor = new IsolatedExecutor(dir);
  assert.equal((await executor.ready()).available, true);
  const projects = new ProjectService(store, dir);
  const engines = new EngineService(store, dir, executor, projects,
    resolve('.lightmao/tools/godot/4.7.2/Godot.app'));
  t.after(async () => { await engines.close(); await executor.close(); store.close(); });
  const owner = randomUUID();
  const project = await projects.create(owner, { name: 'Original event envelope diagnosis', engine: 'Godot', description: '' });
  for (const original of originals.filter(f => f.path === 'gameplay/battle_sim.gd')) {
    await mkdir(join(project.root, original.path.slice(0, original.path.lastIndexOf('/'))), { recursive: true });
    await writeFile(join(project.root, original.path), original.bytes, { flag: 'wx' });
  }
  await mkdir(join(project.root, 'runtime'));
  await writeFile(join(project.root, 'runtime/battle_view.gd'), consumer, { flag: 'wx' });
  await writeFile(join(project.root, 'project.godot'), '[application]\nconfig/name="Event diagnosis"\n', { flag: 'wx' });
  await mkdir(join(project.root, 'tests'));
  await writeFile(join(project.root, 'tests/envelope.gd'), script, { flag: 'wx' });
  const grant = await engines.prepare(owner, project.id);
  await engines.confirm(owner, project.id, grant.grantId);
  const requestId = randomUUID(), runId = randomUUID();
  const started = await engines.start(owner, project.id, {
    action: 'script', script: 'tests/envelope.gd', frames: 2, timeoutSeconds: 40, requestId,
  }, async () => {}, runId);
  const job = await engines.wait(owner, started.id);
  const log = store.get<{ text: string }>('engine-log', job.id, owner)!.text;
  const matches = log.split('\n').filter(line => line.startsWith('LIGHTMAO_SIGNAL_ENVELOPE_REPRODUCTION:'));
  const value = matches.length === 1
    ? JSON.parse(matches[0].slice('LIGHTMAO_SIGNAL_ENVELOPE_REPRODUCTION:'.length)) : undefined;
  const evidence = join(dir, 'evidence.json');
  await writeFile(evidence, JSON.stringify({
    protocol: 'original-godot-signal-envelope-diagnosis-v1', owner, project, runId, requestId, job,
    originalRoot, originals: originals.map(f => ({ path: f.path, bytes: f.bytes.length, sha256: hash(f.bytes) })),
    functions: functions.map(f => ({ ...f, sha256: hash(f.text) })), eventNames,
    consumer, consumerSha256: hash(consumer), script, scriptSha256: hash(script),
    log, logSha256: hash(log), observed: value,
    inputs: store.get('engine-input', job.id, owner), database: join(dir, 'store'),
    originalDirectFailureEvidence: '/private/tmp/lm-godot-signal-envelope-iUArPH/evidence.json',
    paidCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false, grantsAcceptance: false,
    scope: 'verbatim-original-event-functions-and-original-producer; fixture-hit-sink; original-view-and-main-unexecuted',
  }, null, 2), { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ evidence, status: job.status, observed: value }));
  assert.equal(job.status, 'completed', log);
  assert(job.phases.every(p => p.code === 0 && p.errorCount === 0));
  assert.equal(value.connected, true);
  assert.deepEqual(value.captured, [value.injected]);
  assert.equal(value.bound.dst, '');
  assert.equal(value.bound.damage, 0);
  assert.equal(value.bound.crit, false);
  assert(value.bound.src.includes('"damage": 37'));
  assert.deepEqual(value.direct, { src: 'a', dst: 'b', damage: 37, kind: 'normal', crit: true });
  for (const original of originals) assert.equal(hash(await readFile(join(originalRoot, original.path))), hash(original.bytes));
});
