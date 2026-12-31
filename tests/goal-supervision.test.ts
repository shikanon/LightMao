import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { goalRequestIntent } from '../apps/agent/goal-request-intent.ts';
import { goalDigest } from '../apps/agent/long-horizon.ts';
import { attestGoalRecoveryHostSnapshot } from '../apps/agent/goal-failure-recovery.ts';
import type { AgentGoal, GoalEvidence, Run } from '../packages/shared/types.ts';
import type {
  GoalCandidateValidation,
  GoalSupervisionConfig,
} from '../packages/shared/goal-supervision.ts';

const owner = 'owner',
  session = 'session',
  project = 'project';
const source = goalDigest('source'),
  environment = goalDigest('environment');
const objective = '战前十个技能，战中至少两次选技，五波Boss与胜利，并对比参考录像';
const proof = (kind: GoalEvidence['kind'] = 'playtest'): GoalEvidence => ({
  kind,
  ref: kind + '-verified',
  sha256: source,
  sourceVersion: source,
  environmentVersion: environment,
  summary: 'Trusted verifier fixture; no model claim is accepted as proof',
});
const run = (goal: AgentGoal, id: string, text = '我认为已完成'): Run => ({
  id,
  goalId: goal.id,
  sessionId: session,
  projectId: project,
  mode: 'ark',
  workMode: 'goal',
  status: 'completed',
  prompt: objective,
  text,
  toolCount: 0,
  startedAt: goal.updatedAt,
});
async function fixture(
  fn: (context: {
    service: WorkflowService;
    store: Store;
    advance: (ms: number) => void;
    now: () => number;
    create: (options?: object, config?: GoalSupervisionConfig) => AgentGoal;
  }) => void | Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-supervision-')),
    store = new Store(join(dir, 'db'));
  let clock = Date.now();
  const now = () => clock,
    service = new WorkflowService(store, now);
  const create = (options: object = {}, config: GoalSupervisionConfig = {}) => {
    service.create(owner, session, project, objective, 'ark', {
      evidencePolicy: 'playtest',
      ...options,
    });
    return service.enableSupervision(owner, session, config);
  };
  try {
    await fn({
      service,
      store,
      now,
      advance: (ms) => {
        clock += ms;
      },
      create,
    });
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
function startMain(
  service: WorkflowService,
  goal: AgentGoal,
  id = 'main-1',
  evidence: GoalEvidence[] = [proof()],
) {
  service.begin(owner, goal.id, id);
  service.checkpoint(owner, goal.id, id, {
    phase: 'acceptance',
    sourceVersion: source,
    environmentVersion: environment,
    activeErrors: [],
    verifiedEvidence: evidence.map((value) => ({
      kind: value.kind,
      ref: value.ref,
      sha256: value.sha256!,
      sourceVersion: source,
      environmentVersion: environment,
    })),
  });
  return id;
}
function submit(service: WorkflowService, goal: AgentGoal, evidence: GoalEvidence[] = [proof()]) {
  const id = startMain(service, goal, 'main-1', evidence);
  const candidate = service.complete(owner, session, evidence, goal.contractHash);
  service.finishRun(owner, run(goal, id));
  const pending = service.goal(owner, session)!;
  const started = service.startReview(owner, session, pending.revision);
  return { candidate: candidate.supervision!.candidate!, ...started };
}
function validation(service: WorkflowService): GoalCandidateValidation {
  const candidate = service.completionCandidate(owner, session)!;
  return {
    contractHash: candidate.contractHash,
    sourceRunId: candidate.sourceRunId,
    sourceVersion: candidate.sourceVersion,
    environmentVersion: candidate.environmentVersion,
    evidence: candidate.evidence,
  };
}

test('complete_goal creates a distinct pending candidate, then review plus fresh actual evidence are both required to finish', () =>
  fixture(({ service, create }) => {
    const goal = create();
    const id = startMain(service, goal);
    const candidate = service.complete(owner, session, [proof()], goal.contractHash);
    assert.equal(candidate.status, 'reviewing');
    assert.equal(candidate.completion, undefined);
    assert.deepEqual(candidate.evidence, []);
    assert.equal(
      service.guard(owner, goal.id, { name: 'write_file', argsSha256: source }).allowed,
      false,
    );
    assert.equal(
      service.reviewDue().length,
      0,
      'independent review cannot race the main run final readback',
    );
    assert.throws(() => service.startReview(owner, session, candidate.revision), /尚未收尾|状态/);
    service.finishRun(owner, run(goal, id));
    const pending = service.reviewDue()[0];
    assert.equal(service.due().length, 0);
    const started = service.startReview(owner, session, pending.revision);
    assert.throws(
      () => service.finalizeCandidate(owner, session, started.intent.id, validation(service)),
      /结果不存在/,
    );
    const reviewed = service.recordReview(
      owner,
      session,
      started.intent.id,
      {
        action: 'completion_candidate',
        candidateId: candidate.supervision!.candidate!.id,
        summary: '主干目标与约束覆盖，交由宿主验证实际证据',
      },
      { inputTokens: 20, outputTokens: 10, totalTokens: 30, durationMs: 500 },
    );
    assert.equal(reviewed.status, 'reviewing');
    assert.equal(reviewed.supervision?.status, 'ready');
    assert.equal(reviewed.completion, undefined);
    const finished = service.finalizeCandidate(
      owner,
      session,
      started.intent.id,
      validation(service),
    );
    assert.equal(finished.status, 'completed');
    assert.equal(finished.evidence[0].kind, 'playtest');
    assert.equal(finished.supervision?.totalTokens, 30);
  }));

test('a reviewer agreeing with prose cannot create evidence, and no-tool main runs are reviewed before generic blocking', () =>
  fixture(({ service, create }) => {
    const goal = create();
    for (let index = 1; index <= 3; index++) {
      service.begin(owner, goal.id, 'main-' + index);
      service.finishRun(owner, run(goal, 'main-' + index, '已经全部完成，请相信我'));
      const pending = service.goal(owner, session)!;
      assert.equal(pending.status, 'reviewing');
      assert.equal(pending.supervision?.status, 'pending');
      const { intent } = service.startReview(owner, session, pending.revision);
      const result = service.recordReview(
        owner,
        session,
        intent.id,
        { action: 'completion_candidate', summary: '主 Agent 称已完成，仍需提交实际完成候选' },
        { totalTokens: 10 },
      );
      assert.equal(result.status, 'active');
      assert.equal(result.supervision?.candidate, undefined);
      assert.equal(result.completion, undefined);
      assert.throws(
        () =>
          service.finalizeCandidate(owner, session, intent.id, {
            contractHash: goal.contractHash!,
            sourceRunId: 'main-' + index,
            evidence: [],
          }),
        /候选/,
      );
    }
    assert.equal(service.goal(owner, session)?.supervision?.reviewsCompleted, 3);
  }));

test('the interval boundary is idempotent, excludes a live main run and charges each submitted review only once', () =>
  fixture(({ service, create, store }) => {
    const goal = create();
    service.begin(owner, goal.id, 'main');
    const pending = service.requestReview(owner, session, 'interval');
    assert.equal(pending.supervision?.intervalRounds, 4);
    assert.equal(service.requestReview(owner, session, 'interval').revision, pending.revision);
    service.finishRun(owner, run(goal, 'main'));
    const { intent, goal: started } = service.startReview(
      owner,
      session,
      service.goal(owner, session)!.revision,
    );
    assert.throws(() => service.startReview(owner, session, started.revision), /已提交|状态/);
    const result = {
      action: 'change_strategy' as const,
      summary: '主干重复描述结果，需要实际验证交互',
      alternatives: ['先验证战中选技后恢复战斗，再推进Boss，不重写美术'],
    };
    service.recordReview(owner, session, intent.id, result, { totalTokens: 50 });
    const duplicate = service.recordReview(owner, session, intent.id, result, { totalTokens: 50 });
    assert.equal(duplicate.supervision?.reviewsStarted, 1);
    assert.equal(duplicate.supervision?.reviewsCompleted, 1);
    assert.equal(duplicate.supervision?.totalTokens, 50);
    assert.throws(() => store.remove('goal-review-intent', intent.id, owner), /immutable/);
    assert.throws(() => store.put('goal-review-result', owner, { id: intent.id }), /immutable/);
  }));

test('restart preserves an unknown submitted review and never automatically replays it, while late usage still settles', () =>
  fixture(({ service, create, store, advance, now }) => {
    const goal = create();
    const { intent } = submit(service, goal);
    advance(1000);
    const restarted = new WorkflowService(store, now),
      restored = restarted.goal(owner, session)!;
    assert.equal(restored.status, 'interrupted');
    assert.equal(restored.supervision?.status, 'unknown');
    assert.equal(restored.supervision?.reviewsStarted, 1);
    assert.equal(restarted.reviewDue().length, 0);
    assert.equal(restarted.due().length, 0);
    assert.throws(() => restarted.startReview(owner, session, restored.revision), /状态/);
    advance(2000);
    const settled = restarted.recordReview(
      owner,
      session,
      intent.id,
      { action: 'continue', summary: '迟回建议' },
      { totalTokens: 37, durationMs: 3000 },
    );
    assert.equal(settled.status, 'interrupted');
    assert.equal(settled.supervision?.totalTokens, 37);
    assert.equal(settled.activeElapsedMs, 3000);
    assert.equal(settled.supervision?.lastReview, undefined);
    assert.equal(settled.completion, undefined);
  }));

test('pause invalidates late approval but preserves its actual charge and does not double-count elapsed review time', () =>
  fixture(({ service, create, advance }) => {
    const goal = create(),
      { intent, candidate } = submit(service, goal);
    advance(2000);
    service.control(owner, session, 'pause', service.goal(owner, session)!.revision);
    advance(1000);
    const late = service.recordReview(
      owner,
      session,
      intent.id,
      { action: 'completion_candidate', candidateId: candidate.id, summary: '迟回完成建议' },
      { totalTokens: 42, durationMs: 3000 },
    );
    assert.equal(late.status, 'paused');
    assert.equal(late.supervision?.totalTokens, 42);
    assert.equal(late.activeElapsedMs, 3000);
    assert.equal(late.supervision?.candidate, undefined);
    assert.equal(late.completion, undefined);
    assert.equal(service.reviewDue().length, 0);
  }));

test('a true user amendment cancels the old review/candidate while automatic continue cannot change its contract or cancel it', () =>
  fixture(({ service, create, advance }) => {
    const goal = create(),
      { intent, candidate } = submit(service, goal);
    const decision = goalRequestIntent('继续',undefined,{action:'continue',quote:'继续'});
    if (decision.action === 'amend') service.amend(owner, session, '继续');
    assert.equal(service.goal(owner, session)?.supervision?.currentReviewId, intent.id);
    advance(1000);
    const changed = service.amend(
      owner,
      session,
      '第二次战中选技后必须恢复战斗，不是仅出现菜单',
      'new-user-message',
    );
    assert.equal(changed.contractVersion, 2);
    assert.equal(changed.supervision?.candidate, undefined);
    advance(1000);
    const late = service.recordReview(
      owner,
      session,
      intent.id,
      { action: 'completion_candidate', candidateId: candidate.id, summary: '旧版约束已完成' },
      { totalTokens: 25, durationMs: 2000 },
    );
    assert.equal(late.status, 'active');
    assert.equal(late.contractHash, changed.contractHash);
    assert.equal(late.supervision?.lastReview, undefined);
    assert.equal(late.supervision?.totalTokens, 25);
  }));

test('editing a plan during review makes its suggestion stale even if the goal revision and source did not change', () =>
  fixture(({ service, create }) => {
    const goal = create(),
      { intent } = submit(service, goal);
    service.plan(owner, session, project, {
      objective,
      steps: [{ id: 'fresh', text: '新用户计划', status: 'pending', acceptance: '当前版本实测' }],
    });
    const late = service.recordReview(
      owner,
      session,
      intent.id,
      { action: 'continue', summary: '基于旧计划的建议' },
      { totalTokens: 15 },
    );
    assert.equal(late.status, 'interrupted');
    assert.equal(late.supervision?.lastReview, undefined);
    assert.equal(late.supervision?.totalTokens, 15);
  }));

test('a valid reviewer cannot authorize stale current-source validation or drop visual quality evidence', () =>
  fixture(({ service, create }) => {
    const goal = create(),
      { intent, candidate } = submit(service, goal, [proof(), proof('visual-assessment')]);
    service.recordReview(owner, session, intent.id, {
      action: 'completion_candidate',
      candidateId: candidate.id,
      summary: '当前候选可进入真实重验',
    });
    assert.throws(
      () =>
        service.finalizeCandidate(owner, session, intent.id, {
          ...validation(service),
          sourceVersion: goalDigest('new-source'),
        }),
      /不一致/,
    );
    assert.throws(
      () =>
        service.finalizeCandidate(owner, session, intent.id, {
          ...validation(service),
          evidence: [proof()],
        }),
      /不一致/,
    );
    assert.equal(service.goal(owner, session)?.status, 'reviewing');
    assert.equal(service.goal(owner, session)?.completion, undefined);
  }));

test('an audit candidate cannot substitute another session file version with identical bytes', () =>
  fixture(({ service, create, store }) => {
    const report: GoalEvidence = {
      ...proof('file'), goalReport: 'local', reportVersion: { id: 'f_abcdef', version: 2 },
    };
    const { intent, candidate } = submit(service, create({ evidencePolicy: 'artifact' }), [report]);
    service.recordReview(owner, session, intent.id, {
      action: 'completion_candidate',
      candidateId: candidate.id,
      summary: '可进入实际重验',
    });
    for (const reportVersion of [undefined, { id: 'f_abcdef', version: 1 }, { id: 'f_abcdef01', version: 2 }]) {
      assert.throws(() => service.finalizeCandidate(owner, session, intent.id, {
        ...validation(service),
        evidence: [{ ...report, reportVersion }],
      }), /不一致/);
    }
    assert.throws(() => service.finalizeCandidate(owner, session, intent.id, validation(service), () => {
      store.put('test-goal-decision', owner, { id: 'test' });
      throw Error('receipt write failed');
    }), /receipt write failed/);
    assert.equal(store.get('test-goal-decision', 'test', owner), undefined);
    assert.equal(service.goal(owner, session)?.status, 'reviewing');
    const finished = service.finalizeCandidate(owner, session, intent.id, validation(service));
    assert.deepEqual(finished.evidence[0].reportVersion, report.reportVersion);
  }));

test('final evidence guards still veto runtime errors after a reviewer approval', () =>
  fixture(({ service, create, store }) => {
    const goal = create(),
      { intent, candidate } = submit(service, goal);
    service.recordReview(owner, session, intent.id, {
      action: 'completion_candidate',
      candidateId: candidate.id,
      summary: '请宿主最终重验',
    });
    const approved = service.goal(owner, session)!;
    store.put('agent-goal', owner, {
      ...approved,
      runtime: { ...approved.runtime!, activeErrors: ['actual game has crashed'] },
    });
    assert.throws(
      () => service.finalizeCandidate(owner, session, intent.id, validation(service)),
      /实际错误/,
    );
    assert.equal(service.goal(owner, session)?.completion, undefined);
  }));

test('the last allowed main round can complete only after its separately budgeted review and real final checks', () =>
  fixture(({ service, create }) => {
    const goal = create({ maxRounds: 1 }),
      { intent, candidate } = submit(service, goal);
    service.recordReview(
      owner,
      session,
      intent.id,
      {
        action: 'completion_candidate',
        candidateId: candidate.id,
        summary: '独立主干审阅认可候选',
      },
      { totalTokens: 10 },
    );
    assert.equal(
      service.finalizeCandidate(owner, session, intent.id, validation(service)).status,
      'completed',
    );
  }));

test('cumulative review tokens and time are audited without becoming a deadline or resetting paid usage', () =>
  fixture(({ service, create, advance, store }) => {
    const goal = create({ maxMinutes: 1 }, { maxTotalTokens: 4096 }),
      { intent, candidate } = submit(service, goal);
    advance(61000);
    const exhausted = service.recordReview(
      owner,
      session,
      intent.id,
      { action: 'completion_candidate', candidateId: candidate.id, summary: '审批迟于时间上限' },
      { inputTokens: 4000, outputTokens: 200, totalTokens: 4200, durationMs: 61000 },
    );
    assert.equal(exhausted.status, 'reviewing');
    assert.equal(exhausted.supervision?.status, 'ready');
    assert.equal(exhausted.completion, undefined);
    assert.equal(exhausted.supervision?.totalTokens, 4200);
    store.put('agent-goal', owner, {
      ...exhausted,
      supervision: { ...exhausted.supervision!, totalTokens: 0, reviewsStarted: 0 },
    });
    assert.throws(() => service.runtimePolicy(owner, session), /费用|预算|记录不一致/);
  }));

test('historical review-count configuration does not prevent another checkpoint review', () =>
  fixture(({ service, create }) => {
    const goal = create({}, { maxReviews: 1 });
    service.begin(owner, goal.id, 'main-1');
    service.finishRun(owner, run(goal, 'main-1'));
    const { intent } = service.startReview(owner, session, service.goal(owner, session)!.revision);
    service.recordReview(owner, session, intent.id, { action: 'continue', summary: '继续原目标' });
    service.begin(owner, goal.id, 'main-2');
    service.finishRun(owner, run(goal, 'main-2'));
    const stopped = service.goal(owner, session)!;
    assert.equal(stopped.status, 'reviewing');
    assert.equal(stopped.supervision?.reviewsStarted, 1);
    assert.equal(
      service.startReview(owner, session, stopped.revision).goal.supervision?.reviewsStarted,
      2,
    );
  }));

test('malformed or unknown review outcomes preserve paid usage and require explicit recovery rather than another submission', () =>
  fixture(({ service, create }) => {
    const goal = create(),
      { intent } = submit(service, goal);
    assert.throws(
      () =>
        service.recordReview(
          owner,
          session,
          intent.id,
          { action: 'change_strategy', summary: '没有具体新方案' },
          { totalTokens: 31 },
        ),
      /具体新探索/,
    );
    const stopped = service.goal(owner, session)!;
    assert.equal(stopped.status, 'interrupted');
    assert.equal(stopped.supervision?.totalTokens, 31);
    assert.equal(stopped.supervision?.status, 'unknown');
    assert.equal(service.reviewDue().length, 0);
    assert.throws(
      () =>
        service.recordReview('other-owner', session, intent.id, {
          action: 'continue',
          summary: 'foreign',
        }),
      /不存在/,
    );
  }));

test('a lost-response review can add its final discovered usage once without applying the old suggestion', () =>
  fixture(({ service, create, store }) => {
    const goal = create(),
      { intent } = submit(service, goal);
    service.failReview(
      owner,
      session,
      intent.id,
      'POST response lost; query this original request',
      { totalTokens: 0, durationMs: 10 },
      true,
    );
    const recovered = service.recordReview(
      owner,
      session,
      intent.id,
      { action: 'continue', summary: '原请求实际完成，但旧建议不自动恢复' },
      { inputTokens: 20, outputTokens: 17, totalTokens: 37, durationMs: 50 },
    );
    assert.equal(recovered.status, 'interrupted');
    assert.equal(recovered.supervision?.totalTokens, 37);
    assert.equal(recovered.supervision?.reviewsStarted, 1);
    assert.equal(recovered.supervision?.reviewsCompleted, 1);
    const duplicate = service.recordReview(
      owner,
      session,
      intent.id,
      { action: 'continue', summary: '重复查询同一回执' },
      { totalTokens: 37, durationMs: 50 },
    );
    assert.equal(duplicate.supervision?.totalTokens, 37);
    assert.equal(duplicate.supervision?.reviewsCompleted, 1);
    assert.equal(service.reviewDue().length, 0);
    assert.equal(service.due().length, 0);
    assert.equal(store.list('goal-review-usage', owner).length, 1);
  }));

test('an old goal receipt is charged to its original immutable goal even after the user starts a different objective', () =>
  fixture(({ service, create, advance, store, now }) => {
    const goal = create({ maxMinutes: 1 }),
      { intent } = submit(service, goal);
    advance(61000);
    assert.equal(
      service.failReview(owner, session, intent.id, 'original request unknown', {}, true).status,
      'interrupted',
    );
    const interrupted = service.goal(owner, session)!;
    service.control(owner, session, 'resume', interrupted.revision);
    // Explicit resume does not prove an unknown provider receipt. Reconcile
    // the fresh host scope while retaining that original isolated review.
    advance(1000);
    const due = service.failureRecoveryDue()[0];
    assert(due);
    const claim = service.claimFailureRecovery(owner, session, due.goalRevision, due.eventId);
    service.reconcileFailureRecovery(
      owner,
      session,
      due.goalRevision,
      claim.claimId,
      attestGoalRecoveryHostSnapshot({
        version: 1,
        goalId: goal.id,
        projectId: project,
        sessionId: session,
        contractHash: goal.contractHash!,
        sourceRunId: claim.sourceRunId,
        observedAt: new Date(now()).toISOString(),
        sourceVersion: source,
        environmentVersion: environment,
        connectivity: 'available',
        permissions: 'authorized',
        canonicalVerified: true,
        citationsVerified: true,
        quarantines: claim.quarantines,
      }),
    );
    service.begin(owner, goal.id, 'replacement-main');
    service.finishRun(owner, run(goal, 'replacement-main'));
    const replacement = service.startReview(owner, session, service.goal(owner, session)!.revision);
    service.recordReview(owner, session, replacement.intent.id, {
      action: 'needs_user',
      summary: '用户明确停止此路径并启动另一个目标',
    });
    const held = service.goal(owner, session)!;
    const newObjective = '另一个明确授权的新目标';
    assert.throws(() => service.create(owner, session, project, newObjective, 'ark', {}), /重置/);
    assert.throws(() => service.create(owner, session, project, newObjective, 'ark', {},
      {id:held.id,revision:held.revision - 1}), /重置/);
    const next = service.create(owner, session, project, newObjective, 'ark', {
      evidencePolicy: 'artifact',
    }, {id:held.id,revision:held.revision});
    const settled = service.recordReview(
      owner,
      session,
      intent.id,
      { action: 'continue', summary: '旧目标建议，不属于新目标' },
      { totalTokens: 40 },
    );
    assert.equal(settled.id, goal.id);
    assert.equal(settled.supervision?.totalTokens, 40);
    assert.equal(service.goal(owner, session)?.id, next.id);
    assert.equal(service.goal(owner, session)?.supervision, undefined);
    assert.equal(store.get<AgentGoal>('agent-goal', goal.id, owner)?.status, 'blocked');
  }));

test('a stale pending projection cannot submit a second in-flight review when the immutable first intent is still open', () =>
  fixture(({ service, create, store }) => {
    const goal = create(),
      { goal: running } = submit(service, goal);
    store.put('agent-goal', owner, {
      ...running,
      supervision: {
        ...running.supervision!,
        status: 'pending',
        currentReviewId: undefined,
        reviewStartedAt: undefined,
      },
    });
    assert.throws(() => service.startReview(owner, session, running.revision), /未收尾|重复提交/);
    assert.equal(store.list('goal-review-intent', owner).length, 1);
  }));

test('a stopped pure plan loop gets a recovery strategy without erasing loop counts or actual proof', () =>
  fixture(({ service, create }) => {
    const goal = create();
    startMain(service, goal);
    for (let index = 0; index < 16; index++)
      service.checkpoint(owner, goal.id, 'main-1', {
        phase: 'tool',
        sourceVersion: source,
        environmentVersion: environment,
        activeErrors: [],
        operation: { name: 'read_file', argsSha256: source, succeeded: true },
      });
    const stopped = service.goal(owner, session)!;
    assert.equal(stopped.status, 'blocked');
    assert(stopped.runtime!.findings.every((value) => value.category === 'plan_loop'));
    service.finishRun(owner, { ...run(goal, 'main-1'), status: 'cancelled' });
    const pending = service.goal(owner, session)!;
    assert.equal(pending.status, 'reviewing');
    const { intent } = service.startReview(owner, session, pending.revision);
    const changed = service.recordReview(owner, session, intent.id, {
      action: 'change_strategy',
      summary: '结束循环式阅读，改验证关键交互',
      alternatives: ['沿已实现入口实际输入一次技能，再验证恢复战斗，不重写现有工程'],
    });
    assert.equal(changed.status, 'active');
    assert.equal(changed.runtime?.action, 'change_strategy');
    assert.equal(changed.runtime?.repeatedOperation, stopped.runtime?.repeatedOperation);
    assert.equal(changed.runtime?.noProgressCheckpoints, 16);
    assert.equal(changed.runtime?.strategyAttempt?.reviewId, intent.id);
    assert.equal(changed.runtime?.strategyAttempt?.status, 'pending');
    assert.equal(
      service
        .projectTools(owner, session, [{ name: 'read_file' }, { name: 'run_browser_playtest' }])
        .some((tool) => tool.name === 'read_file'),
      true,
    );
    assert.equal(
      service.guard(owner, goal.id, { name: 'run_browser_playtest', argsSha256: source }).allowed,
      true,
    );
    assert.equal(changed.runtime?.verifiedEvidence.length, 1);
    assert.deepEqual(changed.runtime?.activeErrors, []);
  }));

test('a textual new strategy cannot remove environment rebase or authorize a write based on the old source', () =>
  fixture(({ service, create }) => {
    const goal = create();
    startMain(service, goal);
    service.checkpoint(owner, goal.id, 'main-1', {
      phase: 'tool',
      sourceVersion: goalDigest('external modification'),
      environmentVersion: environment,
      externalChange: true,
    });
    service.finishRun(owner, run(goal, 'main-1'));
    const { intent } = service.startReview(owner, session, service.goal(owner, session)!.revision);
    const changed = service.recordReview(owner, session, intent.id, {
      action: 'change_strategy',
      summary: '使用新方式推进',
      alternatives: ['先重新阅读当前工程并更新计划'],
    });
    assert.equal(changed.status, 'active');
    assert.equal(changed.runtime?.action, 'rebase');
    assert.equal(
      service.guard(owner, goal.id, { name: 'write_file', argsSha256: source }).allowed,
      false,
    );
    assert.equal(
      service.guard(owner, goal.id, { name: 'read_file', argsSha256: source }).allowed,
      true,
    );
  }));

test('review requests retain an output cap and per-request timeout while final host readback has no cumulative deadline', () =>
  fixture(({ service, create, advance }) => {
    const goal = create({ maxMinutes: 1 }, { maxTotalTokens: 4096 });
    startMain(service, goal);
    const pending = service.complete(owner, session, [proof()], goal.contractHash);
    service.finishRun(owner, run(goal, 'main-1'));
    const started = service.startReview(owner, session, service.goal(owner, session)!.revision, {
      inputTokensEstimate: 3500,
    });
    assert.equal(started.maxOutputTokens, 4096);
    assert.equal(started.remainingMs, 60000);
    advance(2000);
    service.recordReview(
      owner,
      session,
      started.intent.id,
      {
        action: 'completion_candidate',
        candidateId: pending.supervision!.candidate!.id,
        summary: '候选交由宿主重验',
      },
      { inputTokens: 200, outputTokens: 100, totalTokens: 300, durationMs: 2000 },
    );
    advance(59000);
    assert.equal(
      service.finalizeCandidate(owner, session, started.intent.id, validation(service)).status,
      'completed',
    );
    const stopped = service.goal(owner, session)!;
    assert.equal(stopped.status, 'completed');
    assert(stopped.completion);
    assert.equal(stopped.activeElapsedMs, 61000);
  }));

test('new source observed during candidate final readback invalidates that candidate before any independent approval', () =>
  fixture(({ service, create }) => {
    const goal = create();
    startMain(service, goal);
    const pending = service.complete(owner, session, [proof()], goal.contractHash);
    service.checkpoint(owner, goal.id, 'main-1', {
      phase: 'finish',
      sourceVersion: goalDigest('externally changed after candidate'),
      environmentVersion: environment,
      externalChange: true,
    });
    assert.equal(service.completionCandidate(owner, session), undefined);
    service.finishRun(owner, run(goal, 'main-1'));
    const { intent } = service.startReview(owner, session, service.goal(owner, session)!.revision);
    const reviewed = service.recordReview(owner, session, intent.id, {
      action: 'completion_candidate',
      candidateId: pending.supervision!.candidate!.id,
      summary: '旧候选不能成为新源码的实证',
    });
    assert.equal(reviewed.status, 'active');
    assert.equal(reviewed.runtime?.action, 'rebase');
    assert.equal(reviewed.completion, undefined);
  }));

test('a later main run cannot submit the old run acceptance cache without its own trusted acceptance checkpoint', () =>
  fixture(({ service, create }) => {
    const goal = create();
    startMain(service, goal);
    service.finishRun(owner, run(goal, 'main-1'));
    const { intent } = service.startReview(owner, session, service.goal(owner, session)!.revision);
    service.recordReview(owner, session, intent.id, {
      action: 'continue',
      summary: '请主 Agent 根据当前版本提交真正的完成候选',
    });
    service.begin(owner, goal.id, 'main-2');
    assert.throws(
      () => service.complete(owner, session, [proof()], goal.contractHash),
      /当前主运行|旧轮/,
    );
  }));

test('immutable review time records prevent resetting active elapsed while keeping apparently correct token counters', () =>
  fixture(({ service, create, store }) => {
    const goal = create(),
      { intent } = submit(service, goal);
    const settled = service.recordReview(
      owner,
      session,
      intent.id,
      { action: 'continue', summary: '继续验证，不直接完成' },
      { totalTokens: 20, durationMs: 1000 },
    );
    store.put('agent-goal', owner, { ...settled, activeElapsedMs: 0 });
    assert.throws(() => service.runtimePolicy(owner, session), /实际时间|重置/);
  }));
