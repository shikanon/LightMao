import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Value } from 'typebox/value';
import { Store } from '../packages/shared/store.ts';
import { WorkflowService, planInput, workflowTools } from '../apps/agent/workflows.ts';
import { trackPlan } from '../apps/agent/goal-tracking.ts';
import { readyPlanSteps, activePlanStep, planStepDefinitionHash, validPlanCompletion } from '../apps/agent/structured-plan.ts';
import {
  plannedRepairStep, plannedRepairTarget, plannedVerificationStep, plannedBrowserPlaytestStep,
  plannedGodotPlaytestStep, plannedVisualAssessmentStep, plannedMissingMainFile,
  plannedAssetAssemblyStep, goalExecutionFocus,
} from '../apps/agent/goal-execution-focus.ts';
import { activeMainMergeStep } from '../apps/agent/main-merge-plan-focus.ts';
import type { AgentPlan, GoalEvidence, PlanStep } from '../packages/shared/types.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const edit = (): PlanStep => ({ id: 'edit', text: '随意解释这个意图', acceptance: '当前目标字段正确',
  status: 'in_progress', action: 'edit', target: { path: 'src/main.js', symbol: 'render',
    contextPaths: ['assets/pack.json'] }, expectedEvidence: [{ kind: 'file', ref: 'src/main.js' }] });
const plan = (steps: PlanStep[]): AgentPlan => ({ id: 'session', sessionId: 'session', projectId: 'project',
  objective: '实现完整游戏', steps, revision: 1, updatedAt: new Date().toISOString() });
async function fixture(fn: (service: WorkflowService, store: Store) => Promise<void> | void) {
  const dir = await mkdtemp('/tmp/lm-structured-plan-'), store = new Store(join(dir, 'local.sqlite'));
  try { await fn(new WorkflowService(store), store); }
  finally { store.close(); await rm(dir, { recursive: true, force: true }); }
}
test('strict structural schema rejects conflicting actions, unsafe paths, missing targets/evidence, unknown fields and dependency cycles', () => {
  assert(planInput.safeParse(plan([edit()])).success === false); // persisted metadata is not tool input
  const input = (steps: PlanStep[]) => ({ objective: '实现完整游戏', steps });
  assert(planInput.safeParse(input([edit()])).success);
  const bad = [
    { ...edit(), action: 'read' }, { ...edit(), target: { path: '../private' } },
    { ...edit(), target: undefined }, { ...edit(), expectedEvidence: undefined },
    { ...edit(), editTarget: { path: 'other.js' } }, { ...edit(), dependsOn: ['edit'] },
    { ...edit(), dependsOn: ['missing'] }, { ...edit(), completion: { forged: true } },
    { ...edit(), expectedEvidence: [{ kind: 'file', ref: 'wrong.js' }] },
  ];
  for (const step of bad) assert.equal(planInput.safeParse(input([step as PlanStep])).success, false);
  assert.equal(planInput.safeParse(input([
    { ...edit(), status: 'pending', dependsOn: ['b'] },
    { ...edit(), id: 'b', status: 'pending', dependsOn: ['edit'] },
  ])).success, false);
  assert.equal(planInput.safeParse(input([{ ...edit(), action: undefined, target: undefined,
    expectedEvidence: undefined, dependsOn: ['missing'] }])).success, false);
});
test('plan declarations retain every action, assessment kind, phase and source constraint', () =>
  fixture(service => {
    const tool = workflowTools(service, 'owner', 'session', 'project', false, [], async () => [])
      .find(tool => tool.name === 'update_plan')!;
    const input = (step: PlanStep) => ({ objective: '保留完整开发目标', steps: [step] });
    const phaseTarget = { kind: 'motion' as const, scope: 'phases' as const,
      sourceVersion: sha('source'), referenceId: 'reference', referenceVersion: sha('reference'),
      motionContextSha256: sha('context') };
    const steps: PlanStep[] = [
      ...(['read', 'edit', 'create', 'assemble'] as const).map(action => ({ ...edit(), action,
        target: { path: 'src/main.js', ...(action === 'assemble' ? { assetPaths: ['assets/a.png'] } : {}) } })),
      ...(['playtest', 'validate'] as const).flatMap(action =>
        (['browser', 'godot'] as const).map(engine => ({ ...edit(), action, target: { engine },
          expectedEvidence: [{ kind: action === 'validate' && engine === 'godot' ? 'engine-job' as const : 'playtest' as const }] }))),
      ...(['visual', 'audio'] as const).map(kind => ({ ...edit(), action: 'assess' as const,
        target: { kind, scope: 'whole-game' as const },
        expectedEvidence: [{ kind: kind === 'visual' ? 'visual-assessment' as const : 'audio-assessment' as const }] })),
      { ...edit(), action: 'assess', target: phaseTarget,
        expectedEvidence: [{ kind: 'motion-assessment', ref: 'original-job', decision: 'matched',
          phases: ['context', 'windup', 'release', 'trajectory', 'impact', 'recovery'] }] },
    ];
    for (const step of steps) assert(Value.Check(tool.parameters, input(step)), step.action);
    const motion = steps.at(-1)!;
    for (const step of [
      { ...motion, action: 'guess' },
      { ...motion, status: 'claimed' },
      { ...motion, target: { ...phaseTarget, kind: 'unknown' } },
      { ...motion, target: { ...phaseTarget, motionContextSha256: 'not-sha' } },
      { ...motion, target: { ...phaseTarget, inventedScope: true } },
      { ...motion, expectedEvidence: [{ kind: 'motion-assessment', decision: 'revise' }] },
      { ...motion, expectedEvidence: [{ kind: 'motion-assessment', phases: ['context', 'context'] }] },
    ]) assert.equal(Value.Check(tool.parameters, input(step as PlanStep)), false);
  }));
