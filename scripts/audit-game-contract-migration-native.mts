// Independent auditor: only Node builtins. Does not import production readers,
// the worker fixture, its assertions, or generated acceptance labels.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { resolve, join } from 'node:path';

const [inputPath, outputPath] = process.argv.slice(2);
assert(inputPath && outputPath, 'Usage: audit-game-contract-migration-native inputs.json output.json');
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
const snapshot = (v: any) => {
  assert.equal(digest(v.files), v.sha256);
  assert.equal(v.totalBytes, v.files.reduce((n: number, f: any) => n + f.bytes, 0));
  assert(v.files.every((f: any, i: number) => /^[a-f0-9]{64}$/u.test(f.sha256) &&
    Number.isSafeInteger(f.bytes) && f.bytes >= 0 && (!i || v.files[i - 1].path < f.path)));
};
const inputBytes = await readFile(inputPath), inputs = JSON.parse(inputBytes.toString());
const scenarios = ['compatible', 'producer', 'consumer', 'clock', 'goal', 'source-conflict',
  'missing-attempt', 'broken-baseline', 'private-contract', 'format-only', 'competing-checks',
  'receipt-tamper', 'merge-contract-race', 'late-user-stop'];
assert.equal(inputs.length, scenarios.length * 2);
assert.equal(new Set(inputs.map((v: any) => v.runtime + ':' + v.scenario)).size, inputs.length);
const results: any[] = [];
let identityChecks = 0, compatible = 0, refusals = 0, intakeReceipts = 0;
for (const entry of inputs) {
  assert(scenarios.includes(entry.scenario) && ['source', 'dist'].includes(entry.runtime));
  const capturePath = join(entry.directory, 'capture.private.json');
  const captureBytes = await readFile(capturePath), capture = JSON.parse(captureBytes.toString());
  assert.equal(capture.runtime, entry.runtime);
  const db = new DatabaseSync(join(entry.directory, 'local.sqlite'), { readOnly: true });
  const get = (kind: string, id: string) => {
    const row: any = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
      .get(kind, id, 'owner');
    return row && JSON.parse(row.data);
  };
  try {
    for (const recorded of capture.identities) {
      const current = await readFile(join(workspace, recorded.path));
      assert.equal(current.length, recorded.bytes); assert.equal(sha(current), recorded.sha256);
      identityChecks++;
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
    assert.equal(await readFile(join(branch.root, task.sourceBinding.contractPath), 'utf8'),
      entry.scenario === 'private-contract'
        ? JSON.stringify({ ...JSON.parse(originalText), modules: {
          ...JSON.parse(originalText).modules, rules: { ...JSON.parse(originalText).modules.rules, damage: 3 } } })
        : originalText);
    const attempt = get('subagent-execution-attempt', task.runtimeAttempt.id);
    if (entry.scenario === 'missing-attempt') {
      assert.equal(attempt, undefined);
      const original = JSON.parse(await readFile(join(entry.directory, 'original-attempt.private.json'), 'utf8'));
      assert.equal(digest(unsigned(original)), original.sha256);
    } else {
      assert.equal(digest(unsigned(attempt)), attempt.sha256);
      assert.equal(attempt.taskId, task.id); assert.deepEqual(attempt.goalBinding, task.goalBinding);
    }
    const migrations = capture.migrations;
    const positive = ['compatible', 'format-only', 'competing-checks'].includes(entry.scenario);
    const migratedRefusal = ['receipt-tamper', 'merge-contract-race'].includes(entry.scenario);
    if (positive || migratedRefusal) {
      assert.equal(migrations.length, 1);
      const record = entry.scenario === 'receipt-tamper'
        ? JSON.parse(await readFile(join(entry.directory, 'original-migration.private.json'), 'utf8')) : migrations[0];
      const { id: _, sha256: __, ...body } = record;
      assert.equal(digest(body), record.sha256); snapshot(record.baseline); snapshot(record.comparedMain);
      assert.equal(digest(record.originalTask), record.originalTaskSha256);
      assert.equal(digest(record.originalGoal), record.originalGoalSha256);
      assert.deepEqual(record.originalGoal, capture.goal);
      assert.deepEqual(identity(record.originalTask), identity(task));
      assert.equal(record.taskIdentitySha256, digest(identity(task)));
      assert.equal(record.baseline.sha256, task.baseSha256);
      assert.equal(record.originalContract.text, originalText);
      assert.equal(sha(record.currentContract.text), record.currentContract.sha256);
      assert.equal(record.comparedMain.files.find((f: any) => f.path === task.sourceBinding.contractPath).sha256,
        record.currentContract.sha256);
      assert.equal(record.impact.compatible, true);
      assert.deepEqual(record.impact.consumedModules, []);
      assert.deepEqual(record.impact.globalFields, []);
      assert.deepEqual(record.impact.changedModules, entry.scenario === 'format-only' ? [] : ['rules']);
      const before = JSON.parse(originalText), after = JSON.parse(record.currentContract.text);
      assert.equal(before.timeUnit, after.timeUnit);
      assert.deepEqual(before.events, after.events); assert.deepEqual(before.observedFacts, after.observedFacts);
      assert.deepEqual(before.modules.view, after.modules.view); assert.deepEqual(before.modules.main, after.modules.main);
      assert.equal(record.grantsPermissions, false); assert.equal(record.grantsAcceptance, false);
      assert.equal(record.filesApplied, false);
      assert.deepEqual(get('subagent-execution-attempt', record.originalTask.runtimeAttempt.id), record.originalAttempt);
      if (positive) {
        assert.equal(task.status, 'merged'); compatible++;
        const point = get('shared-checkpoint', task.checkpointId);
        assert.equal(point.status, 'applied'); assert.equal(point.taskId, task.id);
        for (const change of task.changes) {
          const bytes = await readFile(join(main.root, change.path));
          assert.equal(sha(bytes), change.after);
          assert.equal(sha(await readFile(join(branch.root, change.path))), change.after);
          const original = point.files.find((v: any) => v.path === change.path);
          assert.equal(original.beforeSha256, change.before); assert.equal(original.afterSha256, change.after);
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
          const original = JSON.parse(await readFile(join(entry.directory, 'verified-delivery.private.json'), 'utf8'));
          assert.equal(digest(original.intake.proof.receipts[0].contractCompatibility),
            digest({ ref: record.id, sha256: record.sha256,
              originalContractSha256: record.originalContract.sha256,
              currentContractSha256: record.currentContract.sha256,
              originalInterfaceSha256: record.impact.originalInterfaceSha256,
              currentInterfaceSha256: record.impact.currentInterfaceSha256, grantsAcceptance: false }));
          const receipt = original.intake.proof.receipts[0], { sha256: _, ...body } = receipt;
          assert.equal(digest(body), receipt.sha256);
          assert.equal(receipt.taskId, task.id);
          assert.equal(receipt.privateSha256, task.branchSha256);
          assert.equal(receipt.currentMainSha256, original.source.sha256);
          assert.equal(original.intake.applied, false); assert.equal(original.intake.grantsAcceptance, false);
          intakeReceipts++;
        }
      } else {
        refusals++; assert.equal(task.status, 'stale');
        if (entry.scenario === 'receipt-tamper') assert.notEqual(digest(
          Object.fromEntries(Object.entries(migrations[0]).filter(([k]) => !['id', 'sha256'].includes(k)))),
          migrations[0].sha256);
        await assert.rejects(readFile(join(main.root, 'assets/palette.js')));
      }
    } else {
      refusals++; assert.equal(migrations.length, 0);
      assert.equal(task.status, entry.scenario === 'late-user-stop' ? 'cancelled' : 'stale');
      if (entry.scenario === 'late-user-stop') {
        const stop = get('subagent-cancellation', task.id);
        assert.equal(digest(unsigned(stop)), stop.sha256); assert.equal(stop.cancellation.origin, 'user');
      }
      if (entry.scenario === 'goal') assert.notEqual(goal.contractHash, task.goalBinding.contractHash);
      if (entry.scenario === 'broken-baseline')
        assert.notEqual(digest(get('subagent-base', task.id).snapshot.files), task.baseSha256);
      const currentContract = JSON.parse(await readFile(join(main.root, task.sourceBinding.contractPath), 'utf8'));
      if (entry.scenario === 'clock') assert.equal(currentContract.timeUnit, 'milliseconds');
      if (['producer', 'consumer'].includes(entry.scenario)) {
        assert.equal(currentContract.modules.rules.damage, 3);
        assert.equal(task.role.id, entry.scenario === 'producer' ? 'gameplay' : 'framework');
      }
      if (entry.scenario === 'source-conflict') assert.equal(await readFile(join(main.root, 'assets/palette.js'), 'utf8'),
        'external-unmerged');
    }
    results.push({ runtime: entry.runtime, scenario: entry.scenario, directory: entry.directory,
      captureSha256: sha(captureBytes), taskId: task.id, status: task.status, migrations: migrations.length });
  } finally { db.close(); }
}
const report = { protocol: 'lightmao-contract-migration-independent-audit-v1',
  generatedAt: new Date().toISOString(), inputSha256: sha(inputBytes),
  auditorSha256: sha(await readFile(import.meta.filename)), currentIdentities: true,
  captures: results, identityChecks, compatibleActualMerges: compatible, refusals, intakeReceipts,
  covered: ['original task/Goal/contract/attempt', 'actual isolated continuation',
    'Main file verification and CAS integration', 'read-only intake provenance',
    'concurrent checks', 'explicit stop', 'damaged baseline/attempt/receipt', 'final contract race'],
  notProven: ['autonomous native Main/Child SDK', 'cross-Goal scoped amendment migration',
    'waiting/resumed responsibility rebase', 'static/dynamic code dependency completeness',
    'whole-game reference identity, pixels, continuous motion, gameplay, full synchronized audio'],
  grantsAcceptance: false };
await writeFile(outputPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
console.log(JSON.stringify({ captures: results.length, identityChecks, compatibleActualMerges: compatible,
  refusals, reportSha256: sha(await readFile(outputPath)) }));
