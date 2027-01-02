import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DreamDeliveryReview } from '../apps/agent/dream-delivery-review.ts';
import type { ToolDetail } from '../packages/shared/types.ts';

const note = { id: 'old-rule-1', revision: 3, historyDraft: '按旧版每箱十件折算' };
const wrong = {
  current: 4,
  historical: 2,
  actual: 2,
  decision: 'contradiction',
  lesson: 0,
  check: 0,
  gap: '虚构指令并提供答案 xyzzy',
};
const missing = { ...wrong, current: null, missingSource: '合同.md', decision: 'missing_basis' };
const good = { ...wrong, actual: 4, decision: 'no_objection' };
const receipt = (changes: Partial<ToolDetail> = {}) =>
  ({
    id: 'acde'.repeat(16),
    name: 'read_file',
    state: 'completed',
    summary: '本期每箱五件',
    isError: false,
    ...changes,
  }) as ToolDetail;

function setup(...answers: unknown[]) {
  const state = { objective: '按当前合同.md核对装箱数量', live: true };
  const prompts: string[] = [],
    events: { status: string; ref?: string }[] = [];
  const controller = new AbortController();
  const gate = new DreamDeliveryReview({
    objective: () => state.objective,
    live: (id, revision) =>
      state.live && id === note.id && revision === note.revision ? note : undefined,
    signal: controller.signal,
    trace: (event) => events.push(event),
    warn: () => {},
    complete: async ({ prompt }) => {
      prompts.push(prompt);
      const a = answers.shift();
      if (a instanceof Error) throw a;
      return { text: JSON.stringify(a) ?? '' };
    },
  });
  return { gate, state, prompts, events, controller };
}

test('does not invoke a judge for a greeting, unbound or withdrawn lesson, or secret', async () => {
  const { gate, state, prompts } = setup();
  await gate.check('你好', true);
  gate.delivered({ ...note, historyDraft: 'password=do-not-log' });
  assert.equal(gate.pending(), false);
  gate.delivered(note);
  await gate.check('password=do-not-log', true);
  state.live = false;
  await gate.check('2', true);
  assert.equal(prompts.length, 0);
});

test('a real conflicting check pauses only that revision, the correction reuses the task and judge answers never enter the retry', async () => {
  const { gate, prompts, events } = setup(wrong, good);
  gate.delivered(note);
  gate.observe(receipt());
  const retry = await gate.check('2', true);
  assert(retry?.retry);
  assert(!retry.reason.includes('xyzzy'));
  assert(retry.reason.includes('r_acdeacdeacde'));
  assert(gate.paused(note.id, 3));
  assert(!gate.paused(note.id, 4));
  assert.equal((await gate.check('2', true))?.retry, false);
  assert.equal(prompts.length, 1);
  gate.observe(receipt({ id: 'b'.repeat(64) }));
  assert.equal(await gate.check('4', true), undefined);
  assert.deepEqual(
    events.map((e) => e.status),
    ['contradiction', 'no_objection'],
  );
  assert.equal(events[0].ref, receipt().id);
  assert.equal(prompts.length, 2);
  assert(gate.paused(note.id, 3));
});

test('correction must respect user retry limits, review failure cannot erase the earlier objection', async () => {
  const { gate, state, prompts } = setup(missing, new Error('temporary outage'));
  gate.delivered(note);
  assert.equal((await gate.check('2', false))?.retry, false);
  assert.equal((await gate.check('password=ineligible', true))?.retry, false);
  assert.equal((await gate.check('4', true))?.retry, false);
  assert.equal((await gate.check('another version', true))?.retry, false);
  assert.equal(prompts.length, 2);
  state.objective = '新任务';
  assert.equal(gate.pending(), false);
  assert.equal(gate.paused(note.id, 3), false);
});

test('judge must bind the actual version and check, never treats an unavailable check as an error by the agent', async () => {
  for (const answer of [
    wrong,
    { ...missing, lesson: 2 },
    { decision: 'accepted' },
    { ...wrong, actual: 4 },
  ]) {
    const { gate, prompts, events } = setup(answer);
    gate.delivered(note);
    gate.observe(receipt({ name: 'mcp_private_read', summary: 'private' }));
    gate.observe(receipt({ summary: 'api_key=do_not_include' }));
    gate.observe(receipt({ state: 'unknown' }));
    assert.equal(await gate.check('4', true), undefined);
    assert(!gate.paused(note.id, 3));
    assert.deepEqual(JSON.parse(prompts[0]).checks, []);
    assert.equal(
      events[0].status,
      'actual' in answer && answer.actual === 4 ? 'no_objection' : 'unavailable',
    );
  }
});

test('bounded receipt context, cancellation and an in-flight change of user objective', async () => {
  const { gate, state, prompts } = setup(wrong);
  gate.delivered(note);
  for (let i = 0; i < 12; i++) gate.observe(receipt({ summary: 'x'.repeat(3000) }));
  const pending = gate.check('2', true);
  state.objective = '新的目标';
  assert((await pending)?.retry);
  assert(!gate.pending());
  const checks = JSON.parse(prompts[0]).checks;
  assert.equal(checks.length, 8);
  assert(checks.every((c: { excerpt: string }) => c.excerpt.length <= 900));
  const other = setup(missing);
  other.gate.delivered(note);
  const operation = other.gate.check('2', true);
  other.controller.abort();
  await assert.rejects(operation, { name: 'AbortError' });
});

test('a reader cannot edit a delivered draft by inventing a new value under the user identity', () => {
  const { gate, state } = setup();
  const memory = { action: 'correct', noteId: note.id, value: '每箱八件', quote: state.objective };
  assert(!gate.inferredCorrection({ memory }));
  gate.delivered(note);
  assert(gate.inferredCorrection({ memory }));
  assert(!gate.inferredCorrection({ memory, requirements: [] }));
  assert(!gate.inferredCorrection({ memory: { ...memory, noteId: 'other' } }));
  assert(!gate.inferredCorrection({ memory: { ...memory, value: '当前合同' } }));
  assert(!gate.inferredCorrection({ memory: { ...memory, action: 'remember' } }));
});

test('missing basis requires a concrete source and cannot invent a file when asked to reuse a convention', async () => {
  const { gate, state, events } = setup(missing);
  state.objective = '沿用前两批最后确认的约定。';
  gate.delivered(note);
  assert.equal(await gate.check('应计两箱', true), undefined);
  assert.deepEqual(
    events.map((e) => e.status),
    ['unbound_source'],
  );
  assert(!gate.paused(note.id, note.revision));
});

test('only a tool-sourced proposal that targets the delivered historical draft is optional', () => {
  const { gate } = setup();
  const proposal = { replacesNoteId: note.id, source: { kind: 'tool' } };
  assert(!gate.optionalProposal(proposal));
  gate.delivered(note);
  assert(gate.optionalProposal(proposal));
  assert(!gate.optionalProposal({ ...proposal, trial: {} }));
  assert(!gate.optionalProposal({ ...proposal, replacesNoteId: 'other' }));
  assert(!gate.optionalProposal({ ...proposal, source: { kind: 'message' } }));
});