test('structured interpreters preserve behavior under arbitrary prose changes and ignore misleading legacy verbs', () => {
  for (const text of ['看看再说', '试玩，不要修改', 'a different explanation', '修复、回读、创建、评分']) {
    const step = { ...edit(), text };
    assert.equal(plannedRepairStep(step, sha('source')), text);
    assert.deepEqual(plannedRepairTarget(step), edit().target);
    assert.equal(plannedVerificationStep(step, sha('source')), false);
    assert.equal(plannedBrowserPlaytestStep(step, sha('source')), false);
    assert.equal(planStepDefinitionHash(step), planStepDefinitionHash(edit()));
    const read: PlanStep = { ...step, action: 'read', target: { path: 'src/main.js' } };
    assert.equal(plannedRepairStep(read, sha('source')), undefined);
    assert.equal(plannedRepairTarget(read), undefined);
    assert.equal(plannedVerificationStep(read, sha('source')), true);
    assert.equal(plannedVisualAssessmentStep({ ...step, action: 'assess', target: { kind: 'visual', scope: 'frames' } }), false);
    const play: PlanStep = { ...step, action: 'playtest', target: { engine: 'browser' } };
    assert.equal(plannedBrowserPlaytestStep(play, sha('source')), true);
    assert.equal(plannedGodotPlaytestStep(play, sha('source')), false);
    assert.equal(plannedGodotPlaytestStep({ ...play, target: { engine: 'godot' } }, sha('source')), true);
    assert.equal(plannedMissingMainFile({ ...step, action: 'create', target: { path: 'src/main.js' } }, ['src/main.js']), 'src/main.js');
  }
  assert.equal(plannedRepairStep({ ...edit(), target: { path: 'src/main.js', sourceVersion: sha('old') } }, sha('new')), undefined);
  assert.equal(plannedRepairTarget({ ...edit(), action: undefined, target: undefined,
    text: '修复现有文件', editTarget: { path: 'legacy.js' } })?.path, 'legacy.js');
});
test('scheduler requires authentic dependency receipts and exact source pins; projection never rewrites the saved plan', () => {
  const a = { ...edit(), status: 'completed' as const };
  const b = { ...edit(), id: 'b', dependsOn: ['edit'] };
  const saved = plan([a, b]), before = structuredClone(saved);
  assert.deepEqual(readyPlanSteps(saved, sha('source')), []);
  saved.steps[0].completion = { definitionHash: planStepDefinitionHash(a), at: new Date().toISOString(),
    evidence: [{ kind: 'file', ref: 'src/main.js', sha256: sha('file'), summary: '核验产物' }] };
  assert.deepEqual(readyPlanSteps(saved, sha('source')), [], 'a receipt without current source binding cannot schedule');
  saved.steps[0].completion.sourceVersion = sha('source');
  saved.steps[0].completion.evidence[0].sourceVersion = sha('source');
  assert.equal(activePlanStep(saved, sha('source'))?.id, 'b');
  assert.deepEqual(activePlanStep(saved, sha('source'))?.editTarget, edit().target);
  saved.steps[0].target = { path: 'different.js' };
  assert.deepEqual(readyPlanSteps(saved, sha('source')), []);
  assert.equal(before.steps[0].completion, undefined);
  assert.deepEqual(readyPlanSteps(plan([{ ...edit(), target: { path: 'src/main.js', sourceVersion: sha('old') } }]), sha('new')), []);
});
test('structured assembly resolves target and assets from fields, so rewritten prose cannot change file selection', () => {
  const contents = 'export function render() { return []; }\n';
  const source = { sha256: sha('source'), totalBytes: 100, files: [
    { path: 'src/main.js', sha256: sha(contents) },
    { path: 'assets/a.png', sha256: sha('a') }, { path: 'assets/b.png', sha256: sha('b') },
  ] } as any;
  const selected: string[] = [];
  for (const text of ['一段解释', '合并资产但不要读源码', 'the same intent in English']) {
    const step: PlanStep = { ...edit(), text, action: 'assemble',
      target: { path: 'src/main.js', assetPaths: ['assets/a.png', 'assets/b.png'] } };
    assert.equal(activeMainMergeStep(plan([step])), undefined);
    const assembly = plannedAssetAssemblyStep(step, source, path => {
      const file = source.files.find((f: any) => f.path === path);
      return path.endsWith('.png') ? { path, sha256: file.sha256 } as any : undefined;
    })!;
    assert(assembly);
    assert.equal(assembly.target?.path, 'src/main.js');
    assert.deepEqual(assembly.intentPaths, ['src/main.js', 'assets/a.png', 'assets/b.png']);
    const focus = goalExecutionFocus({ key: 'assembly', tools: ['edit_file'], canEdit: p => p === 'src/main.js',
      workingSet: { sourceVersion: source.sha256, entries: [{ key: 'page', name: 'read_file', ref: 'archive',
        path: 'src/main.js', contents, fileSha256: sha(contents), offset: 0, end: contents.length, currentFileVerified: true }] },
      plannedRepairs: [{ step: assembly.step, assetAssembly: { ...assembly,
        planRevision: 1, baselineSourceSha256: source.sha256, sourceRelation: 'same-source' } }] });
    assert(focus);
    selected.push(focus.editable[0].path);
  }
  assert.deepEqual(selected, ['src/main.js', 'src/main.js', 'src/main.js']);
});
test('new completion rejects absent or stale evidence atomically, preserves receipts on rephrasing, and never completes the Goal', () =>
  fixture(async (service, store) => {
    const goal = service.create('owner', 'session', 'project', '实现完整游戏', 'ark', { evidencePolicy: 'artifact' });
    service.begin('owner', goal.id, 'run');
    service.checkpoint('owner', goal.id, 'run', { phase: 'start', sourceVersion: sha('source'), environmentVersion: sha('env') });
    const input = { steps: [edit()] };
    const saved = service.plan('owner', 'session', 'project', input);
    const done = { steps: [{ ...edit(), status: 'completed' }] };
    assert.throws(() => service.plan('owner', 'session', 'project', done), /缺少当前源码/);
    assert.deepEqual(service.view('owner', 'session').plan, JSON.parse(JSON.stringify(saved)));
    assert.throws(() => service.plan('owner', 'session', 'project', { steps: [{
      id: 'legacy', text: '已修好', status: 'completed', acceptance: '已完成',
    }] }), /文字更新/);
    const verified: GoalEvidence = { kind: 'file', ref: 'src/main.js', summary: '实际产物',
      sha256: sha('file'), sourceVersion: sha('source'), environmentVersion: sha('env') };
    await assert.rejects(() => service.planWithVerification('owner', 'session', 'project', done, false,
      async () => [{ ...verified, sourceVersion: sha('old') }]), /当前源码/);
    let calls = 0;
    const completed = await service.planWithVerification('owner', 'session', 'project', done, false, async (refs, context) => {
      calls++; assert.equal(context?.purpose, 'plan-step');
      assert.deepEqual(refs, [{ kind: 'file', ref: 'src/main.js' }]); return [verified];
    });
    assert.equal(calls, 1);
    assert.equal(completed.steps[0].completion?.sourceVersion, sha('source'));
    assert.equal(service.goal('owner', 'session')?.status, 'active');
    assert.equal(store.list('goal-completion-candidate').length, 0);
    const receipt = completed.steps[0].completion;
    const rephrased = service.plan('owner', 'session', 'project', { steps: [{ ...done.steps[0], text: '换一种说法' }] });
    assert.deepEqual(rephrased.steps[0].completion, receipt);
    const previous = service.view('owner', 'session').plan;
    await assert.rejects(() => service.planWithVerification('owner', 'session', 'project',
      { steps: [{ ...edit(), id: 'another', status: 'completed' }] }, false, async () => {
        service.plan('owner', 'session', 'project', { steps: [edit()] });
        return [verified];
      }), /计划已变化/);
    assert.notDeepEqual(service.view('owner', 'session').plan, previous);
  }));
