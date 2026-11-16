import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Deliberately independent: no Agent services, compatibility readers or impact
// analyzer. The fixture's complete actual files must cover every saved version.
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const digest = (value: unknown) => hash(JSON.stringify(value));
const [requested, output, ...extra] = process.argv.slice(2);
assert(requested && output && !extra.length,
  'usage: audit-scoped-goal-boundary-native.mts <retained-capture-directory> <report.json>');
const root = await realpath(requested), workspace = resolve(import.meta.dirname, '..');
assert(root.startsWith('/private/tmp/lm-scoped-goal-'));
const captureBytes = await readFile(join(root, 'capture.private.json'));
const capture = JSON.parse(captureBytes.toString());
assert.equal(capture.protocol, 'free-scoped-boundary-native-capture-v1');
assert.equal(capture.database, join(root, 'local.sqlite'));
assert.equal(capture.dataDir, root);
assert.equal(capture.grantsAcceptance, false);
assert.equal(capture.paidRequests, 0);
const counts = { implementationIdentities: 0, contracts: 0, receipts: 0,
  preservedAssignments: 0, completeUpdates: 0, boundaries: 0, acknowledged: 0,
  invalidated: 0, sourcePackets: 0, sourceVersions: 0, actualFiles: 0, migrations: 0 };
