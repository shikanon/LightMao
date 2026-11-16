import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Independent loopback evidence audit. No LightMao or SDK readers, writes,
// repaired envelopes, model calls, recovery or acceptance are involved.
const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => hash(JSON.stringify(v));
const sorted = (v: any): any => Array.isArray(v) ? v.map(sorted) :
  v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted(v[k])])) : v;
const stable = (v: unknown) => digest(sorted(v));
const text = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => text(p.text ?? p.content)).join('\n') : '';
const [input, output, ...extra] = process.argv.slice(2);
assert(input && output && !extra.length,
  'usage: audit-scoped-child-sdk-native.mts <retained-directory> <report.json>');
const root = await realpath(input), workspace = resolve(import.meta.dirname, '..');
assert(root.startsWith('/private/tmp/lm-scoped-child-sdk-'));
const captureBytes = await readFile(join(root, 'capture.private.json'));
const c = JSON.parse(captureBytes.toString());
assert.equal(c.protocol, 'free-scoped-child-sdk-native-v1');
assert.equal(c.paidRequests, 0); assert.equal(c.grantsAcceptance, false);
assert.equal(c.wholeGameFidelityProven, false); assert.deepEqual(c.errors, []);
const counts = { identities: 0, contracts: 0, genuineMessages: 0, originalTaskFields: 0,
  attempts: 0, recoveryEdges: 0, exactRestoredTranscripts: 0, originalToolReceipts: 0,
  completeConstraintUpdates: 0, authenticatedBoundaries: 0, restoredToolsInActualWire: 0,
  genuineAutomaticEnqueues: 0, authenticatedMainTraceEvents: 0,
  authenticatedChildTraceEvents: 0, exactChildHTTPBodies: 0,
  originalObjectivePagesInActualWire: 0, constraintPagesInActualWire: 0,
  upstreamRequests: 0, gatewayRequests: 0,
  actualMainVerification: 0, actualMainCASIntegration: 0, physicalFiles: 0,
  authenticatedSourcePackets: 0, authenticatedSourceTexts: 0,
  authenticatedNativeWaits: 0, unduplicatedRecoveryAssignments: 0 };
