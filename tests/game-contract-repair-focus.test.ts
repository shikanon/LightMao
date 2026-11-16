import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gameContractRepairFocusAllowed, type GameContractGateInput } from '../apps/agent/game-contract-gate.ts';
import { executionFocusAllows, executionFocusEditArguments, executionFocusPayload,
  executionRepairKey, goalExecutionFocus } from '../apps/agent/goal-execution-focus.ts';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const path = 'docs/game-contract.json';
const step = { id: 'contract-correction', status: 'in_progress' as const,
  text: '修订 docs/game-contract.json 的背景事实和相关资源槽，提交宿主再校核',
  acceptance: '新契约经宿主校核，实际画面另行验证',
  editTarget: { path, contextPaths: ['runtime/render.js'] } };
const gate: GameContractGateInput = {
  goal: { goalId: 'goal', contractHash: hash('goal'), objective: '根据原片完整复刻游戏', userConstraints: [] },
  referenceIds: ['reference'], workMode: 'goal', collaborationEnabled: true, hasPlan: true, taskCount: 3,
  automatic: { goalId: 'goal', contractHash: hash('goal'), result: { status: 'known_terminal' } },
};

test('planned contract correction waits for real child settlement and the current host review gate', () => {
  assert.equal(gameContractRepairFocusAllowed(gate, step, false), true);
  assert.equal(gameContractRepairFocusAllowed(gate, step, true), false);
  assert.equal(gameContractRepairFocusAllowed(undefined, step, false), false);
  assert.equal(gameContractRepairFocusAllowed({ ...gate, workMode: 'plan' }, step, false), false);
  assert.equal(gameContractRepairFocusAllowed(gate, { ...step, status: 'pending' }, false), false);
  assert.equal(gameContractRepairFocusAllowed(gate, { ...step, editTarget: { path: 'runtime/render.js' } }, false), false);
  for (const nextAction of ['reconcile_review', 'gather_evidence'] as const) {
    assert.equal(gameContractRepairFocusAllowed({ ...gate,
      automatic: { ...gate.automatic!, result: { status: 'needs_reconcile', nextAction } },
    }, step, false), false);
  }
  assert.equal(gameContractRepairFocusAllowed({ ...gate,
    automatic: { ...gate.automatic!, contractHash: hash('foreign contract') },
  }, step, false), false);
});

test('a contract correction batches exact editable anchors across pages and never edits a read-only dependency', () => {
  const before = '{"fact":"blue","padding":"' + 'x'.repeat(5500) + '","slot":"blue"}';
  const fileSha256 = hash(before), sourceVersion = hash('source');
  const page = (offset: number, contents: string) => ({
    name: 'read_file', key: hash(contents), ref: hash(contents),
    path, fileSha256, offset, end: offset + contents.length, totalChars: before.length,
    contents, currentFileVerified: true,
  });
  const dependency = { ...page(0, 'export const palette = "old";'), path: 'runtime/render.js',
    fileSha256: hash('renderer'), totalChars: 29 };
  const config = {
    key: 'source-key', tools: ['edit_file', 'record_progress'], canEdit: (target: string) => target === path,
    workingSet: { sourceVersion, entries: [page(0, before.slice(0, 4000)), page(4000, before.slice(4000)), dependency] },
    plannedRepairs: [{ step: step.text, editTarget: step.editTarget, planRevision: 14, contractRepair: true as const }],
  };
  const focus = goalExecutionFocus(config)!;
  assert(focus);
  assert.equal(focus.contractRepair, true);
  assert.equal(focus.key, executionRepairKey(config.key, true, step.editTarget));
  assert.notEqual(focus.key, executionRepairKey(config.key, true));
  assert.equal(focus.editable.length, 2);
  assert.deepEqual(focus.contextPages.map((p) => p.path), ['runtime/render.js']);
  const edits = [{ oldText: '"fact":"blue"', newText: '"fact":"green"' },
    { oldText: '"slot":"blue"', newText: '"slot":"forest"' }];
  const args = executionFocusEditArguments(focus, { edits }) as {
    path: string; expectedSha256: string; edits: typeof edits;
  };
  assert.equal(executionFocusAllows(focus, 'edit_file', args), true);
  for (const invalid of [
    { ...args, oldText: edits[0].oldText },
    { ...args, expectedSha256: hash('stale') },
    { ...args, edits: [edits[0], { oldText: dependency.contents, newText: 'changed renderer' }] },
    { ...args, edits: [edits[0], { oldText: 'unobserved anchor', newText: 'invented' }] },
  ]) assert.equal(executionFocusAllows(focus, 'edit_file', invalid), false);
  assert.throws(() => executionFocusEditArguments(focus, { edits, path: dependency.path }), /路径/);
  assert.equal(goalExecutionFocus({ ...config, workingSet: { sourceVersion, entries: config.workingSet.entries.slice(0, 2) } }), undefined);
  const ordinary = { ...focus, contractRepair: undefined };
  assert.equal(executionFocusAllows(ordinary, 'edit_file', args), false);
  const schema = { type: 'string' };
  const wire = executionFocusPayload({
    messages: [{ role: 'system', content: focus.text }],
    tools: focus.tools.map((name) => ({ type: 'function', function: { name,
      parameters: { properties: { oldText: schema, newText: schema } } } })),
  }, focus)!;
  const parameters = wire.tools[0].function.parameters;
  assert.deepEqual(Object.keys(parameters.properties), ['oldText', 'newText', 'edits']);
  assert.equal(parameters.oneOf.length, 2);
  assert.equal(parameters.additionalProperties, false);
  assert.equal(JSON.parse(focus.text).grantsAcceptance, false);
});