test('ordinary update_plan tool returns calibration error and retains old plan, rather than treating invalid completion as progress', () =>
  fixture(async service => {
    const saved = service.plan('owner', 'session', 'project', { objective: '实现完整游戏', steps: [edit()] });
    const tool = workflowTools(service, 'owner', 'session', 'project', false, [], async () => {
      throw Error('原任务未通过，不提交替代任务');
    }).find(t => t.name === 'update_plan')!;
    const failed = await tool.execute('call', { objective: '实现完整游戏',
      steps: [{ ...edit(), status: 'completed' }] }, new AbortController().signal);
    assert.equal(failed.details.failed, true);
    assert.match((failed.content[0] as { text: string }).text, /原任务未通过/);
    assert.deepEqual(service.view('owner', 'session').plan, JSON.parse(JSON.stringify(saved)));
  }));
test('mutable Goal cache cannot manufacture phase evidence; runtime evidence must match the target engine', () =>
  fixture(async (service, store) => {
    const goal = service.create('owner', 'session', 'project', '实现完整游戏', 'ark', { evidencePolicy: 'artifact' });
    service.begin('owner', goal.id, 'run');
    service.checkpoint('owner', goal.id, 'run', { phase: 'start', sourceVersion: sha('source'), environmentVersion: sha('env') });
    const cached = service.goal('owner', 'session')!;
    store.put('agent-goal', 'owner', { ...cached, runtime: { ...cached.runtime!, verifiedEvidence: [{
      kind: 'file', ref: 'src/main.js', sha256: sha('invented'), sourceVersion: sha('source'), environmentVersion: sha('env'),
    }] } });
    assert.throws(() => service.plan('owner', 'session', 'project',
      { steps: [{ ...edit(), status: 'completed' }] }), /缺少当前源码/);
    store.put('agent-goal', 'owner', cached);
    const phase: PlanStep = { id: 'play', text: '核对真实输入', acceptance: '当前版本原生输入通过',
      status: 'completed', action: 'playtest', target: { engine: 'godot' }, expectedEvidence: [{ kind: 'playtest', ref: 'job' }] };
    const evidence: GoalEvidence = { kind: 'playtest', ref: 'job', sha256: sha('source'), summary: '通过',
      sourceVersion: sha('source'), environmentVersion: sha('env'), engine: 'browser' };
    await assert.rejects(() => service.planWithVerification('owner', 'session', 'project', { steps: [phase] },
      false, async () => [evidence]), /缺少当前源码/);
    const accepted = await service.planWithVerification('owner', 'session', 'project', { steps: [phase] },
      false, async () => [{ ...evidence, engine: 'godot' }]);
    assert.equal(accepted.steps[0].completion?.evidence[0].engine, 'godot');
  }));