const preparationDurationsMs: number[] = [];
for (const identity of c.identities) {
  const bytes = await readFile(join(workspace, identity.path));
  assert.equal(hash(bytes), identity.sha256, identity.path);
  assert.equal(bytes.length, identity.bytes); counts.identities++;
}
const db = new DatabaseSync(join(root, 'agent', 'local.sqlite'), { readOnly: true });
try {
  const rows = db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all() as any[];
  const values = (kind: string) => rows.filter(r => r.kind === kind && r.owner === c.owner)
    .map(r => JSON.parse(r.data));
  const get = (kind: string, id: string) => {
    const row = rows.find(r => r.kind === kind && r.id === id && r.owner === c.owner);
    assert(row, kind + ':' + id); return JSON.parse(row.data);
  };
  const task = get('subagent-task', c.taskId), goal = get('agent-goal', c.originalGoal.id);
  assert.equal(task.status, 'merged'); assert.equal(task.runtimeAttempt.number, 3);
  assert.equal(goal.objective, c.objective); assert.equal(goal.id, c.originalGoal.id);
  assert.notEqual(goal.status, 'completed'); assert.equal(goal.completion, undefined);
  assert.deepEqual(goal.userConstraints.map((v: any) => v.text), c.constraints);
  const originalKeys = ['id', 'agentId', 'projectId', 'sessionId', 'parentRunId', 'orchestrationId',
    'goalBinding', 'sourceBinding', 'contextPackage', 'baseSha256', 'role', 'objective',
    'acceptance', 'writePaths', 'dependsOn', 'upstreamDeliveries', 'consumedDependencies',
    'dependencyPreparation', 'stopConditions', 'assetHandoffProtocol', 'assetHandoffRequirement'];
  for (const key of originalKeys) {
    assert.deepEqual(task[key], c.original[key], key); counts.originalTaskFields++;
  }
  const contracts = values('goal-contract').filter(v => v.goalId === goal.id).sort((a, b) => a.version - b.version);
  assert.equal(contracts.length, 3);
  for (const [i, contract] of contracts.entries()) {
    const { sha256, ...body } = contract;
    assert.equal(digest(body), sha256); assert.equal(contract.id, goal.id + ':v' + (i + 1));
    assert.equal(contract.objective, c.objective);
    assert.equal(contract.previousHash, contracts[i - 1]?.sha256);
    if (i) assert.deepEqual(contract.userConstraints.slice(0, -1), contracts[i - 1].userConstraints);
    counts.contracts++;
  }
  assert.equal(contracts[0].sha256, task.goalBinding.contractHash);
  assert.equal(contracts.at(-1).sha256, goal.contractHash);
  const session = get('session', c.sessionId);
  const receipts = values('goal-user-amendment-v1').sort((a, b) =>
    a.currentContract.version - b.currentContract.version);
  assert.equal(receipts.length, 2);
  for (const receipt of receipts) {
    const { id, sha256, ...body } = receipt;
    assert.equal(digest(body), sha256);
    assert.equal(id, digest(['goal-user-amendment-v1', c.owner, goal.id, receipt.request.messageId]));
    const message = session.messages.find((v: any) => v.id === receipt.request.messageId);
    assert(message); assert.equal(message.role, 'user');
    assert.equal(message.text, receipt.request.text);
    assert.equal(message.runId, receipt.originalGoal.currentRunId);
    assert.equal(get('run', message.runId).goalId, goal.id);
    assert.equal(digest(receipt.originalGoal), receipt.originalGoalSha256);
    assert.equal(hash(message.text), receipt.request.textSha256);
    assert.equal(receipt.request.scope.kind, 'local');
    assert.deepEqual(receipt.request.scope.moduleIds, ['rules']);
    assert.deepEqual(receipt.originalContract, contracts[receipt.currentContract.version - 2]);
    assert.deepEqual(receipt.currentContract, contracts[receipt.currentContract.version - 1]);
    const impact = receipt.tasks.find((v: any) => v.taskId === task.id);
    assert(impact); assert.equal(impact.classification, 'unaffected-candidate');
    assert.equal(digest(impact.originalTask), impact.originalTaskSha256);
    for (const key of originalKeys) assert.deepEqual(impact.originalTask[key], task[key], key);
    const pointer = receipt.taskUpdates.find((v: any) => v.taskId === task.id);
    assert(pointer);
    const update = get('goal-task-constraint-update-v1', pointer.ref);
    const { id: updateId, sha256: updateSha, ...updateBody } = update;
    assert.equal(digest(updateBody), updateSha);
    assert.equal(updateId, digest(['goal-task-constraint-update-v1', c.owner, updateSha]));
    assert.equal(updateSha, pointer.sha256);
    assert.equal(update.amendmentId, receipt.id);
    assert.equal(update.originalTaskSha256, impact.originalTaskSha256);
    assert.deepEqual(update.originalSpecification, task.contextPackage);
    assert.deepEqual(update.originalGoalBinding, task.goalBinding);
    assert.deepEqual(update.originalSourceBinding, task.sourceBinding);
    assert.equal(update.currentGoalHash, receipt.currentContract.sha256);
    assert.deepEqual(update.completeCurrentContract, receipt.currentContract);
    assert.equal(update.state, 'pending-safe-boundary');
    for (const key of ['grantsPermissions', 'grantsCompatibility', 'grantsAcceptance'])
      assert.equal(update[key], false);
    counts.completeConstraintUpdates++; counts.genuineMessages++;
  }
  const spec = get('subagent-task-context-v1', task.contextPackage.ref);
  const { id: _, sha256: specSha, ...specBody } = spec;
  assert.equal(digest(specBody), specSha); assert.equal(specSha, task.contextPackage.sha256);
  assert.equal(spec.fields.find((f: any) => f.id === 'objective').text, c.objective);
  for (const field of spec.fields) assert.equal(hash(field.text), field.sha256);
  const baseline = get('subagent-base', task.id).snapshot;
  assert.equal(digest(baseline.files), baseline.sha256);
  assert.equal(baseline.sha256, task.baseSha256);
  assert.equal(spec.binding.sourceSha256, baseline.sha256);
  assert((await realpath(task.baselineRoot)).startsWith(root + '/'));
  for (const file of baseline.files) {
    const bytes = await readFile(join(task.baselineRoot, file.path));
    assert.equal(bytes.length, file.bytes); assert.equal(hash(bytes), file.sha256);
    counts.physicalFiles++;
  }
  for (const phase of c.phases) for (const original of phase.originals) {
    assert.deepEqual(get('tool-detail', original.detail.id), original.detail);
    assert.deepEqual(get('tool-payload', original.detail.id), original.payload);
    assert.equal(hash(original.payload.text), original.detail.sha256); counts.originalToolReceipts++;
  }
  const transcript = (checkpoint: any) => {
    const manifest = get('subagent-memory-transcript', checkpoint.transcript.ref);
    const { id, sha256, ...body } = manifest;
    assert.equal(stable(body), id); assert.equal(stable({ ...body, id }), sha256);
    assert.equal(manifest.bindingSha256, checkpoint.bindingSha256);
    assert.equal(manifest.rawSha256, checkpoint.transcript.sha256);
    assert.equal(manifest.bytes, checkpoint.transcript.bytes);
    const bytes = Buffer.concat(manifest.chunks.map((ref: string) => {
      const chunk = get('subagent-memory-chunk', ref), { id, sha256, ...body } = chunk;
      assert.equal(stable(body), id); assert.equal(stable({ ...body, id }), sha256);
      assert.equal(chunk.bindingSha256, checkpoint.bindingSha256);
      const bytes = Buffer.from(chunk.base64, 'base64');
      assert.equal(bytes.toString('base64'), chunk.base64);
      assert.equal(bytes.length, chunk.bytes); assert.equal(hash(bytes), chunk.rawSha256);
      return bytes;
    }));
    assert.equal(bytes.length, checkpoint.transcript.bytes);
    assert.equal(hash(bytes), checkpoint.transcript.sha256); return bytes;
  };
  const attempts = values('subagent-execution-attempt').filter(v => v.taskId === task.id);
  assert.equal(attempts.length, 3);
  for (const attempt of attempts) {
    const { sha256, ...body } = attempt; assert.equal(digest(body), sha256);
    assert.deepEqual(attempt.goalBinding, task.goalBinding);
    assert.equal(attempt.id, attempt.attempt.id);
    assert.equal(attempt.ownerId, c.owner); assert.equal(attempt.agentId, task.agentId);
    assert.equal(attempt.projectId, task.projectId); assert.equal(attempt.sessionId, task.sessionId);
    counts.attempts++;
  }
  const edges = values('subagent-recovery-lineage-v1').filter(v => v.taskId === task.id);
  assert.equal(edges.length, 2);
  const checkpoint = (ref: { ref: string; sha256: string }) => {
    const value = get('subagent-memory-checkpoint', ref.ref);
    const { id, sha256, ...body } = value;
    assert.equal(stable(body), id); assert.equal(id, sha256);
    assert.equal(sha256, ref.sha256);
    assert.equal(stable(value.binding), value.bindingSha256);
    assert.equal(value.binding.ownerId, c.owner); assert.equal(value.binding.taskId, task.id);
    assert.equal(value.binding.actorId, task.agentId);
    return value;
  };
  const boundaries = values('goal-task-constraint-boundary-v1').filter(v => v.taskId === task.id);
  assert(boundaries.length >= 4);
  for (const boundary of boundaries) {
    const { id, sha256, ...body } = boundary;
    assert.equal(digest(body), sha256);
    assert.equal(id, digest(['goal-task-constraint-boundary-v1', c.owner, sha256]));
    assert.equal(boundary.state, 'acknowledged'); assert.deepEqual(boundary.reasons, []);
    assert.equal(boundary.ownerId, c.owner); assert.equal(boundary.goalId, goal.id);
    assert.equal(boundary.originalGoalHash, task.goalBinding.contractHash);
    assert.equal(digest(boundary.originalTask), boundary.originalTaskSha256);
    assert.equal(boundary.originalTask.baselineRoot, task.baselineRoot);
    for (const key of originalKeys) assert.deepEqual(boundary.originalTask[key], task[key], key);
    assert.equal(boundary.boundary.attemptId, boundary.originalTask.runtimeAttempt.id);
    assert(attempts.some(v => v.id === boundary.boundary.attemptId));
    const current = contracts.find(v => v.sha256 === boundary.currentGoalHash);
    assert(current); assert.deepEqual(boundary.currentContract, current);
    assert.deepEqual(boundary.updates, receipts.filter(v => v.currentContract.version <= current.version)
      .map(v => {
        const p = v.taskUpdates.find((p: any) => p.taskId === task.id);
        return { ref: p.ref, sha256: p.sha256 };
      }));
    for (const key of ['modelReadAllConstraints', 'filesApplied', 'grantsPermissions', 'grantsAcceptance'])
      assert.equal(boundary[key], false);
    for (const source of Object.values(boundary.sources) as any[]) {
      assert.equal(source.protocol, 'game-contract-source-packet-v1');
      assert.equal(digest(source.snapshot.files), source.snapshot.sha256);
      assert.equal(source.snapshot.totalBytes, source.snapshot.files.reduce((n: number, f: any) => n + f.bytes, 0));
      assert.equal(source.snapshot.excludedCount, 0);
      assert.equal(new Set(source.snapshot.files.map((f: any) => f.path)).size, source.snapshot.files.length);
      assert.equal(new Set(source.files.map((f: any) => f.path)).size, source.files.length);
      for (const file of source.files) {
        const entry = source.snapshot.files.find((f: any) => f.path === file.path);
        assert(entry, 'source text must belong to the original complete inventory');
        assert.equal(Buffer.byteLength(file.text), file.bytes);
        assert.equal(hash(file.text), file.sha256);
        assert.equal(file.bytes, entry.bytes); assert.equal(file.sha256, entry.sha256);
        counts.authenticatedSourceTexts++;
      }
      counts.authenticatedSourcePackets++;
    }
    assert.equal(hash(boundary.mainContractText), task.sourceBinding.contractSha256);
    counts.authenticatedBoundaries++;
  }
  for (const edge of edges) {
    const { id, sha256, ...body } = edge;
    assert.equal(digest(body), sha256);
    assert.equal(id, digest(['subagent-recovery-lineage-v1', c.owner, edge.attempt.id]));
    assert.equal(digest(edge.previousTask), edge.previousTaskSha256);
    assert.deepEqual(edge.attempt, get('subagent-execution-attempt', edge.attempt.id));
    assert.deepEqual(edge.previousAttempt, get('subagent-execution-attempt', edge.previousAttempt.id));
    const stop = get('subagent-attempt-stop', edge.previousTask.interruptionRef);
    assert.deepEqual(stop, edge.previousStop);
    const { sha256: stopSha, ...stopBody } = stop; assert.equal(digest(stopBody), stopSha);
    assert.equal(stop.cancellation.origin, 'host'); assert.equal(stop.cancellation.code, 'SERVICE_SHUTDOWN');
    assert.equal(edge.attempt.attempt.previousAttemptId, edge.previousAttempt.id);
    assert.equal(edge.attempt.attempt.number, edge.previousAttempt.attempt.number + 1);
    assert.equal(edge.attempt.attempt.parentRunId, edge.mainRun.id);
    assert.equal(edge.mainRun.status, 'running');
    const main = get('run', edge.mainRun.id);
    assert.equal(main.goalId, goal.id); assert.equal(main.projectId, task.projectId);
    assert.equal(main.sessionId, task.sessionId);
    assert.equal(edge.currentGoal.currentRunId, edge.mainRun.id);
    assert.equal(edge.currentGoal.contractHash, edge.constraintBoundary.currentGoalHash);
    assert.equal(edge.previousTask.baselineRoot, task.baselineRoot);
    for (const key of originalKeys) assert.deepEqual(edge.previousTask[key], task[key], key);
    const events = values('trace-event').filter(v => v.traceId === edge.mainRun.id)
      .sort((a, b) => a.sequence - b.sequence);
    let previousHash = '';
    for (const [i, event] of events.entries()) {
      const { hash, ...body } = event;
      assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previousHash);
      assert.equal(digest(body), hash); previousHash = hash;
      if (event.payloadRef) {
        const raw = get('trace-payload', event.payloadRef);
        assert.equal(raw.sha256, event.payloadSha256);
        assert.equal(createHash('sha256').update(raw.text).digest('hex'), raw.sha256);
      }
      counts.authenticatedMainTraceEvents++;
    }
    assert.equal(get('trace-head', edge.mainRun.id).lastHash, previousHash);
    const enqueues = events.filter(v => v.kind === 'subagent.resume_requested').filter(v => {
      const payload = JSON.parse(get('trace-payload', v.payloadRef).text);
      if (payload.taskId !== task.id) return false;
      assert.equal(payload.previousAttemptId, edge.previousAttempt.id);
      assert.equal(payload.checkpointId, edge.restoredCheckpoint.ref);
      assert.equal(payload.replayedTools, false); return true;
    });
    assert.equal(enqueues.length, 1);
    const request = events.find(v => v.kind === 'model.request');
    assert(request && enqueues[0].sequence < request.sequence,
      'Main must enqueue authenticated recovery before its actual SDK request');
    counts.genuineAutomaticEnqueues++;
    for (const snapshot of [edge.baseline, edge.main, edge.branch])
      assert.equal(digest(snapshot.files), snapshot.sha256);
    const from = checkpoint(edge.restoredCheckpoint), starting = checkpoint(edge.startingCheckpoint);
    assert.equal(starting.previousCheckpointId, from.id);
    assert.equal(starting.revision, from.revision + 1);
    assert.equal(from.boundary.attemptId, edge.previousAttempt.id);
    assert.equal(starting.boundary.attemptId, edge.attempt.id);
    assert.deepEqual(transcript(starting), transcript(from)); counts.exactRestoredTranscripts++;
    const { hostProgress: _oldProgress, ...oldSemantic } = from.state;
    const { hostProgress: _newProgress, ...newSemantic } = starting.state;
    assert.deepEqual(oldSemantic, newSemantic);
    const boundary = get('goal-task-constraint-boundary-v1', edge.constraintBoundary.ref);
    assert.equal(boundary.sha256, edge.constraintBoundary.sha256);
    assert.equal(boundary.currentGoalHash, edge.currentGoal.contractHash);
    assert.deepEqual(boundary.sources.main.snapshot, edge.main);
    assert.deepEqual(boundary.sources.branch.snapshot, edge.branch);
    assert.equal(boundary.boundary.kind, 'host-recovery-preparation');
    assert.equal(boundary.boundary.attemptId, edge.previousAttempt.id);
    assert.equal(boundary.boundary.runId, edge.mainRun.id);
    assert.equal(edge.replayedTools, false); assert.equal(edge.copiedAcknowledgement, false);
    assert.equal(edge.grantsPermissions, false); assert.equal(edge.grantsAcceptance, false);
    counts.recoveryEdges++;
  }
  const upstream = c.wires.map((w: any) => ({ ...w, body: JSON.parse(w.request) }));
  const gateway = c.gatewayWires.map((w: any) => {
    assert.equal(hash(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes);
    return JSON.parse(w.body);
  });
  for (const wire of upstream) {
    assert(gateway.some((b: any) => digest(b.messages) === digest(wire.body.messages) &&
      digest(b.tools ?? []) === digest(wire.body.tools ?? [])), 'actual gateway must match upstream messages and tools');
    counts.upstreamRequests++;
  }
  counts.gatewayRequests = gateway.length;
  const childEvents = values('trace-event').filter(v => v.traceId === task.id)
    .sort((a, b) => a.sequence - b.sequence);
  let previousChildHash = '', completedToolAt: number | undefined;
  for (const [i, event] of childEvents.entries()) {
    const { hash: eventHash, ...body } = event;
    assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previousChildHash);
    assert.equal(digest(body), eventHash); previousChildHash = eventHash;
    const raw = event.payloadRef && get('trace-payload', event.payloadRef);
    if (raw) {
      assert.equal(hash(raw.text), raw.sha256); assert.equal(raw.sha256, event.payloadSha256);
    }
    if (event.kind.startsWith('run.') && event.kind !== 'run.started') completedToolAt = undefined;
    if (event.kind === 'tool.finished' && event.status === 'completed') completedToolAt = Date.parse(event.at);
    if (event.kind === 'model.request' && completedToolAt !== undefined) {
      const elapsed = Date.parse(event.at) - completedToolAt;
      assert(Number.isFinite(elapsed) && elapsed >= 0);
      preparationDurationsMs.push(elapsed); completedToolAt = undefined;
    }
    if (event.kind === 'model.http_request') {
      assert(raw);
      const http = JSON.parse(raw.text);
      assert(c.gatewayWires.some((w: any) =>
        w.sha256 === http.requestBody.sha256 && w.bytes === http.requestBody.bytes),
      'original Child fetch body must match the actual received gateway bytes');
      counts.exactChildHTTPBodies++;
    }
    counts.authenticatedChildTraceEvents++;
  }
  assert.equal(get('trace-head', task.id).lastHash, previousChildHash);
  for (const run of values('run').filter(run => run.goalId === goal.id &&
    run.projectId === task.projectId && run.sessionId === task.sessionId)) {
    const events = values('trace-event').filter(event => event.traceId === run.id)
      .sort((a, b) => a.sequence - b.sequence);
    let previous = '';
    for (const [index, event] of events.entries()) {
      const { hash: eventHash, ...body } = event;
      assert.equal(event.sequence, index + 1); assert.equal(event.previousHash, previous);
      assert.equal(digest(body), eventHash); previous = eventHash;
      if (!event.payloadRef) continue;
      const raw = get('trace-payload', event.payloadRef);
      assert.equal(hash(raw.text), raw.sha256); assert.equal(raw.sha256, event.payloadSha256);
      if (event.kind !== 'goal.subagent_wait.observed') continue;
      const wait = JSON.parse(raw.text);
      assert.equal(event.status, 'waiting');
      assert.equal(wait.protocol, 'lightmao-native-subagent-result-wait-v1');
      assert.equal(wait.taskId, task.id); assert.equal(wait.scope.goalId, goal.id);
      assert.equal(wait.scope.projectId, task.projectId); assert.equal(wait.scope.sessionId, task.sessionId);
      assert(contracts.some(contract => contract.sha256 === wait.scope.contractHash));
      assert(attempts.some(attempt => attempt.attempt.id === wait.attemptId));
      assert(Number.isSafeInteger(wait.waitSeconds) && wait.waitSeconds >= 1 && wait.waitSeconds <= 25);
      assert.equal(wait.progressGranted, false); assert.equal(wait.grantsPermissions, false);
      assert.equal(wait.grantsAcceptance, false);
      const detail = values('tool-detail').find(detail => detail.toolCallId === wait.callId);
      assert(detail && !detail.isError && detail.runId === run.id);
      assert.equal(detail.name, 'get_subagent_result');
      const original = get('tool-payload', detail.id);
      assert.equal(hash(original.text), detail.sha256);
      const envelope = JSON.parse(original.text);
      assert.equal(envelope.arguments.taskId, task.id);
      assert.equal(envelope.arguments.waitSeconds, wait.waitSeconds);
      const returned = JSON.parse(text(envelope.result.content));
      assert.equal(returned.id, task.id); assert.equal(returned.runtimeAttempt.id, wait.attemptId);
      assert.equal(returned.projectId, task.projectId); assert.equal(returned.sessionId, task.sessionId);
      assert.deepEqual(returned.goalBinding, task.goalBinding);
      assert.deepEqual(returned.sourceBinding, task.sourceBinding);
      assert(['queued', 'running'].includes(returned.status));
      const observation = returned.hostObservation;
      assert.equal(observation.source, 'local-collaboration-runtime');
      assert.equal(observation.matchesCurrentGoal, true);
      assert.equal(observation.currentGoalBinding.goalId, goal.id);
      assert.equal(observation.currentGoalBinding.contractHash, wait.scope.contractHash);
      assert.equal(observation.currentGoalBinding.status, 'active');
      assert.equal(observation.activity.workerAttached, true);
      for (const key of ['cancellationRequested', 'deliveryStopped', 'merging'])
        assert.equal(observation.activity[key], false);
      counts.authenticatedNativeWaits++;
    }
    assert.equal(get('trace-head', run.id).lastHash, previous);
  }
  assert(counts.authenticatedNativeWaits >= 2, 'actual native bounded waits must reach the Goal observer');
  for (const phase of [1, 2]) {
    const wire = upstream.find((w: any) => w.phase === phase && w.kind === 'child' &&
      w.body.messages.some((m: any) => {
        if (m.role !== 'system') return false;
        const context = text(m.content).match(
          /<role_task_context data_only="true">([\s\S]*?)<\/role_task_context>/u);
        return context && JSON.parse(context[1]).taskId === task.id;
      }));
    assert(wire, 'actual resumed framework SDK request must exist');
    const userText = wire.body.messages.filter((message: any) => message.role === 'user')
      .map((message: any) => text(message.content)).join('\n');
    assert.equal(userText.split('全局任务中的角色：').length - 1, 1,
      'An actual restored request must retain one original complete assignment');
    counts.unduplicatedRecoveryAssignments++;
    const edge = edges.find((edge: any) => edge.attempt.attempt.number === phase + 1);
    assert(edge);
    const restoredMessages = JSON.parse(transcript(checkpoint(edge.restoredCheckpoint)).toString());
    const restoredTools = restoredMessages.filter((m: any) => m.role === 'toolResult');
    // Audit the actual last stopped transcript, not an older intermediate
    // request. Normal context reduction already occurred before the second
    // stop; all earlier raw receipts were independently authenticated above.
    assert.equal(restoredTools.length, phase === 1 ? 5 : 6);
    for (const callId of phase === 1 ? ['child-0-source-read', 'child-0-page-0', 'child-0-page-1'] :
      ['child-0-page-1', 'child-1-objective', 'child-1-source-read', 'child-1-new-constraint'])
      assert(restoredTools.some((m: any) => m.toolCallId === callId),
        'the actual stopped original transcript must contain: ' + callId);
    for (const restored of restoredTools) {
      const callId = restored.toolCallId;
      const actual = wire.body.messages.filter((m: any) => m.role === 'tool' && m.tool_call_id === callId);
      assert.equal(actual.length, 1,
        'actual restored SDK wire must retain each stopped original tool result once: ' + callId);
      assert.equal(text(actual[0].content), text(restored.content),
        'actual restored SDK tool result must match the complete stopped original bytes: ' + callId);
      assert.equal(upstream.filter((w: any) => w.reply && w.reply.includes('"id":"' + callId + '"')).length, 1,
        'the original completed tool call must not be issued again');
      counts.restoredToolsInActualWire++;
    }
  }
  for (const callId of ['child-0-page-0', 'child-0-page-1', 'child-1-new-constraint', 'child-1-objective']) {
    const detail = values('tool-detail').find(d => d.toolCallId === callId);
    assert(detail && !detail.isError);
    const raw = get('tool-payload', detail.id);
    assert.equal(hash(raw.text), detail.sha256);
    const page = JSON.parse(JSON.parse(raw.text).result.content[0].text);
    const boundary = get('goal-task-constraint-boundary-v1', page.updateRef);
    assert.equal(boundary.currentGoalHash, page.currentGoalHash);
    assert.equal(page.packageRef, task.contextPackage.ref);
    assert(upstream.some((w: any) => w.kind === 'child' && w.body.messages.some((m: any) =>
      m.role === 'tool' && text(m.content).includes(page.text))), 'complete page must be in an actual SDK request');
    const expected = page.field === 'objective' ? c.objective :
      c.constraints[page.field === 'current-constraint:0' ? 0 : 1];
    assert.equal(hash(expected), page.sha256);
    assert.equal(expected.slice(page.offset, page.nextOffset), page.text);
    if (page.field === 'objective') {
      assert.equal(page.complete, true); assert.equal(page.text, c.objective);
      counts.originalObjectivePagesInActualWire++;
    } else counts.constraintPagesInActualWire++;
  }
  for (const [id, name] of [['current-main-verify', 'verify_subagent_result'],
    ['current-main-apply', 'apply_subagent_changes']]) {
    const detail = values('tool-detail').find(d => d.toolCallId === id);
    assert(detail && !detail.isError); assert.equal(detail.name, name);
    assert.equal(detail.runId, task.verifiedRunId);
    const raw = get('tool-payload', detail.id); assert.equal(hash(raw.text), detail.sha256);
    assert.equal(JSON.parse(raw.text).arguments.taskId, task.id);
    assert(upstream.some((w: any) => w.kind === 'main' && w.body.messages.some((m: any) =>
      m.role === 'tool' && m.tool_call_id === id)), 'current Main must receive the original tool result');
    if (name === 'verify_subagent_result') counts.actualMainVerification++;
    else counts.actualMainCASIntegration++;
  }
  const delivery = get('subagent-integrated-delivery-v1', task.integratedDelivery.ref);
  const { id: deliveryId, sha256: deliverySha, ...deliveryBody } = delivery;
  assert.equal(deliveryId, task.integratedDelivery.ref);
  assert.equal(deliverySha, task.integratedDelivery.sha256);
  assert.equal(digest(deliveryBody), deliverySha);
  assert.equal(deliveryId, digest(['subagent-integrated-delivery-v1', c.owner, deliverySha]));
  assert.equal(delivery.attemptId, task.runtimeAttempt.id); assert.equal(delivery.grantsAcceptance, false);
  for (const file of delivery.files) {
    const bytes = await readFile(join(c.project.root, file.path));
    assert.equal(hash(bytes), file.sha256); counts.physicalFiles++;
  }
  assert.equal(values('playtest').length, 0);
  assert.deepEqual(db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(), rows);
} finally { db.close(); }
await writeFile(output, JSON.stringify({
  protocol: 'free-scoped-child-sdk-native-audit-v1', counts,
  auditor: { path: 'scripts/audit-scoped-child-sdk-native.mts', sha256: hash(await readFile(import.meta.filename)) },
  input: { path: join(root, 'capture.private.json'), sha256: hash(captureBytes), runtime: c.runtime },
  coverage: 'ordinary Main dispatch and HTTP local amendments, actual Child SDK pages, two automatic recoveries with exact original transcripts, current Main verification and CAS integration',
  measuredFixtureTiming: {
    scope: 'completed Child tool event to next actual request event, excluding host restart gaps; includes all intervening host work',
    samplesMs: preparationDurationsMs,
    performanceImprovementProven: false,
    modelTokenUsageMeasured: false,
  },
  paidRequests: 0, grantsAcceptance: false, wholeGameFidelityProven: false,
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ passed: true, counts, output }));
