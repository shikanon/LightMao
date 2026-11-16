// Independent capture auditor. Node builtins only; never imports production
// readers, source parsers, worker fixture, test assertions or acceptance labels.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { resolve, join } from 'node:path';

const [inputPath, outputPath] = process.argv.slice(2);
assert(inputPath && outputPath);
const workspace = resolve(import.meta.dirname, '..');
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const unsigned = (v: any) => { const { sha256: _, ...body } = v; return body; };
const identity = (v: any) => ({
  id: v.id, agentId: v.agentId, projectId: v.projectId, sessionId: v.sessionId,
  parentRunId: v.parentRunId, goalBinding: v.goalBinding, sourceBinding: v.sourceBinding,
  role: v.role, objective: v.objective, acceptance: v.acceptance, writePaths: v.writePaths,
  dependsOn: v.dependsOn, baseSha256: v.baseSha256, contextPackage: v.contextPackage,
  upstreamDeliveries: v.upstreamDeliveries, consumedDependencies: v.consumedDependencies,
  dependencyPreparation: v.dependencyPreparation,
});
function snapshot(v: any) {
  assert.equal(digest(v.files), v.sha256);
  assert.equal(v.totalBytes, v.files.reduce((n: number, f: any) => n + f.bytes, 0));
  assert(v.files.every((f: any, i: number) => /^[a-f0-9]{64}$/u.test(f.sha256) &&
    Number.isSafeInteger(f.bytes) && f.bytes >= 0 && (!i || v.files[i - 1].path < f.path)));
}
function sourcePacket(v: any) {
  snapshot(v.snapshot);
  assert.equal(v.protocol, 'game-contract-source-packet-v1');
  const files = v.snapshot.files.filter((f: any) =>
    /\.(?:[cm]?[jt]s|[jt]sx|html?|css|gd|cs|tscn|tres|scn|res|godot|glsl|wgsl|gdshader|gdshaderinc|wasm|svg)$/iu.test(f.path));
  assert.equal(files.length, v.files.length);
  for (const [i, file] of v.files.entries()) {
    assert.equal(file.path, files[i].path); assert.equal(file.sha256, files[i].sha256);
    assert.equal(Buffer.byteLength(file.text), file.bytes); assert.equal(sha(file.text), file.sha256);
  }
}
const scenarios = ['compatible', 'producer', 'consumer', 'clock', 'goal', 'source-conflict',
  'missing-attempt', 'broken-baseline', 'private-contract', 'format-only', 'competing-checks',
  'receipt-tamper', 'merge-contract-race', 'late-user-stop', 'omitted-static',
  'omitted-transitive', 'literal-dynamic', 'calculated-dynamic', 'unresolved-import',
  'unowned-code', 'private-new-import', 'source-read-race', 'unobserved-main-source',
  'web-compatible', 'html-consumer', 'css-consumer', 'html-missing', 'css-escaped',
  'godot-compatible', 'godot-consumer', 'godot-class-consumer', 'godot-dynamic',
  'godot-private-new-resource'];
const inputBytes = await readFile(inputPath), inputs = JSON.parse(inputBytes.toString());
assert.equal(inputs.length, scenarios.length * 2);
assert.equal(new Set(inputs.map((v: any) => v.runtime + ':' + v.scenario)).size, inputs.length);
const results: any[] = [];
let identityChecks = 0, merges = 0, refusals = 0, packets = 0, originalSourceBytes = 0, intakeReceipts = 0,
  actualDispatches = 0, originalResourceReads = 0;
