import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Store, TRACE_RECOVERY_INDEX, TRACE_RECOVERY_JSON } from '../packages/shared/store.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import type { TraceEvent } from '../packages/shared/trace.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import {
  observeUnexecutedSubagentCalls,
  isUnexecutedSubagentCall,
} from '../apps/agent/unexecuted-subagent-call.ts';
import {
  collectGoalRecoveryQuarantines,
  collectGoalRecoveryResolutions,
} from '../apps/agent/goal-recovery-host.ts';

async function fixture(
  t: TestContext,
  options: { executed?: boolean; stopReason?: string; args?: unknown } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-unexecuted-')),
    store = new Store(join(dir, 'local.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const owner = randomUUID(),
    run = randomUUID(),
    task: SubAgentTask = {
      id: randomUUID(),
      projectId: randomUUID(),
      sessionId: randomUUID(),
      parentRunId: randomUUID(),
      status: 'interrupted',
      goalBinding: { goalId: randomUUID(), contractHash: 'a'.repeat(64) },
      window: 1,
      role: { id: 'assets', name: 'Assets', kind: 'implementer', writePaths: ['handoffs/assets/'] },
      objective: 'Produce reference-backed art',
      acceptance: 'Actual reference comparison',
      writePaths: ['handoffs/assets/'],
      dependsOn: [],
      maxTurns: 4,
      turns: 70,
      summary: 'Interrupted fixture',
      changes: [],
      leases: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  const archive = new ToolContextArchive(store),
    call = { id: 'partial-write', name: 'write_file', arguments: {} },
    scope = { ownerId: owner, projectId: task.id, sessionId: task.id, runId: run };
  const initial = archive.begin(scope, call, new Date().toISOString()),
    detail = { ...initial, state: 'unknown' as const };
  store.put('tool-detail', owner, detail);
  const traces = new TraceService(store);
  traces.start(
    { owner, project: task.projectId, session: task.sessionId, run: task.id },
    { kind: 'subagent', parentTraceId: task.parentRunId, goalId: task.goalBinding!.goalId },
  );
  traces.append(owner, task.id, {
    kind: 'model.attempt.started',
    name: 'conversation',
    spanId: 'step',
    status: 'running',
    payload: { model: 'unbilled' },
  });
  traces.append(owner, task.id, {
    kind: 'model.request',
    name: 'wire',
    spanId: 'step',
    payload: { messages: [], tools: [{ function: { name: 'write_file' } }] },
  });
  const stopped = options.stopReason || 'aborted';
  const finished = traces.append(owner, task.id, {
    kind: 'model.attempt.finished',
    name: 'conversation',
    spanId: 'step',
    status: stopped,
    payload: {
      stopReason: stopped,
      content: [{ type: 'toolCall', ...call, arguments: options.args ?? {} }],
    },
  });
  if (options.executed)
    traces.event(owner, task.id, 'tool.started', { toolCallId: call.id, name: call.name, detail });
  traces.event(owner, task.id, 'run.finished', { status: 'interrupted' });
  const runs = new Set([run]),
    observe = () => observeUnexecutedSubagentCalls(store, owner, task, runs, [detail]);
  return {
    store,
    owner,
    run,
    task,
    detail,
    traces,
    finished,
    observe,
    runs,
    payload: store.get<{ id: string; text: string }>('tool-payload', detail.id, owner)!,
  };
}

test('a closed hash-verified aborted draft resolves the false recovery barrier through a separate nonexecution receipt, preserving the original unknown archive', async (t) => {
  const f = await fixture(t),
    before = f.store.get('tool-detail', f.detail.id, f.owner),
    payload = f.store.get('tool-payload', f.detail.id, f.owner);
  const [proof] = f.observe();
  assert(proof);
  assert.equal(proof.dispatch, 'not_started');
  assert.equal(proof.feeState, 'not-assessed');
  assert.equal(proof.replayAllowed, false);
  assert(isUnexecutedSubagentCall(proof, f.owner, f.detail));
  assert(!isUnexecutedSubagentCall(structuredClone(proof), f.owner, f.detail));
  const prior = collectGoalRecoveryQuarantines({
    ownerId: f.owner,
    runIds: f.runs,
    projectIds: new Set([f.task.id]),
    external: [],
    tools: [{ detail: f.detail, payload: f.payload }],
  });
  assert.equal(prior.length, 1);
  const tools = [{ detail: f.detail, payload: f.payload, notDispatched: proof }];
  assert.deepEqual(
    collectGoalRecoveryQuarantines({
      ownerId: f.owner,
      runIds: f.runs,
      projectIds: new Set([f.task.id]),
      external: [],
      tools,
    }),
    [],
  );
  const [resolution] = collectGoalRecoveryResolutions(prior, [], tools);
  assert.equal(resolution.status, 'failed');
  assert.equal(resolution.receiptRef, proof.id);
  assert.deepEqual(f.store.get('tool-detail', f.detail.id, f.owner), before);
  assert.deepEqual(f.store.get('tool-payload', f.detail.id, f.owner), payload);
  assert.equal(f.observe()[0].id, proof.id);
  assert.equal(f.store.list('unexecuted-subagent-call-v1', f.owner).length, 1);
});

test('real dispatch, successful/truncated output and different arguments remain unknown; missing evidence is never absence of execution', async (t) => {
  for (const options of [
    { executed: true },
    { stopReason: 'toolUse' },
    { stopReason: 'length' },
    { args: { path: 'different', content: 'x' } },
  ]) {
    const f = await fixture(t, options);
    assert.deepEqual(f.observe(), []);
    assert.equal(f.store.list('unexecuted-subagent-call-v1', f.owner).length, 0);
  }
});

test('foreign scopes, missing/corrupt trace links or payloads and an open trace cannot certify a draft', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(
    observeUnexecutedSubagentCalls(f.store, 'foreign', f.task, f.runs, [f.detail]),
    [],
  );
  assert.deepEqual(
    observeUnexecutedSubagentCalls(
      f.store,
      f.owner,
      { ...f.task, projectId: randomUUID() },
      f.runs,
      [f.detail],
    ),
    [],
  );
  assert.deepEqual(
    observeUnexecutedSubagentCalls(f.store, f.owner, f.task, new Set(), [f.detail]),
    [],
  );
  const event = f.store.get<TraceEvent>('trace-event', f.finished.id, f.owner)!;
  assert.throws(
    () => f.store.put('trace-event', f.owner, { ...event, hash: 'f'.repeat(64) }),
    /immutable trace/,
  );
  // Fault injection beyond the normal immutable SQL boundary, only in this
  // disposable fixture, exercises the reader's independent hash validation.
  f.store.db.exec('DROP TRIGGER immutable_trace_event_update');
  f.store.put('trace-event', f.owner, { ...event, hash: 'f'.repeat(64) });
  assert.deepEqual(f.observe(), []);
  f.store.put('trace-event', f.owner, event);
  const p = f.store.get<{ id: string; text: string; sha256: string }>(
    'trace-payload',
    event.payloadRef!,
    f.owner,
  )!;
  f.store.put('trace-payload', f.owner, { ...p, text: p.text + ' ' });
  assert.deepEqual(f.observe(), []);
  f.store.put('trace-payload', f.owner, p);
  const head = f.traces.head(f.owner, f.task.id);
  f.store.put('trace-head', f.owner, { ...head, status: 'running' });
  assert.deepEqual(f.observe(), []);
});

test('a later live attempt retains the verified closed prefix, while altered original execution evidence invalidates the cached receipt', async (t) => {
  const f = await fixture(t),
    [proof] = f.observe();
  assert(proof);
  f.traces.event(f.owner, f.task.id, 'run.resumed', { status: 'running' });
  assert.equal(f.observe()[0].id, proof.id);
  const original = f.store.get<TraceEvent>('trace-event', f.finished.id, f.owner)!;
  f.store.db.exec('DROP TRIGGER immutable_trace_event_update');
  f.store.put('trace-event', f.owner, { ...original, previousHash: 'b'.repeat(64) });
  assert.deepEqual(f.observe(), []);
});

test('task-prefix proof queries use the partial trace index and an aborted signal never manufactures a receipt', async (t) => {
  const f = await fixture(t),
    plan = f.store.db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT data FROM records INDEXED BY ${TRACE_RECOVERY_INDEX} WHERE kind='trace-event' AND owner=? AND ${TRACE_RECOVERY_JSON.traceId}=? AND ${TRACE_RECOVERY_JSON.sequence}<=? ORDER BY ${TRACE_RECOVERY_JSON.sequence} LIMIT ?`,
      )
      .all(f.owner, f.task.id, 100, 101);
  assert(JSON.stringify(plan).includes(TRACE_RECOVERY_INDEX));
  const c = new AbortController();
  c.abort();
  assert.throws(() =>
    observeUnexecutedSubagentCalls(f.store, f.owner, f.task, f.runs, [f.detail], c.signal),
  );
  assert.equal(f.store.list('unexecuted-subagent-call-v1', f.owner).length, 0);
});
