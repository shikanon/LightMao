import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { structuredPlanInput, planTargetEvidenceMatches, planStepDefinitionHash } from '../apps/agent/structured-plan.ts';
import { verifyBrowserReplayWorkflowEvidence } from '../apps/agent/browser-replay-workflow-evidence.ts';
import { structuredBrowserReplayFocus } from '../apps/agent/browser-replay-focus.ts';
import { executionFocusPayload, executionFocusAllows } from '../apps/agent/goal-execution-focus.ts';
import type { BrowserInputRecipe } from '../apps/agent/browser-playtest-replay.ts';
import type { PlanStep, PlaytestJob } from '../packages/shared/types.ts';

const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const baselineId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', actualId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const step: PlanStep = { id: 'replay', action: 'playtest', status: 'in_progress',
  text: '核验修正', acceptance: '原输入在当前版本通过',
  target: { engine: 'browser', sourceVersion: sha('new'), replayOf: baselineId, replayRecipeSha256: sha('recipe') },
  expectedEvidence: [{ kind: 'playtest', ref: actualId }] };
function fixture() {
  const commands: BrowserInputRecipe['commands'] = [
    { operation: 'PRESS_KEY', actionId: 'start', key: 'Space', holdMs: 40 },
    { operation: 'WAIT', actionId: 'wait', waitMs: 1000 },
  ];
  const job = (id: string, sourceSha256: string): PlaytestJob => ({ id, sourceSha256,
    projectId: 'project', sessionId: 'session', runId: 'run', status: 'passed', rendering: 'browser-window',
    requestId: 'run:' + id, goal: 'play', startedAt: '2026-11-15T00:00:00Z', endedAt: '2026-11-15T00:00:01Z',
    previewId: 'browser', steps: 3, inputActions: 1, requestIds: [], assertions: [{ field: 'presses', op: 'eq', value: 1, passed: true }] });
  const baseline = job(baselineId, sha('old')), actual = job(actualId, sha('new'));
  actual.inputReplay = { baselinePlaytestId: baselineId, baselineSourceSha256: baseline.sourceSha256,
    recipeSha256: sha('recipe'), confirmedCommands: 2, totalCommands: 2,
    scope: 'same-browser-input-commands', timing: 'host-command-durations-only', acceptance: false };
  const recipes = new Map([baseline, actual].map(j => [j.id, { recipeSha256: j.id === baselineId ? sha('recipe') : sha('actual recipe'),
    original: { version: 'browser-input-recipe-v1', playtestId: j.id, projectId: j.projectId,
      sessionId: j.sessionId, runId: j.runId, sourceSha256: j.sourceSha256,
      timing: 'host-command-durations-only', commands: structuredClone(commands), commandsSha256: sha(commands),
      receiptsSha256: sha('receipts'), traceSha256: sha('trace'), requestSha256: sha('request'),
      request: { entry: 'index.html', goal: 'play', assertions: [{ field: 'presses', op: 'eq', value: 1 }],
        requestId: j.requestId, maxDurationSeconds: 30, stopWhen: { all: [{ field: 'phase', op: 'eq', value: 'done' }] } },
    } as BrowserInputRecipe }]));
  let verified = 0;
  const host = { projectId: 'project', sessionId: 'session', goalId: 'goal', eligibleRunIds: new Set(['run']),
    playtest: (id: string) => id === baselineId ? baseline : actual, runGoal: () => 'goal',
    browserRecipe: async (id: string) => structuredClone(recipes.get(id)),
    verifyVersion: async () => { verified++; }, producedAfterAmendment: (_at: string | undefined) => {} };
  return { host, actual, baseline, recipes, verified: () => verified };
}
test('browser stages require all pins, actual browser scope, and reauthenticated original commands', async () => {
  const input = (s: unknown) => structuredPlanInput.safeParse({ objective: '完整复刻', steps: [s] }).success;
  assert(input(step));
  for (const target of [
    { ...step.target, replayOf: undefined }, { ...step.target, replayRecipeSha256: undefined },
    { ...step.target, sourceVersion: undefined }, { ...step.target, engine: undefined },
  ]) assert.equal(input({ ...step, target }), false);
  assert.equal(input({ ...step, action: 'validate' }), false);
  const f = fixture(), verified = await verifyBrowserReplayWorkflowEvidence(f.host, f.actual);
  assert(verified); assert.equal(f.verified(), 2);
  const evidence = { kind: 'playtest' as const, ref: actualId, engine: 'browser' as const,
    sourceVersion: sha('new'), summary: 'actual', replay: verified };
  assert(planTargetEvidenceMatches(step, evidence));
  for (const replay of [
    undefined, { ...verified, scope: 'state-dependent-rules' }, { ...verified, mediaFidelityVerified: true },
    { ...verified, timing: 'wall-clock' }, { ...verified, recipeSha256: sha('wrong') },
    { ...verified, baselinePlaytestId: actualId },
  ]) assert.equal(planTargetEvidenceMatches(step, { ...evidence, replay: replay as any }), false);
  assert.equal(planTargetEvidenceMatches(step, { ...evidence, engine: 'godot' }), false);
  assert.equal(planStepDefinitionHash(step), planStepDefinitionHash({ ...step, text: 'different explanation' }));
  assert.equal(await verifyBrowserReplayWorkflowEvidence(f.host, { ...f.actual, inputReplay: undefined }), undefined);
});
test('browser candidate pins dispatch and blocks legacy-only originals independent of prose', () => {
  const f = fixture(), goal = { id: 'goal', projectId: 'project', sessionId: 'session',
    contractHash: sha('contract'), runtime: { environmentVersion: sha('env') } } as any;
  const baseline = { ...f.baseline, browserInputRecipe: { version: 'browser-input-recipe-v1' as const, sha256: sha('recipe'), bytes: 100 } };
  const plan = { goalId: goal.id, contractHash: goal.contractHash, revision: 3, steps: [step] } as any;
  const input = { goal, plan, sourceVersion: sha('new'), jobs: [baseline], runIds: new Set(['run']) };
  const first = structuredBrowserReplayFocus(input); assert(first.focus);
  const rewritten = structuredBrowserReplayFocus({ ...input, plan: { ...plan, revision: 4,
    steps: [{ ...step, text: '修复、回读、试玩只是说明' }] } });
  assert.equal(first.focus.key, rewritten.focus?.key);
  const wire = executionFocusPayload({ tool_choice: 'auto', messages: [{ role: 'system', content: first.focus.text }],
    tools: [{ type: 'function', function: { name: 'run_browser_playtest', parameters: {} } }] }, first.focus) as any;
  assert.deepEqual(wire.tool_choice, { type: 'function', function: { name: 'run_browser_playtest' } });
  assert.deepEqual(wire.tools[0].function.parameters.properties.expectedRecipeSha256.enum, [sha('recipe')]);
  assert(executionFocusAllows(first.focus, 'run_browser_playtest', first.focus.replay!));
  assert.equal(executionFocusAllows(first.focus, 'run_browser_playtest', { ...first.focus.replay, maxSteps: 10 }), false);
  for (const change of [
    { jobs: [] }, { jobs: [{ ...baseline, browserInputRecipe: undefined }] },
    { jobs: [{ ...baseline, sessionId: 'foreign' }] }, { sourceVersion: sha('old') },
    { jobs: [{ ...baseline, browserInputRecipe: { ...baseline.browserInputRecipe, sha256: sha('wrong') } }] },
  ]) assert.equal(structuredBrowserReplayFocus({ ...input, ...change }).focus, undefined);
});
test('browser stage calibration refuses changed archives, physical commands, requests, ownership and concurrent mutations', async () => {
  for (const change of [
    (f: ReturnType<typeof fixture>) => { f.actual.inputReplay!.confirmedCommands = 1; },
    (f: ReturnType<typeof fixture>) => { f.baseline.sessionId = 'foreign'; },
    (f: ReturnType<typeof fixture>) => { f.host.runGoal = () => 'other'; },
    (f: ReturnType<typeof fixture>) => { (f.recipes.get(actualId)!.original.commands[0] as any).holdMs = 50; },
    (f: ReturnType<typeof fixture>) => { (f.recipes.get(actualId)!.original.commands[1] as any).waitMs = 999; },
    (f: ReturnType<typeof fixture>) => { f.recipes.get(actualId)!.original.request.assertions![0].value = 2; },
    (f: ReturnType<typeof fixture>) => { f.recipes.get(actualId)!.original.sourceSha256 = sha('old'); },
    (f: ReturnType<typeof fixture>) => { f.recipes.get(baselineId)!.recipeSha256 = sha('wrong'); },
    (f: ReturnType<typeof fixture>) => { f.host.verifyVersion = async () => { f.baseline.goal = 'changed'; }; },
    (f: ReturnType<typeof fixture>) => {
      const read = f.host.browserRecipe; let calls = 0;
      f.host.browserRecipe = async id => { const r = await read(id); if (++calls === 3) r!.original.traceSha256 = sha('changed'); return r; };
    },
  ]) { const f = fixture(); change(f); await assert.rejects(() => verifyBrowserReplayWorkflowEvidence(f.host, f.actual)); }
});