for (const entry of inputs) {
  assert(scenarios.includes(entry.scenario) && ['source', 'dist'].includes(entry.runtime));
  assert(/^\/private\/tmp\/lm-contract-migration-[a-zA-Z0-9]+$/u.test(entry.directory));
  const captureBytes = await readFile(join(entry.directory, 'capture.private.json'));
  const capture = JSON.parse(captureBytes.toString());
  const db = new DatabaseSync(join(entry.directory, 'local.sqlite'), { readOnly: true });
  const get = (kind: string, id: string) => {
    const row: any = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
      .get(kind, id, 'owner'); return row && JSON.parse(row.data);
  };
  try {
    assert.equal(capture.runtime, entry.runtime);
    for (const f of capture.identities) {
      const bytes = await readFile(join(workspace, f.path));
      assert.equal(bytes.length, f.bytes); assert.equal(sha(bytes), f.sha256); identityChecks++;
    }
    const task = get('subagent-task', capture.original.id), goal = get('agent-goal', 'goal');
    assert.deepEqual(capture.tasks.find((v: any) => v.id === task.id), task);
    assert.deepEqual(identity(task), identity(capture.original));
    assert.deepEqual(task.runtimeAttempt, capture.original.runtimeAttempt);
    assert.equal(capture.calls, 1); assert.equal(goal.evidence.length, 0);
    const context = get('subagent-task-context-v1', task.contextPackage.ref);
    const { id: _, sha256: __, ...contextBody } = context;
    assert.equal(digest(contextBody), context.sha256);
    assert.equal(context.id, task.contextPackage.ref); assert.equal(context.sha256, task.contextPackage.sha256);
    assert(context.fields.every((f: any) => sha(f.text) === f.sha256));
    const originalText = context.fields.find((v: any) => v.id === 'contract').text;
    assert.equal(sha(originalText), task.sourceBinding.contractSha256);
    const branch = get('project', task.id), main = get('project', task.projectId);
    assert(branch.root.startsWith(entry.directory + '/') && main.root.startsWith(entry.directory + '/'));
    const privateContract = await readFile(join(branch.root, task.sourceBinding.contractPath), 'utf8');
    if (entry.scenario !== 'private-contract') assert.equal(privateContract, originalText);
    else assert.equal(JSON.parse(privateContract).modules.rules.damage, 3);
    const attempt = get('subagent-execution-attempt', task.runtimeAttempt.id);
    if (entry.scenario === 'missing-attempt') {
      assert.equal(attempt, undefined);
      const old = JSON.parse(await readFile(join(entry.directory, 'original-attempt.private.json'), 'utf8'));
      assert.equal(digest(unsigned(old)), old.sha256);
    } else {
      assert.equal(digest(unsigned(attempt)), attempt.sha256);
      assert.equal(attempt.taskId, task.id); assert.deepEqual(attempt.goalBinding, task.goalBinding);
    }
    const resourceScenario = ['web-compatible', 'html-consumer', 'css-consumer', 'html-missing', 'css-escaped',
      'godot-compatible', 'godot-consumer', 'godot-class-consumer', 'godot-dynamic',
      'godot-private-new-resource'].includes(entry.scenario);
    const positive = ['compatible', 'format-only', 'competing-checks', 'web-compatible', 'godot-compatible'].includes(entry.scenario);
    const laterRefusal = ['receipt-tamper', 'merge-contract-race', 'private-new-import',
      'unobserved-main-source', 'godot-private-new-resource'].includes(entry.scenario);
    assert.equal(capture.migrations.length, positive || laterRefusal ? 1 : 0);
    if (positive || laterRefusal) {
      const record = entry.scenario === 'receipt-tamper'
        ? JSON.parse(await readFile(join(entry.directory, 'original-migration.private.json'), 'utf8'))
        : capture.migrations[0];
      const { id: _, sha256: __, ...body } = record;
      assert.equal(digest(body), record.sha256);
      assert.equal(digest(record.originalTask), record.originalTaskSha256);
      assert.equal(digest(record.originalGoal), record.originalGoalSha256);
      assert.deepEqual(record.originalGoal, capture.goal);
      assert.deepEqual(identity(record.originalTask), identity(task));
      assert.equal(record.taskIdentitySha256, digest(identity(task)));
      snapshot(record.baseline); snapshot(record.comparedMain);
      assert.equal(record.baseline.sha256, task.baseSha256);
      assert.deepEqual(record.baseline, get('subagent-base', task.id).snapshot);
      assert.deepEqual(record.sources.baseline.snapshot, record.baseline);
      assert.deepEqual(record.sources.main.snapshot, record.comparedMain);
      for (const packet of Object.values(record.sources) as any[]) { sourcePacket(packet); packets++; }
      // Authenticate stored original code bytes against the actual original
      // baseline directory, independently of generated impact labels.
      const baselineRoot = record.originalTask.baselineRoot;
      assert(baselineRoot.startsWith(entry.directory + '/collaboration-baselines/'));
      for (const file of record.baseline.files) {
        const bytes = await readFile(join(baselineRoot, file.path));
        assert.equal(bytes.length, file.bytes); assert.equal(sha(bytes), file.sha256);
        originalSourceBytes += bytes.length;
      }
      const before = JSON.parse(originalText), after = JSON.parse(record.currentContract.text);
      assert.equal(record.originalContract.text, originalText);
      assert.equal(sha(record.currentContract.text), record.currentContract.sha256);
      assert.deepEqual(before.modules.palette, after.modules.palette);
      assert.deepEqual(before.modules.view, after.modules.view);
      assert.deepEqual(before.modules.main, after.modules.main);
      assert.deepEqual(before.events, after.events); assert.equal(before.timeUnit, after.timeUnit);
      assert.equal(record.impact.compatible, true);
      assert.deepEqual(record.impact.consumedModules, ['palette']);
      assert.deepEqual(record.impact.consumedPaths,
        [entry.scenario.startsWith('godot-') ? 'assets/palette.tres' : 'assets/palette.js']);
      assert.deepEqual(record.impact.globalFields, []);
      assert.equal(record.filesApplied, false); assert.equal(record.grantsAcceptance, false);
      assert.equal(record.grantsPermissions, false);
      assert.deepEqual(record.originalAttempt, get('subagent-execution-attempt', task.runtimeAttempt.id));
      if (positive) {
        assert.equal(task.status, 'merged'); merges++;
        const point = get('shared-checkpoint', task.checkpointId);
        assert.equal(point.status, 'applied'); assert.equal(point.taskId, task.id);
        for (const change of task.changes) {
          assert.equal(sha(await readFile(join(main.root, change.path))), change.after);
          assert.equal(sha(await readFile(join(branch.root, change.path))), change.after);
          const f = point.files.find((v: any) => v.path === change.path);
          assert.equal(f.beforeSha256, change.before); assert.equal(f.afterSha256, change.after);
        }
        const delivery = get('subagent-integrated-delivery-v1', task.integratedDelivery.ref);
        const { id: _, sha256: __, ...body } = delivery;
        assert.equal(digest(body), delivery.sha256);
        assert.equal(delivery.contractMigration.ref, record.id);
        assert.equal(delivery.contractMigration.sha256, record.sha256);
        assert.equal(delivery.contractSha256, task.sourceBinding.contractSha256);
        assert.equal(delivery.grantsAcceptance, false);
        assert.deepEqual(goal.userConstraints, capture.goal.userConstraints);
        if (entry.scenario !== 'competing-checks') {
          const v = JSON.parse(await readFile(join(entry.directory, 'verified-delivery.private.json'), 'utf8'));
          const receipt = v.intake.proof.receipts[0], { sha256: _, ...body } = receipt;
          assert.equal(digest(body), receipt.sha256);
          assert.equal(receipt.contractCompatibility.ref, record.id);
          assert.equal(receipt.currentMainSha256, v.source.sha256);
          assert.equal(v.intake.applied, false); assert.equal(v.intake.grantsAcceptance, false); intakeReceipts++;
        }
      } else {
        refusals++; assert.equal(task.status, 'stale');
        if (!resourceScenario) await assert.rejects(readFile(join(main.root, 'assets/palette.js')), /ENOENT/);
        if (entry.scenario === 'private-new-import') {
          assert.equal(await readFile(join(branch.root, 'assets/palette.js'), 'utf8'),
            'export {damage} from "../gameplay/rules.js";\n');
          assert(task.summary.includes('responsibility-or-consumed-interface-changed:palette'));
        }
        if (entry.scenario === 'unobserved-main-source') {
          assert.equal(await readFile(join(main.root, 'gameplay/rules.js'), 'utf8'), 'export const damage=5;\n');
          assert(task.summary.includes('尚未观察的执行源码'));
        }
      }
    } else {
      refusals++; assert.equal(task.status, entry.scenario === 'late-user-stop' ? 'cancelled' : 'stale');
      if (entry.scenario === 'late-user-stop') {
        const stop = get('subagent-cancellation', task.id);
        assert.equal(digest(unsigned(stop)), stop.sha256); assert.equal(stop.cancellation.origin, 'user');
      }
      const expected: Record<string, string> = {
        'omitted-static': 'responsibility-or-consumed-interface-changed:palette',
        'omitted-transitive': 'responsibility-or-consumed-interface-changed:palette',
        'literal-dynamic': 'responsibility-or-consumed-interface-changed:palette',
        'calculated-dynamic': 'calculated-or-optioned-dynamic-import',
        'unresolved-import': 'missing-exact-import-target',
        'unowned-code': '职责未被具体模块完整覆盖',
        'source-read-race': '迁移源码在完整采集后变化',
      };
      if (expected[entry.scenario]) assert(task.summary.includes(expected[entry.scenario]), task.summary);
      if (entry.scenario === 'omitted-transitive') {
        const contract = JSON.parse(originalText);
        assert.equal(contract.modules.view.dependsOn, undefined); assert.deepEqual(contract.events, {});
        assert((await readFile(join(main.root, 'assets/palette.js'), 'utf8')).includes('../runtime/view.js'));
        assert((await readFile(join(main.root, 'runtime/view.js'), 'utf8')).includes('../gameplay/rules.js'));
      }
      if (entry.scenario === 'literal-dynamic')
        assert((await readFile(join(main.root, 'assets/palette.js'), 'utf8')).includes('import("../gameplay/rules.js")'));
      if (entry.scenario === 'goal') assert.notEqual(goal.contractHash, task.goalBinding.contractHash);
      if (entry.scenario === 'broken-baseline') assert.notEqual(digest(get('subagent-base', task.id).snapshot.files), task.baseSha256);
    }
    if (resourceScenario) {
      const baseline = get('subagent-base', task.id).snapshot;
      snapshot(baseline);
      assert.equal(baseline.sha256, task.baseSha256);
      const dispatch = get('game-collaboration-dispatch', task.orchestrationId);
      assert.equal(dispatch.id, sha(JSON.stringify(['game-collaboration-v1', 'owner',
        task.projectId, task.sessionId, task.goalBinding.goalId])));
      assert.equal(dispatch.status, 'started');
      assert.equal(dispatch.parentRunId, task.parentRunId);
      assert.equal(dispatch.projectId, task.projectId);
      assert.equal(dispatch.sessionId, task.sessionId);
      assert.equal(dispatch.goalId, task.goalBinding.goalId);
      assert.equal(dispatch.goalContractHash, task.goalBinding.contractHash);
      assert.equal(dispatch.contractSha256, task.sourceBinding.contractSha256);
      assert.equal(dispatch.sourceSha256, baseline.sha256);
      assert.equal(dispatch.baselineRoot, task.baselineRoot);
      assert(dispatch.taskIds.includes(task.id));
      assert.deepEqual(capture.dispatches, [dispatch]);
      assert.equal(capture.hostDispatch.intentId, dispatch.id);
      assert.equal(capture.hostDispatch.status, 'started');
      assert.deepEqual(capture.nativeStarts.map((v: any) => v.roleId).sort(), ['assets', 'framework']);
      assert.deepEqual(capture.nativeStarts.map((v: any) => v.taskId).sort(), [...dispatch.taskIds].sort());
      assert.equal(task.role.id, 'framework');
      const art = capture.tasks.find((v: any) => v.role.id === 'assets');
      assert.equal(art.status, 'reported'); assert.deepEqual(art.changes, []);
      assert.deepEqual(get('subagent-task', art.id), art);
      assert.deepEqual(art.writePaths, ['handoffs/assets/']);
      assert.equal(art.integratedDelivery, undefined);
      const witness: any = db.prepare('SELECT data FROM records WHERE kind=? AND owner=?')
        .all('tool-detail', 'owner').map((v: any) => JSON.parse(v.data)).find((v: any) =>
          v.runId === task.parentRunId && v.name === 'write_file');
      assert(witness && witness.state === 'completed' && !witness.isError);
      const payload = get('tool-payload', witness.id);
      assert.equal(sha(payload.text), witness.sha256);
      const receipt = JSON.parse(payload.text);
      assert.equal(receipt.arguments.path, task.sourceBinding.contractPath);
      assert.equal(receipt.arguments.content, originalText);
      assert(!receipt.isError && !receipt.result.details?.failed);
      actualDispatches++;
      assert(capture.original.baselineRoot.startsWith(entry.directory + '/collaboration-baselines/owner/'));
      for (const file of baseline.files) {
        const bytes = await readFile(join(capture.original.baselineRoot, file.path));
        assert.equal(bytes.length, file.bytes); assert.equal(sha(bytes), file.sha256);
      }
      const path = task.writePaths[0], text = (p: string) => readFile(join(main.root, p), 'utf8');
      const shape = JSON.parse(originalText);
      assert.equal(shape.modules.palette.path, path);
      assert.equal(shape.modules.palette.owner, task.role.id);
      assert.equal(shape.modules.rules.owner, 'main'); assert.equal(shape.modules.view.owner, 'main');
      assert.equal(shape.modules.rules.damage, 2);
      const currentContract = JSON.parse(await text(task.sourceBinding.contractPath));
      assert.equal(currentContract.modules.rules.damage, 3);
      if (!positive) {
        const expected = entry.scenario === 'html-missing' ? 'missing-exact-resource-target' :
          entry.scenario === 'css-escaped' ? 'escaped-css' : entry.scenario === 'godot-dynamic' ? 'godot-loader' :
            'responsibility-or-consumed-interface-changed:palette';
        assert(task.summary.includes(expected), task.summary);
        assert.equal(task.integratedDelivery, undefined);
        assert.equal(task.checkpointId, undefined);
        const original = baseline.files.find((f: any) => f.path === path);
        if (original) assert.equal(sha(await readFile(join(main.root, path))), original.sha256);
        else await assert.rejects(readFile(join(main.root, path)), { code: 'ENOENT' });
      }
      // Independently inspect known original reference bytes. These exact
      // observations are separate from production's impact/complete flags.
      if (entry.scenario === 'html-consumer') {
        assert((await text(path)).includes('import "../runtime/view.js"'));
        assert((await text('runtime/view.js')).includes('from "../gameplay/rules.js"'));
      }
      if (entry.scenario === 'css-consumer') {
        assert.equal(await text(path), '@import "../runtime/view.css";');
        assert.equal(await text('runtime/view.css'), '@import "../gameplay/rules.css";');
      }
      if (entry.scenario === 'godot-consumer' || entry.scenario === 'godot-private-new-resource') {
        const actual = entry.scenario === 'godot-private-new-resource'
          ? await readFile(join(branch.root, path), 'utf8') : await text(path);
        assert(actual.includes('path="res://runtime/view.tres"'));
        assert((await text('runtime/view.tres')).includes('path="res://gameplay/rules.tres"'));
        if (entry.scenario === 'godot-private-new-resource')
          assert(!capture.migrations[0].sources.branch.files.find((v: any) => v.path === path).text.includes('ext_resource'));
      }
      if (entry.scenario === 'godot-class-consumer') {
        assert.equal(await text(path), 'extends Rules\n');
        assert((await text('gameplay/rules.gd')).includes('class_name Rules'));
      }
      if (entry.scenario === 'godot-dynamic') assert((await text(path)).includes('load(selected_path)'));
      if (entry.scenario === 'html-missing') assert((await text('index.html')).includes('src="missing.js"'));
      if (entry.scenario === 'css-escaped') assert((await text(path)).includes('\\72ules.css'));
      if (entry.scenario === 'web-compatible') {
        assert((await text('index.html')).includes('type="module" src="runtime/view.js"'));
        assert((await text('index.html')).includes('rel="stylesheet" href="styles.css"'));
      }
      if (positive) {
        const delivery = JSON.parse(await readFile(join(entry.directory, 'verified-delivery.private.json'), 'utf8'));
        const original = baseline.files.find((f: any) => f.path === path);
        for (const [page, target] of [[delivery.beforePage, original],
          [delivery.afterPage, task.changes[0]]]) {
          assert.equal(page.file.path, path); assert.equal(page.contentStatus, 'text');
          assert.equal(page.offset, 0); assert.equal(page.nextOffset, null);
          assert.equal(sha(page.text), target.sha256 ?? target.after);
          assert.equal(page.beforeUnavailable, false);
        }
        assert.equal(delivery.beforePage.beforeSource, 'host-orchestration-baseline');
        assert.equal(delivery.beforePage.text, await readFile(join(task.baselineRoot, path), 'utf8'));
        assert.notEqual(delivery.beforePage.text, delivery.afterPage.text);
        assert(delivery.intake.proof.receipts[0].pages.every((page: any) =>
          page.beforeSource === 'host-orchestration-baseline' && !page.beforeUnavailable));
        originalResourceReads++;
      }
      if (entry.scenario === 'godot-compatible') {
        assert((await text('project.godot')).includes('run/main_scene="res://main.tscn"'));
        assert((await text('main.tscn')).includes('path="res://runtime/view.gd"'));
        assert((await text('runtime/view.gd')).includes('preload("res://gameplay/rules.gd")'));
        assert.equal(await text(path), '[gd_resource type="Resource" format=3]\n[resource]\nresource_name="migrated palette"\n');
        assert.notEqual(task.changes[0].before, task.changes[0].after);
      }
    }
    results.push({ runtime: entry.runtime, scenario: entry.scenario, directory: entry.directory,
      captureSha256: sha(captureBytes), taskId: task.id, status: task.status, migrations: capture.migrations.length });
  } finally { db.close(); }
}
const report = { protocol: 'lightmao-contract-source-independent-audit-v1',
  generatedAt: new Date().toISOString(), inputSha256: sha(inputBytes),
  auditorSha256: sha(await readFile(import.meta.filename)), currentIdentities: true, captures: results,
  identityChecks, compatibleActualMerges: merges, refusals, authenticatedSourcePackets: packets,
  originalSourceBytes, intakeReceipts, actualDispatches, originalResourceReads,
  covered: ['original task/Goal/contract/attempt and complete source inventory',
    'actual independent host continuation, verification and CAS integration',
    'omitted static/transitive imports and literal dynamic consumers',
    'parsed HTML modules/inline imports, CSS imports and Godot resources/global classes',
    'authentic host resource dispatch/write witness and original existing-resource before/after reads',
    'independent Web/Godot resource continuation and actual Main CAS integration',
    'calculated/unresolved imports, unowned code, private new imports',
    'source collection race, unobserved Main source, original migration/cancellation races'],
  notProven: ['arbitrary runtime dependency/dataflow semantics',
    'classic-script globals, import maps, calculated CSS/JS/Godot loaders and complete Godot syntax',
    'cross-Goal scoped amendment and waiting/recovery rebase',
    'autonomous native Main/Child SDK', 'whole-game reference fidelity and full synchronized audiovisual behavior'],
  grantsAcceptance: false };
await writeFile(outputPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
console.log(JSON.stringify({ captures: results.length, identityChecks, compatibleActualMerges: merges,
  refusals, authenticatedSourcePackets: packets, intakeReceipts, actualDispatches, originalResourceReads,
  reportSha256: sha(await readFile(outputPath)) }));