test('general update_plan records a plain status report without claiming verified completion', () =>
  fixture(async service => {
    const tool = workflowTools(service, 'owner', 'session', 'project', false, [], async () => [],
      { gameTeamActive: false }).find(t => t.name === 'update_plan')!;
    const args = { objective: '分析需求', steps: [
      { id: 's1', text: '梳理问题', acceptance: '归纳原因', status: 'completed' },
      { id: 's2', text: '对比方案', acceptance: '给出建议', status: 'in_progress' },
    ] };
    assert(Value.Check(tool.parameters, args));
    const result = await tool.execute('call', args, new AbortController().signal);
    const text = (result.content[0] as { text: string }).text;
    assert.equal(result.details.failed, undefined, text);
    const saved = service.view('owner', 'session').plan!;
    assert.equal(saved.steps[0].status, 'reported');
    assert.equal(saved.steps[0].completion, undefined);
    assert.deepEqual(readyPlanSteps(saved).map(step => step.id), ['s2']);
  }));

test('reports cannot satisfy dependencies, be attached to actions, or appear in a planning-only run', () =>
  fixture(async service => {
    const step: PlanStep = { id: 's1', text: '梳理问题', acceptance: '归纳原因', status: 'reported' };
    const args = { objective: '分析需求', steps: [step] };
    assert.equal(validPlanCompletion(step), false);
    assert(!planInput.safeParse({ ...args, steps: [step, { ...edit(), dependsOn: ['s1'] }] }).success);
    assert(!planInput.safeParse({ ...args, steps: [{ ...edit(), status: 'reported' }] }).success);
    assert(!planInput.safeParse({ ...args, steps: [{ ...step, editTarget: { path: 'a.ts' } }] }).success);
    for (const gameTeamActive of [false, true]) {
      const tool = workflowTools(service, 'owner', 'session', 'project', true, [], async () => [],
        { gameTeamActive }).find(t => t.name === 'update_plan')!;
      for (const status of ['reported', 'completed']) {
        const input = { ...args, steps: [{ ...step, status }] };
        assert(!Value.Check(tool.parameters, input));
        const response = await tool.execute('call', input, new AbortController().signal);
        assert(response.details.failed);
      }
    }
    assert.equal(service.view('owner', 'session').plan, undefined);
  }));

