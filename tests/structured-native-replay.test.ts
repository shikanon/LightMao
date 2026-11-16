import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { structuredPlanInput, planTargetEvidenceMatches, planStepDefinitionHash } from '../apps/agent/structured-plan.ts';
import { verifyNativeReplayWorkflowEvidence } from '../apps/agent/native-replay-workflow-evidence.ts';
import { structuredNativeReplayFocus } from '../apps/agent/native-replay-focus.ts';
import { executionFocusPayload, executionFocusAllows } from '../apps/agent/goal-execution-focus.ts';
import type { GoalEvidence, PlanStep, PlaytestJob } from '../packages/shared/types.ts';

const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const baselineId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const actualId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const step: PlanStep = { id: 'replay', action: 'playtest', status: 'in_progress',
  text: '核验修正', acceptance: '原输入在当前版本通过',
  target: { engine: 'godot', sourceVersion: sha('new'), replayOf: baselineId, replayRecipeSha256: sha('recipe') },
  expectedEvidence: [{ kind: 'playtest', ref: actualId }] };

test('native replay is structural: missing pins, other actions/engines and ordinary evidence cannot release the phase', () => {
  const input = (s: unknown) => structuredPlanInput.safeParse({ objective: '完整复刻', steps: [s] }).success;
  assert(input(step));
  for (const changed of [
    { ...step, target: { ...step.target, replayOf: undefined } },
    { ...step, target: { ...step.target, replayRecipeSha256: undefined } },
    { ...step, target: { ...step.target, sourceVersion: undefined } },
    { ...step, target: { ...step.target, engine: undefined } },
    { ...step, action: 'validate' },
  ]) assert.equal(input(changed), false);
  const ordinary: GoalEvidence = { kind: 'playtest', ref: actualId, engine: 'godot', sha256: sha('new'),
    sourceVersion: sha('new'), summary: '普通试玩通过' };
  assert.equal(planTargetEvidenceMatches(step, ordinary), false);
  assert.equal(planStepDefinitionHash(step), planStepDefinitionHash({ ...step, text: 'different explanation', acceptance: 'same requirement' }));
});

