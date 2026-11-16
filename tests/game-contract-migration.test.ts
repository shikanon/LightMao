import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Run } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import { CollaborationService, type ChildContext } from '../apps/agent/collaboration.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { SubagentChangesService } from '../apps/agent/subagent-changes.ts';
import { readSubagentIntake } from '../apps/agent/subagent-intake.ts';
import { analyzeGameContractImpact, readGameContractMigration,
  gameContractMigrationKind } from '../apps/agent/game-contract-migration.ts';
import { readIntegratedDelivery } from '../apps/agent/subagent-dependency-delivery.ts';
import type { ContractSourcePacket } from '../apps/agent/game-contract-source-dependencies.ts';
import { GameCollaborationOrchestrator } from '../apps/agent/game-collaboration-orchestrator.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';

const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => hash(JSON.stringify(v));
const contract = () => ({
  entry: 'index.html', observedFacts: ['Isolated interface fixture; no reference fidelity claimed.'],
  timeUnit: 'seconds',
  modules: {
    rules: { path: 'gameplay/rules.js', owner: 'gameplay', damage: 2 },
    view: { path: 'runtime/view.js', owner: 'framework', dependsOn: ['rules'] },
    main: { path: 'index.html', owner: 'main' },
    palette: { path: 'assets/palette.js', owner: 'assets' },
  },
  events: { hit: { producer: { path: 'gameplay/rules.js' },
    consumers: [{ path: 'runtime/view.js' }], payload: { hp: 'number' } } },
});
function sourcePacket(files: Record<string, string>): ContractSourcePacket {
  const rows = Object.entries(files).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([path, text]) => ({ path, text, bytes: Buffer.byteLength(text), sha256: hash(text) }));
  const index = rows.map(({ text: _, ...f }) => f);
  return { protocol: 'game-contract-source-packet-v1', files: rows,
    snapshot: { files: index, sha256: digest(index), totalBytes: index.reduce((n, f) => n + f.bytes, 0),
      excluded: [], excludedCount: 0 } };
}
const sourceEvidence = (files: Record<string, string> = {}) => {
  const packet = sourcePacket(files); return { baseline: packet, main: packet, branch: packet };
};
const task = (role: 'assets' | 'gameplay' | 'framework'): SubAgentTask => ({
  id: 'shape', parentRunId: 'main', projectId: 'project', sessionId: 'session', window: 1,
  role: { id: role, name: role, kind: 'implementer',
    writePaths: [role === 'assets' ? 'assets/palette.js' : role === 'gameplay' ? 'gameplay/rules.js' : 'runtime/view.js'] },
  objective: 'Explicit role fixture', acceptance: 'Exact version and source', writePaths:
    [role === 'assets' ? 'assets/palette.js' : role === 'gameplay' ? 'gameplay/rules.js' : 'runtime/view.js'],
  dependsOn: [], maxTurns: 3, turns: 0, status: 'running', summary: '', changes: [], leases: [],
  createdAt: '', updatedAt: '',
});
test('local module and event impacts propagate to concrete consumers; shared/unknown changes remain global', () => {
  const before = contract(), after = structuredClone(before); after.modules.rules.damage = 3;
  for (const role of ['gameplay', 'framework'] as const) {
    const impact = analyzeGameContractImpact(JSON.stringify(before), JSON.stringify(after), task(role), sourceEvidence());
    assert.equal(impact.compatible, false);
    assert.deepEqual(impact.affectedModules, ['rules', 'view']);
  }
  assert.equal(analyzeGameContractImpact(JSON.stringify(before), JSON.stringify(after), task('assets'), sourceEvidence()).compatible, true);
  after.timeUnit = 'milliseconds';
  assert.deepEqual(analyzeGameContractImpact(JSON.stringify(before), JSON.stringify(after), task('assets'), sourceEvidence()).globalFields,
    ['timeUnit']);
  const event = contract(); event.events.hit.payload.hp = 'integer';
  const eventImpact = analyzeGameContractImpact(JSON.stringify(before), JSON.stringify(event), task('framework'), sourceEvidence());
  assert.deepEqual(eventImpact.changedEvents, ['hit']); assert.equal(eventImpact.compatible, false);
  const ambiguous = { ...before, events: { hit: { producer: 'gameplay', consumers: ['framework'] } } };
  assert.equal(analyzeGameContractImpact(JSON.stringify(ambiguous), JSON.stringify(ambiguous), task('assets'), sourceEvidence()).compatible, false);
  assert.equal(analyzeGameContractImpact(JSON.stringify(before), JSON.stringify({ ...before,
    unknowns: ['New unresolved global requirement'] }), task('assets'), sourceEvidence()).compatible, false);
  assert.equal(analyzeGameContractImpact(JSON.stringify(before), JSON.stringify(after), task('assets')).compatible, false);
});
test('original native asset data handoff scope is separate from executable modules and never hides unknown code or formats', () => {
  const original = contract(), changed = contract(); changed.modules.rules.damage = 3;
  const art = task('assets');
  art.writePaths.push('handoffs/assets/native/');
  art.role.writePaths = [...art.writePaths];
  art.assetHandoffProtocol = 'incremental-production-v1';
  const files = { 'assets/palette.js': 'export const color="red";\n' };
  const data = sourceEvidence(files);
  // JSON is retained in the complete physical manifest, and does not become
  // an executable source row. The ordinary inventory validator checks this.
  const addData = (path: string, text: string) => {
    const packet = data.branch;
    packet.snapshot.files.push({ path, sha256: hash(text), bytes: Buffer.byteLength(text) });
    packet.snapshot.files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    packet.snapshot.sha256 = digest(packet.snapshot.files);
    packet.snapshot.totalBytes = packet.snapshot.files.reduce((n, f) => n + f.bytes, 0);
  };
  addData('handoffs/assets/native/production.json', '{"grantsAcceptance":false}');
  assert.equal(analyzeGameContractImpact(JSON.stringify(original), JSON.stringify(changed), art, data).compatible, true);
  for (const mutated of [
    { ...art, assetHandoffProtocol: undefined },
    { ...art, assetHandoffRequirement: { ref: 'unknown' } },
    { ...art, role: { ...art.role, writePaths: ['assets/palette.js'] } },
  ]) assert.equal(analyzeGameContractImpact(JSON.stringify(original), JSON.stringify(changed),
    mutated as SubAgentTask, data).compatible, false);
  addData('handoffs/assets/native/unknown.bin', 'unknown executable or resource format');
  assert.equal(analyzeGameContractImpact(JSON.stringify(original), JSON.stringify(changed), art, data).compatible, false);
  const executable = sourceEvidence({ ...files,
    'handoffs/assets/native/hidden.js': 'export {damage} from "../../../gameplay/rules.js";\n' });
  assert.equal(analyzeGameContractImpact(JSON.stringify(original), JSON.stringify(changed), art, executable).compatible, false);
});
test('common conventions and pure native handoffs use a versioned impact without reclassifying legacy receipts', () => {
  const before = { ...contract(), interfaces: { time: 'seconds', palette: 'immutable string' } };
  const after = structuredClone(before); after.modules.rules.damage = 3;
  const impact = (contract: unknown, art = task('assets'), protocol: 'game-contract-impact-v1' |
    'game-contract-impact-v2' = 'game-contract-impact-v2') => analyzeGameContractImpact(
      JSON.stringify(before), JSON.stringify(contract), art, sourceEvidence(), undefined, protocol);
  assert.equal(impact(after).protocol, 'game-contract-impact-v2');
  assert.equal(impact(after).compatible, true);
  assert.deepEqual(impact(after, task('assets'), 'game-contract-impact-v1').globalFields, ['module-schema']);
  assert.deepEqual(impact({ ...after, interfaces: { ...before.interfaces, time: 'milliseconds' } }).globalFields,
    ['interfaces']);
  for (const interfaces of [
    { other: { path: 'runtime/view.js' } }, { other: { paths: ['runtime/view.js'] } },
    { other: { owner: 'framework' } }, { other: { role: 'framework' } },
    { 'runtime/view.js': ['draw'] },
  ]) assert(impact({ ...after, interfaces }).globalFields.includes('module-schema'));
  const art = task('assets');
  art.assetHandoffProtocol = 'incremental-production-v1';
  art.writePaths = ['handoffs/assets/native/']; art.role.writePaths = [...art.writePaths];
  assert.equal(impact(after, art).compatible, true);
  assert.equal(impact(after, art, 'game-contract-impact-v1').compatible, false);
  for (const mutation of [
    { assetHandoffProtocol: undefined }, { assetHandoffRequirement: { ref: 'unknown' } },
    { writePaths: [...art.writePaths, 'unowned/'] }, { role: { ...art.role, writePaths: [] } },
    { role: { ...art.role, id: 'framework' } },
  ]) assert.equal(impact(after, { ...art, ...mutation } as SubAgentTask).compatible, false);
});

