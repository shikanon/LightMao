// Independent builtins-only audit; no production authentication is imported.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => hash(JSON.stringify(v));
const [requested, output, ...extra] = process.argv.slice(2);
assert(requested && output && !extra.length,
  'usage: audit-scoped-dependency-history-native.mts <capture-directory> <report.json>');
const root = await realpath(requested), workspace = resolve(import.meta.dirname, '..');
assert(root.startsWith('/private/tmp/lm-scoped-goal-'));
const captureBytes = await readFile(join(root, 'capture.private.json'));
const capture = JSON.parse(captureBytes.toString());
assert.equal(capture.protocol, 'free-scoped-boundary-native-capture-v1');
assert.equal(capture.database, join(root, 'local.sqlite'));
assert.equal(capture.paidRequests, 0); assert.equal(capture.grantsAcceptance, false);
const observationBytes = await readFile(join(root, 'dependency-observations.private.json'));
const observed = JSON.parse(observationBytes.toString());
assert.equal(observed.protocol, 'free-scoped-dependency-history-native-v1');
assert.equal(observed.paidRequests, 0); assert.equal(observed.grantsPermissions, false);
assert.equal(observed.grantsAcceptance, false);
assert.deepEqual(observed.refusalChecks, ['history-only', 'unacknowledged-current-main', 'immutable-migration',
  'corrupt-migration', 'corrupt-original-baseline', 'immutable-consumption', 'corrupt-consumption', 'drifted-main']);
const counts = { implementationIdentities: 0, contracts: 0, assignments: 0, attempts: 0,
  physicalFiles: 0, packetFiles: 0, boundaries: 0, migrations: 0, deliveries: 0,
  consumptions: 0, applicabilityWitnesses: 0, originalRowsPreserved: 0, refusalChecks: observed.refusalChecks.length };