function fixture() {
  const command = [
    { operation: 'PRESS_KEY', actionId: 'start', key: 'SPACE', frames: 2 },
    { operation: 'WAIT', waitFrames: 60 },
  ];
  const request = { goal: 'play', assertions: [{ field: 'presses', op: 'eq', value: 1 }],
    stopWhen: { all: [{ field: 'phase', op: 'eq', value: 'result' }] }, visible: false };
  const job = (id: string, sourceSha256: string): PlaytestJob => ({ id, sourceSha256,
    projectId: 'project', sessionId: 'session', runId: 'run', status: 'passed', rendering: 'headless',
    requestId: 'run:' + id, goal: 'play', startedAt: '2026-11-15T00:00:00Z', endedAt: '2026-11-15T00:00:01Z',
    previewId: 'native', steps: 3, inputActions: 1, requestIds: [], assertions: [{ field: 'presses', op: 'eq', value: 1, passed: true }] });
  const baseline = job(baselineId, sha('old')), actual = job(actualId, sha('new'));
  actual.nativeReplay = { baselinePlaytestId: baselineId, baselineSourceSha256: baseline.sourceSha256,
    recipeSha256: sha('recipe'), change: 'source-changed', confirmedCommands: 2, totalCommands: 2, acceptance: false };
  const recipes = new Map([baseline, actual].map(j => [j.id, { recipeSha256: j.id === baselineId ? sha('recipe') : sha('actual recipe'),
    original: { playtestId: j.id, projectId: j.projectId, sessionId: j.sessionId, runId: j.runId,
      sourceSha256: j.sourceSha256, commands: structuredClone(command),
      request: { ...structuredClone(request), requestId: j.requestId, expectedSourceSha256: j.sourceSha256, maxDurationSeconds: 30 } } }]));
  let verified = 0;
  const host = { projectId: 'project', sessionId: 'session', goalId: 'goal', eligibleRunIds: new Set(['run']),
    playtest: (id: string) => id === baselineId ? baseline : actual, runGoal: () => 'goal',
    nativeRecipe: async (id: string) => structuredClone(recipes.get(id)),
    verifyVersion: async () => { verified++; }, producedAfterAmendment: (_at: string | undefined) => {} };
  return { host, actual, baseline, recipes, verified: () => verified };
}
test('host rechecks both sealed originals and preserves exact physical commands with an input-only receipt', async () => {
  const f = fixture();
  const evidence = await verifyNativeReplayWorkflowEvidence(f.host, f.actual);
  assert(evidence);
  assert.equal(evidence.scope, 'same-native-input-commands');
  assert.equal(evidence.mediaFidelityVerified, false);
  assert.equal(evidence.confirmedCommands, 2);
  assert.equal(f.verified(), 2);
  assert(planTargetEvidenceMatches(step, { kind: 'playtest', ref: actualId, engine: 'godot', sha256: sha('new'),
    sourceVersion: sha('new'), replay: evidence, summary: '原输入通过' }));
  for (const replay of [
    { ...evidence, baselinePlaytestId: actualId }, { ...evidence, recipeSha256: sha('other') },
    { ...evidence, confirmedCommands: 0 }, { ...evidence, mediaFidelityVerified: true },
  ]) assert.equal(planTargetEvidenceMatches(step, { kind: 'playtest', ref: actualId, engine: 'godot',
    sourceVersion: sha('new'), replay: replay as any, summary: 'wrong' }), false);
});
test('structured replay focuses the selected original with fixed recipe/source, independent of prose or revision', () => {
  const f = fixture(), goal = { id: 'goal', projectId: 'project', sessionId: 'session',
    contractHash: sha('contract'), runtime: { environmentVersion: sha('env') } } as any;
  const baseline = { ...f.baseline, nativeInputRecipe: { version: 'godot-input-recipe-v1' as const,
    sha256: sha('recipe'), bytes: 100 } };
  const saved = { goalId: goal.id, contractHash: goal.contractHash, revision: 3, steps: [step] } as any;
  const input = { goal, plan: saved, sourceVersion: sha('new'), jobs: [baseline], runIds: new Set(['run']) };
  const first = structuredNativeReplayFocus(input);
  assert(first.focus);
  const rephrased = structuredNativeReplayFocus({ ...input, plan: { ...saved, revision: 5,
    steps: [{ ...step, text: 'another explanation' }] } });
  assert.equal(first.focus.key, rephrased.focus?.key);
  assert.deepEqual(first.focus.replay, { replayOf: baselineId, expectedSourceSha256: sha('new'), expectedRecipeSha256: sha('recipe') });
  const wire = { tool_choice: 'auto', messages: [{ role: 'system', content: first.focus.text }],
    tools: [{ type: 'function', function: { name: 'run_godot_playtest', parameters: {} } }] };
  const payload = executionFocusPayload(wire, first.focus) as any;
  assert.deepEqual(payload.tool_choice, { type: 'function', function: { name: 'run_godot_playtest' } });
  assert.deepEqual(payload.tools[0].function.parameters.properties.expectedRecipeSha256.enum, [sha('recipe')]);
  assert(executionFocusAllows(first.focus, 'run_godot_playtest', first.focus.replay));
  assert.equal(executionFocusAllows(first.focus, 'run_godot_playtest', { ...first.focus.replay, replayOf: actualId }), false);
  assert.equal(executionFocusAllows(first.focus, 'run_godot_playtest', { ...first.focus.replay, maxDurationSeconds: 60 }), false);
  for (const change of [
    { jobs: [] }, { jobs: [{ ...baseline, sessionId: 'other' }] }, { runIds: new Set<string>() },
    { jobs: [{ ...baseline, nativeInputRecipe: { ...baseline.nativeInputRecipe, sha256: sha('other') } }] },
    { sourceVersion: sha('old') },
  ]) assert.equal(structuredNativeReplayFocus({ ...input, ...change }).focus, undefined);
});
test('native replay phase rejects changed original requests, physical keys, waits, scope and incomplete confirmations', async () => {
  for (const change of [
    (f: ReturnType<typeof fixture>) => { f.actual.nativeReplay!.confirmedCommands = 1; },
    (f: ReturnType<typeof fixture>) => { f.baseline.sessionId = 'other'; },
    (f: ReturnType<typeof fixture>) => { f.host.runGoal = () => 'other'; },
    (f: ReturnType<typeof fixture>) => { f.recipes.get(actualId)!.original.commands[0].key = 'ENTER'; },
    (f: ReturnType<typeof fixture>) => { f.recipes.get(actualId)!.original.commands[1].waitFrames = 59; },
    (f: ReturnType<typeof fixture>) => { f.recipes.get(actualId)!.original.request.assertions[0].value = 2; },
    (f: ReturnType<typeof fixture>) => { f.recipes.get(actualId)!.original.sourceSha256 = sha('old'); },
    (f: ReturnType<typeof fixture>) => { f.recipes.get(baselineId)!.recipeSha256 = sha('other'); },
    (f: ReturnType<typeof fixture>) => { f.host.verifyVersion = async () => { f.baseline.goal = 'mutated'; }; },
    (f: ReturnType<typeof fixture>) => {
      const read = f.host.nativeRecipe; let calls = 0;
      f.host.nativeRecipe = async id => { const r = await read(id); if (++calls === 3) r!.original.commands[0].key = 'ENTER'; return r; };
    },
  ]) {
    const f = fixture(); change(f);
    await assert.rejects(() => verifyNativeReplayWorkflowEvidence(f.host, f.actual));
  }
});