const runtime = process.env.LIGHTMAO_MIGRATION_RUNTIME ?? 'source';
async function fixture(t: any, role: 'assets' | 'gameplay' | 'framework' = 'assets',
  options: { files?: Record<string, string>; initialFiles?: Record<string, string>;
    beforeContract?: unknown; deliveryContent?: string; writePath?: string; hostDispatch?: boolean } = {}) {
  assert(['source', 'dist'].includes(runtime));
  const dir = await realpath(await mkdtemp('/tmp/lm-contract-migration-'));
  let bindings: any = { CollaborationService, IsolatedExecutor, ProjectService, GroundTruthService,
    SubagentChangesService, readSubagentIntake, readGameContractMigration, readIntegratedDelivery,
    GameCollaborationOrchestrator, createProjectTools, ToolContextArchive };
  const workspace = resolve(import.meta.dirname, '..');
  const paths = ['apps/agent/game-contract-migration.ts', 'apps/agent/collaboration.ts',
    'apps/agent/game-contract-source-dependencies.ts',
    'apps/agent/game-contract-resource-dependencies.ts', 'apps/agent/godot-integration.ts',
    'package.json', 'pnpm-lock.yaml',
    'apps/agent/game-contract-source-packet.ts', 'apps/agent/file-worker.ts',
    'apps/agent/subagent-intake.ts', 'apps/agent/subagent-dependency-delivery.ts',
    'apps/agent/game-collaboration-orchestrator.ts', 'apps/agent/collaboration-policy.ts',
    'apps/agent/subagent-changes.ts', 'apps/agent/sandbox.ts', 'apps/agent/tool-context.ts',
    'apps/agent/server.ts', 'dist/agent/server.js', 'dist/runtime/file-worker.cjs',
    'dist/agent/isolation-broker.js', 'tests/game-contract-migration.test.ts'];
  const identities = await Promise.all(paths.map(async path => {
    const bytes = await readFile(join(workspace, path)); return { path, bytes: bytes.length, sha256: hash(bytes) };
  }));
  let facade: string | undefined;
  if (runtime === 'dist') {
    const bytes = await readFile(join(workspace, 'dist/agent/server.js'));
    const exports = '\nexport {CollaborationService,IsolatedExecutor,ProjectService,GroundTruthService,' +
      'SubagentChangesService,readSubagentIntake,readGameContractMigration,readIntegratedDelivery,' +
      'GameCollaborationOrchestrator,createProjectTools,ToolContextArchive};\n';
    facade = join(workspace, 'dist/agent/contract-migration-' + randomUUID() + '.mjs');
    await writeFile(facade, Buffer.concat([bytes, Buffer.from(exports)]), { flag: 'wx', mode: 0o600 });
    bindings = await import(pathToFileURL(facade).href);
  }
  const store = new Store(join(dir, 'local.sqlite'));
  const executor = new bindings.IsolatedExecutor(dir), projects = new bindings.ProjectService(store, dir),
    groundTruth = new bindings.GroundTruthService(store, dir);
  assert((await executor.ready()).available);
  const project = await projects.create('owner', { name: 'Contract migration', engine: 'Web', description: '' });
  for (const folder of ['docs', 'assets', 'gameplay', 'runtime'])
    await mkdir(join(project.root, folder), { recursive: true });
  const beforeText = JSON.stringify(options.beforeContract ?? contract());
  await writeFile(join(project.root, 'docs/game-contract.json'), beforeText);
  for (const [path, text] of Object.entries(options.initialFiles ?? {
    'gameplay/rules.js': 'export const damage=2;\n',
    'runtime/view.js': 'import {damage} from "../gameplay/rules.js"; export const original=damage;\n',
  })) await writeFile(join(project.root, path), text);
  for (const [path, text] of Object.entries(options.files ?? {}))
    await writeFile(join(project.root, path), text);
  const at = new Date().toISOString();
  const goal: AgentGoal = { id: 'goal', sessionId: 'session', projectId: project.id, objective: options.hostDispatch
    ? 'Develop a full game with complete audiovisual requirements; this isolated fixture checks only contract migration.'
    : 'Reusable complete game development capability; this checks only contract migration.',
    provider: 'demo', evidencePolicy: 'playtest', status: 'active', contractHash: hash('original-full-goal'),
    contractVersion: 1, userConstraints: [{ text: 'Preserve full audiovisual requirements at the end.', at }],
    maxRounds: 12, rounds: 1, noProgressRounds: 0, revision: 1, evidence: [],
    currentRunId: 'main', createdAt: at, updatedAt: at };
  const parent: Run = { id: 'main', projectId: project.id, sessionId: 'session', goalId: goal.id,
    status: 'running', workMode: 'goal', mode: 'demo', prompt: goal.objective, text: '', startedAt: at };
  store.put('agent-goal', 'owner', goal); store.put('run', 'owner', parent);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(done => entered = done), gate = new Promise<void>(done => release = done);
  const events: any[] = [];
  const nativeStarts: Array<{ taskId: string; roleId: string }> = [];
  let calls = 0, live = false;
  let context!: ChildContext;
  const service = new bindings.CollaborationService({
    store, dataDir: dir, executor, projects, groundTruth,
    report: (run: string, owner: string, name: string, data: unknown) => events.push({ run, owner, name, data }),
    runChild: async (ctx: ChildContext) => {
      nativeStarts.push({ taskId: ctx.task.id, roleId: ctx.task.role.id });
      if (options.hostDispatch && ctx.task.role.id !== role) {
        // The real default scheduler also creates its existing art handoff.
        // Preserve that task and its empty report; it neither runs a model nor
        // writes resources or supplies an acceptance/dependency receipt.
        assert.equal(ctx.task.role.id, 'assets');
        return { summary: 'Free native empty art handoff; no model, source mutation or acceptance.', turns: 1 };
      }
      context = ctx;
      calls++; entered();
      await gate; await ctx.assertLive(); live = true;
      await executor.file(ctx.project.root, true, 'write_file',
        { path: ctx.task.writePaths[0], content: options.deliveryContent ?? 'export const migratedDelivery=true;\n' }, ctx.signal);
      await ctx.assertLive();
      return { summary: 'Exact isolated source delivery; no playable or fidelity acceptance.', turns: 1 };
    },
  });
  const shape = task(role);
  if (options.writePath) {
    shape.writePaths = [options.writePath]; shape.role.writePaths = [options.writePath];
  }
  let delegated: SubAgentTask, hostDispatch: any;
  if (options.hostDispatch) {
    const tool = bindings.createProjectTools(project.root, ['write_file'], executor)
      .find((item: any) => item.name === 'write_file');
    const args = { path: 'docs/game-contract.json', content: beforeText };
    const id = 'native-contract-write', result = await tool.execute(id, args, new AbortController().signal);
    assert(!result.details?.failed);
    new bindings.ToolContextArchive(store).save({
      ownerId: 'owner', projectId: project.id, sessionId: parent.sessionId, runId: parent.id,
    }, { id, name: tool.name, arguments: args }, result, false, new Date().toISOString());
    const orchestrator = new bindings.GameCollaborationOrchestrator({
      store, dataDir: dir, collaboration: service, projects, executor,
      report: (name: string, data: unknown) => events.push({ name, data }),
    });
    hostDispatch = await orchestrator.ensure({
      owner: 'owner', token: 'unbilled-fixture', project: project.id, parentRun: parent.id,
      session: parent.sessionId, mode: 'demo',
      engine: (options.beforeContract as { entry?: string })?.entry === 'project.godot' ? 'godot' : 'web',
      objective: goal.objective,
      referenceIds: [], goalId: goal.id, authorized: true,
    });
    assert.equal(hostDispatch.status, 'started', hostDispatch.reason);
    delegated = service.tasks('owner', 'session').find((item: SubAgentTask) => item.role.id === role)!;
    assert(delegated);
    assert.deepEqual(delegated.writePaths, shape.writePaths);
    const art = service.tasks('owner', 'session').find((item: SubAgentTask) => item.role.id === 'assets');
    assert(art);
    // Settle the real empty sibling before changing the contract. Otherwise
    // its final source guard can race the tested resource task, leaving an
    // unrelated in-flight snapshot at capture/close.
    const empty = await service.wait('owner', project.id, art.id, 25);
    assert.equal(empty.status, 'reported', empty.summary);
    assert.deepEqual(empty.changes, []);
  } else {
    const orchestrationId = hash(dir), baselineRoot = join(dir, 'collaboration-baselines', 'owner', orchestrationId, 'project');
    await mkdir(join(baselineRoot, '..'), { recursive: true });
    await cp(project.root, baselineRoot, { recursive: true, force: false });
    const baseline = await executor.file(baselineRoot, false, 'fingerprint_project', {});
    service.setPlan('owner', 'session', project.id, { objective: goal.objective,
      milestones: ['Current contract and source checks'], roles: [shape.role] });
    delegated = await service.delegate('owner', 'unbilled-fixture', 'session', project.id,
      parent.id, 'demo', { roleId: role, objective: shape.objective, acceptance: shape.acceptance,
        writePaths: shape.writePaths }, undefined, {
        orchestrationId, baselineRoot, sourceBinding: { contractPath: 'docs/game-contract.json',
          contractSha256: hash(beforeText), sourceSha256: baseline.sha256 } });
  }
  await started;
  const original = service.get('owner', project.id, delegated.id);
  t.after(async () => {
    release();
    const tasks = store.list('subagent-task', 'owner');
    await writeFile(join(dir, 'capture.private.json'), JSON.stringify({ runtime, identities, events, calls, live,
      nativeStarts, hostDispatch,
      dispatches: store.list('game-collaboration-dispatch', 'owner'),
      goal, original, tasks, migrations: store.list(gameContractMigrationKind, 'owner') }, null, 2), { mode: 0o600 });
    t.diagnostic('Migration boundary capture: ' + dir);
    await service.close(); await groundTruth.close(); await executor.close(); store.close();
    if (facade) await unlink(facade);
  });
  return { dir, bindings, store, executor, projects, project, service, goal, parent, original,
    release, beforeText, events, context, calls: () => calls, live: () => live,
    changeContract: async (value: unknown) => {
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      await executor.file(project.root, true, 'write_file', { path: 'docs/game-contract.json', content: text });
      return hash(text);
    },
    source: () => executor.file(project.root, false, 'fingerprint_project', {}),
  };
}

