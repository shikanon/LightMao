import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { SubagentMemoryBinding } from '../packages/shared/subagent-memory.ts';
import {
  SubagentToolObservations,
  subagentToolObservationText,
} from '../apps/agent/subagent-tool-observations.ts';
const binding: SubagentMemoryBinding = {
  version: 1,
  ownerId: 'owner-a',
  projectId: 'project-a',
  sessionId: 'session-a',
  taskId: 'task-a',
  actorId: 'actor-a',
  roleId: 'assets',
  roleHash: 'a'.repeat(64),
  goalBinding: { goalId: 'goal-a', contractHash: 'b'.repeat(64) },
  objective: 'original role only',
  acceptance: 'Main verifies actual assets',
  writePaths: ['handoffs/assets/'],
};
const evidence = { id: 'c'.repeat(64), sha256: 'd'.repeat(64) };
const result = (value: unknown, failed = false) => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
  details: failed ? { failed: true } : {},
});
test('empty legacy host memory has no new receipt and never projects arbitrary progress prose', () => {
  const observations = new SubagentToolObservations(binding);
  assert.equal(subagentToolObservationText(undefined, binding), undefined);
  assert.equal(subagentToolObservationText(observations.snapshot(), binding), undefined);
  assert.equal(observations.snapshot().receipts.length, 0);
});
test('a known queued submission becomes a historical completed media receipt with exact original tool ref and layer IDs', () => {
  let now = Date.now();
  const observations = new SubagentToolObservations(binding, undefined, () => now),
    jobId = randomUUID(),
    assetId = randomUUID();
  observations.record('generate_image', {}, result({ jobId, status: 'queued' }), false, evidence);
  assert.equal(observations.snapshot().receipts[0].status, 'queued');
  now += 1000;
  observations.record(
    'get_media_job',
    { jobId },
    result({
      source: 'ark-generation-task',
      kind: 'image',
      jobId,
      status: 'completed',
      asset: { id: assetId, sha256: 'e'.repeat(64) },
      layers: [{ asset: { id: assetId, sha256: 'e'.repeat(64) } }],
    }),
    false,
    evidence,
  );
  const saved = observations.snapshot();
  assert.equal(saved.receipts.length, 1);
  assert.equal(saved.receipts[0].assets.length, 1);
  assert.equal(saved.receipts[0].toolRef, evidence.id);
  observations.record(
    'get_media_job',
    { jobId },
    result({ source: 'ark-generation-task', kind: 'image', jobId, status: 'queued' }),
    false,
    { ...evidence, at: '2000-01-01T00:00:00.000Z' },
  );
  assert.deepEqual(
    observations.snapshot(),
    saved,
    'an older archived poll cannot downgrade a newer receipt',
  );
  now += 1000;
  observations.record(
    'get_media_job',
    { jobId },
    result({
      source: 'ark-generation-task',
      kind: 'image',
      jobId,
      status: 'completed',
      asset: { id: assetId, sha256: 'e'.repeat(64) },
    }),
    false,
    { id: 'f'.repeat(64), sha256: '1'.repeat(64) },
  );
  assert.deepEqual(
    observations.snapshot(),
    saved,
    'unchanged polling cannot invent semantic progress or a new first observation',
  );
  const view = subagentToolObservationText(saved, binding)!;
  assert(view.includes(jobId) && view.includes(assetId));
  assert(view.includes('"currentStateVerified":false'));
  assert(!view.includes('qa_passed'));
  saved.receipts.length = 0;
  assert.equal(observations.snapshot().receipts.length, 1);
});
test('foreign task, owner, role or Goal receipts cannot restore into a different private memory', () => {
  const observations = new SubagentToolObservations(binding);
  for (const patch of [
    { taskId: 'other-task' },
    { ownerId: 'other-owner' },
    { roleHash: 'f'.repeat(64) },
    { goalBinding: { goalId: 'other-goal', contractHash: 'b'.repeat(64) } },
  ])
    assert.throws(
      () => new SubagentToolObservations({ ...binding, ...patch }, observations.snapshot()),
      /INTEGRITY/,
    );
});
test('argument-only claims, unarchived results, mismatched queries and unknown submissions never become completed receipts', () => {
  const observations = new SubagentToolObservations(binding),
    jobId = randomUUID(),
    value = { source: 'ark-generation-task', kind: 'image', jobId, status: 'completed' };
  observations.record('get_media_job', { jobId }, result(value), false);
  observations.record('read_file', {}, result(value), false, evidence);
  observations.record('get_media_job', { jobId: randomUUID() }, result(value), false, evidence);
  observations.record(
    'get_media_job',
    { jobId },
    result({ ...value, source: 'model-prose' }),
    false,
    evidence,
  );
  observations.record('get_media_job', { jobId }, result(value), true, evidence);
  observations.record(
    'generate_image',
    {},
    result({ jobId, status: 'completed', outcome: 'unknown' }),
    true,
    evidence,
  );
  observations.record(
    'get_media_job',
    { ...value },
    { content: [{ type: 'text', text: 'not JSON' }] },
    false,
    evidence,
  );
  assert.equal(observations.snapshot().receipts.length, 0);
  observations.record(
    'get_media_job',
    { jobId },
    result({ ...value, status: 'unknown' }, true),
    true,
    evidence,
  );
  assert.equal(
    observations.snapshot().receipts[0].status,
    'unknown',
    'a real returned unknown task is retained for safe reconciliation',
  );
});
test('the bounded view retains unknown handles and explicitly reports unshown terminal history under pressure', () => {
  const observations = new SubagentToolObservations(binding),
    pending = Array.from({ length: 280 }, () => randomUUID());
  for (const jobId of pending)
    observations.record(
      'get_media_job',
      { jobId },
      result({ source: 'ark-generation-task', kind: 'video', jobId, status: 'unknown' }, true),
      true,
      evidence,
    );
  for (let i = 0; i < 30; i++) {
    const jobId = randomUUID();
    observations.record(
      'get_media_job',
      { jobId },
      result({ source: 'ark-generation-task', kind: 'image', jobId, status: 'completed' }),
      false,
      evidence,
    );
  }
  const snapshot = observations.snapshot();
  assert.equal(snapshot.receipts.length, 280);
  assert.equal(snapshot.omittedTerminalReceipts, 30);
  assert(pending.every((id) => snapshot.receipts.some((r) => r.jobId === id)));
  const view = subagentToolObservationText(snapshot, binding)!;
  assert(view.length < 4000);
  assert(view.includes('"shown":8'));
  assert(view.includes('"omittedTerminalReceipts":30'));
});
