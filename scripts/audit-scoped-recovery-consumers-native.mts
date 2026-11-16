import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, realpath, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// This auditor deliberately imports no production reader, schema, Store or
// Agent. Every database, including deliberately corrupted copies, is read-only.
const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => hash(JSON.stringify(v));
const sorted = (v: any): any => Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted(v[k])])) : v;
const stable = (v: unknown) => digest(sorted(v));
const [input, output, ...extra] = process.argv.slice(2);
assert(input && output && !extra.length, 'usage: audit-scoped-recovery-consumers-native.mts <capture> <report.json>');
const root = await realpath(input), workspace = resolve(import.meta.dirname, '..');
assert(root.startsWith('/private/tmp/lm-scoped-recovery-'));
const capture = JSON.parse(await readFile(join(root, 'capture.private.json'), 'utf8'));
const names = await readdir(root), migrationScenario = names.includes('migration.private.json');
const observed = JSON.parse(await readFile(join(root,
  migrationScenario ? 'migration.private.json' : 'consumption.private.json'), 'utf8'));
assert.equal(capture.protocol, 'free-scoped-recovery-native-capture-v1');
assert.equal(capture.dataDir, root); assert.equal(capture.database, join(root, 'local.sqlite'));
for (const value of [capture, observed]) {
  assert.equal(value.paidRequests, 0); assert.equal(value.grantsAcceptance, false);
}
const counts = { identities: 0, attempts: 0, recoveryEdges: 0, originalStops: 0, checkpoints: 0,
  checkpointReferences: 0,
  completeSpecifications: 0, unchangedRawRecords: 0, completeNormativeVersions: 0,
  sourceVersions: 0, dependencyConsumptions: 0, actualUpstreamDeliveries: 0,
  originalMigrations: 0, historicalBoundaries: 0, distinctCurrentBoundaries: 0,
  faultCopies: 0, rehashedFaultCopies: 0 };