const resourceNativeScenarios = ['web-compatible', 'html-consumer', 'css-consumer', 'html-missing',
  'css-escaped', 'godot-compatible', 'godot-consumer', 'godot-class-consumer', 'godot-dynamic',
  'godot-private-new-resource'] as const;
for (const scenario of resourceNativeScenarios)
  test('actual HTML CSS Godot source migration: ' + scenario,
    { skip: process.platform !== 'darwin', timeout: 60000 }, async t => {
      const godot = scenario.startsWith('godot-');
      const before: any = {
        entry: godot ? 'project.godot' : 'index.html',
        observedFacts: ['Actual isolated resource dependency fixture; no whole-game fidelity claimed.'],
        timeUnit: 'seconds', events: {},
        modules: {
          rules: { path: godot ? 'gameplay/rules.gd' : 'gameplay/rules.js', owner: 'gameplay', damage: 2 },
          view: { path: godot ? 'runtime/view.gd' : 'runtime/view.js', owner: 'framework' },
          main: { paths: godot ? ['project.godot', 'main.tscn', 'index.html'] : ['index.html', 'styles.css'], owner: 'main' },
          palette: { path: 'assets/palette.js', owner: 'assets' },
        },
      };
      const files: Record<string, string> = godot ? {
        'index.html': '',
        'project.godot': '[application]\nrun/main_scene="res://main.tscn"\n',
        'main.tscn': '[gd_scene load_steps=2 format=3]\n' +
          '[ext_resource type="Script" path="res://runtime/view.gd" id="1"]\n' +
          '[node name="Main" type="Node"]\nscript=ExtResource("1")\n',
        'gameplay/rules.gd': 'extends Node\nclass_name Rules\nconst DAMAGE=2\n',
        'runtime/view.gd': 'extends Node\nconst RulesScript=preload("res://gameplay/rules.gd")\n',
      } : {
        'index.html': '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head>' +
          '<body><canvas></canvas><script type="module" src="runtime/view.js"></script></body></html>',
        'styles.css': 'canvas{display:block;width:640px;height:360px}',
        'gameplay/rules.js': 'export const damage=2;\n',
        'runtime/view.js': 'export {damage} from "../gameplay/rules.js";\n',
      };
      let path = 'assets/palette.js', delivery = 'export const migratedDelivery=true;\n';
      if (scenario === 'web-compatible') files[path] = 'export const palette="original";\n';
      if (scenario === 'html-consumer') {
        path = 'assets/palette.html';
        files[path] = '<!doctype html><script type="module">\nimport "../runtime/view.js";\n</script>';
        delivery = '<!doctype html><p>new palette</p>';
      }
      if (scenario === 'css-consumer' || scenario === 'css-escaped') {
        before.modules.rules.path = 'gameplay/rules.css'; before.modules.view.path = 'runtime/view.css';
        delete files['gameplay/rules.js']; delete files['runtime/view.js'];
        files['index.html'] = '<!doctype html><link rel="stylesheet" href="runtime/view.css">';
        files['gameplay/rules.css'] = 'a{color:red}';
        files['runtime/view.css'] = '@import "../gameplay/rules.css";';
        path = 'assets/palette.css'; delivery = 'a{color:blue}';
        files[path] = scenario === 'css-escaped' ? '@import "\\72ules.css";' : '@import "../runtime/view.css";';
      }
      if (scenario === 'html-missing') files['index.html'] = '<!doctype html><script type="module" src="missing.js"></script>';
      if (godot) {
        path = 'assets/palette.tres'; delivery = '[gd_resource type="Resource" format=3]\n[resource]\n';
        files[path] = delivery;
        if (scenario === 'godot-compatible') delivery += 'resource_name="migrated palette"\n';
        if (scenario === 'godot-consumer' || scenario === 'godot-private-new-resource') {
          before.modules.rules.path = 'gameplay/rules.tres'; before.modules.view.path = 'runtime/view.tres';
          delete files['gameplay/rules.gd']; delete files['runtime/view.gd'];
          files['gameplay/rules.tres'] = '[gd_resource type="Resource" format=3]\n[resource]\n';
          files['runtime/view.tres'] = '[gd_resource type="Resource" load_steps=2 format=3]\n' +
            '[ext_resource type="Resource" path="res://gameplay/rules.tres" id="1"]\n[resource]\n';
          files['main.tscn'] = '[gd_scene load_steps=2 format=3]\n' +
            '[ext_resource type="Resource" path="res://runtime/view.tres" id="1"]\n[node name="Main" type="Node"]\n';
          const reference = '[gd_resource type="Resource" load_steps=2 format=3]\n' +
            '[ext_resource type="Resource" path="res://runtime/view.tres" id="1"]\n[resource]\n';
          if (scenario === 'godot-consumer') files[path] = reference;
          else delivery = reference;
        }
        if (scenario === 'godot-class-consumer' || scenario === 'godot-dynamic') {
          delete files[path]; path = 'assets/palette.gd';
          files[path] = scenario === 'godot-class-consumer' ? 'extends Rules\n' :
            'extends Node\nvar loaded=load(selected_path)\n';
          delivery = 'extends Node\n';
        }
      }
      before.modules.palette.path = path;
      // Use a concrete existing-resource implementation responsibility that
      // the real producer accepts. Main owns the rules/view files in this
      // isolated slice; its change must still propagate through actual refs.
      before.modules.rules.owner = before.modules.view.owner = 'main';
      before.modules.palette.owner = 'framework';
      const f = await fixture(t, 'framework', { initialFiles: files, beforeContract: before, writePath: path,
        deliveryContent: delivery, hostDispatch: true });
      const after = structuredClone(before); after.modules.rules.damage = 3;
      const target = await f.changeContract(after);
      f.release(); const final = await f.service.wait('owner', f.project.id, f.original.id, 25);
      assert.deepEqual(final.goalBinding, f.original.goalBinding);
      assert.deepEqual(final.sourceBinding, f.original.sourceBinding);
      assert.deepEqual(final.runtimeAttempt, f.original.runtimeAttempt);
      const positive = ['web-compatible', 'godot-compatible'].includes(scenario);
      if (!positive) {
        assert.equal(final.status, 'stale', final.summary);
        const reason = scenario === 'html-missing' ? 'missing-exact-resource-target' :
          scenario === 'css-escaped' ? 'escaped-css' : scenario === 'godot-dynamic' ? 'godot-loader' :
            'responsibility-or-consumed-interface-changed:palette';
        assert(final.summary.includes(reason), final.summary);
        assert.equal(f.store.list(gameContractMigrationKind, 'owner').length,
          scenario === 'godot-private-new-resource' ? 1 : 0);
        await assert.rejects(f.service.verify('owner', f.project.id, 'main', final.id));
      } else {
        assert.equal(final.status, 'reported', final.summary);
        const source = await f.source();
        const record = f.bindings.readGameContractMigration(f.store, 'owner', final, target, source);
        assert(record); assert.deepEqual(record.impact.consumedModules, ['palette']);
        const changes = new f.bindings.SubagentChangesService({ store: f.store, dataDir: f.dir,
          projects: f.projects, executor: f.executor });
        const beforePage = await changes.review({ ownerId: 'owner', projectId: f.project.id,
          sessionId: 'session', taskId: final.id, path, view: 'before' });
        assert.equal(beforePage.text, files[path]);
        assert.equal(beforePage.beforeSource, 'host-orchestration-baseline');
        assert.equal(beforePage.beforeUnavailable, false);
        const afterPage = await changes.review({ ownerId: 'owner', projectId: f.project.id,
          sessionId: 'session', taskId: final.id, path, view: 'after' });
        assert.equal(afterPage.text, delivery);
        const intake = await f.bindings.readSubagentIntake({ service: f.service,
          contractCompatibility: f.service.contractCompatibility.bind(f.service), changes,
          ownerId: 'owner', projectId: f.project.id, sessionId: 'session', runId: 'main',
          goalId: f.goal.id, contractHash: f.goal.contractHash, source });
        const verified = await f.service.verify('owner', f.project.id, 'main', final.id);
        const merged = await f.service.merge('owner', f.project.id, 'main', final.id, new AbortController().signal);
        assert.equal(merged.status, 'merged');
        assert.equal(merged.changes.length, 1);
        assert.notEqual(merged.changes[0].before, merged.changes[0].after);
        assert.equal(await readFile(join(f.project.root, path), 'utf8'), delivery);
        const current = await f.source(), deliveryReceipt = f.bindings.readIntegratedDelivery(f.store, 'owner',
          f.service.get('owner', f.project.id, final.id));
        assert.equal(deliveryReceipt.contractMigration.ref, record.id);
        assert.equal(intake.proof.receipts[0].contractCompatibility.ref, record.id);
        await writeFile(join(f.dir, 'verified-delivery.private.json'), JSON.stringify({
          source, beforePage, afterPage, intake, verified, merged, delivery: deliveryReceipt, current }, null, 2), { mode: 0o600 });
      }
      await writeFile(join(f.dir, 'resource-scenario.private.json'), JSON.stringify({
        scenario, path, initialFiles: files, deliveryContent: delivery }, null, 2), { mode: 0o600 });
    });

