import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, AgentPlan, GoalEvidence, Run } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import {
  goalRequestIntent,
  goalProgressSnapshot,
  goalProgressText,
} from '../apps/agent/goal-request-intent.ts';
import { trackGoal, trackPlan, recordHandoff } from '../apps/agent/goal-tracking.ts';
import { planStepDefinitionHash } from '../apps/agent/structured-plan.ts';
import { mainReviewSnapshot } from '../apps/agent/goal-review-host.ts';
import {
  buildGoalReviewPrompt,
  parseGoalReviewResult,
} from '../apps/agent/goal-supervisor-protocol.ts';
import { nativeGoalReviewProjection } from '../apps/agent/goal-review-application.ts';
import { durableGoalSection } from '../apps/agent/request-context.ts';

const owner = 'owner',
  session = 's',
  project = 'p';
const sourceVersion = 'a'.repeat(64),
  environmentVersion = 'b'.repeat(64);
const file = {
  kind: 'file',
  ref: 'totals.csv',
  sha256: 'c'.repeat(64),
  summary: '已回读',
  sourceVersion,
  environmentVersion,
} satisfies GoalEvidence;
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'lightmao-feedback-'));
  const store = new Store(join(root, 'local.sqlite'));
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const service = new WorkflowService(store);
  const goal = service.create(owner, session, project, '汇总缺失率', 'ark', {
    evidencePolicy: 'artifact',
  });
  service.enableSupervision(owner, session);
  const current = () => service.goal(owner, session)!;
  const start = () => {
    service.begin(owner, goal.id, 'main');
    service.checkpoint(owner, goal.id, 'main', {
      phase: 'acceptance',
      sourceVersion,
      environmentVersion,
      verifiedEvidence: [file],
    });
  };
  const submit = () => {
    const proposed = service.complete(owner, session, [file], goal.contractHash);
    const candidate = proposed.supervision!.candidate!;
    service.finishRun(owner, {
      id: 'main',
      sessionId: session,
      projectId: project,
      goalId: goal.id,
      mode: 'ark',
      workMode: 'goal',
      status: 'completed',
      prompt: goal.objective,
      text: '待核对',
      startedAt: goal.createdAt,
    } satisfies Run);
    const { intent } = service.startReview(owner, session, current().revision);
    const decision = {
      action: 'completion_candidate' as const,
      candidateId: candidate.id,
      summary: '提交独立核验',
      completionAssessment: {
        status: 'candidate' as const,
        explanation: '保留原始计数，方便复算',
        missingEvidence: [] as string[],
      },
    };
    const validation = {
      sourceRunId: 'main',
      sourceVersion,
      environmentVersion,
      contractHash: goal.contractHash!,
      evidence: [file],
    };
    return { candidate, intent, decision, validation };
  };
  return { store, service, current, goal, start, submit };
}

test('the Agent derives acceptance in its existing plan. Corrections supersede it without changing user provenance', (t) => {
  const { store, service, goal, current } = fixture(t);
  const plan = service.plan(owner, session, project, {
    objective: goal.objective,
    steps: [
      {
        id: 'collect',
        text: '汇总样本',
        status: 'in_progress',
        acceptance: '同时保留分子、分母，以便复算',
      },
    ],
  });
  const policy = service.runtimePolicy(owner, session)!;
  assert.match(policy.alignmentPolicy, /可修正的假设/);
  assert.equal(policy.acceptanceAnchorProvenance, 'initial-model-plan');
  assert.deepEqual(policy.userConstraints, []);
  assert.equal(trackPlan(current(), plan)?.focus?.acceptance, '同时保留分子、分母，以便复算');
  const question = goalRequestIntent('验收标准是什么？',undefined,{action:'query',quote:'验收标准是什么？',topic:'criteria'});
  assert.equal(question.action, 'query');
  const criteria = goalProgressText(
    goalProgressSnapshot(current(), plan, [], goal.updatedAt),
    question.topic,
  );
  assert.match(criteria, /Agent 根据当前目标拟定/);
  assert.match(criteria, /保留分子/);
  assert.equal(goalRequestIntent('验收标准是什么？把结果改成百分比。',undefined,{action:'amend',quote:'验收标准是什么？把结果改成百分比。'}).action, 'amend');
  const revised = service.amend(owner, session, '只保留比例，保留四位小数', 'msg');
  assert.equal(revised.contractVersion, 2);
  assert.equal(trackPlan(revised, plan), null);
  assert.doesNotMatch(
    goalProgressText(goalProgressSnapshot(revised, plan, [], revised.updatedAt), question.topic),
    /保留分子/,
  );
  const after = new WorkflowService(store).runtimePolicy(owner, session)!;
  assert.deepEqual(after.planTracking, { stale: true });
  assert.equal(after.userConstraints[0].text, '只保留比例，保留四位小数');
  assert.equal(after.acceptanceAnchorProvenance, 'initial-model-plan');
  assert.match(durableGoalSection(after), /四位小数/);
});

