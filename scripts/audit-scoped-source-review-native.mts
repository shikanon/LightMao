import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Deliberately independent of Store, Agent readers, schemas and services.
// The input is a completed free native capture; no records are repaired.
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const digest = (value: unknown) => hash(JSON.stringify(value));
const canonical = (value: any): any => Array.isArray(value) ? value.map(canonical) :
  value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort()
    .map(key => [key, canonical(value[key])])) : value;
const sortedDigest = (value: unknown) => digest(canonical(value));
const args = process.argv.slice(2);
assert.equal(args.length, 2, 'usage: audit-scoped-source-review-native.mts <completed-log> <report.json>');
const workspace = resolve(import.meta.dirname, '..'), log = await readFile(args[0], 'utf8');
assert(!/ℹ fail [1-9]|ℹ cancelled [1-9]|✖/u.test(log), 'native lifecycle did not pass');
assert(/ℹ pass 1\b/u.test(log), 'exact source-review native lifecycle required');
const roots = [...new Set([...log.matchAll(/Scoped native capture: (\/[^\r\n]+)/gu)].map(m => m[1]))];
assert.equal(roots.length, 1);
const root = await realpath(roots[0]);
assert(root.startsWith('/private/tmp/lm-scoped-goal-'));
const capturePath = join(root, 'capture.private.json'), observationPath = join(root, 'source-review-observations.private.json');
const captureBytes = await readFile(capturePath), observationBytes = await readFile(observationPath);
const capture = JSON.parse(captureBytes.toString()), o = JSON.parse(observationBytes.toString());
assert.equal(capture.protocol, 'free-scoped-source-review-native-capture-v1');
assert.equal(capture.dataDir, root); assert.equal(capture.database, join(root, 'local.sqlite'));
for (const value of [capture, o]) {
  assert.equal(value.paidRequests, 0); assert.equal(value.grantsAcceptance, false);
}
assert.equal(capture.workerCompatibilityGranted, false);
assert.deepEqual(capture.constraintBoundaries, []);
assert.equal(o.protocol, 'free-scoped-source-review-observations-v1');
assert.equal(o.grantsPermissions, false);
const counts = { implementationIdentities: 0, preservedRawRecords: 0, normativeContracts: 0,
  genuineAmendments: 0, completeTaskUpdates: 0, specificationFields: 0, physicalFiles: 0,
  sourcePackets: 0, currentReviewWitnesses: 0, dispositionReceipts: 0, failedPersistentAttempts: 0,
  authenticatedTraceEvents: 0, tracePayloads: 0, actualSDKRequests: 0 };