for (const scenario of ['compatible', 'producer', 'consumer', 'clock', 'goal', 'source-conflict',
  'missing-attempt', 'broken-baseline', 'private-contract', 'format-only'] as const)
  test('actual isolated continuation and contract migration: ' + scenario,
    { skip: process.platform !== 'darwin', timeout: 60000 }, async t => {
      const f = await fixture(t, scenario === 'producer' ? 'gameplay' : scenario === 'consumer' ? 'framework' : 'assets');
      const after = contract(); after.modules.rules.damage = 3;
      if (scenario === 'clock') after.timeUnit = 'milliseconds';
      const target = await f.changeContract(scenario === 'format-only' ? JSON.stringify(contract(), null, 2) : after);
      if (scenario === 'goal') f.store.put('agent-goal', 'owner', { ...f.goal, contractHash: hash('new-user-goal') });
      if (scenario === 'source-conflict') await writeFile(join(f.project.root, 'assets/palette.js'), 'external-unmerged');
      if (scenario === 'missing-attempt') {
        // Fault on a disposable native DB copy, preserving original capture.
        await writeFile(join(f.dir, 'original-attempt.private.json'), JSON.stringify(
          f.store.get('subagent-execution-attempt', f.original.runtimeAttempt.id, 'owner')), { mode: 0o600 });
        f.store.db.exec('DROP TRIGGER immutable_subagent_attempt_delete');
        f.store.remove('subagent-execution-attempt', f.original.runtimeAttempt.id, 'owner');
      }
      if (scenario === 'broken-baseline') f.store.put('subagent-base', 'owner', {
        id: f.original.id, snapshot: { ...(await f.source()), sha256: f.original.baseSha256 } });
      if (scenario === 'private-contract') {
        const branch = f.projects.get(f.original.id, 'owner');
        await writeFile(join(branch.root, 'docs/game-contract.json'), JSON.stringify(after));
      }
      f.release();
      const final = await f.service.wait('owner', f.project.id, f.original.id, 25);
      if (!['compatible', 'format-only'].includes(scenario)) {
        assert.equal(final.status, 'stale', final.summary); assert.equal(f.live(), false);
        assert.equal(f.store.list(gameContractMigrationKind, 'owner').length, 0);
        if (scenario !== 'source-conflict') await assert.rejects(readFile(join(f.project.root, 'assets/palette.js')));
        return;
      }
      assert.equal(final.status, 'reported', final.summary); assert.equal(f.live(), true); assert.equal(f.calls(), 1);
      const migrations = f.store.list<any>(gameContractMigrationKind, 'owner');
      assert.equal(migrations.length, 1); const record = migrations[0];
      assert.equal(record.originalTaskSha256, digest(record.originalTask));
      assert.equal(record.originalTask.sourceBinding.contractSha256, hash(f.beforeText));
      assert.equal(record.currentContract.sha256, target);
      assert.deepEqual(final.goalBinding, f.original.goalBinding);
      assert.deepEqual(final.sourceBinding, f.original.sourceBinding);
      assert.deepEqual(final.runtimeAttempt, f.original.runtimeAttempt);
      assert.equal(record.grantsAcceptance, false);
      assert.equal(record.sources.baseline.snapshot.sha256, final.baseSha256);
      assert.equal(record.sources.main.snapshot.sha256, record.comparedMain.sha256);
      assert(record.sources.baseline.files.every((file: any) => hash(file.text) === file.sha256));
      assert.throws(() => f.store.put(gameContractMigrationKind, 'owner', record), /immutable/);
      assert.throws(() => f.store.remove(gameContractMigrationKind, record.id, 'owner'), /immutable/);
      const source = await f.source();
      const changes = new f.bindings.SubagentChangesService({ store: f.store, dataDir: f.dir,
        projects: f.projects, executor: f.executor });
      const intake = await f.bindings.readSubagentIntake({ service: f.service,
        contractCompatibility: f.service.contractCompatibility.bind(f.service),
        changes, ownerId: 'owner', projectId: f.project.id, sessionId: 'session', runId: 'main',
        goalId: f.goal.id, contractHash: f.goal.contractHash, source });
      assert.equal(intake.proof.receipts.length, 1);
      assert.equal(intake.proof.receipts[0].contractCompatibility.ref, record.id);
      const verified = await f.service.verify('owner', f.project.id, 'main', final.id);
      assert.equal(verified.status, 'verified');
      const merged = await f.service.merge('owner', f.project.id, 'main', final.id, new AbortController().signal);
      assert.equal(merged.status, 'merged');
      assert.equal(await readFile(join(f.project.root, 'assets/palette.js'), 'utf8'), 'export const migratedDelivery=true;\n');
      const delivery = f.bindings.readIntegratedDelivery(f.store, 'owner', f.service.get('owner', f.project.id, final.id));
      assert.equal(delivery.contractMigration.ref, record.id);
      assert.equal(delivery.contractSha256, hash(f.beforeText));
      assert.equal(delivery.grantsAcceptance, false);
      assert.equal(f.store.get<AgentGoal>('agent-goal', f.goal.id, 'owner')!.evidence.length, 0);
      await writeFile(join(f.dir, 'verified-delivery.private.json'), JSON.stringify({
        source, intake, verified, merged, delivery, current: await f.source() }, null, 2), { mode: 0o600 });
    });