for (const identity of capture.identities) {
  const bytes = await readFile(join(workspace, identity.path));
  assert.equal(bytes.length, identity.bytes, identity.path);
  assert.equal(hash(bytes), identity.sha256, identity.path);
  counts.implementationIdentities++;
}
const db = new DatabaseSync(capture.database, { readOnly: true });
try {
  const rows = db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all() as any[];
  const records = (kind: string) => rows.filter(row => row.kind === kind)
    .map(row => ({ owner: row.owner, value: JSON.parse(row.data) }));
  const get = (kind: string, id: string, owner: string) => {
    const row = rows.find(row => row.kind === kind && row.id === id && row.owner === owner);
    assert(row, kind + ':' + id); return JSON.parse(row.data);
  };
  const sealed = (record: any, kind: string, owner: string) => {
    const { id, sha256, ...body } = record;
    assert.equal(digest(body), sha256);
    assert.equal(id, digest([kind, owner, sha256]));
  };
  const assignment = (t: any) => ({
    id: t.id, agentId: t.agentId, projectId: t.projectId, sessionId: t.sessionId,
    parentRunId: t.parentRunId, orchestrationId: t.orchestrationId, baselineRoot: t.baselineRoot,
    goalBinding: t.goalBinding, sourceBinding: t.sourceBinding, contextPackage: t.contextPackage,
    baseSha256: t.baseSha256, runtimeAttempt: t.runtimeAttempt, role: t.role,
    objective: t.objective, acceptance: t.acceptance, writePaths: t.writePaths,
    dependsOn: t.dependsOn, upstreamDeliveries: t.upstreamDeliveries,
    consumedDependencies: t.consumedDependencies, dependencyPreparation: t.dependencyPreparation,
    stopConditions: t.stopConditions, assetHandoffProtocol: t.assetHandoffProtocol,
    assetHandoffRequirement: t.assetHandoffRequirement,
  });
  const versions = new Map<string, Buffer>();
  const knownRoots = new Set<string>();
  for (const { owner, value: task } of records('subagent-task')) {
    const roots = [task.baselineRoot, get('project', task.projectId, owner).root,
      get('project', task.id, owner).root];
    const packets = records('goal-task-constraint-boundary-v1')
      .filter(r => r.owner === owner && r.value.taskId === task.id);
    for (const [index, dir] of roots.entries()) {
      assert((await realpath(dir)).startsWith(root + sep));
      const latest = packets.at(-1)?.value;
      // Record ordering is not chronological; choose the actual final Main
      // (post-integration) and private delivery packets by explicit identity.
      const snapshots = packets.map(r => r.value.sources[['baseline', 'main', 'branch'][index]].snapshot);
      const snapshot = index === 0 ? snapshots[0] : index === 1
        ? snapshots.find(s => s.sha256 === task.verifiedProjectSha256) ?? snapshots.at(-1)
        : snapshots.find(s => s.sha256 === task.branchSha256) ?? snapshots[0];
      assert(snapshot && latest);
      if (knownRoots.has(dir)) continue;
      knownRoots.add(dir);
      for (const file of snapshot.files) {
        assert(!file.path.startsWith('/') && !file.path.split('/').some((p: string) =>
          !p || p === '.' || p === '..' || /^(?:password|secrets?|credentials)(?:\.|$)/iu.test(p)));
        const bytes = await readFile(join(dir, file.path));
        versions.set(file.path + ':' + hash(bytes), bytes); counts.actualFiles++;
      }
    }
  }
  const packet = (p: any) => {
    assert.equal(p.protocol, 'game-contract-source-packet-v1');
    assert.equal(digest(p.snapshot.files), p.snapshot.sha256);
    assert.equal(p.snapshot.totalBytes, p.snapshot.files.reduce((n: number, f: any) => n + f.bytes, 0));
    for (const f of p.snapshot.files) {
      const actual = versions.get(f.path + ':' + f.sha256);
      assert(actual, 'captured source version has no actual original/final bytes: ' + f.path);
      assert.equal(actual.length, f.bytes); counts.sourceVersions++;
    }
    for (const f of p.files) {
      const index = p.snapshot.files.find((v: any) => v.path === f.path);
      assert(index); assert.equal(hash(f.text), index.sha256);
      assert.equal(Buffer.byteLength(f.text), index.bytes);
      assert.equal(versions.get(f.path + ':' + index.sha256)!.toString(), f.text);
    }
    counts.sourcePackets++;
  };
  for (const { owner, value: goal } of records('agent-goal')) {
    const chain = records('goal-contract').filter(r => r.owner === owner && r.value.goalId === goal.id)
      .map(r => r.value).sort((a, b) => a.version - b.version);
    assert.equal(chain.length, goal.contractVersion);
    for (const [i, contract] of chain.entries()) {
      const { sha256, ...body } = contract;
      assert.equal(digest(body), sha256); assert.equal(contract.id, `${goal.id}:v${i + 1}`);
      assert.equal(contract.previousHash, chain[i - 1]?.sha256);
      for (const key of ['goalId', 'projectId', 'sessionId', 'objective', 'evidencePolicy', 'visualMinScore'])
        assert.equal(contract[key], chain[0][key]);
      if (i) {
        assert.equal(contract.userConstraints.length, chain[i - 1].userConstraints.length + 1);
        assert.deepEqual(contract.userConstraints.slice(0, -1), chain[i - 1].userConstraints);
      }
      counts.contracts++;
    }
    assert.equal(goal.contractHash, chain.at(-1).sha256);
    assert.deepEqual(goal.userConstraints, chain.at(-1).userConstraints);
    assert.notEqual(goal.status, 'completed'); assert.equal(goal.completion, undefined);
  }
  for (const { owner, value: receipt } of records('goal-user-amendment-v1')) {
    const { id, sha256, ...body } = receipt;
    assert.equal(digest(body), sha256);
    assert.equal(id, digest(['goal-user-amendment-v1', owner, receipt.goalId, receipt.request.messageId]));
    assert.equal(digest(receipt.originalGoal), receipt.originalGoalSha256);
    assert.equal(hash(receipt.request.text), receipt.request.textSha256);
    assert.equal(receipt.request.text, receipt.currentContract.userConstraints.at(-1).text);
    assert.equal(receipt.request.messageId, receipt.currentContract.userConstraints.at(-1).sourceMessageId);
    assert.deepEqual(get('goal-contract', receipt.currentContract.id, owner), receipt.currentContract);
    assert.equal(receipt.request.scope.kind, 'local');
    for (const impact of receipt.tasks) {
      const original = impact.originalTask, task = get('subagent-task', impact.taskId, owner);
      assert.equal(digest(original), impact.originalTaskSha256);
      assert.deepEqual(assignment(original), assignment(task)); counts.preservedAssignments++;
      assert.deepEqual(get('subagent-task-context-v1', original.contextPackage.ref, owner),
        impact.originalSpecification);
      assert.deepEqual(get('subagent-execution-attempt', original.runtimeAttempt.id, owner), impact.originalAttempt);
      const pointer = receipt.taskUpdates.find((p: any) => p.taskId === task.id);
      const update = get('goal-task-constraint-update-v1', pointer.ref, owner);
      sealed(update, update.protocol, owner); assert.equal(update.sha256, pointer.sha256);
      assert.deepEqual(update.completeCurrentContract, receipt.currentContract);
      assert.deepEqual(update.originalGoalBinding, original.goalBinding);
      assert.deepEqual(update.originalSourceBinding, original.sourceBinding);
      assert.equal(update.originalAttemptId, original.runtimeAttempt.id);
      assert.equal(update.grantsCompatibility, false); assert.equal(update.grantsAcceptance, false);
      counts.completeUpdates++;
      for (const p of Object.values(impact.sources)) packet(p);
    }
    assert.equal(receipt.grantsAcceptance, false); assert.equal(receipt.grantsPermissions, false);
    counts.receipts++;
  }
  const allBoundaries = records('goal-task-constraint-boundary-v1');
  assert.deepEqual(new Set(capture.constraintBoundaries.map((p: any) => p.ref)),
    new Set(allBoundaries.map(r => r.value.id)));
  for (const { owner, value: boundary } of allBoundaries) {
    sealed(boundary, boundary.protocol, owner);
    assert.equal(boundary.protocol, 'goal-task-constraint-boundary-v1');
    const task = get('subagent-task', boundary.taskId, owner);
    assert.equal(digest(boundary.originalTask), boundary.originalTaskSha256);
    assert.deepEqual(assignment(boundary.originalTask), assignment(task));
    assert.equal(boundary.originalGoalHash, task.goalBinding.contractHash);
    assert.equal(boundary.currentGoalHash, get('agent-goal', boundary.goalId, owner).contractHash);
    assert.deepEqual(boundary.currentContract, get('goal-contract', boundary.currentContract.id, owner));
    assert.deepEqual(boundary.mainProject, get('project', task.projectId, owner));
    assert.deepEqual(boundary.privateProject, get('project', task.id, owner));
    assert.equal(boundary.boundary.attemptId, task.runtimeAttempt.id);
    for (const p of boundary.updates) {
      const update = get('goal-task-constraint-update-v1', p.ref, owner);
      assert.equal(update.sha256, p.sha256); assert.deepEqual(update.completeCurrentContract, boundary.currentContract);
    }
    for (const p of Object.values(boundary.sources)) packet(p);
    const contract = JSON.parse(boundary.mainContractText);
    // The fixture is intentionally concrete: rules produces hit; animation
    // and audio consume it; opaque swatch has no executable imports or event.
    assert.equal(contract.modules.rules.path, 'gameplay/rules.js');
    assert.equal(contract.events.hit.producer.path, contract.modules.rules.path);
    assert.deepEqual(contract.events.hit.consumers.map((c: any) => c.path).sort(),
      ['runtime/animation.js', 'runtime/audio.js']);
    if (boundary.state === 'acknowledged') {
      assert.equal(task.role.id, 'assets'); assert.deepEqual(task.writePaths, ['assets/swatch.png']);
      assert.deepEqual(task.dependsOn, []); assert.deepEqual(boundary.reasons, []);
      assert(!boundary.sources.branch.files.some((f: any) =>
        !boundary.sources.baseline.files.some((b: any) => b.path === f.path && b.sha256 === f.sha256)));
      if (boundary.boundary.kind === 'main-verification')
        assert.equal(boundary.boundary.runId, task.verifiedRunId);
      counts.acknowledged++;
    } else {
      assert.equal(boundary.state, 'invalidated'); assert.equal(task.role.id, 'gameplay');
      assert.equal(task.status, 'stale'); assert(boundary.reasons.length);
      assert.equal(versions.get('gameplay/rules.js:' +
        boundary.sources.branch.snapshot.files.find((f: any) => f.path === 'gameplay/rules.js').sha256)!
        .toString(), 'export const damage=2;\n');
      counts.invalidated++;
    }
    assert.equal(boundary.filesApplied, false); assert.equal(boundary.grantsAcceptance, false);
    assert.equal(boundary.modelReadAllConstraints, false); assert.equal(boundary.grantsPermissions, false);
    counts.boundaries++;
  }
  for (const { owner, value: migration } of records('game-contract-migration-v1')) {
    const { id, sha256, ...body } = migration;
    assert.equal(digest(body), sha256);
    const t = migration.originalTask;
    const migrationIdentity = {
      id: t.id, agentId: t.agentId, projectId: t.projectId, sessionId: t.sessionId,
      parentRunId: t.parentRunId, goalBinding: t.goalBinding, sourceBinding: t.sourceBinding,
      role: t.role, objective: t.objective, acceptance: t.acceptance, writePaths: t.writePaths,
      dependsOn: t.dependsOn, baseSha256: t.baseSha256, contextPackage: t.contextPackage,
      upstreamDeliveries: t.upstreamDeliveries, consumedDependencies: t.consumedDependencies,
      dependencyPreparation: t.dependencyPreparation,
    };
    assert.equal(id, digest([migration.protocol, owner, migrationIdentity,
      migration.currentContract.sha256, migration.currentGoal.contractHash,
      ...(migration.observationSourceSha256 ? [{ observationSourceSha256: migration.observationSourceSha256 }] : [])]));
    if (migration.observationSourceSha256) assert.equal(migration.observationSourceSha256, migration.comparedMain.sha256);
    const receipt = records('goal-user-amendment-v1').find(r => r.owner === owner &&
      r.value.originalGoal.contractHash === migration.originalGoal.contractHash)!.value;
    assert.deepEqual(migration.originalGoal, receipt.originalGoal);
    assert.equal(digest(migration.originalGoal), migration.originalGoalSha256);
    assert.deepEqual(migration.userGoalContract, receipt.originalContract);
    const boundary = get('goal-task-constraint-boundary-v1', migration.goalConstraintBoundary.ref, owner);
    assert.equal(boundary.sha256, migration.goalConstraintBoundary.sha256);
    assert.equal(boundary.currentGoalHash, migration.currentGoal.contractHash);
    assert.equal(migration.grantsAcceptance, false); counts.migrations++;
  }
  assert(counts.acknowledged >= 2 && counts.invalidated >= 1);
  assert.equal(capture.workerCompatibilityGranted, true);
  const art = records('subagent-task').find(r => r.value.role.id === 'assets')!.value;
  assert.equal(art.status, 'merged'); assert.equal(art.changes.length, 1);
  const change = art.changes[0];
  assert.equal(hash(await readFile(join(get('project', art.projectId, art.ownerId).root, change.path))), change.after);
  assert.deepEqual(db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(), rows);
} finally { db.close(); }
const auditor = await readFile(import.meta.filename);
const report = {
  protocol: 'free-scoped-native-boundary-audit-v1', counts,
  auditor: { path: 'scripts/audit-scoped-goal-boundary-native.mts', sha256: hash(auditor) },
  input: { path: join(root, 'capture.private.json'), sha256: hash(captureBytes) },
  coverage: 'unchanged original assignments, complete normative updates, actual original/final source bytes, stopped stale mutation, independent native worker and Main CAS integration',
  workerCompatibilityGranted: true, paidRequests: 0, grantsAcceptance: false,
  nativeMainSDKAutonomyProven: false, wholeGameFidelityProven: false,
};
await writeFile(output, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
console.log(JSON.stringify({ report: output, counts }));
