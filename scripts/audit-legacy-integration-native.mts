// Independent builtins-only audit. No production reader, Store migration,
// worker or provider is invoked.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
const [sourceIndex, distIndex, output] = process.argv.slice(2);
assert(sourceIndex && distIndex && output);
const workspace = resolve(import.meta.dirname, '..');
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const hash = (v: unknown) => sha(JSON.stringify(v));
const canonical = (v: any): string => Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']'
  : v && typeof v === 'object' ? '{' + Object.entries(v).filter(([, x]) => x !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([k, x]) => JSON.stringify(k) + ':' + canonical(x)).join(',') + '}' : JSON.stringify(v);
const db = async (path: string) => {
  const info = await lstat(path);
  assert(info.isFile() && !info.isSymbolicLink() && info.nlink === 1);
  assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const result = spawnSync('python3', ['-c', [
    'import sqlite3,pathlib,sys,json',
    'db=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)',
    'db.row_factory=sqlite3.Row',
    'print(json.dumps([dict(r) for r in db.execute("SELECT kind,id,owner,data FROM records ORDER BY kind,id")]))',
    'db.close()',
  ].join('\n'), path], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr);
  return { rows: JSON.parse(result.stdout), sha256: sha(await readFile(path)) };
};
const value = (rows: any[], kind: string, id: string, owner: string) => {
  const found = rows.filter(r => r.kind === kind && r.id === id && r.owner === owner);
  assert.equal(found.length, 1, kind + ':' + id);
  return JSON.parse(found[0].data);
};
const snapshot = async (root: string, manifest: any) => {
  assert.equal(hash(manifest.files), manifest.sha256);
  assert.equal(manifest.files.reduce((n: number, f: any) => n + f.bytes, 0), manifest.totalBytes);
  for (const f of manifest.files) {
    assert(!f.path.includes('..') && !f.path.startsWith('/'));
    const bytes = await readFile(join(root, f.path));
    assert.equal(bytes.length, f.bytes); assert.equal(sha(bytes), f.sha256);
  }
};
const publicTask = (task: any) => {
  const { ownerId: _, baselineRoot: __, branchProjectId: ___, ...result } = task;
  return result;
};
const binding = (owner: string, task: any) => hash({
  owner, id: task.id, projectId: task.projectId, sessionId: task.sessionId,
  role: task.role, objective: task.objective, acceptance: task.acceptance,
  writePaths: task.writePaths, dependsOn: task.dependsOn, goalBinding: task.goalBinding,
  sourceBinding: task.sourceBinding, baseSha256: task.baseSha256, upstreamDeliveries: task.upstreamDeliveries,
});
const scenarios = ['valid', 'main-change', 'branch-change', 'rollback', 'missing-attempt',
  'missing-submission', 'checkpoint-race', 'task-race', 'goal-change'];
const indexFiles: any[] = [], captures: any[] = [], seen = new Set<string>();
let sourceIdentities = 0, currentReceipts = 0, currentConsumers = 0, originalRequests = 0,
  originalTraceEvents = 0, currentMemoryCheckpoints = 0;
