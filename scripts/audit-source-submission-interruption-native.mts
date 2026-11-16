import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';

// Original evidence only. Never construct Store, migrate a DB, invoke a worker,
// replay requests, change a task or rewrite any evaluated source.
const { values } = parseArgs({ options: {
  evidence: { type: 'string', multiple: true }, output: { type: 'string' },
} });
assert(values.output && values.evidence?.length);
const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const digest = (v: any) => sha(JSON.stringify(v));
const cases: any[] = [];
for (const path of values.evidence) {
  const bytes = await readFile(resolve(path)), e = JSON.parse(bytes.toString());
  assert.equal(e.kind, 'unbilled-native-source-submission-interruption');
  assert.equal(e.loopbackOnly, true);
  assert.equal(e.paidCalls, 0);
  assert.equal(e.fullGoalComplete, false);
  assert(['before_finalize', 'before_checkpoint'].includes(e.boundary));
  const stop = e.stop ?? 'host_shutdown';
  assert(['host_shutdown', 'user_cancel'].includes(stop));
  const runtime = e.evaluatedRuntime.mode === 'frozen-release'
    ? await authenticateReferenceRuntime(e.evaluatedRuntime.root, e.evaluatedRuntime.sha256) : undefined;
  if (runtime) {
    assert.equal(e.exitAuthentication.sha256, runtime.sha256);
    assert.equal(e.exitAuthentication.fileCount, runtime.fileCount);
  }
  if (e.control) assert(runtime, 'A red control must retain authenticated old runtime bytes');
  const db = new DatabaseSync(join(dirname(resolve(path)), 'agent/local.sqlite'), { readOnly: true });
  db.exec('BEGIN');
  const records = e.records;
  const get = (kind: string, id: string) => {
    const row = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
      .get(kind, id, e.owner) as { data: string } | undefined;
    assert(row, 'Missing original ' + kind + ':' + id);
    return JSON.parse(row.data);
  };
  const payload = (event: any) => {
    const p = get('trace-payload', event.payloadRef);
    assert.equal(sha(p.text), p.sha256);
    assert.equal(p.sha256, event.payloadSha256);
    return JSON.parse(p.text);
  };
  let events = 0, tools = 0;
  try {
    for (const [kind, copies] of Object.entries(records))
      for (const copy of copies as any[]) assert.deepEqual(get(kind, copy.id), copy);
    for (const head of records['trace-head']) {
      const chain = records['trace-event'].filter((v: any) => v.traceId === head.id)
        .sort((a: any, b: any) => a.sequence - b.sequence);
      let previous = '';
      for (const [i, event] of chain.entries()) {
        const { hash, ...body } = event;
        assert.equal(event.sequence, i + 1);
        assert.equal(event.previousHash, previous);
        assert.equal(sha(JSON.stringify(body)), hash);
        previous = hash;
        if (event.payloadRef) payload(event);
      }
      assert.equal(chain.length, head.sequence);
      assert.equal(previous, head.lastHash);
      events += chain.length;
    }
    const requests = records['trace-event'].filter((v: any) => v.kind === 'model.request' && v.traceId === e.taskId)
      .sort((a: any, b: any) => a.sequence - b.sequence);
    assert.equal(requests.length, 3);
    assert.equal(e.rawRequests.length, 3);
    assert.equal(e.gatewayRawRequests.length, 3);
    for (const [i, event] of requests.entries()) {
      const raw = e.rawRequests[i], gateway = e.gatewayRawRequests[i];
      for (const wire of [raw, gateway]) {
        assert.equal(Buffer.byteLength(wire.body), wire.bytes);
        assert.equal(sha(wire.body), wire.sha256);
      }
      const actual = JSON.parse(raw.body), received = JSON.parse(gateway.body), declared = payload(event);
      assert.deepEqual(received.messages, actual.messages);
      assert.deepEqual(received.tools, actual.tools);
      assert.deepEqual(actual.messages, declared.messages);
      assert.deepEqual(actual.tools, declared.tools);
      const http = records['trace-event'].filter((v: any) => v.kind === 'model.http_request' &&
        v.traceId === event.traceId && v.spanId === event.spanId);
      assert.equal(http.length, 1);
      const observation = payload(http[0]);
      assert.match(observation.endpoint.origin, /^http:\/\/127\.0\.0\.1:\d+$/u);
      assert.equal(observation.requestBody.bytes, gateway.bytes);
      assert.equal(observation.requestBody.sha256, gateway.sha256);
    }
    let submitted: any;
    for (const detail of records['tool-detail']) {
      const p = get('tool-payload', detail.id);
      assert.equal(sha(p.text), detail.sha256);
      const original = JSON.parse(p.text);
      assert.equal(original.isError, detail.isError);
      if (detail.toolCallId === 'native-submit') {
        assert.equal(detail.name, 'submit_subagent_source');
        assert.equal(detail.isError, false);
        const result = JSON.parse(original.result.content[0].text);
        assert.equal(result.submitted, true);
        assert.equal(result.readyToYield, true);
        assert.equal(result.grantsAcceptance, false);
        submitted = original.result.details.sourceSubmission;
        assert.deepEqual(result.remaining, original.arguments.remaining);
        assert.deepEqual(result.remaining, submitted.remaining);
      }
      tools++;
    }
    assert(submitted);
    const record = get('subagent-source-submission', submitted.ref);
    const { id, sha256, ...body } = record;
    assert.equal(digest(body), sha256);
    assert.equal(id, digest(['subagent-source-submission-v1', e.owner, sha256]));
    assert.equal(sha256, submitted.sha256);
    const task = get('subagent-task', e.taskId);
    assert.deepEqual(task, e.restarted);
    assert.equal(record.ownerId, e.owner);
    assert.equal(record.taskId, task.id);
    assert.equal(record.branchProjectId, task.id);
    assert.equal(record.projectId, e.projectId);
    assert.equal(record.sessionId, e.sessionId);
    assert.equal(record.attemptId, task.runtimeAttempt.id);
    assert.deepEqual(record.goalBinding, task.goalBinding);
    assert.equal(record.contractSha256, task.sourceBinding.contractSha256);
    assert.equal(record.acceptanceSha256, sha(task.acceptance));
    assert.equal(record.taskBindingSha256, digest({ role: task.role, objective: task.objective,
      acceptance: task.acceptance, writePaths: task.writePaths, dependsOn: task.dependsOn,
      goalBinding: task.goalBinding, sourceBinding: task.sourceBinding, baseSha256: task.baseSha256 }));
    assert.deepEqual(record.writePaths, task.writePaths);
    assert.equal(record.sourceSha256, submitted.sourceSha256);
    assert.deepEqual(record.remaining, submitted.remaining);
    assert.equal(record.grantsAcceptance, false);
    assert.equal(record.status, 'needs_parent');
    const attempt = get('subagent-execution-attempt', task.runtimeAttempt.id);
    const { sha256: attemptSha, ...attemptBody } = attempt;
    assert.equal(digest(attemptBody), attemptSha);
    assert.deepEqual(attempt.attempt, task.runtimeAttempt);
    const attemptStop = get('subagent-attempt-stop', task.interruptionRef);
    const { sha256: stopSha, ...stopBody } = attemptStop;
    assert.equal(digest(stopBody), stopSha);
    assert.equal(attemptStop.attemptId, record.attemptId);
    assert.equal(attemptStop.taskId, task.id);
    assert.equal(task.status, stop === 'user_cancel' ? 'cancelled' : 'interrupted');
    assert.equal(attemptStop.cancellation.origin, stop === 'user_cancel' ? 'user' : 'host');
    const cancellation = get('subagent-cancellation', task.id);
    const { sha256: cancellationSha, ...cancellationBody } = cancellation;
    assert.equal(digest(cancellationBody), cancellationSha);
    assert.deepEqual(cancellation.cancellation, task.cancellation);
    assert.equal(task.cancellation.code, stop === 'user_cancel' ? 'EXPLICIT_FIXTURE_CANCEL' : 'SERVICE_SHUTDOWN');
    const base = get('subagent-base', task.id).snapshot;
    assert.equal(digest(base.files), base.sha256);
    assert.equal(base.sha256, record.baseSha256);
    const privateProject = get('project', task.id), main = get('project', e.projectId);
    const snapshot = await snapshotEngineProject(privateProject.root, false, false);
    assert.equal(digest(e.sourceBefore.files), e.sourceBefore.sha256);
    assert.deepEqual(snapshot.files, e.sourceAfter.files);
    assert.equal(snapshot.sha256, record.sourceSha256);
    assert.deepEqual(e.sourceBefore, e.sourceAfter);
    assert.deepEqual(record.files, snapshot.files.filter((f: any) =>
      task.writePaths.some((p: string) => p === f.path || p.endsWith('/') && f.path.startsWith(p))));
    const before = new Map(base.files.map((f: any) => [f.path, f.sha256]));
    const changes = record.files.filter((f: any) => before.get(f.path) !== f.sha256)
      .map((f: any) => ({ path: f.path, before: before.get(f.path) ?? null, after: f.sha256 }));
    const mainSnapshot = await snapshotEngineProject(main.root, false, false);
    assert(!mainSnapshot.files.some(f => f.path === 'gameplay/game.js'), 'The stopped task must not apply itself');
    assert.equal(e.beforeShutdown.status, 'running');
    assert.equal(e.atBoundary.status, 'running');
    if (e.control) {
      assert.equal(task.sourceSubmission, undefined);
      assert.equal(task.branchSha256, undefined);
      assert.deepEqual(task.changes, []);
      assert.equal(e.reading, undefined);
      assert.deepEqual(e.obligations.tasks, []);
    } else {
      assert.deepEqual(e.beforeShutdown.sourceSubmission, submitted);
      assert.deepEqual(e.atBoundary.sourceSubmission, submitted);
      assert.deepEqual(task.sourceSubmission, submitted);
      assert.equal(task.branchSha256, record.sourceSha256);
      assert.deepEqual(task.changes, changes);
      assert.deepEqual(e.reading.remaining, record.remaining);
      assert.equal(e.reading.grantsAcceptance, false);
      assert.deepEqual(e.obligations.tasks[0].remaining, record.remaining);
      const parentRead = JSON.parse(e.parentRead.content[0].text);
      assert.equal(parentRead.taskStatus, task.status);
      assert.equal(parentRead.status, 'sealed');
      assert.deepEqual(parentRead.sourceSubmission, e.reading);
    }
    assert.deepEqual(task.runtimeAttempt, e.beforeShutdown.runtimeAttempt);
    assert.equal(task.acceptance, e.beforeShutdown.acceptance);
    const goal = get('agent-goal', task.goalBinding.goalId);
    assert.equal(goal.objective, get('collaboration-plan', e.sessionId).objective);
    assert.equal(goal.contractHash, task.goalBinding.contractHash);
    assert.notEqual(goal.status, 'completed');
    cases.push({ evidence: resolve(path), evidenceSha256: sha(bytes), boundary: e.boundary, stop,
      control: e.control, evaluatedRuntime: e.evaluatedRuntime, taskId: task.id, taskStatus: task.status,
      attemptId: record.attemptId, submissionRef: id, submissionSha256: sha256,
      sourceSha256: snapshot.sha256, stopRef: task.interruptionRef,
      sourceVisibleAfterRestart: !e.control, events, toolArchives: tools, requests: 3, paidCalls: 0 });
  } finally { db.exec('COMMIT'); db.close(); }
}
await writeFile(resolve(values.output), JSON.stringify({
  protocol: 'source-submission-interruption-native-audit-v1', generatedAt: new Date().toISOString(),
  cases, verification: 'Original read-only SQLite transaction, every copied record and full trace hash chain; native same-span HTTP digests, successful tool, exact source/attempt/contract, stop, restart and parent reading.',
  grantsAcceptance: false, fullGoalComplete: false,
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), cases: cases.length,
  events: cases.reduce((n, c) => n + c.events, 0), paidCalls: 0, fullGoalComplete: false }));
