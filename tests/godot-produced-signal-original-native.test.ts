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
const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const functionText = (text: string, name: string) => {
  const match = new RegExp(`^func ${name}\\([^]*?(?=^func |^# =|$(?![^]))`, 'mu').exec(text);
  assert(match, 'Original function must exist: ' + name);
  return match[0].trimEnd() + '\n';
};
const script = `extends SceneTree
func _initialize():
\tvar sim = load("res://gameplay/battle_sim.gd").new()
\tvar bound = load("res://runtime/decoder.gd").new()
\tvar direct = load("res://runtime/decoder.gd").new()
\tvar connected = bound.bind_sim(sim)
\tvar attacks = []
\tvar skills = []
\tsim.attack_hit.connect(func(value):
\t\tattacks.append(value.duplicate(true))
\t\tdirect.on_event("attack_hit", value))
\tsim.skill_cast.connect(func(value):
\t\tskills.append(value.duplicate(true))
\t\tdirect.on_event("skill_cast", value))
\tvar started = sim.start_battle()
\tvar simulation = sim.simulate(4.0)
\tprint("LIGHTMAO_PRODUCED_SIGNAL_ORIGINAL:" + JSON.stringify({"connected":connected,"started":started,"simulation":simulation,"attacks":attacks,"skills":skills,"bound":bound.observe(),"direct":direct.observe()}))
\tbound.unbind_sim()
\tquit()
`;

test('original producer methods emit per-target skill damage that verbatim consumer decoding loses', {
  skip: process.platform !== 'darwin', timeout: 60000,
}, async t => {
  const dir = await realpath(await mkdtemp('/tmp/lm-godot-produced-original-'));
  const originals = await Promise.all(['gameplay/battle_sim.gd', 'runtime/battle_view.gd'].map(async path =>
    ({ path, bytes: await readFile(join(originalRoot, path)) })));
  const view = originals[1].bytes.toString();
  const functions = ['on_event', '_arg', 'bind_sim', 'unbind_sim', '_make_adapter', '_pack']
    .map(name => ({ name, text: functionText(view, name) }));
  const eventNames = /^const EVENT_NAMES := \[[^]*?^\]/mu.exec(view)![0];
  const consumer = `extends RefCounted
${eventNames}
var _sim = null
var _bound = []
var _numbers = []
var _effects = []
var attacks = []
var skills = []
func queue_redraw(): pass
func set_phase(_value): pass
func play_bgm(): pass
func stop_bgm(): pass
func play_sfx(_value): pass
func _do_death(_a): pass
func _do_hit(src: String, dst: String, dmg: float, kind: String, crit: bool):
\tattacks.append({"src":src,"dst":dst,"damage":dmg,"kind":kind,"crit":crit})
func _do_skill(caster: String, target: String, skill: String, value: float):
\tskills.append({"caster":caster,"target":target,"skill":skill,"value":value})
func observe(): return {"attacks":attacks,"skills":skills}
${functions.map(f => f.text).join('\n')}`;
  const store = new Store(join(dir, 'local.sqlite')), executor = new IsolatedExecutor(dir);
  assert.equal((await executor.ready()).available, true);
  const projects = new ProjectService(store, dir), owner = randomUUID(), runId = randomUUID();
  const engines = new EngineService(store, dir, executor, projects,
    resolve('.lightmao/tools/godot/4.7.2/Godot.app'));
  t.after(async () => { await engines.close(); await executor.close(); store.close(); });
  const project = await projects.create(owner, {
    name: 'Original produced event decoder diagnosis', engine: 'Godot', description: '',
  });
  for (const folder of ['gameplay', 'runtime', 'tests']) await mkdir(join(project.root, folder));
  await writeFile(join(project.root, originals[0].path), originals[0].bytes, { flag: 'wx' });
  await writeFile(join(project.root, 'runtime/decoder.gd'), consumer, { flag: 'wx' });
  await writeFile(join(project.root, 'tests/produced.gd'), script, { flag: 'wx' });
  await writeFile(join(project.root, 'project.godot'), '[application]\nconfig/name="Original produced events"\n',
    { flag: 'wx' });
  await engines.useConfiguredEngine(owner, project.id);
  const started = await engines.start(owner, project.id, {
    action: 'script', script: 'tests/produced.gd', frames: 2, timeoutSeconds: 40, requestId: randomUUID(),
  }, async () => {}, runId);
  const job = await engines.wait(owner, started.id);
  const log = store.get<{ text: string }>('engine-log', job.id, owner)!.text;
  const prefix = 'LIGHTMAO_PRODUCED_SIGNAL_ORIGINAL:';
  const matches = log.split('\n').filter(line => line.startsWith(prefix));
  const observed = matches.length === 1 ? JSON.parse(matches[0].slice(prefix.length)) : undefined;
  const evidence = join(dir, 'evidence.json');
  await writeFile(evidence, JSON.stringify({
    protocol: 'original-godot-produced-signal-diagnosis-v1', owner, project, runId, job,
    originalRoot, originals: originals.map(f => ({ path: f.path, bytes: f.bytes.length, sha256: hash(f.bytes) })),
    functions: functions.map(f => ({ ...f, sha256: hash(f.text) })), eventNames,
    consumer, consumerSha256: hash(consumer), script, scriptSha256: hash(script), log, logSha256: hash(log),
    observed, input: store.get('engine-input', job.id, owner), database: join(dir, 'local.sqlite'),
    paidCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false, grantsAcceptance: false,
    scope: 'original-producer-methods-and-verbatim-decoder; fixture-parameter-sink; original-renderer-and-main-unexecuted',
  }, null, 2), { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ evidence, status: job.status,
    attacks: observed?.attacks.length, skills: observed?.skills.length,
    firstSkill: observed?.skills[0], directFirstSkill: observed?.direct.skills[0] }));
  assert.equal(job.status, 'completed', log);
  assert(job.phases.every(p => p.code === 0 && p.errorCount === 0));
  assert.equal(observed.connected, true);
  assert.equal(observed.started, true);
  assert(observed.attacks.length > 0);
  assert(observed.skills.length > 0);
  for (const [i, actual] of observed.attacks.entries()) {
    assert.equal(observed.direct.attacks[i].src, actual.attacker_id);
    assert.equal(observed.direct.attacks[i].dst, actual.target_id);
    assert.equal(observed.direct.attacks[i].damage, actual.damage);
    assert.equal(observed.bound.attacks[i].damage, 0);
  }
  for (const [i, actual] of observed.skills.entries()) {
    assert(actual.damages.length > 0 && actual.damages.every((d: any) => d.amount > 0));
    assert.equal(observed.direct.skills[i].caster, actual.caster_id);
    assert.equal(observed.direct.skills[i].skill, actual.skill_id);
    assert.equal(observed.direct.skills[i].target, '');
    assert.equal(observed.direct.skills[i].value, 0);
    assert.equal(observed.bound.skills[i].value, 0);
    assert.equal(Object.hasOwn(actual, 'value'), false);
    assert.equal(Object.hasOwn(actual, 'damage'), false);
    assert.equal(Object.hasOwn(actual, 'amount'), false);
  }
  for (const original of originals)
    assert.equal(hash(await readFile(join(originalRoot, original.path))), hash(original.bytes));
});