test('independent quality judgement is retained as model feedback, with final revalidation still required', (t) => {
  const { service, current, start, submit } = fixture(t);
  start();
  const { intent, decision, validation } = submit();
  const snapshot = mainReviewSnapshot(current(), undefined, []);
  const prompt = buildGoalReviewPrompt(snapshot);
  assert.match(prompt, /用户最新纠偏/);
  assert.doesNotMatch(prompt, /游戏|试玩|verifiedEvidence|sha256|activeErrors/);
  const projection = nativeGoalReviewProjection(
    parseGoalReviewResult(JSON.stringify({ ...decision, newAttempts: [] }), snapshot),
  );
  const reviewed = service.recordReview(owner, session, intent.id, projection);
  assert.equal(reviewed.supervision?.status, 'ready');
  assert.throws(
    () => service.finalizeCandidate(owner, session, intent.id, { ...validation, evidence: [] }),
    /不一致/,
  );
  const finished = service.finalizeCandidate(owner, session, intent.id, validation);
  assert.equal(finished.status, 'completed');
  const status = goalProgressSnapshot(finished, undefined, [], finished.updatedAt);
  assert.match(goalProgressText(status), /方便复算/);
  assert.equal(status.grantsAcceptance, false);
});

test('a positive recommendation with unresolved quality gaps is returned to Main and cannot finalize', (t) => {
  const { service, current, start, submit } = fixture(t);
  start();
  const { intent, decision, validation } = submit();
  decision.completionAssessment.missingEvidence.push('没有给出分母');
  const updated = service.recordReview(owner, session, intent.id, decision);
  assert.equal(updated.status, 'active');
  assert.equal(updated.supervision?.candidate, undefined);
  assert.equal(updated.completion, undefined);
  assert.throws(() => service.finalizeCandidate(owner, session, intent.id, validation));
  const policy = service.runtimePolicy(owner, session)!;
  assert.match(durableGoalSection(policy), /没有给出分母/);
  assert.match(
    goalProgressText(goalProgressSnapshot(current(), undefined, [], updated.updatedAt)),
    /没有给出分母/,
  );
  service.amend(owner, session, '只按百分比交付', 'amend');
  assert.doesNotMatch(durableGoalSection(service.runtimePolicy(owner, session)), /没有给出分母/);
});

for (const phase of ['running', 'ready'] as const)
  test(
    'ordinary chat corrections invalidate a ' + phase + ' review, including delayed results',
    (t) => {
      const { service, start, submit, current } = fixture(t);
      start();
      const { intent, decision, validation } = submit();
      if (phase === 'ready') service.recordReview(owner, session, intent.id, decision);
      service.amend(owner, session, '保留四位小数', 'amend');
      service.recordReview(owner, session, intent.id, decision, { totalTokens: 17 });
      assert.equal(current().supervision?.totalTokens, 17);
      assert.equal(current().supervision?.candidate, undefined);
      assert.equal(current().status, 'active');
      assert.throws(() => service.finalizeCandidate(owner, session, intent.id, validation));
      assert.equal(current().completion, undefined);
    },
  );