for (const identity of capture.identities) {
  const bytes = await readFile(join(workspace, identity.path));
  assert.equal(bytes.length, identity.bytes); assert.equal(hash(bytes), identity.sha256, identity.path);
  counts.identities++;
}
const db = new DatabaseSync(capture.database, { readOnly: true });
try {
  const rows = db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all() as any[];
  const get = (kind: string, id: string) => {
    const row = rows.find(r => r.kind === kind && r.id === id && r.owner === 'owner');
    assert(row, kind + ':' + id); return JSON.parse(row.data);
  };
  const values = (kind: string) => rows.filter(r => r.kind === kind && r.owner === 'owner')
    .map(r => JSON.parse(r.data));
  const plainSeal = (v: any) => {
    const { id: _, sha256, ...body } = v; assert.equal(digest(body), sha256); return body;
  };
  const assignment = (t: any) => ({
    id: t.id, agentId: t.agentId, projectId: t.projectId, sessionId: t.sessionId,
    parentRunId: t.parentRunId, orchestrationId: t.orchestrationId, baselineRoot: t.baselineRoot,
    goalBinding: t.goalBinding, sourceBinding: t.sourceBinding, contextPackage: t.contextPackage,
    baseSha256: t.baseSha256, role: t.role, objective: t.objective, acceptance: t.acceptance,
    writePaths: t.writePaths, dependsOn: t.dependsOn, upstreamDeliveries: t.upstreamDeliveries,
    consumedDependencies: t.consumedDependencies, dependencyPreparation: t.dependencyPreparation,
    stopConditions: t.stopConditions, assetHandoffProtocol: t.assetHandoffProtocol,
    assetHandoffRequirement: t.assetHandoffRequirement,
  });
  const task = get('subagent-task', observed.third.id);
  assert.deepEqual(assignment(task), assignment(observed.original));
  assert.deepEqual(assignment(task), assignment(observed.third));
  assert.equal(task.runtimeAttempt.number, 3);
  assert.deepEqual(task.runtimeAttempt, observed.third.runtimeAttempt);
  const contracts = values('goal-contract').filter(v => v.goalId === task.goalBinding.goalId)
    .sort((a, b) => a.version - b.version);
  assert.equal(contracts.length, migrationScenario ? 2 : 1);
  for (const [index, contract] of contracts.entries()) {
    const { sha256, ...body } = contract; assert.equal(digest(body), sha256);
    assert.equal(contract.objective, contracts[0].objective);
    assert.equal(contract.id, task.goalBinding.goalId + ':v' + (index + 1));
    if (index) {
      assert.equal(contract.previousHash, contracts[index - 1].sha256);
      assert.deepEqual(contract.userConstraints.slice(0, -1), contracts[index - 1].userConstraints);
      const receipt = values('goal-user-amendment-v1').find(r => r.currentContract.sha256 === sha256);
      assert(receipt); plainSeal(receipt);
      assert.equal(receipt.request.scope.kind, 'local');
      assert.deepEqual(receipt.request.scope.moduleIds, ['rules']);
      assert.deepEqual(receipt.currentContract, contract);
      assert.equal(contract.userConstraints.at(-1).sourceMessageId, receipt.request.messageId);
    }
    counts.completeNormativeVersions++;
  }
  assert.equal(task.goalBinding.contractHash, contracts[0].sha256);
  const goal = get('agent-goal', task.goalBinding.goalId);
  assert.equal(goal.contractHash, contracts.at(-1).sha256); assert.equal(goal.completion, undefined);
  const specification = get('subagent-task-context-v1', task.contextPackage.ref);
  plainSeal(specification); assert.equal(specification.id, specification.sha256);
  assert.equal(specification.sha256, task.contextPackage.sha256);
  assert.equal(specification.binding.taskId, task.id);
  assert.equal(specification.binding.sourceSha256, task.baseSha256);
  assert.deepEqual(specification.binding.goalBinding, task.goalBinding);
  assert.equal(specification.fields.find((f: any) => f.id === 'objective').text, contracts[0].objective);
  for (const field of specification.fields) assert.equal(hash(field.text), field.sha256);
  assert.equal(specification.grantsAcceptance, false); counts.completeSpecifications++;
  for (const raw of observed.originalRaw ?? []) {
    const actual = rows.find(r => r.kind === raw.kind && r.id === raw.id && r.owner === raw.owner);
    assert(actual); assert.deepEqual({ ...actual }, raw); counts.unchangedRawRecords++;
  }
  const attempts = values('subagent-execution-attempt').filter(a => a.taskId === task.id)
    .sort((a, b) => a.attempt.number - b.attempt.number);
  assert.equal(attempts.length, 3);
  for (const [index, attempt] of attempts.entries()) {
    const { sha256, ...body } = attempt; assert.equal(digest(body), sha256);
    assert.equal(attempt.id, attempt.attempt.id); assert.equal(attempt.attempt.number, index + 1);
    assert.deepEqual(attempt.goalBinding, task.goalBinding); counts.attempts++;
  }
  const transcript = (checkpoint: any) => {
    const manifest = get('subagent-memory-transcript', checkpoint.transcript.ref);
    const { id, sha256, ...body } = manifest;
    assert.equal(stable(body), id); assert.equal(stable({ ...body, id }), sha256);
    const bytes = Buffer.concat(manifest.chunks.map((ref: string) => {
      const chunk = get('subagent-memory-chunk', ref), { id, sha256, ...body } = chunk;
      assert.equal(stable(body), id); assert.equal(stable({ ...body, id }), sha256);
      const bytes = Buffer.from(chunk.base64, 'base64');
      assert.equal(bytes.length, chunk.bytes); assert.equal(hash(bytes), chunk.rawSha256); return bytes;
    }));
    assert.equal(bytes.length, manifest.bytes); assert.equal(hash(bytes), manifest.rawSha256);
    assert.equal(hash(bytes), checkpoint.transcript.sha256); return bytes;
  };
  const checkpointIds = new Set<string>();
  const checkpoint = (id: string) => {
    const record = get('subagent-memory-checkpoint', id), { id: _, sha256, ...body } = record;
    assert.equal(stable(body), sha256); assert.equal(record.id, sha256);
    assert.equal(stable(record.binding), record.bindingSha256); transcript(record);
    checkpointIds.add(id); counts.checkpoints = checkpointIds.size; counts.checkpointReferences++;
    return record;
  };
  const edges = values('subagent-recovery-lineage-v1').filter(e => e.taskId === task.id)
    .sort((a, b) => a.attempt.attempt.number - b.attempt.attempt.number);
  assert.equal(edges.length, 2);
  const firstCancellation = get('subagent-cancellation', task.id);
  const { sha256: firstSha, ...firstBody } = firstCancellation;
  assert.equal(digest(firstBody), firstSha); assert.equal(firstCancellation.cancellation.origin, 'host');
  for (const [index, edge] of edges.entries()) {
    plainSeal(edge); assert.equal(edge.id, digest(['subagent-recovery-lineage-v1', 'owner', edge.attempt.id]));
    assert.equal(edge.previousTaskSha256, digest(edge.previousTask));
    assert.deepEqual(assignment(edge.previousTask), assignment(task));
    assert.equal(edge.previousTask.status, 'interrupted');
    assert.deepEqual(edge.previousAttempt, attempts[index]); assert.deepEqual(edge.attempt, attempts[index + 1]);
    assert.equal(edge.attempt.attempt.previousAttemptId, edge.previousAttempt.id);
    const stop = get('subagent-attempt-stop', edge.previousTask.interruptionRef);
    const { sha256, ...stopBody } = stop; assert.equal(digest(stopBody), sha256);
    assert.deepEqual(stop, edge.previousStop); assert.equal(stop.cancellation.origin, 'host');
    assert.equal(stop.cancellation.code, 'SERVICE_SHUTDOWN'); counts.originalStops++;
    assert.deepEqual(edge.previousTask.cancellation, firstCancellation.cancellation);
    const from = checkpoint(edge.restoredCheckpoint.ref), starting = checkpoint(edge.startingCheckpoint.ref);
    assert.equal(from.sha256, edge.restoredCheckpoint.sha256);
    assert.equal(starting.sha256, edge.startingCheckpoint.sha256);
    assert.equal(starting.previousCheckpointId, from.id); assert.equal(starting.revision, from.revision + 1);
    assert.equal(from.boundary.attemptId, edge.previousAttempt.id);
    assert.equal(starting.boundary.attemptId, edge.attempt.id);
    assert.equal(edge.attempt.attempt.resumedFrom, from.id);
    assert.deepEqual(transcript(starting), transcript(from));
    const { hostProgress: _a, ...fromState } = from.state, { hostProgress: _b, ...startingState } = starting.state;
    assert.deepEqual(startingState, fromState);
    for (const [snapshot, sourceRoot] of [[edge.baseline, task.baselineRoot],
      [edge.main, get('project', task.projectId).root], [edge.branch, get('project', task.id).root]]) {
      assert.equal(digest(snapshot.files), snapshot.sha256);
      assert.equal(snapshot.totalBytes, snapshot.files.reduce((n: number, f: any) => n + f.bytes, 0));
      for (const file of snapshot.files) {
        const bytes = await readFile(join(sourceRoot, file.path));
        assert.equal(bytes.length, file.bytes); assert.equal(hash(bytes), file.sha256); counts.sourceVersions++;
      }
    }
    for (const key of ['replayedTools', 'copiedAcknowledgement', 'grantsPermissions', 'grantsAcceptance'])
      assert.equal(edge[key], false);
    assert.equal(Boolean(edge.constraintBoundary), migrationScenario); counts.recoveryEdges++;
  }
  if (observed.consumption) {
    const consumption = get('subagent-consumed-dependencies-v1', task.consumedDependencies.ref);
    plainSeal(consumption); assert.deepEqual(consumption, observed.consumption);
    assert.equal(consumption.sha256, task.consumedDependencies.sha256);
    assert.equal(consumption.baselineSha256, task.baseSha256);
    assert.equal(consumption.verification, 'actual-private-snapshot');
    const field = specification.fields.find((f: any) => f.id === 'consumed-dependencies');
    assert.equal(field.text, JSON.stringify(consumption));
    const upstream = get('subagent-task', observed.upstream.id);
    const delivery = get('subagent-integrated-delivery-v1', upstream.integratedDelivery.ref);
    plainSeal(delivery); assert.deepEqual(delivery, observed.upstreamDelivery);
    assert.deepEqual(consumption.deliveries, [delivery]); assert.deepEqual(task.dependsOn, [upstream.id]);
    assert.equal(upstream.status, 'merged'); assert.equal(delivery.attemptId, upstream.runtimeAttempt.id);
    const point = get('shared-checkpoint', delivery.checkpointId); assert.equal(point.status, 'applied');
    for (const file of delivery.files) {
      const bytes = await readFile(join(get('project', task.id).root, file.path));
      assert.equal(hash(bytes), file.sha256); assert.equal(bytes.length, file.bytes);
      assert(point.files.some((v: any) => v.path === file.path && v.afterSha256 === file.sha256));
    }
    counts.dependencyConsumptions++; counts.actualUpstreamDeliveries++;
  }
  if (migrationScenario) {
    const migration = get('game-contract-migration-v1', observed.pointer.ref); plainSeal(migration);
    assert.deepEqual(migration, observed.migration); assert.equal(migration.sha256, observed.pointer.sha256);
    assert.equal(migration.currentContract.sha256, observed.pointer.currentContractSha256);
    assert.equal(values('game-contract-migration-v1').length, 1);
    const raw = rows.find(r => r.kind === 'game-contract-migration-v1' && r.id === migration.id)!;
    assert.equal(raw.data, observed.raw.data); counts.unchangedRawRecords++; counts.originalMigrations++;
    const boundary = get('goal-task-constraint-boundary-v1', migration.goalConstraintBoundary.ref);
    plainSeal(boundary); assert.deepEqual(boundary, observed.boundary);
    assert.equal(boundary.sha256, migration.goalConstraintBoundary.sha256);
    assert.equal(boundary.boundary.attemptId, attempts[0].id);
    assert.deepEqual(migration.originalAttempt, attempts[0]); counts.historicalBoundaries++;
    const current = values('goal-task-constraint-boundary-v1').find(b =>
      b.taskId === task.id && b.boundary.attemptId === attempts[2].id && b.boundary.kind === 'worker-safe-boundary');
    assert(current); plainSeal(current); assert.notEqual(current.id, boundary.id);
    assert.equal(current.currentGoalHash, boundary.currentGoalHash); counts.distinctCurrentBoundaries++;
  } else {
    assert.deepEqual(observed.faultChecks, ['missing-first-edge', 'missing-last-edge', 'repaired-root', 'repaired-stop']);
    for (const name of observed.faultChecks) {
      const fault = new DatabaseSync(join(root, name + '.sqlite'), { readOnly: true });
      try {
        const edge = edges[name === 'missing-first-edge' ? 0 : 1];
        const row = fault.prepare('SELECT data FROM records WHERE kind=? AND id=?')
          .get('subagent-recovery-lineage-v1', edge.id) as { data: string } | undefined;
        if (name.startsWith('missing')) assert.equal(row, undefined);
        else {
          assert(row); const altered = JSON.parse(row.data); plainSeal(altered);
          if (name === 'repaired-root') {
            assert.equal(altered.previousTaskSha256, digest(altered.previousTask));
            assert.notEqual(altered.previousTask.baselineRoot, task.baselineRoot);
          } else {
            assert.equal(altered.previousStop.cancellation.origin, 'user');
            assert.equal(edge.previousStop.cancellation.origin, 'host');
          }
          counts.rehashedFaultCopies++;
        }
        counts.faultCopies++;
      } finally { fault.close(); }
    }
  }
  assert.deepEqual(db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(), rows);
  await writeFile(resolve(output), JSON.stringify({
    protocol: 'independent-recovery-consumers-native-audit-v1', capture: root, databaseReadOnly: true,
    completeDatabaseRowsUnchanged: true, counts, paidRequests: 0, grantsAcceptance: false,
    scope: migrationScenario ? 'original pinned migration and distinct recovered constraint boundary' :
      observed.consumption ? 'actual integrated dependency consumer across repeated host/store recovery' :
        'complete original specification and public/internal assignment recovery identity',
    unproven: ['autonomous Main/Child combined decisions', 'media generation', 'complete game fidelity'],
  }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ ok: true, counts, report: resolve(output) }));
} finally { db.close(); }
