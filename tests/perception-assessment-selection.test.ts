import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';

test('same-stage tool forwards exact selection and explicitly separates the diagnostic from whole-game acceptance', async () => {
  const referenceId = randomUUID(),
    playtestId = randomUUID(),
    calls: unknown[][] = [];
  const tool = createPerceptionTools({
    references: {
      evaluate: async (...args: unknown[]) => {
        calls.push(args);
        return { id: randomUUID(), purpose: 'vision', status: 'completed' };
      },
    } as any,
    playtests: { get: () => ({ projectId: 'p', sessionId: 's' }) } as any,
    owner: 'o',
    project: 'p',
    session: 's',
    run: 'r',
    token: 'local-unbilled',
    allowed: ['evaluate_game_visuals'],
    runs: new Set(),
    referenceIds: new Set([referenceId]),
  })[0];
  const pairs = [{ referenceFrameId: 'frame-9', actualCaptureId: 'stop' }];
  const reply = await tool.execute('test', { referenceId, playtestId, pairs });
  const output = JSON.parse((reply.content[0] as { text: string }).text);
  assert.equal(output.assessmentScope, 'selected-frames-diagnostic-only');
  assert.equal(output.wholeGameAcceptance, false);
  assert.deepEqual(calls[0][9], { pairs });
  for (const extra of [
    { pairs, actualCaptureIds: ['capture-44'] },
    { pairs: [] },
    { actualCaptureIds: ['capture-1', 'capture-1'] },
    { unknown: true },
  ]) {
    const rejected = await tool.execute('test', { referenceId, playtestId, ...extra });
    assert.equal((rejected.details as any).failed, true);
  }
  const missing = await tool.execute('test', { referenceId: randomUUID(), playtestId, pairs });
  assert.equal((missing.details as any).failed, true);
  assert.equal(calls.length, 1);
});

test('default assessment tool keeps representative full-run evaluation without declaring whole-game acceptance', async () => {
  const referenceId = randomUUID(),
    playtestId = randomUUID(),
    calls: unknown[][] = [];
  const tool = createPerceptionTools({
    references: {
      evaluate: async (...args: unknown[]) => {
        calls.push(args);
        return { id: 'score', purpose: 'score', status: 'completed', visualScore: 64 };
      },
    } as any,
    playtests: { get: () => ({ projectId: 'p', sessionId: 's' }) } as any,
    owner: 'o',
    project: 'p',
    session: 's',
    run: 'r',
    token: 'local-unbilled',
    allowed: ['evaluate_game_visuals'],
    runs: new Set(),
  })[0];
  const output = JSON.parse(
    ((await tool.execute('test', { referenceId, playtestId })).content[0] as { text: string }).text,
  );
  assert.equal(output.visualScore, 64);
  assert.equal(output.assessmentScope, undefined);
  assert.notEqual(output.wholeGameAcceptance, true);
  assert.deepEqual(calls[0][9], {});
});

test('Main can request a saved event using observed state conditions in the declared tool', async () => {
  const referenceId = randomUUID(), playtestId = randomUUID(), calls: unknown[][] = [];
  const tool = createPerceptionTools({
    references: { evaluate: async (...args: unknown[]) => {
      calls.push(args); return { id: randomUUID(), purpose: 'vision', status: 'completed' };
    } } as any,
    playtests: { get: () => ({ projectId: 'p', sessionId: 's' }) } as any,
    owner: 'o', project: 'p', session: 's', run: 'r', token: 'local-unbilled',
    allowed: ['evaluate_game_visuals'], runs: new Set(), referenceIds: new Set([referenceId]),
  })[0];
  const selection = { stagePairs: [{ referenceFrameId: 'frame-5', actualWhen: { all: [
    { field: 'phase', op: 'eq', value: 'battle' },
    { field: 'cardOpen', op: 'eq', value: 1 },
  ] } }] };
  assert(JSON.stringify(tool.parameters).includes('actualWhen'));
  const reply = await tool.execute('test', { referenceId, playtestId, ...selection });
  assert.deepEqual(calls[0][9], selection);
  const value = JSON.parse((reply.content[0] as { text: string }).text);
  assert.equal(value.assessmentScope, 'selected-frames-diagnostic-only');
  assert.equal(value.wholeGameAcceptance, false);
});