const auditedOriginals = new Set<string>();
for (const indexPath of [sourceIndex, distIndex]) {
  const bytes = await readFile(indexPath), list = JSON.parse(bytes.toString());
  assert.equal(list.length, scenarios.length);
  indexFiles.push({ path: indexPath, sha256: sha(bytes) });
  for (const pointer of list) {
    assert.equal(pointer.exitCode, 0); assert.equal(pointer.passed, true);
    const bytes = await readFile(pointer.path), e = JSON.parse(bytes.toString());
    assert.equal(sha(bytes), pointer.sha256);
    assert.equal(e.protocol, 'legacy-integration-native-v1'); assert.equal(e.passed, true);
    assert.equal(e.failure, undefined); assert.equal(e.realProviderCalls, 0);
    assert.equal(e.evaluatedCaseWrites, 0); assert.equal(e.nativeSdkRequestsInThisProbe, 0);
    assert.equal(e.actualCurrentNativeService, true); assert.equal(e.originalCaptureHasNativeSdk, true);
    assert.equal(e.grantsAcceptance, false); assert.equal(e.originalUnchanged, true);
    assert(['source', 'dist'].includes(e.runtime) && scenarios.includes(e.scenario));
    const key = e.runtime + ':' + e.scenario;
    assert(!seen.has(key)); seen.add(key);
    assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
    for (const original of e.sourceAtStart) {
      assert.equal(sha(await readFile(join(workspace, original.path))), original.sha256);
      sourceIdentities++;
    }
    if (e.runtime === 'dist') {
      const f = e.facadeReceipt, bytes = await readFile(f.copy);
      assert.equal(sha(bytes), f.copiedSha256);
      assert.equal(sha(bytes.subarray(0, f.originalBytes)), f.originalSha256);
      assert.deepEqual(bytes.subarray(0, f.originalBytes), await readFile(join(workspace, 'dist/agent/server.js')));
      assert.equal(bytes.subarray(f.originalBytes).toString(), f.appendedExports);
    }
    const originalBytes = await readFile(e.capturePath), original = JSON.parse(originalBytes.toString());
    assert.equal(sha(originalBytes), e.captureSha256);
    assert.equal(original.kind, 'unbilled-native-source-integration');
    assert.equal(original.loopbackOnly, true); assert.equal(original.paidCalls, 0);
    const publishedBytes = await readFile(join(workspace, e.publishedAuditPath));
    assert.equal(sha(publishedBytes), e.publishedAuditSha256);
    const historical = JSON.parse(publishedBytes.toString()).cases.find((c: any) => c.evidencePath === e.capturePath);
    assert(historical && historical.state === 'green' && historical.evidenceSha256 === e.captureSha256);
    const originalDb = await db(e.originalDb);
    assert.equal(originalDb.sha256, e.originalDbSha256);
    for (const [kind, originals] of Object.entries(original.records) as Array<[string, any[]]>)
      for (const item of originals) assert.deepEqual(value(originalDb.rows, kind, item.id, original.owner), item);
    const t = e.originalTask, owner = original.owner;
    assert.equal(t.status, 'merged'); assert(t.changes.length > 0 && t.sourceSubmission && t.runtimeAttempt);
    assert.equal(t.integratedDelivery, undefined);
    assert.deepEqual(value(originalDb.rows, 'subagent-task', t.id, owner), t);
    assert.deepEqual(value(originalDb.rows, 'shared-checkpoint', t.checkpointId, owner), e.originalCheckpoint);
    assert.equal(e.originalCheckpoint.status, 'applied');
    const attempt = value(originalDb.rows, 'subagent-execution-attempt', t.runtimeAttempt.id, owner);
    const { sha256: attemptHash, ...attemptBody } = attempt;
    assert.equal(hash(attemptBody), attemptHash); assert.equal(attempt.taskId, t.id);
    assert.deepEqual(attempt.attempt, t.runtimeAttempt); assert.deepEqual(attempt.goalBinding, t.goalBinding);
    const base = value(originalDb.rows, 'subagent-base', t.id, owner).snapshot;
    assert.equal(hash(base.files), base.sha256); assert.equal(base.sha256, t.baseSha256);
    assert.equal(base.sha256, t.sourceBinding.sourceSha256);
    const submission = value(originalDb.rows, 'subagent-source-submission', t.sourceSubmission.ref, owner);
    const { id: submissionId, sha256: submissionHash, ...submissionBody } = submission;
    assert.equal(hash(submissionBody), submissionHash);
    assert.equal(submissionId, hash(['subagent-source-submission-v1', owner, submissionHash]));
    assert.equal(submission.sha256, t.sourceSubmission.sha256);
    assert.equal(submission.sourceSha256, t.branchSha256); assert.equal(submission.attemptId, attempt.id);
    await snapshot(original.projectRoot, e.originalMain);
    await snapshot(original.branchRoot, e.originalBranch);
    if (!auditedOriginals.has(e.capturePath)) {
      auditedOriginals.add(e.capturePath);
      const records = original.records;
      for (const head of records['trace-head']) {
        const chain = records['trace-event'].filter((v: any) => v.traceId === head.id)
          .sort((a: any, b: any) => a.sequence - b.sequence);
        let previous = '';
        for (const [i, event] of chain.entries()) {
          const { hash: eventHash, ...body } = event;
          assert.equal(event.sequence, i + 1); assert.equal(hash(body), eventHash);
          assert.equal(event.previousHash, previous); previous = eventHash;
          if (event.payloadRef) {
            const payload = value(originalDb.rows, 'trace-payload', event.payloadRef, owner);
            assert.equal(sha(payload.text), payload.sha256); assert.equal(payload.sha256, event.payloadSha256);
          }
        }
        assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
        originalTraceEvents += chain.length;
      }
      assert.equal(records['trace-event'].filter((ev: any) => ev.kind === 'model.request').length,
        original.rawRequests.length);
      for (const [i, request] of original.rawRequests.entries()) {
        const gateway = original.gatewayRawRequests[i];
        assert.equal(sha(request.body), request.sha256); assert.equal(Buffer.byteLength(request.body), request.bytes);
        assert.equal(sha(gateway.body), gateway.sha256); assert.equal(Buffer.byteLength(gateway.body), gateway.bytes);
      }
      originalRequests += original.rawRequests.length;
    }
    const current = await db(join(e.root, 'agent/local.sqlite'));
    assert.deepEqual(current.rows, e.points);
    assert(e.operations.every((o: any) => !o.root.startsWith(original.projectRoot) &&
      !o.root.startsWith(original.branchRoot)));
    await snapshot(join(e.root, 'main'), e.mainSource); await snapshot(join(e.root, 'branch'), e.branchSource);
    const unchanged = e.beforeRows.filter((r: any) => !(r.kind === 'subagent-task' && r.id === t.id));
    if (e.scenario === 'valid') {
      assert.equal(e.actualCurrentNativeTool, true); assert.equal(e.toolCalls.length, 1);
      const tool = e.toolCalls[0];
      assert.equal(tool.name, 'verify_subagent_result'); assert.equal(tool.parameters.properties.taskId.format, 'uuid');
      assert.deepEqual(tool.args, { taskId: t.id }); assert.equal(tool.result.details?.failed, undefined);
      assert.deepEqual(e.afterRows.filter((r: any) => !(r.kind === 'subagent-task' && r.id === t.id) &&
        r.kind !== 'subagent-integrated-delivery-v1'), unchanged);
      const delivery = e.delivery, { id, sha256, ...body } = delivery;
      assert.equal(hash(body), sha256); assert.equal(id, hash([delivery.protocol, owner, sha256]));
      assert.deepEqual(value(current.rows, 'subagent-integrated-delivery-v1', id, owner), delivery);
      assert.equal(delivery.taskBindingSha256, binding(owner, t));
      const revalidation = delivery.revalidation;
      assert.equal(revalidation.protocol, 'subagent-integrated-revalidation-v1');
      assert.deepEqual(revalidation.originalTask, publicTask(t));
      assert.equal(revalidation.originalTaskSha256, hash(publicTask(t)));
      assert.equal(revalidation.originalCheckpointSha256, hash(e.originalCheckpoint));
      assert.equal(revalidation.verifier.runId, e.main.id);
      assert.equal(revalidation.verifier.sourceSha256, e.mainSource.sha256);
      assert.equal(delivery.verifier.runId, t.verifiedRunId); assert.equal(delivery.verifier.at, t.verifiedAt);
      assert.equal(delivery.verifier.sourceSha256, t.verifiedProjectSha256);
      assert.equal(revalidation.filesApplied, false);
      assert.deepEqual({ ...t, integratedDelivery: e.task.integratedDelivery, updatedAt: e.task.updatedAt }, e.task);
      assert.deepEqual(value(current.rows, 'subagent-task', t.id, owner), e.task);
      const { verification: _, ...visibleResult } = JSON.parse(tool.result.content[0].text);
      assert.deepEqual(visibleResult, publicTask(e.task));
      assert.deepEqual(value(current.rows, 'shared-checkpoint', t.checkpointId, owner), e.originalCheckpoint);
      assert.deepEqual(value(current.rows, 'subagent-execution-attempt', t.runtimeAttempt.id, owner), attempt);
      assert.deepEqual(e.consumption.deliveries, [delivery]);
      assert.equal(e.consumption.baselineSha256, e.consumer.baseSha256);
      assert.equal(e.consumer.dependsOn[0], t.id);
      assert.equal(value(current.rows, 'subagent-base', e.consumer.id, owner).snapshot.sha256, e.consumer.baseSha256);
      const privateProject = value(current.rows, 'project', e.consumer.id, owner);
      assert(privateProject.root.startsWith(e.root + '/'));
      for (const file of delivery.files) {
        const actual = await readFile(join(privateProject.root, file.path));
        assert.equal(sha(actual), file.sha256); assert.equal(actual.length, file.bytes);
      }
      for (const point of current.rows.filter((r: any) => r.kind === 'subagent-memory-checkpoint')) {
        const { id, sha256, ...body } = JSON.parse(point.data);
        assert.equal(sha(canonical(body)), sha256); assert.equal(id, sha256); currentMemoryCheckpoints++;
      }
      assert.equal(e.events.filter((ev: any) => ev.type === 'subagent.integrated_delivery_revalidated').length, 1);
      currentReceipts++; currentConsumers++;
    } else {
      assert.equal(e.refusal.statusCode, 409);
      assert.equal(current.rows.filter((r: any) => r.kind === 'subagent-integrated-delivery-v1').length, 0);
      const expected = structuredClone(e.beforeRows);
      if (e.scenario === 'task-race' || e.scenario === 'checkpoint-race') {
        const kind = e.scenario === 'task-race' ? 'subagent-task' : 'shared-checkpoint';
        const replacement = e.faults.find((f: any) => f.kind === e.scenario).changed;
        expected.find((r: any) => r.kind === kind && r.id === replacement.id).data = JSON.stringify(replacement);
      }
      assert.deepEqual(e.afterRows, expected);
    }
    captures.push({ path: pointer.path, sha256: sha(bytes), runtime: e.runtime, scenario: e.scenario,
      database: { path: join(e.root, 'agent/local.sqlite'), sha256: current.sha256 },
      originalDatabaseSha256: originalDb.sha256, status: e.scenario === 'valid' ? 'revalidated-and-consumed' : 'refused' });
  }
}
assert.equal(seen.size, scenarios.length * 2);
const report = { protocol: 'legacy-integration-native-audit-v1', passed: true,
  inputs: indexFiles, captures, totals: { captures: captures.length, currentReceipts, currentConsumers,
    sourceIdentities, currentMemoryCheckpoints, uniqueOriginalSdkCaptures: auditedOriginals.size,
    originalRequests, originalTraceEvents, currentSdkRequests: 0 },
  coverage: 'current native Main tool/service and isolated consumer; original SDK merge independently authenticated',
  remaining: ['dependency waiting and automatic downstream preparation', 'full playable audiovisual functional slice',
    'D08 local compatible Goal/contract migration', 'simple-instruction autonomous whole game verification'],
  realProviderCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false };
const bytes = JSON.stringify(report, null, 2) + '\n';
await writeFile(output, bytes, { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output, sha256: sha(bytes), ...report.totals, passed: true }));
