import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Independent evidence audit: no Agent/Store/authentication/schema imports and
// a physically read-only database. It cannot resume, repair or acknowledge work.
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const digest = (value: unknown) => hash(JSON.stringify(value));
const sorted = (value: any): any => Array.isArray(value) ? value.map(sorted) :
  value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;
const stable = (value: unknown) => digest(sorted(value));
const [requested, output, ...extra] = process.argv.slice(2);
assert(requested && output && !extra.length,
  'usage: audit-scoped-recovery-native.mts <retained-capture-directory> <report.json>');
const root = await realpath(requested), workspace = resolve(import.meta.dirname, '..');
assert(root.startsWith('/private/tmp/lm-scoped-recovery-'));
const capture = JSON.parse(await readFile(join(root, 'capture.private.json'), 'utf8'));
const observations = JSON.parse(await readFile(join(root, 'observations.private.json'), 'utf8'));
assert.equal(capture.protocol, 'free-scoped-recovery-native-capture-v1');
assert.equal(capture.database, join(root, 'local.sqlite'));
assert.equal(capture.dataDir, root); assert.equal(capture.paidRequests, 0);
assert.equal(capture.grantsAcceptance, false);
const counts = { identities: 0, unchangedRawRecords: 0, contracts: 0, userReceipts: 0,
  attempts: 0, hostStops: 0, recoveryEdges: 0, checkpoints: 0, transcriptManifests: 0,
  transcriptChunks: 0, constraintBoundaries: 0, sourcePackets: 0, physicalFiles: 0,
  sourceVersions: 0, completeConstraints: 0, faultRefusals: 0, integratedDeliveries: 0 };