test('progress queries count all scoped children, retain live work and quarantine older handoffs without mutating the Goal', (t) => {
  const { store, service, current, start } = fixture(t);
  start();
  const g = current();
  recordHandoff(store, owner, g, 'main', '表格已经写入，需复核行数。', g.updatedAt);
  const task = (i: number, status: SubAgentTask['status'] = 'merged', goal: AgentGoal = g) =>
    ({
      id: 'task-' + i,
      sessionId: session,
      projectId: project,
      role: { id: 'role-' + i, name: '核算' },
      goalBinding: { goalId: goal.id, contractHash: goal.contractHash! },
      turns: 1,
      status,
      objective: '复查数据完整性',
      updatedAt: g.updatedAt,
      parentRunId: 'main',
    }) as SubAgentTask;
  const children = [
    task(0, 'running'),
    ...Array.from({ length: 26 }, (_, i) => task(i + 1)),
    task(27, 'reported', { ...g, id: 'other' }),
    task(28, 'reported', { ...g, contractHash: 'old' }),
    { ...task(29), sessionId: 'foreign' },
    { ...task(30), projectId: 'foreign' },
    { ...task(31), goalBinding: undefined },
  ];
  const before = store.db.prepare('SELECT total_changes() AS n').get()!.n;
  const snapshot = goalProgressSnapshot(g, undefined, children, g.updatedAt, { store, owner });
  assert.equal(snapshot.omittedChildren, 3);
  assert.equal(snapshot.children.length, 24);
  assert.equal(snapshot.previousContractChildren, 1);
  assert.equal(snapshot.children[0].taskId, 'task-0');
  assert.equal(snapshot.childSummary, '运行中 1 · 已合并 26');
  assert.equal(snapshot.grantsAcceptance, false);
  assert.match(goalProgressText(snapshot), /复核行数/);
  const work = goalProgressText(snapshot, goalRequestIntent('谁在做什么？',undefined,{action:'query',quote:'谁在做什么？',topic:'collaboration'}).topic);
  assert.match(work, /复查数据完整性/);
  assert.doesNotMatch(work, /复核行数/);
  assert.equal(service.runtimePolicy(owner, session)?.previousHandoff?.dataOnly, true);
  assert.doesNotMatch(goalProgressText(snapshot), /游戏|试玩|other|foreign/);
  assert.deepEqual(current(), g);
  assert.equal(store.db.prepare('SELECT total_changes() AS n').get()!.n, before);
  service.amend(owner, session, '仅保留百分比', 'feedback');
  assert.equal(
    trackGoal(current(), undefined, [], g.updatedAt, { store, owner }).handoff,
    undefined,
  );
  assert.equal(service.runtimePolicy(owner, session)?.previousHandoff, undefined);
  for (const text of ['现在还差什么？', '谁在做什么？', '目前进展如何？', 'what is left?'])
    assert.equal(goalRequestIntent(text,undefined,{action:'query',quote:text}).action, 'query');
  assert.equal(goalRequestIntent('还差什么？另外保留四位。',undefined,{action:'amend',quote:'还差什么？另外保留四位。'}).action, 'amend');
});

test('tracking distinguishes verified, reported and stale plan steps and does not advance past a stale dependency', (t) => {
  const { current, start } = fixture(t);
  start();
  const goal = current();
  const plan: AgentPlan = {
    id: session,
    projectId: project,
    sessionId: session,
    revision: 1,
    updatedAt: goal.updatedAt,
    goalId: goal.id,
    contractHash: goal.contractHash,
    objective: goal.objective,
    steps: [
      {
        id: 'one',
        text: '读取原始表',
        acceptance: '可复算',
        status: 'completed',
        action: 'read',
        target: { path: file.ref },
        expectedEvidence: [{ kind: 'file', ref: file.ref }],
      },
      { id: 'two', text: '检查', acceptance: '复核', status: 'completed' },
      {
        id: 'three',
        text: '交付汇总',
        acceptance: '包含行数',
        status: 'in_progress',
        dependsOn: ['one'],
      },
    ],
  };
  plan.steps[0].completion = {
    goalId: goal.id,
    contractHash: goal.contractHash,
    sourceVersion,
    environmentVersion,
    definitionHash: planStepDefinitionHash(plan.steps[0]),
    at: goal.updatedAt,
    evidence: [file],
  };
  assert.deepEqual(
    trackPlan(goal, plan)?.steps.map((s) => s.receipt),
    ['verified', 'reported', undefined],
  );
  assert.equal(trackPlan(goal, plan)?.focus?.id, 'three');
  plan.steps[0].completion.sourceVersion = 'old';
  assert.equal(trackPlan(goal, plan)?.steps[0].receipt, 'stale');
  assert.equal(trackPlan(goal, plan)?.focus, undefined);
  assert.equal(trackPlan(goal, { ...plan, contractHash: 'old' }), null);
  assert.equal(trackPlan(goal, { ...plan, goalId: 'other' }), null);
});
