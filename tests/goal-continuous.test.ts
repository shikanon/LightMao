import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { goalDigest } from '../apps/agent/long-horizon.ts';
import type { AgentGoal, Run } from '../packages/shared/types.ts';

const owner = 'continuous-owner',
  session = 'continuous-session',
  project = 'continuous-project';

test('a host preflight failure records its actual interruption without inventing a user pause or resuming an unknown review', () =>
  fixture((service) => {
    const goal = service.create(owner, session, project, '持续推进原始游戏目标', 'ark', {});
    const stopped = service.interruptHost(owner, session, goal.revision, '设备授权已失效');
    assert.equal(stopped.status, 'interrupted');
    assert.match(stopped.reason!, /设备授权已失效/);
    assert(!stopped.reason!.includes('用户暂停'));
    assert.equal(service.due().length, 0);
    assert.equal(stopped.objective, goal.objective);
    assert.throws(
      () => service.interruptHost(owner, session, goal.revision, '过期调用'),
      /状态已变化/,
    );
    const resumed = service.control(owner, session, 'resume', stopped.revision);
    service.enableSupervision(owner, session);
    service.begin(owner, resumed.id, 'preflight-main');
    assert.throws(
      () =>
        service.interruptHost(owner, session, service.goal(owner, session)!.revision, '仍在运行'),
      /仍在运行/,
    );
    service.finishRun(owner, main(resumed, 'preflight-main'));
    const review = service.startReview(owner, session, service.goal(owner, session)!.revision);
    const interrupted = service.interruptHost(
      owner,
      session,
      service.goal(owner, session)!.revision,
      '审阅宿主失联',
    );
    assert.equal(interrupted.status, 'interrupted');
    assert.equal(interrupted.supervision?.status, 'unknown');
    assert.equal(service.reviewDue().length, 0);
    assert.equal(service.due().length, 0);
    const stale = service.recordReview(owner, session, review.intent.id, {
      action: 'continue',
      summary: '旧审阅返回',
    });
    assert.equal(stale.status, 'interrupted');
    assert.equal(stale.supervision?.status, 'unknown');
    assert.equal(stale.contractHash, interrupted.contractHash);
    assert.equal(stale.reason, interrupted.reason);
    assert.equal(stale.supervision?.candidate, undefined);
    assert.equal(
      service.due().length,
      0,
      'late usage can be counted without adopting the stale continuation',
    );
  }));