for (const identity of capture.identities) {
  const bytes = await readFile(join(workspace, identity.path));
  assert.equal(bytes.length, identity.bytes, identity.path);
  assert.equal(hash(bytes), identity.sha256, identity.path); counts.identities++;
}
const db = new DatabaseSync(capture.database, { readOnly: true });
try {
  const rows = db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all() as any[];
  const get = (kind: string, id: string, owner = 'owner') => {
    const row = rows.find(row => row.kind === kind && row.id === id && row.owner === owner);
    assert(row, kind + ':' + id); return JSON.parse(row.data);
  };
  const values = (kind: string) => rows.filter(row => row.kind === kind).map(row => JSON.parse(row.data));
  const assignment = (task: any) => ({
    id: task.id, agentId: task.agentId, projectId: task.projectId, sessionId: task.sessionId,
    parentRunId: task.parentRunId, orchestrationId: task.orchestrationId, baselineRoot: task.baselineRoot,
    goalBinding: task.goalBinding, sourceBinding: task.sourceBinding, contextPackage: task.contextPackage,
    baseSha256: task.baseSha256, role: task.role, objective: task.objective, acceptance: task.acceptance,
    writePaths: task.writePaths, dependsOn: task.dependsOn, upstreamDeliveries: task.upstreamDeliveries,
    consumedDependencies: task.consumedDependencies, dependencyPreparation: task.dependencyPreparation,
    stopConditions: task.stopConditions, assetHandoffProtocol: task.assetHandoffProtocol,
    assetHandoffRequirement: task.assetHandoffRequirement,
  });
  for (const preserved of observations.preserved) {
    const row = rows.find(row => row.kind === preserved.kind && row.id === preserved.id &&
      row.owner === preserved.owner);
    assert(row);
    assert.deepEqual({ ...row }, preserved); counts.unchangedRawRecords++;
  }
  const task = get('subagent-task', observations.third.id);
  const { ownerId: internalOwner, baselineRoot: internalBaseline, branchProjectId: internalBranch, ...publicTask } = task;
  assert.equal(internalOwner, 'owner');
  assert.equal(internalBaseline, observations.original.baselineRoot);
  assert.equal(internalBranch, task.id);
  assert.deepEqual(publicTask, observations.merged); assert.equal(task.status, 'merged');
  assert.deepEqual(assignment(task), assignment(observations.original));
  assert.equal(task.runtimeAttempt.number, 3);
  const contracts = values('goal-contract').filter(c => c.goalId === task.goalBinding.goalId)
    .sort((a, b) => a.version - b.version);
  assert.equal(contracts.length, 3);
  for (const [index, contract] of contracts.entries()) {
    const { sha256, ...body } = contract; assert.equal(digest(body), sha256);
    assert.equal(contract.id, task.goalBinding.goalId + ':v' + (index + 1));
    assert.equal(contract.version, index + 1);
    assert.equal(contract.objective, contracts[0].objective);
    if (index) {
      assert.equal(contract.previousHash, contracts[index - 1].sha256);
      assert.deepEqual(contract.userConstraints.slice(0, -1), contracts[index - 1].userConstraints);
      const receipt = values('goal-user-amendment-v1').find(r => r.currentContract.sha256 === sha256);
      assert(receipt);
      const { id: _, sha256: receiptSha, ...receiptBody } = receipt;
      assert.equal(digest(receiptBody), receiptSha);
      assert.deepEqual(receipt.currentContract, contract);
      assert.equal(receipt.request.scope.kind, 'local');
      assert.deepEqual(receipt.request.scope.moduleIds, ['rules']);
      assert.equal(receipt.request.messageId, contract.userConstraints.at(-1).sourceMessageId);
      assert.equal(receipt.id, digest(['goal-user-amendment-v1', 'owner', task.goalBinding.goalId, receipt.request.messageId]));
      const pointer = receipt.taskUpdates.find((update: any) => update.taskId === task.id);
      assert(pointer);
      const update = get('goal-task-constraint-update-v1', pointer.ref);
      const { id: updateId, sha256: updateSha, ...updateBody } = update;
      assert.equal(digest(updateBody), updateSha);
      assert.equal(updateId, digest(['goal-task-constraint-update-v1', 'owner', updateSha]));
      assert.equal(updateSha, pointer.sha256);
      assert.deepEqual(update.completeCurrentContract, contract);
      assert.equal(update.originalAttemptId, receipt.tasks.find((t: any) => t.taskId === task.id).originalTask.runtimeAttempt.id);
      assert.equal(update.grantsCompatibility, false);
      counts.userReceipts++;
    }
    counts.contracts++;
  }
  assert.equal(contracts[0].sha256, task.goalBinding.contractHash);
  const specification = get('subagent-task-context-v1', task.contextPackage.ref);
  const { id: specificationId, sha256: specificationSha, ...specificationBody } = specification;
  assert.equal(digest(specificationBody), specificationSha);
  assert.equal(specificationId, task.contextPackage.ref);
  assert.equal(specificationSha, task.contextPackage.sha256);
  assert.deepEqual(specification.binding.goalBinding, task.goalBinding);
  assert.equal(specification.binding.taskId, task.id);
  assert.equal(specification.binding.sourceSha256, task.baseSha256);
  for (const field of specification.fields) assert.equal(hash(field.text), field.sha256);
  assert.equal(specification.fields.find((f: any) => f.id === 'objective').text, contracts[0].objective);
  assert.equal(hash(specification.fields.find((f: any) => f.id === 'contract').text), task.sourceBinding.contractSha256);
  assert.equal(contracts[2].userConstraints.at(-1).text, observations.lateConstraint);
  assert.equal(observations.page.text + observations.tail.text, observations.lateConstraint);
  assert.equal(observations.page.updateRef, observations.tail.updateRef);
  assert.equal(observations.tail.complete, true); counts.completeConstraints = contracts[2].userConstraints.length;
  const goal = get('agent-goal', task.goalBinding.goalId);
  assert.equal(goal.contractHash, contracts[2].sha256); assert.equal(goal.completion, undefined);
  const physical = new Map<string, Set<string>>();
  for (const projectRoot of [get('project', task.projectId).root, get('project', task.id).root, task.baselineRoot]) {
    const snapshots = values('goal-task-constraint-boundary-v1').flatMap(b =>
      Object.values(b.sources).map((packet: any) => packet.snapshot));
    const paths = new Set<string>(snapshots.flatMap((s: any) => s.files.map((f: any) => f.path)));
    for (const path of paths) {
      const bytes = await readFile(join(projectRoot, path));
      const key = path + ':' + hash(bytes);
      if (!physical.has(key)) physical.set(key, new Set());
      physical.get(key)!.add(projectRoot); counts.physicalFiles++;
    }
  }
  for (const boundary of values('goal-task-constraint-boundary-v1')) {
    const { id, sha256, ...body } = boundary;
    assert.equal(digest(body), sha256);
    assert.equal(id, digest(['goal-task-constraint-boundary-v1', 'owner', sha256]));
    assert.deepEqual(assignment(boundary.originalTask), assignment(task));
    assert.equal(boundary.originalGoalHash, contracts[0].sha256);
    assert.equal(boundary.currentGoalHash, contracts[boundary.currentContract.version - 1].sha256);
    assert.equal(boundary.modelReadAllConstraints, false);
    assert.equal(boundary.grantsAcceptance, false);
    for (const packet of Object.values(boundary.sources) as any[]) {
      assert.equal(packet.protocol, 'game-contract-source-packet-v1');
      assert.equal(digest(packet.snapshot.files), packet.snapshot.sha256);
      for (const file of packet.snapshot.files) {
        assert(physical.has(file.path + ':' + file.sha256), file.path); counts.sourceVersions++;
      }
      for (const file of packet.files) {
        assert.equal(hash(file.text), file.sha256);
        assert.equal(Buffer.byteLength(file.text), file.bytes);
        assert(packet.snapshot.files.some((f: any) => f.path === file.path && f.sha256 === file.sha256));
      }
      counts.sourcePackets++;
    }
    counts.constraintBoundaries++;
  }
  const transcript = (checkpoint: any) => {
    const manifest = get('subagent-memory-transcript', checkpoint.transcript.ref);
    const { id, sha256, ...body } = manifest;
    assert.equal(stable(body), id); assert.equal(stable({ ...body, id }), sha256);
    const chunks = manifest.chunks.map((ref: string) => {
      const chunk = get('subagent-memory-chunk', ref);
      const { id, sha256, ...body } = chunk;
      assert.equal(stable(body), id); assert.equal(stable({ ...body, id }), sha256);
      assert.equal(id, ref);
      const bytes = Buffer.from(chunk.base64, 'base64');
      assert.equal(bytes.length, chunk.bytes); assert.equal(hash(bytes), chunk.rawSha256);
      return bytes;
    });
    const bytes = Buffer.concat(chunks);
    assert.equal(bytes.length, manifest.bytes); assert.equal(hash(bytes), manifest.rawSha256);
    assert.equal(hash(bytes), checkpoint.transcript.sha256);
    return { bytes, messages: JSON.parse(bytes.toString('utf8')) };
  };
  for (const checkpoint of values('subagent-memory-checkpoint')) {
    const { id, sha256, ...body } = checkpoint;
    assert.equal(stable(body), sha256); assert.equal(id, sha256);
    assert.equal(stable(checkpoint.binding), checkpoint.bindingSha256);
    assert.equal(checkpoint.binding.taskId, task.id);
    assert.deepEqual(checkpoint.binding.goalBinding, task.goalBinding);
    transcript(checkpoint); counts.checkpoints++;
  }
  counts.transcriptManifests = values('subagent-memory-transcript').length;
  counts.transcriptChunks = values('subagent-memory-chunk').length;
  const attempts = values('subagent-execution-attempt').sort((a, b) => a.attempt.number - b.attempt.number);
  assert.equal(attempts.length, 3);
  for (const attempt of attempts) {
    const { sha256, ...body } = attempt; assert.equal(digest(body), sha256);
    assert.equal(attempt.id, attempt.attempt.id); assert.equal(attempt.taskId, task.id);
    assert.deepEqual(attempt.goalBinding, task.goalBinding); counts.attempts++;
  }
  for (const edge of values('subagent-recovery-lineage-v1')) {
    const { id, sha256, ...body } = edge;
    assert.equal(digest(body), sha256);
    assert.equal(id, digest(['subagent-recovery-lineage-v1', 'owner', edge.attempt.id]));
    assert.equal(digest(edge.previousTask), edge.previousTaskSha256);
    assert.equal(edge.previousTask.status, 'interrupted');
    assert.deepEqual(assignment(edge.previousTask), assignment(task));
    assert.deepEqual(edge.attempt, get('subagent-execution-attempt', edge.attempt.id));
    assert.deepEqual(edge.previousAttempt, get('subagent-execution-attempt', edge.previousAttempt.id));
    assert.equal(edge.attempt.attempt.previousAttemptId, edge.previousAttempt.id);
    assert.equal(edge.attempt.attempt.number, edge.previousAttempt.attempt.number + 1);
    const stop = get('subagent-attempt-stop', edge.previousTask.interruptionRef);
    assert.deepEqual(edge.previousStop, stop);
    const { sha256: stopSha, ...stopBody } = stop; assert.equal(digest(stopBody), stopSha);
    assert.equal(stop.cancellation.origin, 'host'); assert.equal(stop.cancellation.code, 'SERVICE_SHUTDOWN');
    assert.equal(stop.attemptId, edge.previousAttempt.id); counts.hostStops++;
    const from = get('subagent-memory-checkpoint', edge.restoredCheckpoint.ref);
    const starting = get('subagent-memory-checkpoint', edge.startingCheckpoint.ref);
    assert.equal(edge.attempt.attempt.resumedFrom, from.id);
    assert.equal(starting.previousCheckpointId, from.id); assert.equal(starting.revision, from.revision + 1);
    assert.equal(starting.boundary.attemptId, edge.attempt.id);
    assert.equal(from.boundary.attemptId, edge.previousAttempt.id);
    assert.deepEqual(starting.transcript, from.transcript);
    assert.deepEqual(transcript(starting).bytes, transcript(from).bytes);
    const boundary = get('goal-task-constraint-boundary-v1', edge.constraintBoundary.ref);
    assert.equal(boundary.sha256, edge.constraintBoundary.sha256);
    assert.equal(boundary.boundary.kind, 'host-recovery-preparation');
    assert.equal(boundary.boundary.attemptId, edge.previousAttempt.id);
    assert.equal(boundary.boundary.runId, edge.mainRun.id);
    assert.deepEqual(boundary.currentContract, contracts[edge.currentGoal.contractVersion - 1]);
    assert.equal(edge.replayedTools, false); assert.equal(edge.copiedAcknowledgement, false);
    assert.equal(edge.grantsPermissions, false); assert.equal(edge.grantsAcceptance, false);
    counts.recoveryEdges++;
  }
  assert.equal(counts.recoveryEdges, 2);
  assert.notEqual(observations.newBoundary.id, observations.acknowledged.id);
  assert.equal(observations.newBoundary.boundary.attemptId, attempts[1].id);
  assert.equal(observations.newer.checkpoint.boundary.attemptId, attempts[1].id);
  assert.notEqual(observations.oldMemory.checkpointId, observations.newer.checkpoint.id);
  const delivery = get('subagent-integrated-delivery-v1', task.integratedDelivery.ref);
  assert.equal(delivery.attemptId, attempts[2].id); assert.equal(delivery.grantsAcceptance, false);
  assert.equal(delivery.files[0].sha256, hash(await readFile(join(get('project', task.projectId).root,
    delivery.files[0].path)))); counts.integratedDeliveries++;
  assert.deepEqual(observations.faultChecks, ['missing-edge', 'repaired-starting-pointer',
    'repaired-normative-objective', 'repaired-original-stop']);
  const latestEdge = values('subagent-recovery-lineage-v1').find(edge => edge.attempt.id === task.runtimeAttempt.id);
  assert(latestEdge);
  for (const name of observations.faultChecks) {
    const fault = new DatabaseSync(join(root, 'fault-' + name + '.sqlite'), { readOnly: true });
    try {
      const row = fault.prepare('SELECT data FROM records WHERE kind=? AND id=?')
        .get('subagent-recovery-lineage-v1', latestEdge.id) as { data: string } | undefined;
      if (name === 'missing-edge') assert.equal(row, undefined);
      else {
        assert(row); const changed = JSON.parse(row.data);
        const { id: _, sha256, ...body } = changed;
        assert.equal(digest(body), sha256, 'corruption was rehashed, not merely a broken checksum');
        assert.equal(changed.attempt.id, latestEdge.attempt.id);
        if (name === 'repaired-starting-pointer') {
          assert.deepEqual(changed.startingCheckpoint, changed.restoredCheckpoint);
          assert.notEqual(changed.startingCheckpoint.ref, latestEdge.startingCheckpoint.ref);
        } else if (name === 'repaired-normative-objective') {
          assert.notEqual(changed.currentGoal.objective, contracts[0].objective);
          assert.equal(changed.currentGoal.contractHash, latestEdge.currentGoal.contractHash);
        } else {
          assert.equal(changed.previousStop.cancellation.origin, 'user');
          const stopRow = fault.prepare('SELECT data FROM records WHERE kind=? AND id=?')
            .get('subagent-attempt-stop', changed.previousTask.interruptionRef) as { data: string };
          assert.equal(JSON.parse(stopRow.data).cancellation.origin, 'host');
        }
      }
    } finally { fault.close(); }
  }
  counts.faultRefusals = observations.faultChecks.length;
  assert.deepEqual(db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(), rows);
  await writeFile(resolve(output), JSON.stringify({
    protocol: 'independent-scoped-recovery-native-audit-v1', capture: root, databaseReadOnly: true,
    completeDatabaseRowsUnchanged: true, counts, paidRequests: 0, grantsAcceptance: false,
    scope: 'actual free Workflow/native Child/service-store recovery and Main verification/CAS integration',
    unproven: ['autonomous model decisions', 'ordinary HTTP/NativeMain/Child combined execution',
      'media generation', 'full gameplay/pixel/continuous motion/full audio/synchronization fidelity'],
  }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ ok: true, counts, report: resolve(output) }));
} finally { db.close(); }