for (const scenario of ['omitted-static', 'omitted-transitive', 'literal-dynamic',
  'calculated-dynamic', 'unresolved-import', 'unowned-code', 'private-new-import',
  'source-read-race'] as const)
  test('actual source dependencies fence local contract migration: ' + scenario,
    { skip: process.platform !== 'darwin', timeout: 60000 }, async t => {
      const files: Record<string, string> = {};
      if (scenario === 'omitted-static')
        files['assets/palette.js'] = 'import {damage} from "../gameplay/rules.js"; export const hue=damage;\n';
      if (scenario === 'omitted-transitive') {
        files['assets/palette.js'] = 'export {original} from "../runtime/view.js";\n';
        files['runtime/view.js'] = 'import {damage} from "../gameplay/rules.js"; export const original=damage;\n';
      }
      if (scenario === 'literal-dynamic')
        files['assets/palette.js'] = 'export async function color(){return import("../gameplay/rules.js");}\n';
      if (scenario === 'calculated-dynamic')
        files['assets/palette.js'] = 'export async function color(name){return import(name);}\n';
      if (scenario === 'unresolved-import')
        files['assets/palette.js'] = 'export {hue} from "../missing.js";\n';
      const before = contract();
      if (scenario === 'omitted-transitive') {
        delete (before.modules.view as any).dependsOn;
        (before as any).events = {};
      }
      if (scenario === 'unowned-code') delete (before.modules as any).palette;
      const f = await fixture(t, 'assets', { files, beforeContract: before,
        ...(scenario === 'private-new-import' ? { deliveryContent:
          'export {damage} from "../gameplay/rules.js";\n' } : {}) });
      const after = structuredClone(before); after.modules.rules.damage = 3;
      await f.changeContract(after);
      if (scenario === 'source-read-race') {
        const original = f.executor.file.bind(f.executor); let altered = false;
        f.executor.file = async (...args: any[]) => {
          const result = await original(...args);
          if (!altered && args[0] === f.project.root && args[2] === 'read_contract_source_packet') {
            altered = true;
            await writeFile(join(f.project.root, 'runtime/view.js'),
              'export const original="changed-during-source-read";\n');
          }
          return result;
        };
      }
      f.release();
      const final = await f.service.wait('owner', f.project.id, f.original.id, 25);
      assert.equal(final.status, 'stale', final.summary);
      assert.match(final.summary, /依赖|源码|模块|影响|迁移/);
      const reasons = {
        'omitted-static': 'responsibility-or-consumed-interface-changed:palette',
        'omitted-transitive': 'responsibility-or-consumed-interface-changed:palette',
        'literal-dynamic': 'responsibility-or-consumed-interface-changed:palette',
        'calculated-dynamic': 'calculated-or-optioned-dynamic-import',
        'unresolved-import': 'missing-exact-import-target',
        'unowned-code': '职责未被具体模块完整覆盖',
        'private-new-import': 'responsibility-or-consumed-interface-changed:palette',
        'source-read-race': '迁移源码在完整采集后变化',
      };
      assert(final.summary.includes(reasons[scenario]), final.summary);
      assert.equal(f.calls(), 1);
      assert.deepEqual(final.goalBinding, f.original.goalBinding);
      assert.deepEqual(final.sourceBinding, f.original.sourceBinding);
      assert.deepEqual(final.runtimeAttempt, f.original.runtimeAttempt);
      const records = f.store.list<any>(gameContractMigrationKind, 'owner');
      assert.equal(records.length, scenario === 'private-new-import' ? 1 : 0);
      if (scenario === 'private-new-import') assert.equal(f.live(), true);
      else assert.equal(f.live(), false);
      await assert.rejects(f.service.verify('owner', f.project.id, 'main', final.id));
      if (files['assets/palette.js']) assert.equal(
        await readFile(join(f.project.root, 'assets/palette.js'), 'utf8'), files['assets/palette.js']);
      else await assert.rejects(readFile(join(f.project.root, 'assets/palette.js')), /ENOENT/);
      assert.equal(f.store.get<AgentGoal>('agent-goal', f.goal.id, 'owner')!.evidence.length, 0);
    });