function main(goal: AgentGoal, id: string): Run {
  return {
    id,
    goalId: goal.id,
    sessionId: session,
    projectId: project,
    mode: 'ark',
    workMode: 'goal',
    prompt: goal.objective,
    text: 'actual progress retained',
    status: 'completed',
    startedAt: goal.updatedAt,
  };
}
async function fixture(
  fn: (
    service: WorkflowService,
    store: Store,
    advance: (ms: number) => void,
    now: () => number,
  ) => void,
) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-continuous-'));
  const store = new Store(join(dir, 'db'));
  let clock = Date.now();
  try {
    fn(
      new WorkflowService(store, () => clock),
      store,
      (ms) => {
        clock += ms;
      },
      () => clock,
    );
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
test('continuous Goals exceed prior 16/24/32 round, review, token and minute settings while fresh host evidence advances, then complete only through actual acceptance', () =>
  fixture((service, _store, advance) => {
    let goal = service.create(owner, session, project, '根据参考完成可玩作品并实际验收', 'ark', {
      maxRounds: 1,
      maxMinutes: 1,
      evidencePolicy: 'artifact',
    });
    goal = service.enableSupervision(owner, session, {
      maxReviews: 1,
      maxOutputTokens: 256,
      maxTotalTokens: 256,
    });
    const environment = goalDigest('real-environment');
    let source = goalDigest('source-0');
    for (let index = 1; index <= 40; index++) {
      service.begin(owner, goal.id, 'main-' + index);
      const authorized = [
        { name: 'update_plan' },
        { name: 'write_file' },
        { name: 'run_browser_playtest' },
      ];
      if (service.runtimePolicy(owner, session)?.needsPlanRefresh) {
        assert.deepEqual(
          service.projectTools(owner, session, authorized).map((tool) => tool.name),
          ['update_plan'],
          'a new window must request planning before offering writes that the host would reject',
        );
        const previous = service.goal(owner, session)!.runtime;
        service.plan(owner, session, project, {
          steps: [
            {
              id: 'implement',
              text: '保留目标并推进当前步骤',
              status: 'in_progress',
              acceptance: '真实源码与运行证据',
            },
          ],
        });
        assert.equal(
          service.goal(owner, session)!.runtime?.repeatedFailure,
          previous?.repeatedFailure,
        );
        assert.equal(
          service.goal(owner, session)!.runtime?.noProgressCheckpoints,
          previous?.noProgressCheckpoints,
        );
      }
      assert(
        service.projectTools(owner, session, authorized).some((tool) => tool.name === 'write_file'),
        'saving a real plan restores execution in the same run without a resume or new Goal',
      );
      assert.equal(
        service.guard(owner, goal.id, {
          name: 'write_file',
          argsSha256: goalDigest('write-' + index),
        }).allowed,
        true,
      );
      source = goalDigest('real-new-source-' + index);
      service.checkpoint(owner, goal.id, 'main-' + index, {
        phase: 'tool',
        sourceVersion: source,
        environmentVersion: environment,
        operation: {
          name: 'write_file',
          argsSha256: goalDigest('write-' + index),
          succeeded: true,
        },
      });
      advance(100000);
      service.finishRun(owner, main(goal, 'main-' + index));
      const review = service.startReview(owner, session, service.goal(owner, session)!.revision, {
        inputTokensEstimate: 100000,
      });
      assert.equal(review.maxOutputTokens, 256);
      assert.equal(review.remainingMs, 60000);
      advance(100);
      service.recordReview(
        owner,
        session,
        review.intent.id,
        { action: 'continue', summary: '继续原目标，尚未完成' },
        { inputTokens: 900, outputTokens: 100, totalTokens: 1000, durationMs: 100 },
      );
      assert.equal(service.goal(owner, session)?.status, 'active');
    }
    const ongoing = service.goal(owner, session)!;
    assert.equal(ongoing.rounds, 40);
    assert.equal(ongoing.supervision?.reviewsStarted, 40);
    assert.equal(ongoing.supervision?.totalTokens, 40000);
    assert(ongoing.activeElapsedMs! > 60 * 60000);
    assert.equal(ongoing.creditState, undefined, 'no account availability is fabricated');
    assert.equal(ongoing.completion, undefined);
    const policy = service.runtimePolicy(owner, session)!;
    assert(!Object.hasOwn(policy, 'maxRounds'));
    assert(!Object.hasOwn(policy, 'maxMinutes'));
    assert(!Object.hasOwn(policy.supervision!, 'maxReviews'));
    assert(!Object.hasOwn(policy.supervision!, 'maxTotalTokens'));
    service.begin(owner, goal.id, 'final-main');
    const evidence = {
      kind: 'file' as const,
      ref: 'actual-output',
      sha256: source,
      sourceVersion: source,
      environmentVersion: environment,
      summary: 'trusted actual artifact',
    };
    service.checkpoint(owner, goal.id, 'final-main', {
      phase: 'acceptance',
      sourceVersion: source,
      environmentVersion: environment,
      activeErrors: [],
      verifiedEvidence: [evidence],
    });
    const candidate = service.complete(owner, session, [evidence], goal.contractHash);
    service.finishRun(owner, main(goal, 'final-main'));
    const review = service.startReview(owner, session, service.goal(owner, session)!.revision);
    service.recordReview(owner, session, review.intent.id, {
      action: 'completion_candidate',
      candidateId: candidate.supervision!.candidate!.id,
      summary: '仍须宿主重验',
    });
    const verified = service.completionCandidate(owner, session)!;
    const completed = service.finalizeCandidate(owner, session, review.intent.id, {
      contractHash: verified.contractHash,
      sourceRunId: verified.sourceRunId,
      sourceVersion: verified.sourceVersion,
      environmentVersion: verified.environmentVersion,
      evidence: verified.evidence,
    });
    assert.equal(completed.status, 'completed');
    assert.equal(service.due().length, 0);
    assert.equal(service.reviewDue().length, 0);
  }));

test('only an explicit authenticated-backend exhausted observation gates credits; availability does not auto-resume and caches cannot invent it', () =>
  fixture((service, store, advance, now) => {
    const goal = service.create(owner, session, project, '持续推进实际目标', 'ark', {});
    const exhausted = service.recordCreditState(owner, session, goal.revision, {
      status: 'exhausted',
      backend: 'https://backend.example.test',
      requestId: 'auth-backend-request-1',
      observedAt: new Date(now()).toISOString(),
      remaining: 0,
      reason: 'BACKEND_CREDITS_EXHAUSTED',
    });
    assert.equal(exhausted.status, 'credit_limited');
    assert.equal(service.due().length, 0);
    assert.throws(() => service.control(owner, session, 'resume', exhausted.revision), /积分/);
    assert.throws(
      () => store.remove('goal-credit-observation', `${goal.id}:credit:v1`, owner),
      /immutable/,
    );
    store.put('agent-goal', owner, {
      ...exhausted,
      creditState: { ...exhausted.creditState!, status: 'available' },
    });
    assert.throws(() => service.runtimePolicy(owner, session), /回执/);
    store.put('agent-goal', owner, exhausted);
    advance(1);
    const available = service.recordCreditState(owner, session, exhausted.revision, {
      status: 'available',
      backend: 'https://backend.example.test',
      requestId: 'auth-backend-request-2',
      observedAt: new Date(now()).toISOString(),
      remaining: 12,
    });
    assert.equal(available.status, 'credit_limited');
    assert.equal(service.due().length, 0);
    const resumed = service.control(owner, session, 'resume', available.revision);
    assert.equal(resumed.status, 'active');
    assert.throws(
      () =>
        service.recordCreditState('other-owner', session, resumed.revision, {
          status: 'available',
          backend: 'https://backend.example.test',
          requestId: 'forged',
          observedAt: new Date(now()).toISOString(),
        }),
      /不存在/,
    );
  }));

test('a legacy cumulative-token setting cannot reduce or reject the independent per-request output cap', () =>
  fixture((service) => {
    const goal = service.create(owner, session, project, '持续验收原目标', 'ark', {});
    service.enableSupervision(owner, session, { maxTotalTokens: 256, maxOutputTokens: 4096 });
    service.begin(owner, goal.id, 'main-output-cap');
    service.finishRun(owner, main(goal, 'main-output-cap'));
    const review = service.startReview(owner, session, service.goal(owner, session)!.revision);
    assert.equal(review.maxOutputTokens, 4096);
    assert.equal(review.intent.maxOutputTokens, 4096);
    assert.equal(review.remainingMs, 60000);
    assert.equal(service.goal(owner, session)!.creditState, undefined);
  }));

test('unknown credit or submitted-review outcomes retain fees and stop automatic dispatch without replay', () =>
  fixture((service, store, _advance, now) => {
    const goal = service.create(owner, session, project, '核对未知任务后继续', 'ark', {});
    service.enableSupervision(owner, session);
    service.begin(owner, goal.id, 'main-1');
    service.finishRun(owner, main(goal, 'main-1'));
    const review = service.startReview(owner, session, service.goal(owner, session)!.revision);
    const stopped = service.failReview(
      owner,
      session,
      review.intent.id,
      '提交结果未知，不自动再提交',
      { totalTokens: 70 },
      true,
    );
    assert.equal(stopped.status, 'interrupted');
    assert.equal(stopped.supervision?.totalTokens, 70);
    assert.equal(service.reviewDue().length, 0);
    assert.equal(service.due().length, 0);
    const unknown = service.recordCreditState(owner, session, stopped.revision, {
      status: 'unknown',
      backend: 'https://backend.example.test',
      requestId: 'unconfirmed-account-request',
      observedAt: new Date(now()).toISOString(),
    });
    assert.throws(() => service.control(owner, session, 'resume', unknown.revision), /未知|核对/);
    assert.equal(store.list('goal-review-intent', owner).length, 1);
    const restarted = new WorkflowService(store, now);
    assert.equal(restarted.goal(owner, session)?.status, 'interrupted');
    assert.equal(restarted.goal(owner, session)?.supervision?.totalTokens, 70);
    assert.equal(restarted.due().length, 0);
  }));

test('upgrading continuous policy never resurrects a legacy paused or budget-limited Goal', () =>
  fixture((service, store, _advance, now) => {
    const goal = service.create(owner, session, project, '保留用户暂停', 'ark', {});
    const legacy = {
      ...goal,
      executionPolicy: undefined,
      status: 'budget_limited' as const,
      rounds: 40,
      maxRounds: 1,
      activeElapsedMs: 90000000,
    };
    store.put('agent-goal', owner, legacy);
    const restarted = new WorkflowService(store, now);
    assert.equal(restarted.goal(owner, session)?.status, 'budget_limited');
    assert.equal(restarted.due().length, 0);
    const resumed = restarted.control(owner, session, 'resume', legacy.revision);
    assert.equal(resumed.status, 'active');
    assert.equal(resumed.rounds, 40);
    assert.equal(resumed.activeElapsedMs, 90000000);
    const paused = restarted.control(owner, session, 'pause', resumed.revision);
    const again = new WorkflowService(store, now);
    assert.equal(again.goal(owner, session)?.status, 'paused');
    assert.equal(again.due().length, 0);
    assert.equal(paused.executionPolicy, 'continuous-v1');
  }));