for (const identity of capture.identities) {
  const bytes = await readFile(join(workspace, identity.path));
  assert.equal(bytes.length, identity.bytes); assert.equal(hash(bytes), identity.sha256);
  counts.implementationIdentities++;
}
const db = new DatabaseSync(capture.database, { readOnly: true });
try {
  const readRows = () => db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all()
    .map(row => ({ ...row })) as any[];
  const rows = readRows();
  const list = (kind: string) => rows.filter(row => row.kind === kind).map(row => {
    assert.equal(row.owner, 'owner'); return JSON.parse(row.data);
  });
  const get = (kind: string, id: string) => {
    const row = rows.find(row => row.kind === kind && row.id === id && row.owner === 'owner');
    assert(row, kind + ':' + id); return JSON.parse(row.data);
  };
  const sealed = (record: any) => {
    const { id, sha256, ...body } = record;
    assert.equal(digest(body), sha256);
    assert.equal(id, digest(record.protocol === 'goal-user-amendment-v1'
      ? [record.protocol, 'owner', record.goalId, record.request.messageId]
      : [record.protocol, 'owner', sha256]));
    assert.equal(record.ownerId, 'owner'); assert.equal(record.grantsAcceptance, false);
  };
  const goal = list('agent-goal')[0], contracts = list('goal-contract').sort((a, b) => a.version - b.version);
  assert.equal(contracts.length, 3); assert.equal(goal.contractVersion, 3);
  assert.equal(goal.status, 'active'); assert.equal(goal.completion, undefined);
  for (const [i, contract] of contracts.entries()) {
    const { sha256, ...body } = contract;
    assert.equal(digest(body), sha256); assert.equal(contract.version, i + 1);
    assert.equal(contract.previousHash, contracts[i - 1]?.sha256);
    assert.equal(contract.objective, goal.objective);
    if (i) assert.deepEqual(contract.userConstraints.slice(0, -1), contracts[i - 1].userConstraints);
    counts.contracts++;
  }
  assert.equal(contracts.at(-1).sha256, goal.contractHash);
  const tasks = list('subagent-task');
  assert.equal(tasks.length, 3);
  const [a, b, c] = [observed.mergedA, observed.mergedB, observed.mergedC].map(value =>
    get('subagent-task', value.id));
  assert.deepEqual(observed.started, [a.id, b.id, c.id]);
  assert.deepEqual([a, b, c].map(task => task.goalBinding.contractHash), contracts.map(value => value.sha256));
  assert.deepEqual(a.dependsOn, []); assert.deepEqual(b.dependsOn, [a.id]); assert.deepEqual(c.dependsOn, [b.id]);
  assert([a, b, c].every(task => task.status === 'merged' && task.runtimeAttempt.number === 1));
  const versions = new Map<string, Buffer>();
  const snapshots = new Set<string>();
  const taskIdentity = (task: any) => ({
    id: task.id, agentId: task.agentId, projectId: task.projectId, sessionId: task.sessionId,
    parentRunId: task.parentRunId, goalBinding: task.goalBinding, sourceBinding: task.sourceBinding,
    role: task.role, objective: task.objective, acceptance: task.acceptance, writePaths: task.writePaths,
    dependsOn: task.dependsOn, baseSha256: task.baseSha256, contextPackage: task.contextPackage,
    upstreamDeliveries: task.upstreamDeliveries, consumedDependencies: task.consumedDependencies,
    dependencyPreparation: task.dependencyPreparation,
  });
  const deliveryBinding = (task: any) => digest({
    owner: 'owner', id: task.id, projectId: task.projectId, sessionId: task.sessionId,
    role: task.role, objective: task.objective, acceptance: task.acceptance,
    writePaths: task.writePaths, dependsOn: task.dependsOn, goalBinding: task.goalBinding,
    sourceBinding: task.sourceBinding, baseSha256: task.baseSha256,
    upstreamDeliveries: task.upstreamDeliveries,
    ...(task.dependencyPreparation ? { dependencyPreparation: task.dependencyPreparation } : {}),
  });
  for (const task of tasks) {
    const base = get('subagent-base', task.id).snapshot, dispatch = get('game-collaboration-dispatch', task.orchestrationId);
    assert.equal(digest(base.files), task.baseSha256);
    assert.equal(dispatch.goalContractHash, task.goalBinding.contractHash);
    assert.equal(dispatch.baselineRoot, task.baselineRoot);
    assert.equal(dispatch.sourceSha256, task.baseSha256); assert(dispatch.taskIds.includes(task.id));
    for (const dir of [task.baselineRoot, get('project', task.id).root, get('project', task.projectId).root]) {
      assert((await realpath(dir)).startsWith(root + '/'));
      for (const path of new Set<string>([...base.files.map((file: any) => file.path),
        ...task.changes.map((file: any) => file.path)])) {
        assert(!path.startsWith('/') && !path.split('/').some(part =>
          !part || part === '.' || part === '..' || /^(?:password|secrets?|credentials)(?:\.|$)/iu.test(part)));
        const bytes = await readFile(join(dir, path));
        versions.set(path + ':' + hash(bytes), bytes); counts.physicalFiles++;
      }
    }
    const privateIndex = base.files.map((file: any) => {
      const changed = task.changes.find((value: any) => value.path === file.path);
      return changed ? { path: file.path, bytes: versions.get(file.path + ':' + changed.after)!.length,
        sha256: changed.after } : file;
    });
    assert.equal(digest(privateIndex), task.branchSha256);
    const context = get('subagent-task-context-v1', task.contextPackage.ref);
    const { id, sha256, ...body } = context;
    assert.equal(id, sha256); assert.equal(digest(body), sha256);
    assert.equal(context.binding.taskId, task.id); assert.equal(context.binding.sourceSha256, task.baseSha256);
    assert.deepEqual(context.binding.goalBinding, task.goalBinding);
    assert.deepEqual(context.binding.consumedDependencies, task.consumedDependencies);
    for (const field of context.fields) assert.equal(hash(field.text), field.sha256);
    assert.equal(context.fields.find((field: any) => field.id === 'contract').sha256, task.sourceBinding.contractSha256);
    const attempt = get('subagent-execution-attempt', task.runtimeAttempt.id);
    const { sha256: attemptSha, ...attemptBody } = attempt;
    assert.equal(digest(attemptBody), attemptSha);
    assert.equal(attempt.taskId, task.id); assert.deepEqual(attempt.attempt, task.runtimeAttempt);
    assert.deepEqual(attempt.goalBinding, task.goalBinding);
    assert.equal(attempt.sourceSha256, task.baseSha256);
    counts.attempts++; counts.assignments++;
  }
  const snapshot = (value: any) => {
    assert.equal(digest(value.files), value.sha256);
    assert.equal(value.excludedCount, 0);
    assert(value.files.every((file: any, i: number) => !i || value.files[i - 1].path < file.path));
    assert.equal(value.totalBytes, value.files.reduce((n: number, file: any) => n + file.bytes, 0));
    for (const file of value.files) {
      const bytes = versions.get(file.path + ':' + file.sha256);
      assert(bytes, 'missing physical historical bytes: ' + file.path);
      assert.equal(bytes.length, file.bytes); counts.packetFiles++;
    }
    snapshots.add(value.sha256);
  };
  const packet = (value: any) => {
    snapshot(value.snapshot);
    const executable = value.snapshot.files.filter((file: any) => /\.(?:js|html)$/u.test(file.path));
    assert.deepEqual(value.files.map(({ text: _, ...file }: any) => file), executable);
    for (const file of value.files) assert.equal(hash(file.text), file.sha256);
  };
  for (const receipt of list('goal-user-amendment-v1')) {
    sealed(receipt);
    assert.equal(receipt.request.source, 'authenticated-user');
    assert.equal(hash(receipt.request.text), receipt.request.textSha256);
    assert.deepEqual(receipt.currentContract, contracts.find(contract => contract.sha256 ===
      receipt.currentContract.sha256));
    assert.deepEqual(receipt.originalContract, contracts[receipt.currentContract.version - 2]);
    assert.equal(receipt.request.messageId, receipt.currentContract.userConstraints.at(-1).sourceMessageId);
    assert.equal(receipt.request.text, receipt.currentContract.userConstraints.at(-1).text);
    assert.equal(receipt.request.scope.kind, 'local');
    assert.deepEqual(receipt.request.scope.moduleIds, ['rules']);
    assert.deepEqual(receipt.request.scope.eventIds, []);
    assert.equal(digest(receipt.originalGoal), receipt.originalGoalSha256);
    assert.equal(receipt.originalGoal.contractHash, receipt.originalContract.sha256);
    packet(receipt.main.source);
    assert.equal(hash(receipt.main.contractText), receipt.request.scope.expectedGameContractSha256);
    for (const task of receipt.tasks) {
      assert.equal(digest(task.originalTask), task.originalTaskSha256);
      assert.equal(task.classification, 'unaffected-candidate');
      const update = get('goal-task-constraint-update-v1', receipt.taskUpdates.find((value: any) =>
        value.taskId === task.taskId).ref);
      sealed(update); assert.deepEqual(update.completeCurrentContract, receipt.currentContract);
      for (const source of Object.values(task.sources)) packet(source);
      assert(!task.impact.consumedModules.includes('rules'));
      assert.deepEqual(task.impact.affectedModules, ['animation', 'audio', 'rules']);
    }
  }
  for (const boundary of list('goal-task-constraint-boundary-v1')) {
    sealed(boundary);
    const task = get('subagent-task', boundary.taskId);
    assert.equal(boundary.originalGoalHash, task.goalBinding.contractHash);
    assert.equal(boundary.boundary.attemptId, task.runtimeAttempt.id);
    assert.equal(boundary.state, 'acknowledged'); assert.deepEqual(boundary.reasons, []);
    assert.equal(digest(boundary.originalTask), boundary.originalTaskSha256);
    assert.deepEqual(taskIdentity(boundary.originalTask), taskIdentity(task));
    for (const source of Object.values(boundary.sources)) packet(source);
    assert.equal(boundary.filesApplied, false); assert.equal(boundary.grantsPermissions, false);
    const historical = contracts.find(value => value.sha256 === boundary.currentGoalHash);
    const original = contracts.find(value => value.sha256 === boundary.originalGoalHash);
    const prefix = contracts.slice(0, historical.version);
    assert.deepEqual(boundary.currentContract, historical);
    assert.equal(boundary.lineageSha256, digest({
      protocol: 'goal-contract-lineage-v1', ownerId: 'owner',
      scope: { goalId: goal.id, projectId: goal.projectId, sessionId: goal.sessionId,
        originalHash: original.sha256, currentHash: historical.sha256 },
      original, current: historical, contracts: prefix, appendedContracts: prefix.slice(original.version),
      grantsPermissions: false, grantsAcceptance: false,
    }));
    counts.boundaries++;
  }
  for (const migration of list('game-contract-migration-v1')) {
    const { id, sha256, ...body } = migration;
    assert.equal(digest(body), sha256);
    const task = get('subagent-task', migration.taskId);
    assert.equal(migration.taskIdentitySha256, digest(taskIdentity(task)));
    assert.equal(id, digest([migration.protocol, 'owner', taskIdentity(task), migration.currentContract.sha256,
      ...(migration.currentGoal?.contractHash !== task.goalBinding.contractHash && migration.currentGoal
        ? [migration.currentGoal.contractHash] : []),
      ...(migration.observationSourceSha256 ? [{ observationSourceSha256: migration.observationSourceSha256 }] : [])]));
    assert.equal(digest(migration.originalTask), migration.originalTaskSha256);
    assert.equal(digest(migration.originalGoal), migration.originalGoalSha256);
    assert.deepEqual(migration.originalAttempt, get('subagent-execution-attempt', task.runtimeAttempt.id));
    assert.equal(hash(migration.originalContract.text), task.sourceBinding.contractSha256);
    assert.equal(hash(migration.currentContract.text), migration.currentContract.sha256);
    assert.equal(migration.observationSourceSha256, migration.comparedMain.sha256);
    assert.equal(migration.impact.compatible, true);
    assert(!migration.impact.consumedModules.includes('rules'));
    assert.equal(migration.filesApplied, false); assert.equal(migration.grantsPermissions, false);
    for (const source of Object.values(migration.sources)) packet(source);
    if (migration.goalConstraintBoundary) {
      const boundary = get('goal-task-constraint-boundary-v1', migration.goalConstraintBoundary.ref);
      assert.equal(boundary.sha256, migration.goalConstraintBoundary.sha256);
      assert.equal(boundary.currentGoalHash, migration.currentGoal.contractHash);
    }
    counts.migrations++;
  }
  for (const task of tasks) {
    const delivery = get('subagent-integrated-delivery-v1', task.integratedDelivery.ref);
    sealed(delivery); assert.equal(delivery.sha256, task.integratedDelivery.sha256);
    assert.equal(delivery.taskBindingSha256, deliveryBinding(task));
    assert.deepEqual(delivery.goalBinding, task.goalBinding);
    assert.equal(delivery.attemptId, task.runtimeAttempt.id);
    assert.equal(delivery.contractSha256, task.sourceBinding.contractSha256);
    snapshot(get('subagent-base', task.id).snapshot);
    assert(snapshots.has(delivery.integratedSourceSha256) ||
      delivery.integratedSourceSha256 === observed.finalSource.sha256, 'missing full integrated source version');
    const point = get('shared-checkpoint', delivery.checkpointId);
    assert.equal(point.status, 'applied'); assert.equal(point.taskId, task.id);
    for (const [i, file] of delivery.files.entries()) {
      assert.equal(point.files[i].afterSha256, file.sha256);
      assert.equal(point.files[i].beforeSha256, file.beforeSha256);
      assert.equal(hash(point.files[i].before), file.beforeSha256);
      assert.equal(versions.get(file.path + ':' + file.sha256)!.length, file.bytes);
    }
    if (delivery.contractMigration)
      assert.equal(get('game-contract-migration-v1', delivery.contractMigration.ref).sha256,
        delivery.contractMigration.sha256);
    counts.deliveries++;
    if (!task.dependsOn.length) continue;
    const consumed = get('subagent-consumed-dependencies-v1', task.consumedDependencies.ref);
    sealed(consumed);
    assert.equal(consumed.taskBindingSha256, deliveryBinding(task));
    assert.equal(consumed.baselineSha256, task.baseSha256); snapshot(get('subagent-base', task.id).snapshot);
    assert.deepEqual(consumed.deliveries, task.dependsOn.map((id: string) => {
      const upstream = get('subagent-task', id);
      return get('subagent-integrated-delivery-v1', upstream.integratedDelivery.ref);
    }));
    assert.equal(consumed.applicability.length, 1);
    const witness = consumed.applicability[0], upstream = get('subagent-task', witness.taskId);
    assert.deepEqual(witness.originalGoalBinding, upstream.goalBinding);
    assert.deepEqual(witness.consumedGoalBinding, task.goalBinding);
    assert.equal(witness.contractSha256, task.sourceBinding.contractSha256);
    assert.equal(witness.mainSourceSha256, task.baseSha256);
    assert.equal(witness.grantsPermissions, false); assert.equal(witness.grantsAcceptance, false);
    const boundary = get('goal-task-constraint-boundary-v1', witness.goalBoundary.ref);
    assert.equal(boundary.sha256, witness.goalBoundary.sha256);
    assert.equal(boundary.sources.main.snapshot.sha256, task.baseSha256);
    const migration = get('game-contract-migration-v1', witness.contractMigration.ref);
    assert.equal(migration.sha256, witness.contractMigration.sha256);
    assert.equal(migration.currentContract.sha256, task.sourceBinding.contractSha256);
    counts.consumptions++; counts.applicabilityWitnesses++;
  }
  for (const original of observed.originalRecords) {
    assert.deepEqual(rows.find(row => row.kind === original.kind && row.id === original.id &&
      row.owner === original.owner), original);
    counts.originalRowsPreserved++;
  }
  assert.deepEqual(get('subagent-integrated-delivery-v1', observed.originalA.id), observed.originalA);
  assert.deepEqual(get('subagent-integrated-delivery-v1', observed.originalB.id), observed.originalB);
  assert.deepEqual(get('subagent-consumed-dependencies-v1', observed.consumedB.id), observed.consumedB);
  snapshot(observed.current); snapshot(observed.finalSource);
  assert.notEqual(observed.drifted.sha256, observed.finalSource.sha256);
  assert.equal(counts.deliveries, 3); assert.equal(counts.consumptions, 2);
  assert.deepEqual(readRows(), rows);
  const auditorBytes = await readFile(import.meta.filename);
  const report = { protocol: 'scoped-dependency-history-independent-audit-v1', passed: true,
    auditor: { path: 'scripts/audit-scoped-dependency-history-native.mts',
      bytes: auditorBytes.length, sha256: hash(auditorBytes) },
    captureDirectory: root,
    captureSha256: hash(captureBytes), observationSha256: hash(observationBytes),
    databaseSha256: hash(await readFile(capture.database)), counts,
    paidRequests: 0, databaseRowsUnchanged: true, nativeTaskCallbacks: true, actualModelRequests: false,
    fullGameFidelityProven: false, grantsAcceptance: false, grantsPermissions: false,
    createdAt: new Date().toISOString() };
  await writeFile(output, JSON.stringify(report, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify(report));
} finally { db.close(); }
