// Independent auditor: builtins only, never imports the production verifier.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
const [output, ...paths] = process.argv.slice(2);
assert(output && paths.length === 18, 'Supply the final 12 request, 4 crash and 2 lease captures');
const workspace = resolve(import.meta.dirname, '..');
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const jsonHash = (v: unknown) => sha(JSON.stringify(v));
const canonical = (v: any): string => Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']' :
  v && typeof v === 'object' ? '{' + Object.entries(v).filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => JSON.stringify(key) + ':' + canonical(value)).join(',') + '}' : JSON.stringify(v);
const digest = (v: unknown) => sha(canonical(v));
const sealed = (value: any, sorted = false) => {
  const { sha256, ...body } = value;
  assert.equal(sorted ? digest(body) : jsonHash(body), sha256);
};
const matrix = new Set<string>(), captures: any[] = [];
let originals = 0, http = 0, sdkRequests = 0, checkedCheckpoints = 0, checkedAttempts = 0;
for (const path of paths) {
  const bytes = await readFile(path), e = JSON.parse(bytes.toString());
  assert.equal(e.passed, true); assert.equal(e.realProviderCalls, 0);
  assert.equal(e.evaluatedCaseWrites, 0); assert.equal(e.fullGoalComplete, false);
  assert(['source', 'dist'].includes(e.runtime));
  const records = (kind: string) => e.rows.filter((r: any) => r.kind === kind)
    .map((r: any) => JSON.parse(r.data));
  const record = (kind: string, id: string) => {
    const rows = records(kind).filter((r: any) => r.id === id);
    assert.equal(rows.length, 1, `${kind}:${id}`); return rows[0];
  };
  for (const original of e.originals) {
    assert.equal(sha(await readFile(join(workspace, original.path))), original.sha256, original.path);
    originals++;
  }
  for (const attempt of records('subagent-execution-attempt')) {
    sealed(attempt); assert.equal(attempt.id, attempt.attempt.id);
    assert.equal(attempt.agentId, attempt.taskId);
    checkedAttempts++;
  }
  for (const checkpoint of records('subagent-memory-checkpoint')) {
    const { id, sha256, ...body } = checkpoint;
    assert.equal(id, sha256); assert.equal(digest(body), sha256);
    assert.equal(digest(checkpoint.binding), checkpoint.bindingSha256);
    assert.equal(checkpoint.grantsAcceptance, false); assert.equal(checkpoint.grantsPermissions, false);
    const manifest = record('subagent-memory-transcript', checkpoint.transcript.ref);
    sealed(manifest, true);
    const raw = Buffer.concat(manifest.chunks.map((ref: string) => {
      const chunk = record('subagent-memory-chunk', ref); sealed(chunk, true);
      const bytes = Buffer.from(chunk.base64, 'base64');
      assert.equal(bytes.length, chunk.bytes); assert.equal(sha(bytes), chunk.rawSha256);
      return bytes;
    }));
    assert.equal(raw.length, checkpoint.transcript.bytes);
    assert.equal(sha(raw), checkpoint.transcript.sha256);
    assert.equal(raw.length, manifest.bytes); assert.equal(sha(raw), manifest.rawSha256);
    JSON.parse(raw.toString());
    checkedCheckpoints++;
  }
  let key: string;
  if (e.protocol === 'native-goal-request-intent-v1') {
    key = e.runtime + ':request:' + e.scenario;
    const b = e.before, a = e.after, run = record('run', e.responseRun.id);
    assert.deepEqual(run, e.responseRun);
    assert.deepEqual(record('agent-goal', a.goal.id), a.goal);
    assert.deepEqual(b.tasks.map((t: any) => t.status).sort(), ['queued', 'running', 'running']);
    assert.equal(b.childCount, 2);
    assert.equal(b.observations.filter((o: any) => o.activity.workerStarted).length, 2);
    assert.deepEqual(records('subagent-task').sort((a: any, b: any) => a.id.localeCompare(b.id)),
      a.tasks.toSorted((a: any, b: any) => a.id.localeCompare(b.id)));
    let classifications = 0;
    for (const request of e.provider) {
      const systems = request.body.messages.filter((m: any) => m.role === 'system')
        .map((m: any) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
      if (request.body.response_format?.type === 'json_object') {
        assert(systems.includes('目标调度助手'));
        assert.equal(request.body.tools?.length ?? 0, 0);
        classifications++;
      } else assert(systems.includes('你是 LightMao 的独立子 Agent'));
      sdkRequests++;
    }
    const modelRouted = e.originals.some((item: { path: string }) => item.path === 'apps/agent/intent-model.ts');
    assert.equal(classifications, !modelRouted || e.scenario === 'explicit-query' ? 0 : 1);
    assert.equal(e.provider.length, 2 + classifications);
    if (['query', 'explicit-query', 'continue'].includes(e.scenario)) {
      assert.equal(a.goal.contractHash, b.goal.contractHash);
      assert.equal(a.goal.contractVersion, b.goal.contractVersion);
      assert.deepEqual(a.goal.userConstraints, b.goal.userConstraints);
      assert.deepEqual(a.contracts, b.contracts);
      assert.deepEqual(a.tasks, b.tasks);
      assert.deepEqual(a.attempts, b.attempts);
      assert.deepEqual(a.cancellations, b.cancellations);
    } else if (e.scenario === 'cancel') {
      assert.equal(a.goal.status, 'paused'); assert.equal(a.goal.contractHash, b.goal.contractHash);
      assert(a.tasks.every((t: any) => t.status === 'cancelled' && t.cancellation.origin === 'user'));
    } else {
      assert.equal(a.goal.contractVersion, b.goal.contractVersion + 1);
      assert(a.tasks.every((t: any) => t.status === 'cancelled'));
      const posted = e.http.find((r: any) => r.url.endsWith('/runs') && r.method === 'POST');
      assert.equal(a.goal.userConstraints.at(-1).text, posted.payload.prompt);
    }
    if (['query', 'explicit-query'].includes(e.scenario)) {
      assert.deepEqual(a.goal, b.goal); assert.equal(a.mainCount, 0);
      assert.equal(run.toolCount, 0); assert.equal(run.status, 'completed');
      const events = records('event').filter((r: any) => r.runId === run.id).sort((a: any, b: any) => a.seq - b.seq);
      const facts = events.find((r: any) => r.type === 'goal.progress').data.snapshot;
      assert.equal(facts.source, 'local-host-records'); assert.equal(facts.grantsAcceptance, false);
      assert.equal(facts.goal.contractHash, b.goal.contractHash);
      assert.deepEqual(facts.children.map((c: any) => c.status).sort(), ['queued', 'running', 'running']);
      const intent = events.find((r: any) => r.type === 'goal.request').data;
      assert.equal(intent.action, 'query'); assert.equal(intent.modelRequested, classifications === 1); assert(intent.reason);
      const stream = e.http.find((r: any) => r.url.endsWith('/stream'));
      assert(stream);
      assert.deepEqual(stream.body.split('\n').filter((line: string) => line.startsWith('data: '))
        .map((line: string) => JSON.parse(line.slice(6))), events);
      assert.equal(events.filter((r: any) => r.type === 'text.delta').map((r: any) => r.data.delta).join(''), run.text);
    }
    for (const request of e.http) { assert.equal(request.statusCode, 200); http++; }
  } else if (e.protocol === 'native-subagent-recovery-boundary-v1') {
    key = e.runtime + ':crash:' + e.scenario;
    assert.equal(e.childModelStub, true);
    assert.deepEqual(e.processLogs.map((p: any) => [p.phase, p.code, p.signal]),
      [['first', null, 'SIGKILL'], [e.scenario, null, 'SIGKILL'], ['final', 0, null]]);
    const [first, second, final] = e.captures;
    assert.deepEqual(e.captures.map((c: any) => c.type), ['ready', 'ready', 'complete']);
    const task = record('subagent-task', final.data.task.id);
    assert.equal(task.id, first.data.task.id); assert.equal(task.id, second.data.task.id);
    assert.equal(task.status, 'reported'); assert.equal(task.runtimeAttempt.number, 3);
    assert.equal(record('fixture-effect', 'one-local-write').count, 1);
    assert.equal(final.data.source, first.data.source);
    assert.deepEqual(final.data.externalTasks, first.data.externalTasks);
    const checkpoint = record('subagent-memory-checkpoint', task.memory.checkpointId);
    assert.equal(checkpoint.boundary.attemptId, task.runtimeAttempt.id);
    assert.equal(checkpoint.source.branchSha256, task.memory.sourceSha256);
    const attempts = records('subagent-execution-attempt').sort((a: any, b: any) => a.attempt.number - b.attempt.number);
    assert.equal(attempts.length, 3);
    for (let i = 1; i < attempts.length; i++) {
      const current = attempts[i], previous = attempts[i - 1];
      assert.equal(current.attempt.previousAttemptId, previous.id);
      assert.equal(record('subagent-memory-checkpoint', current.attempt.resumedFrom).boundary.attemptId, previous.id);
    }
    if (e.scenario === 'checkpoint-commit') {
      assert.equal(second.data.transactionOpen, false);
      assert.equal(second.data.task.memory.checkpointId, second.data.checkpoint.id);
    } else assert.equal(second.data.checkpoint.boundary.attemptId, second.data.task.runtimeAttempt.id);
  } else {
    assert.equal(e.protocol, 'native-queued-lease-recovery-v1');
    key = e.runtime + ':lease';
    assert.equal(e.childModelStub, true);
    const [queued, expired, interrupted, delivered] = e.stages, original = queued.task;
    assert.equal(original.status, 'queued'); assert.equal(original.turns, 0);
    assert.equal(original.runtimeAttempt, undefined); assert.equal(original.memory, undefined);
    assert.equal(queued.observation.activity.workerStarted, false); assert.equal(queued.starts.length, 2);
    assert.equal(expired.task.id, original.id);
    for (const ref of original.leases) {
      const lease = expired.leases.find((l: any) => l.id === ref.id);
      assert(Date.parse(lease.expiresAt) <= Date.parse(expired.at));
    }
    assert.equal(interrupted.task.status, 'interrupted');
    assert.equal(interrupted.task.cancellation.code, 'LEASE_FENCED');
    assert.equal(interrupted.observation.activity.workerAttached, false);
    assert.equal(interrupted.observation.settlement.settled, false);
    assert.equal(delivered.task.id, original.id); assert.equal(delivered.task.status, 'reported');
    assert.equal(delivered.task.runtimeAttempt.number, 1);
    assert.equal(e.starts.filter((s: any) => s.taskId === original.id).length, 1);
    const cancellation = record('subagent-cancellation', original.id); sealed(cancellation);
    assert.deepEqual(cancellation, interrupted.cancellations.find((c: any) => c.id === original.id));
    assert.equal(cancellation.cancellation.origin, 'host');
    const recovery = record('subagent-queued-recovery', delivered.task.queuedRecoveryRef); sealed(recovery);
    assert.equal(recovery.originalTaskSha256, jsonHash(recovery.originalTask));
    assert.equal(recovery.cancellationSha256, cancellation.sha256);
    assert.equal(delivered.task.runtimeAttempt.queuedRecoveryRef, recovery.id);
  }
  assert(!matrix.has(key)); matrix.add(key);
  captures.push({ key, path, sha256: sha(bytes), originals: e.originals.length });
}
for (const runtime of ['source', 'dist']) {
  for (const scenario of ['query', 'explicit-query', 'mixed-amendment', 'continue', 'amend', 'cancel'])
    assert(matrix.has(runtime + ':request:' + scenario));
  for (const scenario of ['attempt-boundary', 'checkpoint-commit'])
    assert(matrix.has(runtime + ':crash:' + scenario));
  assert(matrix.has(runtime + ':lease'));
}
const result = { protocol: 'goal-request-recovery-audit-v1', captures,
  counts: { captures: captures.length, originals, http, sdkRequests, checkedCheckpoints, checkedAttempts },
  originalRowsAuthenticated: true, independentBuiltinsOnly: true, realProviderCalls: 0,
  fullGoalComplete: false, limitations: [
    'F01 uses actual localhost API/SDK worker requests; the idle Main query makes no model request.',
    'F02/F03 use local runChild stubs on actual source/bundled host persistence, not real model judgments.',
    'External job IDs in F02 are fixture-authored preserved data; no actual paid side effect is replayed.',
    'These boundaries do not certify gameplay, audiovisual fidelity or whole-game completion.',
  ] };
await writeFile(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ output, sha256: sha(await readFile(output)), counts: result.counts }));