for (const identity of capture.identities) {
  assert(!identity.path.split('/').some((part: string) => part === '..' || /password/iu.test(part)));
  const bytes = await readFile(join(workspace, identity.path));
  assert.equal(bytes.length, identity.bytes); assert.equal(hash(bytes), identity.sha256);
  counts.implementationIdentities++;
}
assert(counts.implementationIdentities >= 29);
const db = new DatabaseSync(capture.database, { readOnly: true });
try {
  const rows = db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all() as any[];
  const find = (kind: string) => rows.filter(row => row.kind === kind).map(row => JSON.parse(row.data));
  const get = (kind: string, id: string, owner = 'owner') => {
    const row = rows.find(row => row.kind === kind && row.id === id && row.owner === owner);
    assert(row, `missing original ${kind}:${id}`); return JSON.parse(row.data);
  };
  const unchangedKinds = ['subagent-task', 'subagent-execution-attempt', 'subagent-base',
    'subagent-task-context-v1', 'subagent-consumed-dependencies-v1', 'shared-lease'];
  const originalRows = rows.filter(row => unchangedKinds.includes(row.kind));
  // SQLite returns null-prototype wrappers; preserve their exact data strings.
  assert.deepEqual(originalRows.map(row => ({ ...row })), o.originalRows);
  counts.preservedRawRecords = originalRows.length;
  assert(counts.preservedRawRecords >= 5);
  const task = get('subagent-task', o.originalTask.id), goal = get('agent-goal', o.currentGoal.id);
  assert.deepEqual(task, o.originalTask); assert.deepEqual(task, o.taskSnapshot);
  assert.deepEqual(goal, o.currentGoal); assert.equal(task.status, 'reported');
  assert.equal(task.userStop, undefined); assert.equal(goal.completion, undefined);
  assert(['active', 'reviewing'].includes(goal.status));
  assert.equal(find('subagent-user-stop').length, 0);
  assert.equal(find('goal-task-constraint-boundary-v1').length, 0);
  const contracts = find('goal-contract').sort((a, b) => a.version - b.version);
  assert.equal(contracts.length, 5); assert.equal(goal.contractVersion, contracts.length);
  for (const [index, contract] of contracts.entries()) {
    const { sha256, ...body } = contract;
    assert.equal(digest(body), sha256);
    assert.equal(contract.id, `${goal.id}:v${index + 1}`);
    assert.equal(contract.previousHash, contracts[index - 1]?.sha256);
    for (const key of ['goalId', 'projectId', 'sessionId', 'objective', 'evidencePolicy', 'visualMinScore', 'provenance'])
      assert.equal(contract[key], contracts[0][key]);
    if (index) {
      assert.equal(contract.userConstraints.length, contracts[index - 1].userConstraints.length + 1);
      assert.deepEqual(contract.userConstraints.slice(0, -1), contracts[index - 1].userConstraints);
    }
    counts.normativeContracts++;
  }
  assert.equal(goal.contractHash, contracts.at(-1).sha256);
  assert.equal(goal.objective, contracts[0].objective);
  assert.deepEqual(goal.userConstraints, contracts.at(-1).userConstraints);
  assert.equal(task.goalBinding.contractHash, contracts[0].sha256);
  const scope = { ownerId: 'owner', projectId: task.projectId, sessionId: task.sessionId,
    goalId: goal.id, contractHash: task.goalBinding.contractHash };
  const artifact = { taskId: task.id, taskSha256: digest(task), privateSourceSha256: task.branchSha256 };
  const attempt = get('subagent-execution-attempt', task.runtimeAttempt.id);
  const { sha256: attemptSeal, ...attemptBody } = attempt;
  assert.equal(digest(attemptBody), attemptSeal);
  assert.deepEqual(attempt.goalBinding, task.goalBinding);
  assert.deepEqual(attempt.attempt, task.runtimeAttempt);
  assert.equal(attempt.taskId, task.id); assert.equal(attempt.sourceSha256, task.baseSha256);
  const spec = get('subagent-task-context-v1', task.contextPackage.ref);
  const { id: specId, sha256: specSeal, ...specBody } = spec;
  assert.equal(digest(specBody), specSeal); assert.equal(specId, specSeal);
  assert.equal(specSeal, task.contextPackage.sha256);
  assert.deepEqual(spec.binding, { ownerId: 'owner', projectId: task.projectId, sessionId: task.sessionId,
    taskId: task.id, agentId: task.agentId, roleSha256: digest(task.role),
    objectiveSha256: hash(task.objective), acceptanceSha256: hash(task.acceptance),
    writePathsSha256: digest(task.writePaths), sourceSha256: task.baseSha256,
    goalBinding: task.goalBinding, contractSha256: task.sourceBinding.contractSha256 });
  for (const field of spec.fields) { assert.equal(hash(field.text), field.sha256); counts.specificationFields++; }
  const assignedGoal = JSON.parse(spec.fields.find((f: any) => f.id === 'goal').text);
  assert.equal(spec.fields.find((f: any) => f.id === 'objective').text, goal.objective);
  assert.equal(assignedGoal.contractHash, contracts[0].sha256);
  assert.equal(assignedGoal.constraintVersion, digest(contracts[0].userConstraints));
  assert.equal(assignedGoal.contractVersion, 1);
  assert.deepEqual(spec.fields.filter((f: any) => f.id.startsWith('constraint:')).map((f: any) => f.text),
    contracts[0].userConstraints.map((c: any) => c.text));
  assert.equal(spec.goalIdentity, digest({ id: goal.id, projectId: task.projectId,
    sessionId: task.sessionId, objective: goal.objective, userConstraints: contracts[0].userConstraints,
    contractHash: contracts[0].sha256, contractVersion: 1, acceptanceAnchors: assignedGoal.acceptanceAnchors }));
  assert.equal(spec.grantsAcceptance, false); assert.equal(spec.grantsPermissions, false);
  const safeRoot = async (path: string) => {
    const actual = await realpath(path); assert(actual.startsWith(root + sep)); return actual;
  };
  const snapshot = async (value: any, path?: string) => {
    assert.equal(digest(value.files), value.sha256);
    assert.equal(value.totalBytes, value.files.reduce((n: number, f: any) => n + f.bytes, 0));
    assert.equal(new Set(value.files.map((f: any) => f.path)).size, value.files.length);
    for (const file of value.files) {
      assert(!file.path.startsWith('/') && !file.path.split('/').some((p: string) =>
        !p || p === '.' || p === '..' || /^(?:password|secrets?|credentials)(?:\.|$)/iu.test(p)));
      if (path) {
        const bytes = await readFile(join(path, file.path));
        assert.equal(bytes.length, file.bytes); assert.equal(hash(bytes), file.sha256); counts.physicalFiles++;
      }
    }
  };
  const packet = async (value: any, path?: string) => {
    assert.equal(value.protocol, 'game-contract-source-packet-v1');
    await snapshot(value.snapshot, path);
    for (const file of value.files) {
      const index = value.snapshot.files.find((f: any) => f.path === file.path);
      assert(index); assert.equal(hash(file.text), file.sha256);
      assert.equal(Buffer.byteLength(file.text), file.bytes); assert.equal(index.sha256, file.sha256);
      if (path) assert.equal(await readFile(join(path, file.path), 'utf8'), file.text);
    }
    counts.sourcePackets++;
  };
  const base = get('subagent-base', task.id).snapshot;
  assert.equal(base.sha256, task.baseSha256);
  await snapshot(base, await safeRoot(task.baselineRoot));
  const receipts = find('goal-user-amendment-v1').sort((a, b) => a.currentContract.version - b.currentContract.version);
  assert.equal(receipts.length, 4);
  for (const receipt of receipts) {
    const { id, sha256, ...body } = receipt;
    assert.equal(digest(body), sha256);
    assert.equal(id, digest(['goal-user-amendment-v1', 'owner', goal.id, receipt.request.messageId]));
    assert.equal(hash(receipt.request.text), receipt.request.textSha256);
    assert.equal(receipt.request.text, receipt.currentContract.userConstraints.at(-1).text);
    assert.equal(receipt.request.messageId, receipt.currentContract.userConstraints.at(-1).sourceMessageId);
    assert.equal(receipt.currentContract.previousHash, receipt.originalContract.sha256);
    assert.deepEqual(get('goal-contract', receipt.currentContract.id), receipt.currentContract);
    assert.equal(receipt.request.scope.kind, 'local');
    assert.deepEqual(receipt.request.scope.moduleIds, ['rules']); assert.deepEqual(receipt.request.scope.eventIds, []);
    assert.equal(receipt.grantsCompatibility, false);
    assert.equal(receipt.grantsPermissions, false); assert.equal(receipt.grantsAcceptance, false);
    assert.equal(digest(receipt.originalGoal), receipt.originalGoalSha256);
    assert.equal(receipt.request.scope.expectedGoalContractHash, receipt.originalContract.sha256);
    assert.equal(receipt.request.scope.expectedMainSourceSha256, receipt.main.source.snapshot.sha256);
    assert.equal(receipt.request.scope.expectedGameContractSha256, hash(receipt.main.contractText));
    assert.equal(receipt.tasks.length, 1);
    const saved = receipt.tasks[0];
    assert.deepEqual(saved.originalTask, task); assert.equal(saved.originalTaskSha256, digest(task));
    assert.deepEqual(saved.originalSpecification, spec); assert.deepEqual(saved.originalAttempt, attempt);
    assert.notEqual(saved.classification, 'unaffected-candidate');
    assert.deepEqual(saved.sources.main, receipt.main.source);
    await packet(saved.sources.baseline, await safeRoot(task.baselineRoot));
    await packet(saved.sources.branch, await safeRoot(saved.privateProject.root));
    // Historical Main is immutable captured data. Only its final snapshot can
    // also be compared with the current physical tree; do not conflate them.
    await packet(saved.sources.main, receipt === receipts.at(-1) ? await safeRoot(receipt.main.project.root) : undefined);
    const ref = receipt.taskUpdates[0], update = get('goal-task-constraint-update-v1', ref.ref);
    const { id: updateId, sha256: updateSeal, ...updateBody } = update;
    assert.equal(digest(updateBody), updateSeal); assert.equal(ref.sha256, updateSeal);
    assert.equal(updateId, digest(['goal-task-constraint-update-v1', 'owner', updateSeal]));
    assert.deepEqual(update.completeCurrentContract, receipt.currentContract);
    assert.deepEqual(update.originalGoalBinding, task.goalBinding);
    assert.deepEqual(update.originalSourceBinding, task.sourceBinding);
    assert.deepEqual(update.originalSpecification, task.contextPackage);
    assert.equal(update.originalAttemptId, task.runtimeAttempt.id);
    assert.equal(update.state, 'pending-safe-boundary'); assert.equal(update.grantsCompatibility, false);
    assert.equal(update.grantsPermissions, false); assert.equal(update.grantsAcceptance, false);
    counts.genuineAmendments++; counts.completeTaskUpdates++;
  }
  await snapshot(o.mainSource, await safeRoot(receipts.at(-1).main.project.root));
  const main = get('run', goal.currentRunId);
  assert.equal(main.status, 'running'); assert.equal(main.workMode, 'goal');
  assert.equal(main.goalId, goal.id); assert.equal(main.projectId, task.projectId);
  const review = (value: any) => {
    const { sha256, ...body } = value;
    assert.equal(digest(body), sha256);
    assert.equal(value.protocol, 'subagent-current-source-review-v1');
    assert.deepEqual(value.originalGoalBinding, task.goalBinding);
    assert.equal(value.taskId, task.id); assert.equal(value.taskSha256, digest(task));
    assert.equal(value.originalAttemptId, task.runtimeAttempt.id);
    assert.deepEqual(value.originalSpecification, { ref: spec.id, sha256: spec.sha256 });
    assert.equal(value.currentMainRunId, main.id);
    const current = contracts.find(c => c.sha256 === value.currentGoalHash); assert(current);
    assert.deepEqual(value.currentContract, current);
    const prefix = contracts.slice(0, current.version);
    const lineage = { protocol: 'goal-contract-lineage-v1', ownerId: 'owner',
      scope: { goalId: goal.id, projectId: task.projectId, sessionId: task.sessionId,
        originalHash: task.goalBinding.contractHash, currentHash: current.sha256 },
      original: contracts[0], current, contracts: prefix, appendedContracts: prefix.slice(1),
      grantsPermissions: false, grantsAcceptance: false };
    assert.equal(value.lineageSha256, digest(lineage));
    assert.deepEqual(value.updates, receipts.filter(r => r.currentContract.version <= current.version)
      .map(r => ({ ref: r.taskUpdates[0].ref, sha256: r.taskUpdates[0].sha256 })));
    const actualSource = receipts.find(r => r.currentContract.sha256 === current.sha256).main.source.snapshot;
    assert.equal(value.currentMainSourceSha256, actualSource.sha256);
    assert.equal(value.currentSourceSha256, digest(actualSource));
    assert.equal(value.reviewOnly, true); assert.equal(value.grantsCompatibility, false);
    assert.equal(value.grantsAcceptance, false); assert.equal(value.grantsPermissions, false);
    counts.currentReviewWitnesses++;
  };
  const decisions = find('subagent-disposition-receipt').sort((a, b) => a.sequence - b.sequence);
  assert.equal(decisions.length, 2);
  const attemptId = sortedDigest({ version: 'subagent-source-disposition-v1', scope, artifact });
  for (const [index, decision] of decisions.entries()) {
    const { sha256, ...body } = decision;
    assert.equal(sortedDigest(body), sha256);
    assert.deepEqual(decision.scope, scope); assert.deepEqual(decision.artifact, artifact);
    assert.equal(decision.attemptId, attemptId); assert.equal(decision.sequence, index + 1);
    assert.deepEqual(decision.previous, index ? { id: decisions[0].id, sha256: decisions[0].sha256 } : null);
    assert.equal(decision.input.decision, index ? 'reject' : 'defer');
    assert.equal(sortedDigest(decision.input), decision.inputSha256);
    assert.equal(sortedDigest(decision.witness), decision.witnessSha256);
    assert.equal(decision.filesApplied, false); assert.equal(decision.taskStatusChanged, false);
    assert.equal(decision.workerCancelled, false);
    assert.equal(decision.grantsAcceptance, false); assert.equal(decision.grantsPermissions, false);
    review(decision.witness.currentReview);
    assert.equal(decision.witness.currentMainSourceSha256, decision.witness.currentReview.currentMainSourceSha256);
    const call = get('subagent-disposition-call', decision.callKey);
    const { sha256: callSeal, ...callBody } = call;
    assert.equal(sortedDigest(callBody), callSeal); assert.deepEqual(call.scope, scope);
    assert.equal(call.receiptRef, decision.id); assert.equal(call.receiptSha256, sha256);
    counts.dispositionReceipts++;
  }
  assert.deepEqual(o.first.receipt, decisions[0]); assert.deepEqual(o.closed.receipt, decisions[1]);
  assert.equal(o.first.closed, false); assert.equal(o.closed.closed, true);
  const head = get('subagent-disposition-head', attemptId), { sha256: headSeal, ...headBody } = head;
  assert.equal(sortedDigest(headBody), headSeal); assert.equal(head.sequence, 2);
  assert.deepEqual(head.scope, scope); assert.equal(head.receiptRef, decisions[1].id);
  assert.equal(head.receiptSha256, decisions[1].sha256); assert.deepEqual(o.closed.head, head);
  const payload = (id: string, kind = 'trace-payload') => {
    const value = get(kind, id); assert.equal(hash(value.text), value.sha256); return JSON.parse(value.text);
  };
  const events = find('trace-event'), heads = find('trace-head');
  for (const head of heads) {
    const chain = events.filter(e => e.traceId === head.runId).sort((a, b) => a.sequence - b.sequence);
    assert.equal(chain.length, head.sequence); let previous = '';
    for (const [index, event] of chain.entries()) {
      const { hash: seal, ...body } = event;
      assert.equal(digest(body), seal); assert.equal(event.sequence, index + 1);
      assert.equal(event.previousHash, previous); previous = seal;
      if (event.payloadRef) {
        const p = get('trace-payload', event.payloadRef);
        assert.equal(p.sha256, event.payloadSha256); payload(event.payloadRef); counts.tracePayloads++;
      }
      counts.authenticatedTraceEvents++;
    }
    assert.equal(previous, head.lastHash);
  }
  const modelRequests = events.filter(e => e.traceId === main.id && e.kind === 'model.request')
    .sort((a, b) => a.sequence - b.sequence).map(e => payload(e.payloadRef));
  assert.equal(o.wires.length, 6); assert.equal(modelRequests.length, o.wires.length);
  for (const [index, request] of modelRequests.entries()) {
    const wire = o.wires[index];
    if (request.thinking === '[redacted]') {
      // Trace privacy masks this provider option. Authenticate its actual
      // loopback bytes separately and compare every other request field.
      assert.deepEqual(wire.thinking, { type: 'disabled' });
      assert.deepEqual(request, { ...wire, thinking: '[redacted]' });
    } else assert.deepEqual(request, wire);
  }
  for (const [index, wire] of o.wires.entries()) {
    assert(wire.tools.some((t: any) => t.function.name === 'record_subagent_disposition'));
    const system = wire.messages.filter((m: any) => m.role === 'system').map((m: any) => m.content).join('\n');
    const matches = [...system.matchAll(/"completeGoal":/gu)]; assert.equal(matches.length, 1);
    const complete = JSON.parse(system.slice(system.indexOf('{"completeGoal":')));
    assert.equal(complete.completeGoal.objective, goal.objective);
    const current = contracts.find(c => c.sha256 === complete.completeGoal.contractHash); assert(current);
    assert.deepEqual(complete.completeGoal.userConstraints, current.userConstraints);
    if (index % 2 === 0) assert.deepEqual(wire.tool_choice,
      { type: 'function', function: { name: 'record_subagent_disposition' } });
    else {
      const called = wire.messages.find((m: any) => m.role === 'assistant' && m.tool_calls?.length);
      assert(called); const input = JSON.parse(called.tool_calls[0].function.arguments);
      assert.equal(input.taskId, task.id); assert.equal(input.decision, index === 1 ? 'defer' : 'reject');
      assert(wire.messages.some((m: any) => m.role === 'tool'));
    }
    counts.actualSDKRequests++;
  }
  const failed = find('subagent-disposition-reassessment-attempt');
  assert.equal(failed.length, 1);
  const failure = failed[0], { sha256: failedSeal, ...failedBody } = failure;
  assert.equal(digest(failedBody), failedSeal);
  assert.deepEqual(failure.scope, scope); assert.deepEqual(failure.artifact, artifact);
  const e = failure.evidence;
  assert.equal(failure.id, digest({ version: 'changed-path-defer-reassessment-v1', scope, artifact,
    files: e.files.map(({ previousMainSha256: _, ...file }: any) => file) }));
  assert.equal(failure.toolState, 'failed'); assert.equal(failure.toolIsError, true);
  assert.equal(failure.outcome, 'invoked'); assert.equal(failure.decisionSuccess, 'not-assessed');
  assert.equal(failure.progressGranted, false); assert.equal(failure.grantsAcceptance, false);
  assert.equal(failure.grantsPermissions, false); assert.equal(e.priorReceiptRef, decisions[0].id);
  assert.equal(e.priorReceiptSha256, decisions[0].sha256);
  const detail = get('tool-detail', failure.toolDetailRef), tool = get('tool-payload', detail.id);
  assert.equal(detail.state, 'failed'); assert.equal(detail.isError, true);
  assert.equal(hash(tool.text), failure.toolPayloadSha256); assert.equal(detail.sha256, failure.toolPayloadSha256);
  const invoked = JSON.parse(tool.text); assert.equal(invoked.arguments.taskId, task.id);
  assert.equal(invoked.arguments.decision, 'reject'); assert.equal(invoked.isError, true);
  assert(detail.summary.includes('只能记录defer'));
  const event = get('trace-event', failure.attemptedTrace.id), called = payload(event.payloadRef);
  assert.equal(event.hash, failure.attemptedTrace.hash);
  assert.equal(event.toolDetailRef, detail.id); assert.equal(event.traceId, main.id);
  assert.equal(called.workKey, failure.id); assert.equal(called.attemptKey, failure.id);
  assert.equal(called.isError, true); counts.failedPersistentAttempts++;
  const uncertainty = o.originalPendingProof;
  assert.equal(uncertainty.confirmed, false); assert.equal(uncertainty.feeState, 'not-assessed');
  assert.equal(uncertainty.grantsReplay, false); assert.equal(uncertainty.grantsCompletion, false);
  assert(uncertainty.executionRunIds.includes(task.id) && uncertainty.executionRunIds.includes(attempt.id));
  assert.equal(uncertainty.classifications.length, 1);
  assert.equal(uncertainty.classifications[0].relation, 'task');
  assert.equal(uncertainty.classifications[0].registeredRun.id, attempt.id);
  assert.equal(o.jobs[0].status, 'unknown'); assert.equal(o.jobs[0].goalScope, 'current');
  assert.deepEqual(db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(), rows);
} finally { db.close(); }
const auditor = await readFile(import.meta.filename);
const report = { protocol: 'free-scoped-source-review-native-audit-v1',
  auditor: { path: 'scripts/audit-scoped-source-review-native.mts', bytes: auditor.length, sha256: hash(auditor) },
  completedLog: { path: args[0], sha256: hash(log) },
  inputs: [{ path: capturePath, sha256: hash(captureBytes) }, { path: observationPath, sha256: hash(observationBytes) }],
  counts, coverage: 'original raw ledger and assignment; full normative predecessor chain; current-only review; physical baseline/private/final Main; six actual SDK wires and native failed invocation',
  historicalMainComparedWithPhysicalCurrentTree: false,
  readOnlySQLite: true, repairsMade: false, compatibilityGranted: false, permissionsGranted: false,
  nativeSDKUsesLoopbackStub: true, autonomousServerDispatchProven: false, fullGameFidelityProven: false,
  traceRedaction: 'provider thinking option only; actual loopback option checked as disabled',
  feesOfRetainedUnknown: 'not-assessed' };
const text = JSON.stringify(report, null, 2) + '\n';
await writeFile(args[1], text, { mode: 0o600, flag: 'wx' });
console.log(JSON.stringify({ report: args[1], sha256: hash(text), counts }));