test('historical compatibility cannot authorize unobserved executable Main changes',
  { skip: process.platform !== 'darwin', timeout: 60000 }, async t => {
    const f = await fixture(t), after = contract(); after.modules.rules.damage = 3;
    const target = await f.changeContract(after);
    f.release();
    const final = await f.service.wait('owner', f.project.id, f.original.id, 25);
    assert.equal(final.status, 'reported', final.summary);
    assert.equal(f.store.list(gameContractMigrationKind, 'owner').length, 1);
    await writeFile(join(f.project.root, 'gameplay/rules.js'), 'export const damage=5;\n');
    const current = await f.source();
    assert.throws(() => f.bindings.readGameContractMigration(f.store, 'owner',
      f.service.get('owner', f.project.id, final.id), target, current), /尚未观察的执行源码/);
    await assert.rejects(f.service.verify('owner', f.project.id, 'main', final.id), /尚未观察的执行源码/);
    await assert.rejects(readFile(join(f.project.root, 'assets/palette.js')), /ENOENT/);
  });

for (const scenario of ['competing-checks', 'receipt-tamper', 'merge-contract-race', 'late-user-stop'] as const)
  test('actual migration arbitration and final authority boundary: ' + scenario,
    { skip: process.platform !== 'darwin', timeout: 60000 }, async t => {
      const f = await fixture(t);
      const after = contract(); after.modules.rules.damage = 3;
      const target = await f.changeContract(after);
      if (scenario === 'late-user-stop') {
        let entered!: () => void, release!: () => void;
        const ready = new Promise<void>(done => entered = done), gate = new Promise<void>(done => release = done);
        const original = f.executor.file.bind(f.executor); let held = false;
        f.executor.file = async (...args: any[]) => {
          const result = await original(...args);
          if (!held && args[2] === 'read_file' && args[0] !== f.project.root) {
            held = true; entered(); await gate;
          }
          return result;
        };
        const checking = f.context.assertLive(); const rejection = assert.rejects(checking);
        await ready;
        const cancelled = f.service.cancel('owner', f.project.id, f.original.id, { origin: 'user', code: 'USER_CANCELLED' });
        release(); f.release(); await rejection; await cancelled;
        const final = await f.service.wait('owner', f.project.id, f.original.id, 25);
        assert.equal(final.status, 'cancelled'); assert.equal(final.cancellation.origin, 'user');
        assert.equal(f.store.list(gameContractMigrationKind, 'owner').length, 0);
        return;
      }
      await Promise.all([f.context.assertLive(), f.context.assertLive()]);
      assert.equal(f.store.list(gameContractMigrationKind, 'owner').length, 1);
      f.release(); const final = await f.service.wait('owner', f.project.id, f.original.id, 25);
      assert.equal(final.status, 'reported', final.summary);
      if (scenario === 'receipt-tamper') {
        const record = f.store.list<any>(gameContractMigrationKind, 'owner')[0];
        await writeFile(join(f.dir, 'original-migration.private.json'), JSON.stringify(record), { mode: 0o600 });
        f.store.db.exec('DROP TRIGGER immutable_game_contract_migration_update');
        f.store.put(gameContractMigrationKind, 'owner', { ...record, impact: { ...record.impact, compatible: false } });
        assert.throws(() => f.bindings.readGameContractMigration(f.store, 'owner',
          f.service.get('owner', f.project.id, final.id), target), /迁移回执/);
        await assert.rejects(f.service.verify('owner', f.project.id, 'main', final.id), /迁移/);
      } else {
        await f.service.verify('owner', f.project.id, 'main', final.id);
        if (scenario === 'merge-contract-race') {
          const original = f.executor.file.bind(f.executor); let altered = false, applies = 0;
          f.executor.file = async (...args: any[]) => {
            if (args[2] === 'apply_changes') applies++;
            const result = await original(...args);
            if (!altered && args[2] === 'read_file' && args[3].path === 'assets/palette.js') {
              altered = true; await f.changeContract({ ...after, timeUnit: 'milliseconds' });
            }
            return result;
          };
          await assert.rejects(f.service.merge('owner', f.project.id, 'main', final.id,
            new AbortController().signal), /冻结开发契约已失效/);
          assert.equal(applies, 0);
        } else {
          const merged = await f.service.merge('owner', f.project.id, 'main', final.id, new AbortController().signal);
          assert.equal(merged.status, 'merged'); assert.equal(f.calls(), 1);
          assert.equal(f.store.list(gameContractMigrationKind, 'owner').length, 1);
          return;
        }
      }
      await assert.rejects(readFile(join(f.project.root, 'assets/palette.js')), /ENOENT/);
    });