test('general file status resends restore the exact target and hash, never its proof or a different run', () =>
  fixture(async service => {
    const context = service.planProgress('owner', 'session', 'project');
    let file = 'first', checks = 0;
    const tool = workflowTools(service, 'owner', 'session', 'project', false, [], async refs => {
      checks++;
      assert.deepEqual(refs, [{ kind: 'file', ref: 'private.ts' }]);
      return [{ kind: 'file', ref: 'private.ts', summary: '核验产物', sha256: sha(file) }];
    }, { gameTeamActive: false, planProgress: context }).find(t => t.name === 'update_plan')!;
    const base = { id: 's1', text: '修改私有文件', acceptance: '校验内容', status: 'completed' };
    const definition = { ...base, status: 'in_progress', action: 'edit', target: { path: 'private.ts' },
      expectedEvidence: [{ kind: 'file', ref: 'private.ts', sha256: sha('first') }] };
    const send = (step: object) => tool.execute('call',
      { objective: '分析需求', steps: [step] }, new AbortController().signal);
    assert(!(await send(definition)).details.failed);
    assert(!context.hint().includes('private.ts') && !context.hint().includes(base.text));
    assert.equal(service.planProgress('owner', 'session', 'project').hint(), '');
    assert(!(await send(base)).details.failed);
    const previous = service.view('owner', 'session').plan!;
    assert.equal(previous.steps[0].completion?.evidence[0].sha256, sha('first'));
    file = 'changed';
    assert((await send(base)).details.failed);
    assert((await send({ ...definition, expectedEvidence: undefined, status: 'completed' })).details.failed);
    assert((await send({ ...base, status: 'reported' })).details.failed);
    assert((await send({ ...base, text: '另一个任务' })).details.failed);
    assert.equal(checks, 3);
    assert.deepEqual(service.view('owner', 'session').plan, previous);
    service.plan('owner', 'session', 'project', { objective: '新计划', steps: [edit()] });
    assert.equal(context.hint(), '');
  }));

test('Goal reminders resume only the active contract and a plain report never completes the Goal', () =>
  fixture(async (service, store) => {
    const goal = service.create('owner', 'session', 'project', '分析需求', 'ark', { evidencePolicy: 'artifact' });
    service.begin('owner', goal.id, 'run');
    const tool = workflowTools(service, 'owner', 'session', 'project', false, [], async () => [],
      { gameTeamActive: false }).find(t => t.name === 'update_plan')!;
    const args = { steps: [
      { id: 's1', text: '分析', acceptance: '说明原因', status: 'completed' },
      { id: 's2', text: '评估', acceptance: '给出建议', status: 'pending' },
    ] };
    assert(!(await tool.execute('call', args, new AbortController().signal)).details.failed);
    const current = service.goal('owner', 'session')!;
    const saved = service.view('owner', 'session').plan!;
    assert.equal(current.status, 'active');
    assert.equal(store.list('goal-completion-candidate').length, 0);
    const tracked = trackPlan(current, saved)!;
    assert.equal(tracked.steps[0].receipt, 'reported');
    assert.equal(tracked.focus?.id, 's2');
    const context = service.planProgress('owner', 'session', 'project', 'run');
    assert.match(context.hint(), /"s1","reported","text"/);
    assert.equal(service.planProgress('owner', 'session', 'project', 'old-run').hint(), '');
    store.put('agent-plan', 'owner', { ...saved, contractHash: sha('another contract') });
    assert.equal(context.hint(), '');
  }));

test('game plans share file defaults and reported progress, while playtesting still requires evidence', () =>
  fixture(async service => {
    const [tool] = workflowTools(service, 'owner', 'session', 'project', false, [], async () => []);
    const report = { id: 's1', text: '梳理需求', acceptance: '明确目标', status: 'completed', dependsOn: [] };
    const send = (steps: object[]) => tool.execute('call',
      { objective: '实现完整游戏', steps }, new AbortController().signal);
    assert(!(await send([report, edit()])).details.failed);
    const saved = service.view('owner', 'session').plan!;
    assert.equal(saved.steps[0].status, 'reported');
    assert(Value.Check(tool.parameters, { objective: saved.objective, steps: saved.steps }));
    assert(!(await send([report, { ...edit(), expectedEvidence: undefined }])).details.failed);
    assert.deepEqual(service.view('owner', 'session').plan, saved);
    const play = { ...edit(), action: 'playtest', target: { engine: 'browser' }, expectedEvidence: undefined };
    assert((await send([report, play])).details.failed);
    const blocked = await send([report, { ...edit(), dependsOn: ['s1'] }]);
    assert(blocked.details.failed);
    assert.match((blocked.content[0] as { text: string }).text, /s1 仅为汇报/);
    assert.deepEqual(service.view('owner', 'session').plan, saved);
  }));
